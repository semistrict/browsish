mod font_subsetter;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use bvs_proto::{
    BVS_MAGIC, BVS_VERSION, ClientMessage, CursorKind, KeyKind, MSG_DEFINE_DISPLAY_LIST,
    MSG_DEFINE_FONT, MSG_EVICT_RESOURCES, MSG_SCENE_FRAME, NavActionKind, PointerKind,
    ServerMessage, encode_server_message,
};
use font_subsetter::FontSubsetter;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message as WsMsg;

const FLAG_ZSTD: u8 = 1 << 0;
const ZSTD_THRESHOLD: usize = 256;

#[derive(Debug, Error)]
pub enum ChromiumError {
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("cdp connection failed: {0}")]
    Cdp(String),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Drives a patched `headless_shell` process:
/// - Control plane: stock CDP WebSocket (navigation, resize, mouse/wheel/key input, page metadata)
/// - Data plane: Unix domain socket receiving raw BVS v1 frames emitted from Chromium's `cc` compositor
pub struct ChromiumSession {
    child: Child,
    socket_path: PathBuf,
    cdp_tx: mpsc::UnboundedSender<Value>,
    next_cdp_id: Arc<AtomicU64>,
    pending_scroll_acks: Arc<Mutex<HashMap<u64, u64>>>,
    pending_cdp_calls: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    _tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl ChromiumSession {
    pub async fn spawn(
        chromium_bin: &Path,
        session_id: &str,
        initial_url: &str,
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        out_tx: mpsc::Sender<Vec<u8>>,
    ) -> Result<Self, ChromiumError> {
        let socket_path = std::env::temp_dir().join(format!("browsish-{session_id}.sock"));
        let _ = std::fs::remove_file(&socket_path);
        let unix_listener = UnixListener::bind(&socket_path)?;

        // Pick a free ephemeral localhost port for CDP
        let cdp_port = {
            let probe = TcpListener::bind("127.0.0.1:0").await?;
            probe.local_addr()?.port()
        };

        let w = (viewport_w.round() as u32).max(320);
        let h = (viewport_h.round() as u32).max(240);

        tracing::info!(
            bin = %chromium_bin.display(),
            socket = %socket_path.display(),
            cdp_port,
            w,
            h,
            dpr,
            "spawning browsish-chromium headless_shell"
        );

        let mut cmd = Command::new(chromium_bin);
        cmd.env("BROWSISH_SOCKET", &socket_path)
            .arg("--no-sandbox")
            .arg("--disable-gpu")
            .arg("--disable-gpu-sandbox")
            .arg("--disable-dev-shm-usage")
            .arg(format!("--remote-debugging-port={cdp_port}"))
            .arg(format!("--window-size={w},{h}"));
        if std::env::var("BROWSISH_OFFLINE").as_deref() == Ok("1") {
            cmd.arg("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost");
        }
        let child = cmd
            .arg(initial_url)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;

        let acked_input_seq = Arc::new(AtomicU64::new(0));
        let pending_scroll_acks: Arc<Mutex<HashMap<u64, u64>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_cdp_calls: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let font_subsetter = Arc::new(Mutex::new(FontSubsetter::new()));

        // Spawn Unix socket BVS frame reader (accepts connections from renderer processes)
        let bvs_tx = out_tx.clone();
        let bvs_ack = Arc::clone(&acked_input_seq);
        let bvs_fonts = Arc::clone(&font_subsetter);
        let unix_task = tokio::spawn(async move {
            loop {
                match unix_listener.accept().await {
                    Ok((stream, _)) => {
                        let tx = bvs_tx.clone();
                        let ack = Arc::clone(&bvs_ack);
                        let fonts = Arc::clone(&bvs_fonts);
                        tokio::spawn(async move {
                            if let Err(err) = pump_bvs_unix_stream(stream, tx, ack, fonts).await {
                                tracing::debug!(%err, "browsish unix renderer stream closed");
                            }
                        });
                    }
                    Err(err) => {
                        tracing::warn!(%err, "browsish unix listener error");
                        break;
                    }
                }
            }
        });

        // Wait for CDP HTTP endpoint and connect WebSocket to first page target
        let ws_url = wait_for_cdp_page_ws(cdp_port).await?;
        tracing::info!(%ws_url, "connected to Chromium CDP target");

        let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .map_err(|e| ChromiumError::Cdp(e.to_string()))?;
        let (mut ws_write, mut ws_read) = ws_stream.split();

        let (cdp_tx, mut cdp_rx) = mpsc::unbounded_channel::<Value>();
        let next_cdp_id = Arc::new(AtomicU64::new(1));

        let writer_task = tokio::spawn(async move {
            while let Some(cmd) = cdp_rx.recv().await {
                if ws_write.send(WsMsg::Text(cmd.to_string().into())).await.is_err() {
                    break;
                }
            }
        });

        let meta_tx = out_tx.clone();
        let reader_ack = Arc::clone(&acked_input_seq);
        let reader_pending = Arc::clone(&pending_scroll_acks);
        let reader_cdp_calls = Arc::clone(&pending_cdp_calls);
        let reader_task = tokio::spawn(async move {
            let mut cur_url = String::new();
            let mut cur_title = String::from("browsish");
            while let Some(Ok(msg)) = ws_read.next().await {
                let WsMsg::Text(txt) = msg else { continue };
                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if let Some(cdp_id) = val.get("id").and_then(Value::as_u64) {
                    if let Some(input_seq) = reader_pending.lock().unwrap().remove(&cdp_id) {
                        reader_ack.fetch_max(input_seq, Ordering::Relaxed);
                    }
                    if let Some(waiter) = reader_cdp_calls.lock().unwrap().remove(&cdp_id) {
                        let _ = waiter.send(val.clone());
                    }
                }
                if let Some(method) = val.get("method").and_then(Value::as_str) {
                    match method {
                        "Page.frameNavigated" => {
                            let is_top = val
                                .pointer("/params/frame/parentId")
                                .is_none();
                            if is_top
                                && let Some(u) =
                                    val.pointer("/params/frame/url").and_then(Value::as_str)
                            {
                                cur_url = u.to_owned();
                                let meta = ServerMessage::PageMeta {
                                    url: cur_url.clone(),
                                    title: cur_title.clone(),
                                    cursor: CursorKind::Default,
                                    can_go_back: true,
                                    can_go_forward: true,
                                    is_loading: true,
                                };
                                let _ = meta_tx.send(encode_server_message(&meta)).await;
                            }
                        }
                        "Page.loadEventFired" => {
                            let meta = ServerMessage::PageMeta {
                                url: cur_url.clone(),
                                title: cur_title.clone(),
                                cursor: CursorKind::Default,
                                can_go_back: true,
                                can_go_forward: true,
                                is_loading: false,
                            };
                            let _ = meta_tx.send(encode_server_message(&meta)).await;
                        }
                        "Target.targetInfoChanged" => {
                            if let Some(t) = val
                                .pointer("/params/targetInfo/title")
                                .and_then(Value::as_str)
                            {
                                cur_title = t.to_owned();
                            }
                        }
                        _ => {}
                    }
                }
            }
        });

        let session = Self {
            child,
            socket_path,
            cdp_tx,
            next_cdp_id,
            pending_scroll_acks,
            pending_cdp_calls,
            _tasks: vec![unix_task, writer_task, reader_task],
        };

        session.send_cdp("Page.enable", json!({}));
        // Render in 1:1 CSS logical pixels remotely; the local CanvasKit GPU scales by client DPR
        // so all vector paths and SFNT glyphs rasterize natively at 2x/3x Retina without double-scaling.
        session.send_cdp(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": w,
                "height": h,
                "deviceScaleFactor": 1,
                "mobile": false,
            }),
        );

