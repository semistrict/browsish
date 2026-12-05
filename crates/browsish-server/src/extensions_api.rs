//! HTTP API for Chrome extensions: install from the Chrome Web Store or a `.crx`, load and
//! reload unpacked extensions (local directory or uploaded zip), and drive the browser-level
//! UI an extension uses — toolbar action, popup, pinning, keyboard commands, context menus,
//! site access, side panel, options page — plus service worker lifecycle and logs.
//!
//! Every browser-level interaction is performed by Chrome itself through the same code a
//! real user gesture runs (see `BrowsishExtensionsHost` on the Chromium side).

use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use base64::Engine as _;
use bvs_proto::TabKind;
use serde_json::{Value, json};

use crate::{AppState, TabEntry, chrome_api, json_resp, open_tab_session};

/// Uploaded unpacked extensions are extracted under `<profile>/browsish-extensions/unpacked/<slot>`.
/// A slot path never changes, so the extension id (derived from the path unless the manifest
/// has a `key`) stays the same across reloads and re-uploads.
const UNPACKED_DIR: &str = "unpacked";
const MAX_UNPACKED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_UNPACKED_ENTRIES: usize = 50_000;
const POPUP_WAIT: Duration = Duration::from_secs(5);

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/extensions", get(list_extensions))
        .route("/api/extensions/install", post(install_extension))
        .route("/api/extensions/unpacked", post(load_unpacked))
        .route("/api/extensions/surfaces", get(list_surfaces))
        .route("/api/extensions/{id}", get(get_extension).delete(uninstall_extension))
        .route("/api/extensions/{id}/enable", post(enable_extension))
        .route("/api/extensions/{id}/disable", post(disable_extension))
        .route("/api/extensions/{id}/reload", post(reload_extension))
        .route("/api/extensions/{id}/action", post(click_action))
        .route("/api/extensions/popup/close", post(close_popup))
        .route("/api/extensions/{id}/pin", post(set_pinned))
        .route("/api/extensions/{id}/commands/{command}", post(run_command))
        .route("/api/extensions/{id}/context-menu", post(context_menu))
        .route("/api/extensions/{id}/site-access", put(set_site_access))
        .route("/api/extensions/{id}/side-panel", post(toggle_side_panel))
        .route("/api/extensions/{id}/options", post(open_options))
        .route("/api/extensions/{id}/service-worker", get(service_worker_status))
        .route("/api/extensions/{id}/service-worker/{op}", post(service_worker_op))
        .route("/api/extensions/{id}/logs", get(get_logs).delete(clear_logs))
}

/// An API error: an HTTP status and a message, rendered as `{"error": message}`.
struct ApiError {
    status: StatusCode,
    message: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        json_resp(self.status, json!({ "error": self.message }))
    }
}

type ApiResult = Result<Response, ApiError>;

fn error(status: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError {
        status,
        message: message.into(),
    }
}

fn ok(body: Value) -> ApiResult {
    Ok(json_resp(StatusCode::OK, body))
}

fn host_error_status(err: &str) -> StatusCode {
    if err.contains("not found") || err.contains("is gone") {
        StatusCode::NOT_FOUND
    } else if err.contains("timed out") {
        StatusCode::GATEWAY_TIMEOUT
    } else if err.contains("unavailable") {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::UNPROCESSABLE_ENTITY
    }
}

fn require_chrome(state: &AppState) -> Result<(), ApiError> {
    if state.chrome_bridge.has_chrome_host() {
        Ok(())
    } else {
        Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Chrome extensions require full Chrome mode",
        ))
    }
}

async fn call_host(state: &AppState, cmd: Value) -> Result<Value, ApiError> {
    require_chrome(state)?;
    state
        .chrome_bridge
        .call_host(cmd)
        .await
        .map_err(|err| error(host_error_status(&err), err))
}

fn parse_json(body: &[u8]) -> Result<Value, ApiError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(json!({}));
    }
    serde_json::from_slice(body).map_err(|_| error(StatusCode::BAD_REQUEST, "invalid JSON body"))
}

