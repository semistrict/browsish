mod a11y;
mod cdp;
mod display;
mod display_list_version;
mod element_inspect;
mod font_subsetter;
mod keys;
mod oopif;
mod presses;
mod reference_frames;
mod scene_resources;
mod session_sink;

pub use element_inspect::DomInspectTarget;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use bvs_proto::{
    A11yActionKind, BVS_MAGIC, BVS_VERSION, ClientMessage, CursorKind, CursorRegion, KeyKind,
    MSG_AUDIO_CHUNK, MSG_CONFIGURE_EXTERNAL_VIDEO, MSG_DEFINE_ALPHABET, MSG_DEFINE_DISPLAY_LIST,
    MSG_DEFINE_FONT,
    MSG_DEFINE_IMAGE, MSG_EVICT_RESOURCES, MSG_PRESENT_EXTERNAL_TEXTURE, MSG_SCENE_FRAME,
    MSG_UPDATE_EXTERNAL_TEXTURE, NavActionKind, PointerKind, Rect, SelectOptionItem,
    ServerMessage, content_id, encode_server_message,
};
use cdp::Cdp;
pub use display::BrowserDisplay;
use font_subsetter::FontSubsetter;
use futures_util::{SinkExt, StreamExt};
use keys::{cdp_modifiers, typed_text, virtual_key_code};
use oopif::{OopifComposer, RendererScene};
use serde_json::{Value, json};
pub use session_sink::{
    ClientKnownResources, PageScope, SessionSink, SubscriberFilter, Understands,
};
use session_sink::{INPUT_ACK_DELAY_MS, SCROLL_ACK_WITHOUT_SCENE_MS, now_epoch_ms};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::Message as WsMsg;

const FLAG_ZSTD: u8 = 1 << 0;
const ZSTD_THRESHOLD: usize = 256;
const MSG_RENDERER_SCENE: u8 = 0x0D;

#[derive(Debug, Error)]
pub enum ChromiumError {
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("cdp connection failed: {0}")]
    Cdp(String),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

/// A completed download stored inside the remote Chromium host, ready for the client browser.
#[derive(Debug, Clone)]
pub struct CompletedDownload {
    pub download_id: String,
    pub path: PathBuf,
    pub filename: String,
    pub size_bytes: u64,
    pub created_at_ms: u64,
}

struct DownloadStoreInner {
    entries: HashMap<String, CompletedDownload>,
    order: Vec<String>,
}

/// Deduplicated, browser-wide registry of completed Chromium downloads plus a broadcast channel
/// so every connected whole-browser client is notified regardless of which tab triggered it.
pub struct DownloadStore {
    inner: Mutex<DownloadStoreInner>,
    ready_tx: broadcast::Sender<CompletedDownload>,
}

impl Default for DownloadStore {
    fn default() -> Self {
        Self::new()
    }
}

impl DownloadStore {
    pub fn new() -> Self {
        let (ready_tx, _) = broadcast::channel(64);
        Self {
            inner: Mutex::new(DownloadStoreInner {
                entries: HashMap::new(),
                order: Vec::new(),
            }),
            ready_tx,
        }
    }

    pub fn contains(&self, id: &str) -> bool {
        self.inner.lock().unwrap().entries.contains_key(id)
    }

    /// Registers a completed download once per `download_id` and broadcasts it to subscribers.
    /// Returns `None` if `download_id` was already registered.
    pub fn register(
        &self,
        download_id: String,
        path: PathBuf,
        filename: String,
        size_bytes: u64,
    ) -> Option<CompletedDownload> {
        if download_id.is_empty() {
            return None;
        }
        let created_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let record = {
            let mut inner = self.inner.lock().unwrap();
            if inner.entries.contains_key(&download_id) {
                return None;
            }
            let record = CompletedDownload {
                download_id: download_id.clone(),
                path,
                filename,
                size_bytes,
                created_at_ms,
            };
            inner.entries.insert(download_id.clone(), record.clone());
            inner.order.push(download_id);
            record
        };
        let _ = self.ready_tx.send(record.clone());
        Some(record)
    }

    pub fn get(&self, id: &str) -> Option<CompletedDownload> {
        self.inner.lock().unwrap().entries.get(id).cloned()
    }

    /// Returns completed downloads newest-first.
    pub fn list(&self) -> Vec<CompletedDownload> {
        let inner = self.inner.lock().unwrap();
        inner
            .order
            .iter()
            .rev()
            .filter_map(|id| inner.entries.get(id).cloned())
            .collect()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CompletedDownload> {
        self.ready_tx.subscribe()
    }
}

/// Shared registry of completed Chromium downloads (`download_id -> CompletedDownload`).
pub type DownloadRegistry = Arc<DownloadStore>;

/// Snapshot of a tab's page metadata (for `/api/tabs` and diagnostics).
#[derive(Debug, Clone)]
pub struct TabMetaSnapshot {
    pub url: String,
    pub title: String,
    pub is_loading: bool,
    pub favicon_url: String,
}

#[derive(Clone)]
struct PageMetaState {
    url: String,
    title: String,
    favicon_url: String,
    cursor: CursorKind,
    can_go_back: bool,
    can_go_forward: bool,
    is_loading: bool,
    history_entries: Vec<(i64, String)>,
    history_index: usize,
}

impl Default for PageMetaState {
    fn default() -> Self {
        Self {
            url: String::new(),
            title: String::from("browsish"),
            favicon_url: String::new(),
            cursor: CursorKind::Default,
            can_go_back: false,
            can_go_forward: false,
            is_loading: true,
            history_entries: Vec::new(),
            history_index: 0,
        }
    }
}

/// A page's encoded `PageMeta` and the URL it names, as [`SessionSink::emit_meta`] takes them.
struct PageMetaFrame {
    url: String,
    frame: Vec<u8>,
}

impl PageMetaFrame {
    fn emit(self, sink: &SessionSink) {
        sink.emit_meta(&self.url, self.frame);
    }

    /// Emits it without notifying the tab list (cursor-only changes).
    fn emit_silent(self, sink: &SessionSink) {
        sink.emit_meta_silent(&self.url, self.frame);
    }
}

impl PageMetaState {
    fn to_frame(&self) -> PageMetaFrame {
        PageMetaFrame {
            url: self.url.clone(),
            frame: encode_server_message(&ServerMessage::PageMeta {
                url: self.url.clone(),
                title: self.title.clone(),
                cursor: self.cursor,
                can_go_back: self.can_go_back,
                can_go_forward: self.can_go_forward,
                is_loading: self.is_loading,
            }),
        }
    }
}

#[derive(Default)]
struct ClientInputState {
    pressed_buttons: u32,
    last_pos: (f32, f32),
    last_down_at: Option<Instant>,
    last_down_pos: (f32, f32),
    click_count: u32,
    /// Keys currently held down by this client: `code -> (key, modifiers)`.
    held_keys: HashMap<String, (String, u8)>,
}

struct MultiClientInputState {
    clients: HashMap<u64, ClientInputState>,
    active_drag_client: Option<u64>,
    last_pointer_client: Option<u64>,
    last_cursor_probe: Instant,
}

impl Default for MultiClientInputState {
    fn default() -> Self {
        Self {
            clients: HashMap::new(),
            active_drag_client: None,
            last_pointer_client: None,
            last_cursor_probe: Instant::now() - Duration::from_secs(1),
        }
    }
}

/// Non-blocking handle used by Chromium's browser UI thread (in-process single-binary mode)
/// to feed sandboxed Mojo `BrowsishBvsSink` envelopes and in-process `DevToolsAgentHost`
/// messages into a `ChromiumSession`.
#[derive(Clone)]
pub struct InProcessTabHandle {
    bvs_tx: mpsc::UnboundedSender<(u64, Vec<u8>)>,
    cdp_in_tx: mpsc::UnboundedSender<String>,
}

impl InProcessTabHandle {
    pub fn push_bvs_envelope(&self, conn_id: u64, envelope: &[u8]) {
        let _ = self.bvs_tx.send((conn_id, envelope.to_vec()));
    }

    pub fn push_cdp_message(&self, json: &str) {
        let _ = self.cdp_in_tx.send(json.to_owned());
    }
}

static NEXT_CDP_PROXY_ID: AtomicU64 = AtomicU64::new(1);

struct CdpProxySubscriber {
    id: u64,
    id_map: Arc<Mutex<HashMap<u64, Value>>>,
    tx: mpsc::UnboundedSender<String>,
}

/// Live bidirectional CDP proxy handle multiplexed onto a tab's existing `DevToolsAgentHost`.
/// External CDP request IDs are remapped onto the tab's own command ids so they never
/// collide with internal `browsish` CDP calls, and restored on the way back.
pub struct CdpProxyHandle {
    id: u64,
    cdp: Cdp,
    id_map: Arc<Mutex<HashMap<u64, Value>>>,
    proxies: Arc<Mutex<Vec<CdpProxySubscriber>>>,
    rx: mpsc::UnboundedReceiver<String>,
}

impl CdpProxyHandle {
    pub fn send_raw(&self, txt: &str) -> Result<(), ChromiumError> {
        let mut val: Value = serde_json::from_str(txt)
            .map_err(|e| ChromiumError::Cdp(format!("invalid CDP JSON: {e}")))?;
        let Some(obj) = val.as_object_mut() else {
            return Err(ChromiumError::Cdp("CDP message must be a JSON object".into()));
        };
        let mut remapped_id: Option<u64> = None;
        if let Some(orig_id) = obj.get("id").cloned() {
            let internal_id = self.cdp.alloc_id();
            self.id_map.lock().unwrap().insert(internal_id, orig_id);
            obj.insert("id".to_owned(), json!(internal_id));
            remapped_id = Some(internal_id);
        }
        let sent = self.cdp.send_message(val);
        if sent.is_err()
            && let Some(internal_id) = remapped_id
        {
            self.id_map.lock().unwrap().remove(&internal_id);
        }
        sent
    }

    pub async fn recv(&mut self) -> Option<String> {
        self.rx.recv().await
    }
}

impl Drop for CdpProxyHandle {
    fn drop(&mut self) {
        self.proxies.lock().unwrap().retain(|p| p.id != self.id);
    }
}

/// A viewer's input that Chromium has been given, by the id of the CDP call that gave it: the
/// viewer learns when Chromium has handled it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AwaitedInput {
    Scroll { client_id: u64, seq: u64 },
    /// A key press or a click.
    Press { client_id: u64, seq: u64 },
}

/// Drives a patched Chromium tab, either:
/// - Out-of-process (`spawn` / `spawn_with_args`): child `headless_shell`, localhost CDP WebSocket, `AF_UNIX` BVS socket
/// - In-process (`from_in_process`): shared `HeadlessBrowser`, in-process `DevToolsAgentHost`, sandbox-safe Mojo `BrowsishBvsSink`
pub struct ChromiumSession {
    child: Mutex<Option<Child>>,
    socket_path: Mutex<Option<PathBuf>>,
    on_close: Mutex<Option<Box<dyn FnOnce() + Send + Sync>>>,
    sink: Arc<SessionSink>,
    font_subsetter: Arc<Mutex<FontSubsetter>>,
    cdp: Cdp,
    awaited_inputs: Arc<Mutex<HashMap<u64, AwaitedInput>>>,
    cdp_proxies: Arc<Mutex<Vec<CdpProxySubscriber>>>,
    meta_state: Arc<Mutex<PageMetaState>>,
    /// Viewport the client last asked for, in CSS pixels.
    last_viewport: Arc<Mutex<(u32, u32)>>,
    last_throttled_kbps: AtomicU64,
    /// The browser display this tab's window lives on.
    display: Arc<BrowserDisplay>,
    /// True while `Emulation.setDeviceMetricsOverride` sizes the viewport (mobile
    /// emulation, or the fallback when the window can't be resized).
    metrics_override: Arc<AtomicBool>,
    /// True for surfaces Chrome sizes itself (extension popups auto-size to
    /// their content, side panels follow the panel): client viewport changes
    /// must not override their device metrics.
    native_viewport: AtomicBool,
    mobile_emulation: Arc<AtomicBool>,
    has_native_cursor: bool,
    input_state: Mutex<MultiClientInputState>,
    cursor_probe_in_flight: Arc<AtomicBool>,
    a11y_trigger_tx: mpsc::UnboundedSender<()>,
    open_tab_tx: Option<mpsc::UnboundedSender<(String, bool)>>,
    ui_event_tx: Arc<Mutex<Option<(u32, mpsc::UnboundedSender<Value>)>>>,
    download_dir: PathBuf,
    /// Chromium's own frames of the tab while a viewer watches, for problem reports.
    reference_frames: Arc<Mutex<reference_frames::ReferenceFrames>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

/// What a report finds of the frames frozen when its viewer pressed Report.
pub enum FrozenReferenceFrames {
    /// The frames (`chromium.brf`, see `reference_frames::encode_frozen`), and Chromium's
    /// full-size screenshot from the press.
    Ready { frames: Vec<u8>, reference_png: Option<Vec<u8>> },
    /// Still capturing for this long.
    Capturing(Duration),
    Unknown,
}

const MIN_VIEWPORT_W: u32 = 200;
const MIN_VIEWPORT_H: u32 = 120;
/// Maximum virtual viewport height (allows tall multiplayer independent-scroll canvases).
const MAX_VIEWPORT_H: u32 = 16384;
/// How long a tab's rendered size must hold before it counts as a layout change rather
/// than a resize in progress.
const VIEWPORT_SETTLE: Duration = Duration::from_millis(200);

/// Returns the root document scroll container's `content_h` (0.0 if none present).
pub fn root_scroll_content_height(scroll_nodes: &[bvs_proto::ScrollNode]) -> f32 {
    let mut best: Option<&bvs_proto::ScrollNode> = None;
    let mut best_area = -1.0f32;
    for node in scroll_nodes {
        let area = (node.viewport_rect.right - node.viewport_rect.left).max(0.0)
            * (node.viewport_rect.bottom - node.viewport_rect.top).max(0.0);
        let is_root = node.parent_scroll_id == 0;
        let best_is_root = best.is_some_and(|b| b.parent_scroll_id == 0);
        if best.is_none()
            || (is_root && !best_is_root)
            || (is_root == best_is_root && area > best_area)
        {
            best = Some(node);
            best_area = area;
        }
    }
    best.map_or(0.0, |n| {
        if n.content_h.is_finite() {
            n.content_h.max(0.0)
        } else {
            0.0
        }
    })
}

fn clamp_viewport(viewport_w: f32, viewport_h: f32) -> (u32, u32) {
    let w = if viewport_w.is_finite() {
        (viewport_w.round() as u32).clamp(MIN_VIEWPORT_W, 7680)
    } else {
        1280
    };
    let h = if viewport_h.is_finite() {
        (viewport_h.round() as u32).clamp(MIN_VIEWPORT_H, MAX_VIEWPORT_H)
    } else {
        800
    };
    (w, h)
}

fn device_metrics_override_params(w: u32, h: u32, mobile: bool) -> Value {
    let landscape = w > h;
    json!({
        "width": w,
        "height": h,
        "deviceScaleFactor": 1,
        "mobile": mobile,
        "screenWidth": w,
        "screenHeight": h,
        "screenOrientation": {
            "type": if landscape { "landscapePrimary" } else { "portraitPrimary" },
            "angle": if landscape { 90 } else { 0 },
        },
    })
}

/// What it takes to size one tab's viewport, detached from the session so a resize can
/// run on a task of its own.
struct ViewportSizer {
    cdp: Cdp,
    display: Arc<BrowserDisplay>,
    last_viewport: Arc<Mutex<(u32, u32)>>,
    mobile_emulation: Arc<AtomicBool>,
    metrics_override: Arc<AtomicBool>,
}

impl ViewportSizer {
    /// Sizes the viewport by emulation. Pages render in 1:1 CSS pixels; the client scales
    /// by its own device pixel ratio.
    fn override_metrics(&self, mobile: bool) {
        let (w, h) = *self.last_viewport.lock().unwrap();
        self.metrics_override.store(true, Ordering::Relaxed);
        self.cdp.send(
            "Emulation.setDeviceMetricsOverride",
            device_metrics_override_params(w, h, mobile),
        );
    }

