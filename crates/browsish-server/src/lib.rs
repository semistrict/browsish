use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, OsString, c_char, c_int};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::IntoResponse;
use axum::routing::{delete, get};
use bvs_producer_chromium::{ChromiumSession, InProcessTabHandle};
use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, ServerMessage, decode_client_message, encode_server_message,
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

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
    /// Address to listen on.
    #[arg(long, default_value = "127.0.0.1:4747")]
    listen: SocketAddr,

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

struct TabRecord {
    session: Arc<ChromiumSession>,
    persistent: bool,
}

#[derive(Clone)]
struct AppState {
    backend: ProducerBackend,
    start_url: String,
    next_tab_id: Arc<AtomicU64>,
    tabs: Arc<Mutex<HashMap<u64, TabRecord>>>,
    sessions: Arc<Mutex<HashMap<String, Arc<ChromiumSession>>>>,
    latest_session: Arc<Mutex<Option<String>>>,
}

/// Tracks which content-addressed resources a connected client already holds in cache.
#[derive(Default)]
struct ClientCache {
    fonts: HashSet<u64>,
    images: HashSet<u64>,
    /// Maps `display_list_id -> payload_hash` so mutable layers update in-place while identical ones skip.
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

    let backend = if args.synthetic {
        ProducerBackend::Synthetic
    } else if let Some(bin) = args.chromium_bin.clone() {
        ProducerBackend::ExternalChromium(ChromiumLaunch {
            bin,
            extra_args: Vec::new(),
        })
    } else if default_self_chromium {
        match std::env::current_exe() {
            Ok(bin) => ProducerBackend::ExternalChromium(ChromiumLaunch {
                bin,
                extra_args: vec!["--browsish-chromium".to_owned()],
            }),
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
    let bytes = unsafe { std::slice::from_raw_parts(json as *const u8, len) };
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
    let state = Arc::new(AppState {
        backend,
        start_url: args.start_url,
        next_tab_id: Arc::new(AtomicU64::new(1)),
        tabs: Arc::new(Mutex::new(HashMap::new())),
        sessions: Arc::new(Mutex::new(HashMap::new())),
        latest_session: Arc::new(Mutex::new(None)),
    });

    match &state.backend {
        ProducerBackend::InProcess(_) => {
            tracing::info!(
                start_url = %state.start_url,
                "producer mode: in-process Chromium (sandboxed Mojo BVS + in-process DevTools)"
            );
        }
        ProducerBackend::ExternalChromium(launch) => {
            tracing::info!(
                bin = %launch.bin.display(),
                self_exec = !launch.extra_args.is_empty(),
                start_url = %state.start_url,
                "producer mode: external patched Chromium"
            );
        }
        ProducerBackend::Synthetic => {
            tracing::info!("producer mode: synthetic BVS producer");
        }
    }

    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/ws", get(ws_handler))
        .route("/api/tabs", get(list_tabs).post(create_tab))
        .route("/api/tabs/{id}", delete(delete_tab))
        .route("/api/tabs/{id}/reference.png", get(tab_reference_png))
        .route("/api/reference.png", get(latest_reference_png))
        .route("/api/sessions/{id}/reference.png", get(session_reference_png))
        .with_state(state)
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

fn open_inproc_tab(
    state: &AppState,
    host: BrowsishHostCallbacks,
    url: &str,
    viewport_w: f32,
    viewport_h: f32,
    out_tx: Option<mpsc::Sender<Vec<u8>>>,
    persistent: bool,
) -> (u64, Arc<ChromiumSession>) {
    let tab_id = state.next_tab_id.fetch_add(1, Ordering::Relaxed);
    let w = (viewport_w.round() as u32).max(320);
    let h = (viewport_h.round() as u32).max(240);

    let send_cdp_cb = host.send_cdp;
    let close_tab_cb = host.close_tab;

    let (session, handle) = ChromiumSession::from_in_process(
        viewport_w,
        viewport_h,
        out_tx,
        move |json_str| {
            send_cdp_cb(tab_id, json_str.as_ptr() as *const c_char, json_str.len());
        },
        move || {
            inproc_tab_handles().lock().unwrap().remove(&tab_id);
            close_tab_cb(tab_id);
        },
    );

    // Register the handle BEFORE calling open_tab so incoming Mojo BVS frames
    // and DevTools events are routed immediately from the very first frame.
    inproc_tab_handles().lock().unwrap().insert(tab_id, handle);
    (host.open_tab)(tab_id, url.as_ptr() as *const c_char, url.len(), w, h);

    let session = Arc::new(session);
    state.tabs.lock().unwrap().insert(
        tab_id,
        TabRecord {
            session: Arc::clone(&session),
            persistent,
        },
    );
    (tab_id, session)
}

async fn list_tabs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let items: Vec<Value> = {
        let tabs = state.tabs.lock().unwrap();
        let mut ids: Vec<u64> = tabs.keys().copied().collect();
        ids.sort_unstable();
        ids.into_iter()
            .filter_map(|id| {
                let rec = tabs.get(&id)?;
                let meta = rec.session.meta_snapshot();
                Some(json!({
                    "tab_id": id,
                    "url": meta.url,
                    "title": meta.title,
                    "is_loading": meta.is_loading,
                    "persistent": rec.persistent,
                }))
            })
            .collect()
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "tabs": items }).to_string(),
    )
}

