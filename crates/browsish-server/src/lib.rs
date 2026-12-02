mod wt;

use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, OsString, c_char, c_int};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::IntoResponse;
use axum::routing::{delete, get, post};
use base64::Engine as _;
use bvs_producer_chromium::{
    ChromiumError, ChromiumSession, ClientKnownResources, DownloadRegistry, InProcessTabHandle,
};
use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, ServerMessage, TabInfo, decode_client_message, encode_server_message,
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;
use wt::WtInfo;

mod embedded_client {
    include!(concat!(env!("OUT_DIR"), "/embedded_client.rs"));
}

/// C-ABI host callbacks provided by Chromium's in-process `BrowsishBrowserHost`.
/// Must match `chromium/browsish_capture/browsish_ffi.h`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BrowsishHostCallbacks {
    pub open_tab: extern "C" fn(
        tab_id: u64,
        url: *const c_char,
        url_len: usize,
        width: u32,
        height: u32,
    ),
    pub close_tab: extern "C" fn(tab_id: u64),
    pub send_cdp: extern "C" fn(tab_id: u64, json: *const c_char, json_len: usize),
    pub shutdown_browser: extern "C" fn(),
}

// SAFETY: Every function pointer in BrowsishHostCallbacks posts to Chromium's
// BrowserMainThread via thread-safe SingleThreadTaskRunner::PostTask.
unsafe impl Send for BrowsishHostCallbacks {}
unsafe impl Sync for BrowsishHostCallbacks {}

fn inproc_tab_handles() -> &'static Mutex<HashMap<u64, InProcessTabHandle>> {
    static HANDLES: OnceLock<Mutex<HashMap<u64, InProcessTabHandle>>> = OnceLock::new();
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Parser)]
#[command(name = "browsish", about = "browsish BVS vector-stream session server")]
struct Args {
    /// HTTP/WebSocket address to listen on.
    #[arg(long, default_value = "127.0.0.1:4747")]
    listen: SocketAddr,

    /// Optional WebTransport (HTTP/3 QUIC UDP) address to listen on (e.g. 0.0.0.0:4748).
    #[arg(long)]
    wt_listen: Option<SocketAddr>,

    /// Optional PEM certificate path for WebTransport (omit to generate a 14-day self-signed ECDSA cert).
    #[arg(long)]
    wt_cert: Option<PathBuf>,

    /// Optional PEM private key path for WebTransport.
    #[arg(long)]
    wt_key: Option<PathBuf>,

    /// Extra Subject Alternative Names (hostnames/IPs) for self-signed WebTransport certs.
    #[arg(long = "wt-san")]
    wt_sans: Vec<String>,

    /// Optional directory containing built web client assets (overrides embedded client/dist).
    #[arg(long)]
    client_dir: Option<PathBuf>,

    /// Path to external patched `headless_shell` binary (when omitted in single-binary mode, uses in-process Chromium).
    #[arg(long)]
    chromium_bin: Option<PathBuf>,

    /// Force the built-in synthetic BVS producer instead of Chromium.
    #[arg(long)]
    synthetic: bool,

    /// Initial URL opened when creating a new tab.
    #[arg(long, default_value = "https://news.ycombinator.com")]
    start_url: String,

    /// Optional persistent Chromium profile directory (cookies, logins, localStorage survive restarts).
    #[arg(long)]
    user_data_dir: Option<PathBuf>,
}

#[derive(Clone)]
struct ChromiumLaunch {
    bin: PathBuf,
    extra_args: Vec<String>,
}

#[derive(Clone)]
enum ProducerBackend {
    InProcess(BrowsishHostCallbacks),
    ExternalChromium(ChromiumLaunch),
    Synthetic,
}

struct TabEntry {
    tab_id: u32,
    session: Arc<ChromiumSession>,
}

struct TabPool {
    tabs: Vec<TabEntry>,
    active_tab_id: u32,
    next_tab_id: u32,
    last_viewport: (f32, f32, f32),
}

impl Default for TabPool {
    fn default() -> Self {
        Self {
            tabs: Vec::new(),
            active_tab_id: 0,
            next_tab_id: 1,
            last_viewport: (1280.0, 800.0, 1.0),
        }
    }
}