/// The browser tab an extension interaction applies to: the requested one, which must be an
/// open browser tab, else the active browser tab (never an extension popup or side panel).
fn resolve_page_tab(state: &AppState, requested: Option<u32>) -> Result<Option<u32>, ApiError> {
    let pool = state.tab_pool.lock().unwrap();
    match requested {
        None => Ok(pool.active_page_tab_id()),
        Some(tab_id) if pool.is_page_tab(tab_id) => Ok(Some(tab_id)),
        Some(tab_id) => Err(error(
            StatusCode::NOT_FOUND,
            format!("tab {tab_id} is not an open browser tab"),
        )),
    }
}

fn page_tab_id(state: &AppState, params: &Value) -> Result<Option<u32>, ApiError> {
    let requested = match params.get("tab_id") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "`tab_id` must be a tab id"))?,
        ),
    };
    resolve_page_tab(state, requested)
}

fn query_tab_id(
    state: &AppState,
    query: &HashMap<String, String>,
) -> Result<Option<u32>, ApiError> {
    let requested = query
        .get("tab_id")
        .map(|v| {
            v.parse::<u32>()
                .map_err(|_| error(StatusCode::BAD_REQUEST, "`tab_id` must be a tab id"))
        })
        .transpose()?;
    resolve_page_tab(state, requested)
}

fn with_tab(mut cmd: Value, tab_id: Option<u32>) -> Value {
    if let (Some(tab_id), Some(obj)) = (tab_id, cmd.as_object_mut()) {
        obj.insert("tab_id".to_owned(), json!(tab_id));
    }
    cmd
}

fn emit_changed(state: &AppState, action: &str, extension_id: &str, extension: Option<&Value>) {
    state.chrome_bridge.emit_event(json!({
        "type": "extensions.changed",
        "action": action,
        "extension_id": extension_id,
        "extension": extension.cloned().unwrap_or(Value::Null),
    }));
}

async fn list_extensions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    if !state.chrome_bridge.has_chrome_host() {
        return ok(json!({ "extensions": [], "full_chrome": false }));
    }
    let tab_id = query_tab_id(&state, &query)?;
    ok(call_host(&state, with_tab(json!({ "cmd": "list_extensions" }), tab_id)).await?)
}

async fn get_extension(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let tab_id = query_tab_id(&state, &query)?;
    ok(call_host(&state, with_tab(json!({ "cmd": "get_extension", "id": id }), tab_id)).await?)
}

/// Installs a packed extension from the Chrome Web Store (`store_id_or_url`) or a `.crx`
/// (`crx_base64` + `filename`, or a local `crx_path`).
async fn install_extension(State(state): State<Arc<AppState>>, body: Bytes) -> ApiResult {
    state.touch_activity();
    require_chrome(&state)?;
    let parsed = parse_json(&body)?;
    let stage_dir = state.chrome_bridge.extension_stage_dir();
    let crx_path = if let Some(path) = parsed.get("crx_path").and_then(Value::as_str) {
        PathBuf::from(path)
    } else if let Some(crx_b64) = parsed.get("crx_base64").and_then(Value::as_str) {
        let filename = parsed.get("filename").and_then(Value::as_str);
        chrome_api::write_crx_base64(crx_b64, filename, &stage_dir)
            .await
            .map_err(|err| error(StatusCode::BAD_REQUEST, err))?
    } else if let Some(store_input) = parsed
        .get("store_id_or_url")
        .or_else(|| parsed.get("id"))
        .or_else(|| parsed.get("url"))
        .and_then(Value::as_str)
    {
        let ext_id = chrome_api::extract_extension_id(store_input).ok_or_else(|| {
            error(
                StatusCode::BAD_REQUEST,
                "invalid Chrome Web Store extension ID or URL (expected 32-char a-p ID)",
            )
        })?;
        chrome_api::download_cws_crx(&ext_id, &stage_dir)
            .await
            .map_err(|err| error(StatusCode::BAD_GATEWAY, err))?
    } else {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "provide store_id_or_url, crx_base64 or crx_path (unpacked extensions: POST /api/extensions/unpacked)",
        ));
    };
    let cmd = json!({ "cmd": "install_crx", "path": crx_path.to_string_lossy() });
    let reply = call_host(&state, cmd).await?;
    let ext = reply.get("extension");
    let id = ext.and_then(|e| e.get("id")).and_then(Value::as_str).unwrap_or("");
    emit_changed(&state, "installed", id, ext);
    ok(reply)
}

