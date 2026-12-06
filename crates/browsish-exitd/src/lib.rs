pub mod bridge;
pub mod netstack;
#[cfg(target_os = "linux")]
pub mod tun_linux;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use bvs_proto::exit_tunnel::{ExitMsg, decode_exit_msg, encode_exit_msg};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::{Mutex, RwLock, mpsc, watch};
use tracing::{debug, info, warn};

use crate::bridge::{BridgeState, BridgeStatusJson, handle_bridge_ws_session};
use crate::netstack::{TunnelCounters, run_netstack_loop};

const DAEMON_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitNodeStatusJson {
    pub connected: bool,
    pub tun_ready: bool,
    pub client_name: Option<String>,
    pub allow_lan: bool,
    pub active_tcp: usize,
    pub active_udp: usize,
    pub bytes_up: u64,
    pub bytes_down: u64,
    pub rtt_ms: Option<u64>,
    pub connected_since_ms: Option<u64>,
}

#[derive(Debug, Default)]
struct ActiveSessionMeta {
    connected: bool,
    client_name: Option<String>,
    allow_lan: bool,
    rtt_ms: Option<u64>,
    connected_since_ms: Option<u64>,
    counters: Arc<TunnelCounters>,
}

pub struct ExitdState {
    #[cfg(target_os = "linux")]
    tun: Option<Arc<tun_linux::LinuxTunDevice>>,
    /// Serializes active exit-node sessions so an outgoing session's RouteGuard
    /// always finishes dropping before a new session activates routing.
    session_lock: Mutex<()>,
    /// Cancels whichever session is currently holding `session_lock`.
    cancel_current: Mutex<Option<watch::Sender<bool>>>,
    meta: RwLock<ActiveSessionMeta>,
    /// Optional injected packet channel hook for unit/integration tests without root TUN.
    test_tun_hook: Mutex<Option<TestTunFactory>>,
    /// Device bridge state (WebAuthn + Native Messaging multiplexing).
    pub bridge: Arc<BridgeState>,
}

pub type TestTunFactory = Box<
    dyn Fn() -> (mpsc::Receiver<Vec<u8>>, mpsc::Sender<Vec<u8>>) + Send + Sync + 'static,
>;

impl ExitdState {
    pub fn new(_tun_name: &str, _chrome_uid: u32) -> Arc<Self> {
        #[cfg(target_os = "linux")]
        let tun = match tun_linux::LinuxTunDevice::open(_tun_name, _chrome_uid) {
            Ok(dev) => Some(Arc::new(dev)),
            Err(err) => {
                warn!(?err, "failed to open /dev/net/tun; exit daemon running without kernel TUN");
                None
            }
        };

        Arc::new(Self {
            #[cfg(target_os = "linux")]
            tun,
            session_lock: Mutex::new(()),
            cancel_current: Mutex::new(None),
            meta: RwLock::new(ActiveSessionMeta::default()),
            test_tun_hook: Mutex::new(None),
            bridge: Arc::new(BridgeState::new()),
        })
    }

    pub fn new_with_test_tun(factory: TestTunFactory) -> Arc<Self> {
        Arc::new(Self {
            #[cfg(target_os = "linux")]
            tun: None,
            session_lock: Mutex::new(()),
            cancel_current: Mutex::new(None),
            meta: RwLock::new(ActiveSessionMeta::default()),
            test_tun_hook: Mutex::new(Some(factory)),
            bridge: Arc::new(BridgeState::new()),
        })
    }

