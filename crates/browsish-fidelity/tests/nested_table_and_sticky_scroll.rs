use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use axum::Router;
use base64::Engine as _;
use browsish_desktop::renderer::{BvsRenderer, HeadlessRenderTarget};
use browsish_fidelity::metrics::RgbaImage;
use browsish_fidelity::video_metrics::analyze_frame;
use bvs_proto::{
    ClientMessage, PointerKind, decode_server_message, encode_client_message,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tower_http::services::ServeDir;

fn resolve_single_binary() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("BROWSISH_SINGLE_BINARY") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let workspace_root = manifest_dir.parent()?.parent()?;
    let candidates = [
        workspace_root.join("vendor/chromium/src/out/Browsish/browsish"),
        workspace_root.join("vendor/chromium/src/out/BrowsishSingle/browsish"),
        PathBuf::from("/Users/ramon/src/browsish/vendor/chromium/src/out/Browsish/browsish"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

async fn cdp_call(
    ws_tx: &mut futures_util::stream::SplitSink<
        tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
        WsMsg,
    >,
    ws_rx: &mut futures_util::stream::SplitStream<
        tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    >,
    id: u64,
    method: &str,
    params: Value,
) -> Value {
    let req = json!({ "id": id, "method": method, "params": params }).to_string();
    ws_tx.send(WsMsg::Text(req.into())).await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(WsMsg::Text(txt)))) =
            tokio::time::timeout(Duration::from_secs(5), ws_rx.next()).await
            && let Ok(val) = serde_json::from_str::<Value>(&txt)
            && val.get("id").and_then(Value::as_u64) == Some(id)
        {
            return val.get("result").cloned().unwrap_or(Value::Null);
        }
    }
    panic!("CDP {method} timed out");
}

