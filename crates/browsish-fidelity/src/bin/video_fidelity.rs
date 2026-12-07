use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Router;
use base64::Engine as _;
use browsish_desktop::renderer::{BvsRenderer, CachedScene, HeadlessRenderTarget};
use browsish_fidelity::metrics::RgbaImage;
use browsish_fidelity::video_metrics::{
    FrameAnalysis, analyze_frame, encode_mp4_from_rgb_frames, estimate_vertical_shift,
    frame_analysis_to_json, render_triptych_frame_rgb, summarize_video, summary_to_json,
    write_contact_sheet_png,
};
use bvs_proto::{
    ClientMessage, LayerQuadKind, PointerKind, ServerMessage, decode_server_message,
    encode_client_message,
};
use clap::{Parser, Subcommand, ValueEnum};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tower_http::services::ServeDir;

#[derive(Debug, Parser)]
#[command(
    name = "video_fidelity",
    about = "Lossless video pixel-comparison and temporal scroll-artifact harness for browsish"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum BackendArg {
    Native,
    Wasm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ScenarioArg {
    ScrollDown,
    ScrollBounce,
    HoverScroll,
    Fling,
}

#[derive(Debug, Subcommand)]
enum Cmd {
    /// Drive a live browsish session with scripted scroll/pointer inputs, record lossless
    /// client frames and lossless Chromium ground-truth reference frames, and diff them.
    Capture {
        /// Target URL (http(s)://, file://, or local .html/.mhtml path).
        #[arg(long)]
        url: String,

        /// Output directory for comparison.mp4, comparison_slowmo.mp4, worst_frames.png, report.json.
        #[arg(long, default_value = "target/video-fidelity")]
        out_dir: PathBuf,

        /// Client renderer backend (`native` or `wasm`).
        #[arg(long, value_enum, default_value_t = BackendArg::Native)]
        backend: BackendArg,

        /// Input scenario to execute.
        #[arg(long, value_enum, default_value_t = ScenarioArg::ScrollDown)]
        scenario: ScenarioArg,

        /// Path to unified single-binary `browsish` executable.
        #[arg(long)]
        single_binary: Option<PathBuf>,

        /// Path to stock Chrome binary (for `--backend wasm`).
        #[arg(long)]
        chrome_bin: Option<PathBuf>,

        /// Built web client directory (for `--backend wasm`).
        #[arg(long, default_value = "client/dist")]
        client_dir: PathBuf,

        /// Viewport width in CSS pixels.
        #[arg(long, default_value_t = 1280)]
        width: u32,

        /// Viewport height in CSS pixels.
        #[arg(long, default_value_t = 800)]
        height: u32,

        /// Capture frame rate (Hz).
        #[arg(long, default_value_t = 60)]
        fps: u32,

        /// Total number of frames to capture (default 150 = 2.5s @ 60fps).
        #[arg(long, default_value_t = 150)]
        frames: usize,

        /// Per-tick scroll deltaY in CSS pixels.
        #[arg(long, default_value_t = 22.0)]
        delta_y: f32,

        /// Initial scroll offset Y before recording starts.
        #[arg(long, default_value_t = 0.0)]
        start_y: f32,

        /// Cursor X position for wheel events (CSS pixels).
        #[arg(long, default_value_t = 640.0)]
        cursor_x: f32,

        /// Cursor Y position for wheel events (CSS pixels).
        #[arg(long, default_value_t = 400.0)]
        cursor_y: f32,

        /// Simulated round-trip network latency in ms on the BVS WebSocket (default: 40 for native, 0 for wasm).
        #[arg(long)]
        rtt_ms: Option<u64>,

        /// Client-to-server scroll wire coalescing interval in ms (matches ScrollWireCoalescer).
        #[arg(long, default_value_t = 33)]
        wire_coalesce_ms: u64,

        /// Quiet settle wait after navigation before recording starts (ms).
        #[arg(long, default_value_t = 1500)]
        settle_ms: u64,

        /// Optional JS snippet evaluated on the remote Chromium tab after page load and before
        /// recording starts (e.g. to dismiss a cookie/privacy consent modal).
        #[arg(long)]
        pre_eval: Option<String>,

        /// Downscale factor for triptych video panels (2 = 640px per panel -> 1924px wide MP4).
        #[arg(long, default_value_t = 2)]
        panel_scale: usize,

        /// Also save raw lossless PNG frames into `<out_dir>/ref/` and `<out_dir>/cand/`.
        #[arg(long)]
        save_frames: bool,

        /// Skip MP4 encoding (only write worst_frames.png and report.json).
        #[arg(long)]
        no_video: bool,

        /// Optional minimum SSIM gate across all frames.
        #[arg(long)]
        min_ssim: Option<f64>,

        /// Optional maximum localized 32x32 tile diff32% gate across all frames.
        #[arg(long)]
        max_tile_diff32: Option<f64>,
    },

    /// Compare two pre-recorded lossless frame directories or videos (e.g. from RewindVM
    /// deterministic `/dev/fb0` captures of reference Chromium vs Browsish client).
    Compare {
        /// Reference lossless PNG directory.
        #[arg(long)]
        ref_dir: Option<PathBuf>,

        /// Candidate lossless PNG directory.
        #[arg(long)]
        cand_dir: Option<PathBuf>,

        /// Reference video file (decoded losslessly via ffmpeg if `--ref-dir` is omitted).
        #[arg(long)]
        ref_video: Option<PathBuf>,

        /// Candidate video file (decoded losslessly via ffmpeg if `--cand-dir` is omitted).
        #[arg(long)]
        cand_video: Option<PathBuf>,

        /// Output directory for comparison.mp4, comparison_slowmo.mp4, worst_frames.png, report.json.
        #[arg(long, default_value = "target/video-fidelity-compare")]
        out_dir: PathBuf,

        /// Frame rate for output video and timestamps.
        #[arg(long, default_value_t = 30)]
        fps: u32,

        /// Downscale factor for triptych video panels.
        #[arg(long, default_value_t = 2)]
        panel_scale: usize,

        /// Skip MP4 encoding.
        #[arg(long)]
        no_video: bool,

        /// Optional minimum SSIM gate across all frames.
        #[arg(long)]
        min_ssim: Option<f64>,

        /// Optional maximum localized 32x32 tile diff32% gate across all frames.
        #[arg(long)]
        max_tile_diff32: Option<f64>,
    },
}

struct ProcessGroupChild {
    child: Option<Child>,
}

impl ProcessGroupChild {
    fn spawn(cmd: &mut Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        cmd.process_group(0);
        cmd.kill_on_drop(true);
        Ok(Self {
            child: Some(cmd.spawn()?),
        })
    }

    async fn shutdown(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            let pgid = -(pid as libc::pid_t);
            let _ = unsafe { libc::kill(pgid, libc::SIGTERM) };
            let waited = tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_ok();
            let _ = unsafe { libc::kill(pgid, libc::SIGKILL) };
            if waited {
                return;
            }
        }
        let _ = child.kill().await;
    }
}

impl Drop for ProcessGroupChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                let _ = unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
            }
            let _ = child.start_kill();
        }
    }
}

