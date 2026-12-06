use std::sync::Arc;
use std::time::Duration;

use bvs_proto::bridge::{BridgeMsg, decode_bridge_msg, encode_bridge_msg};
use browsish_desktop::bridge::{
    APPLE_PASSWORDS_HOST, DeviceBridgeHandle, DeviceBridgeState, VIRTUAL_WEBAUTHN_HOST,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

async fn recv_bridge_msg(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
) -> BridgeMsg {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for bridge frame")
            .expect("stream ended")
            .expect("ws error");
        if let Message::Binary(bytes) = frame {
            let msg = decode_bridge_msg(&bytes).expect("decode bridge msg");
            if let BridgeMsg::Ping { timestamp_ms } = msg {
                ws.send(Message::Binary(
                    encode_bridge_msg(&BridgeMsg::Pong { timestamp_ms }).into(),
                ))
                .await
                .unwrap();
                continue;
            }
            return msg;
        }
    }
}

#[tokio::test]
async fn device_bridge_e2e_webauthn_security_and_graceful_apple_degradation() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/bridge/ws");

    let handle = DeviceBridgeHandle::spawn(Arc::new(|| {}));
    handle.configure(Some(ws_url));

    let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .expect("timed out waiting for DeviceBridgeHandle connect")
        .unwrap();
    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();

    // 1. Expect Hello from DeviceBridgeHandle
    let hello = recv_bridge_msg(&mut ws).await;
    match hello {
        BridgeMsg::Hello {
            available_hosts,
            webauthn_ready,
            ..
        } => {
            assert!(webauthn_ready);
            assert!(available_hosts.contains(&VIRTUAL_WEBAUTHN_HOST.to_owned()));
            let try_apple = std::env::var("BROWSISH_TRY_APPLE_PASSWORDS")
                .ok()
                .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
            if !try_apple {
                // Unentitled dev test binary must NOT advertise com.apple.passwordmanager as ready
                assert!(!available_hosts.contains(&APPLE_PASSWORDS_HOST.to_owned()));
            }
        }
        other => panic!("expected Hello, got {other:?}"),
    }

    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::HelloAck {
            daemon_version: "0.1.0-test".into(),
        })
        .into(),
    ))
    .await
    .unwrap();

    // Wait briefly for snapshot to update to Active
    tokio::time::sleep(Duration::from_millis(50)).await;
    let snap = handle.snapshot();
    assert_eq!(snap.state, DeviceBridgeState::Active);
    assert!(!snap.has_apple_browser_entitlement);

    // 2. Unauthorized extension origin on virtual WebAuthn host must be rejected cleanly
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmOpen {
            channel_id: 1,
            host_name: VIRTUAL_WEBAUTHN_HOST.into(),
            origin: "chrome-extension://evil0000000000000000000000000000/".into(),
        })
        .into(),
    ))
    .await
    .unwrap();
    match recv_bridge_msg(&mut ws).await {
        BridgeMsg::NmClose { channel_id, reason } => {
            assert_eq!(channel_id, 1);
            assert_eq!(reason, "origin_not_allowed");
        }
        other => panic!("expected NmClose for unauthorized origin, got {other:?}"),
    }

    // 3. Official Browsish WebAuthn extension opens cleanly, reports fallback backend & isUvpaa,
    //    and enforces defense-in-depth RP ID validation before touching biometrics
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmOpen {
            channel_id: 2,
            host_name: VIRTUAL_WEBAUTHN_HOST.into(),
            origin: "chrome-extension://iagklnaimhfefaiehblgbfcebkpllaom/".into(),
        })
        .into(),
    ))
    .await
    .unwrap();
    assert_eq!(
        recv_bridge_msg(&mut ws).await,
        BridgeMsg::NmOpenOk { channel_id: 2 }
    );

    // Send hello
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmData {
            channel_id: 2,
            payload: json!({"type": "hello", "version": 1}).to_string().into_bytes(),
        })
        .into(),
    ))
    .await
    .unwrap();
    match recv_bridge_msg(&mut ws).await {
        BridgeMsg::NmData {
            channel_id: 2,
            payload,
        } => {
            let v: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(v["type"], "ready");
            assert_eq!(v["webauthnReady"], true);
            assert_eq!(v["hasAppleEntitlement"], false);
            assert!(
                v["backend"] == "touch_id_fallback" || v["backend"] == "local_fallback",
                "expected fallback backend, got {v}"
            );
        }
        other => panic!("expected ready payload, got {other:?}"),
    }

    // Send isUvpaa
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmData {
            channel_id: 2,
            payload: json!({"type": "isUvpaa", "requestId": 7})
                .to_string()
                .into_bytes(),
        })
        .into(),
    ))
    .await
    .unwrap();
    match recv_bridge_msg(&mut ws).await {
        BridgeMsg::NmData {
            channel_id: 2,
            payload,
        } => {
            let v: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(v["type"], "isUvpaaResult");
            assert_eq!(v["requestId"], 7);
            assert!(v["isUvpaa"].is_boolean());
        }
        other => panic!("expected isUvpaaResult, got {other:?}"),
    }

    // Send spoofed RP ID create request -> must reject with SecurityError without prompting user
    let spoofed_details = json!({
        "origin": "https://evil.example",
        "publicKey": {
            "rp": { "id": "github.com", "name": "GitHub" },
            "user": { "id": "AQID", "name": "victim", "displayName": "Victim" },
            "challenge": "AQIDBA",
            "pubKeyCredParams": [{ "type": "public-key", "alg": -7 }]
        }
    })
    .to_string();
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmData {
            channel_id: 2,
            payload: json!({
                "type": "create",
                "requestId": 9,
                "requestDetailsJson": spoofed_details,
            })
            .to_string()
            .into_bytes(),
        })
        .into(),
    ))
    .await
    .unwrap();
    match recv_bridge_msg(&mut ws).await {
        BridgeMsg::NmData {
            channel_id: 2,
            payload,
        } => {
            let v: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(v["type"], "createResult");
            assert_eq!(v["requestId"], 9);
            assert_eq!(v["error"]["name"], "SecurityError");
        }
        other => panic!("expected SecurityError createResult, got {other:?}"),
    }

    // 4. Apple Passwords native host degrades gracefully without entitlement instead of AMFI SIGKILL crash
    ws.send(Message::Binary(
        encode_bridge_msg(&BridgeMsg::NmOpen {
            channel_id: 3,
            host_name: APPLE_PASSWORDS_HOST.into(),
            origin: "chrome-extension://pejdijmoenmkgeppbflobdenhhabjlaj/".into(),
        })
        .into(),
    ))
    .await
    .unwrap();
    match recv_bridge_msg(&mut ws).await {
        BridgeMsg::NmClose { channel_id, reason } => {
            assert_eq!(channel_id, 3);
            assert!(
                reason == "apple_entitlement_required"
                    || reason == "host_not_installed_or_not_allowed",
                "unexpected Apple Passwords close reason: {reason}"
            );
        }
        other => panic!("expected graceful NmClose for Apple Passwords, got {other:?}"),
    }

    handle.configure(None);
}