async fn create_tab(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let ProducerBackend::InProcess(host) = state.backend else {
        return (
            StatusCode::NOT_IMPLEMENTED,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "persistent multi-tab API requires in-process Chromium mode" })
                .to_string(),
        );
    };
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let url = parsed
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&state.start_url);
    let width = parsed
        .get("width")
        .and_then(Value::as_f64)
        .unwrap_or(1280.0) as f32;
    let height = parsed
        .get("height")
        .and_then(Value::as_f64)
        .unwrap_or(800.0) as f32;

    let (tab_id, session) = open_inproc_tab(&state, host, url, width, height, None, true);
    let sid = format!("tab-{tab_id}");
    state
        .sessions
        .lock()
        .unwrap()
        .insert(sid.clone(), session);
    *state.latest_session.lock().unwrap() = Some(sid);

    (
        StatusCode::CREATED,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "tab_id": tab_id }).to_string(),
    )
}

async fn delete_tab(
    AxumPath(id): AxumPath<u64>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let removed = state.tabs.lock().unwrap().remove(&id);
    let sid = format!("tab-{id}");
    state.sessions.lock().unwrap().remove(&sid);
    if removed.is_some() {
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
    AxumPath(id): AxumPath<u64>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state
        .tabs
        .lock()
        .unwrap()
        .get(&id)
        .map(|r| Arc::clone(&r.session));
    render_reference_png(session).await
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
    let requested_tab = params.get("tab").and_then(|v| v.parse::<u64>().ok());
    ws.on_upgrade(move |socket| handle_socket(socket, state, requested_tab))
}

async fn latest_reference_png(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let session = {
        let latest = state.latest_session.lock().unwrap().clone();
        let sessions = state.sessions.lock().unwrap();
        latest.and_then(|id| sessions.get(&id).cloned())
    };
    render_reference_png(session).await
}

async fn session_reference_png(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.sessions.lock().unwrap().get(&id).cloned();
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

async fn send_batch(
    tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    cache: &mut ClientCache,
    msgs: Vec<ServerMessage>,
) -> Result<(), axum::Error> {
    for msg in msgs {
        let bytes = encode_server_message(&msg);
        if !cache.should_send(&msg, &bytes) {
            continue;
        }
        tx.send(Message::Binary(bytes.into())).await?;
    }
    Ok(())
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>, requested_tab: Option<u64>) {
    let session_id = format!(
        "sess-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, ?requested_tab, "client connected");

    match state.backend.clone() {
        ProducerBackend::InProcess(host) => {
            handle_inproc_chromium_socket(
                socket,
                &session_id,
                host,
                requested_tab,
                Arc::clone(&state),
            )
            .await;
        }
        ProducerBackend::ExternalChromium(launch) => {
            handle_external_chromium_socket(
                socket,
                &session_id,
                launch,
                state.start_url.clone(),
                Arc::clone(&state),
            )
            .await;
        }
        ProducerBackend::Synthetic => {
            handle_synthetic_socket(socket, &session_id).await;
        }
    }

    tracing::info!(%session_id, "client disconnected");
}

async fn handle_inproc_chromium_socket(
    socket: WebSocket,
    session_id: &str,
    host: BrowsishHostCallbacks,
    requested_tab: Option<u64>,
    state: Arc<AppState>,
) {
    let (mut tx, mut rx) = socket.split();
    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if tx
        .send(Message::Binary(encode_server_message(&hello_ack).into()))
        .await
        .is_err()
    {
        return;
    }

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(256);
    let mut active_tab: Option<(u64, Arc<ChromiumSession>, bool)> = None;

    if let Some(tid) = requested_tab {
        let existing = state
            .tabs
            .lock()
            .unwrap()
            .get(&tid)
            .map(|r| (Arc::clone(&r.session), r.persistent));
        if let Some((sess, persistent)) = existing {
            sess.attach_output(out_tx.clone());
            active_tab = Some((tid, sess, persistent));
        }
    }

    loop {
        tokio::select! {
            Some(frame) = out_rx.recv() => {
                if tx.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
            }
            incoming = rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => match decode_client_message(&data) {
                        Ok(msg) => {
                            if active_tab.is_none()
                                && let ClientMessage::ClientHello { viewport_w, viewport_h, .. } = &msg
                            {
                                let (tid, sess) = open_inproc_tab(
                                    &state,
                                    host,
                                    &state.start_url,
                                    *viewport_w,
                                    *viewport_h,
                                    Some(out_tx.clone()),
                                    false,
                                );
                                state
                                    .sessions
                                    .lock()
                                    .unwrap()
                                    .insert(session_id.to_owned(), Arc::clone(&sess));
                                *state.latest_session.lock().unwrap() =
                                    Some(session_id.to_owned());
                                active_tab = Some((tid, sess, false));
                            } else if let Some((_, sess, _)) = &active_tab {
                                sess.handle_client_message(msg);
                            }
                        }
                        Err(err) => {
                            tracing::warn!(%session_id, %err, "invalid BVS client message");
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    if let Some((tid, sess, persistent)) = active_tab {
        if persistent {
            sess.detach_output();
        } else {
            state.tabs.lock().unwrap().remove(&tid);
        }
    }
    state.sessions.lock().unwrap().remove(session_id);
    let mut latest = state.latest_session.lock().unwrap();
    if latest.as_deref() == Some(session_id) {
        *latest = state.sessions.lock().unwrap().keys().next().cloned();
    }
}

async fn handle_external_chromium_socket(
    socket: WebSocket,
    session_id: &str,
    launch: ChromiumLaunch,
    start_url: String,
    state: Arc<AppState>,
) {
    let (mut tx, mut rx) = socket.split();
    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if tx
        .send(Message::Binary(encode_server_message(&hello_ack).into()))
        .await
        .is_err()
    {
        return;
    }

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(256);
    let mut session: Option<Arc<ChromiumSession>> = None;

    loop {
        tokio::select! {
            Some(frame) = out_rx.recv() => {
                if tx.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
            }
            incoming = rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => match decode_client_message(&data) {
                        Ok(msg) => {
                            if session.is_none()
                                && let ClientMessage::ClientHello { viewport_w, viewport_h, dpr, .. } = &msg
                            {
                                match ChromiumSession::spawn_with_args(
                                    &launch.bin,
                                    &launch.extra_args,
                                    session_id,
                                    &start_url,
                                    *viewport_w,
                                    *viewport_h,
                                    *dpr,
                                    out_tx.clone(),
                                ).await {
                                    Ok(s) => {
                                        let arc = Arc::new(s);
                                        state
                                            .sessions
                                            .lock()
                                            .unwrap()
                                            .insert(session_id.to_owned(), Arc::clone(&arc));
                                        *state.latest_session.lock().unwrap() =
                                            Some(session_id.to_owned());
                                        session = Some(arc);
                                    }
                                    Err(err) => {
                                        tracing::error!(%session_id, %err, "failed to launch Chromium session");
                                        break;
                                    }
                                }
                            } else if let Some(s) = &session {
                                s.handle_client_message(msg);
                            }
                        }
                        Err(err) => {
                            tracing::warn!(%session_id, %err, "invalid BVS client message");
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    state.sessions.lock().unwrap().remove(session_id);
    let mut latest = state.latest_session.lock().unwrap();
    if latest.as_deref() == Some(session_id) {
        *latest = state.sessions.lock().unwrap().keys().next().cloned();
    }
}

async fn handle_synthetic_socket(socket: WebSocket, session_id: &str) {
    let (mut tx, mut rx) = socket.split();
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
    if send_batch(&mut tx, &mut cache, vec![hello_ack])
        .await
        .is_err()
    {
        return;
    }

    let mut tick_interval = tokio::time::interval(Duration::from_millis(100));
    tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = tick_interval.tick(), if initialized => {
                let batch = producer.tick();
                if send_batch(&mut tx, &mut cache, batch).await.is_err() {
                    break;
                }
            }
            incoming = rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => match decode_client_message(&data) {
                        Ok(msg) => {
                            let out = match msg {
                                ClientMessage::ClientHello { viewport_w, viewport_h, dpr, client_name } => {
                                    tracing::info!(%session_id, %client_name, viewport_w, viewport_h, dpr, "client hello");
                                    producer = SyntheticProducer::new(viewport_w, viewport_h, dpr);
                                    initialized = true;
                                    producer.initial_sync()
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
                            };
                            if send_batch(&mut tx, &mut cache, out).await.is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            tracing::warn!(%session_id, %err, "invalid BVS client message");
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
}