impl TabPool {
    fn active_session(&self) -> Option<(u32, Arc<ChromiumSession>)> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == self.active_tab_id)
            .or_else(|| self.tabs.first())
            .map(|t| (t.tab_id, Arc::clone(&t.session)))
    }

    fn session_by_id(&self, tab_id: u32) -> Option<Arc<ChromiumSession>> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == tab_id)
            .map(|t| Arc::clone(&t.session))
    }

    fn alloc_tab_id(&mut self) -> u32 {
        let id = self.next_tab_id;
        self.next_tab_id += 1;
        id
    }

    fn tab_list_message(&self) -> ServerMessage {
        ServerMessage::TabList {
            active_tab_id: self.active_tab_id,
            tabs: self
                .tabs
                .iter()
                .map(|t| {
                    let (title, url, is_loading, favicon_url) = t.session.tab_summary();
                    TabInfo {
                        tab_id: t.tab_id,
                        title,
                        url,
                        is_loading,
                        favicon_url,
                    }
                })
                .collect(),
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    backend: ProducerBackend,
    start_url: String,
    tab_pool: Arc<Mutex<TabPool>>,
    downloads: DownloadRegistry,
    meta_notify_tx: mpsc::UnboundedSender<()>,
    open_tab_tx: mpsc::UnboundedSender<(String, bool)>,
    tab_list_watch: watch::Sender<u64>,
    wt_info: Option<WtInfo>,
    active_clients: Arc<AtomicUsize>,
    last_activity_ms: Arc<AtomicU64>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct ActiveClientGuard {
    state: Arc<AppState>,
}

impl ActiveClientGuard {
    fn enter(state: Arc<AppState>) -> Self {
        state.active_clients.fetch_add(1, Ordering::AcqRel);
        state.touch_activity();
        Self { state }
    }
}

impl Drop for ActiveClientGuard {
    fn drop(&mut self) {
        self.state.active_clients.fetch_sub(1, Ordering::AcqRel);
        self.state.touch_activity();
    }
}

impl AppState {
    fn bump_tab_list(&self) {
        let next = self.tab_list_watch.borrow().wrapping_add(1);
        let _ = self.tab_list_watch.send(next);
    }

    fn touch_activity(&self) {
        self.last_activity_ms.store(now_epoch_ms(), Ordering::Relaxed);
    }
}

/// Tracks which content-addressed resources a connected client already holds in cache (synthetic mode).
#[derive(Default)]
struct ClientCache {
    fonts: HashSet<u64>,
    images: HashSet<u64>,
    display_lists: HashMap<u64, u64>,
}

impl ClientCache {
    fn should_send(&mut self, msg: &ServerMessage, wire_bytes: &[u8]) -> bool {
        match msg {
            ServerMessage::DefineFont { font_id, .. } => self.fonts.insert(*font_id),
            ServerMessage::DefineImage { image_id, .. } => self.images.insert(*image_id),
            ServerMessage::DefineDisplayList {
                display_list_id, ..
            } => {
                let hash = bvs_proto::content_id(wire_bytes);
                let prev = self.display_lists.insert(*display_list_id, hash);
                prev != Some(hash)
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for id in fonts {
                    self.fonts.remove(id);
                }
                for id in images {
                    self.images.remove(id);
                }
                for id in display_lists {
                    self.display_lists.remove(id);
                }
                true
            }
            _ => true,
        }
    }
}

fn collect_c_args(argc: c_int, argv: *const *const c_char) -> Vec<OsString> {
    let mut args = Vec::with_capacity(argc.max(0) as usize);
    if !argv.is_null() && argc > 0 {
        for i in 0..(argc as usize) {
            let ptr = unsafe { *argv.add(i) };
            if ptr.is_null() {
                break;
            }
            let cstr = unsafe { CStr::from_ptr(ptr) };
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                args.push(OsString::from(std::ffi::OsStr::from_bytes(cstr.to_bytes())));
            }
            #[cfg(not(unix))]
            {
                args.push(OsString::from(cstr.to_string_lossy().into_owned()));
            }
        }
    }
    if args.is_empty() {
        args.push(OsString::from("browsish"));
    }
    args
}

/// Runs the browsish server CLI synchronously (standalone binary or `--synthetic` / `--chromium-bin`).
pub fn run_from_args<I, T>(args: I, default_self_chromium: bool) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let args = match Args::try_parse_from(args) {
        Ok(a) => a,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            return code;
        }
    };

    init_tracing();

    let mut ext_extra_args = Vec::new();
    if let Some(dir) = &args.user_data_dir {
        ext_extra_args.push(format!("--user-data-dir={}", dir.display()));
    }

    let backend = if args.synthetic {
        ProducerBackend::Synthetic
    } else if let Some(bin) = args.chromium_bin.clone() {
        ProducerBackend::ExternalChromium(ChromiumLaunch {
            bin,
            extra_args: ext_extra_args,
        })
    } else if default_self_chromium {
        match std::env::current_exe() {
            Ok(bin) => {
                let mut extra = vec!["--browsish-chromium".to_owned()];
                extra.extend(ext_extra_args);
                ProducerBackend::ExternalChromium(ChromiumLaunch {
                    bin,
                    extra_args: extra,
                })
            }
            Err(err) => {
                tracing::error!(%err, "failed to resolve current_exe");
                return 1;
            }
        }
    } else {
        ProducerBackend::Synthetic
    };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");

    rt.block_on(run_server(args, backend))
}

/// C-ABI entrypoint invoked by Chromium's browser process (`browsish_main.cc`)
/// after `HeadlessBrowser` initializes. Starts the Axum/Tokio server on a
/// background thread backed by in-process `HeadlessWebContents` + Mojo `BrowsishBvsSink`.
///
/// # Safety
/// `argv` must contain `argc` valid NUL-terminated strings and `host` must be valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_start(
    argc: c_int,
    argv: *const *const c_char,
    host: *const BrowsishHostCallbacks,
) -> c_int {
    if host.is_null() {
        return 1;
    }
    let host = unsafe { *host };
    let args_vec = collect_c_args(argc, argv);
    let args = match Args::try_parse_from(args_vec) {
        Ok(a) => a,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            return code as c_int;
        }
    };

    init_tracing();

    let backend = ProducerBackend::InProcess(host);
    let spawn_res = std::thread::Builder::new()
        .name("browsish-server".to_owned())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("failed to build tokio runtime");
            let rc = rt.block_on(run_server(args, backend));
            if rc != 0 {
                (host.shutdown_browser)();
            }
        });

    match spawn_res {
        Ok(_) => 0,
        Err(err) => {
            tracing::error!(%err, "failed to spawn browsish-server thread");
            1
        }
    }
}

/// Called on Chromium's browser UI thread when a sandboxed renderer sends a BVS
/// v1 envelope over Mojo for `tab_id`. Non-blocking.
///
/// # Safety
/// `data` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_on_bvs_envelope(
    tab_id: u64,
    data: *const u8,
    len: usize,
) {
    if data.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { std::slice::from_raw_parts(data, len) };
    let handle = inproc_tab_handles().lock().unwrap().get(&tab_id).cloned();
    if let Some(handle) = handle {
        handle.push_bvs_envelope(slice);
    }
}

/// Called on Chromium's browser UI thread when in-process `DevToolsAgentHost`
/// delivers a JSON-RPC response or event for `tab_id`. Non-blocking.
///
/// # Safety
/// `json` must be valid UTF-8 bytes of length `len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_on_cdp_message(
    tab_id: u64,
    json: *const c_char,
    len: usize,
) {
    if json.is_null() || len == 0 {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(json.cast::<u8>(), len) };
    let Ok(txt) = std::str::from_utf8(bytes) else {
        return;
    };
    let handle = inproc_tab_handles().lock().unwrap().get(&tab_id).cloned();
    if let Some(handle) = handle {
        handle.push_cdp_message(txt);
    }
}

