use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use bvs_proto::bridge::{
    BridgeMsg, MAX_NM_PAYLOAD_BYTES, decode_bridge_msg, encode_bridge_msg,
};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex, RwLock, mpsc, watch};
use tracing::{debug, info, warn};

const DAEMON_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wire-frame limit for local Unix socket messages between `browsish-nm-bridge` and `browsish-exitd`.
pub const MAX_UNIX_FRAME_BYTES: usize = MAX_NM_PAYLOAD_BYTES + 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatusJson {
    pub connected: bool,
    pub client_name: Option<String>,
    pub available_hosts: Vec<String>,
    pub webauthn_ready: bool,
    pub active_channels: usize,
    pub rtt_ms: Option<u64>,
    pub connected_since_ms: Option<u64>,
}

#[derive(Debug, Default)]
struct BridgeMeta {
    connected: bool,
    client_name: Option<String>,
    available_hosts: Vec<String>,
    webauthn_ready: bool,
    rtt_ms: Option<u64>,
    connected_since_ms: Option<u64>,
}

pub struct BridgeState {
    session_lock: Mutex<()>,
    cancel_current: Mutex<Option<watch::Sender<bool>>>,
    meta: RwLock<BridgeMeta>,
    active_ws_tx: RwLock<Option<mpsc::Sender<BridgeMsg>>>,
    channels: Mutex<HashMap<u32, mpsc::Sender<BridgeMsg>>>,
    next_channel_id: AtomicU32,
}

impl Default for BridgeState {
    fn default() -> Self {
        Self::new()
    }
}

impl BridgeState {
    pub fn new() -> Self {
        Self {
            session_lock: Mutex::new(()),
            cancel_current: Mutex::new(None),
            meta: RwLock::new(BridgeMeta::default()),
            active_ws_tx: RwLock::new(None),
            channels: Mutex::new(HashMap::new()),
            next_channel_id: AtomicU32::new(1),
        }
    }

    pub async fn status(&self) -> BridgeStatusJson {
        let meta = self.meta.read().await;
        let active_channels = self.channels.lock().await.len();
        BridgeStatusJson {
            connected: meta.connected,
            client_name: meta.client_name.clone(),
            available_hosts: meta.available_hosts.clone(),
            webauthn_ready: meta.webauthn_ready,
            active_channels,
            rtt_ms: meta.rtt_ms,
            connected_since_ms: meta.connected_since_ms,
        }
    }

    pub async fn shutdown_active(&self) {
        if let Some(tx) = self.cancel_current.lock().await.take() {
            let _ = tx.send(true);
        }
        let _guard = self.session_lock.lock().await;
    }

    async fn close_all_channels(&self, reason: &str) {
        let drained: Vec<(u32, mpsc::Sender<BridgeMsg>)> = {
            let mut map = self.channels.lock().await;
            map.drain().collect()
        };
        for (channel_id, tx) in drained {
            let _ = tx
                .send(BridgeMsg::NmClose {
                    channel_id,
                    reason: reason.to_owned(),
                })
                .await;
        }
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub async fn write_framed_bridge_msg<W: AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &BridgeMsg,
) -> std::io::Result<()> {
    let encoded = encode_bridge_msg(msg);
    let len = u32::try_from(encoded.len())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"))?;
    writer.write_all(&len.to_le_bytes()).await?;
    writer.write_all(&encoded).await?;
    writer.flush().await
}

pub async fn read_framed_bridge_msg<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<BridgeMsg>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_UNIX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("invalid bridge unix frame length {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    let msg = decode_bridge_msg(&buf)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err.to_string()))?;
    Ok(Some(msg))
}

/// Starts listening on `sock_path` for local `browsish-nm-bridge` processes launched by Chromium.
pub fn spawn_nm_socket_listener(
    state: Arc<BridgeState>,
    sock_path: PathBuf,
) -> std::io::Result<tokio::task::JoinHandle<()>> {
    if let Some(parent) = sock_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path)?;

    // Allow uid 1000 (`browsish` Chromium) shims to connect even when exitd runs as root.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o666));
    }

    info!(socket = %sock_path.display(), "native-messaging bridge Unix socket listening");
    let handle = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _addr)) => {
                    let st = Arc::clone(&state);
                    tokio::spawn(async move {
                        handle_nm_shim_connection(stream, st).await;
                    });
                }
                Err(err) => {
                    warn!(?err, "nm.sock accept error");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });
    Ok(handle)
}

