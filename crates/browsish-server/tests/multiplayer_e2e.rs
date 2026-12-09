//! End-to-end multiplayer integration test over real WebSocket connections against
//! `browsish-server --synthetic`: verifies up to 4 seats, envelope viewport sizing,
//! live remote cursors/clicks/typing/presence updates, per-client scroll acks, and
//! automatic spectator promotion on disconnect.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use bvs_proto::{
    ClientMessage, KeyKind, PEER_FLAG_CURSOR_VISIBLE, PEER_FLAG_TYPING, PointerKind,
    SEAT_SPECTATOR, ServerMessage, decode_server_message, encode_client_message,
};

struct ServerGuard {
    child: Child,
}

impl Drop for ServerGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn wait_ready(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = s.write_all(
                format!(
                    "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            );
            let mut resp = String::new();
            let _ = s.read_to_string(&mut resp);
            if resp.contains("200 OK") {
                return;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("browsish-server did not become ready on port {port}");
}

struct WsClient {
    stream: TcpStream,
}

impl WsClient {
    fn connect(port: u16, viewer_name: Option<&str>) -> Self {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut req = format!(
            "GET /ws HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             Sec-WebSocket-Version: 13\r\n"
        );
        if let Some(name) = viewer_name {
            req.push_str(&format!("x-browsish-viewer-name: {name}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();

        let mut hdr = Vec::new();
        let mut b = [0u8; 1];
        while !hdr.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut b).unwrap();
            hdr.push(b[0]);
        }
        let head = String::from_utf8_lossy(&hdr);
        assert!(
            head.contains("101"),
            "expected 101 Switching Protocols, got: {head}"
        );
        let mut client = Self { stream };
        client.wait_for(|m| matches!(m, ServerMessage::HelloAck { .. }).then_some(()));
        client
    }

    fn send_msg(&mut self, msg: &ClientMessage) {
        let payload = encode_client_message(msg);
        let mask = [0x12u8, 0x34, 0x56, 0x78];
        let mut frame = Vec::with_capacity(14 + payload.len());
        frame.push(0x82); // FIN + Binary
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= 65535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        for (i, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask[i & 3]);
        }
        self.stream.write_all(&frame).unwrap();
    }

    fn read_msg(&mut self) -> ServerMessage {
        loop {
            let mut h2 = [0u8; 2];
            self.stream.read_exact(&mut h2).unwrap();
            let opcode = h2[0] & 0x0f;
            let masked = (h2[1] & 0x80) != 0;
            let mut len = (h2[1] & 0x7f) as usize;
            if len == 126 {
                let mut b = [0u8; 2];
                self.stream.read_exact(&mut b).unwrap();
                len = u16::from_be_bytes(b) as usize;
            } else if len == 127 {
                let mut b = [0u8; 8];
                self.stream.read_exact(&mut b).unwrap();
                len = u64::from_be_bytes(b) as usize;
            }
            let mut mask = [0u8; 4];
            if masked {
                self.stream.read_exact(&mut mask).unwrap();
            }
            let mut payload = vec![0u8; len];
            self.stream.read_exact(&mut payload).unwrap();
            if masked {
                for (i, byte) in payload.iter_mut().enumerate() {
                    *byte ^= mask[i & 3];
                }
            }
            if opcode == 0x02 {
                return decode_server_message(&payload).unwrap();
            }
            assert_ne!(opcode, 0x08, "unexpected websocket close");
        }
    }

    fn wait_for<F, T>(&mut self, mut pred: F) -> T
    where
        F: FnMut(&ServerMessage) -> Option<T>,
    {
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            let msg = self.read_msg();
            if let Some(found) = pred(&msg) {
                return found;
            }
        }
        panic!("timed out waiting for matching BVS server message");
    }
}

#[test]
fn four_player_multi_screen_multi_mouse_multi_input_and_spectator_promotion() {
    let port = free_port();
    let bin = env!("CARGO_BIN_EXE_browsish-server");
    let child = Command::new(bin)
        .args(["--synthetic", "--listen", &format!("127.0.0.1:{port}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn browsish-server");
    let _guard = ServerGuard { child };
    wait_ready(port);

    // Connect 4 seated players with 4 distinct screen sizes + a 5th overflow spectator.
    let mut p1 = WsClient::connect(port, Some("Alice"));
    let mut p2 = WsClient::connect(port, Some("Bob"));
    let mut p3 = WsClient::connect(port, Some("Cara"));
    let mut p4 = WsClient::connect(port, Some("Dan"));
    let mut p5 = WsClient::connect(port, Some("Eve"));

    p1.send_msg(&ClientMessage::ClientHello {
        viewport_w: 1440.0,
        viewport_h: 900.0,
        dpr: 2.0,
        client_name: "test-p1".into(),
    });
    p2.send_msg(&ClientMessage::ClientHello {
        viewport_w: 1280.0,
        viewport_h: 1080.0,
        dpr: 1.0,
        client_name: "test-p2".into(),
    });
    p3.send_msg(&ClientMessage::ClientHello {
        viewport_w: 1920.0,
        viewport_h: 800.0,
        dpr: 1.0,
        client_name: "test-p3".into(),
    });
    p4.send_msg(&ClientMessage::ClientHello {
        viewport_w: 390.0,
        viewport_h: 844.0,
        dpr: 3.0,
        client_name: "test-p4".into(),
    });
    // 5th viewer has a giant 4K viewport, which must NOT expand the 4-seat envelope while unseated.
    p5.send_msg(&ClientMessage::ClientHello {
        viewport_w: 3840.0,
        viewport_h: 2160.0,
        dpr: 2.0,
        client_name: "test-p5".into(),
    });

    // Verify SceneFrame renders at the 4-player envelope: max(1440, 1280, 1920, 390) x max(900, 1080, 800, 844) = 1920x1080.
    p1.wait_for(|m| match m {
        ServerMessage::SceneFrame {
            viewport_w,
            viewport_h,
            ..
        } if (*viewport_w - 1920.0).abs() < 1.0 && (*viewport_h - 1080.0).abs() < 1.0 => Some(()),
        _ => None,
    });

    // Verify P5 sees itself as spectator while P1..P4 occupy seats 0..3.
    let cara_seat = p5.wait_for(|m| match m {
        ServerMessage::MultiplayerState {
            self_peer_id,
            max_seats,
            shared_viewport_w,
            shared_viewport_h,
            peers,
        } if *max_seats == 4
            && (*shared_viewport_w - 1920.0).abs() < 1.0
            && (*shared_viewport_h - 1080.0).abs() < 1.0
            && peers.len() == 5
            && peers
                .iter()
                .find(|p| p.peer_id == *self_peer_id)
                .is_some_and(|p| p.seat == SEAT_SPECTATOR) =>
        {
            peers.iter().find(|p| p.name == "Cara").map(|p| p.seat)
        }
        _ => None,
    });
    assert!(cara_seat < 4, "Cara should hold an active seat, got {cara_seat}");

    // Multi-mouse + Multi-input: P2 clicks & types, P1 sees P2's cursor, click_seq, and typing flag.
    p2.send_msg(&ClientMessage::PointerEvent {
        seq: 10,
        kind: PointerKind::Down,
        button: 0,
        x: 640.0,
        y: 420.0,
        modifiers: 0,
    });
    p2.send_msg(&ClientMessage::KeyEvent {
        seq: 11,
        kind: KeyKind::Down,
        modifiers: 0,
        code: "KeyH".into(),
        key: "h".into(),
        text: "h".into(),
    });
    p1.wait_for(|m| match m {
        ServerMessage::MultiplayerState { peers, .. } => {
            peers.iter().find(|p| p.name == "Bob").and_then(|bob| {
                if (bob.cursor_x - 640.0).abs() < 0.5
                    && (bob.cursor_y - 420.0).abs() < 0.5
                    && bob.click_seq >= 1
                    && (bob.flags & PEER_FLAG_CURSOR_VISIBLE) != 0
                    && (bob.flags & PEER_FLAG_TYPING) != 0
                {
                    Some(())
                } else {
                    None
                }
            })
        }
        _ => None,
    });

    // Per-client scroll ack isolation: P1 scrolls at seq=500 while P2 scrolls at seq=12.
    p1.send_msg(&ClientMessage::ScrollEvent {
        seq: 500,
        scroll_id: 1,
        x: 200.0,
        y: 200.0,
        delta_x: 0.0,
        delta_y: 80.0,
        predicted_x: 0.0,
        predicted_y: 80.0,
    });
    p2.send_msg(&ClientMessage::ScrollEvent {
        seq: 12,
        scroll_id: 1,
        x: 300.0,
        y: 300.0,
        delta_x: 0.0,
        delta_y: 40.0,
        predicted_x: 0.0,
        predicted_y: 120.0,
    });
    let p1_ack = p1.wait_for(|m| match m {
        ServerMessage::SceneFrame { ack_input_seq, .. } if *ack_input_seq == 500 => {
            Some(*ack_input_seq)
        }
        _ => None,
    });
    let p2_ack = p2.wait_for(|m| match m {
        ServerMessage::SceneFrame { ack_input_seq, .. } if *ack_input_seq == 12 => {
            Some(*ack_input_seq)
        }
        _ => None,
    });
    assert_eq!(p1_ack, 500);
    assert_eq!(p2_ack, 12);

    // PresenceUpdate renames P2 and hides P2's cursor.
    p2.send_msg(&ClientMessage::PresenceUpdate {
        name: "Bobby".into(),
        cursor_visible: 0,
    });
    p1.wait_for(|m| match m {
        ServerMessage::MultiplayerState { peers, .. } => peers
            .iter()
            .find(|p| p.name == "Bobby")
            .and_then(|b| ((b.flags & PEER_FLAG_CURSOR_VISIBLE) == 0).then_some(())),
        _ => None,
    });

    // P3 disconnects -> P5 is auto-promoted into Cara's freed seat and envelope expands to 3840x2160!
    drop(p3);
    p5.wait_for(|m| match m {
        ServerMessage::MultiplayerState {
            self_peer_id,
            shared_viewport_w,
            shared_viewport_h,
            peers,
            ..
        } if (*shared_viewport_w - 3840.0).abs() < 1.0
            && (*shared_viewport_h - 2160.0).abs() < 1.0
            && peers
                .iter()
                .find(|p| p.peer_id == *self_peer_id)
                .is_some_and(|p| p.seat == cara_seat) =>
        {
            Some(())
        }
        _ => None,
    });

    // P5 disconnects -> envelope shrinks back to remaining 3 seats (1440x1080)!
    drop(p5);
    p1.wait_for(|m| match m {
        ServerMessage::SceneFrame {
            viewport_w,
            viewport_h,
            ..
        } if (*viewport_w - 1440.0).abs() < 1.0 && (*viewport_h - 1080.0).abs() < 1.0 => Some(()),
        _ => None,
    });

    // P2 scrolls down independently on browsish://demo (content_h = 3200) -> virtual Chrome
    // grows to 3200px and caps strictly at the page's real end (never extending past 3200px!).
    p2.send_msg(&ClientMessage::MultiplayerScroll { scroll_y: 2400.0 });
    let demo_h = p1.wait_for(|m| match m {
        ServerMessage::SceneFrame {
            viewport_w,
            viewport_h,
            ..
        } if (*viewport_w - 1440.0).abs() < 1.0 && (*viewport_h - 3200.0).abs() < 1.0 => {
            Some(*viewport_h)
        }
        _ => None,
    });
    assert!((demo_h - 3200.0).abs() < 1.0);

    // Navigate to browsish://stress (content_h = 148,120px) -> resets viewport to 1080,
    // and scrolling deep (y=4200) grows virtual Chrome past 6000px!
    p1.send_msg(&ClientMessage::Navigate {
        url: "browsish://stress".into(),
    });
    p1.wait_for(|m| match m {
        ServerMessage::SceneFrame {
            viewport_h,
            scroll_nodes,
            ..
        } if (*viewport_h - 1080.0).abs() < 1.0
            && scroll_nodes.first().is_some_and(|n| n.content_h > 10000.0) =>
        {
            Some(())
        }
        _ => None,
    });
    p2.send_msg(&ClientMessage::MultiplayerScroll { scroll_y: 4200.0 });
    let taller_h = p1.wait_for(|m| match m {
        ServerMessage::SceneFrame { viewport_h, .. } if *viewport_h >= 6000.0 => Some(*viewport_h),
        _ => None,
    });
    assert!(taller_h >= 6000.0);

    // P2 scrolls back to top -> virtual Chrome shrinks back to base envelope (1440x1080).
    p2.send_msg(&ClientMessage::MultiplayerScroll { scroll_y: 0.0 });
    p1.wait_for(|m| match m {
        ServerMessage::SceneFrame {
            viewport_w,
            viewport_h,
            ..
        } if (*viewport_w - 1440.0).abs() < 1.0 && (*viewport_h - 1080.0).abs() < 1.0 => Some(()),
        _ => None,
    });

    // P2 drops a Figma comment pin and sends a tab chat message -> P1 receives both in CollabState!
    p2.send_msg(&ClientMessage::CollabAction {
        payload_json: r##"{"type":"add_mark","tabId":1,"pageKey":"browsish://stress","kind":"comment","color":"#fb7185","points":[[320,240]],"text":"Check this chart!"}"##.into(),
    });
    p1.wait_for(|m| match m {
        ServerMessage::CollabState { tab_id, payload_json }
            if *tab_id == 1
                && payload_json.contains("Check this chart!")
                && payload_json.contains("\"pinNumber\":1") =>
        {
            Some(())
        }
        _ => None,
    });
    p1.send_msg(&ClientMessage::CollabAction {
        payload_json: r#"{"type":"send_chat","tabId":1,"text":"On it!"}"#.into(),
    });
    p2.wait_for(|m| match m {
        ServerMessage::CollabState { tab_id, payload_json }
            if *tab_id == 1 && payload_json.contains("On it!") =>
        {
            Some(())
        }
        _ => None,
    });

    drop(p4);
    drop(p2);
    drop(p1);
}