        Ok(session)
    }

    pub fn handle_client_message(&self, msg: ClientMessage) {
        match msg {
            ClientMessage::ClientHello {
                viewport_w,
                viewport_h,
                ..
            }
            | ClientMessage::ViewportResize {
                viewport_w,
                viewport_h,
                ..
            } => {
                self.send_cdp(
                    "Emulation.setDeviceMetricsOverride",
                    json!({
                        "width": (viewport_w.round() as u32).max(320),
                        "height": (viewport_h.round() as u32).max(240),
                        "deviceScaleFactor": 1,
                        "mobile": false,
                    }),
                );
            }
            ClientMessage::Navigate { url } => {
                let normalized = if url.contains("://") {
                    url
                } else {
                    format!("https://{url}")
                };
                self.send_cdp("Page.navigate", json!({ "url": normalized }));
            }
            ClientMessage::NavAction { action } => match action {
                NavActionKind::Back => {
                    self.send_cdp(
                        "Runtime.evaluate",
                        json!({ "expression": "history.back()" }),
                    );
                }
                NavActionKind::Forward => {
                    self.send_cdp(
                        "Runtime.evaluate",
                        json!({ "expression": "history.forward()" }),
                    );
                }
                NavActionKind::Reload => {
                    self.send_cdp("Page.reload", json!({}));
                }
            },
            ClientMessage::PointerEvent {
                kind,
                button,
                x,
                y,
                modifiers,
                ..
            } => {
                let event_type = match kind {
                    PointerKind::Move => "mouseMoved",
                    PointerKind::Down => "mousePressed",
                    PointerKind::Up => "mouseReleased",
                };
                let btn = match button {
                    0 => "left",
                    1 => "middle",
                    2 => "right",
                    _ => "none",
                };
                let click_count = if kind == PointerKind::Move { 0 } else { 1 };
                self.send_cdp(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": event_type,
                        "x": x,
                        "y": y,
                        "button": btn,
                        "clickCount": click_count,
                        "modifiers": cdp_modifiers(modifiers),
                    }),
                );
            }
            ClientMessage::ScrollEvent {
                seq,
                x,
                y,
                delta_x,
                delta_y,
                ..
            } => {
                let cdp_id = self.send_cdp(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseWheel",
                        "x": x,
                        "y": y,
                        "deltaX": delta_x,
                        "deltaY": delta_y,
                    }),
                );
                self.pending_scroll_acks.lock().unwrap().insert(cdp_id, seq);
            }
            ClientMessage::KeyEvent {
                kind,
                modifiers,
                code,
                key,
                text,
                ..
            } => {
                let event_type = match kind {
                    KeyKind::Down => {
                        if text.is_empty() {
                            "rawKeyDown"
                        } else {
                            "keyDown"
                        }
                    }
                    KeyKind::Up => "keyUp",
                };
                self.send_cdp(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": event_type,
                        "modifiers": cdp_modifiers(modifiers),
                        "code": code,
                        "key": key,
                        "text": text,
                    }),
                );
            }
        }
    }

    fn send_cdp(&self, method: &str, params: Value) -> u64 {
        let id = self.next_cdp_id.fetch_add(1, Ordering::Relaxed);
        let _ = self.cdp_tx.send(json!({
            "id": id,
            "method": method,
            "params": params,
        }));
        id
    }

    pub async fn cdp_call(&self, method: &str, params: Value) -> Result<Value, ChromiumError> {
        let id = self.next_cdp_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_cdp_calls.lock().unwrap().insert(id, tx);
        if self
            .cdp_tx
            .send(json!({
                "id": id,
                "method": method,
                "params": params,
            }))
            .is_err()
        {
            self.pending_cdp_calls.lock().unwrap().remove(&id);
            return Err(ChromiumError::Cdp("CDP channel closed".into()));
        }
        match tokio::time::timeout(Duration::from_secs(15), rx).await {
            Ok(Ok(val)) => {
                if let Some(err) = val.get("error") {
                    return Err(ChromiumError::Cdp(format!("{method} failed: {err}")));
                }
                Ok(val.get("result").cloned().unwrap_or(Value::Null))
            }
            Ok(Err(_)) => Err(ChromiumError::Cdp(format!("{method} channel dropped"))),
            Err(_) => {
                self.pending_cdp_calls.lock().unwrap().remove(&id);
                Err(ChromiumError::Cdp(format!("{method} timed out")))
            }
        }
    }

    /// Captures a ground-truth reference PNG directly from Chromium via CDP
    /// `Page.captureScreenshot` for the exact current viewport and DOM state.
    pub async fn capture_reference_png(&self) -> Result<Vec<u8>, ChromiumError> {
        let res = self
            .cdp_call(
                "Page.captureScreenshot",
                json!({
                    "format": "png",
                    "captureBeyondViewport": false,
                }),
            )
            .await?;
        let b64 = res
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| ChromiumError::Cdp("Page.captureScreenshot missing data".into()))?;
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| ChromiumError::Cdp(format!("invalid screenshot base64: {e}")))
    }
}

