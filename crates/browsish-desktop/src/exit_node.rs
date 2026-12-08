use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bvs_proto::exit_tunnel::{
    ExitMsg, RST_BLOCKED_LAN, RST_CONN_REFUSED, RST_GENERIC, RST_TIMEOUT, decode_exit_msg,
    encode_exit_msg, is_private_or_loopback_ip,
};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, USER_AGENT};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tracing::{debug, info, warn};

const EXIT_USER_AGENT: &str = "Browsish/0.1 (macOS)";
const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
const UDP_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ExitNodeState {
    #[default]
    Off,
    Connecting,
    Active,
    Error(String),
}

#[derive(Debug, Clone, Default)]
pub struct ExitNodeSnapshot {
    pub state: ExitNodeState,
    pub target_ws_url: Option<String>,
    pub tun_ready: bool,
    pub allow_lan: bool,
    pub rtt_ms: Option<u64>,
    pub active_tcp: usize,
    pub active_udp: usize,
    pub bytes_up: u64,
    pub bytes_down: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitNodeConfig {
    /// Full WebSocket URL (e.g. `wss://host/i/<rw-tok>/_browsish/exit-node/ws`), or `None` when disabled.
    pub target_ws_url: Option<String>,
    pub allow_lan: bool,
}

/// Controller for the unprivileged native macOS exit-node tunnel client.
/// Opens real OS kernel TCP and UDP sockets directly from the user's Mac so
/// remote Browsish Chrome containers can browse through the user's local IP.
pub struct ExitNodeHandle {
    config_tx: watch::Sender<ExitNodeConfig>,
    snapshot: Arc<Mutex<ExitNodeSnapshot>>,
    _runtime_thread: Option<std::thread::JoinHandle<()>>,
}

impl ExitNodeHandle {
    pub fn spawn(wake_ui: Arc<dyn Fn() + Send + Sync>) -> Self {
        let initial = ExitNodeConfig {
            target_ws_url: None,
            allow_lan: false,
        };
        let (config_tx, config_rx) = watch::channel(initial);
        let snapshot = Arc::new(Mutex::new(ExitNodeSnapshot::default()));
        let snap_clone = Arc::clone(&snapshot);

        let handle = std::thread::Builder::new()
            .name("browsish-exit-node".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("exit-node tokio runtime");
                rt.block_on(run_exit_supervisor(config_rx, snap_clone, wake_ui));
            })
            .expect("spawn exit-node thread");

        Self {
            config_tx,
            snapshot,
            _runtime_thread: Some(handle),
        }
    }

    /// Update the desired exit-node target and LAN policy. Passing `None`
    /// immediately closes any active tunnel so the container returns to direct egress.
    pub fn configure(&self, target_ws_url: Option<String>, allow_lan: bool) {
        let next = ExitNodeConfig {
            target_ws_url,
            allow_lan,
        };
        if *self.config_tx.borrow() != next {
            let _ = self.config_tx.send(next);
        }
    }

    pub fn snapshot(&self) -> ExitNodeSnapshot {
        self.snapshot.lock().unwrap().clone()
    }
}

impl Drop for ExitNodeHandle {
    fn drop(&mut self) {
        let _ = self.config_tx.send(ExitNodeConfig {
            target_ws_url: None,
            allow_lan: false,
        });
    }
}

/// Convert a browser instance's base URL (e.g. `https://host/i/rw.xxx/`) into its
/// exit-node WebSocket URL (`wss://host/i/rw.xxx/_browsish/exit-node/ws`).
pub fn exit_node_ws_url_for_base(base_url: &str) -> Option<String> {
    let mut url = url::Url::parse(base_url).ok()?;
    let ws_scheme = match url.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" => "ws",
        _ => return None,
    };
    url.set_scheme(ws_scheme).ok()?;
    let mut path = url.path().to_owned();
    if !path.ends_with('/') {
        path.push('/');
    }
    path.push_str("_browsish/exit-node/ws");
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn local_client_name() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("scutil")
                .args(["--get", "LocalHostName"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "This Mac".to_owned())
}