/// Called when Chromium closes a tab externally (e.g. `window.close()`).
#[unsafe(no_mangle)]
pub extern "C" fn browsish_inproc_on_tab_closed(tab_id: u64) {
    inproc_tab_handles().lock().unwrap().remove(&tab_id);
}

/// Standalone busybox C-ABI entrypoint (used for `--help`, `--synthetic`, `--chromium-bin`).
///
/// # Safety
/// `argv` must point to `argc` valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_server_main(argc: c_int, argv: *const *const c_char) -> c_int {
    let args = collect_c_args(argc, argv);
    run_from_args(args, true) as c_int
}

fn init_tracing() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();
}

async fn run_server(args: Args, backend: ProducerBackend) -> i32 {
    let (meta_notify_tx, mut meta_notify_rx) = mpsc::unbounded_channel::<()>();
    let (open_tab_tx, mut open_tab_rx) = mpsc::unbounded_channel::<(String, bool)>();
    let (tab_list_watch, _) = watch::channel(0u64);

    let watch_tx = tab_list_watch.clone();
    tokio::spawn(async move {
        while meta_notify_rx.recv().await.is_some() {
            while meta_notify_rx.try_recv().is_ok() {}
            let next = watch_tx.borrow().wrapping_add(1);
            let _ = watch_tx.send(next);
        }
    });

    let wt_listener = if let Some(wt_addr) = args.wt_listen {
        match wt::bind_webtransport(wt_addr, args.wt_cert, args.wt_key, &args.wt_sans).await {
            Ok(listener) => Some(listener),
            Err(err) => {
                tracing::error!(%wt_addr, %err, "failed to bind WebTransport endpoint");
                return 1;
            }
        }
    } else {
        None
    };

    let state = Arc::new(AppState {
        backend,
        start_url: args.start_url,
        tab_pool: Arc::new(Mutex::new(TabPool::default())),
        downloads: Arc::new(Mutex::new(HashMap::new())),
        meta_notify_tx,
        open_tab_tx,
        tab_list_watch,
        wt_info: wt_listener.as_ref().map(|l| l.info.clone()),
        active_clients: Arc::new(AtomicUsize::new(0)),
        last_activity_ms: Arc::new(AtomicU64::new(now_epoch_ms())),
    });

    // Handle Cmd+Click / middle-click / target=_blank / window.open() tab requests from Chromium tabs.
    let open_tab_state = Arc::clone(&state);
    tokio::spawn(async move {
        while let Some((raw_url, activate)) = open_tab_rx.recv().await {
            let target_url = normalize_url(&raw_url);
            let vp = open_tab_state.tab_pool.lock().unwrap().last_viewport;
            match open_tab_session(&open_tab_state, &target_url, vp.0, vp.1, vp.2).await {
                Ok((tab_id, session)) => {
                    {
                        let mut pool = open_tab_state.tab_pool.lock().unwrap();
                        pool.tabs.push(TabEntry { tab_id, session });
                        if activate || pool.active_tab_id == 0 {
                            pool.active_tab_id = tab_id;
                        }
                    }
                    tracing::info!(tab_id, %target_url, activate, "opened tab from page link/window.open");
                    open_tab_state.bump_tab_list();
                }
                Err(err) => {
                    tracing::warn!(%target_url, %err, "failed to open tab from page request");
                }
            }
        }
    });

    if let Some(listener) = wt_listener {
        let wt_state = Arc::clone(&state);
        tokio::spawn(async move {
            wt::serve_webtransport(listener, wt_state).await;
        });
    }

    match &state.backend {
        ProducerBackend::InProcess(_) => {
            tracing::info!(
                start_url = %state.start_url,
                "producer mode: in-process Chromium (sandboxed Mojo BVS + in-process DevTools, persistent multi-tab)"
            );
        }
        ProducerBackend::ExternalChromium(launch) => {
            tracing::info!(
                bin = %launch.bin.display(),
                self_exec = !launch.extra_args.is_empty(),
                start_url = %state.start_url,
                "producer mode: external patched Chromium (persistent multi-tab)"
            );
        }
        ProducerBackend::Synthetic => {
            tracing::info!("producer mode: synthetic BVS producer");
        }
    }

    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/api/activity", get(activity_handler))
        .route("/ws", get(ws_handler))
        .route("/api/wt-info", get(wt_info_handler))
        .route("/api/upload", post(upload_files_handler))
        .route("/api/downloads/{id}", get(download_file_handler))
        .route("/api/tabs", get(list_tabs).post(create_tab))
        .route("/api/tabs/{id}", delete(delete_tab))
        .route("/api/tabs/{id}/reference.png", get(tab_reference_png))
        .route("/api/reference.png", get(latest_reference_png))
        .route("/api/sessions/{id}/reference.png", get(session_reference_png))
        .route("/api/cdp/json", get(cdp_json_list))
        .route("/api/cdp/json/list", get(cdp_json_list))
        .route("/api/cdp/json/version", get(cdp_json_version))
        .route("/api/cdp", get(active_tab_cdp_ws))
        .route("/api/tabs/{id}/cdp", get(tab_cdp_ws))
        .route("/api/archive.mhtml", get(active_tab_archive_mhtml))
        .route("/api/tabs/{id}/archive.mhtml", get(tab_archive_mhtml))
        .route("/api/fonts", get(active_tab_fonts))
        .route("/api/tabs/{id}/fonts", get(tab_fonts))
        .with_state(state)
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(CorsLayer::permissive());

    if let Some(dir) = &args.client_dir {
        tracing::info!(path = %dir.display(), "serving web client assets from disk");
        app = app.fallback_service(ServeDir::new(dir));
    } else if !embedded_client::EMBEDDED_CLIENT.is_empty() {
        tracing::info!(
            files = embedded_client::EMBEDDED_CLIENT.len(),
            "serving embedded web client assets"
        );
        app = app.fallback(serve_embedded_client);
    } else {
        tracing::warn!(
            "no --client-dir specified and no embedded client/dist assets compiled in"
        );
    }

    let listener = match tokio::net::TcpListener::bind(args.listen).await {
        Ok(l) => l,
        Err(err) => {
            tracing::error!(addr = %args.listen, %err, "failed to bind listen address");
            return 1;
        }
    };
    tracing::info!(addr = %args.listen, "browsish-server listening");

    if let Err(err) = axum::serve(listener, app).await {
        tracing::error!(%err, "server error");
        return 1;
    }
    0
}