impl Drop for ChromiumSession {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

fn cdp_modifiers(m: u8) -> u32 {
    // BVS: bit 0=Shift, 1=Ctrl, 2=Alt, 3=Meta
    // CDP: 1=Alt, 2=Ctrl, 4=Meta, 8=Shift
    let mut out = 0u32;
    if (m & 1) != 0 {
        out |= 8;
    }
    if (m & 2) != 0 {
        out |= 2;
    }
    if (m & 4) != 0 {
        out |= 1;
    }
    if (m & 8) != 0 {
        out |= 4;
    }
    out
}

/// Reads raw length-prefixed BVS v1 frames emitted by Chromium over a Unix socket,
/// subsets fonts dynamically based on referenced glyphs, applies zstd compression
/// on larger uncompressed payloads, and forwards to the WebSocket client.
pub async fn pump_bvs_unix_stream(
    mut stream: UnixStream,
    out_tx: mpsc::Sender<Vec<u8>>,
    acked_input_seq: Arc<AtomicU64>,
    font_subsetter: Arc<Mutex<FontSubsetter>>,
) -> Result<(), std::io::Error> {
    let mut hdr = [0u8; 10];
    loop {
        if let Err(e) = stream.read_exact(&mut hdr).await {
            if e.kind() == std::io::ErrorKind::UnexpectedEof {
                return Ok(());
            }
            return Err(e);
        }
        let magic = u16::from_le_bytes([hdr[0], hdr[1]]);
        let version = hdr[2];
        let msg_type = hdr[3];
        let flags = hdr[4];
        let payload_len = u32::from_le_bytes([hdr[6], hdr[7], hdr[8], hdr[9]]) as usize;
        if magic != BVS_MAGIC || version != BVS_VERSION {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("bad BVS header from Chromium: magic=0x{magic:04x} ver={version}"),
            ));
        }

