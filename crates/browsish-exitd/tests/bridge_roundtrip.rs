use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use bvs_proto::bridge::{BridgeMsg, decode_bridge_msg, encode_bridge_msg};
use browsish_exitd::bridge::spawn_nm_socket_listener;
use browsish_exitd::{ExitdState, build_router};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio_tungstenite::tungstenite::Message;

fn temp_sock_path(name: &str) -> PathBuf {
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .subsec_nanos();
    PathBuf::from(format!("/tmp/bnm-{name}-{pid}-{nanos}.sock"))
}

#[tokio::test]
async fn nm_bridge_degrades_gracefully_without_desktop() {
    let state = ExitdState::new("exit0", 1000);
    let sock_path = temp_sock_path("no-desktop");
    let _sock_handle = spawn_nm_socket_listener(Arc::clone(&state.bridge), sock_path.clone())
        .expect("bind test nm.sock");

    let bin = env!("CARGO_BIN_EXE_browsish-nm-bridge");
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(bin)
            .arg("chrome-extension://pejdijmoenmkgeppbflobdenhhabjlaj/")
            .env("BROWSISH_NM_HOST", "com.apple.passwordmanager")
            .env("BROWSISH_NM_SOCK", &sock_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output(),
    )
    .await
    .expect("shim timed out")
    .expect("spawn shim");

    let _ = std::fs::remove_file(&sock_path);
    assert!(output.status.success(), "shim should exit 0 gracefully");
    assert!(output.stdout.is_empty(), "no corrupted stdout bytes");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("desktop_not_connected"),
        "expected graceful unavailable message, got: {stderr}"
    );
}

#[tokio::test]
async fn nm_bridge_roundtrips_chrome_frames_through_ws() {
    let state = ExitdState::new("exit0", 1000);
    let sock_path = temp_sock_path("roundtrip");
    let _sock_handle = spawn_nm_socket_listener(Arc::clone(&state.bridge), sock_path.clone())
        .expect("bind test nm.sock");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = build_router(Arc::clone(&state));
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // Connect mock desktop bridge WS
    let ws_url = format!("ws://{addr}/bridge/ws");
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::Hello {
            client_name: "TestMac".into(),
            available_hosts: vec![
                "com.1password.1password".into(),
                "com.semistrict.browsish.webauthn".into(),
            ],
            webauthn_ready: true,
        })
        .into(),
    ))
    .await
    .unwrap();

    // Expect HelloAck
    let ack_frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Binary(ack_bytes) = ack_frame else {
        panic!("expected binary HelloAck");
    };
    assert!(matches!(
        decode_bridge_msg(&ack_bytes).unwrap(),
        BridgeMsg::HelloAck { .. }
    ));

    let status = state.bridge.status().await;
    assert!(status.connected);
    assert!(status.webauthn_ready);
    assert_eq!(status.client_name.as_deref(), Some("TestMac"));

    // Spawn real browsish-nm-bridge process simulating Chrome connecting to a native host
    let bin = env!("CARGO_BIN_EXE_browsish-nm-bridge");
    let mut child = Command::new(bin)
        .arg("chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/")
        .env("BROWSISH_NM_HOST", "com.1password.1password")
        .env("BROWSISH_NM_SOCK", &sock_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn shim");

    // Desktop receives NmOpen
    let channel_id = loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Binary(bytes) = frame {
            match decode_bridge_msg(&bytes).unwrap() {
                BridgeMsg::Ping { timestamp_ms } => {
                    ws.send(Message::Binary(
                        encode_bridge_msg(&BridgeMsg::Pong { timestamp_ms }).into(),
                    ))
                    .await
                    .unwrap();
                }
                BridgeMsg::NmOpen {
                    channel_id,
                    host_name,
                    origin,
                } => {
                    assert_eq!(host_name, "com.1password.1password");
                    assert_eq!(origin, "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/");
                    break channel_id;
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    };

    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmOpenOk { channel_id }).into(),
    ))
    .await
    .unwrap();

    // Chrome writes a u32le-prefixed JSON message to shim stdin
    let mut child_stdin = child.stdin.take().unwrap();
    let mut child_stdout = child.stdout.take().unwrap();
    let req_json = br#"{"type":"ping","id":1}"#;
    child_stdin
        .write_all(&(req_json.len() as u32).to_le_bytes())
        .await
        .unwrap();
    child_stdin.write_all(req_json).await.unwrap();
    child_stdin.flush().await.unwrap();

    // Desktop receives NmData and replies with NmData
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Binary(bytes) = frame {
            match decode_bridge_msg(&bytes).unwrap() {
                BridgeMsg::NmData {
                    channel_id: cid,
                    payload,
                } => {
                    assert_eq!(cid, channel_id);
                    assert_eq!(payload, req_json);
                    break;
                }
                BridgeMsg::Ping { timestamp_ms } => {
                    ws.send(Message::Binary(
                        encode_bridge_msg(&BridgeMsg::Pong { timestamp_ms }).into(),
                    ))
                    .await
                    .unwrap();
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    let resp_json = br#"{"type":"pong","id":1,"ok":true}"#;
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmData {
            channel_id,
            payload: resp_json.to_vec(),
        })
        .into(),
    ))
    .await
    .unwrap();

    let mut len_buf = [0u8; 4];
    tokio::time::timeout(Duration::from_secs(3), child_stdout.read_exact(&mut len_buf))
        .await
        .unwrap()
        .unwrap();
    let resp_len = u32::from_le_bytes(len_buf) as usize;
    let mut got = vec![0u8; resp_len];
    child_stdout.read_exact(&mut got).await.unwrap();
    assert_eq!(got, resp_json);

    // Close Chrome stdin -> desktop receives NmClose
    drop(child_stdin);
    let close_msg = loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Binary(bytes) = frame {
            match decode_bridge_msg(&bytes).unwrap() {
                BridgeMsg::NmClose {
                    channel_id: cid,
                    reason,
                } => break (cid, reason),
                BridgeMsg::Ping { .. } => {}
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    };
    assert_eq!(close_msg.0, channel_id);
    assert!(!close_msg.1.is_empty());

    let _ = child.wait().await;
    server.abort();
    let _ = std::fs::remove_file(&sock_path);
}
