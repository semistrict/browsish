//! DevTools protocol sessions for agents (`/api/cdp`) and the DevTools frontend.
//!
//! In full Chrome each connection gets a session of its own ([`Inspector`]) that Chromium
//! holds to the same limits as a `--remote-debugging-port` client: its domain state never
//! collides with the trusted session that streams the tab, and it cannot reach a password
//! manager (see [`crate::inspection`]). `headless_shell` has no such sessions, nor
//! extensions; there a connection shares the tab's own.

use std::collections::HashMap;
use std::ffi::c_char;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use bvs_producer_chromium::{CdpProxyHandle, ChromiumError};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::chrome_api::ChromeBridge;
use crate::inspection::{InspectableTab, NotInspectable};
use crate::{AppState, ProducerBackend, devtools, json_resp};

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/cdp/json", get(cdp_json_list))
        .route("/api/cdp/json/list", get(cdp_json_list))
        .route("/api/cdp/json/version", get(cdp_json_version))
        .route("/api/cdp", get(active_tab_cdp_ws))
        .route("/api/tabs/{id}/cdp", get(tab_cdp_ws))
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
                    "kind": t.kind.as_str(),
                    "title": meta.title,
                    "type": "page",
                    "url": meta.url,
                    "vault": state.is_vault_tab(t),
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

async fn active_tab_cdp_ws(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> Response {
    connect(ws, state, None, CdpClient::Agent).await
}

async fn tab_cdp_ws(
    AxumPath(id): AxumPath<u32>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    connect(ws, state, Some(id), CdpClient::Agent).await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CdpClient {
    Agent,
    /// The DevTools frontend, which resets emulated media it was never asked to change.
    DevTools,
}

/// Connects a WebSocket client to a DevTools session on the tab `tab_id`, or the active one.
pub(crate) async fn connect(
    ws: WebSocketUpgrade,
    state: Arc<AppState>,
    tab_id: Option<u32>,
    client: CdpClient,
) -> Response {
    let tab = match state.inspectable_tab(tab_id) {
        Ok(tab) => tab,
        Err(refused) => return refused.into_response(),
    };
    let session = match CdpSession::open(&state, &tab).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    ws.on_upgrade(async move |socket| {
        relay(socket, &state, session, client).await;
        // Chromium drops a closed session's emulation, the client environment's included
        // (color scheme, time zone).
        state.apply_environment(&tab.session);
    })
}

enum CdpSession {
    Own(Inspector),
    Shared(CdpProxyHandle),
}

impl CdpSession {
    async fn open(state: &AppState, tab: &InspectableTab) -> Result<Self, Response> {
        let ProducerBackend::InProcess(host) = &state.backend else {
            return Ok(Self::Shared(tab.session.open_cdp_proxy()));
        };
        let Some(send) = host.send_inspector else {
            return Ok(Self::Shared(tab.session.open_cdp_proxy()));
        };
        Inspector::open(&state.chrome_bridge, tab.tab_id, send)
            .await
            .map(Self::Own)
    }

    fn send(&self, json: &str) -> Result<(), ChromiumError> {
        match self {
            Self::Own(inspector) => {
                inspector.send(json);
                Ok(())
            }
            Self::Shared(proxy) => proxy.send_raw(json),
        }
    }

    /// The next message, or `None` once the session has ended.
    async fn recv(&mut self) -> Option<String> {
        match self {
            Self::Own(inspector) => inspector.messages.recv().await,
            Self::Shared(proxy) => proxy.recv().await,
        }
    }
}

type SendInspector = extern "C" fn(inspector_id: u64, json: *const c_char, json_len: usize);

/// An `InspectorSession` in the browser process (`chromium/browsish_capture/`).
struct Inspector {
    id: u64,
    send: SendInspector,
    messages: mpsc::UnboundedReceiver<String>,
    bridge: Arc<ChromeBridge>,
}

fn inspector_sinks() -> &'static Mutex<HashMap<u64, mpsc::UnboundedSender<String>>> {
    static SINKS: OnceLock<Mutex<HashMap<u64, mpsc::UnboundedSender<String>>>> = OnceLock::new();
    SINKS.get_or_init(Mutex::default)
}

/// Hands an inspector session's message to its connection; `None` ends it.
pub(crate) fn on_inspector_message(inspector_id: u64, json: Option<&str>) {
    let mut sinks = inspector_sinks().lock().unwrap();
    match json {
        Some(json) => {
            if let Some(sink) = sinks.get(&inspector_id) {
                let _ = sink.send(json.to_owned());
            }
        }
        None => {
            sinks.remove(&inspector_id);
        }
    }
}

impl Inspector {
    async fn open(
        bridge: &Arc<ChromeBridge>,
        tab_id: u32,
        send: SendInspector,
    ) -> Result<Self, Response> {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let (sink, messages) = mpsc::unbounded_channel();
        inspector_sinks().lock().unwrap().insert(id, sink);
        // From here on dropping it closes the session.
        let inspector = Self { id, send, messages, bridge: Arc::clone(bridge) };
        let reply = bridge
            .call_host(json!({ "cmd": "open_inspector", "inspector_id": id, "tab_id": tab_id }))
            .await
            .map_err(|err| json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err })))?;
        if reply["attached"] == json!(true) {
            Ok(inspector)
        } else {
            Err(NotInspectable::Vault(tab_id).into_response())
        }
    }

    fn send(&self, json: &str) {
        (self.send)(self.id, json.as_ptr().cast(), json.len());
    }
}