async fn activity_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let active_clients = state.active_clients.load(Ordering::Acquire);
    let last_activity_ms = state.last_activity_ms.load(Ordering::Relaxed);
    let now = now_epoch_ms();
    let idle_ms = now.saturating_sub(last_activity_ms);
    let body = json!({
        "active_clients": active_clients,
        "last_activity_ms": last_activity_ms,
        "idle_ms": idle_ms,
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

async fn wt_info_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let body = match &state.wt_info {
        Some(info) => json!({
            "enabled": true,
            "port": info.port,
            "certHashBase64": info.cert_hash_base64,
        }),
        None => json!({ "enabled": false }),
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

async fn upload_files_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "invalid JSON body" }).to_string(),
        );
    };
    let Some(backend_dom_node_id) = parsed.get("backend_dom_node_id").and_then(Value::as_u64)
    else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "missing backend_dom_node_id" }).to_string(),
        );
    };
    let tab_id = parsed
        .get("tab_id")
        .and_then(Value::as_u64)
        .map(|v| v as u32);
    let session = {
        let pool = state.tab_pool.lock().unwrap();
        tab_id
            .and_then(|id| pool.session_by_id(id))
            .or_else(|| pool.active_session().map(|(_, s)| s))
    };
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium tab" }).to_string(),
        );
    };

    let files_arr = parsed
        .get("files")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let upload_dir = std::env::temp_dir()
        .join("browsish-uploads")
        .join(format!("up-{unique:x}"));
    if let Err(err) = std::fs::create_dir_all(&upload_dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("mkdir failed: {err}") }).to_string(),
        );
    }

    let mut disk_paths = Vec::with_capacity(files_arr.len());
    for (idx, item) in files_arr.iter().enumerate() {
        let raw_name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("upload.bin");
        let safe_name: String = std::path::Path::new(raw_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("upload.bin")
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let final_name = if safe_name.is_empty() {
            format!("file-{idx}.bin")
        } else {
            safe_name
        };
        let b64 = item
            .get("data_base64")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else {
            return (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": format!("invalid base64 for {final_name}") }).to_string(),
            );
        };
        let path = upload_dir.join(&final_name);
        if let Err(err) = std::fs::write(&path, &bytes) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": format!("write failed: {err}") }).to_string(),
            );
        }
        disk_paths.push(path.to_string_lossy().into_owned());
    }

    match session
        .set_file_input_files(backend_dom_node_id as u32, disk_paths.clone())
        .await
    {
        Ok(()) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "attached": disk_paths.len() }).to_string(),
        ),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("DOM.setFileInputFiles failed: {err}") }).to_string(),
        ),
    }
}

async fn download_file_handler(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let entry = state.downloads.lock().unwrap().get(&id).cloned();
    let Some((path, filename)) = entry else {
        return (StatusCode::NOT_FOUND, "download not found").into_response();
    };
    let safe_filename: String = filename
        .chars()
        .filter(|c| !matches!(c, '"' | '\\' | '\r' | '\n'))
        .collect();
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    "application/octet-stream".to_owned(),
                ),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{safe_filename}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "download file missing").into_response(),
    }
}

async fn serve_embedded_client(uri: Uri) -> impl IntoResponse {
    let raw_path = uri.path().trim_start_matches('/');
    let rel_path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    if let Some((_, mime, bytes)) = embedded_client::EMBEDDED_CLIENT
        .iter()
        .find(|(path, _, _)| *path == rel_path)
    {
        let cache_control = if rel_path.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, *mime),
                (header::CACHE_CONTROL, cache_control),
            ],
            *bytes,
        )
            .into_response();
    }

    (StatusCode::NOT_FOUND, "not found").into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let requested_tab = params.get("tab").and_then(|v| v.parse::<u32>().ok());
    ws.on_upgrade(move |socket| handle_ws_socket(socket, state, requested_tab))
}

async fn list_tabs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (active_tab_id, items): (u32, Vec<Value>) = {
        let pool = state.tab_pool.lock().unwrap();
        let items = pool
            .tabs
            .iter()
            .map(|t| {
                let meta = t.session.meta_snapshot();
                json!({
                    "tab_id": t.tab_id,
                    "url": meta.url,
                    "title": meta.title,
                    "is_loading": meta.is_loading,
                    "favicon_url": meta.favicon_url,
                    "persistent": true,
                })
            })
            .collect();
        (pool.active_tab_id, items)
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "active_tab_id": active_tab_id, "tabs": items }).to_string(),
    )
}

async fn create_tab(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    if matches!(state.backend, ProducerBackend::Synthetic) {
        return (
            StatusCode::NOT_IMPLEMENTED,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "multi-tab API requires Chromium mode" }).to_string(),
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let raw_url = parsed
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let target_url = match raw_url {
        Some(u) => normalize_url(u),
        None => state.start_url.clone(),
    };
    let width = parsed
        .get("width")
        .and_then(Value::as_f64)
        .unwrap_or(1280.0) as f32;
    let height = parsed
        .get("height")
        .and_then(Value::as_f64)
        .unwrap_or(800.0) as f32;

    match open_tab_session(&state, &target_url, width, height, 1.0).await {
        Ok((tab_id, session)) => {
            {
                let mut pool = state.tab_pool.lock().unwrap();
                pool.tabs.push(TabEntry { tab_id, session });
                if pool.active_tab_id == 0 {
                    pool.active_tab_id = tab_id;
                }
            }
            state.bump_tab_list();
            (
                StatusCode::CREATED,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "tab_id": tab_id }).to_string(),
            )
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("failed to open tab: {err}") }).to_string(),
        ),
    }
}