struct CdpClient {
    tx: mpsc::UnboundedSender<Value>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    _tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|e| format!("CDP connect failed ({ws_url}): {e}"))?;
        let (mut write, mut read) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let writer = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if write.send(WsMsg::Text(cmd.to_string().into())).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = Arc::clone(&pending);
        let reader = tokio::spawn(async move {
            while let Some(Ok(msg)) = read.next().await {
                let WsMsg::Text(txt) = msg else { continue };
                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if let Some(id) = val.get("id").and_then(Value::as_u64)
                    && let Some(waiter) = pending_reader.lock().unwrap().remove(&id)
                {
                    let _ = waiter.send(val);
                }
            }
        });

        Ok(Self {
            tx,
            next_id: AtomicU64::new(1),
            pending,
            _tasks: vec![writer, reader],
        })
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.tx
            .send(json!({ "id": id, "method": method, "params": params }))
            .map_err(|_| "CDP writer closed".to_string())?;
        let resp = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .map_err(|_| format!("CDP {method} timed out"))?
            .map_err(|_| format!("CDP {method} dropped"))?;
        if let Some(err) = resp.get("error") {
            return Err(format!("CDP {method} error: {err}"));
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn eval(&self, expression: &str, await_promise: bool) -> Result<Value, String> {
        let res = self
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": await_promise,
                }),
            )
            .await?;
        if let Some(exc) = res.get("exceptionDetails") {
            return Err(format!("JS exception: {exc}"));
        }
        Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    async fn capture_screenshot_rgba(&self) -> Result<RgbaImage, String> {
        let res = self
            .call(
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
            .ok_or_else(|| "Page.captureScreenshot missing data".to_string())?;
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("screenshot base64 decode failed: {e}"))?;
        RgbaImage::decode_png(&png_bytes)
    }
}

fn resolve_single_binary(override_path: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(p) = override_path {
        if p.exists() {
            return Ok(p);
        }
        return Err(format!("--single-binary not found at {}", p.display()));
    }
    if let Ok(p) = std::env::var("BROWSISH_SINGLE_BINARY") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Ok(pb);
        }
    }
    let candidates = [
        PathBuf::from("vendor/chromium/src/out/Browsish/browsish"),
        PathBuf::from("vendor/chromium/src/out/BrowsishSingle/browsish"),
        PathBuf::from("/Users/ramon/src/browsish/vendor/chromium/src/out/Browsish/browsish"),
    ];
    candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| {
            "could not find single-binary `browsish`; pass --single-binary <path>".to_string()
        })
}

fn default_chrome_bin() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("google-chrome")
    }
}

async fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind port");
    listener.local_addr().unwrap().port()
}

async fn http_get_ok(port: u16, path: &str) -> bool {
    let Ok(mut tcp) = TcpStream::connect(("127.0.0.1", port)).await else {
        return false;
    };
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if tcp.write_all(req.as_bytes()).await.is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    matches!(
        tokio::time::timeout(Duration::from_secs(2), tcp.read(&mut buf)).await,
        Ok(Ok(n)) if n > 0 && (buf.starts_with(b"HTTP/1.1 200") || buf.starts_with(b"HTTP/1.0 200"))
    )
}