        let mut payload = vec![0u8; payload_len];
        stream.read_exact(&mut payload).await?;

        match msg_type {
            MSG_DEFINE_FONT => {
                // DefineFont: cache raw SFNT/TTC and defer sending until glyphs are referenced.
                let mut tmp = Vec::with_capacity(10 + payload.len());
                tmp.extend_from_slice(&hdr);
                tmp.extend_from_slice(&payload);
                match bvs_proto::decode_server_message(&tmp) {
                    Ok(ServerMessage::DefineFont {
                        font_id,
                        ttc_index,
                        family_hint,
                        axes,
                        data,
                    }) => {
                        font_subsetter.lock().unwrap().register_font(
                            font_id,
                            ttc_index,
                            family_hint,
                            axes,
                            data,
                        );
                        continue;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::warn!(%err, "failed to decode DefineFont from Chromium");
                    }
                }
            }
            MSG_DEFINE_DISPLAY_LIST => {
                // DefineDisplayList: subset & remap referenced fonts, emit DefineFont updates first.
                let mut tmp = Vec::with_capacity(10 + payload.len());
                tmp.extend_from_slice(&hdr);
                tmp.extend_from_slice(&payload);
                match bvs_proto::decode_server_message(&tmp) {
                    Ok(ServerMessage::DefineDisplayList {
                        display_list_id,
                        bounds,
                        mut ops,
                    }) => {
                        let font_updates = font_subsetter
                            .lock()
                            .unwrap()
                            .process_display_list(&mut ops);
                        for font_msg in font_updates {
                            if out_tx.send(encode_server_message(&font_msg)).await.is_err() {
                                return Ok(());
                            }
                        }
                        if std::env::var("BROWSISH_DUMP_OPS").as_deref() == Ok("1") {
                            eprintln!(
                                "=== DL 0x{display_list_id:x} bounds={bounds:?} ops={} ===",
                                ops.len()
                            );
                            for (i, op) in ops.iter().enumerate() {
                                eprintln!("  [{i:03}] {op:?}");
                            }
                        }
                        let dl_frame = encode_server_message(&ServerMessage::DefineDisplayList {
                            display_list_id,
                            bounds,
                            ops,
                        });
                        if out_tx.send(dl_frame).await.is_err() {
                            return Ok(());
                        }
                        continue;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::warn!(%err, "failed to decode DefineDisplayList from Chromium");
                    }
                }
            }
            MSG_EVICT_RESOURCES => {
                let mut tmp = Vec::with_capacity(10 + payload.len());
                tmp.extend_from_slice(&hdr);
                tmp.extend_from_slice(&payload);
                if let Ok(ServerMessage::EvictResources { fonts, .. }) =
                    bvs_proto::decode_server_message(&tmp)
                    && !fonts.is_empty()
                {
                    font_subsetter.lock().unwrap().evict_fonts(&fonts);
                }
            }
            MSG_SCENE_FRAME => {
                // Stamp ack_input_seq (bytes 8..16 of uncompressed SceneFrame) for client scroll reconciliation.
                if (flags & FLAG_ZSTD) == 0 && payload.len() >= 16 {
                    let ack = acked_input_seq.load(Ordering::Relaxed);
                    payload[8..16].copy_from_slice(&ack.to_le_bytes());
                }
                let mut tmp = Vec::with_capacity(10 + payload.len());
                tmp.extend_from_slice(&hdr);
                tmp.extend_from_slice(&payload);
                if let Ok(ServerMessage::SceneFrame {
                    layers,
                    scroll_nodes,
                    viewport_w,
                    viewport_h,
                    ..
                }) = bvs_proto::decode_server_message(&tmp)
                {
                    tracing::debug!(
                        layers = layers.len(),
                        scroll_nodes = scroll_nodes.len(),
                        viewport_w,
                        viewport_h,
                        "SceneFrame from Chromium"
                    );
                    if layers.is_empty() {
                        continue;
                    }
                }
            }
            _ => {}
        }

