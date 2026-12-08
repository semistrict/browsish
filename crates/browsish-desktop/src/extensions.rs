use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bvs_proto::{ClientMessage, decode_server_message, encode_client_message};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::config::RemoteEndpoint;
use crate::transport::TransportEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SurfaceSlot {
    Popup = 1,
    SidePanel = 2,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExtensionActionState {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub badge_text: String,
    #[serde(default)]
    pub badge_background_color: String,
    #[serde(default)]
    pub badge_text_color: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub popup_url: Option<String>,
    #[serde(default)]
    pub icon_data_url: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExtensionRecord {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub is_component: bool,
    #[serde(default)]
    pub icon_data_url: Option<String>,
    #[serde(default)]
    pub options_url: Option<String>,
    #[serde(default)]
    pub action: Option<ExtensionActionState>,
}

#[derive(Debug, Deserialize)]
struct ExtensionsListResponse {
    #[serde(default)]
    extensions: Vec<ExtensionRecord>,
}

pub async fn fetch_extensions(
    client: &Client,
    endpoint: &RemoteEndpoint,
) -> Result<Vec<ExtensionRecord>, String> {
    let url = endpoint.api_url("api/extensions");
    let resp = crate::link_grants::attach_to_http(client.get(&url), &url)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("fetch extensions failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GET /api/extensions returned {}", resp.status()));
    }
    let parsed: ExtensionsListResponse = resp
        .json()
        .await
        .map_err(|e| format!("invalid extensions JSON: {e}"))?;
    Ok(parsed.extensions)
}

async fn post_ext_json(
    client: &Client,
    endpoint: &RemoteEndpoint,
    subpath: &str,
    body: serde_json::Value,
) -> Result<(), String> {
    let url = endpoint.api_url(subpath);
    let resp = crate::link_grants::attach_to_http(client.post(&url), &url)
        .header("Origin", &endpoint.origin)
        .json(&body)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("POST {subpath} failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("POST {subpath} returned {}", resp.status()));
    }
    Ok(())
}

pub async fn click_extension_action(
    client: &Client,
    endpoint: &RemoteEndpoint,
    extension_id: &str,
    tab_id: u32,
) -> Result<(), String> {
    let mut body = serde_json::Map::new();
    if tab_id != 0 {
        body.insert("tab_id".to_owned(), serde_json::json!(tab_id));
    }
    post_ext_json(
        client,
        endpoint,
        &format!("api/extensions/{extension_id}/action"),
        serde_json::Value::Object(body),
    )
    .await
}

pub async fn close_extension_popup(
    client: &Client,
    endpoint: &RemoteEndpoint,
) -> Result<(), String> {
    post_ext_json(
        client,
        endpoint,
        "api/extensions/popup/close",
        serde_json::json!({}),
    )
    .await
}

pub async fn toggle_extension_side_panel(
    client: &Client,
    endpoint: &RemoteEndpoint,
    extension_id: &str,
    tab_id: u32,
) -> Result<(), String> {
    let mut body = serde_json::Map::new();
    if tab_id != 0 {
        body.insert("tab_id".to_owned(), serde_json::json!(tab_id));
    }
    post_ext_json(
        client,
        endpoint,
        &format!("api/extensions/{extension_id}/side-panel"),
        serde_json::Value::Object(body),
    )
    .await
}

pub async fn reload_extension(
    client: &Client,
    endpoint: &RemoteEndpoint,
    extension_id: &str,
) -> Result<(), String> {
    post_ext_json(
        client,
        endpoint,
        &format!("api/extensions/{extension_id}/reload"),
        serde_json::json!({}),
    )
    .await
}

pub async fn set_extension_enabled(
    client: &Client,
    endpoint: &RemoteEndpoint,
    extension_id: &str,
    enabled: bool,
) -> Result<(), String> {
    let op = if enabled { "enable" } else { "disable" };
    post_ext_json(
        client,
        endpoint,
        &format!("api/extensions/{extension_id}/{op}"),
        serde_json::json!({}),
    )
    .await
}