async fn wait_for_cdp_ws(port: u16) -> Result<String, String> {
    for _ in 0..100 {
        if let Ok(mut tcp) = TcpStream::connect(("127.0.0.1", port)).await {
            let req = format!(
                "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            if tcp.write_all(req.as_bytes()).await.is_ok() {
                let mut raw = Vec::new();
                let _ = tokio::time::timeout(Duration::from_secs(2), tcp.read_to_end(&mut raw)).await;
                if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                    && let Ok(list) = serde_json::from_slice::<Vec<Value>>(&raw[idx + 4..])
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
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("timed out waiting for Chrome CDP on port {port}"))
}

struct RecordedClientFrame {
    index: usize,
    t_ms: f64,
    pred_x: f32,
    pred_y: f32,
    srv_x: f32,
    srv_y: f32,
    frame_seq: u64,
    layer_count: usize,
    scene_snapshot: Option<CachedScene>,
    rgba: RgbaImage,
}

fn scene_to_debug_json(scene: &CachedScene) -> Value {
    let scrolls: Vec<Value> = scene
        .scroll_nodes
        .iter()
        .map(|s| {
            json!({
                "scroll_id": s.scroll_id,
                "parent_scroll_id": s.parent_scroll_id,
                "vp": [s.viewport_rect.left, s.viewport_rect.top, s.viewport_rect.right, s.viewport_rect.bottom],
                "content": [s.content_w, s.content_h],
                "offset": [s.scroll_x, s.scroll_y],
            })
        })
        .collect();
    let layers: Vec<Value> = scene
        .layers
        .iter()
        .enumerate()
        .map(|(i, l)| {
            let kind = match l.kind {
                LayerQuadKind::DisplayList { display_list_id } => {
                    format!("DL(0x{display_list_id:x})")
                }
                LayerQuadKind::SolidColor { rect, color } => format!(
                    "Solid({:.0},{:.0},{:.0},{:.0}, 0x{color:08x})",
                    rect.left, rect.top, rect.right, rect.bottom
                ),
                LayerQuadKind::ExternalTexture { surface_id, .. } => {
                    format!("ExtTex(0x{surface_id:x})")
                }
            };
            json!({
                "idx": i,
                "layer_id": l.layer_id,
                "kind": kind,
                "scroll_id": l.scroll_id,
                "clip_scroll_id": l.clip_scroll_id,
                "clip_rect": l.clip_rect.map(|c| [c.left, c.top, c.right, c.bottom]),
                "transform": l.transform,
                "opacity": l.opacity,
                "blur": l.filter_blur_sigma,
                "bd_blur": l.backdrop_blur_sigma,
                "sticky": l.sticky.map(|st| json!({
                    "scroll_id": st.scroll_id,
                    "x": [st.start_x, st.end_x],
                    "y": [st.start_y, st.end_y],
                })),
            })
        })
        .collect();
    json!({
        "frame_seq": scene.frame_seq,
        "ack_input_seq": scene.ack_input_seq,
        "viewport": [scene.viewport_w, scene.viewport_h],
        "scroll_nodes": scrolls,
        "layers": layers,
    })
}

fn document_server_scroll(scene: Option<&CachedScene>) -> (f32, f32) {
    let Some(scene) = scene else {
        return (0.0, 0.0);
    };
    let mut best: Option<(&bvs_proto::ScrollNode, f32)> = None;
    for s in &scene.scroll_nodes {
        let area = s.viewport_rect.width().max(0.0) * s.viewport_rect.height().max(0.0);
        let is_root = s.parent_scroll_id == 0;
        let replace = match best {
            None => true,
            Some((prev, prev_area)) => {
                let prev_root = prev.parent_scroll_id == 0;
                (is_root && !prev_root) || (is_root == prev_root && area > prev_area)
            }
        };
        if replace {
            best = Some((s, area));
        }
    }
    best.map_or((0.0, 0.0), |(s, _)| (s.scroll_x, s.scroll_y))
}

/// Native Metal/Skia client with optional symmetric RTT simulation on the BVS WebSocket.
struct RttNativeClient {
    tx: mpsc::UnboundedSender<ClientMessage>,
    rx: mpsc::UnboundedReceiver<(ServerMessage, usize)>,
    renderer: BvsRenderer,
    is_loading: bool,
    target: HeadlessRenderTarget,
    _tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl RttNativeClient {
    async fn connect(
        server_port: u16,
        width: u32,
        height: u32,
        rtt_ms: u64,
    ) -> Result<Self, String> {
        let ws_url = format!("ws://127.0.0.1:{server_port}/ws");
        let (ws, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .map_err(|e| format!("native WS connect failed: {e}"))?;
        let (mut write, mut read) = ws.split();
        let (tx, mut cmd_rx) = mpsc::unbounded_channel::<ClientMessage>();
        let one_way = Duration::from_millis(rtt_ms / 2);

        // Preserve strict FIFO ordering while delaying each packet by `one_way`.
        let (delayed_out_tx, mut delayed_out_rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
        let writer_enqueue = tokio::spawn(async move {
            while let Some(msg) = cmd_rx.recv().await {
                let is_hello = matches!(msg, ClientMessage::ClientHello { .. });
                let bytes = encode_client_message(&msg);
                let due = if is_hello || one_way.is_zero() {
                    Instant::now()
                } else {
                    Instant::now() + one_way
                };
                if delayed_out_tx.send((due, bytes)).is_err() {
                    break;
                }
            }
        });
        let writer_flush = tokio::spawn(async move {
            while let Some((due, bytes)) = delayed_out_rx.recv().await {
                let now = Instant::now();
                if due > now {
                    tokio::time::sleep(due - now).await;
                }
                if write.send(WsMsg::Binary(bytes.into())).await.is_err() {
                    break;
                }
            }
        });

        let (msg_tx, rx) = mpsc::unbounded_channel::<(ServerMessage, usize)>();
        let (delayed_in_tx, mut delayed_in_rx) =
            mpsc::unbounded_channel::<(Instant, ServerMessage, usize)>();
        let hello_ready = Arc::new(tokio::sync::Notify::new());
        let ready_clone = Arc::clone(&hello_ready);

        let reader_recv = tokio::spawn(async move {
            while let Some(Ok(msg)) = read.next().await {
                let WsMsg::Binary(bytes) = msg else { continue };
                let wire_len = bytes.len();
                let Ok(decoded) = decode_server_message(&bytes) else {
                    continue;
                };
                let is_hello = matches!(decoded, ServerMessage::HelloAck { .. });
                if is_hello {
                    ready_clone.notify_waiters();
                }
                let due = if is_hello || one_way.is_zero() {
                    Instant::now()
                } else {
                    Instant::now() + one_way
                };
                if delayed_in_tx.send((due, decoded, wire_len)).is_err() {
                    break;
                }
            }
        });
        let reader_deliver = tokio::spawn(async move {
            while let Some((due, decoded, wire_len)) = delayed_in_rx.recv().await {
                let now = Instant::now();
                if due > now {
                    tokio::time::sleep(due - now).await;
                }
                if msg_tx.send((decoded, wire_len)).is_err() {
                    break;
                }
            }
        });

        tx.send(ClientMessage::ClientHello {
            viewport_w: width as f32,
            viewport_h: height as f32,
            dpr: 1.0,
            client_name: "browsish-video-fidelity-native".into(),
        })
        .map_err(|_| "failed to send ClientHello".to_string())?;

        tokio::time::timeout(Duration::from_secs(20), hello_ready.notified())
            .await
            .map_err(|_| "timed out waiting for native HelloAck".to_string())?;

        let target = HeadlessRenderTarget::new(width, height)?;
        let mut client = Self {
            tx,
            rx,
            renderer: BvsRenderer::new(),
            is_loading: false,
            target,
            _tasks: vec![writer_enqueue, writer_flush, reader_recv, reader_deliver],
        };
        client.drain();
        Ok(client)
    }

    fn drain(&mut self) {
        while let Ok((msg, wire_len)) = self.rx.try_recv() {
            if let ServerMessage::PageMeta { is_loading, .. } = &msg {
                self.is_loading = *is_loading;
            }
            self.renderer.handle_message(msg, wire_len);
        }
    }

    fn navigate(&mut self, url: &str) -> Result<(), String> {
        self.drain();
        self.is_loading = true;
        self.tx
            .send(ClientMessage::Navigate {
                url: url.to_string(),
            })
            .map_err(|_| "native WS writer closed".to_string())
    }

    fn send(&self, msg: ClientMessage) -> Result<(), String> {
        self.tx
            .send(msg)
            .map_err(|_| "native WS writer closed".to_string())
    }

    fn render_rgba_image(&mut self, width: u32, height: u32) -> Result<RgbaImage, String> {
        let rgba = self.target.render_rgba(&mut self.renderer, 1.0)?;
        Ok(RgbaImage {
            width,
            height,
            rgba,
        })
    }
}

/// Computes per-tick `(delta_y, pointer_move_opt)` for the requested scenario.
fn scenario_step(
    scenario: ScenarioArg,
    tick: usize,
    total_frames: usize,
    base_delta_y: f32,
    cursor_x: f32,
    cursor_y: f32,
) -> (f32, Option<(f32, f32)>) {
    // 6 lead-in idle frames and 24 trailing settle frames so reconciliation/snap-backs are captured!
    let pre = 6usize;
    let post = 24usize.min(total_frames / 4);
    let active = total_frames.saturating_sub(pre + post);
    if tick < pre || tick >= pre + active {
        return (0.0, None);
    }
    let k = tick - pre;
    match scenario {
        ScenarioArg::ScrollDown => (base_delta_y, None),
        ScenarioArg::ScrollBounce => {
            let half = active / 2;
            let pause = 8usize.min(active / 8);
            if k < half.saturating_sub(pause / 2) {
                (base_delta_y, None)
            } else if k < half + pause / 2 {
                (0.0, None)
            } else {
                (-base_delta_y, None)
            }
        }
        ScenarioArg::HoverScroll => {
            let phase = (k as f32) * 0.15;
            let mx = cursor_x + phase.sin() * 140.0;
            let my = cursor_y + (phase * 0.7).cos() * 120.0;
            (base_delta_y, Some((mx, my)))
        }
        ScenarioArg::Fling => {
            // Sharp initial burst with exponential velocity decay, then idle reconciliation.
            let t = (k as f32) / (active.max(1) as f32);
            let dy = (base_delta_y * 2.6 * (-3.2 * t).exp()).round();
            (if dy >= 1.0 { dy } else { 0.0 }, None)
        }
    }
}

async fn run_capture(
    url_arg: String,
    out_dir: PathBuf,
    backend: BackendArg,
    scenario: ScenarioArg,
    single_binary: Option<PathBuf>,
    chrome_bin: Option<PathBuf>,
    client_dir: PathBuf,
    width: u32,
    height: u32,
    fps: u32,
    frames: usize,
    delta_y: f32,
    start_y: f32,
    cursor_x: f32,
    cursor_y: f32,
    rtt_ms_opt: Option<u64>,
    wire_coalesce_ms: u64,
    settle_ms: u64,
    pre_eval: Option<String>,
    panel_scale: usize,
    save_frames: bool,
    no_video: bool,
    min_ssim: Option<f64>,
    max_tile_diff32: Option<f64>,
) -> Result<(), String> {
    let rtt_ms = match backend {
        BackendArg::Native => rtt_ms_opt.unwrap_or(40),
        BackendArg::Wasm => {
            let eff = rtt_ms_opt.unwrap_or(0);
            if eff > 0 {
                return Err(format!(
                    "--rtt-ms {eff} is not supported with --backend wasm (use --backend native for RTT simulation, or omit --rtt-ms / pass --rtt-ms 0)"
                ));
            }
            if wire_coalesce_ms != 33 {
                return Err(format!(
                    "--wire-coalesce-ms {wire_coalesce_ms} is not supported with --backend wasm (Wasm uses the fixed 33ms ScrollWireCoalescer; pass --wire-coalesce-ms 33)"
                ));
            }
            eff
        }
    };
    let server_bin = resolve_single_binary(single_binary)?;
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("create out_dir failed: {e}"))?;

    // If `--url` is a local file path, serve its directory over HTTP (or file:// for MHTML).
    let mut _local_srv_task = None;
    let target_url = if url_arg.starts_with("http://")
        || url_arg.starts_with("https://")
        || url_arg.starts_with("file://")
    {
        url_arg.clone()
    } else {
        let p = PathBuf::from(&url_arg);
        if !p.exists() {
            return Err(format!("local target file does not exist: {}", p.display()));
        }
        let abs = std::fs::canonicalize(&p).unwrap_or(p);
        let ext = abs.extension().and_then(|s| s.to_str()).unwrap_or("");
        if ext == "mhtml" || ext == "mht" {
            format!("file://{}", abs.display())
        } else {
            let dir = abs.parent().unwrap_or(Path::new(".")).to_path_buf();
            let fname = abs.file_name().and_then(|s| s.to_str()).unwrap_or("index.html");
            let listener = TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| format!("bind local fixture server: {e}"))?;
            let port = listener.local_addr().unwrap().port();
            let app = Router::new().fallback_service(ServeDir::new(dir));
            _local_srv_task = Some(tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            }));
            format!("http://127.0.0.1:{port}/{fname}")
        }
    };

    // 1. Launch single-binary browsish server with BROWSISH_ENABLE_RASTER=1 so Chromium
    //    rasterizes ground-truth reference screenshots alongside BVS vector streaming.
    let server_port = free_port().await;
    let mut srv_cmd = Command::new(&server_bin);
    srv_cmd
        .env("BROWSISH_ENABLE_RASTER", "1")
        .arg("--listen")
        .arg(format!("127.0.0.1:{server_port}"))
        .arg("--start-url")
        .arg("about:blank");
    if client_dir.exists() {
        srv_cmd.arg("--client-dir").arg(&client_dir);
    }
    srv_cmd.stdout(Stdio::null()).stderr(Stdio::null());
    let mut server_child = ProcessGroupChild::spawn(&mut srv_cmd)
        .map_err(|e| format!("spawn browsish failed: {e}"))?;

    let mut ready = false;
    for _ in 0..80 {
        if http_get_ok(server_port, "/healthz").await {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !ready {
        return Err("browsish server did not become healthy".into());
    }

    // 2. Record live candidate video from the chosen backend.
    let recorded = match backend {
        BackendArg::Native => {
            record_native_session(
                server_port,
                &target_url,
                width,
                height,
                fps,
                frames,
                scenario,
                delta_y,
                start_y,
                cursor_x,
                cursor_y,
                rtt_ms,
                wire_coalesce_ms,
                settle_ms,
                pre_eval.as_deref(),
            )
            .await?
        }
        BackendArg::Wasm => {
            let chrome = chrome_bin.unwrap_or_else(default_chrome_bin);
            record_wasm_session(
                &chrome,
                server_port,
                &target_url,
                width,
                height,
                fps,
                frames,
                scenario,
                delta_y,
                start_y,
                cursor_x,
                cursor_y,
                settle_ms,
                pre_eval.as_deref(),
            )
            .await?
        }
    };

    // 3. Connect directly to the server's active Chromium tab via `/api/cdp` and capture
    //    lossless ground-truth Chromium rasterized PNG frames for every unique `(pred_x, pred_y)`
    //    and `(srv_x, srv_y)` visited during the scroll recording!
    eprintln!(
        "Capturing lossless Chromium ground-truth reference frames via /api/cdp ({} client frames)...",
        recorded.len()
    );
    let cdp = CdpClient::connect(&format!("ws://127.0.0.1:{server_port}/api/cdp")).await?;
    let mut needed_offsets: Vec<(i32, i32)> = Vec::new();
    let mut seen_offsets: HashSet<(i32, i32)> = HashSet::new();
    for f in &recorded {
        let p = (f.pred_x.round() as i32, f.pred_y.round() as i32);
        if seen_offsets.insert(p) {
            needed_offsets.push(p);
        }
        let s = (f.srv_x.round() as i32, f.srv_y.round() as i32);
        if seen_offsets.insert(s) {
            needed_offsets.push(s);
        }
    }
    needed_offsets.sort_unstable();

    let mut ref_cache: HashMap<(i32, i32), Arc<RgbaImage>> = HashMap::new();
    for (idx, &(ox, oy)) in needed_offsets.iter().enumerate() {
        let scroll_js = format!(
            "new Promise(resolve => {{ \
               window.scrollTo({{ left: {ox}, top: {oy}, behavior: 'instant' }}); \
               requestAnimationFrame(() => requestAnimationFrame(() => resolve([window.scrollX, window.scrollY]))); \
             }})"
        );
        let _ = cdp.eval(&scroll_js, true).await?;
        let img = cdp.capture_screenshot_rgba().await?;
        ref_cache.insert((ox, oy), Arc::new(img));
        if (idx + 1) % 25 == 0 || idx + 1 == needed_offsets.len() {
            eprintln!("  reference frames: {}/{}", idx + 1, needed_offsets.len());
        }
    }

    server_child.shutdown().await;

    // 4. Run frame-by-frame spatial + tile + motion-compensated temporal + ghost analysis!
    let mut analyses: Vec<FrameAnalysis> = Vec::with_capacity(recorded.len());
    let mut ref_frames: Vec<Arc<RgbaImage>> = Vec::with_capacity(recorded.len());

    if save_frames {
        prepare_clean_png_dir(&out_dir.join("ref"))?;
        prepare_clean_png_dir(&out_dir.join("cand"))?;
    }

    for (i, rec) in recorded.iter().enumerate() {
        let pk = (rec.pred_x.round() as i32, rec.pred_y.round() as i32);
        let sk = (rec.srv_x.round() as i32, rec.srv_y.round() as i32);
        let ref_img = Arc::clone(
            ref_cache
                .get(&pk)
                .ok_or_else(|| format!("missing ref image for {pk:?}"))?,
        );
        let srv_ref_img = ref_cache.get(&sk).map(Arc::as_ref);

        let prev = if i > 0 {
            Some((
                ref_frames[i - 1].as_ref(),
                &recorded[i - 1].rgba,
                recorded[i - 1].pred_x,
                recorded[i - 1].pred_y,
            ))
        } else {
            None
        };

        let analysis = analyze_frame(
            rec.index,
            rec.t_ms,
            rec.pred_x,
            rec.pred_y,
            rec.srv_x,
            rec.srv_y,
            rec.frame_seq,
            rec.layer_count,
            &ref_img,
            &rec.rgba,
            prev,
            srv_ref_img,
        )?;

        if save_frames {
            ref_img.write_png(&out_dir.join(format!("ref/frame_{:04}.png", rec.index)))?;
            rec.rgba
                .write_png(&out_dir.join(format!("cand/frame_{:04}.png", rec.index)))?;
        }

        ref_frames.push(ref_img);
        analyses.push(analysis);
    }

    let worst_scene_json = analyses
        .iter()
        .min_by(|a, b| {
            let sa = a.spatial.ssim - a.tiles.max_tile_diff32_pct * 0.002 - a.stale_scroll_ghost_pct * 0.01;
            let sb = b.spatial.ssim - b.tiles.max_tile_diff32_pct * 0.002 - b.stale_scroll_ghost_pct * 0.01;
            sa.total_cmp(&sb)
        })
        .and_then(|w| recorded.get(w.index))
        .and_then(|r| r.scene_snapshot.as_ref())
        .map(scene_to_debug_json);

    let extra_meta = json!({
        "mode": "capture",
        "url": target_url,
        "backend": format!("{backend:?}").to_lowercase(),
        "scenario": format!("{scenario:?}").to_lowercase(),
        "viewport": [width, height],
        "fps": fps,
        "rtt_ms": rtt_ms,
        "wire_coalesce_ms": wire_coalesce_ms,
        "worst_frame_scene": worst_scene_json,
    });

    emit_outputs_and_check(
        &out_dir,
        &ref_frames,
        &recorded.iter().map(|r| &r.rgba).collect::<Vec<_>>(),
        &analyses,
        fps,
        panel_scale,
        no_video,
        extra_meta,
        min_ssim,
        max_tile_diff32,
    )
}

#[allow(clippy::too_many_arguments)]
async fn record_native_session(
    server_port: u16,
    target_url: &str,
    width: u32,
    height: u32,
    fps: u32,
    frames: usize,
    scenario: ScenarioArg,
    delta_y: f32,
    start_y: f32,
    cursor_x: f32,
    cursor_y: f32,
    rtt_ms: u64,
    wire_coalesce_ms: u64,
    settle_ms: u64,
    pre_eval: Option<&str>,
) -> Result<Vec<RecordedClientFrame>, String> {
    let mut client = RttNativeClient::connect(server_port, width, height, rtt_ms).await?;
    client.navigate(target_url)?;

    // Wait for page load + quiet settle.
    let nav_start = Instant::now();
    let max_wait = Duration::from_secs(20);
    let settle = Duration::from_millis(settle_ms);
    let mut last_seq = client.renderer.stats().frame_seq;
    let mut last_change = Instant::now();
    let mut saw_frame = false;
    while nav_start.elapsed() < max_wait {
        tokio::time::sleep(Duration::from_millis(80)).await;
        client.drain();
        let seq = client.renderer.stats().frame_seq;
        if seq != last_seq {
            last_seq = seq;
            last_change = Instant::now();
            saw_frame = true;
        }
        if saw_frame && !client.is_loading && last_change.elapsed() >= settle {
            break;
        }
        if !client.is_loading && nav_start.elapsed() > Duration::from_millis(settle_ms * 2 + 2500) {
            break;
        }
    }

    let mut input_seq = 1u64;

    // Optional pre-eval JS (e.g. dismissing cookie/privacy consent banners) and initial scroll.
    if pre_eval.is_some() || start_y > 0.0 {
        let cdp = CdpClient::connect(&format!("ws://127.0.0.1:{server_port}/api/cdp")).await?;
        if let Some(js) = pre_eval {
            let _ = cdp.eval(js, true).await;
            let wait_end = Instant::now() + Duration::from_millis(rtt_ms + 800);
            while Instant::now() < wait_end {
                tokio::time::sleep(Duration::from_millis(30)).await;
                client.drain();
            }
        }
        if start_y > 0.0 {
            let js = format!(
                "new Promise(r => {{ window.scrollTo({{ left: 0, top: {start_y}, behavior: 'instant' }}); requestAnimationFrame(() => requestAnimationFrame(() => r(window.scrollY))); }})"
            );
            let _ = cdp.eval(&js, true).await?;
            let wait_end = Instant::now() + Duration::from_millis(rtt_ms + 500);
            while Instant::now() < wait_end {
                tokio::time::sleep(Duration::from_millis(30)).await;
                client.drain();
            }
        }
    }

    // Position pointer over viewport center before scrolling.
    client.send(ClientMessage::PointerEvent {
        seq: input_seq,
        kind: PointerKind::Move,
        button: 0,
        x: cursor_x,
        y: cursor_y,
        modifiers: 0,
    })?;
    input_seq += 1;

    let tick_dur = Duration::from_secs_f64(1.0 / (fps.max(1) as f64));
    let coalesce_dur = Duration::from_millis(wire_coalesce_ms);
    let mut pending_wire_dy = 0.0f32;
    let mut pending_wire_seq = 0u64;
    let mut pending_wire_scroll_id = 0u32;
    let mut pending_wire_pred = (0.0f32, 0.0f32);
    let mut last_wire_flush = Instant::now() - coalesce_dur;

    let mut recorded = Vec::with_capacity(frames);
    let t0 = Instant::now();

    for i in 0..frames {
        let target_t = t0 + tick_dur * (i as u32);
        let now = Instant::now();
        if target_t > now {
            tokio::time::sleep(target_t - now).await;
        }
        let tick_now = Instant::now();
        client.drain();

        let (dy, pointer_pos) =
            scenario_step(scenario, i, frames, delta_y, cursor_x, cursor_y);

        if let Some((mx, my)) = pointer_pos {
            client.send(ClientMessage::PointerEvent {
                seq: input_seq,
                kind: PointerKind::Move,
                button: 0,
                x: mx,
                y: my,
                modifiers: 0,
            })?;
            input_seq += 1;
        }

        if dy.abs() > 1e-3 {
            let sid = client.renderer.scroll.hit_test(cursor_x, cursor_y).unwrap_or(0);
            let (px, py, _changed) =
                client
                    .renderer
                    .scroll
                    .apply_local_delta(sid, 0.0, dy, input_seq, tick_now);
            pending_wire_dy += dy;
            pending_wire_seq = input_seq;
            pending_wire_scroll_id = sid;
            pending_wire_pred = (px, py);
            input_seq += 1;
        } else {
            client.renderer.scroll.reconcile_if_quiet(tick_now);
        }

        // Flush coalesced wheel packet on the exact same cadence as real clients (~33ms),
        // or immediately when scrolling stops.
        let should_flush = pending_wire_dy.abs() > 1e-3
            && (tick_now.duration_since(last_wire_flush) >= coalesce_dur || dy.abs() <= 1e-3);
        if should_flush {
            client.send(ClientMessage::ScrollEvent {
                seq: pending_wire_seq,
                scroll_id: pending_wire_scroll_id,
                x: cursor_x,
                y: cursor_y,
                delta_x: 0.0,
                delta_y: pending_wire_dy,
                predicted_x: pending_wire_pred.0,
                predicted_y: pending_wire_pred.1,
            })?;
            pending_wire_dy = 0.0;
            last_wire_flush = tick_now;
        }

        client.drain();
        let (pred_x, pred_y) = client.renderer.scroll.document_scroll_offsets();
        let (srv_x, srv_y) = document_server_scroll(client.renderer.latest_scene.as_ref());
        let frame_seq = client
            .renderer
            .latest_scene
            .as_ref()
            .map_or(0, |s| s.frame_seq);
        let layer_count = client
            .renderer
            .latest_scene
            .as_ref()
            .map_or(0, |s| s.layers.len());
        let scene_snapshot = client.renderer.latest_scene.clone();
        let rgba = client.render_rgba_image(width, height)?;

        recorded.push(RecordedClientFrame {
            index: i,
            t_ms: tick_now.duration_since(t0).as_secs_f64() * 1000.0,
            pred_x,
            pred_y,
            srv_x,
            srv_y,
            frame_seq,
            layer_count,
            scene_snapshot,
            rgba,
        });
    }

    Ok(recorded)
}

#[allow(clippy::too_many_arguments)]
async fn record_wasm_session(
    chrome_bin: &Path,
    server_port: u16,
    target_url: &str,
    width: u32,
    height: u32,
    fps: u32,
    frames: usize,
    scenario: ScenarioArg,
    delta_y: f32,
    start_y: f32,
    cursor_x: f32,
    cursor_y: f32,
    settle_ms: u64,
    pre_eval: Option<&str>,
) -> Result<Vec<RecordedClientFrame>, String> {
    let cdp_port = free_port().await;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros();
    let profile_dir = std::env::temp_dir().join(format!("browsish-video-wasm-{stamp}"));

    let client_url = format!("http://127.0.0.1:{server_port}/?bare=1&dpr=1&sw=1");
    let mut cmd = Command::new(chrome_bin);
    cmd.arg("--headless=new")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-background-timer-throttling")
        .arg("--disable-renderer-backgrounding")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg(format!("--remote-debugging-port={cdp_port}"))
        .arg(format!("--window-size={width},{height}"))
        .arg(&client_url)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut chrome_child = ProcessGroupChild::spawn(&mut cmd)
        .map_err(|e| format!("failed to launch Chrome: {e}"))?;

    let ws_url = wait_for_cdp_ws(cdp_port).await?;
    let cdp = CdpClient::connect(&ws_url).await?;
    cdp.call(
        "Emulation.setDeviceMetricsOverride",
        json!({
            "width": width,
            "height": height,
            "deviceScaleFactor": 1,
            "mobile": false,
        }),
    )
    .await?;

    let boot_deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if Instant::now() > boot_deadline {
            chrome_child.shutdown().await;
            let _ = std::fs::remove_dir_all(&profile_dir);
            return Err("timed out waiting for wasm client to connect".into());
        }
        if let Ok(st) = cdp
            .eval("window.__browsish ? window.__browsish.getState() : null", false)
            .await
            && st.get("connected").and_then(Value::as_bool) == Some(true)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    cdp.eval(&format!("window.__browsish.navigate({})", json!(target_url)), false)
        .await?;
    tokio::time::sleep(Duration::from_millis(settle_ms + 1000)).await;

    if pre_eval.is_some() || start_y > 0.0 {
        let srv_cdp = CdpClient::connect(&format!("ws://127.0.0.1:{server_port}/api/cdp")).await?;
        if let Some(js) = pre_eval {
            let _ = srv_cdp.eval(js, true).await;
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
        if start_y > 0.0 {
            let js = format!(
                "new Promise(r => {{ window.scrollTo({{ left: 0, top: {start_y}, behavior: 'instant' }}); requestAnimationFrame(() => requestAnimationFrame(() => r(window.scrollY))); }})"
            );
            let _ = srv_cdp.eval(&js, true).await?;
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    let tick_dur = Duration::from_secs_f64(1.0 / (fps.max(1) as f64));
    let mut recorded = Vec::with_capacity(frames);
    let t0 = Instant::now();

    for i in 0..frames {
        let target_t = t0 + tick_dur * (i as u32);
        let now = Instant::now();
        if target_t > now {
            tokio::time::sleep(target_t - now).await;
        }
        let tick_now = Instant::now();
        let (dy, pointer_pos) =
            scenario_step(scenario, i, frames, delta_y, cursor_x, cursor_y);

        if let Some((mx, my)) = pointer_pos {
            let _ = cdp
                .call(
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseMoved", "x": mx, "y": my }),
                )
                .await;
        }
        if dy.abs() > 1e-3 {
            let _ = cdp
                .call(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseWheel",
                        "x": cursor_x,
                        "y": cursor_y,
                        "deltaX": 0,
                        "deltaY": dy,
                    }),
                )
                .await;
        }

        // Sample PNG pixels and scroll/scene metadata atomically in one JS call so no WS
        // frame can arrive between reading scroll offsets and rendering the canvas PNG.
        let snap = cdp
            .eval("window.__browsish.captureFrameSnapshot()", true)
            .await?;
        let pred_x = snap.get("scrollX").and_then(Value::as_f64).unwrap_or(0.0) as f32;
        let pred_y = snap.get("scrollY").and_then(Value::as_f64).unwrap_or(0.0) as f32;
        let srv_x = snap
            .get("serverScrollX")
            .and_then(Value::as_f64)
            .unwrap_or(pred_x as f64) as f32;
        let srv_y = snap
            .get("serverScrollY")
            .and_then(Value::as_f64)
            .unwrap_or(pred_y as f64) as f32;
        let frame_seq = snap.get("frameSeq").and_then(Value::as_u64).unwrap_or(0);
        let layer_count = snap
            .get("lastSceneLayers")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let cand_b64 = snap
            .get("pngBase64")
            .and_then(Value::as_str)
            .unwrap_or("");
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(cand_b64)
            .map_err(|e| format!("wasm captureFrameSnapshot PNG decode failed: {e}"))?;
        let rgba = RgbaImage::decode_png(&png_bytes)?;

        recorded.push(RecordedClientFrame {
            index: i,
            t_ms: tick_now.duration_since(t0).as_secs_f64() * 1000.0,
            pred_x,
            pred_y,
            srv_x,
            srv_y,
            frame_seq,
            layer_count,
            scene_snapshot: None,
            rgba,
        });
    }

    chrome_child.shutdown().await;
    let _ = std::fs::remove_dir_all(&profile_dir);
    Ok(recorded)
}

fn is_harness_frame_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("frame_").and_then(|s| s.strip_suffix(".png")) else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

fn load_png_dir(dir: &Path) -> Result<Vec<(String, Arc<RgbaImage>)>, String> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| format!("read dir {} failed: {e}", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("png"))
        .collect();
    paths.sort();
    let mut imgs = Vec::with_capacity(paths.len());
    for p in paths {
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_owned();
        let bytes =
            std::fs::read(&p).map_err(|e| format!("read {} failed: {e}", p.display()))?;
        imgs.push((name, Arc::new(RgbaImage::decode_png(&bytes)?)));
    }
    Ok(imgs)
}

fn prepare_clean_png_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("create {} failed: {e}", dir.display()))?;
    for entry in std::fs::read_dir(dir)
        .map_err(|e| format!("read {} failed: {e}", dir.display()))?
        .flatten()
    {
        let p = entry.path();
        let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if is_harness_frame_name(fname) {
            std::fs::remove_file(&p)
                .map_err(|e| format!("remove stale {} failed: {e}", p.display()))?;
        }
    }
    Ok(())
}

fn create_exclusive_temp_dir(parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("create {} failed: {e}", parent.display()))?;
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    for attempt in 0u32..1024 {
        let candidate = parent.join(format!("{prefix}_{pid}_{nanos}_{attempt}"));
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(format!(
                    "create exclusive temp dir {} failed: {e}",
                    candidate.display()
                ));
            }
        }
    }
    Err(format!(
        "exhausted attempts creating exclusive temp dir under {}",
        parent.display()
    ))
}