async fn delete_tab(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let removed = {
        let mut pool = state.tab_pool.lock().unwrap();
        if let Some(pos) = pool.tabs.iter().position(|t| t.tab_id == id) {
            let entry = pool.tabs.remove(pos);
            if pool.active_tab_id == id {
                pool.active_tab_id = pool
                    .tabs
                    .get(pos.min(pool.tabs.len().saturating_sub(1)))
                    .map(|t| t.tab_id)
                    .unwrap_or(0);
            }
            Some(entry.session)
        } else {
            None
        }
    };
    if let Some(session) = removed {
        drop(session);
        state.bump_tab_list();
        (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "closed": id }).to_string(),
        )
    } else {
        (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "tab not found" }).to_string(),
        )
    }
}

async fn tab_reference_png(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.tab_pool.lock().unwrap().session_by_id(id);
    render_reference_png(session).await
}

async fn latest_reference_png(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let session = state
        .tab_pool
        .lock()
        .unwrap()
        .active_session()
        .map(|(_, s)| s);
    render_reference_png(session).await
}

async fn session_reference_png(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = {
        let pool = state.tab_pool.lock().unwrap();
        id.strip_prefix("tab-")
            .and_then(|n| n.parse::<u32>().ok())
            .and_then(|tab_id| pool.session_by_id(tab_id))
            .or_else(|| pool.active_session().map(|(_, s)| s))
    };
    render_reference_png(session).await
}

async fn render_reference_png(session: Option<Arc<ChromiumSession>>) -> impl IntoResponse {
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/plain")],
            b"no active Chromium session".to_vec(),
        );
    };
    match session.capture_reference_png().await {
        Ok(png) => (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], png),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            format!("reference capture failed: {err}").into_bytes(),
        ),
    }
}

fn cdp_ws_origin(headers: &HeaderMap) -> (String, String, String) {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_ascii_lowercase())
        .unwrap_or_else(|| "http".to_owned());
    let ws_scheme = if proto == "https" || proto == "wss" {
        "wss".to_owned()
    } else {
        "ws".to_owned()
    };
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_owned());
    let prefix = headers
        .get("x-forwarded-prefix")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .unwrap_or_default();
    (ws_scheme, host, prefix)
}

async fn cdp_json_list(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let (ws_scheme, host, prefix) = cdp_ws_origin(&headers);
    let items: Vec<Value> = {
        let pool = state.tab_pool.lock().unwrap();
        pool.tabs
            .iter()
            .map(|t| {
                let meta = t.session.meta_snapshot();
                let ws_path = format!("{host}{prefix}/api/tabs/{}/cdp", t.tab_id);
                let ws_url = format!("{ws_scheme}://{ws_path}");
                let devtools_param = if ws_scheme == "wss" { "wss" } else { "ws" };
                json!({
                    "description": "",
                    "devtoolsFrontendUrl": format!(
                        "devtools://devtools/bundled/inspector.html?{devtools_param}={ws_path}"
                    ),
                    "id": format!("tab-{}", t.tab_id),
                    "tab_id": t.tab_id,
                    "title": meta.title,
                    "type": "page",
                    "url": meta.url,
                    "webSocketDebuggerUrl": ws_url,
                })
            })
            .collect()
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        Value::Array(items).to_string(),
    )
}

async fn cdp_json_version(headers: HeaderMap) -> impl IntoResponse {
    let (ws_scheme, host, prefix) = cdp_ws_origin(&headers);
    let ws_url = format!("{ws_scheme}://{host}{prefix}/api/cdp");
    let body = json!({
        "Browser": "Browsish/1.0",
        "Protocol-Version": "1.3",
        "webSocketDebuggerUrl": ws_url,
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

async fn active_tab_cdp_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state
        .tab_pool
        .lock()
        .unwrap()
        .active_session()
        .map(|(_, s)| s);
    upgrade_cdp_ws(ws, state, session)
}

async fn tab_cdp_ws(
    AxumPath(id): AxumPath<u32>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.tab_pool.lock().unwrap().session_by_id(id);
    upgrade_cdp_ws(ws, state, session)
}

fn upgrade_cdp_ws(
    ws: WebSocketUpgrade,
    state: Arc<AppState>,
    session: Option<Arc<ChromiumSession>>,
) -> axum::response::Response {
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium session" }).to_string(),
        )
            .into_response();
    };
    ws.on_upgrade(move |socket| handle_cdp_ws_socket(socket, state, session))
        .into_response()
}

async fn handle_cdp_ws_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    session: Arc<ChromiumSession>,
) {
    let _active_guard = ActiveClientGuard::enter(Arc::clone(&state));
    let mut proxy = session.open_cdp_proxy();
    let (mut ws_tx, mut ws_rx) = socket.split();

    loop {
        tokio::select! {
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        state.touch_activity();
                        if let Err(err) = proxy.send_raw(&txt) {
                            let err_payload = json!({
                                "error": { "code": -32600, "message": err.to_string() }
                            }).to_string();
                            if ws_tx.send(Message::Text(err_payload.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        if ws_tx.send(Message::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Binary(_))) => {
                        // CDP is JSON-over-text.
                    }
                    Some(Err(_)) => break,
                }
            }
            outgoing = proxy.recv() => {
                match outgoing {
                    Some(raw) => {
                        if ws_tx.send(Message::Text(raw.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        }
    }
}

async fn active_tab_archive_mhtml(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let entry = state.tab_pool.lock().unwrap().active_session();
    render_archive_mhtml(entry).await
}

async fn tab_archive_mhtml(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let entry = state
        .tab_pool
        .lock()
        .unwrap()
        .session_by_id(id)
        .map(|s| (id, s));
    render_archive_mhtml(entry).await
}

async fn render_archive_mhtml(
    entry: Option<(u32, Arc<ChromiumSession>)>,
) -> axum::response::Response {
    let Some((tab_id, session)) = entry else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/plain")],
            b"no active Chromium session".to_vec(),
        )
            .into_response();
    };
    match session.capture_mhtml().await {
        Ok(mhtml) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    "multipart/related; type=\"text/html\"; charset=utf-8".to_owned(),
                ),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"tab-{tab_id}.mhtml\""),
                ),
            ],
            mhtml.into_bytes(),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            format!("MHTML capture failed: {err}").into_bytes(),
        )
            .into_response(),
    }
}