    async fn fit_desktop(&self) {
        match self
            .display
            .fit_window(&self.cdp, &self.last_viewport)
            .await
        {
            Ok(()) => {
                if !self.mobile_emulation.load(Ordering::Relaxed)
                    && self.metrics_override.swap(false, Ordering::Relaxed)
                {
                    self.cdp
                        .send("Emulation.clearDeviceMetricsOverride", json!({}));
                }
            }
            Err(err) => {
                tracing::warn!(%err, "could not size the browser window; emulating the viewport");
                if !self.mobile_emulation.load(Ordering::Relaxed) {
                    self.override_metrics(false);
                }
            }
        }
    }

    /// Keeps the window fitted as Chrome's own UI changes the room the tab has: a side
    /// panel opening takes width from the tab after the window was sized, and closing it
    /// gives the width back. When the size the tab renders at settles away from the
    /// requested viewport, fits the window again.
    async fn keep_fitted(self, mut rendered: watch::Receiver<(u32, u32)>) {
        let mut drift = DriftGuard::default();
        while rendered.changed().await.is_ok() {
            loop {
                match tokio::time::timeout(VIEWPORT_SETTLE, rendered.changed()).await {
                    Ok(Ok(())) => continue,
                    Ok(Err(_)) => return,
                    Err(_) => break,
                }
            }
            if self.mobile_emulation.load(Ordering::Relaxed) {
                continue;
            }
            let size = *rendered.borrow_and_update();
            let wanted = *self.last_viewport.lock().unwrap();
            if drift.should_refit(size, wanted) {
                tracing::info!(?size, ?wanted, "tab no longer matches its viewport; refitting the window");
                self.fit_desktop().await;
            }
        }
    }
}

/// Refits once per drift (a tab rendering at one size while another is wanted), so a
/// size the window cannot reach does not refit forever.
#[derive(Default)]
struct DriftGuard {
    refitted: Option<((u32, u32), (u32, u32))>,
}

impl DriftGuard {
    fn should_refit(&mut self, rendered: (u32, u32), wanted: (u32, u32)) -> bool {
        if rendered == wanted || rendered == (0, 0) {
            self.refitted = None;
            return false;
        }
        if self.refitted == Some((rendered, wanted)) {
            return false;
        }
        self.refitted = Some((rendered, wanted));
        true
    }
}

impl ChromiumSession {
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn(
        chromium_bin: &Path,
        session_id: &str,
        initial_url: &str,
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        on_meta_change: Option<mpsc::UnboundedSender<()>>,
        open_tab_tx: Option<mpsc::UnboundedSender<(String, bool)>>,
        downloads: Option<DownloadRegistry>,
    ) -> Result<Self, ChromiumError> {
        Self::spawn_with_args(
            chromium_bin,
            &[],
            session_id,
            initial_url,
            viewport_w,
            viewport_h,
            dpr,
            on_meta_change,
            open_tab_tx,
            downloads,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_with_args(
        chromium_bin: &Path,
        extra_args: &[String],
        session_id: &str,
        initial_url: &str,
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        on_meta_change: Option<mpsc::UnboundedSender<()>>,
        open_tab_tx: Option<mpsc::UnboundedSender<(String, bool)>>,
        downloads: Option<DownloadRegistry>,
    ) -> Result<Self, ChromiumError> {
        // Each spawned tab is a browser process of its own, with its own display.
        let display = BrowserDisplay::new();
        let socket_path = std::env::temp_dir().join(format!("browsish-{session_id}.sock"));
        let _ = std::fs::remove_file(&socket_path);
        let unix_listener = UnixListener::bind(&socket_path)?;

        // Pick a free ephemeral localhost port for CDP
        let cdp_port = {
            let probe = TcpListener::bind("127.0.0.1:0").await?;
            probe.local_addr()?.port()
        };

        let (w, h) = clamp_viewport(viewport_w, viewport_h);

        let skip_raster = std::env::var("BROWSISH_ENABLE_RASTER").as_deref() != Ok("1");

        tracing::info!(
            bin = %chromium_bin.display(),
            socket = %socket_path.display(),
            cdp_port,
            w,
            h,
            dpr,
            skip_raster,
            "spawning Chromium"
        );

        let mut cmd = Command::new(chromium_bin);
        cmd.env("BROWSISH_SOCKET", &socket_path)
            .args(extra_args)
            // A full Chrome needs telling that there is no screen; headless_shell knows.
            .arg("--headless=new")
            .arg("--disable-gpu")
            .arg("--enable-unsafe-swiftshader")
            .arg("--disable-dev-shm-usage")
            .arg("--disable-audio-output")
            .arg("--disable-lcd-text")
            .arg("--enable-prefer-compositing-to-lcd-text")
            .arg(format!("--remote-debugging-port={cdp_port}"))
            .arg(format!("--window-size={w},{h}"));
        if std::env::var("BROWSISH_NO_SANDBOX").as_deref() == Ok("1") {
            cmd.arg("--no-sandbox").arg("--disable-gpu-sandbox");
        }
        if skip_raster {
            cmd.env("BROWSISH_SKIP_RASTER", "1");
        }
        if std::env::var("BROWSISH_OFFLINE").as_deref() == Ok("1") {
            cmd.arg("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost");
        }
        #[cfg(target_os = "linux")]
        {
            let parent_pid = unsafe { libc::getpid() };
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::getppid() != parent_pid {
                        libc::_exit(0);
                    }
                    Ok(())
                });
            }
        }
        let child = cmd
            .arg(initial_url)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;

        let acked_input_seq = Arc::new(AtomicU64::new(0));
        let awaited_inputs: Arc<Mutex<HashMap<u64, AwaitedInput>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let font_subsetter = Arc::new(Mutex::new(FontSubsetter::new()));
        let oopif_composer = Arc::new(Mutex::new(OopifComposer::default()));
        let sink = Arc::new(SessionSink::new(on_meta_change));

