use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use axum::Router;
use browsish_desktop::renderer::{BvsRenderer, HeadlessRenderTarget};
use browsish_fidelity::invariants::validate_cached_scene;
use browsish_fidelity::metrics::{RgbaImage, compare};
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

fn pixel_rgb(rgba: &[u8], w: u32, x: u32, y: u32) -> (u8, u8, u8) {
    let idx = ((y * w + x) * 4) as usize;
    (rgba[idx], rgba[idx + 1], rgba[idx + 2])
}

/// Offline end-to-end reproducer for non-origin RenderSurface clipping bugs:
/// 1. Centered modal inside a non-origin RenderSurface (ChatGPT login modal blank grey box)
/// 2. Focused contenteditable text caret inside a bottom-anchored backdrop-filter composer pill
///    (ChatGPT textbox missing blinking caret)
/// 3. Offset overflow:hidden RenderSurface clipping an overflowing child without clipping visible
///    content or leaking overflow
/// 4. Completely clipped-out backdrop-filter/composited child not leaking unclipped
#[tokio::test]
async fn non_origin_rendersurface_clips_modal_and_caret_render_correctly() {
    let Some(bin) = resolve_single_binary() else {
        eprintln!(
            "skipping rendersurface_clip_repro: set BROWSISH_SINGLE_BINARY or build local Chromium"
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

    let start_url =
        format!("http://127.0.0.1:{fixture_port}/09_rendersurface_clips_and_caret.html");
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
        client_name: "rendersurface-clip-repro".into(),
    });
    ws_tx.send(WsMsg::Binary(hello.into())).await.unwrap();

    let mut renderer = BvsRenderer::new();
    let mut target = HeadlessRenderTarget::new(1280, 800).expect("headless render target");

    // Wait for initial scene to settle.
    let load_deadline = Instant::now() + Duration::from_secs(15);
    let mut loaded = false;
    while Instant::now() < load_deadline {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(250), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            renderer.handle_message(msg, data.len());
            if let Some(scene) = &renderer.latest_scene
                && scene.layers.len() >= 5
                && scene.layers.iter().any(|l| l.backdrop_blur_sigma > 0.0)
            {
                loaded = true;
                break;
            }
        }
    }
    assert!(loaded, "initial fixture scene did not load in time");

    // Click inside the bottom composer editor at (460, 732) to guarantee focus and caret start.
    for (seq, kind) in [(1u64, PointerKind::Down), (2u64, PointerKind::Up)] {
        let msg = encode_client_message(&ClientMessage::PointerEvent {
            seq,
            kind,
            button: 0,
            x: 460.0,
            y: 732.0,
            modifiers: 0,
        });
        ws_tx.send(WsMsg::Binary(msg.into())).await.unwrap();
    }

    // Collect frames for 1.3s (covers at least one full caret blink on/off cycle).
    let mut saw_caret_layer_on = false;
    let mut saw_caret_pixels_visible = false;
    let mut saw_caret_pixels_off = false;
    let watch_until = Instant::now() + Duration::from_millis(1300);

    while Instant::now() < watch_until {
        if let Ok(Some(Ok(WsMsg::Binary(data)))) =
            tokio::time::timeout(Duration::from_millis(80), ws_rx.next()).await
            && let Ok(msg) = decode_server_message(&data)
        {
            let is_scene = matches!(msg, ServerMessage::SceneFrame { .. });
            renderer.handle_message(msg, data.len());
            if !is_scene {
                continue;
            }
            let scene = renderer.latest_scene.as_ref().unwrap();
            // Structural invariant: any thin SolidColor caret layer in the bottom composer
            // (y in 700..764) MUST have its screen-space clip_rect intersect its own screen rect.
            for layer in &scene.layers {
                if let LayerQuadKind::SolidColor { rect, .. } = layer.kind
                    && rect.width() <= 4.0
                    && rect.height() >= 10.0
                    && rect.height() <= 40.0
                    && layer.transform[5] >= 700.0
                    && layer.transform[5] <= 764.0
                {
                    if let Some(cr) = layer.clip_rect {
                        let lx0 = layer.transform[2] + rect.left;
                        let ly0 = layer.transform[5] + rect.top;
                        let lx1 = layer.transform[2] + rect.right;
                        let ly1 = layer.transform[5] + rect.bottom;
                        assert!(
                            cr.left < lx1 && cr.right > lx0 && cr.top < ly1 && cr.bottom > ly0,
                            "caret layer {} at screen [{lx0},{ly0},{lx1},{ly1}] has disjoint clip_rect {cr:?} (target RenderSurface space leaked instead of screen space!)",
                            layer.layer_id
                        );
                    }
                    if layer.opacity > 0.5 {
                        saw_caret_layer_on = true;
                    }
                }
            }

            let png_bytes = target.render_png(&mut renderer, 1.0).unwrap();
            let (w, _h, rgba) = decode_png_rgba(&png_bytes);
            // Look for bright caret column after "hello" inside composer (x=420..470, y=720..744).
            let mut max_tall_bright_col = 0u32;
            for x in 420..470 {
                let mut col_bright = 0u32;
                for y in 720..744 {
                    let (r, g, b) = pixel_rgb(&rgba, w, x, y);
                    if r > 200 && g > 200 && b > 200 {
                        col_bright += 1;
                    }
                }
                max_tall_bright_col = max_tall_bright_col.max(col_bright);
            }
            if max_tall_bright_col >= 14 {
                saw_caret_pixels_visible = true;
            } else {
                saw_caret_pixels_off = true;
            }
        }
    }

    let png_bytes = target.render_png(&mut renderer, 1.0).unwrap();
    let (w, _h, rgba) = decode_png_rgba(&png_bytes);

    // 1. Centered modal CTA button ("Continue", white #ffffff) inside non-origin RenderSurface
    //    at x=480..800, y=310..380 MUST be visible (not clipped away at x=400!).
    let mut white_cta_pixels = 0u32;
    for y in 260..450 {
        for x in 500..780 {
            let (r, g, b) = pixel_rgb(&rgba, w, x, y);
            if r > 235 && g > 235 && b > 235 {
                white_cta_pixels += 1;
            }
        }
    }
    assert!(
        white_cta_pixels > 5000,
        "centered modal CTA button inside non-origin RenderSurface was clipped away! white_cta_pixels={white_cta_pixels}"
    );

    // 2. Bottom composer text ("hello") and blinking caret inside backdrop-filter pill.
    let mut hello_bright_pixels = 0u32;
    for y in 718..748 {
        for x in 384..435 {
            let (r, g, b) = pixel_rgb(&rgba, w, x, y);
            if r > 180 && g > 180 && b > 180 {
                hello_bright_pixels += 1;
            }
        }
    }
    assert!(
        hello_bright_pixels > 40,
        "bottom backdrop-filter composer text 'hello' was clipped away! hello_bright_pixels={hello_bright_pixels}"
    );
    assert!(
        saw_caret_layer_on && saw_caret_pixels_visible,
        "text caret inside bottom backdrop-filter composer was not visible! saw_caret_layer_on={saw_caret_layer_on} saw_caret_pixels_visible={saw_caret_pixels_visible} saw_caret_pixels_off={saw_caret_pixels_off}"
    );

    // 3. Offset overflow:hidden RenderSurface card: green bar inside (x=150, y=230) visible,
    //    red overflow below (x=150, y=400) clipped out.
    let (gr, gg, gb) = pixel_rgb(&rgba, w, 150, 230);
    assert!(
        gg > 170 && gr < 80 && gb < 130,
        "green bar inside offset RenderSurface overflow:hidden card was clipped! rgb=({gr},{gg},{gb})"
    );
    let (rr, rg, rb) = pixel_rgb(&rgba, w, 150, 400);
    assert!(
        rr < 80 && rg < 80 && rb < 80,
        "red overflow outside offset RenderSurface overflow:hidden card leaked! rgb=({rr},{rg},{rb})"
    );

    // 4. Completely clipped-out magenta child (top:140 inside 80px overflow:hidden at y=500)
    //    must NOT leak at (140, 660).
    let (mr, mg, mb) = pixel_rgb(&rgba, w, 140, 660);
    assert!(
        !(mr > 180 && mb > 180 && mg < 80),
        "completely clipped-out child leaked unclipped magenta at (140,660)! rgb=({mr},{mg},{mb})"
    );

    // 5. Single-axis overflow-x: clip (x=940..1080, y=180..320): green inside at (1000, 240)
    //    MUST be visible, red outside at (1140, 240) MUST be clipped!
    let (og_r, og_g, og_b) = pixel_rgb(&rgba, w, 1000, 240);
    assert!(
        og_g > 170 && og_r < 80 && og_b < 130,
        "green bar inside overflow-x:clip was missing! rgb=({og_r},{og_g},{og_b})"
    );
    let (or_r, or_g, or_b) = pixel_rgb(&rgba, w, 1140, 240);
    assert!(
        or_r < 80 && or_g < 80 && or_b < 80,
        "red overflow outside single-axis overflow-x:clip leaked! rgb=({or_r},{or_g},{or_b})"
    );

    // 6. Ancestor EffectNode with filter: blur(8px) wrapping a nested composited child with its
    //    own EffectNode (opacity: 0.95): the emitted layer at (960, 420) MUST inherit blur > 0.
    let scene = renderer.latest_scene.as_ref().unwrap();
    let violations = validate_cached_scene(scene);
    assert!(
        violations.is_empty(),
        "SceneFrame invariant violations detected: {violations:#?}"
    );
    let nested_blur_layer = scene
        .layers
        .iter()
        .find(|l| (l.transform[2] - 960.0).abs() <= 25.0 && (l.transform[5] - 420.0).abs() <= 25.0);
    assert!(
        nested_blur_layer.is_some_and(|l| l.filter_blur_sigma >= 4.0),
        "nested composited child inside ancestor filter:blur(8px) lost its blur! layer={nested_blur_layer:?}"
    );

    // 7. Full-frame visual fidelity against Chromium's own rasterized /api/reference.png.
    let mut ref_stream = TcpStream::connect(("127.0.0.1", srv_port)).await.unwrap();
    ref_stream
        .write_all(
            b"GET /api/reference.png HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    let mut ref_raw = Vec::new();
    ref_stream.read_to_end(&mut ref_raw).await.unwrap();
    let hdr_end = ref_raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("valid HTTP response from /api/reference.png");
    let ref_png = &ref_raw[hdr_end + 4..];
    let ref_img = RgbaImage::decode_png(ref_png).expect("decode reference PNG");
    let cand_img = RgbaImage::decode_png(&png_bytes).expect("decode candidate PNG");
    let metrics = compare(&ref_img, &cand_img).expect("compare ref vs cand");
    assert!(
        metrics.ssim >= 0.985,
        "visual fidelity regression on 09_rendersurface_clips_and_caret.html: ssim={:.4}, diff32={:.2}%",
        metrics.ssim,
        metrics.diff32_pct
    );

    let _ = child.kill().await;
    fixture_task.abort();
}
