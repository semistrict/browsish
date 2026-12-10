//! Adoption of browser surfaces that Chrome creates on its own: tabs opened by pages or
//! extensions (window.open, target=_blank, chrome.tabs.create, options pages, auth flows),
//! extension action popups, side panels and offscreen documents.
//!
//! Chrome announces each with a `target.created` host event carrying a tab id from its own
//! id range. Browsish creates a session for it, then asks Chrome to attach DevTools and BVS
//! capture, so every surface is streamed and automatable exactly like a Browsish-opened tab.

use std::ffi::c_char;
use std::path::PathBuf;
use std::sync::Arc;

use bvs_producer_chromium::ChromiumSession;
use bvs_proto::TabKind;
use serde_json::{Value, json};

use crate::{AppState, ProducerBackend, TabEntry, inproc_tab_handles};

/// Chrome assigns ids from here up to the targets it creates (see
/// `BrowsishChromeHost::next_adopted_tab_id_`); Browsish-opened tabs count up from 1.
const CHROME_CREATED_TAB_ID_BASE: u32 = 1 << 30;

pub(crate) fn is_chrome_created(tab_id: u32) -> bool {
    tab_id >= CHROME_CREATED_TAB_ID_BASE
}

/// Handles a per-tab event from the browser host: target lifecycle, and favicons.
pub(crate) async fn handle_tab_event(state: &Arc<AppState>, event: &Value) {
    match event.get("event").and_then(Value::as_str) {
        Some("target.created") => adopt_chrome_target(state, event).await,
        Some("target.attached") => record_devtools_id(state, event),
        Some("tab.favicon") => set_favicon(state, event),
        Some("tab.navigation_blocked") => {
            let tab_id = event.get("tab_id").and_then(Value::as_u64).unwrap_or(0);
            let url = event.get("url").and_then(Value::as_str).unwrap_or("");
            let sites = event.get("sites");
            tracing::info!(tab_id, %url, ?sites, "Chrome site lock blocked off-site navigation");
            state.chrome_bridge.emit_event(json!({
                "type": "tab.navigation_blocked",
                "tab_id": tab_id,
                "url": url,
                "sites": sites,
            }));
        }
        Some("download.completed") => record_chrome_download(state, event),
        other => tracing::warn!(?other, "unexpected tab event"),
    }
}

/// Registers a profile-wide completed Chrome download (from any tab, target=_blank, PDF viewer,
/// background tab, or extension) and broadcasts `DownloadReady` to connected whole-browser clients.
fn record_chrome_download(state: &AppState, event: &Value) {
    let (Some(guid), Some(raw_path)) = (
        event.get("guid").and_then(Value::as_str).filter(|s| !s.is_empty()),
        event.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()),
    ) else {
        return;
    };
    let path = PathBuf::from(raw_path);
    if !path.is_file() {
        tracing::warn!(%guid, path = %path.display(), "download.completed path missing on disk");
        return;
    }
    let filename = event
        .get("filename")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("download.bin")
        .to_owned();
    let fallback_size = event
        .get("size_bytes")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f.max(0.0) as u64)))
        .unwrap_or(0);
    let size_bytes = std::fs::metadata(&path)
        .map(|m| m.len())
        .unwrap_or(fallback_size);
    if let Some(rec) = state
        .downloads
        .register(guid.to_owned(), path, filename, size_bytes)
    {
        tracing::info!(
            download_id = %rec.download_id,
            filename = %rec.filename,
            size_bytes = rec.size_bytes,
            "registered completed Chrome download"
        );
    }
}

/// Shows the favicon the browser downloaded for a tab (a `data:` URL, empty for none).
fn set_favicon(state: &AppState, event: &Value) {
    let (Some(tab_id), Some(data_url)) = (
        event.get("tab_id").and_then(Value::as_u64),
        event.get("data_url").and_then(Value::as_str),
    ) else {
        return;
    };
    let session = u32::try_from(tab_id)
        .ok()
        .and_then(|id| state.tab_pool.lock().unwrap().session_by_id(id));
    if let Some(session) = session {
        session.set_favicon(data_url);
    }
}