async fn handle_nm_shim_connection(stream: UnixStream, state: Arc<BridgeState>) {
    let (mut reader, mut writer) = stream.into_split();

    let open = match tokio::time::timeout(
        Duration::from_secs(5),
        read_framed_bridge_msg(&mut reader),
    )
    .await
    {
        Ok(Ok(Some(BridgeMsg::NmOpen {
            host_name, origin, ..
        }))) => (host_name, origin),
        _ => {
            debug!("nm shim closed or sent invalid initial frame");
            return;
        }
    };

    let (host_name, origin) = open;
    let Some(ws_tx) = state.active_ws_tx.read().await.clone() else {
        debug!(host_name = %host_name, "rejecting nm shim: no desktop bridge connected");
        let _ = write_framed_bridge_msg(
            &mut writer,
            &BridgeMsg::NmClose {
                channel_id: 0,
                reason: "desktop_not_connected".into(),
            },
        )
        .await;
        return;
    };

    let channel_id = {
        let mut id = state.next_channel_id.fetch_add(1, Ordering::Relaxed);
        if id == 0 {
            id = state.next_channel_id.fetch_add(1, Ordering::Relaxed);
        }
        id
    };

    let (ch_tx, mut ch_rx) = mpsc::channel::<BridgeMsg>(128);
    state.channels.lock().await.insert(channel_id, ch_tx);

    if ws_tx
        .send(BridgeMsg::NmOpen {
            channel_id,
            host_name: host_name.clone(),
            origin: origin.clone(),
        })
        .await
        .is_err()
    {
        state.channels.lock().await.remove(&channel_id);
        let _ = write_framed_bridge_msg(
            &mut writer,
            &BridgeMsg::NmClose {
                channel_id,
                reason: "desktop_disconnected".into(),
            },
        )
        .await;
        return;
    }

    debug!(channel_id, host_name = %host_name, origin = %origin, "opened nm bridge channel");

    let mut remote_closed = false;
    loop {
        tokio::select! {
            maybe_from_desktop = ch_rx.recv() => {
                let Some(msg) = maybe_from_desktop else {
                    remote_closed = true;
                    break;
                };
                let is_close = matches!(msg, BridgeMsg::NmClose { .. });
                if write_framed_bridge_msg(&mut writer, &msg).await.is_err() {
                    break;
                }
                if is_close {
                    remote_closed = true;
                    break;
                }
            }
            maybe_from_shim = read_framed_bridge_msg(&mut reader) => {
                match maybe_from_shim {
                    Ok(Some(BridgeMsg::NmData { payload, .. })) => {
                        if ws_tx.send(BridgeMsg::NmData { channel_id, payload }).await.is_err() {
                            remote_closed = true;
                            break;
                        }
                    }
                    Ok(Some(BridgeMsg::NmClose { reason, .. })) => {
                        let _ = ws_tx.send(BridgeMsg::NmClose { channel_id, reason }).await;
                        remote_closed = true;
                        break;
                    }
                    Ok(None) | Err(_) => break,
                    Ok(Some(_)) => {}
                }
            }
        }
    }

    state.channels.lock().await.remove(&channel_id);
    if !remote_closed {
        let _ = ws_tx
            .send(BridgeMsg::NmClose {
                channel_id,
                reason: "extension_closed".into(),
            })
            .await;
    }
    debug!(channel_id, host_name = %host_name, "closed nm bridge channel");
}