fn is_zip_request(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let ct = ct.to_ascii_lowercase();
            ct.starts_with("application/zip")
                || ct.starts_with("application/x-zip")
                || ct.starts_with("application/octet-stream")
        })
}

/// A request's JSON parameters and optional zip archive: the raw body for zip content
/// types, otherwise the `zip_base64` JSON field.
fn parse_upload(headers: &HeaderMap, body: &Bytes) -> Result<(Value, Option<Vec<u8>>), ApiError> {
    if is_zip_request(headers) {
        return Ok((json!({}), Some(body.to_vec())));
    }
    let parsed = parse_json(body)?;
    let zip = match parsed.get("zip_base64").and_then(Value::as_str) {
        Some(b64) => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| error(StatusCode::BAD_REQUEST, format!("invalid zip_base64: {e}")))?,
        ),
        None => None,
    };
    Ok((parsed, zip))
}

/// The directory uploads are staged in, with symlinks resolved: Chrome records an unpacked
/// extension's path in canonical form, and staged paths are compared against it.
fn staging_root(state: &AppState) -> Result<PathBuf, ApiError> {
    let root = state.chrome_bridge.extension_stage_dir().join(UNPACKED_DIR);
    std::fs::create_dir_all(&root)
        .and_then(|()| std::fs::canonicalize(&root))
        .map_err(|e| {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("staging directory {}: {e}", root.display()),
            )
        })
}

async fn stage_zip(root: PathBuf, slot: Option<String>, zip: Vec<u8>) -> Result<PathBuf, ApiError> {
    tokio::task::spawn_blocking(move || stage_unpacked_zip(&root, slot.as_deref(), &zip))
        .await
        .map_err(|err| error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()))?
        .map_err(|err| error(StatusCode::BAD_REQUEST, err))
}

/// Loads an unpacked extension, like "Load unpacked" in `chrome://extensions` with
/// developer mode on.
///
/// - Local directory (standalone mode): JSON `{"path": "/abs/path/to/dist"}`. Chrome reads
///   the directory in place, so `reload` picks up a rebuild directly.
/// - Upload (remote sessions): a zip body (`Content-Type: application/zip`) or JSON
///   `{"zip_base64": "...", "name": "slot"}`. `?name=` / `name` picks a stable slot;
///   it defaults to the manifest name. Uploading to the same slot again replaces the
///   files and reloads the extension with the same id.
async fn load_unpacked(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    require_chrome(&state)?;
    let (parsed, zip) = parse_upload(&headers, &body)?;
    let (dir, staged) = if let Some(zip) = zip {
        let slot = query
            .get("name")
            .map(String::as_str)
            .or_else(|| parsed.get("name").and_then(Value::as_str))
            .map(str::to_owned);
        (stage_zip(staging_root(&state)?, slot, zip).await?, true)
    } else if let Some(path) = parsed.get("path").and_then(Value::as_str) {
        let dir = PathBuf::from(path);
        if !dir.is_absolute() {
            return Err(error(StatusCode::BAD_REQUEST, "path must be absolute"));
        }
        if !dir.join("manifest.json").is_file() {
            return Err(error(
                StatusCode::BAD_REQUEST,
                format!("no manifest.json in {}", dir.display()),
            ));
        }
        (dir, false)
    } else {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "provide a local `path`, a zip body (Content-Type: application/zip), or `zip_base64`",
        ));
    };

    let cmd = json!({ "cmd": "load_unpacked", "path": dir.to_string_lossy() });
    let mut reply = call_host(&state, cmd).await?;
    let ext = reply.get("extension").cloned();
    let id = ext.as_ref().and_then(|e| e.get("id")).and_then(Value::as_str).unwrap_or("");
    emit_changed(&state, "loaded", id, ext.as_ref());
    reply["staged"] = json!(staged);
    ok(reply)
}

