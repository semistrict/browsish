use std::sync::Arc;
use std::time::Duration;

use bvs_proto::{ClientMessage, ServerMessage, decode_server_message, encode_client_message};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::config::RemoteEndpoint;

pub const WS_CLOSE_SELF_NESTED: u16 = 4009;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    Disconnected,
    Connecting(String),
    Connected(String),
    Reconnecting { host: String, reason: String },
    Error(String),
}

#[derive(Debug)]
pub enum TransportEvent {
    State(ConnectionState),
    Message { msg: ServerMessage, wire_bytes: usize },
}

#[derive(Debug)]
pub enum TransportCmd {
    Connect {
        endpoint: RemoteEndpoint,
        initial_url: Option<String>,
    },
    Disconnect,
    Send(ClientMessage),
    UpdateViewport {
        w: f32,
        h: f32,
        dpr: f32,
    },
}

pub struct TransportHandle {
    cmd_tx: mpsc::UnboundedSender<TransportCmd>,
}

impl TransportHandle {
    pub fn spawn(
        initial_viewport: (f32, f32, f32),
        on_wake: Arc<dyn Fn() + Send + Sync>,
    ) -> (Self, std::sync::mpsc::Receiver<TransportEvent>) {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = std::sync::mpsc::channel();

        std::thread::Builder::new()
            .name("browsish-transport".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("failed to build tokio runtime");
                rt.block_on(transport_loop(cmd_rx, ev_tx, on_wake, initial_viewport));
            })
            .expect("failed to spawn transport thread");

        (Self { cmd_tx }, ev_rx)
    }

    pub fn connect(&self, endpoint: RemoteEndpoint, initial_url: Option<String>) {
        let _ = self.cmd_tx.send(TransportCmd::Connect {
            endpoint,
            initial_url,
        });
    }

    pub fn disconnect(&self) {
        let _ = self.cmd_tx.send(TransportCmd::Disconnect);
    }

    pub fn send(&self, msg: ClientMessage) {
        let _ = self.cmd_tx.send(TransportCmd::Send(msg));
    }

    pub fn update_viewport(&self, w: f32, h: f32, dpr: f32) {
        let _ = self.cmd_tx.send(TransportCmd::UpdateViewport { w, h, dpr });
    }
}

fn emit(
    ev_tx: &std::sync::mpsc::Sender<TransportEvent>,
    on_wake: &Arc<dyn Fn() + Send + Sync>,
    event: TransportEvent,
) {
    if ev_tx.send(event).is_ok() {
        on_wake();
    }
}