async fn active_tab_fonts(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let entry = state.tab_pool.lock().unwrap().active_session();
    render_tab_fonts(entry)
}

async fn tab_fonts(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let entry = state
        .tab_pool
        .lock()
        .unwrap()
        .session_by_id(id)
        .map(|s| (id, s));
    render_tab_fonts(entry)
}

fn render_tab_fonts(entry: Option<(u32, Arc<ChromiumSession>)>) -> axum::response::Response {
    let Some((tab_id, session)) = entry else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium session" }).to_string(),
        )
            .into_response();
    };
    let meta = session.meta_snapshot();
    let body = json!({
        "tab_id": tab_id,
        "url": meta.url,
        "title": meta.title,
        "fonts": session.font_diagnostics(),
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("://") || trimmed.starts_with("data:") || trimmed.starts_with("about:") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    }
}

async fn open_tab_session(
    state: &AppState,
    url: &str,
    viewport_w: f32,
    viewport_h: f32,
    dpr: f32,
) -> Result<(u32, Arc<ChromiumSession>), ChromiumError> {
    let tab_id = state.tab_pool.lock().unwrap().alloc_tab_id();
    match &state.backend {
        ProducerBackend::InProcess(host) => {
            let host = *host;
            let tab_id_u64 = u64::from(tab_id);
            let w = (viewport_w.round() as u32).max(320);
            let h = (viewport_h.round() as u32).max(240);

            let send_cdp_cb = host.send_cdp;
            let close_tab_cb = host.close_tab;

            let (session, handle) = ChromiumSession::from_in_process(
                url,
                Some(state.meta_notify_tx.clone()),
                Some(state.open_tab_tx.clone()),
                Some(Arc::clone(&state.downloads)),
                move |json_str| {
                    send_cdp_cb(tab_id_u64, json_str.as_ptr().cast::<c_char>(), json_str.len());
                },
                move || {
                    inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
                    close_tab_cb(tab_id_u64);
                },
            );

            // Register the handle BEFORE posting open_tab so incoming Mojo BVS frames
            // and DevTools events are routed immediately from the very first frame,
            // and post initial CDP setup AFTER open_tab so BrowserMainThread executes
            // OpenTabOnUIThread first.
            inproc_tab_handles()
                .lock()
                .unwrap()
                .insert(tab_id_u64, handle);
            (host.open_tab)(tab_id_u64, url.as_ptr().cast::<c_char>(), url.len(), w, h);
            session.initialize_in_process(viewport_w, viewport_h);

            Ok((tab_id, Arc::new(session)))
        }
        ProducerBackend::ExternalChromium(launch) => {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_micros();
            let tab_sess_id = format!("tab{tab_id}-{unique:x}");
            let session = ChromiumSession::spawn_with_args(
                &launch.bin,
                &launch.extra_args,
                &tab_sess_id,
                url,
                viewport_w,
                viewport_h,
                dpr,
                Some(state.meta_notify_tx.clone()),
                Some(state.open_tab_tx.clone()),
                Some(Arc::clone(&state.downloads)),
            )
            .await?;
            Ok((tab_id, Arc::new(session)))
        }
        ProducerBackend::Synthetic => Err(ChromiumError::Cdp(
            "cannot open Chromium tab in synthetic mode".into(),
        )),
    }
}