/// Reloads an unpacked extension (the Reload button in `chrome://extensions`) without
/// touching the profile or session. For uploaded extensions, a zip body (or `zip_base64`)
/// first replaces the staged files.
async fn reload_extension(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    let (_, zip) = parse_upload(&headers, &body)?;
    if let Some(zip) = zip {
        let current = call_host(&state, json!({ "cmd": "get_extension", "id": id })).await?;
        let path = current
            .pointer("/extension/path")
            .and_then(Value::as_str)
            .ok_or_else(|| error(StatusCode::BAD_REQUEST, "extension is not unpacked"))?;
        let root = staging_root(&state)?;
        let slot = staged_slot(&root, Path::new(path)).ok_or_else(|| {
            error(
                StatusCode::BAD_REQUEST,
                "extension was loaded from a local path; rebuild it there and reload without a body",
            )
        })?;
        stage_zip(root, Some(slot), zip).await?;
    }
    let reply = call_host(&state, json!({ "cmd": "reload_extension", "id": id })).await?;
    emit_changed(&state, "reloaded", &id, reply.get("extension"));
    ok(reply)
}

async fn set_enabled(state: &AppState, id: &str, enabled: bool) -> ApiResult {
    state.touch_activity();
    let cmd = json!({ "cmd": "set_extension_enabled", "id": id, "enabled": enabled });
    let reply = call_host(state, cmd).await?;
    emit_changed(state, if enabled { "enabled" } else { "disabled" }, id, None);
    ok(reply)
}

async fn enable_extension(AxumPath(id): AxumPath<String>, State(state): State<Arc<AppState>>) -> ApiResult {
    set_enabled(&state, &id, true).await
}

async fn disable_extension(AxumPath(id): AxumPath<String>, State(state): State<Arc<AppState>>) -> ApiResult {
    set_enabled(&state, &id, false).await
}