pub async fn handle_bridge_ws_session(socket: WebSocket, state: Arc<BridgeState>) {
    {
        if let Some(prev) = state.cancel_current.lock().await.take() {
            info!("superseding previous device bridge session");
            let _ = prev.send(true);
        }
    }

    let _session_guard = state.session_lock.lock().await;
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    *state.cancel_current.lock().await = Some(cancel_tx.clone());

    let (mut ws_sink, mut ws_stream) = socket.split();

    let hello = tokio::select! {
        _ = cancel_rx.changed() => return,
        res = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(Ok(frame)) = ws_stream.next().await {
                if let Message::Binary(bytes) = frame {
                    if let Ok(BridgeMsg::Hello {
                        client_name,
                        available_hosts,
                        webauthn_ready,
                    }) = decode_bridge_msg(&bytes)
                    {
                        return Some((client_name, available_hosts, webauthn_ready));
                    }
                }
            }
            None
        }) => match res {
            Ok(Some(h)) => h,
            _ => {
                debug!("device bridge client closed before Hello");
                return;
            }
        }
    };

    let (client_name, available_hosts, webauthn_ready) = hello;

    let ack = encode_bridge_msg(&BridgeMsg::HelloAck {
        daemon_version: DAEMON_VERSION.to_owned(),
    });
    if ws_sink.send(Message::Binary(ack.into())).await.is_err() {
        return;
    }

    let (ws_out_tx, mut ws_out_rx) = mpsc::channel::<BridgeMsg>(256);
    *state.active_ws_tx.write().await = Some(ws_out_tx);
    {
        let mut meta = state.meta.write().await;
        meta.connected = true;
        meta.client_name = Some(client_name.clone());
        meta.available_hosts = available_hosts.clone();
        meta.webauthn_ready = webauthn_ready;
        meta.rtt_ms = None;
        meta.connected_since_ms = Some(now_unix_ms());
    }

    info!(
        client_name = %client_name,
        hosts = ?available_hosts,
        webauthn_ready,
        "desktop device bridge session active"
    );

    let initial_ping = encode_bridge_msg(&BridgeMsg::Ping {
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
                    warn!(client_name = %client_name, "device bridge heartbeat timed out; disconnecting");
                    break;
                }
                let ping = encode_bridge_msg(&BridgeMsg::Ping { timestamp_ms: now_unix_ms() });
                if ws_sink.send(Message::Binary(ping.into())).await.is_err() {
                    break;
                }
            }
            maybe_out = ws_out_rx.recv() => {
                let Some(msg) = maybe_out else { break; };
                let bytes = encode_bridge_msg(&msg);
                if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                    break;
                }
            }
            maybe_in = ws_stream.next() => {
                let Some(frame_res) = maybe_in else { break; };
                match frame_res {
                    Ok(Message::Binary(bytes)) => {
                        last_pong_at = tokio::time::Instant::now();
                        match decode_bridge_msg(&bytes) {
                            Ok(BridgeMsg::Ping { timestamp_ms }) => {
                                let pong = encode_bridge_msg(&BridgeMsg::Pong { timestamp_ms });
                                if ws_sink.send(Message::Binary(pong.into())).await.is_err() {
                                    break;
                                }
                            }
                            Ok(BridgeMsg::Pong { timestamp_ms }) => {
                                let now = now_unix_ms();
                                if now >= timestamp_ms {
                                    state.meta.write().await.rtt_ms = Some(now - timestamp_ms);
                                }
                            }
                            Ok(BridgeMsg::Hello {
                                client_name: new_name,
                                available_hosts: new_hosts,
                                webauthn_ready: new_webauthn,
                            }) => {
                                let mut meta = state.meta.write().await;
                                meta.client_name = Some(new_name);
                                meta.available_hosts = new_hosts;
                                meta.webauthn_ready = new_webauthn;
                            }
                            Ok(msg @ (BridgeMsg::NmOpenOk { .. } | BridgeMsg::NmData { .. } | BridgeMsg::NmClose { .. })) => {
                                let ch_id = match &msg {
                                    BridgeMsg::NmOpenOk { channel_id } => *channel_id,
                                    BridgeMsg::NmData { channel_id, .. } => *channel_id,
                                    BridgeMsg::NmClose { channel_id, .. } => *channel_id,
                                    _ => unreachable!(),
                                };
                                let tx = state.channels.lock().await.get(&ch_id).cloned();
                                if let Some(tx) = tx {
                                    let _ = tx.send(msg).await;
                                }
                            }
                            Ok(_) => {}
                            Err(err) => {
                                debug!(?err, "ignoring malformed device bridge frame");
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

    *state.active_ws_tx.write().await = None;
    state.close_all_channels("desktop_disconnected").await;
    let _ = ws_sink.send(Message::Close(None)).await;

    {
        let mut meta = state.meta.write().await;
        meta.connected = false;
        meta.client_name = None;
        meta.available_hosts.clear();
        meta.webauthn_ready = false;
        meta.rtt_ms = None;
        meta.connected_since_ms = None;
    }
    info!(client_name = %client_name, "desktop device bridge session closed");
}