fn extract_video_to_exclusive_dir(video: &Path, parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    if !video.is_file() {
        return Err(format!("input video does not exist: {}", video.display()));
    }
    let dir = create_exclusive_temp_dir(parent, prefix)?;
    let status = std::process::Command::new("ffmpeg")
        .arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(video)
        .arg(dir.join("frame_%05d.png"))
        .status()
        .map_err(|e| {
            let _ = std::fs::remove_dir_all(&dir);
            format!("ffmpeg decode failed: {e}")
        })?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(format!("ffmpeg failed extracting {}", video.display()));
    }
    Ok(dir)
}

fn parse_numbered_frame_index(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("frame_")?.strip_suffix(".png")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    rest.parse::<u64>().ok()
}

fn validate_contiguous_numbered_dir(entries: &[(String, Arc<RgbaImage>)], label: &str) -> Result<(), String> {
    let nums: Vec<Option<u64>> = entries
        .iter()
        .map(|(name, _)| parse_numbered_frame_index(name))
        .collect();
    if nums.iter().all(Option::is_some) && nums.len() >= 2 {
        let first = nums[0].unwrap();
        for (i, n) in nums.iter().enumerate() {
            let expected = first + (i as u64);
            let got = n.unwrap();
            if got != expected {
                return Err(format!(
                    "gap in numbered {label} frames at index {i}: expected frame index {expected}, got '{}'",
                    entries[i].0
                ));
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_compare(
    ref_dir: Option<PathBuf>,
    cand_dir: Option<PathBuf>,
    ref_video: Option<PathBuf>,
    cand_video: Option<PathBuf>,
    out_dir: PathBuf,
    fps: u32,
    panel_scale: usize,
    no_video: bool,
    min_ssim: Option<f64>,
    max_tile_diff32: Option<f64>,
) -> Result<(), String> {
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("create out_dir failed: {e}"))?;

    let mut owned_temp_dirs: Vec<PathBuf> = Vec::new();
    let ref_is_dir = ref_dir.is_some();
    let cand_is_dir = cand_dir.is_some();
    let resolved_ref_dir = match (ref_dir, ref_video) {
        (Some(d), _) => d,
        (None, Some(v)) => {
            let d = extract_video_to_exclusive_dir(&v, &out_dir, "_extracted_ref")?;
            owned_temp_dirs.push(d.clone());
            d
        }
        (None, None) => return Err("provide --ref-dir or --ref-video".into()),
    };
    let resolved_cand_dir = match (cand_dir, cand_video) {
        (Some(d), _) => d,
        (None, Some(v)) => {
            let d = match extract_video_to_exclusive_dir(&v, &out_dir, "_extracted_cand") {
                Ok(d) => d,
                Err(e) => {
                    for td in owned_temp_dirs {
                        let _ = std::fs::remove_dir_all(td);
                    }
                    return Err(e);
                }
            };
            owned_temp_dirs.push(d.clone());
            d
        }
        (None, None) => {
            for td in owned_temp_dirs {
                let _ = std::fs::remove_dir_all(td);
            }
            return Err("provide --cand-dir or --cand-video".into());
        }
    };

    let res = (|| -> Result<(), String> {
        let ref_entries = load_png_dir(&resolved_ref_dir)?;
        let cand_entries = load_png_dir(&resolved_cand_dir)?;
        if ref_entries.is_empty() || cand_entries.is_empty() {
            return Err(format!(
                "no PNG frames found to compare (ref={}, cand={})",
                ref_entries.len(),
                cand_entries.len()
            ));
        }
        if ref_entries.len() != cand_entries.len() {
            return Err(format!(
                "incomplete recording pair: ref has {} frames, cand has {} frames",
                ref_entries.len(),
                cand_entries.len()
            ));
        }
        if ref_is_dir {
            validate_contiguous_numbered_dir(&ref_entries, "ref")?;
        }
        if cand_is_dir {
            validate_contiguous_numbered_dir(&cand_entries, "cand")?;
        }
        if ref_is_dir && cand_is_dir {
            for (i, ((rname, _), (cname, _))) in
                ref_entries.iter().zip(cand_entries.iter()).enumerate()
            {
                if rname != cname {
                    return Err(format!(
                        "mismatched frame identity at index {i}: ref has '{rname}', cand has '{cname}'"
                    ));
                }
            }
        }
        let ref_frames: Vec<Arc<RgbaImage>> =
            ref_entries.into_iter().map(|(_, img)| img).collect();
        let cand_frames: Vec<Arc<RgbaImage>> =
            cand_entries.into_iter().map(|(_, img)| img).collect();
        let n = ref_frames.len();

        let mut analyses = Vec::with_capacity(n);
        let mut cum_y = 0.0f32;
        let dt_ms = 1000.0 / (fps.max(1) as f64);
        for i in 0..n {
            let prev = if i > 0 {
                let est_dy =
                    estimate_vertical_shift(&ref_frames[i - 1], &ref_frames[i], 0).unwrap_or(0);
                let prev_y = cum_y;
                cum_y += est_dy as f32;
                Some((
                    ref_frames[i - 1].as_ref(),
                    cand_frames[i - 1].as_ref(),
                    0.0f32,
                    prev_y,
                ))
            } else {
                None
            };
            let a = analyze_frame(
                i,
                (i as f64) * dt_ms,
                0.0,
                cum_y,
                0.0,
                cum_y,
                i as u64,
                0,
                &ref_frames[i],
                &cand_frames[i],
                prev,
                None,
            )?;
            analyses.push(a);
        }

        let cand_refs: Vec<&RgbaImage> = cand_frames[..n].iter().map(Arc::as_ref).collect();
        let extra_meta = json!({
            "mode": "compare",
            "ref_dir": resolved_ref_dir.display().to_string(),
            "cand_dir": resolved_cand_dir.display().to_string(),
            "fps": fps,
        });
        emit_outputs_and_check(
            &out_dir,
            &ref_frames[..n],
            &cand_refs,
            &analyses,
            fps,
            panel_scale,
            no_video,
            extra_meta,
            min_ssim,
            max_tile_diff32,
        )
    })();
    for d in owned_temp_dirs {
        let _ = std::fs::remove_dir_all(d);
    }
    res
}

#[allow(clippy::too_many_arguments)]
fn emit_outputs_and_check(
    out_dir: &Path,
    ref_frames: &[Arc<RgbaImage>],
    cand_frames: &[&RgbaImage],
    analyses: &[FrameAnalysis],
    fps: u32,
    panel_scale: usize,
    no_video: bool,
    extra_meta: Value,
    min_ssim: Option<f64>,
    max_tile_diff32: Option<f64>,
) -> Result<(), String> {
    let summary = summarize_video(analyses);

    // Build all triptych RGB frames for MP4 + pick top-5 worst frames for contact sheet.
    let mut video_rgb_frames: Vec<(u32, u32, Vec<u8>)> = Vec::with_capacity(analyses.len());
    let mut max_w = 0u32;
    let mut max_h = 0u32;

    for i in 0..analyses.len() {
        let (w, h, rgb) = render_triptych_frame_rgb(
            &ref_frames[i],
            cand_frames[i],
            &analyses[i],
            panel_scale,
        );
        max_w = max_w.max(w);
        max_h = max_h.max(h);
        video_rgb_frames.push((w, h, rgb));
    }

    // Select up to 5 most severe distinct frames (spaced by >= 4 frames when possible).
    let mut ranked: Vec<usize> = (0..analyses.len()).collect();
    ranked.sort_by(|&a, &b| {
        let fa = &analyses[a];
        let fb = &analyses[b];
        let sa = fa.spatial.ssim
            - fa.tiles.max_tile_diff32_pct * 0.0025
            - fa.temporal.excess_temporal_pct * 0.01
            - fa.stale_scroll_ghost_pct * 0.015;
        let sb = fb.spatial.ssim
            - fb.tiles.max_tile_diff32_pct * 0.0025
            - fb.temporal.excess_temporal_pct * 0.01
            - fb.stale_scroll_ghost_pct * 0.015;
        sa.total_cmp(&sb)
    });
    let mut selected: Vec<usize> = Vec::new();
    for idx in ranked {
        if selected.iter().all(|&s| s.abs_diff(idx) >= 4) {
            selected.push(idx);
            if selected.len() >= 5 {
                break;
            }
        }
    }
    if selected.is_empty() && !analyses.is_empty() {
        selected.push(0);
    }
    let contact_frames: Vec<(u32, u32, Vec<u8>)> = selected
        .iter()
        .map(|&idx| video_rgb_frames[idx].clone())
        .collect();
    let worst_png = out_dir.join("worst_frames.png");
    write_contact_sheet_png(&worst_png, &contact_frames)?;

    let mut mp4_path = None;
    let mut slowmo_path = None;
    if !no_video && !video_rgb_frames.is_empty() {
        let normalized_frames: Vec<Vec<u8>> = video_rgb_frames
            .iter()
            .map(|(w, h, rgb)| {
                if *w == max_w && *h == max_h {
                    rgb.clone()
                } else {
                    let mw = max_w as usize;
                    let mh = max_h as usize;
                    let fw = *w as usize;
                    let fh = *h as usize;
                    let mut out = vec![15u8; mw * mh * 3];
                    let row_bytes = fw.min(mw) * 3;
                    for y in 0..fh.min(mh) {
                        let s = y * fw * 3;
                        let d = y * mw * 3;
                        out[d..d + row_bytes].copy_from_slice(&rgb[s..s + row_bytes]);
                    }
                    out
                }
            })
            .collect();
        let p_rt = out_dir.join("comparison.mp4");
        encode_mp4_from_rgb_frames(&p_rt, max_w, max_h, fps, &normalized_frames)?;
        mp4_path = Some(p_rt.display().to_string());

        let p_slow = out_dir.join("comparison_slowmo.mp4");
        let slow_fps = (fps / 5).max(8);
        encode_mp4_from_rgb_frames(&p_slow, max_w, max_h, slow_fps, &normalized_frames)?;
        slowmo_path = Some(p_slow.display().to_string());
    }

    let report_path = out_dir.join("report.json");
    let report = json!({
        "meta": extra_meta,
        "summary": summary_to_json(&summary),
        "artifacts": {
            "worst_frames_png": worst_png.display().to_string(),
            "comparison_mp4": mp4_path,
            "comparison_slowmo_mp4": slowmo_path,
        },
        "worst_frame_indices": selected,
        "frames": analyses.iter().map(frame_analysis_to_json).collect::<Vec<_>>(),
    });
    std::fs::write(&report_path, serde_json::to_string_pretty(&report).unwrap())
        .map_err(|e| format!("write report.json failed: {e}"))?;

    println!("\n=== Video Fidelity Summary ({} frames) ===", summary.frame_count);
    println!(
        "  Spatial  : mean SSIM={:.4}  p05 SSIM={:.4}  min SSIM={:.4}  max MAE={:.2}  max >32px={:.2}%",
        summary.mean_ssim, summary.p05_ssim, summary.min_ssim, summary.max_mae, summary.max_diff32_pct
    );
    println!(
        "  Localized: max 32x32 tile MAE={:.2}  max tile >32px={:.2}%",
        summary.max_tile_mae, summary.max_tile_diff32_pct
    );
    println!(
        "  Temporal : max excess churn={:.2}%  max tile churn={:.2}%  max stale-scroll ghost={:.2}%  stutter frames={}",
        summary.max_temporal_pct,
        summary.max_tile_temporal_pct,
        summary.max_stale_ghost_pct,
        summary.stutter_frames
    );
    println!(
        "  Artifacts: {}/{} flagged frames  (worst spatial: F{:04}, worst temporal: F{:04})",
        summary.artifact_frames,
        summary.frame_count,
        summary.worst_frame_index,
        summary.worst_temporal_frame_index
    );
    println!("  Worst frames sheet : {}", worst_png.display());
    if let Some(p) = &mp4_path {
        println!("  Comparison MP4     : {p}");
    }
    if let Some(p) = &slowmo_path {
        println!("  Slow-mo MP4        : {p}");
    }
    println!("  JSON report        : {}", report_path.display());

    if let Some(min_s) = min_ssim
        && summary.min_ssim < min_s
    {
        return Err(format!(
            "min_ssim {:.4} fell below threshold {:.4}",
            summary.min_ssim, min_s
        ));
    }
    if let Some(max_t) = max_tile_diff32
        && summary.max_tile_diff32_pct > max_t
    {
        return Err(format!(
            "max_tile_diff32_pct {:.2}% exceeded threshold {:.2}%",
            summary.max_tile_diff32_pct, max_t
        ));
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let res = match cli.cmd {
        Cmd::Capture {
            url,
            out_dir,
            backend,
            scenario,
            single_binary,
            chrome_bin,
            client_dir,
            width,
            height,
            fps,
            frames,
            delta_y,
            start_y,
            cursor_x,
            cursor_y,
            rtt_ms,
            wire_coalesce_ms,
            settle_ms,
            pre_eval,
            panel_scale,
            save_frames,
            no_video,
            min_ssim,
            max_tile_diff32,
        } => {
            run_capture(
                url,
                out_dir,
                backend,
                scenario,
                single_binary,
                chrome_bin,
                client_dir,
                width,
                height,
                fps,
                frames,
                delta_y,
                start_y,
                cursor_x,
                cursor_y,
                rtt_ms,
                wire_coalesce_ms,
                settle_ms,
                pre_eval,
                panel_scale,
                save_frames,
                no_video,
                min_ssim,
                max_tile_diff32,
            )
            .await
        }
        Cmd::Compare {
            ref_dir,
            cand_dir,
            ref_video,
            cand_video,
            out_dir,
            fps,
            panel_scale,
            no_video,
            min_ssim,
            max_tile_diff32,
        } => run_compare(
            ref_dir,
            cand_dir,
            ref_video,
            cand_video,
            out_dir,
            fps,
            panel_scale,
            no_video,
            min_ssim,
            max_tile_diff32,
        ),
    };
    if let Err(err) = res {
        eprintln!("error: {err}");
        std::process::exit(1);
    }
}