async fn uninstall_extension(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> ApiResult {
    state.touch_activity();
    let reply = call_host(&state, json!({ "cmd": "uninstall_extension", "id": id })).await?;
    emit_changed(&state, "uninstalled", &id, None);
    ok(reply)
}

/// Waits until Chrome's `target.created` for `tab_id` has been adopted into the tab pool.
async fn wait_for_target(state: &AppState, tab_id: u32) -> bool {
    let mut watch = state.tab_list_watch.subscribe();
    let deadline = tokio::time::Instant::now() + POPUP_WAIT;
    loop {
        if state.tab_pool.lock().unwrap().session_by_id(tab_id).is_some() {
            return true;
        }
        if tokio::time::timeout_at(deadline, watch.changed()).await.is_err() {
            return false;
        }
    }
}

/// Clicks the extension's toolbar action on a tab, exactly like a user: Chrome grants
/// activeTab to that tab, then opens the popup, toggles the side panel, or fires
/// `action.onClicked`. A popup becomes a target (`popup_tab_id`) that can be streamed,
/// snapshotted and driven like a tab.
async fn click_action(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    let parsed = parse_json(&body)?;
    let tab_id = page_tab_id(&state, &parsed)?;
    let cmd = with_tab(json!({ "cmd": "click_extension_action", "id": id }), tab_id);
    let reply = call_host(&state, cmd).await?;
    if let Some(popup) = reply.get("popup_tab_id").and_then(Value::as_u64)
        && !wait_for_target(&state, popup as u32).await
    {
        return Err(error(
            StatusCode::GATEWAY_TIMEOUT,
            "the popup opened but did not become a target in time",
        ));
    }
    ok(reply)
}

/// Closes the open extension popup, as clicking outside it does.
async fn close_popup(State(state): State<Arc<AppState>>) -> ApiResult {
    ok(call_host(&state, json!({ "cmd": "close_extension_popup" })).await?)
}

async fn set_pinned(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    let parsed = parse_json(&body)?;
    let pinned = parsed
        .get("pinned")
        .and_then(Value::as_bool)
        .ok_or_else(|| error(StatusCode::BAD_REQUEST, "missing boolean `pinned`"))?;
    ok(call_host(&state, json!({ "cmd": "set_extension_pinned", "id": id, "pinned": pinned })).await?)
}

/// Runs a `commands` entry through the browser window's accelerator handling, as when the
/// user presses its keyboard shortcut (`_execute_action` opens the popup).
async fn run_command(
    AxumPath((id, command)): AxumPath<(String, String)>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    let parsed = parse_json(&body)?;
    let cmd = with_tab(
        json!({ "cmd": "run_extension_command", "id": id, "command": command }),
        page_tab_id(&state, &parsed)?,
    );
    ok(call_host(&state, cmd).await?)
}

/// Lists (and optionally clicks) the extension's context menu items.
///
/// `context: "page"` (default) right-clicks the page at `x`,`y` (CSS pixels) so the
/// renderer computes the real context (link, image, selection, editable); `context:
/// "action"` uses the toolbar action's context menu. With `item_id`, that item is chosen,
/// which fires `contextMenus.onClicked` and grants activeTab.
async fn context_menu(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    let parsed = parse_json(&body)?;
    let mut cmd = json!({
        "cmd": "extension_context_menu",
        "extension_id": id,
        "context": parsed.get("context").and_then(Value::as_str).unwrap_or("page"),
    });
    for key in ["x", "y", "item_id"] {
        if let Some(v) = parsed.get(key) {
            cmd[key] = v.clone();
        }
    }
    ok(call_host(&state, with_tab(cmd, page_tab_id(&state, &parsed)?)).await?)
}

/// Sets the site access the extensions menu offers: `on_click`, `on_site` or
/// `on_all_sites`, for the tab's site.
async fn set_site_access(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    let parsed = parse_json(&body)?;
    let access = parsed.get("access").and_then(Value::as_str).ok_or_else(|| {
        error(StatusCode::BAD_REQUEST, "missing `access` (on_click|on_site|on_all_sites)")
    })?;
    let cmd = with_tab(
        json!({ "cmd": "set_extension_site_access", "id": id, "access": access }),
        page_tab_id(&state, &parsed)?,
    );
    ok(call_host(&state, cmd).await?)
}

async fn toggle_side_panel(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    let parsed = parse_json(&body)?;
    let cmd = with_tab(
        json!({ "cmd": "toggle_extension_side_panel", "id": id }),
        page_tab_id(&state, &parsed)?,
    );
    ok(call_host(&state, cmd).await?)
}

/// Opens the options page. `mode: "tab"` (default) opens the options URL in a new tab;
/// `mode: "chrome"` lets Chrome decide (embedded in `chrome://extensions` for
/// `options_ui` pages that don't set `open_in_tab`).
async fn open_options(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> ApiResult {
    state.touch_activity();
    let parsed = parse_json(&body)?;
    if parsed.get("mode").and_then(Value::as_str) == Some("chrome") {
        return ok(call_host(&state, json!({ "cmd": "open_extension_options", "id": id })).await?);
    }
    let ext = call_host(&state, json!({ "cmd": "get_extension", "id": id })).await?;
    let options_url = ext
        .pointer("/extension/options_url")
        .and_then(Value::as_str)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "extension has no options page"))?;
    let (w, h, dpr) = state.tab_pool.lock().unwrap().last_viewport;
    let (tab_id, session) = open_tab_session(&state, options_url, w, h, dpr)
        .await
        .map_err(|err| error(StatusCode::INTERNAL_SERVER_ERROR, format!("failed to open tab: {err}")))?;
    {
        let mut pool = state.tab_pool.lock().unwrap();
        pool.tabs.push(TabEntry::tab(tab_id, session));
        pool.active_tab_id = tab_id;
    }
    state.activate_chrome_tab(tab_id);
    state.bump_tab_list();
    ok(json!({ "ok": true, "tab_id": tab_id, "url": options_url }))
}