/// Offline end-to-end video-fidelity regression test verifying:
/// 1. Horizontally-overflowing tables emit nested ScrollNodes with `parent_scroll_id == root_scroll_id`.
/// 2. Delayed-engage sticky sidebar & sticky bar emit `StickyConstraint` ranges.
/// 3. Optimistic scrolling across the sticky threshold and across overflowing tables (even with
///    simulated server lag) has zero scroll stalls, zero frozen/colliding tables, and >=0.985 SSIM
///    against ground-truth Chromium rasterized frames at every predicted scroll offset.
#[tokio::test]
async fn nested_tables_and_sticky_headers_scroll_in_lockstep_without_ghosts() {
    let Some(bin) = resolve_single_binary() else {
        eprintln!(
            "skipping nested_table_and_sticky_scroll: set BROWSISH_SINGLE_BINARY or build local Chromium"
        );
        return;
    };

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let fixtures_dir = manifest_dir
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("tests/fidelity/fixtures");

    let fixture_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fixture_port = fixture_listener.local_addr().unwrap().port();
    let fixture_app = Router::new().fallback_service(ServeDir::new(&fixtures_dir));
    let fixture_task = tokio::spawn(async move {
        let _ = axum::serve(fixture_listener, fixture_app).await;
    });

    let srv_port = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };

    let start_url = format!(
        "http://127.0.0.1:{fixture_port}/08_nested_table_and_sticky_scroll.html"
    );
    let mut child = Command::new(&bin)
        .env("BROWSISH_OFFLINE", "1")
        .env("BROWSISH_ENABLE_RASTER", "1")
        .arg("--listen")
        .arg(format!("127.0.0.1:{srv_port}"))
        .arg("--start-url")
        .arg(&start_url)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn single-binary browsish");

    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", srv_port)).await {
            let _ = s
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                .await;
            let mut resp = Vec::new();
            let _ = s.read_to_end(&mut resp).await;
            if resp.starts_with(b"HTTP/1.1 200") || resp.starts_with(b"HTTP/1.0 200") {
                break;
            }
        }
        assert!(Instant::now() < deadline, "browsish server did not become healthy");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{srv_port}/ws"))
        .await
        .expect("connect /ws");
    let (mut ws_tx, mut ws_rx) = ws.split();

    let width = 960u32;
    let height = 720u32;
    ws_tx
        .send(WsMsg::Binary(
            encode_client_message(&ClientMessage::ClientHello {
                viewport_w: width as f32,
                viewport_h: height as f32,
                dpr: 1.0,
                client_name: "nested-table-sticky-repro".into(),
            })
            .into(),
        ))
        .await
        .unwrap();

    let mut renderer = BvsRenderer::new();
    let mut target = HeadlessRenderTarget::new(width, height).expect("headless render target");

    // Wait for fixture scene with nested table ScrollNodes and sticky constraints.
    let load_deadline = Instant::now() + Duration::from_secs(15);
    let mut loaded = false;
    while Instant::now() < load_deadline {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(200), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            renderer.handle_message(msg, data.len());
            if let Some(scene) = &renderer.latest_scene
                && scene.scroll_nodes.len() >= 2
                && scene.scroll_nodes.iter().any(|s| s.content_h > 1200.0)
            {
                loaded = true;
                break;
            }
        }
    }
    assert!(loaded, "fixture scene did not load with nested scroll nodes");

    // Settle any trailing initial frames.
    let settle_until = Instant::now() + Duration::from_millis(400);
    while Instant::now() < settle_until {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(40), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            renderer.handle_message(msg, data.len());
        }
    }

    // 1. Verify scroll hierarchy & sticky constraints on the scene tree.
    {
        let scene = renderer.latest_scene.as_ref().unwrap();
        let root_id = scene
            .scroll_nodes
            .iter()
            .find(|s| s.parent_scroll_id == 0 && s.content_h > 1200.0)
            .expect("expected root document ScrollNode")
            .scroll_id;
        let nested_tables: Vec<_> = scene
            .scroll_nodes
            .iter()
            .filter(|s| s.scroll_id != root_id)
            .collect();
        assert!(
            !nested_tables.is_empty(),
            "expected horizontally overflowing table ScrollNodes, got {:?}",
            scene.scroll_nodes
        );
        for t in &nested_tables {
            assert_eq!(
                t.parent_scroll_id, root_id,
                "nested table ScrollNode {} must report parent_scroll_id == root ({root_id}), got {:?}",
                t.scroll_id, t
            );
        }
        assert!(
            scene.layers.iter().any(|l| l.sticky.is_some()),
            "expected at least one layer with StickyConstraint for delayed-engage sticky sidebar/bar"
        );
    }

    // 2. Simulate realistic optimistic local scroll (480px total across sticky engage + tables)
    //    with cursor directly over the table column (x=540, y=420) and server updates deliberately
    //    lagging behind so we exercise pure client-side lockstep compositing!
    let mut seq = 1u64;
    ws_tx
        .send(WsMsg::Binary(
            encode_client_message(&ClientMessage::PointerEvent {
                seq,
                kind: PointerKind::Move,
                button: 0,
                x: 540.0,
                y: 420.0,
                modifiers: 0,
            })
            .into(),
        ))
        .await
        .unwrap();
    seq += 1;

    let mut samples: Vec<(usize, f32, f32, RgbaImage)> = Vec::new();
    let mut expected_y = 0.0f32;
    let mut pending_dy = 0.0f32;
    let mut saw_optimistic_lead = false;
    for step in 0..24 {
        let now = Instant::now();
        let dy = 24.0f32;
        let sid = renderer.scroll.hit_test(540.0, 420.0).unwrap_or(0);
        let (_, _, changed) = renderer.scroll.apply_local_delta(sid, 0.0, dy, seq, now);
        assert!(
            changed,
            "vertical scroll stalled at step {step} when pointer hit scroll_id={sid}!"
        );
        expected_y += dy;
        pending_dy += dy;
        seq += 1;

        // Accumulate 4 local scroll steps BEFORE sending a coalesced wheel event so the
        // client genuinely leads the server by ~24..96px instead of sending ahead of input.
        if (step + 1) % 4 == 0 {
            let (_, flush_pred_y) = renderer.scroll.document_scroll_offsets();
            let _ = ws_tx
                .send(WsMsg::Binary(
                    encode_client_message(&ClientMessage::ScrollEvent {
                        seq,
                        scroll_id: sid,
                        x: 540.0,
                        y: 420.0,
                        delta_x: 0.0,
                        delta_y: pending_dy,
                        predicted_x: 0.0,
                        predicted_y: flush_pred_y,
                    })
                    .into(),
                ))
                .await;
            pending_dy = 0.0;
            seq += 1;
        }
        // Drain any arrived server frames FIRST, then atomically sample pred_y, srv_y, and pixels.
        while let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(5), ws_rx.next()).await
        {
            if let Ok(msg) = decode_server_message(&data) {
                renderer.handle_message(msg, data.len());
            }
        }

        let (_, pred_y) = renderer.scroll.document_scroll_offsets();
        assert!(
            (pred_y - expected_y).abs() < 1.0,
            "document scroll prediction diverged: expected {expected_y}, got {pred_y}"
        );
        let (_, srv_y) = renderer.scroll.document_server_scroll_offsets();
        if pred_y - srv_y >= 20.0 {
            saw_optimistic_lead = true;
        }

        if step % 3 == 0 {
            let rgba = target.render_rgba(&mut renderer, 1.0).unwrap();
            samples.push((
                step,
                pred_y,
                srv_y,
                RgbaImage {
                    width,
                    height,
                    rgba,
                },
            ));
        }
    }
    assert!(
        saw_optimistic_lead,
        "expected client scroll prediction to lead server during coalesced wheel steps"
    );

    // 3. Let any in-flight Blink wheel animation from the final coalesced ScrollEvent settle,
    //    then compare every captured optimistic frame against ground-truth Chromium rasterization
    //    at the exact predicted scroll offset via `/api/cdp`.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (cdp_ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{srv_port}/api/cdp"))
        .await
        .expect("connect /api/cdp");
    let (mut cdp_tx, mut cdp_rx) = cdp_ws.split();
    let mut cdp_id = 1u64;
    let mut ref_cache: HashMap<i32, RgbaImage> = HashMap::new();

    for (step, pred_y, srv_y, cand_img) in &samples {
        let py = pred_y.round() as i32;
        if !ref_cache.contains_key(&py) {
            let js = format!(
                "new Promise(r => {{ window.scrollTo({{ left: 0, top: {py}, behavior: 'instant' }}); requestAnimationFrame(() => requestAnimationFrame(() => r(window.scrollY))); }})"
            );
            let actual_y = cdp_call(
                &mut cdp_tx,
                &mut cdp_rx,
                cdp_id,
                "Runtime.evaluate",
                json!({ "expression": js, "awaitPromise": true, "returnByValue": true }),
            )
            .await;
            cdp_id += 1;
            let got_y = actual_y
                .pointer("/result/value")
                .and_then(Value::as_f64)
                .unwrap_or(-1.0);
            assert!(
                (got_y - (py as f64)).abs() <= 1.0,
                "CDP reference scrollTo({py}) settled at {got_y}"
            );
            let shot = cdp_call(
                &mut cdp_tx,
                &mut cdp_rx,
                cdp_id,
                "Page.captureScreenshot",
                json!({ "format": "png", "captureBeyondViewport": false }),
            )
            .await;
            cdp_id += 1;
            let b64 = shot.get("data").and_then(Value::as_str).unwrap();
            let png_bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .unwrap();
            ref_cache.insert(py, RgbaImage::decode_png(&png_bytes).unwrap());
        }
        let ref_img = ref_cache.get(&py).unwrap();
        let a = analyze_frame(
            *step,
            (*step as f64) * 16.7,
            0.0,
            *pred_y,
            0.0,
            *srv_y,
            0,
            0,
            ref_img,
            cand_img,
            None,
            None,
        )
        .unwrap();
        assert!(
            a.spatial.ssim >= 0.985 && a.spatial.diff32_pct <= 1.2,
            "scroll artifact at step {step} (pred_y={pred_y}, srv_y={srv_y}): ssim={:.4}, diff32={:.2}%, max_tile_diff32={:.2}%, bbox={:?}",
            a.spatial.ssim,
            a.spatial.diff32_pct,
            a.tiles.max_tile_diff32_pct,
            a.tiles.worst_bbox
        );
    }

    let _ = child.kill().await;
    fixture_task.abort();
}