/// Derives `<ws_base>ws/surface?tab=<tab_id>` from an active session endpoint.
pub fn surface_ws_url(endpoint: &RemoteEndpoint, tab_id: u32) -> String {
    let base_no_query = endpoint
        .ws_url
        .split('?')
        .next()
        .unwrap_or(&endpoint.ws_url);
    format!("{base_no_query}/surface?tab={tab_id}")
}

/// Runs a dedicated `/ws/surface?tab=<tab_id>` BVS connection for an extension popup or side panel.
pub async fn run_surface_stream(
    slot: SurfaceSlot,
    tab_id: u32,
    endpoint: RemoteEndpoint,
    initial_viewport: (f32, f32, f32),
    mut rx_out: mpsc::UnboundedReceiver<ClientMessage>,
    ev_tx: std::sync::mpsc::Sender<TransportEvent>,
    wake_flag: Arc<AtomicBool>,
    on_wake: Arc<dyn Fn() + Send + Sync>,
) {
    let emit = |event: TransportEvent| {
        if ev_tx.send(event).is_ok() && !wake_flag.swap(true, Ordering::AcqRel) {
            on_wake();
        }
    };

    let ws_url = surface_ws_url(&endpoint, tab_id);
    let Ok(mut req) = ws_url.as_str().into_client_request() else {
        emit(TransportEvent::SurfaceClosed { slot, tab_id });
        return;
    };
    if let Ok(val) = HeaderValue::from_str(&endpoint.origin) {
        req.headers_mut().insert("Origin", val);
    }
    req.headers_mut().insert(
        "User-Agent",
        HeaderValue::from_static("Browsish/0.1 (macOS)"),
    );
    crate::link_grants::attach_to(&mut req);

    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(64 * 1024 * 1024);
    cfg.max_frame_size = Some(64 * 1024 * 1024);

    let Ok((ws_stream, _)) = tokio_tungstenite::connect_async_with_config(req, Some(cfg), false).await
    else {
        emit(TransportEvent::SurfaceClosed { slot, tab_id });
        return;
    };
    let (mut sink, mut stream) = ws_stream.split();

    let hello = ClientMessage::ClientHello {
        viewport_w: initial_viewport.0.max(1.0),
        viewport_h: initial_viewport.1.max(1.0),
        dpr: initial_viewport.2.max(1.0),
        client_name: "Browsish-macos-surface".to_owned(),
    };
    if sink
        .send(Message::Binary(encode_client_message(&hello).into()))
        .await
        .is_err()
    {
        emit(TransportEvent::SurfaceClosed { slot, tab_id });
        return;
    }

    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        let wire_bytes = data.len();
                        if let Ok(msg) = decode_server_message(&data) {
                            emit(TransportEvent::SurfaceMessage { slot, tab_id, msg, wire_bytes });
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = sink.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
            out = rx_out.recv() => {
                match out {
                    Some(msg) => {
                        if sink.send(Message::Binary(encode_client_message(&msg).into())).await.is_err() {
                            break;
                        }
                    }
                    None => {
                        let _ = sink.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
        }
    }

    emit(TransportEvent::SurfaceClosed { slot, tab_id });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_surface_ws_url_for_capability_and_local_endpoints() {
        let ep = RemoteEndpoint::parse("https://browsish.semistrict.com/i/rw.abc.sig/").unwrap();
        assert_eq!(
            surface_ws_url(&ep, 42),
            "wss://browsish.semistrict.com/i/rw.abc.sig/ws/surface?tab=42"
        );
        let local = RemoteEndpoint::parse("http://127.0.0.1:4747/ws?tab=1").unwrap();
        assert_eq!(
            surface_ws_url(&local, 7),
            "ws://127.0.0.1:4747/ws/surface?tab=7"
        );
    }
}