        // Spawn Unix socket BVS frame reader (accepts connections from main + OOPIF renderer processes)
        let bvs_sink = Arc::clone(&sink);
        let bvs_ack = Arc::clone(&acked_input_seq);
        let bvs_fonts = Arc::clone(&font_subsetter);
        let bvs_oopif = Arc::clone(&oopif_composer);
        let unix_task = tokio::spawn(async move {
            let mut next_conn_id: u64 = 1;
            loop {
                match unix_listener.accept().await {
                    Ok((stream, _)) => {
                        let conn_id = next_conn_id;
                        next_conn_id += 1;
                        let sink_c = Arc::clone(&bvs_sink);
                        let ack = Arc::clone(&bvs_ack);
                        let fonts = Arc::clone(&bvs_fonts);
                        let composer = Arc::clone(&bvs_oopif);
                        tokio::spawn(async move {
                            if let Err(err) = pump_bvs_unix_stream(
                                stream,
                                conn_id,
                                Arc::clone(&sink_c),
                                Arc::clone(&ack),
                                fonts,
                                Arc::clone(&composer),
                            )
                            .await
                            {
                                tracing::debug!(%err, conn_id, "browsish unix renderer stream closed");
                            }
                            let maybe_recomposed = {
                                let mut c = composer.lock().unwrap();
                                if c.remove_connection(conn_id) {
                                    c.compose(ack.load(Ordering::Relaxed))
                                } else {
                                    None
                                }
                            };
                            if let Some(scene) = maybe_recomposed {
                                sink_c.emit_scene(encode_server_message(&scene));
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

        let (cdp, mut cdp_rx) = Cdp::new();

        let writer_task = tokio::spawn(async move {
            while let Some(cmd) = cdp_rx.recv().await {
                if ws_write.send(WsMsg::Text(cmd.to_string().into())).await.is_err() {
                    break;
                }
            }
        });

        let meta_state = Arc::new(Mutex::new(PageMetaState {
            url: initial_url.to_owned(),
            ..PageMetaState::default()
        }));
        let cursor_probe_in_flight = Arc::new(AtomicBool::new(false));
        let (cursor_regions_tx, cursor_regions_task) =
            spawn_cursor_regions_publisher(cdp.clone(), Arc::clone(&sink));
        let (a11y_trigger_tx, a11y_task) =
            spawn_a11y_publisher(cdp.clone(), Arc::clone(&sink), cursor_regions_tx);

        let download_dir = std::env::temp_dir().join("browsish-downloads");
        let _ = std::fs::create_dir_all(&download_dir);
        let pending_downloads: Arc<Mutex<HashMap<String, String>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let meta_sink = Arc::clone(&sink);
        let reader_a11y_tx = a11y_trigger_tx.clone();
        let reader_open_tab_tx = open_tab_tx.clone();
        let reader_download_dir = download_dir.clone();
        let reader_pending_dl = Arc::clone(&pending_downloads);
        let reader_downloads = downloads.clone();
        let reader_ack = Arc::clone(&acked_input_seq);
        let reader_pending = Arc::clone(&awaited_inputs);
        let cdp_proxies: Arc<Mutex<Vec<CdpProxySubscriber>>> = Arc::new(Mutex::new(Vec::new()));
        let reader_cdp_proxies = Arc::clone(&cdp_proxies);
        let ui_event_tx: Arc<Mutex<Option<(u32, mpsc::UnboundedSender<Value>)>>> =
            Arc::new(Mutex::new(None));
        let reader_ui_event_tx = Arc::clone(&ui_event_tx);
        let reader_meta_state = Arc::clone(&meta_state);
        let reader_cdp = cdp.clone();
        let reader_task = tokio::spawn(async move {
            while let Some(Ok(msg)) = ws_read.next().await {
                let WsMsg::Text(txt) = msg else { continue };
                handle_cdp_incoming(
                    &txt,
                    &reader_pending,
                    &reader_ack,
                    &reader_cdp_proxies,
                    &reader_meta_state,
                    &reader_cdp,
                    &meta_sink,
                    &reader_a11y_tx,
                    reader_open_tab_tx.as_ref(),
                    &reader_download_dir,
                    &reader_pending_dl,
                    reader_downloads.as_ref(),
                    &reader_ui_event_tx,
                );
            }
        });

        let session = Self {
            child: Mutex::new(Some(child)),
            socket_path: Mutex::new(Some(socket_path)),
            on_close: Mutex::new(None),
            sink,
            font_subsetter,
            cdp,
            awaited_inputs,
            cdp_proxies,
            meta_state,
            last_viewport: Arc::new(Mutex::new((0, 0))),
            last_throttled_kbps: AtomicU64::new(0),
            display,
            metrics_override: Arc::new(AtomicBool::new(false)),
            native_viewport: AtomicBool::new(false),
            mobile_emulation: Arc::new(AtomicBool::new(false)),
            has_native_cursor: false,
            input_state: Mutex::new(MultiClientInputState::default()),
            cursor_probe_in_flight,
            a11y_trigger_tx,
            open_tab_tx,
            ui_event_tx,
            download_dir,
            reference_frames: Arc::default(),
            tasks: Mutex::new(vec![
                unix_task,
                writer_task,
                reader_task,
                a11y_task,
                cursor_regions_task,
            ]),
        };

        session.init_cdp_session(Some((w, h)));
        Ok(session)
    }

    /// Creates a `ChromiumSession` backed by Chromium's in-process `HeadlessBrowser`:
    /// - Control plane: direct in-process `content::DevToolsAgentHost` (no TCP/WebSocket)
    /// - Data plane: sandbox-safe Mojo `BrowsishBvsSink` envelopes pushed via `InProcessTabHandle`
    ///
    /// Call `initialize_in_process(viewport_w, viewport_h)` right after posting `open_tab`
    /// to Chromium so initial CDP setup commands are guaranteed to arrive after the tab exists.
    #[allow(clippy::too_many_arguments)]
    pub fn from_in_process<F, C>(
        initial_url: &str,
        display: Arc<BrowserDisplay>,
        on_meta_change: Option<mpsc::UnboundedSender<()>>,
        open_tab_tx: Option<mpsc::UnboundedSender<(String, bool)>>,
        downloads: Option<DownloadRegistry>,
        send_cdp_fn: F,
        on_close: C,
    ) -> (Self, InProcessTabHandle)
    where
        F: Fn(&str) + Send + Sync + 'static,
        C: FnOnce() + Send + Sync + 'static,
    {
        let acked_input_seq = Arc::new(AtomicU64::new(0));
        let awaited_inputs: Arc<Mutex<HashMap<u64, AwaitedInput>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let font_subsetter = Arc::new(Mutex::new(FontSubsetter::new()));
        let oopif_composer = Arc::new(Mutex::new(OopifComposer::default()));
        let sink = Arc::new(SessionSink::new(on_meta_change));
        let meta_state = Arc::new(Mutex::new(PageMetaState {
            url: initial_url.to_owned(),
            ..PageMetaState::default()
        }));
        let cursor_probe_in_flight = Arc::new(AtomicBool::new(false));

        let (cdp, mut cdp_rx) = Cdp::new();
        let writer_task = tokio::spawn(async move {
            while let Some(cmd) = cdp_rx.recv().await {
                let txt = cmd.to_string();
                send_cdp_fn(&txt);
            }
        });

        let (cursor_regions_tx, cursor_regions_task) =
            spawn_cursor_regions_publisher(cdp.clone(), Arc::clone(&sink));
        let (a11y_trigger_tx, a11y_task) =
            spawn_a11y_publisher(cdp.clone(), Arc::clone(&sink), cursor_regions_tx.clone());

        let (cdp_in_tx, mut cdp_in_rx) = mpsc::unbounded_channel::<String>();
        let reader_pending = Arc::clone(&awaited_inputs);
        let reader_ack = Arc::clone(&acked_input_seq);
        let cdp_proxies: Arc<Mutex<Vec<CdpProxySubscriber>>> = Arc::new(Mutex::new(Vec::new()));
        let reader_cdp_proxies = Arc::clone(&cdp_proxies);
        let ui_event_tx: Arc<Mutex<Option<(u32, mpsc::UnboundedSender<Value>)>>> =
            Arc::new(Mutex::new(None));
        let reader_ui_event_tx = Arc::clone(&ui_event_tx);
        let reader_meta_state = Arc::clone(&meta_state);
        let reader_cdp = cdp.clone();
        let download_dir = std::env::temp_dir().join("browsish-downloads");
        let _ = std::fs::create_dir_all(&download_dir);
        let pending_downloads: Arc<Mutex<HashMap<String, String>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let reader_sink = Arc::clone(&sink);
        let reader_a11y_tx = a11y_trigger_tx.clone();
        let reader_open_tab_tx = open_tab_tx.clone();
        let reader_download_dir = download_dir.clone();
        let reader_pending_dl = Arc::clone(&pending_downloads);
        let reader_downloads = downloads;
        let reader_task = tokio::spawn(async move {
            while let Some(txt) = cdp_in_rx.recv().await {
                handle_cdp_incoming(
                    &txt,
                    &reader_pending,
                    &reader_ack,
                    &reader_cdp_proxies,
                    &reader_meta_state,
                    &reader_cdp,
                    &reader_sink,
                    &reader_a11y_tx,
                    reader_open_tab_tx.as_ref(),
                    &reader_download_dir,
                    &reader_pending_dl,
                    reader_downloads.as_ref(),
                    &reader_ui_event_tx,
                );
            }
        });

        let (bvs_tx, mut bvs_rx) = mpsc::unbounded_channel::<(u64, Vec<u8>)>();
        let bvs_sink = Arc::clone(&sink);
        let bvs_ack = Arc::clone(&acked_input_seq);
        let bvs_fonts = Arc::clone(&font_subsetter);
        let bvs_oopif = Arc::clone(&oopif_composer);
        let bvs_meta = Arc::clone(&meta_state);
        let bvs_cursor_regions_tx = cursor_regions_tx;
        let bvs_task = tokio::spawn(async move {
            let mut last_scene_regions_trigger = Instant::now() - Duration::from_secs(1);
            while let Some((conn_id, envelope)) = bvs_rx.recv().await {
                let msg_type = envelope.get(3).copied().unwrap_or(0);
                process_bvs_envelope(
                    &envelope,
                    conn_id,
                    &bvs_sink,
                    &bvs_ack,
                    &bvs_fonts,
                    &bvs_oopif,
                    Some(&bvs_meta),
                );
                if (msg_type == MSG_SCENE_FRAME || msg_type == MSG_RENDERER_SCENE)
                    && last_scene_regions_trigger.elapsed() >= Duration::from_millis(200)
                {
                    last_scene_regions_trigger = Instant::now();
                    let _ = bvs_cursor_regions_tx.send(());
                }
            }
        });

        let session = Self {
            child: Mutex::new(None),
            socket_path: Mutex::new(None),
            on_close: Mutex::new(Some(Box::new(on_close))),
            sink,
            font_subsetter,
            cdp,
            awaited_inputs,
            cdp_proxies,
            meta_state,
            last_viewport: Arc::new(Mutex::new((0, 0))),
            last_throttled_kbps: AtomicU64::new(0),
            display,
            metrics_override: Arc::new(AtomicBool::new(false)),
            native_viewport: AtomicBool::new(false),
            mobile_emulation: Arc::new(AtomicBool::new(false)),
            has_native_cursor: true,
            input_state: Mutex::new(MultiClientInputState::default()),
            cursor_probe_in_flight,
            a11y_trigger_tx,
            open_tab_tx,
            ui_event_tx,
            download_dir,
            reference_frames: Arc::default(),
            tasks: Mutex::new(vec![
                writer_task,
                reader_task,
                bvs_task,
                a11y_task,
                cursor_regions_task,
            ]),
        };

        (session, InProcessTabHandle { bvs_tx, cdp_in_tx })
    }

    /// Sends initial CDP domain enables + viewport metrics after `host.open_tab` has been posted.
    pub fn initialize_in_process(&self, viewport_w: f32, viewport_h: f32) {
        let (w, h) = clamp_viewport(viewport_w, viewport_h);
        self.init_cdp_session(Some((w, h)));
    }

    /// Initializes a session for a surface Chrome sizes itself (extension popup or
    /// side panel): enables CDP domains but never overrides device metrics.
    pub fn initialize_in_process_native_viewport(&self) {
        self.native_viewport.store(true, Ordering::Relaxed);
        self.init_cdp_session(None);
    }

    fn init_cdp_session(&self, viewport: Option<(u32, u32)>) {
        // A page tab (not a popup or side panel, which size themselves) keeps Chromium's
        // frames while a viewer watches, so a report can show Chromium's side of a moment.
        if viewport.is_some()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let task = runtime.spawn(reference_frames::run(
                self.cdp.clone(),
                Arc::clone(&self.sink),
                Arc::clone(&self.reference_frames),
            ));
            self.tasks.lock().unwrap().push(task);
        }
        self.send_cdp("Page.enable", json!({}));
        self.send_cdp("DOM.enable", json!({}));
        self.send_cdp("Accessibility.enable", json!({}));
        self.send_cdp(
            "Page.setInterceptFileChooserDialog",
            json!({ "enabled": true }),
        );
        self.send_cdp(
            "Browser.setDownloadBehavior",
            json!({
                "behavior": "allowAndName",
                "downloadPath": self.download_dir.to_string_lossy(),
                "eventsEnabled": true,
            }),
        );
        let _ = self.a11y_trigger_tx.send(());
        if let Some((w, h)) = viewport {
            *self.last_viewport.lock().unwrap() = (w, h);
            self.apply_viewport();
            tokio::spawn(
                self.viewport_sizer()
                    .keep_fitted(self.sink.watch_rendered_viewport()),
            );
        }
        spawn_refresh_nav_meta(
            self.cdp.clone(),
            Arc::clone(&self.meta_state),
            Arc::clone(&self.sink),
        );
    }

    pub fn attach(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
    ) -> u64 {
        self.sink.attach(tx, known)
    }

    pub fn attach_filtered(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
        filter: SubscriberFilter,
    ) -> u64 {
        self.sink.attach_filtered(tx, known, filter)
    }

    /// See [`SessionSink::attach_client`].
    pub fn attach_client(
        &self,
        client_id: u64,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
        filter: SubscriberFilter,
        scope: Option<PageScope>,
    ) -> u64 {
        self.sink.attach_client(client_id, tx, known, filter, scope)
    }

    /// Attaches a `/media-stream` subscriber, which sees only the pages in `scope` (all when
    /// `None`).
    pub fn attach_media(&self, tx: mpsc::Sender<Vec<u8>>, scope: Option<PageScope>) -> u64 {
        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        self.sink
            .attach_client(0, tx, known, SubscriberFilter::MediaOnly, scope)
    }

    /// Feeds the viewer's explicitly constrained last-mile bandwidth (< 5 Mbps)
    /// into Chromium's network throttler so MSE ABR players avoid 4K on cellular
    /// links while never choking normal broadband connections.
    pub fn apply_last_mile_kbps(&self, last_mile_kbps: u32) {
        let desired = if last_mile_kbps > 0 && last_mile_kbps < 5_000 {
            // Floor at 1500 kbps so page JS/UI/video navigation stays snappy.
            ((last_mile_kbps.max(1_500) + 250) / 500) * 500
        } else {
            0
        } as u64;

        let prev = self.last_throttled_kbps.load(Ordering::Relaxed);
        if desired == prev {
            return;
        }
        self.last_throttled_kbps.store(desired, Ordering::Relaxed);

        let cdp = self.cdp.clone();
        tokio::spawn(async move {
            let download_bps: f64 = if desired == 0 {
                -1.0
            } else {
                (desired as f64) * 125.0 * 1.25
            };
            let _ = cdp
                .call(
                    "Network.emulateNetworkConditions",
                    json!({
                        "offline": false,
                        "latency": 0,
                        "downloadThroughput": download_bps,
                        "uploadThroughput": -1
                    }),
                )
                .await;
        });
    }

    pub fn detach_if(&self, sub_id: u64) {
        self.sink.detach_if(sub_id);
    }

    /// Re-evaluates all scoped subscribers after a dynamic shared-group allowlist update.
    pub fn refresh_scopes(&self) {
        self.sink.refresh_scopes();
    }

    /// Sets the tab's favicon (a `data:` URL, or empty for none). The browser host
    /// supplies it from the favicon the browser itself downloaded, so Browsish never
    /// requests icons from inside the page.
    pub fn set_favicon(&self, data_url: &str) {
        let meta = {
            let mut st = self.meta_state.lock().unwrap();
            if st.favicon_url == data_url {
                return;
            }
            st.favicon_url = data_url.to_owned();
            st.to_frame()
        };
        meta.emit(&self.sink);
    }

    pub fn tab_summary(&self) -> (String, String, bool, String) {
        let st = self.meta_state.lock().unwrap();
        (
            st.title.clone(),
            st.url.clone(),
            st.is_loading,
            st.favicon_url.clone(),
        )
    }

    pub fn meta_snapshot(&self) -> TabMetaSnapshot {
        let st = self.meta_state.lock().unwrap();
        TabMetaSnapshot {
            url: st.url.clone(),
            title: st.title.clone(),
            is_loading: st.is_loading,
            favicon_url: st.favicon_url.clone(),
        }
    }

    /// Returns the URL of the adjacent history entry for Back/Forward, if known.
    pub fn adjacent_history_url(&self, action: NavActionKind) -> Option<String> {
        let st = self.meta_state.lock().unwrap();
        match action {
            NavActionKind::Back if st.history_index > 0 => st
                .history_entries
                .get(st.history_index - 1)
                .map(|(_, url)| url.clone()),
            NavActionKind::Forward => st
                .history_entries
                .get(st.history_index + 1)
                .map(|(_, url)| url.clone()),
            _ => None,
        }
    }

    pub fn set_ui_event_tx(&self, tab_id: u32, tx: mpsc::UnboundedSender<Value>) {
        *self.ui_event_tx.lock().unwrap() = Some((tab_id, tx));
    }

    pub fn is_mobile_emulation(&self) -> bool {
        self.mobile_emulation.load(Ordering::Relaxed)
    }

    /// When this tab last played audio (epoch ms), or 0 if it never has.
    pub fn last_audio_ms(&self) -> u64 {
        self.sink.last_audio_ms()
    }

    /// Returns `(viewport_h, root_content_h)` of the latest rendered scene, if any.
    pub fn rendered_scene_metrics(&self) -> Option<(f32, f32)> {
        self.sink.rendered_scene_metrics()
    }

    pub fn set_color_scheme(&self, scheme: &str) {
        let value = match scheme {
            "dark" => "dark",
            "light" => "light",
            _ => "",
        };
        self.send_cdp(
            "Emulation.setEmulatedMedia",
            json!({
                "features": [{
                    "name": "prefers-color-scheme",
                    "value": value,
                }]
            }),
        );
    }

    /// Makes the page report `timezone` (an IANA zone id such as `America/New_York`) in
    /// `Date` and `Intl`, for its main thread and workers.
    pub fn set_timezone(&self, timezone: &str) {
        self.send_cdp(
            "Emulation.setTimezoneOverride",
            json!({ "timezoneId": timezone }),
        );
    }

    /// Activates this tab and gives its page input focus, so `document.hasFocus()` and
    /// focus events behave as in a foreground browser window.
    pub fn bring_to_front(&self) {
        self.send_cdp("Page.bringToFront", json!({}));
    }

    pub fn set_viewport(&self, viewport_w: f32, viewport_h: f32) {
        if self.native_viewport.load(Ordering::Relaxed) {
            return;
        }
        *self.last_viewport.lock().unwrap() = clamp_viewport(viewport_w, viewport_h);
        self.apply_viewport();
        let _ = self.a11y_trigger_tx.send(());
    }

    /// Sizes the viewport to `last_viewport`: by device-metrics emulation in mobile mode,
    /// otherwise by resizing the real browser window (see [`BrowserDisplay`]).
    fn apply_viewport(&self) {
        let viewport = self.viewport_sizer();
        if self.mobile_emulation.load(Ordering::Relaxed) {
            viewport.override_metrics(true);
        } else {
            tokio::spawn(async move { viewport.fit_desktop().await });
        }
    }

    fn viewport_sizer(&self) -> ViewportSizer {
        ViewportSizer {
            cdp: self.cdp.clone(),
            display: Arc::clone(&self.display),
            last_viewport: Arc::clone(&self.last_viewport),
            mobile_emulation: Arc::clone(&self.mobile_emulation),
            metrics_override: Arc::clone(&self.metrics_override),
        }
    }

    /// Returns true if this tab (or a same-origin iframe inside it) hosts the Browsish
    /// web client identified by `token`, which the client publishes as the
    /// `data-browsish-client-token` attribute of its document element.
    pub async fn has_client_token(&self, token: &str) -> bool {
        let Ok(token_json) = serde_json::to_string(token) else {
            return false;
        };
        let expr = format!(
            "(() => {{ \
                const target = {token_json}; \
                const seen = new Set(); \
                const check = (w) => {{ \
                    if (!w || seen.has(w)) return false; \
                    seen.add(w); \
                    try {{ \
                        if (w.document.documentElement.getAttribute('data-browsish-client-token') === target) return true; \
                    }} catch (_) {{ return false; }} \
                    try {{ \
                        for (let i = 0; i < w.frames.length; i++) {{ \
                            if (check(w.frames[i])) return true; \
                        }} \
                    }} catch (_) {{}} \
                    return false; \
                }}; \
                return check(window); \
            }})()"
        );
        let call = self.cdp.evaluate(json!({
            "expression": expr,
            "returnByValue": true,
            "silent": true,
        }));
        match tokio::time::timeout(Duration::from_millis(300), call).await {
            Ok(Ok(val)) => val
                .pointer("/result/value")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            _ => false,
        }
    }

    pub async fn handle_javascript_dialog(
        &self,
        accept: bool,
        prompt_text: Option<&str>,
    ) -> Result<(), ChromiumError> {
        let mut params = json!({ "accept": accept });
        if let Some(txt) = prompt_text {
            params["promptText"] = json!(txt);
        }
        self.cdp.call("Page.handleJavaScriptDialog", params).await?;
        Ok(())
    }

    pub async fn set_emulation_mode(
        &self,
        mobile: bool,
        user_agent: Option<&str>,
    ) -> Result<(), ChromiumError> {
        self.mobile_emulation.store(mobile, Ordering::Relaxed);
        {
            let mut vp = self.last_viewport.lock().unwrap();
            *vp = (vp.0.max(MIN_VIEWPORT_W), vp.1.max(MIN_VIEWPORT_H));
        }
        let default_ua = if mobile {
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        } else {
            ""
        };
        let ua = user_agent.unwrap_or(default_ua);
        let _ = self
            .cdp
            .call("Emulation.setUserAgentOverride", json!({ "userAgent": ua }))
            .await;
        let _ = self
            .cdp
            .call(
                "Emulation.setTouchEmulationEnabled",
                json!({ "enabled": mobile, "maxTouchPoints": if mobile { 5 } else { 0 } }),
            )
            .await;
        self.apply_viewport();
        Ok(())
    }

    pub fn handle_client_message(&self, msg: ClientMessage) {
        self.handle_client_message_from(0, msg);
    }

    /// Releases any mouse buttons or keyboard keys still held by `client_id` (e.g. on disconnect
    /// or seat loss) so a departing player never leaves stuck input in Chromium.
    pub fn release_client_input(&self, client_id: u64) {
        self.sink.clear_client_ack(client_id);
        let removed = {
            let mut st = self.input_state.lock().unwrap();
            let removed = st.clients.remove(&client_id);
            if st.active_drag_client == Some(client_id) {
                st.active_drag_client = st
                    .clients
                    .iter()
                    .find_map(|(&id, c)| (c.pressed_buttons != 0).then_some(id));
            }
            if st.last_pointer_client == Some(client_id) {
                st.last_pointer_client = None;
            }
            removed
        };
        let Some(client) = removed else {
            return;
        };
        let (x, y) = client.last_pos;
        let mut remaining_buttons = client.pressed_buttons;
        for (mask, btn_name) in [(1u32, "left"), (2u32, "right"), (4u32, "middle")] {
            if (remaining_buttons & mask) != 0 {
                remaining_buttons &= !mask;
                self.send_cdp(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseReleased",
                        "x": x,
                        "y": y,
                        "button": btn_name,
                        "buttons": remaining_buttons,
                        "clickCount": 1,
                        "modifiers": 0,
                    }),
                );
            }
        }
        for (code, (key, modifiers)) in client.held_keys {
            let vk = virtual_key_code(&code, &key);
            self.send_cdp(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "keyUp",
                    "modifiers": cdp_modifiers(modifiers),
                    "code": code,
                    "key": key,
                    "windowsVirtualKeyCode": vk,
                    "nativeVirtualKeyCode": vk,
                }),
            );
        }
    }

    pub fn handle_client_message_from(&self, client_id: u64, msg: ClientMessage) {
        self.handle_client_message_with_options(client_id, msg, true);
    }

    pub fn handle_client_message_with_options(
        &self,
        client_id: u64,
        msg: ClientMessage,
        allow_open_tab: bool,
    ) {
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
                if self.native_viewport.load(Ordering::Relaxed) {
                    return;
                }
                let (w, h) = clamp_viewport(viewport_w, viewport_h);
                let changed = {
                    let mut last = self.last_viewport.lock().unwrap();
                    if *last != (w, h) {
                        *last = (w, h);
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    self.apply_viewport();
                    let _ = self.a11y_trigger_tx.send(());
                }
            }
            ClientMessage::Navigate { url } => {
                let trimmed = url.trim();
                if trimmed.is_empty() {
                    return;
                }
                let normalized = if trimmed.contains("://")
                    || trimmed.starts_with("data:")
                    || trimmed.starts_with("about:")
                {
                    trimmed.to_owned()
                } else {
                    format!("https://{trimmed}")
                };
                self.send_cdp("Page.navigate", json!({ "url": normalized }));
            }
            ClientMessage::NavAction { action } => match action {
                NavActionKind::Back => {
                    let entry_id = {
                        let st = self.meta_state.lock().unwrap();
                        if st.history_index > 0 {
                            st.history_entries
                                .get(st.history_index - 1)
                                .map(|(id, _)| *id)
                        } else {
                            None
                        }
                    };
                    if let Some(id) = entry_id {
                        self.send_cdp("Page.navigateToHistoryEntry", json!({ "entryId": id }));
                    } else {
                        self.run_page_script("history.back()");
                    }
                }
                NavActionKind::Forward => {
                    let entry_id = {
                        let st = self.meta_state.lock().unwrap();
                        st.history_entries
                            .get(st.history_index + 1)
                            .map(|(id, _)| *id)
                    };
                    if let Some(id) = entry_id {
                        self.send_cdp("Page.navigateToHistoryEntry", json!({ "entryId": id }));
                    } else {
                        self.run_page_script("history.forward()");
                    }
                }
                NavActionKind::Reload => {
                    self.send_cdp("Page.reload", json!({}));
                }
            },
            ClientMessage::PointerEvent {
                seq,
                kind,
                button,
                x,
                y,
                modifiers,
            } => {
                // Unpack client-side metadata from the `button` byte while remaining
                // 100% compatible with raw protocol clients that send plain 0/1/2:
                // - On Down/Up: low 4 bits = mouse button (0=left,1=mid,2=right),
                //   bits 4..5 = client-computed clickCount (1..3, 0 = server fallback).
                // - On Move: bit 7 set => bits 0..2 carry exact live `e.buttons` bitmask.
                let raw_button = if kind == PointerKind::Move {
                    button
                } else {
                    button & 0x0f
                };
                let client_click_count = if kind == PointerKind::Move {
                    0u32
                } else {
                    ((button >> 4) & 0x03) as u32
                };

                // Middle-click or Cmd/Ctrl+left-click on an <a href>: open in a new background tab!
                let is_bg_tab_click = allow_open_tab
                    && kind == PointerKind::Down
                    && (raw_button == 1 || (raw_button == 0 && (modifiers & (2 | 8)) != 0));
                if is_bg_tab_click && let Some(open_tx) = self.open_tab_tx.clone() {
                    let cdp = self.cdp.clone();
                    let mods_cdp = cdp_modifiers(modifiers);
                    tokio::spawn(async move {
                        let expr = format!(
                            "(()=>{{const el=document.elementFromPoint({x},{y});const a=el&&el.closest?el.closest('a[href]'):null;return a&&a.href&&!/^javascript:/i.test(a.href)?a.href:'';}})()"
                        );
                        if let Ok(res) = cdp
                            .evaluate(json!({ "expression": expr, "returnByValue": true }))
                            .await
                            && let Some(href) = res.pointer("/result/value").and_then(Value::as_str)
                            && !href.is_empty()
                        {
                            let _ = open_tx.send((href.to_owned(), false));
                            return;
                        }
                        // Not a link — forward the original click normally.
                        let btn = if raw_button == 1 { "middle" } else { "left" };
                        cdp.send(
                            "Input.dispatchMouseEvent",
                            json!({
                                "type": "mousePressed",
                                "x": x,
                                "y": y,
                                "button": btn,
                                "buttons": if raw_button == 1 { 4 } else { 1 },
                                "clickCount": 1,
                                "modifiers": mods_cdp,
                            }),
                        );
                    });
                    return;
                }

                let btn_mask = match raw_button {
                    0 => 1u32,
                    1 => 4u32,
                    2 => 2u32,
                    _ => 0u32,
                };
                let (buttons, click_count, should_probe_cursor, suppress_cdp, needs_pre_move) = {
                    let mut st = self.input_state.lock().unwrap();
                    let active_drag_other =
                        st.active_drag_client.is_some_and(|other| other != client_id);
                    let switched_client = st.last_pointer_client != Some(client_id);
                    let mut next_drag_client = st.active_drag_client;
                    let mut probe = false;
                    let mut suppress = false;
                    let mut pre_move = false;

                    let (buttons, click_count) = {
                        let ps = st.clients.entry(client_id).or_default();
                        ps.last_pos = (x, y);
                        match kind {
                            PointerKind::Down => {
                                ps.pressed_buttons |= btn_mask;
                                let now = Instant::now();
                                if client_click_count > 0 {
                                    ps.click_count = client_click_count;
                                } else {
                                    let dx = (x - ps.last_down_pos.0).abs();
                                    let dy = (y - ps.last_down_pos.1).abs();
                                    if ps
                                        .last_down_at
                                        .is_some_and(|t| {
                                            now.duration_since(t) < Duration::from_millis(500)
                                        })
                                        && dx <= 6.0
                                        && dy <= 6.0
                                    {
                                        ps.click_count = (ps.click_count % 3) + 1;
                                    } else {
                                        ps.click_count = 1;
                                    }
                                }
                                ps.last_down_at = Some(now);
                                ps.last_down_pos = (x, y);
                                next_drag_client = Some(client_id);
                                pre_move = switched_client;
                                (ps.pressed_buttons, ps.click_count)
                            }
                            PointerKind::Up => {
                                ps.pressed_buttons &= !btn_mask;
                                let cc = if client_click_count > 0 {
                                    client_click_count
                                } else {
                                    ps.click_count.max(1)
                                };
                                if ps.pressed_buttons == 0 && next_drag_client == Some(client_id) {
                                    next_drag_client = None;
                                }
                                (ps.pressed_buttons, cc)
                            }
                            PointerKind::Move => {
                                if (button & 0x80) != 0 {
                                    ps.pressed_buttons = (button & 0x07) as u32;
                                }
                                if ps.pressed_buttons != 0 {
                                    next_drag_client = Some(client_id);
                                } else if next_drag_client == Some(client_id) {
                                    next_drag_client = None;
                                }
                                // Do not let a second player's passive hover clobber or yank
                                // another player's active drag / text selection in Chromium.
                                if active_drag_other && ps.pressed_buttons == 0 {
                                    suppress = true;
                                }
                                (ps.pressed_buttons, 0)
                            }
                        }
                    };

                    if next_drag_client.is_none() {
                        next_drag_client = st
                            .clients
                            .iter()
                            .find_map(|(&id, c)| (c.pressed_buttons != 0).then_some(id));
                    }
                    st.active_drag_client = next_drag_client;
                    if !suppress {
                        st.last_pointer_client = Some(client_id);
                        if kind == PointerKind::Move && buttons == 0 {
                            let now = Instant::now();
                            if !self.has_native_cursor
                                && now.duration_since(st.last_cursor_probe)
                                    >= Duration::from_millis(65)
                                && !self.cursor_probe_in_flight.load(Ordering::Relaxed)
                            {
                                st.last_cursor_probe = now;
                                probe = true;
                            }
                        }
                    }
                    (buttons, click_count, probe, suppress, pre_move)
                };

                if suppress_cdp {
                    return;
                }

                if needs_pre_move {
                    self.send_cdp(
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseMoved",
                            "x": x,
                            "y": y,
                            "button": "none",
                            "buttons": 0,
                            "clickCount": 0,
                            "modifiers": cdp_modifiers(modifiers),
                        }),
                    );
                }

                let event_type = match kind {
                    PointerKind::Move => "mouseMoved",
                    PointerKind::Down => "mousePressed",
                    PointerKind::Up => "mouseReleased",
                };
                let btn = match kind {
                    PointerKind::Move => {
                        if (buttons & 1) != 0 {
                            "left"
                        } else if (buttons & 2) != 0 {
                            "right"
                        } else if (buttons & 4) != 0 {
                            "middle"
                        } else {
                            "none"
                        }
                    }
                    _ => match raw_button {
                        0 => "left",
                        1 => "middle",
                        2 => "right",
                        _ => "none",
                    },
                };
                let mut params = json!({
                    "type": event_type,
                    "x": x,
                    "y": y,
                    "button": btn,
                    "buttons": buttons,
                    "clickCount": click_count,
                    "modifiers": cdp_modifiers(modifiers),
                });
                if kind == PointerKind::Down {
                    params["timestamp"] = json!(self.sink.note_press(client_id, seq));
                }
                let cdp_id = self.send_cdp("Input.dispatchMouseEvent", params);
                if kind == PointerKind::Down {
                    self.awaited_inputs
                        .lock()
                        .unwrap()
                        .insert(cdp_id, AwaitedInput::Press { client_id, seq });
                }
                if kind == PointerKind::Down
                    && raw_button == 0
                    && click_count == 1
                    && (modifiers & (2 | 8)) == 0
                {
                    // Probe for a native dropdown <select> at (x, y) since headless Chromium
                    // doesn't paint OS popup menus into cc::LayerTreeImpl.
                    let cdp = self.cdp.clone();
                    let sink = Arc::clone(&self.sink);
                    let ui_event_tx = Arc::clone(&self.ui_event_tx);
                    tokio::spawn(async move {
                        let expr = format!(
                            r#"(() => {{
                              const el = document.elementFromPoint({x}, {y});
                              const sel = el && el.closest ? el.closest('select') : null;
                              if (!sel || sel.disabled || sel.multiple || (sel.size && sel.size > 1)) return null;
                              window.__browsishActiveSelect = sel;
                              const r = sel.getBoundingClientRect();
                              const opts = Array.from(sel.options).map((o, idx) => {{
                                const p = o.parentElement;
                                const inGroup = p && p.tagName === 'OPTGROUP';
                                return {{
                                  index: idx,
                                  label: o.textContent || o.label || '',
                                  disabled: Boolean(o.disabled || (inGroup && p.disabled)),
                                  group: inGroup ? (p.label || '') : '',
                                }};
                              }});
                              return {{
                                left: r.left, top: r.top, right: r.right, bottom: r.bottom,
                                selectedIndex: sel.selectedIndex,
                                options: opts,
                              }};
                            }})()"#
                        );
                        if let Ok(res) = cdp
                            .evaluate(json!({ "expression": expr, "returnByValue": true }))
                            .await
                            && let Some(val) = res.pointer("/result/value")
                            && val.is_object()
                        {
                            let rect = Rect {
                                left: val.get("left").and_then(Value::as_f64).unwrap_or(0.0) as f32,
                                top: val.get("top").and_then(Value::as_f64).unwrap_or(0.0) as f32,
                                right: val.get("right").and_then(Value::as_f64).unwrap_or(0.0) as f32,
                                bottom: val.get("bottom").and_then(Value::as_f64).unwrap_or(0.0) as f32,
                            };
                            let selected_index = val
                                .get("selectedIndex")
                                .and_then(Value::as_i64)
                                .unwrap_or(-1) as i32;
                            let options: Vec<SelectOptionItem> = val
                                .get("options")
                                .and_then(Value::as_array)
                                .map(|arr| {
                                    arr.iter()
                                        .map(|o| SelectOptionItem {
                                            index: o.get("index").and_then(Value::as_u64).unwrap_or(0)
                                                as u32,
                                            label: o
                                                .get("label")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_owned(),
                                            disabled: o
                                                .get("disabled")
                                                .and_then(Value::as_bool)
                                                .unwrap_or(false),
                                            group: o
                                                .get("group")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_owned(),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let options_json: Vec<Value> = options
                                .iter()
                                .map(|o| {
                                    json!({
                                        "index": o.index,
                                        "label": o.label,
                                        "disabled": o.disabled,
                                        "group": o.group,
                                    })
                                })
                                .collect();
                            let popup = ServerMessage::SelectPopup {
                                rect,
                                selected_index,
                                options,
                            };
                            sink.emit_transient(encode_server_message(&popup));
                            if let Some((tab_id, tx)) = ui_event_tx.lock().unwrap().as_ref() {
                                let _ = tx.send(json!({
                                    "type": "bvs.selectPopup",
                                    "tab_id": tab_id,
                                    "selected_index": selected_index,
                                    "options": options_json,
                                }));
                            }
                        }
                    });
                }

                if kind == PointerKind::Up {
                    let _ = self.a11y_trigger_tx.send(());
                }

                if should_probe_cursor
                    && self
                        .cursor_probe_in_flight
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
                        .is_ok()
                {
                    let cdp = self.cdp.clone();
                    let meta_state = Arc::clone(&self.meta_state);
                    let sink = Arc::clone(&self.sink);
                    let in_flight = Arc::clone(&self.cursor_probe_in_flight);
                    tokio::spawn(async move {
                        let expr = format!(
                            "(()=>{{const el=document.elementFromPoint({x},{y});if(!el)return 0;const c=getComputedStyle(el).cursor;if(c==='pointer')return 1;if(c==='text'||c==='vertical-text')return 2;if(c==='grab')return 3;if(c==='grabbing')return 4;if(c==='not-allowed'||c==='no-drop')return 5;if(c==='ew-resize'||c==='col-resize'||c==='e-resize'||c==='w-resize')return 6;if(c==='ns-resize'||c==='row-resize'||c==='n-resize'||c==='s-resize')return 7;if(el.closest('a[href],button,[role=\"button\"],select,summary'))return 1;if(el.matches('input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable]'))return 2;return 0;}})()"
                        );
                        if let Ok(res) = cdp
                            .evaluate(json!({ "expression": expr, "returnByValue": true }))
                            .await
                            && let Some(raw) = res.pointer("/result/value").and_then(Value::as_u64)
                            && let Some(cursor) = CursorKind::from_u8(raw as u8)
                        {
                            let changed_msg = {
                                let mut st = meta_state.lock().unwrap();
                                if st.cursor != cursor {
                                    st.cursor = cursor;
                                    Some(st.to_frame())
                                } else {
                                    None
                                }
                            };
                            if let Some(meta) = changed_msg {
                                meta.emit_silent(&sink);
                            }
                        }
                        in_flight.store(false, Ordering::Release);
                    });
                }
            }
            ClientMessage::ScrollEvent {
                seq,
                x,
                y,
                delta_x,
                delta_y,
                ..
            } => {
                self.sink.note_scroll_activity();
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
                self.awaited_inputs
                    .lock()
                    .unwrap()
                    .insert(cdp_id, AwaitedInput::Scroll { client_id, seq });
                let _ = self.a11y_trigger_tx.send(());
            }
            ClientMessage::KeyEvent {
                seq,
                kind,
                modifiers,
                code,
                key,
                text,
            } => {
                let has_cmd_or_ctrl = (modifiers & (2 | 8)) != 0;
                let has_shift = (modifiers & 1) != 0;
                let mut commands: Vec<&'static str> = Vec::new();
                let mut want_clipboard_copy = false;

                if kind == KeyKind::Down && has_cmd_or_ctrl {
                    match code.as_str() {
                        "KeyA" => commands.push("selectAll"),
                        "KeyC" => {
                            commands.push("copy");
                            want_clipboard_copy = true;
                        }
                        "KeyX" => {
                            commands.push("cut");
                            want_clipboard_copy = true;
                        }
                        "KeyZ" => {
                            if has_shift {
                                commands.push("redo");
                            } else {
                                commands.push("undo");
                            }
                        }
                        "KeyY" => commands.push("redo"),
                        _ => {}
                    }
                }

                // For Copy/Cut, extract the selected text BEFORE Cut mutates the DOM.
                if want_clipboard_copy {
                    let cdp = self.cdp.clone();
                    let sink = Arc::clone(&self.sink);
                    let is_cut = code == "KeyX";
                    tokio::spawn(async move {
                        let expr = "(()=>{const ae=document.activeElement;if(ae&&(ae.tagName==='INPUT'||ae.tagName==='TEXTAREA')&&typeof ae.selectionStart==='number'&&typeof ae.selectionEnd==='number'&&ae.selectionEnd>ae.selectionStart){return ae.value.slice(ae.selectionStart,ae.selectionEnd);}return window.getSelection?window.getSelection().toString():'';})()";
                        if let Ok(res) = cdp
                            .evaluate(json!({ "expression": expr, "returnByValue": true }))
                            .await
                            && let Some(copied) =
                                res.pointer("/result/value").and_then(Value::as_str)
                            && !copied.is_empty()
                        {
                            let msg = ServerMessage::ClipboardCopy {
                                text: copied.to_owned(),
                            };
                            sink.emit_transient(encode_server_message(&msg));
                        }
                        if is_cut {
                            let _ = cdp
                                .evaluate(json!({ "expression": "document.execCommand('cut')" }))
                                .await;
                        }
                    });
                    return;
                }

                if !code.is_empty() {
                    let mut st = self.input_state.lock().unwrap();
                    let client = st.clients.entry(client_id).or_default();
                    match kind {
                        KeyKind::Down => {
                            client.held_keys.insert(code.clone(), (key.clone(), modifiers));
                        }
                        KeyKind::Up => {
                            client.held_keys.remove(&code);
                        }
                    }
                }
                let vk = virtual_key_code(&code, &key);
                let text = typed_text(&key, &text);
                let event_type = match kind {
                    KeyKind::Down => {
                        if text.is_empty() || has_cmd_or_ctrl {
                            "rawKeyDown"
                        } else {
                            "keyDown"
                        }
                    }
                    KeyKind::Up => "keyUp",
                };
                let mut params = json!({
                    "type": event_type,
                    "modifiers": cdp_modifiers(modifiers),
                    "code": code,
                    "key": key,
                    "windowsVirtualKeyCode": vk,
                    "nativeVirtualKeyCode": vk,
                });
                if !text.is_empty() && !has_cmd_or_ctrl && kind == KeyKind::Down {
                    params["text"] = json!(text);
                    params["unmodifiedText"] = json!(text);
                }
                if !commands.is_empty() {
                    params["commands"] = json!(commands);
                }
                if kind == KeyKind::Down {
                    params["timestamp"] = json!(self.sink.note_press(client_id, seq));
                }
                let cdp_id = self.send_cdp("Input.dispatchKeyEvent", params);
                match kind {
                    KeyKind::Down => {
                        self.awaited_inputs
                            .lock()
                            .unwrap()
                            .insert(cdp_id, AwaitedInput::Press { client_id, seq });
                    }
                    KeyKind::Up => {
                        let _ = self.a11y_trigger_tx.send(());
                    }
                }
            }
            ClientMessage::ClipboardPaste { text } => {
                if !text.is_empty() {
                    self.send_cdp("Input.insertText", json!({ "text": text }));
                    let _ = self.a11y_trigger_tx.send(());
                }
            }
            ClientMessage::A11yAction {
                backend_dom_node_id,
                action,
                value,
            } => {
                if backend_dom_node_id == 0 {
                    return;
                }
                let cdp = self.cdp.clone();
                let trigger = self.a11y_trigger_tx.clone();
                tokio::spawn(async move {
                    match action {
                        A11yActionKind::Focus => {
                            let _ = cdp
                                .call(
                                    "DOM.scrollIntoViewIfNeeded",
                                    json!({ "backendNodeId": backend_dom_node_id }),
                                )
                                .await;
                            let _ = cdp
                                .call("DOM.focus", json!({ "backendNodeId": backend_dom_node_id }))
                                .await;
                        }
                        A11yActionKind::Click => {
                            if let Ok(obj_id) = cdp.resolve_node(backend_dom_node_id).await {
                                let _ = cdp.call("Runtime.callFunctionOn",
                                    json!({
                                        "objectId": obj_id,
                                        "functionDeclaration": "function() { if (this.focus) this.focus(); if (this.click) this.click(); }",
                                        "userGesture": true
                                    }),
                                )
                                .await;
                            }
                        }
                        A11yActionKind::SetValue => {
                            if let Ok(obj_id) = cdp.resolve_node(backend_dom_node_id).await {
                                let _ = cdp.call("Runtime.callFunctionOn",
                                    json!({
                                        "objectId": obj_id,
                                        "functionDeclaration": "function(v) { if (this.focus) this.focus(); if ('value' in this) { this.value = v; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); } }",
                                        "arguments": [{ "value": value }],
                                        "userGesture": true
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                    let _ = trigger.send(());
                });
            }
            ClientMessage::FindInPage {
                query,
                forward,
                next,
            } => {
                let cdp = self.cdp.clone();
                let sink = Arc::clone(&self.sink);
                let q_json = serde_json::to_string(&query).unwrap_or_else(|_| "\"\"".to_owned());
                tokio::spawn(async move {
                    let expr = format!(
                        r#"(() => {{
                          const q = {q_json};
                          const forward = {forward};
                          const stepNext = {next};
                          if (!document.getElementById('__browsish-find-style')) {{
                            const st = document.createElement('style');
                            st.id = '__browsish-find-style';
                            st.textContent = '::highlight(browsish-find){{background:rgba(250,204,21,0.55);color:#000;}}::highlight(browsish-find-active){{background:rgba(249,115,22,0.88);color:#000;}}';
                            (document.head || document.documentElement).appendChild(st);
                          }}
                          const hl = window.CSS && CSS.highlights;
                          if (!q) {{
                            if (hl) {{ hl.delete('browsish-find'); hl.delete('browsish-find-active'); }}
                            window.__browsishFind = {{ query: '', index: 0 }};
                            return {{ active: 0, total: 0 }};
                          }}
                          const needle = q.toLowerCase();
                          const ranges = [];
                          const root = document.body || document.documentElement;
                          if (root) {{
                            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                            let node;
                            while ((node = walker.nextNode())) {{
                              const p = node.parentElement;
                              if (!p) continue;
                              const tag = p.tagName;
                              if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
                              const text = node.nodeValue;
                              if (!text) continue;
                              const lower = text.toLowerCase();
                              let pos = 0;
                              while ((pos = lower.indexOf(needle, pos)) !== -1) {{
                                const r = document.createRange();
                                r.setStart(node, pos);
                                r.setEnd(node, pos + needle.length);
                                if (r.getClientRects().length > 0) ranges.push(r);
                                pos += needle.length;
                                if (ranges.length >= 1000) break;
                              }}
                              if (ranges.length >= 1000) break;
                            }}
                          }}
                          const total = ranges.length;
                          const prev = window.__browsishFind || {{ query: '', index: 0 }};
                          let idx = 0;
                          if (total > 0) {{
                            if (stepNext && prev.query === q) {{
                              idx = (prev.index + (forward ? 1 : -1) + total) % total;
                            }} else {{
                              idx = 0;
                            }}
                          }}
                          window.__browsishFind = {{ query: q, index: idx }};
                          if (hl) {{
                            if (total > 0) {{
                              hl.set('browsish-find', new Highlight(...ranges));
                              hl.set('browsish-find-active', new Highlight(ranges[idx]));
                            }} else {{
                              hl.delete('browsish-find');
                              hl.delete('browsish-find-active');
                            }}
                          }}
                          if (total > 0) {{
                            const el = ranges[idx].startContainer.parentElement;
                            if (el && el.scrollIntoView) {{
                              el.scrollIntoView({{ block: 'center', inline: 'nearest' }});
                            }}
                          }}
                          return {{ active: total > 0 ? idx + 1 : 0, total }};
                        }})()"#
                    );
                    if let Ok(res) = cdp
                        .evaluate(json!({ "expression": expr, "returnByValue": true }))
                        .await
                        && let Some(val) = res.pointer("/result/value")
                    {
                        let active_match =
                            val.get("active").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let total_matches =
                            val.get("total").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let msg = ServerMessage::FindResult {
                            active_match,
                            total_matches,
                        };
                        sink.emit_transient(encode_server_message(&msg));
                    }
                });
            }
            ClientMessage::SelectOption { index } => {
                let cdp = self.cdp.clone();
                let trigger = self.a11y_trigger_tx.clone();
                tokio::spawn(async move {
                    let expr = if index >= 0 {
                        format!(
                            "(()=>{{const s=window.__browsishActiveSelect;if(s){{s.selectedIndex={index};s.dispatchEvent(new Event('input',{{bubbles:true}}));s.dispatchEvent(new Event('change',{{bubbles:true}}));}}window.__browsishActiveSelect=null;}})()"
                        )
                    } else {
                        "window.__browsishActiveSelect=null;".to_owned()
                    };
                    let _ = cdp
                        .evaluate(json!({ "expression": expr, "userGesture": true }))
                        .await;
                    let _ = trigger.send(());
                });
            }
            ClientMessage::ContextMenuRequest { x, y } => {
                let sx = if x.is_finite() {
                    x.clamp(0.0, 100_000.0)
                } else {
                    0.0
                };
                let sy = if y.is_finite() {
                    y.clamp(0.0, 100_000.0)
                } else {
                    0.0
                };
                let cdp = self.cdp.clone();
                let meta_state = Arc::clone(&self.meta_state);
                let sink = Arc::clone(&self.sink);
                let ui_event_tx = Arc::clone(&self.ui_event_tx);
                tokio::spawn(async move {
                    let expr = format!(
                        r#"(() => {{
                          const x = {sx};
                          const y = {sy};
                          let el = document.elementFromPoint(x, y);
                          let anchor = el && el.closest ? el.closest('a[href]') : null;
                          while (el && el.shadowRoot) {{
                            const inner = el.shadowRoot.elementFromPoint(x, y);
                            if (!inner || inner === el) break;
                            el = inner;
                            if (el.closest) {{
                              const innerAnchor = el.closest('a[href]');
                              if (innerAnchor) anchor = innerAnchor;
                            }}
                          }}
                          let linkUrl = '';
                          const rawHref = anchor
                            ? (typeof anchor.href === 'string'
                                ? anchor.href
                                : (anchor.href && anchor.href.baseVal) || '')
                            : '';
                          if (rawHref) {{
                            try {{
                              const u = new URL(rawHref, document.baseURI);
                              if (
                                u.protocol === 'http:' ||
                                u.protocol === 'https:' ||
                                u.protocol === 'mailto:' ||
                                u.protocol === 'data:'
                              ) {{
                                linkUrl = u.href;
                              }}
                            }} catch {{}}
                          }}
                          const nonTextTypes = ['button','submit','reset','checkbox','radio','file','image','range','color','hidden'];
                          const tag = el && el.tagName ? el.tagName.toUpperCase() : '';
                          const isEditable = Boolean(
                            el && (
                              el.isContentEditable ||
                              ((tag === 'TEXTAREA' ||
                                (tag === 'INPUT' && !nonTextTypes.includes((el.type || 'text').toLowerCase()))) &&
                                !el.disabled && !el.readOnly)
                            )
                          );
                          let selectionText = '';
                          const ae = document.activeElement;
                          const selTarget = (el && (tag === 'INPUT' || tag === 'TEXTAREA')) ? el : ae;
                          if (
                            selTarget &&
                            (selTarget.tagName === 'INPUT' || selTarget.tagName === 'TEXTAREA') &&
                            (selTarget.type || '').toLowerCase() !== 'password' &&
                            typeof selTarget.selectionStart === 'number' &&
                            typeof selTarget.selectionEnd === 'number' &&
                            selTarget.selectionEnd > selTarget.selectionStart
                          ) {{
                            selectionText = selTarget.value.slice(selTarget.selectionStart, selTarget.selectionEnd);
                          }} else if (!(tag === 'INPUT' && (el.type || '').toLowerCase() === 'password')) {{
                            selectionText = (window.getSelection && window.getSelection().toString()) || '';
                          }}
                          if (isEditable && document.activeElement !== el && typeof el.focus === 'function') {{
                            try {{ el.focus({{ preventScroll: true }}); }} catch {{}}
                          }}
                          return {{
                            linkUrl,
                            selectionText: selectionText.slice(0, 65535),
                            isEditable,
                          }};
                        }})()"#
                    );

                    let mut link_url = String::new();
                    let mut selection_text = String::new();
                    let mut is_editable = false;

                    if let Ok(res) = cdp
                        .evaluate(json!({ "expression": expr, "returnByValue": true }))
                        .await
                        && let Some(val) = res.pointer("/result/value")
                        && val.is_object()
                    {
                        if let Some(raw_link) = val.get("linkUrl").and_then(Value::as_str)
                            && is_safe_context_menu_url(raw_link)
                            && raw_link.len() <= 8192
                        {
                            link_url = raw_link.to_owned();
                        }
                        if let Some(raw_sel) = val.get("selectionText").and_then(Value::as_str) {
                            selection_text = truncate_utf8_bytes(raw_sel, u16::MAX as usize);
                        }
                        is_editable = val
                            .get("isEditable")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                    }

                    let (can_go_back, can_go_forward) = {
                        let st = meta_state.lock().unwrap();
                        (st.can_go_back, st.can_go_forward)
                    };

                    if let Some((tab_id, tx)) = ui_event_tx.lock().unwrap().as_ref() {
                        let _ = tx.send(json!({
                            "type": "bvs.contextMenu",
                            "tab_id": tab_id,
                            "x": sx,
                            "y": sy,
                            "link_url": link_url,
                            "selection_text": selection_text,
                            "is_editable": is_editable,
                        }));
                    }
                    let msg = ServerMessage::ContextMenu {
                        x: sx,
                        y: sy,
                        link_url,
                        selection_text,
                        is_editable,
                        can_go_back,
                        can_go_forward,
                    };
                    sink.emit_transient(encode_server_message(&msg));
                });
            }
            ClientMessage::TabCreate { .. }
            | ClientMessage::TabSelect { .. }
            | ClientMessage::TabClose { .. }
            | ClientMessage::MediaFeedback { .. }
            | ClientMessage::PresenceUpdate { .. }
            | ClientMessage::MultiplayerScroll { .. }
            | ClientMessage::CollabAction { .. } => {}
        }
    }