    pub fn tun_ready(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            self.tun.is_some()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub async fn status(&self) -> ExitNodeStatusJson {
        let meta = self.meta.read().await;
        let test_ready = self.test_tun_hook.lock().await.is_some();
        ExitNodeStatusJson {
            connected: meta.connected,
            tun_ready: self.tun_ready() || test_ready,
            client_name: meta.client_name.clone(),
            allow_lan: meta.allow_lan,
            active_tcp: meta.counters.active_tcp.load(Ordering::Relaxed),
            active_udp: meta.counters.active_udp.load(Ordering::Relaxed),
            bytes_up: meta.counters.bytes_up.load(Ordering::Relaxed),
            bytes_down: meta.counters.bytes_down.load(Ordering::Relaxed),
            rtt_ms: meta.rtt_ms,
            connected_since_ms: meta.connected_since_ms,
        }
    }

    pub async fn shutdown_active(&self) {
        self.bridge.shutdown_active().await;
        if let Some(tx) = self.cancel_current.lock().await.take() {
            let _ = tx.send(true);
        }
        // Wait until active session exits and drops RouteGuard.
        let _guard = self.session_lock.lock().await;
        #[cfg(target_os = "linux")]
        tun_linux::disable_chrome_exit_route();
    }
}

pub fn build_router(state: Arc<ExitdState>) -> Router {
    Router::new()
        .route("/status", get(handle_status))
        .route("/healthz", get(|| async { "ok" }))
        .route("/ws", get(handle_ws_upgrade))
        .route("/bridge/status", get(handle_bridge_status))
        .route("/bridge/ws", get(handle_bridge_ws_upgrade))
        .with_state(state)
}

async fn handle_status(State(state): State<Arc<ExitdState>>) -> Json<ExitNodeStatusJson> {
    Json(state.status().await)
}

async fn handle_bridge_status(State(state): State<Arc<ExitdState>>) -> Json<BridgeStatusJson> {
    Json(state.bridge.status().await)
}

async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<ExitdState>>,
) -> impl IntoResponse {
    ws.max_message_size(4 * 1024 * 1024)
        .on_upgrade(move |socket| handle_ws_session(socket, state))
}