fn update_snapshot(
    snapshot: &Arc<Mutex<ExitNodeSnapshot>>,
    wake_ui: &Arc<dyn Fn() + Send + Sync>,
    f: impl FnOnce(&mut ExitNodeSnapshot),
) {
    {
        let mut guard = snapshot.lock().unwrap();
        f(&mut guard);
    }
    wake_ui();
}

async fn run_exit_supervisor(
    mut config_rx: watch::Receiver<ExitNodeConfig>,
    snapshot: Arc<Mutex<ExitNodeSnapshot>>,
    wake_ui: Arc<dyn Fn() + Send + Sync>,
) {
    let client_name = local_client_name();
    let mut backoff = Duration::from_secs(1);

    loop {
        let cfg = config_rx.borrow_and_update().clone();
        let Some(ws_url) = cfg.target_ws_url.clone() else {
            backoff = Duration::from_secs(1);
            update_snapshot(&snapshot, &wake_ui, |s| {
                *s = ExitNodeSnapshot {
                    state: ExitNodeState::Off,
                    allow_lan: cfg.allow_lan,
                    ..Default::default()
                };
            });
            if config_rx.changed().await.is_err() {
                return;
            }
            continue;
        };

        update_snapshot(&snapshot, &wake_ui, |s| {
            s.state = ExitNodeState::Connecting;
            s.target_ws_url = Some(ws_url.clone());
            s.allow_lan = cfg.allow_lan;
            s.tun_ready = false;
            s.rtt_ms = None;
            s.active_tcp = 0;
            s.active_udp = 0;
            s.bytes_up = 0;
            s.bytes_down = 0;
        });

        let outcome = run_single_exit_session(
            &ws_url,
            &client_name,
            cfg.allow_lan,
            &mut config_rx,
            &snapshot,
            &wake_ui,
        )
        .await;

        match outcome {
            SessionOutcome::ConfigChanged => {
                backoff = Duration::from_secs(1);
                continue;
            }
            SessionOutcome::PermanentError(msg) => {
                warn!(%ws_url, %msg, "exit-node permanent error");
                update_snapshot(&snapshot, &wake_ui, |s| {
                    s.state = ExitNodeState::Error(msg);
                    s.active_tcp = 0;
                    s.active_udp = 0;
                });
                // Wait until the user changes target or toggles Exit Node off/on.
                if config_rx.changed().await.is_err() {
                    return;
                }
                backoff = Duration::from_secs(1);
            }
            SessionOutcome::TransientError(msg) => {
                warn!(%ws_url, %msg, retry_in_s = backoff.as_secs(), "exit-node disconnected; will retry");
                update_snapshot(&snapshot, &wake_ui, |s| {
                    s.state = ExitNodeState::Error(msg);
                    s.active_tcp = 0;
                    s.active_udp = 0;
                });
                tokio::select! {
                    res = config_rx.changed() => {
                        if res.is_err() { return; }
                        backoff = Duration::from_secs(1);
                    }
                    _ = tokio::time::sleep(backoff) => {
                        backoff = (backoff * 2).min(Duration::from_secs(10));
                    }
                }
            }
        }
    }
}

enum SessionOutcome {
    ConfigChanged,
    PermanentError(String),
    TransientError(String),
}

enum TcpWriteCmd {
    Data(Vec<u8>),
    Fin,
}

#[derive(Default)]
struct LiveStats {
    bytes_up: AtomicU64,
    bytes_down: AtomicU64,
}

struct ActiveCounterGuard(Arc<AtomicUsize>);
impl ActiveCounterGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}
impl Drop for ActiveCounterGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

struct UdpFlowEntry {
    socket: Arc<UdpSocket>,
    task: tokio::task::JoinHandle<()>,
    last_active: Arc<AtomicU64>,
}