    fn send_cdp(&self, method: &str, params: Value) -> u64 {
        self.cdp.send(method, params)
    }

    /// Runs a fire-and-forget page script in Browsish's isolated world.
    fn run_page_script(&self, expression: &'static str) {
        let cdp = self.cdp.clone();
        tokio::spawn(async move {
            if let Err(err) = cdp.evaluate(json!({ "expression": expression })).await {
                tracing::debug!(%err, expression, "page script failed");
            }
        });
    }

    pub async fn cdp_call(&self, method: &str, params: Value) -> Result<Value, ChromiumError> {
        self.cdp.call(method, params).await
    }

    /// Attaches local server-staged file paths to a Chromium `<input type="file">` element.
    pub async fn set_file_input_files(
        &self,
        backend_dom_node_id: u32,
        files: Vec<String>,
    ) -> Result<(), ChromiumError> {
        let _ = self
            .cdp_call(
                "DOM.setFileInputFiles",
                json!({
                    "backendNodeId": backend_dom_node_id,
                    "files": files,
                }),
            )
            .await?;
        let _ = self.a11y_trigger_tx.send(());
        Ok(())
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

    /// A viewer pressed Report: keeps the frames of the last seconds and of the next few, and
    /// Chromium's full-size screenshot now. Returns the id the report fetches them by; None
    /// when Chromium does not rasterize here, so it has no pictures to keep.
    pub async fn freeze_reference_frames(&self) -> Option<String> {
        if !reference_frames::chromium_rasterizes() {
            return None;
        }
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let now = session_sink::now_epoch_ms();
        let id = format!("{now:x}-{:x}", NEXT.fetch_add(1, Ordering::Relaxed));
        let png = self.capture_reference_png().await.ok();
        self.reference_frames
            .lock()
            .unwrap()
            .freeze(id.clone(), session_sink::now_epoch_ms(), png);
        Some(id)
    }

    /// A JPEG of the tab as Chromium renders it now, and the scene the viewers had been sent
    /// when it was asked for (a viewer compares it with what it drew).
    pub async fn capture_reference_jpeg(&self) -> Result<(u64, u32, u32, Vec<u8>), ChromiumError> {
        if !reference_frames::chromium_rasterizes() {
            return Err(ChromiumError::Cdp(
                "Chromium does not rasterize here (BROWSISH_ENABLE_RASTER is not 1)".into(),
            ));
        }
        let seq = self.sink.latest_scene_seq();
        let (w, h, jpeg) = reference_frames::capture_frame(&self.cdp).await?;
        Ok((seq, w, h, jpeg))
    }

    /// The frames frozen under `id`.
    pub fn frozen_reference_frames(&self, id: &str) -> FrozenReferenceFrames {
        let now = session_sink::now_epoch_ms();
        let mut frames = self.reference_frames.lock().unwrap();
        frames.settle(now);
        match frames.lookup(id, now) {
            reference_frames::FrozenLookup::Ready(set) => FrozenReferenceFrames::Ready {
                frames: reference_frames::encode_frozen(set),
                reference_png: set.reference_png.clone(),
            },
            reference_frames::FrozenLookup::Capturing { remaining_ms } => {
                FrozenReferenceFrames::Capturing(Duration::from_millis(remaining_ms))
            }
            reference_frames::FrozenLookup::Unknown => FrozenReferenceFrames::Unknown,
        }
    }

    /// Captures a self-contained MHTML archive of the current page via CDP
    /// `Page.captureSnapshot({ format: "mhtml" })` for offline regression fixtures.
    pub async fn capture_mhtml(&self) -> Result<String, ChromiumError> {
        let res = self
            .cdp_call("Page.captureSnapshot", json!({ "format": "mhtml" }))
            .await?;
        res.get("data")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| ChromiumError::Cdp("Page.captureSnapshot missing data".into()))
    }

