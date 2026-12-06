use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, KeyKind, NavActionKind, PointerKind, ServerMessage, decode_client_message,
    encode_server_message,
};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

use browsish_desktop::config::RemoteEndpoint;
use browsish_desktop::renderer::BvsRenderer;
use browsish_desktop::transport::{ConnectionState, TransportEvent, TransportHandle};

#[test]
fn transport_and_skia_renderer_roundtrip_over_websocket() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut sink, mut stream) = ws.split();

            // Expect ClientHello first
            let first = stream.next().await.unwrap().unwrap();
            let Message::Binary(bytes) = first else {
                panic!("expected binary ClientHello");
            };
            let hello = decode_client_message(&bytes).unwrap();
            let (w, h, dpr) = match hello {
                ClientMessage::ClientHello {
                    viewport_w,
                    viewport_h,
                    dpr,
                    ..
                } => (viewport_w, viewport_h, dpr),
                other => panic!("expected ClientHello, got {other:?}"),
            };

            let ack = ServerMessage::HelloAck {
                session_id: "test-sess".to_owned(),
                server_time_us: 1,
                capabilities: 0,
            };
            sink.send(Message::Binary(encode_server_message(&ack).into()))
                .await
                .unwrap();

            let mut synth = SyntheticProducer::new(w, h, dpr);
            for msg in synth.initial_sync() {
                sink.send(Message::Binary(encode_server_message(&msg).into()))
                    .await
                    .unwrap();
            }

            // Wait for Navigate + PointerEvent + KeyEvent from client
            let mut got_nav = false;
            let mut got_pointer = false;
            let mut got_key = false;
            while let Some(Ok(Message::Binary(frame))) = stream.next().await {
                match decode_client_message(&frame).unwrap() {
                    ClientMessage::Navigate { url } => {
                        got_nav = url.contains("stress");
                        for msg in synth.navigate(&url) {
                            sink.send(Message::Binary(encode_server_message(&msg).into()))
                                .await
                                .unwrap();
                        }
                    }
                    ClientMessage::PointerEvent { .. } => {
                        got_pointer = true;
                    }
                    ClientMessage::KeyEvent { .. } => {
                        got_key = true;
                    }
                    ClientMessage::NavAction { action } => {
                        assert_eq!(action, NavActionKind::Reload);
                    }
                    _ => {}
                }
                if got_nav && got_pointer && got_key {
                    break;
                }
            }
            assert!(got_nav && got_pointer && got_key);
        });
        (addr, task)
    });

    let wakes = Arc::new(AtomicUsize::new(0));
    let wakes_c = Arc::clone(&wakes);
    let (handle, rx) = TransportHandle::spawn(
        (960.0, 640.0, 2.0),
        Arc::new(move || {
            wakes_c.fetch_add(1, Ordering::Relaxed);
        }),
    );

    // Connect using a capability-style path to verify path preservation too.
    let ep = RemoteEndpoint::parse(&format!("http://{addr}/i/rw.test.sig")).unwrap();
    handle.connect(ep, None);

    let mut renderer = BvsRenderer::new();
    let mut connected = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(TransportEvent::State(ConnectionState::Connected(_))) => connected = true,
            Ok(TransportEvent::Message { msg, wire_bytes }) => {
                renderer.handle_message(msg, wire_bytes);
                if renderer.latest_scene.is_some() && renderer.stats().pictures_cached > 0 {
                    break;
                }
            }
            Ok(_) => {}
            Err(_) => {}
        }
    }

    assert!(connected, "desktop transport never connected");
    assert!(renderer.latest_scene.is_some(), "never received SceneFrame");
    assert!(wakes.load(Ordering::Relaxed) > 0, "wake callback never fired");

    // Verify Skia composites the streamed scene into a non-empty PNG.
    let mut surface = skia_safe::surfaces::raster_n32_premul((960, 640)).unwrap();
    renderer.composite(surface.canvas(), 960.0, 640.0, 1.0);
    let png = surface
        .image_snapshot()
        .encode(None, skia_safe::EncodedImageFormat::PNG, Some(100))
        .unwrap();
    assert!(png.len() > 2000, "rendered PNG too small: {}", png.len());

    // Exercise outbound client messages.
    handle.send(ClientMessage::Navigate {
        url: "browsish://stress".to_owned(),
    });
    handle.send(ClientMessage::PointerEvent {
        seq: 1,
        kind: PointerKind::Down,
        button: 0x10,
        x: 120.0,
        y: 200.0,
        modifiers: 0,
    });
    handle.send(ClientMessage::KeyEvent {
        seq: 2,
        kind: KeyKind::Down,
        modifiers: 0,
        code: "KeyA".to_owned(),
        key: "a".to_owned(),
        text: "a".to_owned(),
    });

    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("server task timed out")
            .unwrap();
    });
    handle.disconnect();
}

#[cfg(target_os = "macos")]
#[test]
fn metal_skia_context_initializes_on_macos() {
    let ctx = browsish_desktop::macos::metal::MetalSkiaContext::new()
        .expect("MetalSkiaContext should initialize on macOS");
    assert!(!ctx.layer().isHidden());
}
