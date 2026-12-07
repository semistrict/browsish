use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use axum::Router;
use browsish_desktop::renderer::{BvsRenderer, HeadlessRenderTarget};
use bvs_proto::{
    ClientMessage, LayerQuadKind, PointerKind, ServerMessage, decode_server_message,
    encode_client_message,
};
use futures_util::{SinkExt, StreamExt};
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

fn decode_png_rgba(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
    let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    let mut reader = decoder.read_info().expect("valid PNG header");
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).expect("valid PNG frame");
    let mut rgba = Vec::with_capacity((info.width * info.height * 4) as usize);
    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(&buf[..info.buffer_size()]),
        png::ColorType::Rgb => {
            for px in buf[..info.buffer_size()].chunks_exact(3) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        other => panic!("unexpected PNG color type: {other:?}"),
    }
    (info.width, info.height, rgba)
}

/// Offline end-to-end reproducer for the three scrolling/compositing anomalies observed on
/// sticky backdrop-filter headers with animated SVG children, fixed-attachment gradients,
/// and hover-promoted cards during rapid scrolling.
#[tokio::test]
async fn sticky_backdrop_fixed_bg_and_hover_scroll_have_no_artifacts() {
    let Some(bin) = resolve_single_binary() else {
        eprintln!(
            "skipping scroll_backdrop_repro: set BROWSISH_SINGLE_BINARY or build local Chromium"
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

    // 1. Serve offline local fixtures over 127.0.0.1.
    let fixture_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fixture_port = fixture_listener.local_addr().unwrap().port();
    let fixture_app = Router::new().fallback_service(ServeDir::new(&fixtures_dir));
    let fixture_task = tokio::spawn(async move {
        let _ = axum::serve(fixture_listener, fixture_app).await;
    });

    // Pick a free port for the single-binary browsish server.
    let srv_port = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };

    let start_url = format!("http://127.0.0.1:{fixture_port}/07_sticky_backdrop_and_fixed_bg.html");
    let mut child = Command::new(&bin)
        .env("BROWSISH_OFFLINE", "1")
        .arg("--listen")
        .arg(format!("127.0.0.1:{srv_port}"))
        .arg("--start-url")
        .arg(&start_url)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn single-binary browsish");

    // Wait for /healthz.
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
        assert!(
            Instant::now() < deadline,
            "browsish server did not become healthy"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let ws_url = format!("ws://127.0.0.1:{srv_port}/ws");
    let (ws, _) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect("connect /ws");
    let (mut ws_tx, mut ws_rx) = ws.split();

    let hello = encode_client_message(&ClientMessage::ClientHello {
        viewport_w: 1280.0,
        viewport_h: 800.0,
        dpr: 1.0,
        client_name: "scroll-backdrop-repro".into(),
    });
    ws_tx.send(WsMsg::Binary(hello.into())).await.unwrap();

    let mut renderer = BvsRenderer::new();
    let mut target = HeadlessRenderTarget::new(1280, 800).expect("headless render target");

    // Wait until initial scene loads with our sticky header + cards.
    let load_deadline = Instant::now() + Duration::from_secs(15);
    let mut loaded = false;
    while Instant::now() < load_deadline {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(250), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            renderer.handle_message(msg, data.len());
            if let Some(scene) = &renderer.latest_scene
                && scene.layers.len() >= 4
                && scene.scroll_nodes.iter().any(|s| s.content_h > 900.0)
            {
                loaded = true;
                break;
            }
        }
    }
    assert!(loaded, "initial fixture scene did not load in time");

    // Drain any trailing initial animation frames for 400ms.
    let settle_until = Instant::now() + Duration::from_millis(400);
    while Instant::now() < settle_until {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(40), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            renderer.handle_message(msg, data.len());
        }
    }

    // --- ASSERTION 1: Single EffectNode backdrop-blur quad in header space (Bug #2) ---
    {
        let scene = renderer.latest_scene.as_ref().unwrap();
        let bd_layers: Vec<_> = scene
            .layers
            .iter()
            .filter(|l| l.backdrop_blur_sigma > 0.0)
            .collect();
        assert_eq!(
            bd_layers.len(),
            1,
            "expected exactly 1 backdrop-filter quad for <header>, got {}: {bd_layers:#?}",
            bd_layers.len()
        );
        let bd = bd_layers[0];
        assert_eq!(
            bd.scroll_id, 0,
            "sticky header backdrop quad should stay pinned (scroll_id == 0)"
        );
        assert!(
            bd.transform[2].abs() <= 1.0 && bd.transform[5].abs() <= 1.0,
            "backdrop quad must be anchored in header EffectNode space (0,0), not child offset: xform={:?}",
            bd.transform
        );
        if let LayerQuadKind::SolidColor { rect, color } = bd.kind {
            assert_eq!(color, 0, "dedicated backdrop quad must be transparent");
            assert!(
                (rect.right - rect.left - 1280.0).abs() <= 2.0
                    && (rect.bottom - rect.top - 60.0).abs() <= 2.0,
                "backdrop quad bounds should match header (1280x60), got {rect:?}"
            );
        } else {
            panic!(
                "expected dedicated SolidColor backdrop quad, got {:?}",
                bd.kind
            );
        }

        // --- ASSERTION 2: Fixed-attachment radial gradient stays scroll_id == 0 (Bug #3) ---
        let fixed_bg = scene.layers.iter().any(|l| {
            l.scroll_id == 0
                && l.backdrop_blur_sigma == 0.0
                && l.transform[2].abs() < 1.0
                && l.transform[5].abs() < 1.0
        });
        assert!(
            fixed_bg,
            "expected non-scrolling fixed background layer (scroll_id == 0)"
        );
        let scrolling_content = scene.layers.iter().any(|l| l.scroll_id != 0);
        assert!(
            scrolling_content,
            "expected scrolling content layer (scroll_id != 0)"
        );
    }

    // --- ASSERTION 3: Hover-during-scroll never causes vanished cards or bottom seam (Bug #1 + #3) ---
    let mut seq = 1u64;
    let mut saw_topology_change = false;
    let mut prev_topology: Option<Vec<(u32, u64)>> = None;

    // Position pointer over the center of the card list (x=400, y=350) and scroll down smoothly.
    let move_msg = encode_client_message(&ClientMessage::PointerEvent {
        seq,
        kind: PointerKind::Move,
        button: 0,
        x: 400.0,
        y: 350.0,
        modifiers: 0,
    });
    ws_tx.send(WsMsg::Binary(move_msg.into())).await.unwrap();
    seq += 1;

    for step in 0..16 {
        // Mirror client-side optimistic local scroll prediction.
        let now = Instant::now();
        let scroll_id = renderer.scroll.hit_test(400.0, 350.0).unwrap_or(0);
        let (predicted_x, predicted_y, _) = renderer
            .scroll
            .apply_local_delta(scroll_id, 0.0, 28.0, seq, now);
        let wheel = encode_client_message(&ClientMessage::ScrollEvent {
            seq,
            scroll_id,
            x: 400.0,
            y: 350.0,
            delta_x: 0.0,
            delta_y: 28.0,
            predicted_x,
            predicted_y,
        });
        ws_tx.send(WsMsg::Binary(wheel.into())).await.unwrap();
        seq += 1;

        // Slightly nudge pointer so Chromium reliably updates :hover across cards during scroll.
        let pm = encode_client_message(&ClientMessage::PointerEvent {
            seq,
            kind: PointerKind::Move,
            button: 0,
            x: 400.0 + (step % 2) as f32,
            y: 350.0,
            modifiers: 0,
        });
        ws_tx.send(WsMsg::Binary(pm.into())).await.unwrap();
        seq += 1;

        let step_deadline = Instant::now() + Duration::from_millis(45);
        while Instant::now() < step_deadline {
            match tokio::time::timeout(Duration::from_millis(10), ws_rx.next()).await {
                Ok(Some(Ok(WsMsg::Binary(data)))) => {
                    if let Ok(msg) = decode_server_message(&data) {
                        let is_scene = matches!(msg, ServerMessage::SceneFrame { .. });
                        renderer.handle_message(msg, data.len());
                        if is_scene {
                            let scene = renderer.latest_scene.as_ref().unwrap();
                            // Every SceneFrame during scroll must keep exactly 1 backdrop quad.
                            let bd_count = scene
                                .layers
                                .iter()
                                .filter(|l| l.backdrop_blur_sigma > 0.0)
                                .count();
                            assert_eq!(bd_count, 1, "backdrop quad count drifted during scroll");

                            let topo: Vec<(u32, u64)> = scene
                                .layers
                                .iter()
                                .map(|l| match l.kind {
                                    LayerQuadKind::DisplayList { display_list_id } => {
                                        (l.layer_id, display_list_id)
                                    }
                                    LayerQuadKind::SolidColor { .. } => (l.layer_id, 0),
                                    LayerQuadKind::ExternalTexture { surface_id, .. } => {
                                        (l.layer_id, surface_id)
                                    }
                                })
                                .collect();
                            if prev_topology.as_ref().is_some_and(|p| p != &topo) {
                                saw_topology_change = true;
                            }
                            prev_topology = Some(topo);

                            // Render the frame with optimistic scroll active and verify:
                            // (a) No bottom background seam (bottom-left pixel stays darker radial gradient,
                            //     never jumps to flat clear_color #f4efe6 = (244,239,230)).
                            let png_bytes = target.render_png(&mut renderer, 1.0).unwrap();
                            let (w, h, rgba) = decode_png_rgba(&png_bytes);
                            let idx = (((h - 10) * w + 40) * 4) as usize;
                            let (r, g, b) = (rgba[idx], rgba[idx + 1], rgba[idx + 2]);
                            assert!(
                                r < 235 && b < 210,
                                "bottom-left pixel jumped to flat clear_color ({r},{g},{b}) during scroll step {step} — fixed background scrolled away!"
                            );

                            // (b) No card vanishes during :hover layer promotion/demotion:
                            //     Compare the card column (x=400) against the left margin (x=100)
                            //     across y=220..700. Card gaps are 10px; a vanished card produces
                            //     a >=64px run matching the bare page background.
                            let mut cur_bg_run = 0u32;
                            let mut max_bg_run = 0u32;
                            for y in 220..700 {
                                let ci = ((y * w + 400) * 4) as usize;
                                let mi = ((y * w + 100) * 4) as usize;
                                let dr = rgba[ci].abs_diff(rgba[mi]) as u32;
                                let dg = rgba[ci + 1].abs_diff(rgba[mi + 1]) as u32;
                                let db = rgba[ci + 2].abs_diff(rgba[mi + 2]) as u32;
                                if dr + dg + db < 18 {
                                    cur_bg_run += 1;
                                    max_bg_run = max_bg_run.max(cur_bg_run);
                                } else {
                                    cur_bg_run = 0;
                                }
                            }
                            assert!(
                                max_bg_run <= 28,
                                "detected {max_bg_run}px vertical gap in card column at step {step} — a hovered card vanished due to deferred DisplayList!"
                            );
                        }
                    }
                }
                _ => break,
            }
        }
    }

    assert!(
        saw_topology_change,
        "expected :hover filter/transform transitions during scroll to exercise layer promotion/demotion"
    );

    let _ = child.kill().await;
    fixture_task.abort();
}