async fn service_worker_status(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> ApiResult {
    ok(call_host(&state, json!({ "cmd": "extension_service_worker", "id": id, "op": "status" })).await?)
}

/// `stop` terminates the extension's service worker (as `chrome://serviceworker-internals`
/// does, and as Chrome does when it goes idle); `start` wakes it.
async fn service_worker_op(
    AxumPath((id, op)): AxumPath<(String, String)>,
    State(state): State<Arc<AppState>>,
) -> ApiResult {
    if op != "start" && op != "stop" {
        return Err(error(StatusCode::BAD_REQUEST, "op must be start or stop"));
    }
    state.touch_activity();
    ok(call_host(&state, json!({ "cmd": "extension_service_worker", "id": id, "op": op })).await?)
}

/// Console output, uncaught errors and lifecycle events from the extension's service
/// worker and pages. Poll incrementally with `?since=<seq>`; filter with `source`
/// (`service_worker`, `extension_page`, `manifest`, `lifecycle`) and minimum `level`
/// (`debug`, `info`, `warning`, `error`).
async fn get_logs(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let since = query.get("since").and_then(|v| v.parse().ok()).unwrap_or(0);
    let limit = query
        .get("limit")
        .and_then(|v| v.parse().ok())
        .unwrap_or(500usize)
        .clamp(1, 5000);
    let store = state.chrome_bridge.extension_logs.lock().unwrap();
    let entries: Vec<Value> = store
        .query(
            &id,
            since,
            query.get("source").map(String::as_str),
            query.get("level").map(String::as_str),
            limit,
        )
        .iter()
        .map(chrome_api::ExtensionLogEntry::to_json)
        .collect();
    ok(json!({ "extension_id": id, "last_seq": store.last_seq(), "entries": entries }))
}

async fn clear_logs(AxumPath(id): AxumPath<String>, State(state): State<Arc<AppState>>) -> ApiResult {
    let cleared = state.chrome_bridge.extension_logs.lock().unwrap().clear(&id);
    ok(json!({ "ok": true, "cleared": cleared }))
}

/// Every open extension surface — popups, side panels, offscreen documents, extension
/// pages in tabs — and each service worker, with the Browsish `tab_id` used to stream,
/// snapshot and automate it (`/api/tabs/{tab_id}/cdp`).
async fn list_surfaces(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let filter = query.get("extension_id").cloned().unwrap_or_default();
    let reply = call_host(&state, json!({ "cmd": "list_extension_surfaces", "id": filter })).await?;
    let mut surfaces: Vec<Value> = reply
        .get("surfaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pool = state.tab_pool.lock().unwrap();
    let describe = |entry: &TabEntry| {
        let meta = entry.session.meta_snapshot();
        json!({
            "tab_id": entry.tab_id,
            "title": meta.title,
            "url": meta.url,
            "cdp_path": format!("/api/tabs/{}/cdp", entry.tab_id),
            "devtools_id": pool.devtools_ids.get(&entry.tab_id),
            "active": pool.active_tab_id == entry.tab_id,
        })
    };
    for surface in &mut surfaces {
        if let Some(tab_id) = surface.get("tab_id").and_then(Value::as_u64)
            && let Some(entry) = pool.tabs.iter().find(|t| u64::from(t.tab_id) == tab_id)
            && let (Some(obj), Value::Object(extra)) = (surface.as_object_mut(), describe(entry))
        {
            obj.extend(extra);
        }
    }
    for entry in pool.tabs.iter().filter(|t| t.kind == TabKind::Tab) {
        let mut surface = describe(entry);
        let Some(ext_id) = surface["url"]
            .as_str()
            .and_then(|u| u.strip_prefix("chrome-extension://"))
            .and_then(|rest| rest.split('/').next())
            .map(str::to_owned)
        else {
            continue;
        };
        if !filter.is_empty() && ext_id != filter {
            continue;
        }
        surface["kind"] = json!("tab");
        surface["extension_id"] = json!(ext_id);
        surfaces.push(surface);
    }
    drop(pool);
    ok(json!({ "surfaces": surfaces }))
}

/// Sanitizes a slot name to `[A-Za-z0-9._-]`, at most 64 chars.
fn sanitize_slot(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .take(64)
        .collect();
    let cleaned = cleaned.trim_matches(|c| c == '.' || c == '-').to_owned();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// The slot an upload without an explicit name goes to: the extension's display name (a
/// `__MSG_name__` placeholder resolved from `_locales/<default_locale>/messages.json`, as
/// Chrome shows it), sanitized, or a stable hash of that name when no ASCII letters or
/// digits survive sanitizing.
fn default_slot(ext_dir: &Path, manifest: &Value) -> Option<String> {
    let raw = manifest.get("name")?.as_str()?;
    let name = localized_message(ext_dir, manifest, raw).unwrap_or_else(|| raw.to_owned());
    Some(sanitize_slot(&name).unwrap_or_else(|| format!("ext-{:016x}", fnv1a(name.as_bytes()))))
}

/// Resolves a `__MSG_key__` manifest string from the default locale's messages.
fn localized_message(ext_dir: &Path, manifest: &Value, raw: &str) -> Option<String> {
    let key = raw.strip_prefix("__MSG_")?.strip_suffix("__")?;
    let locale = manifest.get("default_locale")?.as_str()?;
    if locale.is_empty() || !locale.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    let path = ext_dir.join("_locales").join(locale).join("messages.json");
    let messages: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    // Message names are case-insensitive.
    let (_, entry) = messages.as_object()?.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))?;
    entry
        .get("message")?
        .as_str()
        .filter(|m| !m.trim().is_empty())
        .map(str::to_owned)
}

/// 64-bit FNV-1a: a hash that stays the same across builds and Rust versions.
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// The slot name of `path` when it is a staged upload directly under `root` (canonical).
fn staged_slot(root: &Path, path: &Path) -> Option<String> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let rel = path.strip_prefix(root).ok()?;
    let mut comps = rel.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(slot)), None) => slot.to_str().map(str::to_owned),
        _ => None,
    }
}