async fn handle_ws_socket(socket: WebSocket, state: Arc<AppState>, requested_tab: Option<u32>) {
    let session_id = format!(
        "sess-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, ?requested_tab, "client connected");

    let (mut ws_tx, mut ws_rx) = socket.split();
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(256);
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let sid_clone = session_id.clone();
    let driver_state = Arc::clone(&state);
    let driver = tokio::spawn(async move {
        drive_session_with_tab(
            &sid_clone,
            inbound_rx,
            outbound_tx,
            driver_state,
            requested_tab,
        )
        .await;
    });

    loop {
        tokio::select! {
            Some(frame) = outbound_rx.recv() => {
                if ws_tx.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
            }
            incoming = ws_rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => {
                        state.touch_activity();
                        if inbound_tx.send(data.to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    drop(inbound_tx);
    let _ = driver.await;
    tracing::info!(%session_id, "client disconnected");
}

/// Transport-agnostic BVS session driver shared by WebSocket (`/ws`) and WebTransport (HTTP/3 QUIC).
pub async fn drive_session(
    session_id: &str,
    inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<AppState>,
) {
    drive_session_with_tab(session_id, inbound_rx, outbound_tx, state, None).await;
}

async fn drive_session_with_tab(
    session_id: &str,
    inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<AppState>,
    requested_tab: Option<u32>,
) {
    let _active_guard = ActiveClientGuard::enter(Arc::clone(&state));
    match &state.backend {
        ProducerBackend::InProcess(_) | ProducerBackend::ExternalChromium(_) => {
            drive_chromium_session(
                session_id,
                state.start_url.clone(),
                inbound_rx,
                outbound_tx,
                state,
                requested_tab,
            )
            .await;
        }
        ProducerBackend::Synthetic => {
            drive_synthetic_session(session_id, inbound_rx, outbound_tx).await;
        }
    }
}

async fn drive_chromium_session(
    session_id: &str,
    start_url: String,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<AppState>,
    requested_tab: Option<u32>,
) {
    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if out_tx.send(encode_server_message(&hello_ack)).is_err() {
        return;
    }

    let known = Arc::new(Mutex::new(ClientKnownResources::default()));
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let mut last_tab_list_bytes: Vec<u8> = Vec::new();
    let mut active: Option<(u32, Arc<ChromiumSession>, u64)> = None;
    let mut viewport = (1280.0_f32, 800.0_f32, 1.0_f32);

    let send_tab_list = |state: &AppState,
                         out_tx: &mpsc::UnboundedSender<Vec<u8>>,
                         last: &mut Vec<u8>,
                         force: bool| {
        let msg = state.tab_pool.lock().unwrap().tab_list_message();
        let bytes = encode_server_message(&msg);
        if force || bytes != *last {
            *last = bytes.clone();
            let _ = out_tx.send(bytes);
        }
    };

    loop {
        tokio::select! {
            changed = tab_list_rx.changed() => {
                if changed.is_ok() && active.is_some() {
                    // If a foreground tab was opened externally (e.g. target=_blank / window.open),
                    // smoothly switch this client to the newly active tab.
                    let maybe_switch = {
                        let pool = state.tab_pool.lock().unwrap();
                        let cur_id = active.as_ref().map(|(id, _, _)| *id);
                        if cur_id != Some(pool.active_tab_id) {
                            pool.active_session()
                        } else {
                            None
                        }
                    };
                    if let Some((next_id, next_s)) = maybe_switch {
                        if let Some((_, prev, sub_id)) = active.take() {
                            prev.detach_if(sub_id);
                        }
                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, false);
                        next_s.handle_client_message(ClientMessage::ViewportResize {
                            viewport_w: viewport.0,
                            viewport_h: viewport.1,
                            dpr: viewport.2,
                        });
                        let sub_id = next_s.attach(out_tx.clone(), Arc::clone(&known));
                        active = Some((next_id, next_s, sub_id));
                    } else {
                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, false);
                    }
                }
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break;
                };
                match decode_client_message(&data) {
                    Ok(msg) => match msg {
                        ClientMessage::ClientHello { viewport_w, viewport_h, dpr, .. } => {
                            viewport = (viewport_w, viewport_h, dpr);
                            let existing = {
                                let mut pool = state.tab_pool.lock().unwrap();
                                pool.last_viewport = viewport;
                                if let Some(tid) = requested_tab
                                    && let Some(s) = pool.session_by_id(tid)
                                {
                                    pool.active_tab_id = tid;
                                    Some((tid, s))
                                } else {
                                    pool.active_session()
                                }
                            };
                            let (tab_id, session) = if let Some((tid, s)) = existing {
                                tracing::info!(%session_id, tab_id = tid, "reattaching to persistent Chromium tab pool");
                                s.handle_client_message(ClientMessage::ViewportResize {
                                    viewport_w,
                                    viewport_h,
                                    dpr,
                                });
                                (tid, s)
                            } else {
                                match open_tab_session(
                                    &state,
                                    &start_url,
                                    viewport_w,
                                    viewport_h,
                                    dpr,
                                ).await {
                                    Ok((tab_id, s)) => {
                                        let mut pool = state.tab_pool.lock().unwrap();
                                        pool.tabs.push(TabEntry { tab_id, session: Arc::clone(&s) });
                                        pool.active_tab_id = tab_id;
                                        drop(pool);
                                        state.bump_tab_list();
                                        (tab_id, s)
                                    }
                                    Err(err) => {
                                        tracing::error!(%session_id, %err, "failed to launch initial Chromium tab");
                                        break;
                                    }
                                }
                            };
                            if let Some((_, prev, sub_id)) = active.take() {
                                prev.detach_if(sub_id);
                            }
                            send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                            let sub_id = session.attach(out_tx.clone(), Arc::clone(&known));
                            active = Some((tab_id, session, sub_id));
                        }
                        ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                            viewport = (viewport_w, viewport_h, dpr);
                            state.tab_pool.lock().unwrap().last_viewport = viewport;
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message(ClientMessage::ViewportResize {
                                    viewport_w,
                                    viewport_h,
                                    dpr,
                                });
                            }
                        }
                        ClientMessage::TabCreate { url } => {
                            let target_url = if url.trim().is_empty() {
                                start_url.clone()
                            } else {
                                normalize_url(&url)
                            };
                            match open_tab_session(
                                &state,
                                &target_url,
                                viewport.0,
                                viewport.1,
                                viewport.2,
                            ).await {
                                Ok((tab_id, s)) => {
                                    if let Some((_, prev, sub_id)) = active.take() {
                                        prev.detach_if(sub_id);
                                    }
                                    {
                                        let mut pool = state.tab_pool.lock().unwrap();
                                        pool.tabs.push(TabEntry { tab_id, session: Arc::clone(&s) });
                                        pool.active_tab_id = tab_id;
                                    }
                                    state.bump_tab_list();
                                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                    let sub_id = s.attach(out_tx.clone(), Arc::clone(&known));
                                    active = Some((tab_id, s, sub_id));
                                }
                                Err(err) => {
                                    tracing::error!(%session_id, %err, "failed to create tab");
                                }
                            }
                        }
                        ClientMessage::TabSelect { tab_id } => {
                            let target = {
                                let mut pool = state.tab_pool.lock().unwrap();
                                let found = pool.session_by_id(tab_id);
                                if found.is_some() {
                                    pool.active_tab_id = tab_id;
                                }
                                found
                            };
                            if let Some(s) = target {
                                if let Some((_, prev, sub_id)) = active.take() {
                                    prev.detach_if(sub_id);
                                }
                                state.bump_tab_list();
                                send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                s.handle_client_message(ClientMessage::ViewportResize {
                                    viewport_w: viewport.0,
                                    viewport_h: viewport.1,
                                    dpr: viewport.2,
                                });
                                let sub_id = s.attach(out_tx.clone(), Arc::clone(&known));
                                active = Some((tab_id, s, sub_id));
                            }
                        }
                        ClientMessage::TabClose { tab_id } => {
                            let (removed, next_active, was_active) = {
                                let mut pool = state.tab_pool.lock().unwrap();
                                let was_active = pool.active_tab_id == tab_id;
                                if let Some(pos) = pool.tabs.iter().position(|t| t.tab_id == tab_id) {
                                    let removed = pool.tabs.remove(pos);
                                    if was_active {
                                        let next_choice = pool
                                            .tabs
                                            .get(pos.min(pool.tabs.len().saturating_sub(1)))
                                            .map(|t| (t.tab_id, Arc::clone(&t.session)));
                                        if let Some((next_id, next_session)) = next_choice {
                                            pool.active_tab_id = next_id;
                                            (Some(removed.session), Some((next_id, next_session)), true)
                                        } else {
                                            pool.active_tab_id = 0;
                                            (Some(removed.session), None, true)
                                        }
                                    } else {
                                        (Some(removed.session), None, false)
                                    }
                                } else {
                                    (None, None, false)
                                }
                            };

                            if let Some(closed_session) = removed {
                                if was_active {
                                    if let Some((_, prev, sub_id)) = active.take() {
                                        prev.detach_if(sub_id);
                                    }
                                    if let Some((next_id, next_s)) = next_active {
                                        state.bump_tab_list();
                                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                        next_s.handle_client_message(ClientMessage::ViewportResize {
                                            viewport_w: viewport.0,
                                            viewport_h: viewport.1,
                                            dpr: viewport.2,
                                        });
                                        let sub_id = next_s.attach(out_tx.clone(), Arc::clone(&known));
                                        active = Some((next_id, next_s, sub_id));
                                    } else if let Ok((new_id, fresh)) = open_tab_session(
                                        &state,
                                        &start_url,
                                        viewport.0,
                                        viewport.1,
                                        viewport.2,
                                    ).await {
                                        {
                                            let mut pool = state.tab_pool.lock().unwrap();
                                            pool.tabs.push(TabEntry { tab_id: new_id, session: Arc::clone(&fresh) });
                                            pool.active_tab_id = new_id;
                                        }
                                        state.bump_tab_list();
                                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                        let sub_id = fresh.attach(out_tx.clone(), Arc::clone(&known));
                                        active = Some((new_id, fresh, sub_id));
                                    }
                                } else {
                                    state.bump_tab_list();
                                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                }
                                drop(closed_session);
                            }
                        }
                        other => {
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message(other);
                            }
                        }
                    },
                    Err(err) => {
                        tracing::warn!(%session_id, %err, "invalid BVS client message");
                    }
                }
            }
        }
    }

    if let Some((_, s, sub_id)) = active.take() {
        s.detach_if(sub_id);
    }
}