impl Drop for Inspector {
    fn drop(&mut self) {
        inspector_sinks().lock().unwrap().remove(&self.id);
        self.bridge
            .send_fire_and_forget(json!({ "cmd": "close_inspector", "inspector_id": self.id }));
    }
}

async fn relay(socket: WebSocket, state: &AppState, mut session: CdpSession, client: CdpClient) {
    let _client = state.activity.enter_client();
    let (mut ws_tx, mut ws_rx) = socket.split();

    loop {
        tokio::select! {
            incoming = ws_rx.next() => {
                let reply = match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        // An agent driving the browser over CDP is using it.
                        state.activity.record_input();
                        let rewritten = (client == CdpClient::DevTools)
                            .then(|| {
                                let environment = state.environment.lock().unwrap();
                                devtools::preserve_environment_color_scheme(
                                    txt.as_str(),
                                    environment.current().color_scheme_str(),
                                )
                            })
                            .flatten();
                        match session.send(rewritten.as_deref().unwrap_or(txt.as_str())) {
                            Ok(()) => continue,
                            Err(err) => Message::Text(
                                json!({ "error": { "code": -32600, "message": err.to_string() } })
                                    .to_string()
                                    .into(),
                            ),
                        }
                    }
                    Some(Ok(Message::Ping(data))) => Message::Pong(data),
                    // CDP is JSON over text.
                    Some(Ok(Message::Pong(_) | Message::Binary(_))) => continue,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                };
                if ws_tx.send(reply).await.is_err() {
                    break;
                }
            }
            outgoing = session.recv() => {
                let Some(json) = outgoing else {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    break;
                };
                if ws_tx.send(Message::Text(json.into())).await.is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn inspector_messages_reach_their_own_connection_until_chromium_closes_it() {
        let (sink, mut messages) = mpsc::unbounded_channel();
        let (other_sink, mut other) = mpsc::unbounded_channel();
        let (id, other_id) = (u64::MAX, u64::MAX - 1);
        inspector_sinks()
            .lock()
            .unwrap()
            .extend([(id, sink), (other_id, other_sink)]);

        on_inspector_message(id, Some(r#"{"id":1}"#));
        on_inspector_message(id, None);
        on_inspector_message(id, Some(r#"{"id":2}"#));

        assert_eq!(messages.recv().await.as_deref(), Some(r#"{"id":1}"#));
        assert_eq!(messages.recv().await, None, "the session has ended");
        assert!(other.try_recv().is_err(), "another session hears nothing");
        inspector_sinks().lock().unwrap().remove(&other_id);
    }
}