    /// Resolves the DOM `backendNodeId` at viewport CSS pixel `(x, y)` for DevTools "Inspect".
    pub async fn node_at_location(&self, x: f64, y: f64) -> Result<u64, ChromiumError> {
        // Blink's `DOM.getNodeForLocation` takes document coordinates (it calls
        // `DocumentToFrame`, subtracting the scroll offset), whereas Browsish's
        // context-menu coordinates are viewport-relative CSS pixels.
        let (scroll_x, scroll_y) = match self
            .cdp
            .evaluate(json!({
                "expression": "[window.scrollX || 0, window.scrollY || 0]",
                "returnByValue": true,
            }))
            .await
        {
            Ok(val) => {
                let sx = val
                    .pointer("/result/value/0")
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
                    .unwrap_or(0.0);
                let sy = val
                    .pointer("/result/value/1")
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
                    .unwrap_or(0.0);
                (sx, sy)
            }
            Err(_) => (0.0, 0.0),
        };
        let res = self
            .cdp_call(
                "DOM.getNodeForLocation",
                json!({
                    "x": (x + scroll_x).round() as i32,
                    "y": (y + scroll_y).round() as i32,
                    "includeUserAgentShadowDOM": true,
                    "ignorePointerEventsNone": false,
                }),
            )
            .await?;
        res.get("backendNodeId")
            .and_then(Value::as_u64)
            .ok_or_else(|| ChromiumError::Cdp("DOM.getNodeForLocation missing backendNodeId".into()))
    }

