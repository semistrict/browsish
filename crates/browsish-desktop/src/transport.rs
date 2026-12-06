use std::sync::Arc;
use std::time::Duration;

use bvs_proto::{ClientMessage, ServerMessage, decode_server_message, encode_client_message};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::cloud::{
    self, CloudApiError, CloudInstance, build_http_client, create_instance, discover_cloud_auth,
    list_instances, now_unix_secs, open_system_browser, pick_preferred_instance, refresh_session,
    sign_in_interactive,
};
use crate::config::{RemoteEndpoint, StoredCloudSession};

pub const WS_CLOSE_SELF_NESTED: u16 = 4009;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    Disconnected,
    Authenticating(String),
    Connecting(String),
    Connected(String),
    Reconnecting { host: String, reason: String },
    Error(String),
}

#[derive(Debug)]
pub enum TransportEvent {
    State(ConnectionState),
    CloudReady {
        session: StoredCloudSession,
        instances: Vec<CloudInstance>,
        active_slug: String,
    },
    Message {
        msg: ServerMessage,
        wire_bytes: usize,
    },
}

#[derive(Debug)]
pub enum TransportCmd {
    Connect {
        endpoint: RemoteEndpoint,
        initial_url: Option<String>,
        stored_session: Option<StoredCloudSession>,
        preferred_instance_slug: Option<String>,
    },
    CreateCloudInstance {
        session: StoredCloudSession,
        label: Option<String>,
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

    pub fn connect(
        &self,
        endpoint: RemoteEndpoint,
        initial_url: Option<String>,
        stored_session: Option<StoredCloudSession>,
        preferred_instance_slug: Option<String>,
    ) {
        let _ = self.cmd_tx.send(TransportCmd::Connect {
            endpoint,
            initial_url,
            stored_session,
            preferred_instance_slug,
        });
    }

    pub fn create_cloud_instance(&self, session: StoredCloudSession, label: Option<String>) {
        let _ = self.cmd_tx.send(TransportCmd::CreateCloudInstance { session, label });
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

#[derive(Clone)]
struct PendingTarget {
    endpoint: RemoteEndpoint,
    stored_session: Option<StoredCloudSession>,
    preferred_instance_slug: Option<String>,
    needs_cloud_resolve: bool,
}

async fn resolve_cloud_target(
    http: &reqwest::Client,
    pending: &PendingTarget,
    ev_tx: &std::sync::mpsc::Sender<TransportEvent>,
    on_wake: &Arc<dyn Fn() + Send + Sync>,
) -> Result<RemoteEndpoint, String> {
    if !pending.needs_cloud_resolve || !pending.endpoint.should_probe_cloud_auth() {
        return Ok(pending.endpoint.clone());
    }

    let origin = &pending.endpoint.origin;
    let Some(discovery) = discover_cloud_auth(http, origin).await? else {
        // Direct browsish-server without Bouncer OAuth.
        return Ok(pending.endpoint.clone());
    };

    // 1. Try existing stored session (refreshing proactively if near expiry or on 401).
    let mut active_session: Option<StoredCloudSession> = None;
    let mut inst_list = None;

    if let Some(mut sess) = pending.stored_session.clone() {
        if sess.expires_at_unix <= now_unix_secs().saturating_add(60) {
            if let Ok(refreshed) = refresh_session(http, &sess).await {
                sess = refreshed;
            }
        }
        match list_instances(http, origin, &sess.access_token).await {
            Ok(list) => {
                active_session = Some(sess);
                inst_list = Some(list);
            }
            Err(CloudApiError::Unauthorized) => {
                if let Ok(refreshed) = refresh_session(http, &sess).await {
                    if let Ok(list) = list_instances(http, origin, &refreshed.access_token).await {
                        active_session = Some(refreshed);
                        inst_list = Some(list);
                    }
                }
            }
            Err(CloudApiError::Other(err)) => return Err(err),
        }
    }

    // 2. If not authenticated yet, launch Bouncer OAuth PKCE in the system browser.
    let mut session = match active_session {
        Some(s) => s,
        None => {
            emit(
                ev_tx,
                on_wake,
                TransportEvent::State(ConnectionState::Authenticating(
                    pending.endpoint.display_host.clone(),
                )),
            );
            sign_in_interactive(http, origin, &discovery, open_system_browser).await?
        }
    };

    let mut list = match inst_list {
        Some(l) => l,
        None => list_instances(http, origin, &session.access_token)
            .await
            .map_err(|e| format!("failed to list cloud instances: {e}"))?,
    };

    // 3. Pick preferred/selected instance, or create one automatically if account has none.
    let chosen = if let Some(inst) = pick_preferred_instance(
        &list,
        pending
            .preferred_instance_slug
            .as_deref()
            .or(session.last_instance_slug.as_deref()),
    ) {
        inst.clone()
    } else {
        let created = create_instance(http, origin, &session.access_token, None, true)
            .await
            .map_err(|e| format!("failed to create default cloud browser: {e}"))?;
        list.instances.push(created.clone());
        created
    };

    session.last_instance_slug = Some(chosen.slug.clone());
    emit(
        ev_tx,
        on_wake,
        TransportEvent::CloudReady {
            session,
            instances: list.instances,
            active_slug: chosen.slug.clone(),
        },
    );

    RemoteEndpoint::parse(&chosen.read_write_url)
}

async fn transport_loop(
    mut cmd_rx: mpsc::UnboundedReceiver<TransportCmd>,
    ev_tx: std::sync::mpsc::Sender<TransportEvent>,
    on_wake: Arc<dyn Fn() + Send + Sync>,
    initial_viewport: (f32, f32, f32),
) {
    let http = build_http_client();
    let mut viewport = initial_viewport;
    let mut target: Option<PendingTarget> = None;
    let mut pending_initial_url: Option<String> = None;
    let mut backoff_ms: u64 = 500;

    loop {
        let Some(pending) = target.take() else {
            match cmd_rx.recv().await {
                Some(TransportCmd::Connect {
                    endpoint,
                    initial_url,
                    stored_session,
                    preferred_instance_slug,
                }) => {
                    target = Some(PendingTarget {
                        endpoint,
                        stored_session,
                        preferred_instance_slug,
                        needs_cloud_resolve: true,
                    });
                    pending_initial_url = initial_url;
                    backoff_ms = 500;
                }
                Some(TransportCmd::CreateCloudInstance { mut session, label }) => {
                    emit(
                        &ev_tx,
                        &on_wake,
                        TransportEvent::State(ConnectionState::Connecting(
                            "creating cloud browser".to_owned(),
                        )),
                    );
                    if session.expires_at_unix <= now_unix_secs().saturating_add(60) {
                        if let Ok(refreshed) = refresh_session(&http, &session).await {
                            session = refreshed;
                        }
                    }
                    match create_instance(
                        &http,
                        &session.origin,
                        &session.access_token,
                        label.as_deref(),
                        true,
                    )
                    .await
                    {
                        Ok(created) => {
                            let instances = list_instances(
                                &http,
                                &session.origin,
                                &session.access_token,
                            )
                            .await
                            .map(|l| l.instances)
                            .unwrap_or_else(|_| vec![created.clone()]);
                            session.last_instance_slug = Some(created.slug.clone());
                            emit(
                                &ev_tx,
                                &on_wake,
                                TransportEvent::CloudReady {
                                    session: session.clone(),
                                    instances,
                                    active_slug: created.slug.clone(),
                                },
                            );
                            if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                target = Some(PendingTarget {
                                    endpoint: ep,
                                    stored_session: Some(session),
                                    preferred_instance_slug: Some(created.slug),
                                    needs_cloud_resolve: false,
                                });
                            }
                        }
                        Err(err) => {
                            emit(
                                &ev_tx,
                                &on_wake,
                                TransportEvent::State(ConnectionState::Error(format!(
                                    "Could not create cloud browser: {err}"
                                ))),
                            );
                        }
                    }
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
            TransportEvent::State(ConnectionState::Connecting(
                pending.endpoint.display_host.clone(),
            )),
        );

        let resolved_endpoint = match resolve_cloud_target(&http, &pending, &ev_tx, &on_wake).await {
            Ok(ep) => ep,
            Err(err) => {
                emit(
                    &ev_tx,
                    &on_wake,
                    TransportEvent::State(ConnectionState::Error(err)),
                );
                continue;
            }
        };

        let mut active_target = PendingTarget {
            endpoint: resolved_endpoint.clone(),
            stored_session: pending.stored_session,
            preferred_instance_slug: pending.preferred_instance_slug,
            needs_cloud_resolve: false,
        };

        let req = match build_ws_request(&resolved_endpoint) {
            Ok(r) => r,
            Err(err) => {
                emit(
                    &ev_tx,
                    &on_wake,
                    TransportEvent::State(ConnectionState::Error(err)),
                );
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
                    Some(TransportCmd::Connect {
                        endpoint: next,
                        initial_url,
                        stored_session,
                        preferred_instance_slug,
                    }) => {
                        target = Some(PendingTarget {
                            endpoint: next,
                            stored_session,
                            preferred_instance_slug,
                            needs_cloud_resolve: true,
                        });
                        pending_initial_url = initial_url;
                        backoff_ms = 500;
                    }
                    Some(TransportCmd::CreateCloudInstance { session, label }) => {
                        if let Ok(created) = create_instance(&http, &session.origin, &session.access_token, label.as_deref(), true).await {
                            if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                target = Some(PendingTarget {
                                    endpoint: ep,
                                    stored_session: Some(session),
                                    preferred_instance_slug: Some(created.slug),
                                    needs_cloud_resolve: false,
                                });
                            }
                        }
                    }
                    Some(TransportCmd::Disconnect) => {
                        emit(&ev_tx, &on_wake, TransportEvent::State(ConnectionState::Disconnected));
                    }
                    Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                        viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                        target = Some(active_target.clone());
                    }
                    Some(TransportCmd::Send(_)) => {
                        target = Some(active_target.clone());
                    }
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
                    continue;
                }
                emit(
                    &ev_tx,
                    &on_wake,
                    TransportEvent::State(ConnectionState::Reconnecting {
                        host: resolved_endpoint.display_host.clone(),
                        reason,
                    }),
                );
                target = Some(active_target);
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
                    host: resolved_endpoint.display_host.clone(),
                    reason: format!("hello failed: {err}"),
                }),
            );
            target = Some(active_target);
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
            TransportEvent::State(ConnectionState::Connected(
                resolved_endpoint.display_host.clone(),
            )),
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
                        Some(TransportCmd::Connect {
                            endpoint: next,
                            initial_url,
                            stored_session,
                            preferred_instance_slug,
                        }) => {
                            let _ = sink.send(Message::Close(None)).await;
                            target = Some(PendingTarget {
                                endpoint: next,
                                stored_session,
                                preferred_instance_slug,
                                needs_cloud_resolve: true,
                            });
                            pending_initial_url = initial_url;
                            backoff_ms = 500;
                            switched_target = true;
                            break;
                        }
                        Some(TransportCmd::CreateCloudInstance { mut session, label }) => {
                            let _ = sink.send(Message::Close(None)).await;
                            emit(
                                &ev_tx,
                                &on_wake,
                                TransportEvent::State(ConnectionState::Connecting(
                                    "creating cloud browser".to_owned(),
                                )),
                            );
                            if session.expires_at_unix <= now_unix_secs().saturating_add(60) {
                                if let Ok(refreshed) = refresh_session(&http, &session).await {
                                    session = refreshed;
                                }
                            }
                            match create_instance(&http, &session.origin, &session.access_token, label.as_deref(), true).await {
                                Ok(created) => {
                                    let instances = list_instances(&http, &session.origin, &session.access_token)
                                        .await
                                        .map(|l| l.instances)
                                        .unwrap_or_else(|_| vec![created.clone()]);
                                    session.last_instance_slug = Some(created.slug.clone());
                                    emit(
                                        &ev_tx,
                                        &on_wake,
                                        TransportEvent::CloudReady {
                                            session: session.clone(),
                                            instances,
                                            active_slug: created.slug.clone(),
                                        },
                                    );
                                    if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                        target = Some(PendingTarget {
                                            endpoint: ep,
                                            stored_session: Some(session),
                                            preferred_instance_slug: Some(created.slug),
                                            needs_cloud_resolve: false,
                                        });
                                    }
                                }
                                Err(err) => {
                                    emit(
                                        &ev_tx,
                                        &on_wake,
                                        TransportEvent::State(ConnectionState::Error(format!(
                                            "Could not create cloud browser: {err}"
                                        ))),
                                    );
                                }
                            }
                            switched_target = true;
                            break;
                        }
                        Some(TransportCmd::Disconnect) => {
                            let _ = sink.send(Message::Close(None)).await;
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
            continue;
        }
        emit(
            &ev_tx,
            &on_wake,
            TransportEvent::State(ConnectionState::Reconnecting {
                host: resolved_endpoint.display_host.clone(),
                reason: disconnect_reason,
            }),
        );
        // Re-resolve if we came from a cloud session (e.g. token rotated), else reconnect directly.
        active_target.needs_cloud_resolve = false;
        target = Some(active_target);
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
    target: &mut Option<PendingTarget>,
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
                    Some(TransportCmd::Connect {
                        endpoint,
                        initial_url,
                        stored_session,
                        preferred_instance_slug,
                    }) => {
                        *target = Some(PendingTarget {
                            endpoint,
                            stored_session,
                            preferred_instance_slug,
                            needs_cloud_resolve: true,
                        });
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
                    Some(TransportCmd::Send(_)) | Some(TransportCmd::CreateCloudInstance { .. }) => {}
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

#[allow(dead_code)]
fn _keep_cloud_ref() {
    let _ = cloud::now_unix_secs;
}