async fn run_single_exit_session(
    ws_url: &str,
    client_name: &str,
    allow_lan: bool,
    config_rx: &mut watch::Receiver<ExitNodeConfig>,
    snapshot: &Arc<Mutex<ExitNodeSnapshot>>,
    wake_ui: &Arc<dyn Fn() + Send + Sync>,
) -> SessionOutcome {
    let mut req = match ws_url.into_client_request() {
        Ok(r) => r,
        Err(err) => return SessionOutcome::PermanentError(format!("invalid URL: {err}")),
    };
    req.headers_mut()
        .insert(USER_AGENT, HeaderValue::from_static(EXIT_USER_AGENT));
    crate::link_access::attach_to(&mut req);

    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.max_message_size = Some(4 * 1024 * 1024);
    ws_cfg.max_frame_size = Some(4 * 1024 * 1024);

    let connect_fut = tokio::time::timeout(
        Duration::from_secs(20),
        tokio_tungstenite::connect_async_with_config(req, Some(ws_cfg), true),
    );

    let ws_stream = tokio::select! {
        biased;
        res = config_rx.changed() => {
            let _ = res;
            return SessionOutcome::ConfigChanged;
        }
        res = connect_fut => match res {
            Ok(Ok((stream, _))) => stream,
            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) => {
                let status = resp.status();
                if status.as_u16() == 403 {
                    return SessionOutcome::PermanentError("Read-only link cannot use Exit Node".into());
                }
                if status.as_u16() == 404 {
                    return SessionOutcome::PermanentError("Browser container does not support Exit Node yet".into());
                }
                return SessionOutcome::TransientError(format!("HTTP {status}"));
            }
            Ok(Err(err)) => return SessionOutcome::TransientError(format!("connect failed: {err}")),
            Err(_) => return SessionOutcome::TransientError("connect timed out".into()),
        }
    };

    let (mut ws_sink, mut ws_rx) = ws_stream.split();
    let hello = encode_exit_msg(&ExitMsg::Hello {
        client_name: client_name.to_owned(),
        allow_lan,
    });
    if let Err(err) = ws_sink.send(WsMessage::Binary(hello.into())).await {
        return SessionOutcome::TransientError(format!("hello send failed: {err}"));
    }

    // Wait up to 10s for HelloAck.
    let tun_ready = tokio::select! {
        biased;
        res = config_rx.changed() => {
            let _ = res;
            let _ = ws_sink.send(WsMessage::Close(None)).await;
            return SessionOutcome::ConfigChanged;
        }
        res = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(frame) = ws_rx.next().await {
                match frame {
                    Ok(WsMessage::Binary(bytes)) => {
                        if let Ok(ExitMsg::HelloAck { tun_ready, .. }) = decode_exit_msg(&bytes) {
                            return Ok(tun_ready);
                        }
                    }
                    Ok(WsMessage::Close(_)) => return Err("closed before HelloAck".to_owned()),
                    Err(e) => return Err(format!("ws error: {e}")),
                    _ => {}
                }
            }
            Err("stream ended before HelloAck".to_owned())
        }) => match res {
            Ok(Ok(ready)) => ready,
            Ok(Err(e)) => return SessionOutcome::TransientError(e),
            Err(_) => return SessionOutcome::TransientError("HelloAck timed out".into()),
        }
    };

    info!(%ws_url, tun_ready, allow_lan, "local Mac exit-node tunnel active");
    update_snapshot(snapshot, wake_ui, |s| {
        s.state = ExitNodeState::Active;
        s.tun_ready = tun_ready;
        s.allow_lan = allow_lan;
    });

    let stats = Arc::new(LiveStats::default());
    let tcp_counter = Arc::new(AtomicUsize::new(0));
    let udp_counter = Arc::new(AtomicUsize::new(0));

    let (out_tx, mut out_rx) = mpsc::channel::<ExitMsg>(1024);
    let mut tcp_streams: HashMap<u32, mpsc::Sender<TcpWriteCmd>> = HashMap::new();
    let mut udp_flows: HashMap<u32, UdpFlowEntry> = HashMap::new();
    let (session_cancel_tx, session_cancel_rx) = watch::channel(false);

    let mut ping_tick = tokio::time::interval(Duration::from_secs(10));
    ping_tick.tick().await;
    let mut stats_tick = tokio::time::interval(Duration::from_millis(500));
    stats_tick.tick().await;

    let outcome = loop {
        tokio::select! {
            biased;
            res = config_rx.changed() => {
                let _ = res;
                break SessionOutcome::ConfigChanged;
            }
            _ = ping_tick.tick() => {
                let ping = encode_exit_msg(&ExitMsg::Ping { timestamp_ms: now_unix_ms() });
                if ws_sink.send(WsMessage::Binary(ping.into())).await.is_err() {
                    break SessionOutcome::TransientError("ping write failed".into());
                }
                // Evict idle UDP sockets.
                let now = now_unix_ms();
                let expired: Vec<u32> = udp_flows
                    .iter()
                    .filter(|(_, e)| now.saturating_sub(e.last_active.load(Ordering::Relaxed)) > UDP_IDLE_TIMEOUT.as_millis() as u64)
                    .map(|(id, _)| *id)
                    .collect();
                for id in expired {
                    if let Some(entry) = udp_flows.remove(&id) {
                        entry.task.abort();
                        udp_counter.fetch_sub(1, Ordering::Relaxed);
                        let _ = out_tx.try_send(ExitMsg::UdpClose { flow_id: id });
                    }
                }
            }
            _ = stats_tick.tick() => {
                let active_tcp = tcp_counter.load(Ordering::Relaxed);
                let active_udp = udp_counter.load(Ordering::Relaxed);
                let bytes_up = stats.bytes_up.load(Ordering::Relaxed);
                let bytes_down = stats.bytes_down.load(Ordering::Relaxed);
                update_snapshot(snapshot, wake_ui, |s| {
                    s.active_tcp = active_tcp;
                    s.active_udp = active_udp;
                    s.bytes_up = bytes_up;
                    s.bytes_down = bytes_down;
                });
            }
            maybe_out = out_rx.recv() => {
                let Some(msg) = maybe_out else {
                    break SessionOutcome::TransientError("outbound channel closed".into());
                };
                let encoded = encode_exit_msg(&msg);
                if ws_sink.send(WsMessage::Binary(encoded.into())).await.is_err() {
                    break SessionOutcome::TransientError("websocket send failed".into());
                }
            }
            maybe_in = ws_rx.next() => {
                let Some(frame_res) = maybe_in else {
                    break SessionOutcome::TransientError("exit-node socket closed".into());
                };
                match frame_res {
                    Ok(WsMessage::Binary(bytes)) => {
                        let Ok(msg) = decode_exit_msg(&bytes) else {
                            continue;
                        };
                        match msg {
                            ExitMsg::Ping { timestamp_ms } => {
                                let _ = out_tx.try_send(ExitMsg::Pong { timestamp_ms });
                            }
                            ExitMsg::Pong { timestamp_ms } => {
                                let now = now_unix_ms();
                                if now >= timestamp_ms {
                                    let rtt = now - timestamp_ms;
                                    update_snapshot(snapshot, wake_ui, |s| s.rtt_ms = Some(rtt));
                                }
                            }
                            ExitMsg::TcpOpen { stream_id, dst } => {
                                if !allow_lan && is_private_or_loopback_ip(dst.ip()) {
                                    debug!(stream_id, %dst, "blocking private/LAN TCP destination");
                                    let _ = out_tx.try_send(ExitMsg::TcpRst {
                                        stream_id,
                                        code: RST_BLOCKED_LAN,
                                    });
                                    continue;
                                }
                                let (w_tx, w_rx) = mpsc::channel::<TcpWriteCmd>(128);
                                tcp_streams.insert(stream_id, w_tx);
                                spawn_tcp_connector(
                                    stream_id,
                                    dst,
                                    w_rx,
                                    out_tx.clone(),
                                    Arc::clone(&stats),
                                    Arc::clone(&tcp_counter),
                                    session_cancel_rx.clone(),
                                );
                            }
                            ExitMsg::TcpData { stream_id, data } => {
                                if let Some(tx) = tcp_streams.get(&stream_id) {
                                    if tx.send(TcpWriteCmd::Data(data)).await.is_err() {
                                        tcp_streams.remove(&stream_id);
                                    }
                                }
                            }
                            ExitMsg::TcpFin { stream_id } => {
                                if let Some(tx) = tcp_streams.remove(&stream_id) {
                                    let _ = tx.try_send(TcpWriteCmd::Fin);
                                }
                            }
                            ExitMsg::TcpRst { stream_id, .. } => {
                                tcp_streams.remove(&stream_id);
                            }
                            ExitMsg::UdpDatagram { flow_id, addr, data } => {
                                if !allow_lan && is_private_or_loopback_ip(addr.ip()) {
                                    debug!(flow_id, %addr, "dropping private/LAN UDP datagram");
                                    continue;
                                }
                                let entry = match udp_flows.get(&flow_id) {
                                    Some(e) => e,
                                    None => {
                                        let bind_addr: SocketAddr = match addr.ip() {
                                            IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
                                            IpAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
                                        };
                                        let Ok(sock) = UdpSocket::bind(bind_addr).await else {
                                            continue;
                                        };
                                        let sock = Arc::new(sock);
                                        let last_active = Arc::new(AtomicU64::new(now_unix_ms()));
                                        let recv_sock = Arc::clone(&sock);
                                        let recv_out = out_tx.clone();
                                        let recv_stats = Arc::clone(&stats);
                                        let recv_last = Arc::clone(&last_active);
                                        let mut recv_cancel = session_cancel_rx.clone();
                                        udp_counter.fetch_add(1, Ordering::Relaxed);
                                        let task = tokio::spawn(async move {
                                            let mut buf = vec![0u8; 65535];
                                            loop {
                                                let res = tokio::select! {
                                                    biased;
                                                    _ = recv_cancel.changed() => break,
                                                    r = recv_sock.recv_from(&mut buf) => r,
                                                };
                                                match res {
                                                    Ok((n, peer)) => {
                                                        recv_last.store(now_unix_ms(), Ordering::Relaxed);
                                                        recv_stats.bytes_down.fetch_add(n as u64, Ordering::Relaxed);
                                                        if recv_out
                                                            .send(ExitMsg::UdpDatagram {
                                                                flow_id,
                                                                addr: peer,
                                                                data: buf[..n].to_vec(),
                                                            })
                                                            .await
                                                            .is_err()
                                                        {
                                                            break;
                                                        }
                                                    }
                                                    Err(_) => break,
                                                }
                                            }
                                        });
                                        udp_flows.insert(
                                            flow_id,
                                            UdpFlowEntry {
                                                socket: sock,
                                                task,
                                                last_active,
                                            },
                                        );
                                        udp_flows.get(&flow_id).unwrap()
                                    }
                                };
                                entry.last_active.store(now_unix_ms(), Ordering::Relaxed);
                                if let Ok(n) = entry.socket.send_to(&data, addr).await {
                                    stats.bytes_up.fetch_add(n as u64, Ordering::Relaxed);
                                }
                            }
                            ExitMsg::UdpClose { flow_id } => {
                                if let Some(entry) = udp_flows.remove(&flow_id) {
                                    entry.task.abort();
                                    udp_counter.fetch_sub(1, Ordering::Relaxed);
                                }
                            }
                            _ => {}
                        }
                    }
                    Ok(WsMessage::Ping(p)) => {
                        let _ = ws_sink.send(WsMessage::Pong(p)).await;
                    }
                    Ok(WsMessage::Close(_)) => {
                        break SessionOutcome::TransientError("server closed exit-node socket".into());
                    }
                    Err(err) => {
                        break SessionOutcome::TransientError(format!("ws read error: {err}"));
                    }
                    _ => {}
                }
            }
        }
    };

    let _ = session_cancel_tx.send(true);
    for (_, entry) in udp_flows.drain() {
        entry.task.abort();
    }
    let _ = tokio::time::timeout(
        Duration::from_millis(300),
        ws_sink.send(WsMessage::Close(None)),
    )
    .await;

    outcome
}