async fn handle_bridge_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<ExitdState>>,
) -> impl IntoResponse {
    ws.max_message_size(4 * 1024 * 1024)
        .on_upgrade(move |socket| handle_bridge_ws_session(socket, Arc::clone(&state.bridge)))
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn handle_ws_session(socket: WebSocket, state: Arc<ExitdState>) {
    // Supersede any previous active client cleanly before taking session_lock.
    {
        if let Some(prev) = state.cancel_current.lock().await.take() {
            info!("superseding previous exit-node session");
            let _ = prev.send(true);
        }
    }

    let _session_guard = state.session_lock.lock().await;
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    *state.cancel_current.lock().await = Some(cancel_tx.clone());

    let (mut ws_sink, mut ws_stream) = socket.split();

    // Wait up to 10s for initial Hello from the desktop app.
    let hello = tokio::select! {
        _ = cancel_rx.changed() => return,
        res = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(Ok(frame)) = ws_stream.next().await {
                if let Message::Binary(bytes) = frame {
                    if let Ok(ExitMsg::Hello { client_name, allow_lan }) = decode_exit_msg(&bytes) {
                        return Some((client_name, allow_lan));
                    }
                }
            }
            None
        }) => match res {
            Ok(Some(h)) => h,
            _ => {
                debug!("exit-node client closed before Hello");
                return;
            }
        }
    };

    let (client_name, allow_lan) = hello;
    let test_channels = state
        .test_tun_hook
        .lock()
        .await
        .as_ref()
        .map(|factory| factory());
    let tun_ready = state.tun_ready() || test_channels.is_some();

    let ack = encode_exit_msg(&ExitMsg::HelloAck {
        tun_ready,
        daemon_version: DAEMON_VERSION.to_owned(),
    });
    if ws_sink.send(Message::Binary(ack.into())).await.is_err() {
        return;
    }

    let counters = Arc::new(TunnelCounters::default());
    {
        let mut meta = state.meta.write().await;
        meta.connected = true;
        meta.client_name = Some(client_name.clone());
        meta.allow_lan = allow_lan;
        meta.rtt_ms = None;
        meta.connected_since_ms = Some(now_unix_ms());
        meta.counters = Arc::clone(&counters);
    }

    info!(client_name = %client_name, allow_lan, tun_ready, "desktop exit-node session active");

    // Set up packet channels & activate Linux Chrome policy routing (RAII RouteGuard).
    #[cfg(target_os = "linux")]
    let mut _route_guard: Option<tun_linux::RouteGuard> = None;

    let (ws_in_tx, ws_in_rx) = mpsc::channel::<ExitMsg>(1024);
    let (ws_out_tx, mut ws_out_rx) = mpsc::channel::<ExitMsg>(1024);

    let netstack_handle = if let Some((tun_in_rx, tun_out_tx)) = test_channels {
        let c = Arc::clone(&counters);
        let cancel_loop = cancel_rx.clone();
        Some(tokio::spawn(run_netstack_loop(
            tun_in_rx,
            tun_out_tx,
            ws_in_rx,
            ws_out_tx.clone(),
            c,
            cancel_loop,
        )))
    } else {
        #[cfg(target_os = "linux")]
        {
            if let Some(tun) = &state.tun {
                let (tun_in_tx, tun_in_rx) = mpsc::channel::<Vec<u8>>(1024);
                let (tun_out_tx, tun_out_rx) = mpsc::channel::<Vec<u8>>(1024);
                tun.spawn_pumps(tun_in_tx, tun_out_rx, cancel_rx.clone());
                match tun_linux::RouteGuard::activate(tun.chrome_uid()) {
                    Ok(g) => _route_guard = Some(g),
                    Err(err) => {
                        warn!(?err, "failed to activate Chrome exit-node policy route");
                    }
                }
                let c = Arc::clone(&counters);
                let cancel_loop = cancel_rx.clone();
                Some(tokio::spawn(run_netstack_loop(
                    tun_in_rx,
                    tun_out_tx,
                    ws_in_rx,
                    ws_out_tx.clone(),
                    c,
                    cancel_loop,
                )))
            } else {
                None
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
    };

    // Send an immediate initial ping so RTT populates right away, then ping every 5s
    // and drop silently dead sockets within 15s so Chrome never stalls.
    let initial_ping = encode_exit_msg(&ExitMsg::Ping {
        timestamp_ms: now_unix_ms(),
    });
    let _ = ws_sink.send(Message::Binary(initial_ping.into())).await;

    let mut ping_interval = tokio::time::interval(Duration::from_secs(5));
    ping_interval.tick().await;
    let mut last_pong_at = tokio::time::Instant::now();

    loop {
        tokio::select! {
            biased;
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    break;
                }
            }
            _ = ping_interval.tick() => {
                if last_pong_at.elapsed() > Duration::from_secs(15) {
                    warn!(client_name = %client_name, "exit-node heartbeat timed out; disconnecting");
                    break;
                }
                let ping = encode_exit_msg(&ExitMsg::Ping { timestamp_ms: now_unix_ms() });
                if ws_sink.send(Message::Binary(ping.into())).await.is_err() {
                    break;
                }
            }
            maybe_out = ws_out_rx.recv() => {
                let Some(msg) = maybe_out else { break; };
                let bytes = encode_exit_msg(&msg);
                if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                    break;
                }
            }
            maybe_in = ws_stream.next() => {
                let Some(frame_res) = maybe_in else { break; };
                match frame_res {
                    Ok(Message::Binary(bytes)) => {
                        last_pong_at = tokio::time::Instant::now();
                        match decode_exit_msg(&bytes) {
                            Ok(ExitMsg::Ping { timestamp_ms }) => {
                                let pong = encode_exit_msg(&ExitMsg::Pong { timestamp_ms });
                                if ws_sink.send(Message::Binary(pong.into())).await.is_err() {
                                    break;
                                }
                            }
                            Ok(ExitMsg::Pong { timestamp_ms }) => {
                                let now = now_unix_ms();
                                if now >= timestamp_ms {
                                    state.meta.write().await.rtt_ms = Some(now - timestamp_ms);
                                }
                            }
                            Ok(ExitMsg::Hello { client_name: new_name, allow_lan: new_lan }) => {
                                let mut meta = state.meta.write().await;
                                meta.client_name = Some(new_name);
                                meta.allow_lan = new_lan;
                            }
                            Ok(other) => {
                                if ws_in_tx.send(other).await.is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                debug!(?err, "ignoring malformed exit-node frame");
                            }
                        }
                    }
                    Ok(Message::Ping(p)) => {
                        last_pong_at = tokio::time::Instant::now();
                        if ws_sink.send(Message::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Ok(Message::Pong(_)) => {
                        last_pong_at = tokio::time::Instant::now();
                    }
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(Message::Text(_)) => {}
                }
            }
        }
    }

    let _ = cancel_tx.send(true);
    if let Some(h) = netstack_handle {
        let _ = h.await;
    }
    let _ = ws_sink.send(Message::Close(None)).await;

    #[cfg(target_os = "linux")]
    drop(_route_guard);

    {
        let mut meta = state.meta.write().await;
        meta.connected = false;
        meta.client_name = None;
        meta.allow_lan = false;
        meta.rtt_ms = None;
        meta.connected_since_ms = None;
        meta.counters = Arc::new(TunnelCounters::default());
    }
    info!(client_name = %client_name, "desktop exit-node session closed; Chrome back on direct route");
}
