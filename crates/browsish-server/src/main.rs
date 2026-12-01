mod wt;

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use bvs_producer_chromium::{ChromiumSession, ClientKnownResources};
use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, ServerMessage, TabInfo, decode_client_message, encode_server_message,
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;
use wt::WtInfo;

#[derive(Debug, Parser)]
#[command(name = "browsish-server", about = "browsish BVS vector-stream session server")]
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

    /// Optional directory containing built web client assets (e.g. client/dist).
    #[arg(long)]
    client_dir: Option<PathBuf>,

    /// Path to patched `headless_shell` binary (when omitted, runs the synthetic BVS producer).
    #[arg(long)]
    chromium_bin: Option<PathBuf>,

    /// Initial URL opened when launching Chromium.
    #[arg(long, default_value = "https://news.ycombinator.com")]
    start_url: String,
}

struct TabEntry {
    tab_id: u32,
    session: Arc<ChromiumSession>,
}

struct TabPool {
    tabs: Vec<TabEntry>,
    active_tab_id: u32,
    next_tab_id: u32,
}

impl Default for TabPool {
    fn default() -> Self {
        Self {
            tabs: Vec::new(),
            active_tab_id: 0,
            next_tab_id: 1,
        }
    }
}

impl TabPool {
    fn active_session(&self) -> Option<Arc<ChromiumSession>> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == self.active_tab_id)
            .or_else(|| self.tabs.first())
            .map(|t| Arc::clone(&t.session))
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
                    let (title, url, is_loading) = t.session.tab_summary();
                    TabInfo {
                        tab_id: t.tab_id,
                        title,
                        url,
                        is_loading,
                    }
                })
                .collect(),
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    chromium_bin: Option<PathBuf>,
    start_url: String,
    tab_pool: Arc<Mutex<TabPool>>,
    meta_notify_tx: mpsc::UnboundedSender<()>,
    tab_list_watch: watch::Sender<u64>,
    wt_info: Option<WtInfo>,
}

impl AppState {
    fn bump_tab_list(&self) {
        let next = self.tab_list_watch.borrow().wrapping_add(1);
        let _ = self.tab_list_watch.send(next);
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

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let args = Args::parse();
    let (meta_notify_tx, mut meta_notify_rx) = mpsc::unbounded_channel::<()>();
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
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    let state = Arc::new(AppState {
        chromium_bin: args.chromium_bin,
        start_url: args.start_url,
        tab_pool: Arc::new(Mutex::new(TabPool::default())),
        meta_notify_tx,
        tab_list_watch,
        wt_info: wt_listener.as_ref().map(|l| l.info.clone()),
    });

    if let Some(listener) = wt_listener {
        let wt_state = Arc::clone(&state);
        tokio::spawn(async move {
            wt::serve_webtransport(listener, wt_state).await;
        });
    }

    if let Some(bin) = &state.chromium_bin {
        tracing::info!(bin = %bin.display(), start_url = %state.start_url, "producer mode: patched Chromium (persistent multi-tab)");
    } else {
        tracing::info!("producer mode: synthetic BVS producer");
    }

    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/ws", get(ws_handler))
        .route("/api/wt-info", get(wt_info_handler))
        .route("/api/reference.png", get(latest_reference_png))
        .route("/api/sessions/{id}/reference.png", get(session_reference_png))
        .with_state(state)
        .layer(CorsLayer::permissive());

    if let Some(dir) = &args.client_dir {
        tracing::info!(path = %dir.display(), "serving web client assets");
        app = app.fallback_service(ServeDir::new(dir));
    }

    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .expect("failed to bind listen address");
    tracing::info!(addr = %args.listen, "browsish-server listening");

    axum::serve(listener, app).await.expect("server error");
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

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_socket(socket, state))
}

async fn latest_reference_png(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let session = state.tab_pool.lock().unwrap().active_session();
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
            .or_else(|| pool.active_session())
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

fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("://") || trimmed.starts_with("data:") || trimmed.starts_with("about:") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    }
}

async fn spawn_tab_session(
    state: &AppState,
    chromium_bin: &std::path::Path,
    url: &str,
    viewport_w: f32,
    viewport_h: f32,
    dpr: f32,
) -> Result<(u32, Arc<ChromiumSession>), bvs_producer_chromium::ChromiumError> {
    let tab_id = state.tab_pool.lock().unwrap().alloc_tab_id();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros();
    let tab_sess_id = format!("tab{tab_id}-{unique:x}");
    let session = ChromiumSession::spawn(
        chromium_bin,
        &tab_sess_id,
        url,
        viewport_w,
        viewport_h,
        dpr,
        Some(state.meta_notify_tx.clone()),
    )
    .await?;
    Ok((tab_id, Arc::new(session)))
}