fn record_devtools_id(state: &AppState, event: &Value) {
    let (Some(tab_id), Some(devtools_id)) = (
        event.get("tab_id").and_then(Value::as_u64),
        event.get("devtools_id").and_then(Value::as_str),
    ) else {
        return;
    };
    state
        .tab_pool
        .lock()
        .unwrap()
        .devtools_ids
        .insert(tab_id as u32, devtools_id.to_owned());
}

async fn adopt_chrome_target(state: &Arc<AppState>, event: &Value) {
    let ProducerBackend::InProcess(host) = &state.backend else {
        return;
    };
    let host = *host;
    let Some(raw_id) = event.get("tab_id").and_then(Value::as_u64) else {
        tracing::warn!(?event, "target.created without tab_id");
        return;
    };
    let Ok(tab_id) = u32::try_from(raw_id) else {
        tracing::warn!(raw_id, "target id out of range");
        return;
    };
    let kind = event
        .get("kind")
        .and_then(Value::as_str)
        .and_then(TabKind::parse)
        .unwrap_or(TabKind::Tab);
    let url = event.get("url").and_then(Value::as_str).unwrap_or("");
    let activate = event.get("activate").and_then(Value::as_bool).unwrap_or(false);
    let opener_tab_id = event
        .get("opener_tab_id")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
        })
        .and_then(|id| u32::try_from(id).ok());
    let extension_id = event
        .get("extension_id")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let send_cdp_cb = host.send_cdp;
    let close_tab_cb = host.close_tab;
    let (session, handle) = ChromiumSession::from_in_process(
        url,
        Arc::clone(&state.display),
        Some(state.meta_notify_tx.clone()),
        state.page_open_tab_tx(),
        Some(Arc::clone(&state.downloads)),
        move |json_str| {
            send_cdp_cb(raw_id, json_str.as_ptr().cast::<c_char>(), json_str.len());
        },
        move || {
            inproc_tab_handles().lock().unwrap().remove(&raw_id);
            close_tab_cb(raw_id);
        },
    );
    inproc_tab_handles().lock().unwrap().insert(raw_id, handle);

    if let Err(err) = state
        .chrome_bridge
        .call_host(json!({ "cmd": "attach_target", "tab_id": raw_id }))
        .await
    {
        tracing::info!(tab_id, kind = kind.as_str(), %err, "Chrome target went away before attach");
        state.tab_pool.lock().unwrap().closed_before_adoption.remove(&tab_id);
        drop(session);
        return;
    }

    session.set_ui_event_tx(tab_id, state.ui_event_tx.clone());
    if kind == TabKind::Tab {
        let (w, h, _) = state.tab_pool.lock().unwrap().last_viewport;
        session.initialize_in_process(w, h);
    } else {
        session.initialize_in_process_native_viewport();
    }
    state.apply_environment(&session);

    {
        let mut pool = state.tab_pool.lock().unwrap();
        if pool.closed_before_adoption.remove(&tab_id) {
            drop(pool);
            tracing::info!(tab_id, kind = kind.as_str(), "Chrome target closed during adoption");
            drop(session);
            return;
        }
        pool.tabs.push(TabEntry {
            tab_id,
            session: Arc::new(session),
            kind,
            extension_id: extension_id.clone(),
        });
    }
    let opened_by_visitor = if kind == TabKind::Tab {
        crate::tab_link::on_chrome_tab_adopted(state, tab_id, opener_tab_id)
    } else {
        false
    };
    {
        let mut pool = state.tab_pool.lock().unwrap();
        if kind == TabKind::Tab && pool.active_tab_id == 0 {
            pool.active_tab_id = tab_id;
        } else if kind == TabKind::Tab && activate && !opened_by_visitor {
            pool.active_tab_id = tab_id;
        } else if kind == TabKind::Tab && activate {
            // Chrome already activated it in its own tab strip.
            let keep = pool.active_tab_id;
            drop(pool);
            state.activate_chrome_tab(keep);
        }
    }
    tracing::info!(tab_id, kind = kind.as_str(), %url, activate, "adopted Chrome-created target");
    state.chrome_bridge.emit_event(json!({
        "type": "target.created",
        "tab_id": tab_id,
        "kind": kind.as_str(),
        "url": url,
        "extension_id": extension_id,
    }));
    state.bump_tab_list();
}