fn send_batch_to_chan(
    out_tx: &mpsc::UnboundedSender<Vec<u8>>,
    cache: &mut ClientCache,
    msgs: Vec<ServerMessage>,
) -> bool {
    for msg in msgs {
        let bytes = encode_server_message(&msg);
        if !cache.should_send(&msg, &bytes) {
            continue;
        }
        if out_tx.send(bytes).is_err() {
            return false;
        }
    }
    true
}

async fn drive_synthetic_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::UnboundedSender<Vec<u8>>,
) {
    let mut cache = ClientCache::default();
    let mut producer = SyntheticProducer::new(1280.0, 800.0, 2.0);
    let mut initialized = false;

    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if !send_batch_to_chan(&out_tx, &mut cache, vec![hello_ack]) {
        return;
    }

    let mut tick_interval = tokio::time::interval(Duration::from_millis(100));
    tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = tick_interval.tick(), if initialized => {
                let batch = producer.tick();
                if !send_batch_to_chan(&out_tx, &mut cache, batch) {
                    break;
                }
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break;
                };
                match decode_client_message(&data) {
                    Ok(msg) => {
                        let out = match msg {
                            ClientMessage::ClientHello { viewport_w, viewport_h, dpr, client_name } => {
                                tracing::info!(%session_id, %client_name, viewport_w, viewport_h, dpr, "client hello");
                                producer = SyntheticProducer::new(viewport_w, viewport_h, dpr);
                                initialized = true;
                                let mut msgs = producer.initial_sync();
                                msgs.push(ServerMessage::TabList {
                                    active_tab_id: 1,
                                    tabs: vec![TabInfo {
                                        tab_id: 1,
                                        title: "browsish://demo".to_owned(),
                                        url: "browsish://demo".to_owned(),
                                        is_loading: false,
                                        favicon_url: String::new(),
                                    }],
                                });
                                msgs
                            }
                            ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                                producer.resize(viewport_w, viewport_h, dpr)
                            }
                            ClientMessage::Navigate { url } => producer.navigate(&url),
                            ClientMessage::PointerEvent { seq, kind, button, x, y, .. } => {
                                producer.handle_pointer(seq, kind, button, x, y)
                            }
                            ClientMessage::ScrollEvent { seq, scroll_id, delta_y, predicted_y, .. } => {
                                producer.handle_scroll(seq, scroll_id, delta_y, predicted_y)
                            }
                            ClientMessage::KeyEvent { seq, kind, key, text, .. } => {
                                producer.handle_key(seq, kind, &key, &text)
                            }
                            ClientMessage::NavAction { action } => producer.nav_action(action),
                            ClientMessage::ClipboardPaste { text } => {
                                producer.handle_key(0, bvs_proto::KeyKind::Down, "", &text)
                            }
                            ClientMessage::TabCreate { .. }
                            | ClientMessage::TabSelect { .. }
                            | ClientMessage::TabClose { .. }
                            | ClientMessage::A11yAction { .. }
                            | ClientMessage::FindInPage { .. }
                            | ClientMessage::SelectOption { .. }
                            | ClientMessage::ContextMenuRequest { .. } => Vec::new(),
                        };
                        if !send_batch_to_chan(&out_tx, &mut cache, out) {
                            break;
                        }
                    }
                    Err(err) => {
                        tracing::warn!(%session_id, %err, "invalid BVS client message");
                    }
                }
            }
        }
    }
}