async fn handle_ws_socket(socket: WebSocket, state: Arc<AppState>) {
    let session_id = format!(
        "sess-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, "client connected");

    let (mut ws_tx, mut ws_rx) = socket.split();
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(256);
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let sid_clone = session_id.clone();
    let driver = tokio::spawn(async move {
        drive_session(&sid_clone, inbound_rx, outbound_tx, state).await;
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
    if let Some(chromium_bin) = state.chromium_bin.clone() {
        drive_chromium_session(
            session_id,
            chromium_bin,
            state.start_url.clone(),
            inbound_rx,
            outbound_tx,
            state,
        )
        .await;
    } else {
        drive_synthetic_session(session_id, inbound_rx, outbound_tx).await;
    }
}

async fn drive_chromium_session(
    session_id: &str,
    chromium_bin: PathBuf,
    start_url: String,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::UnboundedSender<Vec<u8>>,
    state: Arc<AppState>,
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
    let mut active: Option<(Arc<ChromiumSession>, u64)> = None;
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
                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, false);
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
                            let existing = state.tab_pool.lock().unwrap().active_session();
                            let session = if let Some(s) = existing {
                                tracing::info!(%session_id, "reattaching to persistent Chromium tab pool");
                                s.handle_client_message(ClientMessage::ViewportResize {
                                    viewport_w,
                                    viewport_h,
                                    dpr,
                                });
                                s
                            } else {
                                match spawn_tab_session(
                                    &state,
                                    &chromium_bin,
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
                                        s
                                    }
                                    Err(err) => {
                                        tracing::error!(%session_id, %err, "failed to launch initial Chromium tab");
                                        break;
                                    }
                                }
                            };
                            if let Some((prev, sub_id)) = active.take() {
                                prev.detach_if(sub_id);
                            }
                            let sub_id = session.attach(out_tx.clone(), Arc::clone(&known));
                            active = Some((session, sub_id));
                            send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                        }
                        ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                            viewport = (viewport_w, viewport_h, dpr);
                            if let Some((s, _)) = &active {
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
                            match spawn_tab_session(
                                &state,
                                &chromium_bin,
                                &target_url,
                                viewport.0,
                                viewport.1,
                                viewport.2,
                            ).await {
                                Ok((tab_id, s)) => {
                                    if let Some((prev, sub_id)) = active.take() {
                                        prev.detach_if(sub_id);
                                    }
                                    {
                                        let mut pool = state.tab_pool.lock().unwrap();
                                        pool.tabs.push(TabEntry { tab_id, session: Arc::clone(&s) });
                                        pool.active_tab_id = tab_id;
                                    }
                                    let sub_id = s.attach(out_tx.clone(), Arc::clone(&known));
                                    active = Some((s, sub_id));
                                    state.bump_tab_list();
                                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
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
                                if let Some((prev, sub_id)) = active.take() {
                                    prev.detach_if(sub_id);
                                }
                                s.handle_client_message(ClientMessage::ViewportResize {
                                    viewport_w: viewport.0,
                                    viewport_h: viewport.1,
                                    dpr: viewport.2,
                                });
                                let sub_id = s.attach(out_tx.clone(), Arc::clone(&known));
                                active = Some((s, sub_id));
                                state.bump_tab_list();
                                send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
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
                                            (Some(removed.session), Some(next_session), true)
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
                                    if let Some((prev, sub_id)) = active.take() {
                                        prev.detach_if(sub_id);
                                    }
                                    if let Some(next_s) = next_active {
                                        next_s.handle_client_message(ClientMessage::ViewportResize {
                                            viewport_w: viewport.0,
                                            viewport_h: viewport.1,
                                            dpr: viewport.2,
                                        });
                                        let sub_id = next_s.attach(out_tx.clone(), Arc::clone(&known));
                                        active = Some((next_s, sub_id));
                                    } else if let Ok((new_id, fresh)) = spawn_tab_session(
                                        &state,
                                        &chromium_bin,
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
                                        let sub_id = fresh.attach(out_tx.clone(), Arc::clone(&known));
                                        active = Some((fresh, sub_id));
                                    }
                                }
                                drop(closed_session);
                                state.bump_tab_list();
                                send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                            }
                        }
                        other => {
                            if let Some((s, _)) = &active {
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

    if let Some((s, sub_id)) = active.take() {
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
                            | ClientMessage::A11yAction { .. } => Vec::new(),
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