async fn transport_loop(
    mut cmd_rx: mpsc::UnboundedReceiver<TransportCmd>,
    ev_tx: std::sync::mpsc::Sender<TransportEvent>,
    on_wake: Arc<dyn Fn() + Send + Sync>,
    initial_viewport: (f32, f32, f32),
) {
    let mut viewport = initial_viewport;
    let mut target: Option<RemoteEndpoint> = None;
    let mut pending_initial_url: Option<String> = None;
    let mut backoff_ms: u64 = 500;

    loop {
        let Some(endpoint) = target.clone() else {
            match cmd_rx.recv().await {
                Some(TransportCmd::Connect {
                    endpoint,
                    initial_url,
                }) => {
                    target = Some(endpoint);
                    pending_initial_url = initial_url;
                    backoff_ms = 500;
                }
                Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                    viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                }
                Some(TransportCmd::Disconnect) | Some(TransportCmd::Send(_)) => {}
                None => return,
            }
            continue;
        };

        emit(
            &ev_tx,
            &on_wake,
            TransportEvent::State(ConnectionState::Connecting(endpoint.display_host.clone())),
        );

        let req = match build_ws_request(&endpoint) {
            Ok(r) => r,
            Err(err) => {
                emit(
                    &ev_tx,
                    &on_wake,
                    TransportEvent::State(ConnectionState::Error(err)),
                );
                target = None;
                continue;
            }
        };

        let mut ws_cfg = WebSocketConfig::default();
        ws_cfg.max_message_size = Some(64 * 1024 * 1024);
        ws_cfg.max_frame_size = Some(64 * 1024 * 1024);

        let connect_fut = tokio_tungstenite::connect_async_with_config(req, Some(ws_cfg), false);
        let ws_result = tokio::select! {
            res = connect_fut => Some(res),
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(TransportCmd::Connect { endpoint: next, initial_url }) => {
                        target = Some(next);
                        pending_initial_url = initial_url;
                        backoff_ms = 500;
                    }
                    Some(TransportCmd::Disconnect) => {
                        target = None;
                        emit(&ev_tx, &on_wake, TransportEvent::State(ConnectionState::Disconnected));
                    }
                    Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                        viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                    }
                    Some(TransportCmd::Send(_)) => {}
                    None => return,
                }
                None
            }
        };

        let Some(ws_result) = ws_result else {
            continue;
        };

        let ws_stream = match ws_result {
            Ok((stream, _resp)) => stream,
            Err(err) => {
                let fatal = matches!(
                    &err,
                    WsError::Http(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403
                );
                let reason = format!("{err}");
                if fatal {
                    emit(
                        &ev_tx,
                        &on_wake,
                        TransportEvent::State(ConnectionState::Error(format!(
                            "Unauthorized or invalid link: {reason}"
                        ))),
                    );
                    target = None;
                    continue;
                }
                emit(
                    &ev_tx,
                    &on_wake,
                    TransportEvent::State(ConnectionState::Reconnecting {
                        host: endpoint.display_host.clone(),
                        reason,
                    }),
                );
                if !wait_or_handle_cmd(
                    &mut cmd_rx,
                    &mut target,
                    &mut pending_initial_url,
                    &mut viewport,
                    &mut backoff_ms,
                    &ev_tx,
                    &on_wake,
                )
                .await
                {
                    return;
                }
                continue;
            }
        };

        backoff_ms = 500;
        let (mut sink, mut stream) = ws_stream.split();

        let hello = ClientMessage::ClientHello {
            viewport_w: viewport.0,
            viewport_h: viewport.1,
            dpr: viewport.2,
            client_name: "browsish-desktop-macos".to_owned(),
        };
        if let Err(err) = sink
            .send(Message::Binary(encode_client_message(&hello).into()))
            .await
        {
            emit(
                &ev_tx,
                &on_wake,
                TransportEvent::State(ConnectionState::Reconnecting {
                    host: endpoint.display_host.clone(),
                    reason: format!("hello failed: {err}"),
                }),
            );
            continue;
        }

        if let Some(url) = pending_initial_url.take() {
            let nav = ClientMessage::Navigate { url };
            let _ = sink
                .send(Message::Binary(encode_client_message(&nav).into()))
                .await;
        }

        emit(
            &ev_tx,
            &on_wake,
            TransportEvent::State(ConnectionState::Connected(endpoint.display_host.clone())),
        );

        let mut fatal_close = false;
        let mut disconnect_reason = String::new();
        let mut switched_target = false;

        loop {
            tokio::select! {
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Binary(data))) => {
                            let wire_bytes = data.len();
                            match decode_server_message(&data) {
                                Ok(msg) => emit(&ev_tx, &on_wake, TransportEvent::Message { msg, wire_bytes }),
                                Err(err) => tracing::warn!(%err, wire_bytes, "failed to decode BVS frame"),
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = sink.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Close(frame))) => {
                            if let Some(cf) = frame {
                                if u16::from(cf.code) == WS_CLOSE_SELF_NESTED {
                                    fatal_close = true;
                                    disconnect_reason = "Blocked: self-nested browsish session".to_owned();
                                } else {
                                    disconnect_reason = format!("closed ({}): {}", cf.code, cf.reason);
                                }
                            } else {
                                disconnect_reason = "connection closed".to_owned();
                            }
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(err)) => {
                            disconnect_reason = format!("{err}");
                            break;
                        }
                        None => {
                            disconnect_reason = "stream ended".to_owned();
                            break;
                        }
                    }
                }
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(TransportCmd::Send(msg)) => {
                            let bytes = encode_client_message(&msg);
                            if let Err(err) = sink.send(Message::Binary(bytes.into())).await {
                                disconnect_reason = format!("send failed: {err}");
                                break;
                            }
                        }
                        Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                            viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                            let resize = ClientMessage::ViewportResize {
                                viewport_w: viewport.0,
                                viewport_h: viewport.1,
                                dpr: viewport.2,
                            };
                            let bytes = encode_client_message(&resize);
                            if let Err(err) = sink.send(Message::Binary(bytes.into())).await {
                                disconnect_reason = format!("resize send failed: {err}");
                                break;
                            }
                        }
                        Some(TransportCmd::Connect { endpoint: next, initial_url }) => {
                            let _ = sink.send(Message::Close(None)).await;
                            target = Some(next);
                            pending_initial_url = initial_url;
                            backoff_ms = 500;
                            switched_target = true;
                            break;
                        }
                        Some(TransportCmd::Disconnect) => {
                            let _ = sink.send(Message::Close(None)).await;
                            target = None;
                            switched_target = true;
                            emit(&ev_tx, &on_wake, TransportEvent::State(ConnectionState::Disconnected));
                            break;
                        }
                        None => {
                            let _ = sink.send(Message::Close(None)).await;
                            return;
                        }
                    }
                }
            }
        }

        if switched_target {
            continue;
        }
        if fatal_close {
            emit(
                &ev_tx,
                &on_wake,
                TransportEvent::State(ConnectionState::Error(disconnect_reason)),
            );
            target = None;
            continue;
        }
        emit(
            &ev_tx,
            &on_wake,
            TransportEvent::State(ConnectionState::Reconnecting {
                host: endpoint.display_host.clone(),
                reason: disconnect_reason,
            }),
        );
        if !wait_or_handle_cmd(
            &mut cmd_rx,
            &mut target,
            &mut pending_initial_url,
            &mut viewport,
            &mut backoff_ms,
            &ev_tx,
            &on_wake,
        )
        .await
        {
            return;
        }
    }
}