    /// Fetches an HTTP(S) resource (e.g. a source map) using the remote Chromium tab's
    /// network stack, cookies, and routing via CDP `Network.loadNetworkResource`.
    pub async fn load_network_resource(&self, url: &str) -> Result<Value, ChromiumError> {
        const MAX_RESOURCE_BYTES: usize = 16 * 1024 * 1024;
        let frame_id = self.cdp.main_frame_id().await?;
        let res = self
            .cdp_call(
                "Network.loadNetworkResource",
                json!({
                    "frameId": frame_id,
                    "url": url,
                    "options": {
                        "disableCache": false,
                        "includeCredentials": true,
                    },
                }),
            )
            .await?;
        let resource = res
            .get("resource")
            .ok_or_else(|| ChromiumError::Cdp("Network.loadNetworkResource missing resource".into()))?;
        let success = resource
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status_code = resource
            .get("httpStatusCode")
            .and_then(Value::as_i64)
            .unwrap_or(if success { 200 } else { 0 });
        let headers = resource.get("headers").cloned().unwrap_or(Value::Null);
        let net_error = resource.get("netError").and_then(Value::as_i64);
        let net_error_name = resource
            .get("netErrorName")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let mut content = String::new();
        if let Some(handle) = resource.get("stream").and_then(Value::as_str) {
            let mut bytes_read = 0usize;
            loop {
                let chunk = self
                    .cdp_call("IO.read", json!({ "handle": handle, "size": 262_144 }))
                    .await;
                let Ok(chunk) = chunk else {
                    break;
                };
                if let Some(data) = chunk.get("data").and_then(Value::as_str) {
                    let b64 = chunk
                        .get("base64Encoded")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if b64 {
                        if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(data)
                        {
                            bytes_read = bytes_read.saturating_add(decoded.len());
                            if bytes_read > MAX_RESOURCE_BYTES {
                                break;
                            }
                            content.push_str(&String::from_utf8_lossy(&decoded));
                        }
                    } else {
                        bytes_read = bytes_read.saturating_add(data.len());
                        if bytes_read > MAX_RESOURCE_BYTES {
                            break;
                        }
                        content.push_str(data);
                    }
                }
                if chunk.get("eof").and_then(Value::as_bool).unwrap_or(true) {
                    break;
                }
            }
            let _ = self.cdp_call("IO.close", json!({ "handle": handle })).await;
        }

        Ok(json!({
            "success": success,
            "statusCode": status_code,
            "headers": headers,
            "netError": net_error,
            "netErrorName": net_error_name,
            "content": content,
        }))
    }

    /// Opens a multiplexed CDP proxy handle connected to this tab's live DevTools session.
    pub fn open_cdp_proxy(&self) -> CdpProxyHandle {
        let id = NEXT_CDP_PROXY_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        let id_map = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut proxies = self.cdp_proxies.lock().unwrap();
            proxies.retain(|p| !p.tx.is_closed());
            proxies.push(CdpProxySubscriber {
                id,
                id_map: Arc::clone(&id_map),
                tx,
            });
        }
        CdpProxyHandle {
            id,
            cdp: self.cdp.clone(),
            id_map,
            proxies: Arc::clone(&self.cdp_proxies),
            rx,
        }
    }

    /// Returns diagnostic metadata for all fonts registered in this tab's `FontSubsetter`.
    pub fn font_diagnostics(&self) -> Vec<Value> {
        self.font_subsetter.lock().unwrap().diagnostics()
    }

    /// Cleanly shuts down the tab session, terminating any external `headless_shell`
    /// child with `SIGTERM` (so Chromium tears down its GPU/network/renderer children)
    /// before escalating to `SIGKILL`. Idempotent and safe to call before `Drop`.
    pub async fn shutdown(&self) {
        let tasks: Vec<_> = self.tasks.lock().unwrap().drain(..).collect();
        for task in tasks {
            task.abort();
        }
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            terminate_child_gracefully(&mut child, Duration::from_secs(2)).await;
        }
        if let Some(path) = self.socket_path.lock().unwrap().take() {
            let _ = std::fs::remove_file(path);
        }
        let on_close = self.on_close.lock().unwrap().take();
        if let Some(on_close) = on_close {
            on_close();
        }
    }

    /// Synchronous best-effort teardown used by `Drop`.
    pub fn shutdown_now(&self) {
        let tasks: Vec<_> = self.tasks.lock().unwrap().drain(..).collect();
        for task in tasks {
            task.abort();
        }
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.start_kill();
        }
        if let Some(path) = self.socket_path.lock().unwrap().take() {
            let _ = std::fs::remove_file(path);
        }
        let on_close = self.on_close.lock().unwrap().take();
        if let Some(on_close) = on_close {
            on_close();
        }
    }
}

async fn terminate_child_gracefully(child: &mut Child, grace: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let _ = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        if tokio::time::timeout(grace, child.wait()).await.is_ok() {
            return;
        }
    }
    let _ = child.kill().await;
}

impl Drop for ChromiumSession {
    fn drop(&mut self) {
        self.shutdown_now();
    }
}

const CURSOR_REGIONS_JS: &str = r#"(() => {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const minX = -100, minY = -400, maxX = vw + 100, maxY = vh + 400;
  const sx = window.scrollX || document.documentElement.scrollLeft || 0;
  const sy = window.scrollY || document.documentElement.scrollTop || 0;
  const CMAP = {
    default: 0, pointer: 1, text: 2, grab: 3, grabbing: 4,
    'not-allowed': 5, 'no-drop': 5,
    'ew-resize': 6, 'col-resize': 6, 'e-resize': 6, 'w-resize': 6,
    'ns-resize': 7, 'row-resize': 7, 'n-resize': 7, 's-resize': 7,
    'nesw-resize': 8, 'ne-resize': 8, 'sw-resize': 8,
    'nwse-resize': 9, 'nw-resize': 9, 'se-resize': 9,
    move: 10, 'all-scroll': 10, crosshair: 11, wait: 12, progress: 13,
    help: 14, 'zoom-in': 15, 'zoom-out': 16, copy: 17, alias: 18,
    cell: 19, 'vertical-text': 20, 'context-menu': 21, none: 22
  };
  const mapCur = (c) => {
    if (!c || c === 'auto') return -1;
    if (c.indexOf('url(') !== -1) return -2;
    const v = CMAP[c];
    return v === undefined ? -1 : v;
  };
  const entries = [];
  const MAX_REGIONS = 900;
  const MAX_NODES = 6000;
  let count = 0;
  let visited = 0;
  const pushRect = (r, clip, cur, flags, zKey) => {
    if (count >= MAX_REGIONS) return;
    let l = r.left, t = r.top, ri = r.right, b = r.bottom;
    if (clip) {
      if (l < clip[0]) l = clip[0];
      if (t < clip[1]) t = clip[1];
      if (ri > clip[2]) ri = clip[2];
      if (b > clip[3]) b = clip[3];
    }
    if (ri - l < 1 || b - t < 1) return;
    if (ri < minX || l > maxX || b < minY || t > maxY) return;
    entries.push([
      zKey,
      count,
      Math.round(l * 2) / 2,
      Math.round(t * 2) / 2,
      Math.round(ri * 2) / 2,
      Math.round(b * 2) / 2,
      cur,
      flags
    ]);
    count++;
  };
  const range = document.createRange();
  const TEXT_INPUT_SKIP = { button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, range: 1, color: 1, file: 1, image: 1, hidden: 1 };
  const walk = (el, pCur, pFixed, clip, pPeNone, pUsNone, pZ) => {
    if (count >= MAX_REGIONS || ++visited > MAX_NODES) return;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'HEAD' || tag === 'META' || tag === 'LINK') return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return;
    const pe = st.pointerEvents;
    const peNone = pe === 'none' ? true : (pe ? false : pPeNone);
    const pos = st.position;
    let isFixed = pFixed || pos === 'fixed';
    if (!isFixed && pos === 'sticky') {
      const br = el.getBoundingClientRect();
      const topOff = parseFloat(st.top);
      if (Number.isFinite(topOff) && br.top <= topOff + 1) isFixed = true;
    }
    let z = pZ;
    if (pos !== 'static') {
      const parsedZ = parseInt(st.zIndex, 10);
      if (Number.isFinite(parsedZ)) z = Math.max(-500000, Math.min(500000, parsedZ));
    }
    const zKey = (isFixed ? 1000000 : 0) + z;
    let nextClip = clip;
    const ovx = st.overflowX, ovy = st.overflowY;
    const clipX = ovx === 'hidden' || ovx === 'clip' || ovx === 'scroll' || ovx === 'auto';
    const clipY = ovy === 'hidden' || ovy === 'clip' || ovy === 'scroll' || ovy === 'auto';
    if (clipX || clipY) {
      const br = el.getBoundingClientRect();
      if ((clipX && br.width < 1) || (clipY && br.height < 1)) return;
      let cl = clip ? clip[0] : -1e9, ct = clip ? clip[1] : -1e9, cr = clip ? clip[2] : 1e9, cb = clip ? clip[3] : 1e9;
      if (clipX) { if (br.left > cl) cl = br.left; if (br.right < cr) cr = br.right; }
      if (clipY) { if (br.top > ct) ct = br.top; if (br.bottom < cb) cb = br.bottom; }
      if (cr <= cl || cb <= ct || cr < minX || cl > maxX || cb < minY || ct > maxY) return;
      nextClip = [cl, ct, cr, cb];
    }
    let cur = mapCur(st.cursor);
    const isEditable = Boolean(
      el.isContentEditable ||
      ((tag === 'TEXTAREA' || (tag === 'INPUT' && !TEXT_INPUT_SKIP[(el.type || 'text').toLowerCase()])) &&
        !el.disabled && !el.readOnly)
    );
    if (cur === -1 && (tag === 'TEXTAREA' || el.isContentEditable || (tag === 'INPUT' && !TEXT_INPUT_SKIP[(el.type || 'text').toLowerCase()]))) {
      cur = 2;
    }
    const baseFlags = (isFixed ? 1 : 0) | (isEditable ? 4 : 0);
    if (!peNone && (tag === 'IFRAME' || tag === 'CANVAS' || cur === -2)) {
      const br = el.getBoundingClientRect();
      pushRect(br, clip, 0, baseFlags | 2, zKey);
      return;
    }
    if (!peNone) {
      const becameFixed = isFixed && !pFixed;
      const bg = st.backgroundColor;
      const isOpaqueOverlay = pos !== 'static' && bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      if (cur >= 0) {
        if (cur !== pCur || becameFixed || isEditable || (cur > 0 && st.display === 'inline') || (cur === 0 && (pCur > 0 || isOpaqueOverlay))) {
          const rects = el.getClientRects();
          for (let i = 0; i < rects.length && count < MAX_REGIONS; i++) {
            pushRect(rects[i], clip, cur, baseFlags, zKey);
          }
        }
      } else if (pCur > 0 || becameFixed || isOpaqueOverlay) {
        const br = el.getBoundingClientRect();
        pushRect(br, clip, 0, baseFlags, zKey);
      }
    }
    const us = st.userSelect || st.webkitUserSelect;
    const usNone = us === 'none' ? true : (us && us !== 'auto' ? false : pUsNone);
    for (let child = el.firstChild; child && count < MAX_REGIONS; child = child.nextSibling) {
      if (child.nodeType === 1) {
        walk(child, cur, isFixed, nextClip, peNone, usNone, z);
      } else if (child.nodeType === 3 && !peNone && cur === -1 && !usNone) {
        const txt = child.nodeValue;
        if (txt && txt.trim().length > 0) {
          range.selectNodeContents(child);
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length && count < MAX_REGIONS; i++) {
            pushRect(rects[i], nextClip, 2, baseFlags, zKey);
          }
        }
      }
    }
  };
  if (document.body) walk(document.body, -1, false, null, false, false, 0);
  entries.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const out = [sx, sy];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    out.push(e[2], e[3], e[4], e[5], e[6], e[7]);
  }
  return out;
})()"#;

fn spawn_cursor_regions_publisher(
    cdp: Cdp,
    sink: Arc<SessionSink>,
) -> (mpsc::UnboundedSender<()>, tokio::task::JoinHandle<()>) {
    let (trigger_tx, mut trigger_rx) = mpsc::unbounded_channel::<()>();
    let task = tokio::spawn(async move {
        let mut last_hash: u64 = 0;
        while trigger_rx.recv().await.is_some() {
            // Trailing-edge debounce: wait until input/scroll settles for 160ms
            // so we don't run Runtime.evaluate(CURSOR_REGIONS_JS) during active scrolling.
            let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    while trigger_rx.try_recv().is_ok() {}
                    break;
                }
                let wait = remaining.min(Duration::from_millis(160));
                match tokio::time::timeout(wait, trigger_rx.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }

            let Ok(resp) = cdp
                .evaluate(json!({
                    "expression": CURSOR_REGIONS_JS,
                    "returnByValue": true,
                }))
                .await
            else {
                continue;
            };
            let Some(arr) = resp.pointer("/result/value").and_then(Value::as_array) else {
                continue;
            };
            if arr.len() < 2 {
                continue;
            }
            let scroll_x = arr[0].as_f64().unwrap_or(0.0) as f32;
            let scroll_y = arr[1].as_f64().unwrap_or(0.0) as f32;
            let mut regions = Vec::with_capacity((arr.len() - 2) / 6);
            let mut i = 2;
            while i + 5 < arr.len() {
                let left = arr[i].as_f64().unwrap_or(0.0) as f32;
                let top = arr[i + 1].as_f64().unwrap_or(0.0) as f32;
                let right = arr[i + 2].as_f64().unwrap_or(0.0) as f32;
                let bottom = arr[i + 3].as_f64().unwrap_or(0.0) as f32;
                let cursor_raw = arr[i + 4].as_u64().unwrap_or(0) as u8;
                let flags = arr[i + 5].as_u64().unwrap_or(0) as u8;
                if let Some(cursor) = CursorKind::from_u8(cursor_raw) {
                    regions.push(CursorRegion {
                        rect: Rect::new(left, top, right, bottom),
                        cursor,
                        flags,
                    });
                }
                i += 6;
            }
            let msg = ServerMessage::CursorRegions {
                scroll_x,
                scroll_y,
                regions,
            };
            let frame = encode_server_message(&msg);
            let h = content_id(&frame);
            if h == last_hash {
                continue;
            }
            last_hash = h;
            sink.emit_cursor_regions(frame);
        }
    });
    (trigger_tx, task)
}