fn spawn_tcp_connector(
    stream_id: u32,
    dst: SocketAddr,
    mut write_rx: mpsc::Receiver<TcpWriteCmd>,
    out_tx: mpsc::Sender<ExitMsg>,
    stats: Arc<LiveStats>,
    tcp_counter: Arc<AtomicUsize>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        let _active_guard = ActiveCounterGuard::new(tcp_counter);

        let stream = tokio::select! {
            biased;
            _ = cancel_rx.changed() => return,
            res = tokio::time::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(dst)) => match res {
                Ok(Ok(s)) => s,
                Ok(Err(err)) => {
                    let code = match err.kind() {
                        std::io::ErrorKind::ConnectionRefused => RST_CONN_REFUSED,
                        std::io::ErrorKind::TimedOut => RST_TIMEOUT,
                        _ => RST_GENERIC,
                    };
                    let _ = out_tx.send(ExitMsg::TcpRst { stream_id, code }).await;
                    return;
                }
                Err(_) => {
                    let _ = out_tx.send(ExitMsg::TcpRst { stream_id, code: RST_TIMEOUT }).await;
                    return;
                }
            }
        };

        let _ = stream.set_nodelay(true);
        if out_tx.send(ExitMsg::TcpOpenOk { stream_id }).await.is_err() {
            return;
        }

        let (mut rd, mut wr) = stream.into_split();
        let out_tx_rd = out_tx.clone();
        let stats_rd = Arc::clone(&stats);
        let mut cancel_rd = cancel_rx.clone();

        let reader = tokio::spawn(async move {
            let mut buf = vec![0u8; 32 * 1024];
            loop {
                let res = tokio::select! {
                    biased;
                    _ = cancel_rd.changed() => break,
                    r = rd.read(&mut buf) => r,
                };
                match res {
                    Ok(0) => {
                        let _ = out_tx_rd.send(ExitMsg::TcpFin { stream_id }).await;
                        break;
                    }
                    Ok(n) => {
                        stats_rd.bytes_down.fetch_add(n as u64, Ordering::Relaxed);
                        if out_tx_rd
                            .send(ExitMsg::TcpData {
                                stream_id,
                                data: buf[..n].to_vec(),
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = out_tx_rd
                            .send(ExitMsg::TcpRst {
                                stream_id,
                                code: RST_GENERIC,
                            })
                            .await;
                        break;
                    }
                }
            }
        });

        loop {
            let cmd = tokio::select! {
                biased;
                _ = cancel_rx.changed() => break,
                c = write_rx.recv() => match c {
                    Some(c) => c,
                    None => break,
                }
            };
            match cmd {
                TcpWriteCmd::Data(data) => {
                    stats.bytes_up.fetch_add(data.len() as u64, Ordering::Relaxed);
                    if wr.write_all(&data).await.is_err() {
                        let _ = out_tx
                            .send(ExitMsg::TcpRst {
                                stream_id,
                                code: RST_GENERIC,
                            })
                            .await;
                        break;
                    }
                }
                TcpWriteCmd::Fin => {
                    let _ = wr.shutdown().await;
                    break;
                }
            }
        }

        let _ = reader.await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn exit_node_ws_url_derivation() {
        assert_eq!(
            exit_node_ws_url_for_base("https://browsish.semistrict.com/i/rw.abc.sig/"),
            Some("wss://browsish.semistrict.com/i/rw.abc.sig/_browsish/exit-node/ws".into())
        );
        assert_eq!(
            exit_node_ws_url_for_base("http://127.0.0.1:8787/i/rw.alpha.tok"),
            Some("ws://127.0.0.1:8787/i/rw.alpha.tok/_browsish/exit-node/ws".into())
        );
    }

    #[tokio::test]
    async fn exit_node_blocks_localhost_by_default_and_relays_tcp_and_udp_when_allowed() {
        // 1. Local TCP echo server
        let tcp_echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tcp_addr = tcp_echo.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = tcp_echo.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if s.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        // 2. Local UDP echo server
        let udp_echo = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let udp_addr = udp_echo.local_addr().unwrap();
        tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            while let Ok((n, peer)) = udp_echo.recv_from(&mut buf).await {
                let _ = udp_echo.send_to(&buf[..n], peer).await;
            }
        });

        // 3. Mock exit-node WS server verifying both allow_lan=false (blocked) and allow_lan=true (echo)
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            // Session 1: allow_lan = false -> expect RST_BLOCKED_LAN
            {
                let (stream, _) = ws_listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let hello = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert!(matches!(hello, ExitMsg::Hello { allow_lan: false, .. }));
                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::HelloAck {
                        tun_ready: true,
                        daemon_version: "test".into(),
                    })
                    .into(),
                ))
                .await
                .unwrap();

                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::TcpOpen {
                        stream_id: 1,
                        dst: tcp_addr,
                    })
                    .into(),
                ))
                .await
                .unwrap();
                let reply = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert_eq!(
                    reply,
                    ExitMsg::TcpRst {
                        stream_id: 1,
                        code: RST_BLOCKED_LAN
                    }
                );
            }

            // Session 2: allow_lan = true -> expect real TCP echo + real UDP echo!
            {
                let (stream, _) = ws_listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let hello = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert!(matches!(hello, ExitMsg::Hello { allow_lan: true, .. }));
                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::HelloAck {
                        tun_ready: true,
                        daemon_version: "test".into(),
                    })
                    .into(),
                ))
                .await
                .unwrap();

                // TCP echo test
                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::TcpOpen {
                        stream_id: 2,
                        dst: tcp_addr,
                    })
                    .into(),
                ))
                .await
                .unwrap();
                let ok = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert_eq!(ok, ExitMsg::TcpOpenOk { stream_id: 2 });

                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::TcpData {
                        stream_id: 2,
                        data: b"hello-through-mac".to_vec(),
                    })
                    .into(),
                ))
                .await
                .unwrap();
                let echoed = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert_eq!(
                    echoed,
                    ExitMsg::TcpData {
                        stream_id: 2,
                        data: b"hello-through-mac".to_vec(),
                    }
                );

                // UDP echo test
                ws.send(WsMessage::Binary(
                    encode_exit_msg(&ExitMsg::UdpDatagram {
                        flow_id: 9,
                        addr: udp_addr,
                        data: b"quic-ping".to_vec(),
                    })
                    .into(),
                ))
                .await
                .unwrap();
                let udp_reply = match ws.next().await.unwrap().unwrap() {
                    WsMessage::Binary(b) => decode_exit_msg(&b).unwrap(),
                    other => panic!("unexpected {other:?}"),
                };
                assert_eq!(
                    udp_reply,
                    ExitMsg::UdpDatagram {
                        flow_id: 9,
                        addr: udp_addr,
                        data: b"quic-ping".to_vec(),
                    }
                );
            }
        });

        let ws_url = format!("ws://127.0.0.1:{ws_port}/_browsish/exit-node/ws");
        let handle = ExitNodeHandle::spawn(Arc::new(|| {}));

        // Phase 1: allow_lan = false
        handle.configure(Some(ws_url.clone()), false);
        tokio::time::sleep(Duration::from_millis(250)).await;

        // Phase 2: allow_lan = true (triggers clean reconnect with allow_lan=true)
        handle.configure(Some(ws_url), true);
        tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("exit node e2e timed out")
            .expect("server assertions failed");

        handle.configure(None, false);
    }
}