/// Extracts an unpacked extension zip into `root/<slot>`, replacing any previous upload in
/// that slot. Accepts archives with `manifest.json` at the top level or inside a single
/// top-level directory. Returns the extension directory.
fn stage_unpacked_zip(root: &Path, slot: Option<&str>, zip_bytes: &[u8]) -> Result<PathBuf, String> {
    let mut archive =
        zip::ZipArchive::new(Cursor::new(zip_bytes)).map_err(|e| format!("invalid zip: {e}"))?;
    if archive.len() > MAX_UNPACKED_ENTRIES {
        return Err(format!("zip has more than {MAX_UNPACKED_ENTRIES} entries"));
    }
    std::fs::create_dir_all(root).map_err(|e| format!("failed to create {}: {e}", root.display()))?;
    let incoming = root.join(format!(".incoming-{}", crate::now_epoch_ms()));
    let result = extract_zip(&mut archive, &incoming).and_then(|()| {
        let ext_dir = find_manifest_dir(&incoming)?;
        let manifest: Value = serde_json::from_slice(
            &std::fs::read(ext_dir.join("manifest.json"))
                .map_err(|e| format!("failed to read manifest.json: {e}"))?,
        )
        .map_err(|e| format!("manifest.json is not valid JSON: {e}"))?;
        let slot = slot
            .and_then(sanitize_slot)
            .or_else(|| default_slot(&ext_dir, &manifest))
            .ok_or("could not derive a slot name; pass `name`")?;
        let dest = root.join(&slot);
        if dest.exists() {
            std::fs::remove_dir_all(&dest)
                .map_err(|e| format!("failed to replace {}: {e}", dest.display()))?;
        }
        std::fs::rename(&ext_dir, &dest)
            .map_err(|e| format!("failed to move extension into {}: {e}", dest.display()))?;
        Ok(dest)
    });
    if incoming.exists()
        && let Err(err) = std::fs::remove_dir_all(&incoming)
    {
        tracing::warn!(path = %incoming.display(), %err, "failed to clean up staging directory");
    }
    result
}

fn extract_zip(archive: &mut zip::ZipArchive<Cursor<&[u8]>>, dest: &Path) -> Result<(), String> {
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| format!("bad zip entry {i}: {e}"))?;
        let name = String::from_utf8_lossy(file.name_raw()).into_owned();
        let Some(rel) = file.enclosed_name() else {
            return Err(format!("zip entry escapes the archive: {name}"));
        };
        let out = dest.join(rel);
        if file.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| format!("mkdir {}: {e}", out.display()))?;
            continue;
        }
        total = total.saturating_add(file.size());
        if total > MAX_UNPACKED_BYTES {
            return Err(format!("zip expands to more than {MAX_UNPACKED_BYTES} bytes"));
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        let mut data = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut data).map_err(|e| format!("read {name}: {e}"))?;
        std::fs::write(&out, &data).map_err(|e| format!("write {}: {e}", out.display()))?;
    }
    Ok(())
}