fn spawn_a11y_publisher(
    cdp: Cdp,
    sink: Arc<SessionSink>,
    cursor_regions_tx: mpsc::UnboundedSender<()>,
) -> (mpsc::UnboundedSender<()>, tokio::task::JoinHandle<()>) {
    let (trigger_tx, mut trigger_rx) = mpsc::unbounded_channel::<()>();
    let task = tokio::spawn(async move {
        let mut tree_seq: u64 = 0;
        let mut last_hash: u64 = 0;
        while trigger_rx.recv().await.is_some() {
            // Trailing-edge debounce: wait for 300ms of quiescence before running
            // expensive Accessibility.getFullAXTree + DOMSnapshot.captureSnapshot
            // so active mobile/desktop scrolling stays jank-free.
            let deadline = tokio::time::Instant::now() + Duration::from_millis(1800);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    while trigger_rx.try_recv().is_ok() {}
                    break;
                }
                let wait = remaining.min(Duration::from_millis(300));
                match tokio::time::timeout(wait, trigger_rx.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            let _ = cursor_regions_tx.send(());

            let Ok(ax_val) = cdp.call("Accessibility.getFullAXTree", json!({})).await else {
                continue;
            };
            let snap_val = cdp
                .call(
                    "DOMSnapshot.captureSnapshot",
                    json!({ "computedStyles": [] }),
                )
                .await
                .ok();

            let next_seq = tree_seq + 1;
            let Some(msg) = a11y::parse_cdp_ax_tree(&ax_val, snap_val.as_ref(), next_seq) else {
                continue;
            };
            // Hash without tree_seq so identical snapshots don't re-send over the wire.
            let dedup_msg = match &msg {
                ServerMessage::AccessibilityTree {
                    focused_node_id,
                    nodes,
                    ..
                } => ServerMessage::AccessibilityTree {
                    tree_seq: 0,
                    focused_node_id: *focused_node_id,
                    nodes: nodes.clone(),
                },
                _ => continue,
            };
            let h = content_id(&encode_server_message(&dedup_msg));
            if h == last_hash {
                continue;
            }
            last_hash = h;
            tree_seq = next_seq;
            sink.emit_a11y(encode_server_message(&msg));
        }
    });
    (trigger_tx, task)
}

#[allow(clippy::too_many_arguments)]
fn handle_cdp_incoming(
    txt: &str,
    awaited_inputs: &Mutex<HashMap<u64, AwaitedInput>>,
    acked_input_seq: &AtomicU64,
    cdp_proxies: &Arc<Mutex<Vec<CdpProxySubscriber>>>,
    meta_state: &Arc<Mutex<PageMetaState>>,
    cdp: &Cdp,
    sink: &Arc<SessionSink>,
    a11y_trigger_tx: &mpsc::UnboundedSender<()>,
    open_tab_tx: Option<&mpsc::UnboundedSender<(String, bool)>>,
    download_dir: &Path,
    pending_downloads: &Mutex<HashMap<String, String>>,
    downloads: Option<&DownloadRegistry>,
    ui_event_tx: &Mutex<Option<(u32, mpsc::UnboundedSender<Value>)>>,
) {
    let Ok(val) = serde_json::from_str::<Value>(txt) else {
        return;
    };
    if let Some(cdp_id) = val.get("id").and_then(Value::as_u64) {
        let awaited = awaited_inputs.lock().unwrap().remove(&cdp_id);
        match awaited {
            Some(AwaitedInput::Scroll { client_id: 0, seq }) => {
                acked_input_seq.fetch_max(seq, Ordering::Relaxed);
            }
            Some(AwaitedInput::Scroll { client_id, seq }) => {
                sink.note_client_scroll_ack(client_id, seq, now_epoch_ms());
                let sink = Arc::clone(sink);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(SCROLL_ACK_WITHOUT_SCENE_MS)).await;
                    sink.send_unsent_scroll_acks(now_epoch_ms());
                });
            }
            Some(AwaitedInput::Press { client_id, seq }) => {
                let sink = Arc::clone(sink);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(INPUT_ACK_DELAY_MS)).await;
                    sink.send_input_ack(client_id, seq);
                });
            }
            None => {}
        }
        cdp.complete(cdp_id, &val);
        let mut proxies = cdp_proxies.lock().unwrap();
        proxies.retain(|p| !p.tx.is_closed());
        for proxy in proxies.iter() {
            if let Some(orig_id) = proxy.id_map.lock().unwrap().remove(&cdp_id) {
                let mut out = val.clone();
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("id".to_owned(), orig_id);
                }
                let _ = proxy.tx.send(out.to_string());
                break;
            }
        }
    }
    if let Some(method) = val.get("method").and_then(Value::as_str) {
        {
            let mut proxies = cdp_proxies.lock().unwrap();
            proxies.retain(|p| p.tx.send(txt.to_owned()).is_ok());
        }
        match method {
            "Page.frameNavigated" => {
                let is_top = val.pointer("/params/frame/parentId").is_none();
                if is_top
                    && let Some(u) = val.pointer("/params/frame/url").and_then(Value::as_str)
                {
                    let meta = {
                        let mut st = meta_state.lock().unwrap();
                        st.url = u.to_owned();
                        st.is_loading = true;
                        st.to_frame()
                    };
                    meta.emit(sink);
                    spawn_refresh_nav_meta(cdp.clone(), Arc::clone(meta_state), Arc::clone(sink));
                }
            }
            "Page.navigatedWithinDocument" => {
                if let Some(u) = val.pointer("/params/url").and_then(Value::as_str) {
                    let meta = {
                        let mut st = meta_state.lock().unwrap();
                        st.url = u.to_owned();
                        st.to_frame()
                    };
                    meta.emit(sink);
                    spawn_refresh_nav_meta(cdp.clone(), Arc::clone(meta_state), Arc::clone(sink));
                }
            }
            "Page.domContentEventFired" => {
                spawn_refresh_nav_meta(cdp.clone(), Arc::clone(meta_state), Arc::clone(sink));
            }
            "Page.loadEventFired" | "Page.frameStoppedLoading" => {
                let maybe_meta = {
                    let mut st = meta_state.lock().unwrap();
                    if method == "Page.loadEventFired" || st.is_loading {
                        st.is_loading = false;
                        Some(st.to_frame())
                    } else {
                        None
                    }
                };
                if let Some(meta) = maybe_meta {
                    meta.emit(sink);
                    let _ = a11y_trigger_tx.send(());
                    spawn_refresh_nav_meta(cdp.clone(), Arc::clone(meta_state), Arc::clone(sink));
                }
            }
            "Page.windowOpen" => {
                if let Some(open_tx) = open_tab_tx
                    && let Some(u) = val.pointer("/params/url").and_then(Value::as_str)
                    && !u.is_empty()
                    && u != "about:blank"
                {
                    let _ = open_tx.send((u.to_owned(), true));
                }
            }
            "Page.javascriptDialogOpening" => {
                if let Some((tab_id, tx)) = ui_event_tx.lock().unwrap().as_ref() {
                    let _ = tx.send(json!({
                        "type": "cdp.javascriptDialogOpening",
                        "tab_id": tab_id,
                        "url": val.pointer("/params/url").and_then(Value::as_str).unwrap_or(""),
                        "message": val.pointer("/params/message").and_then(Value::as_str).unwrap_or(""),
                        "dialog_type": val.pointer("/params/type").and_then(Value::as_str).unwrap_or("alert"),
                        "default_prompt": val.pointer("/params/defaultPrompt").and_then(Value::as_str).unwrap_or(""),
                    }));
                }
            }
            "Page.javascriptDialogClosed" => {
                if let Some((tab_id, tx)) = ui_event_tx.lock().unwrap().as_ref() {
                    let _ = tx.send(json!({
                        "type": "cdp.javascriptDialogClosed",
                        "tab_id": tab_id,
                        "result": val.pointer("/params/result").and_then(Value::as_bool).unwrap_or(false),
                        "user_input": val.pointer("/params/userInput").and_then(Value::as_str).unwrap_or(""),
                    }));
                }
            }
            "Page.fileChooserOpened" => {
                if let Some(node_id) = val.pointer("/params/backendNodeId").and_then(Value::as_u64)
                {
                    let multiple = val.pointer("/params/mode").and_then(Value::as_str)
                        == Some("selectMultiple");
                    let msg = ServerMessage::FileChooserOpened {
                        backend_dom_node_id: node_id as u32,
                        multiple,
                    };
                    sink.emit_transient(encode_server_message(&msg));
                    if let Some((tab_id, tx)) = ui_event_tx.lock().unwrap().as_ref() {
                        let _ = tx.send(json!({
                            "type": "cdp.fileChooserOpened",
                            "tab_id": tab_id,
                            "backend_dom_node_id": node_id,
                            "multiple": multiple,
                        }));
                    }
                }
            }
            "Browser.downloadWillBegin" | "Page.downloadWillBegin" => {
                if let Some(guid) = val.pointer("/params/guid").and_then(Value::as_str) {
                    let fname = val
                        .pointer("/params/suggestedFilename")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("download.bin");
                    pending_downloads
                        .lock()
                        .unwrap()
                        .insert(guid.to_owned(), fname.to_owned());
                }
            }
            "Browser.downloadProgress" | "Page.downloadProgress" => {
                if val.pointer("/params/state").and_then(Value::as_str) == Some("completed")
                    && let Some(guid) = val.pointer("/params/guid").and_then(Value::as_str)
                {
                    if downloads.is_some_and(|reg| reg.contains(guid)) {
                        pending_downloads.lock().unwrap().remove(guid);
                        return;
                    }
                    let pending_name = pending_downloads.lock().unwrap().get(guid).cloned();
                    let filename = pending_name
                        .clone()
                        .unwrap_or_else(|| "download.bin".to_owned());
                    let by_event_path = val
                        .pointer("/params/filePath")
                        .and_then(Value::as_str)
                        .map(PathBuf::from)
                        .filter(|p| p.is_file());
                    let by_guid = download_dir.join(guid);
                    let by_name = download_dir.join(&filename);
                    let file_path = by_event_path
                        .or_else(|| by_guid.is_file().then_some(by_guid))
                        .or_else(|| by_name.is_file().then_some(by_name));
                    if let Some(path) = file_path {
                        pending_downloads.lock().unwrap().remove(guid);
                        let size_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                        if let Some(reg) = downloads {
                            reg.register(guid.to_owned(), path, filename, size_bytes);
                        } else {
                            let msg = ServerMessage::DownloadReady {
                                download_id: guid.to_owned(),
                                filename,
                                size_bytes,
                            };
                            sink.emit_transient(encode_server_message(&msg));
                        }
                    }
                }
            }
            "Accessibility.loadComplete" | "Accessibility.nodesUpdated" => {
                let _ = a11y_trigger_tx.send(());
            }
            "Target.targetInfoChanged" => {
                if let Some(t) = val
                    .pointer("/params/targetInfo/title")
                    .and_then(Value::as_str)
                {
                    let meta = {
                        let mut st = meta_state.lock().unwrap();
                        st.title = t.to_owned();
                        st.to_frame()
                    };
                    meta.emit(sink);
                }
            }
            _ => {}
        }
    }
}

fn spawn_refresh_nav_meta(cdp: Cdp, meta_state: Arc<Mutex<PageMetaState>>, sink: Arc<SessionSink>) {
    tokio::spawn(async move {
        let mut updated = false;
        if let Ok(hist) = cdp.call("Page.getNavigationHistory", json!({})).await
            && let Some(idx) = hist.get("currentIndex").and_then(Value::as_u64)
            && let Some(entries) = hist.get("entries").and_then(Value::as_array)
        {
            let idx = idx as usize;
            let ids: Vec<(i64, String)> = entries
                .iter()
                .filter_map(|e| {
                    let id = e.get("id").and_then(Value::as_i64)?;
                    let url = e
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    Some((id, url))
                })
                .collect();
            let cur = entries.get(idx);
            let url = cur
                .and_then(|e| e.get("url"))
                .and_then(Value::as_str)
                .filter(|u| !u.is_empty())
                .map(str::to_owned);
            let title = cur
                .and_then(|e| e.get("title"))
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
                .map(str::to_owned);
            let mut st = meta_state.lock().unwrap();
            st.history_index = idx;
            st.history_entries = ids;
            st.can_go_back = idx > 0;
            st.can_go_forward = idx + 1 < entries.len();
            if let Some(u) = url {
                st.url = u;
            }
            if let Some(t) = title {
                st.title = t;
            }
            updated = true;
        }
        if let Ok(res) = cdp
            .evaluate(json!({ "expression": "document.title", "returnByValue": true }))
            .await
            && let Some(t) = res.pointer("/result/value").and_then(Value::as_str)
            && !t.is_empty()
        {
            meta_state.lock().unwrap().title = t.to_owned();
            updated = true;
        }
        if updated {
            let meta = meta_state.lock().unwrap().to_frame();
            meta.emit(&sink);
        }
    });
}

/// Reads raw length-prefixed BVS v1 frames emitted by Chromium over a Unix socket,
/// subsets fonts dynamically based on referenced glyphs, updates the session snapshot,
/// composes OOPIFs, applies zstd compression on larger uncompressed payloads, and forwards
/// to any attached client.
pub async fn pump_bvs_unix_stream(
    mut stream: UnixStream,
    conn_id: u64,
    sink: Arc<SessionSink>,
    acked_input_seq: Arc<AtomicU64>,
    font_subsetter: Arc<Mutex<FontSubsetter>>,
    composer: Arc<Mutex<OopifComposer>>,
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
        let payload_len = u32::from_le_bytes([hdr[6], hdr[7], hdr[8], hdr[9]]) as usize;
        if magic != BVS_MAGIC || version != BVS_VERSION {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("bad BVS header from Chromium: magic=0x{magic:04x} ver={version}"),
            ));
        }
        const MAX_UNIX_ENVELOPE_PAYLOAD: usize = 64 * 1024 * 1024;
        if payload_len > MAX_UNIX_ENVELOPE_PAYLOAD {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("oversized BVS payload from Chromium: {payload_len} bytes"),
            ));
        }

        let mut envelope = vec![0u8; 10 + payload_len];
        envelope[..10].copy_from_slice(&hdr);
        stream.read_exact(&mut envelope[10..]).await?;

        process_bvs_envelope(
            &envelope,
            conn_id,
            &sink,
            &acked_input_seq,
            &font_subsetter,
            &composer,
            None,
        );
    }
}

/// Internal BVS envelope emitted by `BrowsishBrowserHost::OnCursorChanged` with
/// Chromium's exact Blink `ui::mojom::CursorType` mapped to `CursorKind`.
const MSG_INTERNAL_NATIVE_CURSOR: u8 = 0x7E;