        let frame = if (flags & FLAG_ZSTD) == 0 && payload.len() >= ZSTD_THRESHOLD {
            match zstd::bulk::compress(&payload, 3) {
                Ok(comp) if comp.len() < payload.len() => {
                    let mut out = Vec::with_capacity(10 + comp.len());
                    out.extend_from_slice(&BVS_MAGIC.to_le_bytes());
                    out.push(BVS_VERSION);
                    out.push(msg_type);
                    out.push(flags | FLAG_ZSTD);
                    out.push(0);
                    out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
                    out.extend_from_slice(&comp);
                    out
                }
                _ => {
                    let mut out = Vec::with_capacity(10 + payload.len());
                    out.extend_from_slice(&hdr);
                    out.extend_from_slice(&payload);
                    out
                }
            }
        } else {
            let mut out = Vec::with_capacity(10 + payload.len());
            out.extend_from_slice(&hdr);
            out.extend_from_slice(&payload);
            out
        };

        if out_tx.send(frame).await.is_err() {
            return Ok(());
        }
    }
}

async fn wait_for_cdp_page_ws(port: u16) -> Result<String, ChromiumError> {
    for _ in 0..100 {
        if let Ok(mut tcp) = TcpStream::connect(("127.0.0.1", port)).await {
            let req = format!(
                "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
            );
            if tcp.write_all(req.as_bytes()).await.is_ok() {
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                while tokio::time::Instant::now() < deadline {
                    match tokio::time::timeout(Duration::from_millis(200), tcp.read(&mut chunk))
                        .await
                    {
                        Ok(Ok(0)) => break,
                        Ok(Ok(n)) => {
                            raw.extend_from_slice(&chunk[..n]);
                            if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                let hdr_str = String::from_utf8_lossy(&raw[..idx]);
                                let body_len = raw.len() - (idx + 4);
                                let expected = hdr_str
                                    .lines()
                                    .find_map(|l| {
                                        let (k, v) = l.split_once(':')?;
                                        if k.eq_ignore_ascii_case("content-length") {
                                            v.trim().parse::<usize>().ok()
                                        } else {
                                            None
                                        }
                                    });
                                if expected.is_some_and(|exp| body_len >= exp) {
                                    break;
                                }
                            }
                        }
                        _ => break,
                    }
                }
                if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let body = &raw[idx + 4..];
                    if let Ok(list) = serde_json::from_slice::<Vec<Value>>(body)
                        && let Some(ws) = list.iter().find_map(|item| {
                            if item.get("type").and_then(Value::as_str) == Some("page") {
                                item.get("webSocketDebuggerUrl")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                            } else {
                                None
                            }
                        })
                    {
                        return Ok(ws);
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(ChromiumError::Cdp(format!(
        "timed out waiting for CDP on 127.0.0.1:{port}"
    )))
}