async fn wait_or_handle_cmd(
    cmd_rx: &mut mpsc::UnboundedReceiver<TransportCmd>,
    target: &mut Option<RemoteEndpoint>,
    pending_initial_url: &mut Option<String>,
    viewport: &mut (f32, f32, f32),
    backoff_ms: &mut u64,
    ev_tx: &std::sync::mpsc::Sender<TransportEvent>,
    on_wake: &Arc<dyn Fn() + Send + Sync>,
) -> bool {
    let delay = Duration::from_millis(*backoff_ms);
    *backoff_ms = (*backoff_ms * 2).min(5000);
    let sleep = tokio::time::sleep(delay);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return true,
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(TransportCmd::Connect { endpoint, initial_url }) => {
                        *target = Some(endpoint);
                        *pending_initial_url = initial_url;
                        *backoff_ms = 500;
                        return true;
                    }
                    Some(TransportCmd::Disconnect) => {
                        *target = None;
                        emit(ev_tx, on_wake, TransportEvent::State(ConnectionState::Disconnected));
                        return true;
                    }
                    Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                        *viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                    }
                    Some(TransportCmd::Send(_)) => {}
                    None => return false,
                }
            }
        }
    }
}

fn build_ws_request(
    endpoint: &RemoteEndpoint,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    let mut req = endpoint
        .ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid websocket URL: {e}"))?;
    if let Ok(val) = HeaderValue::from_str(&endpoint.origin) {
        req.headers_mut().insert("Origin", val);
    }
    req.headers_mut().insert(
        "User-Agent",
        HeaderValue::from_static("browsish-desktop/0.1 (macOS)"),
    );
    Ok(req)
}