/// Processes a single complete BVS v1 envelope (10-byte header + payload) from either
/// a Unix-domain socket (external `headless_shell`) or Mojo `BrowsishBvsSink` (in-process).
fn process_bvs_envelope(
    envelope: &[u8],
    conn_id: u64,
    sink: &Arc<SessionSink>,
    acked_input_seq: &AtomicU64,
    font_subsetter: &Mutex<FontSubsetter>,
    composer: &Mutex<OopifComposer>,
    meta_state: Option<&Mutex<PageMetaState>>,
) {
    if envelope.len() < 10 {
        return;
    }
    let hdr = &envelope[..10];
    let magic = u16::from_le_bytes([hdr[0], hdr[1]]);
    let version = hdr[2];
    let msg_type = hdr[3];
    let flags = hdr[4];
    let payload_len = u32::from_le_bytes([hdr[6], hdr[7], hdr[8], hdr[9]]) as usize;
    if magic != BVS_MAGIC || version != BVS_VERSION || envelope.len() < 10 + payload_len {
        tracing::warn!(magic, version, "dropping malformed BVS envelope from Chromium");
        return;
    }

    let raw_envelope = &envelope[..10 + payload_len];
    let mut payload = envelope[10..10 + payload_len].to_vec();

    let mut scene_topology_opt: Option<Vec<(u32, u8, u64)>> = None;
    match msg_type {
        MSG_INTERNAL_NATIVE_CURSOR => {
            if let Some(&raw) = payload.first()
                && let Some(cursor) = CursorKind::from_u8(raw)
                && let Some(ms) = meta_state
            {
                let changed = {
                    let mut st = ms.lock().unwrap();
                    if st.cursor != cursor {
                        st.cursor = cursor;
                        Some(st.to_frame())
                    } else {
                        None
                    }
                };
                if let Some(meta) = changed {
                    meta.emit_silent(&sink);
                }
            }
            return;
        }
        MSG_DEFINE_FONT => {
            match bvs_proto::decode_server_message(raw_envelope) {
                Ok(ServerMessage::DefineFont {
                    font_id,
                    ttc_index,
                    family_hint,
                    axes,
                    data,
                }) => {
                    font_subsetter.lock().unwrap().register_font(
                        conn_id,
                        font_id,
                        ttc_index,
                        family_hint,
                        axes,
                        data,
                    );
                    return;
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(%err, "failed to decode DefineFont from Chromium");
                }
            }
        }
        MSG_DEFINE_DISPLAY_LIST => {
            match bvs_proto::decode_server_message(raw_envelope) {
                Ok(ServerMessage::DefineDisplayList {
                    display_list_id,
                    bounds,
                    mut ops,
                }) => {
                    let font_updates = font_subsetter
                        .lock()
                        .unwrap()
                        .process_display_list(conn_id, &mut ops);
                    for font_msg in font_updates {
                        if let ServerMessage::DefineFont { font_id, .. } = font_msg {
                            sink.emit_font(font_id, encode_server_message(&font_msg));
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
                    sink.emit_display_list_paced(display_list_id, dl_frame);
                    return;
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(%err, "failed to decode DefineDisplayList from Chromium");
                }
            }
        }
        MSG_DEFINE_ALPHABET => {
            if let Ok(ServerMessage::DefineAlphabet {
                alphabet_id,
                mut font_id,
                size,
                mut glyphs,
            }) = bvs_proto::decode_server_message(raw_envelope)
            {
                let processed = font_subsetter
                    .lock()
                    .unwrap()
                    .process_alphabet(conn_id, &mut font_id, &mut glyphs);
                let Some(font_update) = processed else {
                    tracing::warn!(alphabet_id, "alphabet of a font Chromium has not sent");
                    return;
                };
                if let Some(font) = font_update {
                    sink.emit_font(font_id, encode_server_message(&font));
                }
                let alphabet =
                    ServerMessage::DefineAlphabet { alphabet_id, font_id, size, glyphs };
                sink.emit_alphabet(alphabet_id, font_id, encode_server_message(&alphabet));
            }
            return;
        }
        MSG_EVICT_RESOURCES => {
            if let Ok(ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            }) = bvs_proto::decode_server_message(raw_envelope)
            {
                if !fonts.is_empty() {
                    font_subsetter.lock().unwrap().evict_fonts(conn_id, &fonts);
                }
                sink.evict_resources(&fonts, &images, &display_lists, raw_envelope.to_vec());
                return;
            }
        }
        MSG_SCENE_FRAME => {
            if (flags & FLAG_ZSTD) == 0 && payload.len() >= 16 {
                let ack = acked_input_seq.load(Ordering::Relaxed);
                payload[8..16].copy_from_slice(&ack.to_le_bytes());
            }
            let mut tmp = Vec::with_capacity(10 + payload.len());
            tmp.extend_from_slice(hdr);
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
                    return;
                }
                sink.note_scene_metrics(
                    viewport_w,
                    viewport_h,
                    root_scroll_content_height(&scroll_nodes),
                );
                scene_topology_opt = Some(crate::session_sink::scene_layer_topology(&layers));
            }
        }
        MSG_RENDERER_SCENE => {
            if payload.len() < 8 {
                return;
            }
            let embed_token_id = u64::from_le_bytes([
                payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
                payload[7],
            ]);
            let scene_payload = &payload[8..];
            let mut scene_hdr = [0u8; 10];
            scene_hdr[0..2].copy_from_slice(&BVS_MAGIC.to_le_bytes());
            scene_hdr[2] = BVS_VERSION;
            scene_hdr[3] = MSG_SCENE_FRAME;
            scene_hdr[4] = flags;
            scene_hdr[5] = 0;
            scene_hdr[6..10].copy_from_slice(&(scene_payload.len() as u32).to_le_bytes());
            let mut tmp = Vec::with_capacity(10 + scene_payload.len());
            tmp.extend_from_slice(&scene_hdr);
            tmp.extend_from_slice(scene_payload);
            match bvs_proto::decode_server_message(&tmp) {
                Ok(ServerMessage::SceneFrame {
                    viewport_w,
                    viewport_h,
                    dpr,
                    clear_color,
                    scroll_nodes,
                    layers,
                    text_caret,
                    ..
                }) => {
                    let ack = acked_input_seq.load(Ordering::Relaxed);
                    let composed = {
                        let mut c = composer.lock().unwrap();
                        c.update_scene(
                            embed_token_id,
                            conn_id,
                            RendererScene {
                                viewport_w,
                                viewport_h,
                                dpr,
                                clear_color,
                                scroll_nodes,
                                layers,
                                text_caret,
                            },
                        );
                        c.compose(ack)
                    };
                    if let Some(scene_msg) = composed {
                        let topology = if let ServerMessage::SceneFrame {
                            viewport_w,
                            viewport_h,
                            scroll_nodes,
                            layers,
                            ..
                        } = &scene_msg
                        {
                            sink.note_scene_metrics(
                                *viewport_w,
                                *viewport_h,
                                root_scroll_content_height(scroll_nodes),
                            );
                            Some(crate::session_sink::scene_layer_topology(layers))
                        } else {
                            None
                        };
                        let encoded = encode_server_message(&scene_msg);
                        if let Some(topology) = topology {
                            sink.emit_scene_with_topology(encoded, topology);
                        } else {
                            sink.emit_scene(encoded);
                        }
                    }
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(%err, "failed to decode RendererScene from Chromium");
                }
            }
            return;
        }
        _ => {}
    }

    let image_id_opt = if msg_type == MSG_DEFINE_IMAGE
        && (flags & FLAG_ZSTD) == 0
        && payload.len() >= 8
    {
        Some(u64::from_le_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]))
    } else {
        None
    };

    let ext_tex_meta = if msg_type == MSG_UPDATE_EXTERNAL_TEXTURE
        && (flags & FLAG_ZSTD) == 0
        && payload.len() >= 26
    {
        let surface_id = u64::from_le_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]);
        let codec = payload[8];
        let is_keyframe = payload[25] != 0;
        Some((surface_id, codec, is_keyframe))
    } else {
        None
    };

    let ext_cfg_surface = if msg_type == MSG_CONFIGURE_EXTERNAL_VIDEO
        && (flags & FLAG_ZSTD) == 0
        && payload.len() >= 8
    {
        Some(u64::from_le_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]))
    } else {
        None
    };

    let ext_present_surface = if msg_type == MSG_PRESENT_EXTERNAL_TEXTURE
        && (flags & FLAG_ZSTD) == 0
        && payload.len() >= 8
    {
        Some(u64::from_le_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]))
    } else {
        None
    };

    // Skip redundant zstd pass on already-compressed video bitstreams (JPEG/WebP/PNG/H264/VP8/VP9/AV1)
    // and Opus audio packets.
    let already_compressed = ext_tex_meta.is_some_and(|(_, codec, _)| codec >= 1)
        || (msg_type == MSG_AUDIO_CHUNK
            && (flags & FLAG_ZSTD) == 0
            && payload.get(4) == Some(&1));

    let frame = if !already_compressed
        && (flags & FLAG_ZSTD) == 0
        && payload.len() >= ZSTD_THRESHOLD
    {
        match zstd::bulk::compress(&payload, 3) {
            Ok(comp) if comp.len() < payload.len() => {
                let mut out = Vec::with_capacity(10 + comp.len());
                out.extend_from_slice(&BVS_MAGIC.to_le_bytes());
                out.push(BVS_VERSION);
                out.push(msg_type);
                out.push(flags | FLAG_ZSTD);
                out.push(hdr[5]);
                out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
                out.extend_from_slice(&comp);
                out
            }
            _ => {
                let mut out = Vec::with_capacity(10 + payload.len());
                out.extend_from_slice(hdr);
                out.extend_from_slice(&payload);
                out
            }
        }
    } else {
        let mut out = Vec::with_capacity(10 + payload.len());
        out.extend_from_slice(hdr);
        out.extend_from_slice(&payload);
        out
    };

    if let Some(image_id) = image_id_opt {
        sink.emit_image(image_id, frame);
    } else if let Some(surface_id) = ext_cfg_surface {
        sink.emit_external_video_config(surface_id, frame);
    } else if let Some(surface_id) = ext_present_surface {
        sink.emit_external_texture_present(surface_id, frame);
    } else if let Some((surface_id, codec, is_keyframe)) = ext_tex_meta {
        sink.emit_external_texture(surface_id, codec, is_keyframe, frame);
    } else if msg_type == MSG_SCENE_FRAME {
        if let Some(topology) = scene_topology_opt {
            sink.emit_scene_with_topology(frame, topology);
        } else {
            sink.emit_scene(frame);
        }
    } else {
        if msg_type == MSG_AUDIO_CHUNK {
            sink.note_audio();
        }
        sink.emit_transient(frame);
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

fn is_safe_context_menu_url(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("data:")
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_owned()
}

#[cfg(test)]
mod context_menu_tests {
    use super::*;

    #[test]
    fn context_menu_url_scheme_filter() {
        assert!(is_safe_context_menu_url("https://example.com/a?b=1"));
        assert!(is_safe_context_menu_url("HTTP://EXAMPLE.COM"));
        assert!(is_safe_context_menu_url("mailto:user@example.com"));
        assert!(is_safe_context_menu_url("data:text/plain;base64,SGk="));
        assert!(!is_safe_context_menu_url("javascript:alert(1)"));
        assert!(!is_safe_context_menu_url("  JaVaScRiPt:void(0)"));
        assert!(!is_safe_context_menu_url("file:///etc/passwd"));
        assert!(!is_safe_context_menu_url(""));
    }

    #[test]
    fn truncate_utf8_respects_char_boundaries() {
        assert_eq!(truncate_utf8_bytes("hello", 10), "hello");
        // "é" is 2 bytes, "🚀" is 4 bytes
        assert_eq!(truncate_utf8_bytes("aéb", 2), "a");
        assert_eq!(truncate_utf8_bytes("aéb", 3), "aé");
        assert_eq!(truncate_utf8_bytes("🚀x", 3), "");
        assert_eq!(truncate_utf8_bytes("🚀x", 4), "🚀");
    }

    #[test]
    fn drift_guard_refits_once_per_drift() {
        let mut drift = DriftGuard::default();
        assert!(!drift.should_refit((0, 0), (1280, 800)), "nothing rendered yet");
        assert!(!drift.should_refit((1280, 800), (1280, 800)), "fitted");
        // A side panel opened after the fit: refit once, not again for the same drift.
        assert!(drift.should_refit((920, 800), (1280, 800)));
        assert!(!drift.should_refit((920, 800), (1280, 800)));
        // A different drift is refitted, and so is a recurrence once the tab fitted.
        assert!(drift.should_refit((1640, 800), (1280, 800)));
        assert!(!drift.should_refit((1280, 800), (1280, 800)));
        assert!(drift.should_refit((1640, 800), (1280, 800)));
    }

    #[test]
    fn clamp_viewport_allows_mobile_landscape_heights() {
        assert_eq!(clamp_viewport(844.0, 210.0), (844, 210));
        assert_eq!(clamp_viewport(390.0, 740.0), (390, 740));
        assert_eq!(clamp_viewport(50.0, 50.0), (MIN_VIEWPORT_W, MIN_VIEWPORT_H));
    }

    #[test]
    fn device_metrics_override_sets_screen_orientation() {
        let portrait = device_metrics_override_params(390, 740, true);
        assert_eq!(portrait["screenOrientation"]["type"], "portraitPrimary");
        assert_eq!(portrait["screenOrientation"]["angle"], 0);
        assert_eq!(portrait["screenWidth"], 390);
        assert_eq!(portrait["screenHeight"], 740);

        let landscape = device_metrics_override_params(844, 330, true);
        assert_eq!(landscape["screenOrientation"]["type"], "landscapePrimary");
        assert_eq!(landscape["screenOrientation"]["angle"], 90);
        assert_eq!(landscape["screenWidth"], 844);
        assert_eq!(landscape["screenHeight"], 330);
    }

    #[tokio::test]
    async fn multi_client_drag_is_protected_from_other_hover_and_released_on_disconnect() {
        let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sent_cb = Arc::clone(&sent);
        let (session, _handle) = ChromiumSession::from_in_process(
            "about:blank",
            BrowserDisplay::new(),
            None,
            None,
            None,
            move |raw| {
                if let Ok(v) = serde_json::from_str::<Value>(raw) {
                    sent_cb.lock().unwrap().push(v);
                }
            },
            || {},
        );

        // Client 1 starts dragging and holds Shift.
        session.handle_client_message_from(
            1,
            ClientMessage::PointerEvent {
                seq: 1,
                kind: PointerKind::Down,
                button: 0,
                x: 100.0,
                y: 200.0,
                modifiers: 0,
            },
        );
        session.handle_client_message_from(
            1,
            ClientMessage::KeyEvent {
                seq: 2,
                kind: KeyKind::Down,
                modifiers: 1,
                code: "ShiftLeft".into(),
                key: "Shift".into(),
                text: String::new(),
            },
        );
        // Client 2 passively hovers across the page while Client 1 drags: must NOT emit mouseMoved!
        session.handle_client_message_from(
            2,
            ClientMessage::PointerEvent {
                seq: 1,
                kind: PointerKind::Move,
                button: 0x80,
                x: 600.0,
                y: 400.0,
                modifiers: 0,
            },
        );
        // Client 1 disconnects without sending mouseUp/keyUp -> synthesized release!
        session.release_client_input(1);
        tokio::time::sleep(Duration::from_millis(30)).await;

        let calls = sent.lock().unwrap();
        let mouse_calls: Vec<&Value> = calls
            .iter()
            .filter(|v| v.get("method").and_then(Value::as_str) == Some("Input.dispatchMouseEvent"))
            .collect();
        // Client 2's hover at (600, 400) was suppressed while Client 1 held the mouse button.
        assert!(
            !mouse_calls.iter().any(|v| {
                v.pointer("/params/x").and_then(Value::as_f64) == Some(600.0)
                    && v.pointer("/params/y").and_then(Value::as_f64) == Some(400.0)
            }),
            "passive hover from client 2 should not disrupt client 1's active drag: {mouse_calls:?}"
        );
        // Client 1's disconnect released left mouse button at (100, 200) and ShiftLeft keyUp.
        assert!(mouse_calls.iter().any(|v| {
            v.pointer("/params/type").and_then(Value::as_str) == Some("mouseReleased")
                && v.pointer("/params/x").and_then(Value::as_f64) == Some(100.0)
        }));
        assert!(calls.iter().any(|v| {
            v.get("method").and_then(Value::as_str) == Some("Input.dispatchKeyEvent")
                && v.pointer("/params/type").and_then(Value::as_str) == Some("keyUp")
                && v.pointer("/params/code").and_then(Value::as_str) == Some("ShiftLeft")
        }));
    }
}
