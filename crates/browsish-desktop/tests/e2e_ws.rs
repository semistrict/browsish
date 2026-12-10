use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
    let wake_flag = Arc::new(AtomicBool::new(false));
    let (handle, rx) = TransportHandle::spawn(
        (960.0, 640.0, 2.0),
        Arc::clone(&wake_flag),
        Arc::new(move || {
            wakes_c.fetch_add(1, Ordering::Relaxed);
        }),
    );

    // Connect using a capability-style path to verify path preservation too.
    let ep = RemoteEndpoint::parse(&format!("http://{addr}/i/rw.test.sig")).unwrap();
    handle.connect(ep, None, false, None, None, None, None);

    let mut renderer = BvsRenderer::new();
    let mut connected = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        wake_flag.store(false, Ordering::Release);
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(TransportEvent::State(
                ConnectionState::Connected { .. } | ConnectionState::WaitingForFirstFrame { .. },
            )) => connected = true,
            Ok(TransportEvent::Message {
                msg, wire_bytes, ..
            }) => {
                renderer.handle_message(msg, wire_bytes);
                if renderer.latest_scene.is_some() && renderer.stats().pictures_cached > 0 {
                    break;
                }
            }
            Ok(TransportEvent::RawDisplayList {
                display_list_id,
                payload,
                wire_bytes,
                ..
            }) => {
                renderer.define_display_list_raw(display_list_id, payload, wire_bytes);
                if renderer.latest_scene.is_some() && renderer.stats().pictures_cached > 0 {
                    break;
                }
            }
            Ok(TransportEvent::DecodedImage {
                image_id,
                width,
                height,
                declared_w,
                declared_h,
                bgra_premul,
                wire_bytes,
                ..
            }) => {
                renderer.define_predecoded_image(
                    image_id,
                    width,
                    height,
                    declared_w,
                    declared_h,
                    &bgra_premul,
                    wire_bytes,
                );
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

#[test]
fn cloud_oauth_pkce_and_mcp_instance_discovery_roundtrip() {
    use browsish_desktop::cloud::{
        build_http_client, discover_cloud_auth, get_browser, reset_browser, sign_in_interactive,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let origin_srv = origin.clone();

        let server = tokio::spawn(async move {
            for _ in 0..6 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let first = req.lines().next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let (status, body) = match (method, path) {
                    ("GET", "/.well-known/oauth-protected-resource/mcp") => (
                        "200 OK",
                        format!(
                            r#"{{"resource":"{origin_srv}/mcp","authorization_servers":["{origin_srv}"]}}"#
                        ),
                    ),
                    ("GET", "/.well-known/oauth-authorization-server") => (
                        "200 OK",
                        format!(
                            r#"{{"authorization_endpoint":"{origin_srv}/oauth/authorize","token_endpoint":"{origin_srv}/oauth/token","registration_endpoint":"{origin_srv}/oauth/register"}}"#
                        ),
                    ),
                    ("POST", "/oauth/register") => {
                        ("200 OK", r#"{"client_id":"browsish-desktop-test-client"}"#.to_owned())
                    }
                    ("POST", "/oauth/token") => (
                        "200 OK",
                        r#"{"access_token":"tok-access-1","refresh_token":"tok-refresh-1","expires_in":3600}"#
                            .to_owned(),
                    ),
                    ("POST", "/mcp") => {
                        assert!(
                            req.contains("authorization: Bearer tok-access-1")
                                || req.contains("Authorization: Bearer tok-access-1")
                        );
                        if req.contains("browsish_reset_browser") {
                            let inner = serde_json::json!({
                                "browser": {
                                    "slug": "default",
                                    "instanceId": "u-inst-1",
                                    "label": "Browser",
                                    "running": false,
                                    "selected": true,
                                    "readWriteUrl": format!("{origin_srv}/i/rw.u-inst-1.sig/")
                                },
                                "reset": true
                            })
                            .to_string();
                            (
                                "200 OK",
                                serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": 1,
                                    "result": { "content": [{ "type": "text", "text": inner }] }
                                })
                                .to_string(),
                            )
                        } else {
                            let inner = serde_json::json!({
                                "browser": {
                                    "slug": "default",
                                    "instanceId": "u-inst-1",
                                    "label": "Browser",
                                    "running": true,
                                    "selected": true,
                                    "readWriteUrl": format!("{origin_srv}/i/rw.u-inst-1.sig/")
                                },
                                "tabs": []
                            })
                            .to_string();
                            (
                                "200 OK",
                                serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": 1,
                                    "result": { "content": [{ "type": "text", "text": inner }] }
                                })
                                .to_string(),
                            )
                        }
                    }
                    _ => ("404 Not Found", "{}".to_owned()),
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let http = build_http_client();
        let disc = discover_cloud_auth(&http, &origin)
            .await
            .unwrap()
            .expect("discovery should succeed");
        assert_eq!(disc.resource, format!("{origin}/mcp"));

        let session = sign_in_interactive(&http, &origin, &disc, |auth_url| {
            // Simulate browser completing Bouncer login and redirecting to loopback callback.
            let parsed = url::Url::parse(auth_url).unwrap();
            let params: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            let redirect_uri = params.get("redirect_uri").unwrap().clone();
            let state = params.get("state").unwrap().clone();
            assert_eq!(params.get("code_challenge_method").unwrap(), "S256");
            assert_eq!(params.get("client_id").unwrap(), "browsish-desktop-test-client");
            let cb_url = format!("{redirect_uri}?code=auth-code-xyz&state={state}");
            tokio::spawn(async move {
                let c = build_http_client();
                let r = c.get(&cb_url).send().await.unwrap();
                assert_eq!(r.status().as_u16(), 200);
            });
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(session.access_token, "tok-access-1");
        assert_eq!(session.refresh_token.as_deref(), Some("tok-refresh-1"));

        let status = get_browser(&http, &origin, &session.access_token, false)
            .await
            .unwrap();
        assert_eq!(status.browser.slug, "default");
        assert_eq!(status.browser.running, true);

        let reset = reset_browser(&http, &origin, &session.access_token)
            .await
            .unwrap();
        assert!(reset.reset);
        assert_eq!(reset.browser.running, false);

        server.await.unwrap();
    });
}

#[test]
fn pointer_and_resize_events_during_slow_connect_never_cancel_handshake() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let accept_count = Arc::new(AtomicUsize::new(0));
    let accept_count_srv = Arc::clone(&accept_count);
    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            accept_count_srv.fetch_add(1, Ordering::SeqCst);
            // Simulate a slow container wake before completing WS upgrade.
            tokio::time::sleep(Duration::from_millis(350)).await;
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut sink, mut stream) = ws.split();
            let first = stream.next().await.unwrap().unwrap();
            assert!(matches!(first, Message::Binary(_)));
            let ack = ServerMessage::HelloAck {
                session_id: "slow-wake".to_owned(),
                server_time_us: 1,
                capabilities: 0,
            };
            sink.send(Message::Binary(encode_server_message(&ack).into()))
                .await
                .unwrap();
        });
        (addr, task)
    });

    let wake_flag = Arc::new(AtomicBool::new(false));
    let (handle, rx) = TransportHandle::spawn(
        (960.0, 640.0, 2.0),
        Arc::clone(&wake_flag),
        Arc::new(|| {}),
    );
    let ep = RemoteEndpoint::parse(&format!("http://{addr}/i/rw.slow.sig")).unwrap();
    handle.connect(ep, Some("Work".to_owned()), true, None, None, None, None);

    // Spam pointer moves & viewport resizes while the handshake is sleeping 350ms.
    for i in 0..25 {
        handle.send(ClientMessage::PointerEvent {
            seq: i,
            kind: PointerKind::Move,
            button: 0,
            x: i as f32 * 5.0,
            y: 100.0,
            modifiers: 0,
        });
        handle.update_viewport(1000.0 + i as f32, 700.0, 2.0);
        std::thread::sleep(Duration::from_millis(10));
    }

    let mut got_hello_ack = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        wake_flag.store(false, Ordering::Release);
        if let Ok(TransportEvent::Message {
            msg: ServerMessage::HelloAck { .. },
            ..
        }) = rx.recv_timeout(Duration::from_millis(100))
        {
            got_hello_ack = true;
            break;
        }
    }
    assert!(got_hello_ack, "handshake was interrupted by input events");
    assert_eq!(
        accept_count.load(Ordering::SeqCst),
        1,
        "server should only have received 1 connection attempt"
    );
    rt.block_on(async { server_task.await.unwrap() });
    handle.disconnect();
}

#[cfg(target_os = "macos")]
#[test]
fn metal_skia_context_initializes_on_macos() {
    let ctx = browsish_desktop::macos::metal::MetalSkiaContext::new()
        .expect("MetalSkiaContext should initialize on macOS");
    assert!(!ctx.layer().isHidden());
}