fn find_manifest_dir(dir: &Path) -> Result<PathBuf, String> {
    if dir.join("manifest.json").is_file() {
        return Ok(dir.to_owned());
    }
    let entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| format!("read {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.file_name().is_some_and(|n| n != "__MACOSX"))
        .collect();
    match entries.as_slice() {
        [single] if single.is_dir() && single.join("manifest.json").is_file() => Ok(single.clone()),
        _ => Err("zip has no manifest.json at its top level".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
            for (name, body) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    /// A fresh canonical directory (as `staging_root` returns).
    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("browsish-stage-test-{name}-{}", crate::now_epoch_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    #[test]
    fn stages_into_manifest_name_slot_and_replaces_on_reupload() {
        let root = temp_root("slot");
        let v1 = make_zip(&[
            ("manifest.json", r#"{"name":"My Ext!","version":"1","manifest_version":3}"#),
            ("popup.html", "v1"),
        ]);
        let dir = stage_unpacked_zip(&root, None, &v1).unwrap();
        assert_eq!(dir, root.join("My-Ext"));
        assert_eq!(std::fs::read_to_string(dir.join("popup.html")).unwrap(), "v1");

        let v2 = make_zip(&[
            ("dist/manifest.json", r#"{"name":"My Ext!","version":"2","manifest_version":3}"#),
            ("dist/popup.html", "v2"),
        ]);
        let dir2 = stage_unpacked_zip(&root, Some("My-Ext"), &v2).unwrap();
        assert_eq!(dir2, dir);
        assert_eq!(std::fs::read_to_string(dir2.join("popup.html")).unwrap(), "v2");
        assert_eq!(staged_slot(&root, &dir2).as_deref(), Some("My-Ext"));
        assert_eq!(staged_slot(&root, Path::new("/elsewhere/ext")), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn staged_slot_sees_through_symlinked_paths() {
        let root = temp_root("symlink");
        let zip = make_zip(&[("manifest.json", r#"{"name":"Linked","version":"1","manifest_version":3}"#)]);
        let dir = stage_unpacked_zip(&root, None, &zip).unwrap();
        let link = std::env::temp_dir().join(format!("browsish-stage-link-{}", crate::now_epoch_ms()));
        std::os::unix::fs::symlink(&root, &link).unwrap();
        assert_eq!(staged_slot(&root, &link.join("Linked")).as_deref(), Some("Linked"));
        assert_eq!(staged_slot(&root, &dir).as_deref(), Some("Linked"));
        std::fs::remove_file(&link).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn default_slots_use_localized_names_and_fall_back_to_a_hash() {
        let root = temp_root("localized");
        let one = make_zip(&[
            ("manifest.json", r#"{"name":"__MSG_appName__","default_locale":"en","version":"1","manifest_version":3}"#),
            ("_locales/en/messages.json", r#"{"appname":{"message":"Tab Saver"}}"#),
        ]);
        let two = make_zip(&[
            ("manifest.json", r#"{"name":"__MSG_appName__","default_locale":"en","version":"1","manifest_version":3}"#),
            ("_locales/en/messages.json", r#"{"appName":{"message":"Reader Mode"}}"#),
        ]);
        assert_eq!(stage_unpacked_zip(&root, None, &one).unwrap(), root.join("Tab-Saver"));
        assert_eq!(stage_unpacked_zip(&root, None, &two).unwrap(), root.join("Reader-Mode"));
        assert!(root.join("Tab-Saver/manifest.json").is_file(), "second upload must not replace the first");

        let cjk = make_zip(&[("manifest.json", r#"{"name":"翻译助手","version":"1","manifest_version":3}"#)]);
        let dir = stage_unpacked_zip(&root, None, &cjk).unwrap();
        assert_eq!(dir, root.join(format!("ext-{:016x}", fnv1a("翻译助手".as_bytes()))));
        assert_eq!(stage_unpacked_zip(&root, None, &cjk).unwrap(), dir, "stable across uploads");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_archives_without_manifest() {
        let root = temp_root("nomanifest");
        let zip = make_zip(&[("readme.txt", "hi")]);
        assert_eq!(
            stage_unpacked_zip(&root, Some("x"), &zip).unwrap_err(),
            "zip has no manifest.json at its top level"
        );
        assert!(!root.join("x").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_path_traversal() {
        let root = temp_root("traversal");
        let zip = make_zip(&[("../evil.txt", "x"), ("manifest.json", "{}")]);
        assert_eq!(
            stage_unpacked_zip(&root, Some("x"), &zip).unwrap_err(),
            "zip entry escapes the archive: ../evil.txt"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn sanitizes_slot_names() {
        assert_eq!(sanitize_slot("loopin").as_deref(), Some("loopin"));
        assert_eq!(sanitize_slot("../../etc").as_deref(), Some("etc"));
        assert_eq!(sanitize_slot("  "), None);
    }
}
