//! Chrome's DevTools frontend: its assets, its connection to a tab, and what it asks the server.
//!
//! The extracted `devtools-frontend` bundle is served on demand from `/devtools/*`
//! (never embedded in the Rust binary and never fetched until a user opens DevTools).
//! Each DevTools UI connects over `/api/tabs/{id}/devtools` to a session of its own
//! (see [`cdp`]).

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use bvs_producer_chromium::ChromiumSession;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::cdp::{self, CdpClient};
use crate::inspection::NotInspectable;
use crate::{AppState, json_resp};

#[derive(Clone, Debug)]
pub(crate) struct DevToolsAssets {
    pub(crate) root: PathBuf,
    pub(crate) rev: Option<String>,
}

impl DevToolsAssets {
    /// Finds an extracted `devtools-frontend` directory containing `devtools_app.html`:
    /// 1. Explicit `--devtools-dir` CLI arg
    /// 2. `BROWSISH_DEVTOOLS_DIR` environment variable
    /// 3. `<exe_dir>/devtools-frontend` (bundled beside `/opt/browsish/chrome`)
    /// 4. `<client_dir>/devtools` (when `--client-dir` also ships DevTools)
    pub(crate) fn discover(cli_dir: Option<&Path>, client_dir: Option<&Path>) -> Option<Self> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(dir) = cli_dir {
            candidates.push(dir.to_path_buf());
        }
        if let Some(env_dir) = std::env::var_os("BROWSISH_DEVTOOLS_DIR")
            && !env_dir.is_empty()
        {
            candidates.push(PathBuf::from(env_dir));
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            candidates.push(parent.join("devtools-frontend"));
        }
        if let Some(dir) = client_dir {
            candidates.push(dir.join("devtools"));
        }

        for dir in candidates {
            if dir.join("devtools_app.html").is_file() {
                let root = std::fs::canonicalize(&dir).unwrap_or(dir);
                let rev = std::fs::read_to_string(root.join("VERSION"))
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                return Some(Self { root, rev });
            }
        }
        None
    }
}

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/devtools/{*path}", get(serve_devtools_asset))
        .route("/api/devtools", get(active_tab_devtools_ws))
        .route("/api/tabs/{id}/devtools", get(tab_devtools_ws))
        .route("/api/devtools/node-at", post(active_tab_node_at))
        .route("/api/tabs/{id}/devtools/node-at", post(tab_node_at))
        .route("/api/devtools/fetch", post(active_tab_fetch_resource))
        .route("/api/tabs/{id}/devtools/fetch", post(tab_fetch_resource))
}

#[derive(Deserialize)]
struct AssetQuery {
    v: Option<String>,
}

fn sanitize_rel_path(raw: &str) -> Option<PathBuf> {
    if raw.is_empty() || raw.contains('\0') || raw.contains('\\') {
        return None;
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(raw).components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            _ => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn mime_for_asset(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn cache_control_for_asset(rel: &str, versioned: bool) -> &'static str {
    if matches!(
        rel,
        "devtools_app.html"
            | "inspector.html"
            | "browsish_bridge.js"
            | "browsish_host_patch.js"
            | "VERSION"
    ) {
        "no-cache"
    } else if versioned {
        "private, max-age=31536000, immutable"
    } else {
        "private, max-age=86400"
    }
}

async fn serve_devtools_asset(
    AxumPath(raw_path): AxumPath<String>,
    Query(query): Query<AssetQuery>,
    req_headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let Some(assets) = state.devtools.as_ref() else {
        return (StatusCode::NOT_FOUND, "DevTools frontend not available\n").into_response();
    };
    let Some(rel) = sanitize_rel_path(&raw_path) else {
        return (StatusCode::BAD_REQUEST, "invalid DevTools path\n").into_response();
    };
    let full_path = assets.root.join(&rel);
    let Ok(canonical) = tokio::fs::canonicalize(&full_path).await else {
        return (StatusCode::NOT_FOUND, "not found\n").into_response();
    };
    if !canonical.starts_with(&assets.root) {
        return (StatusCode::FORBIDDEN, "forbidden\n").into_response();
    }

    let etag = assets
        .rev
        .as_deref()
        .map(|rev| format!("\"{rev}-{raw_path}\""));
    let cache =
        cache_control_for_asset(&raw_path, query.v.as_deref().is_some_and(|v| !v.is_empty()));
    if let Some(etag_val) = etag.as_deref()
        && req_headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim() == etag_val)
    {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag_val.to_owned()),
                (header::CACHE_CONTROL, cache.to_owned()),
            ],
        )
            .into_response();
    }

    let Ok(bytes) = tokio::fs::read(&canonical).await else {
        return (StatusCode::NOT_FOUND, "not found\n").into_response();
    };

    let mime = mime_for_asset(&canonical);
    let mut resp = (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, cache),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response();
    if let Some(etag_val) = etag
        && let Ok(hv) = etag_val.parse()
    {
        resp.headers_mut().insert(header::ETAG, hv);
    }
    resp
}

async fn active_tab_devtools_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    cdp::connect(ws, state, None, CdpClient::DevTools).await
}

async fn tab_devtools_ws(
    AxumPath(id): AxumPath<u32>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    cdp::connect(ws, state, Some(id), CdpClient::DevTools).await
}

/// DevTools' `EmulationModel` sends `Emulation.setEmulatedMedia` on startup with
/// `prefers-color-scheme: ""` (meaning "no DevTools override"). Because Browsish
/// itself uses `Emulation.setEmulatedMedia` to mirror the user's dark/light mode
/// onto headless Chromium, an empty value would reset the page to light mode.
/// Preserve Browsish's active `color_scheme` whenever DevTools leaves
/// `prefers-color-scheme` unset/empty, while still letting an explicit `"dark"`
/// or `"light"` override chosen in DevTools' Rendering drawer win.
pub(crate) fn preserve_environment_color_scheme(
    raw: &str,
    default_scheme: Option<&str>,
) -> Option<String> {
    let scheme = default_scheme?;
    if !raw.contains("Emulation.setEmulatedMedia") {
        return None;
    }
    let mut val: Value = serde_json::from_str(raw).ok()?;
    if val.get("method").and_then(Value::as_str) != Some("Emulation.setEmulatedMedia") {
        return None;
    }
    let obj = val.as_object_mut()?;
    let params = obj
        .entry("params")
        .or_insert_with(|| json!({}))
        .as_object_mut()?;
    let features = params
        .entry("features")
        .or_insert_with(|| json!([]))
        .as_array_mut()?;
    let mut changed = false;
    let mut found = false;
    for feat in features.iter_mut() {
        if feat.get("name").and_then(Value::as_str) == Some("prefers-color-scheme") {
            found = true;
            let cur = feat.get("value").and_then(Value::as_str).unwrap_or("");
            if cur.is_empty() {
                if let Some(map) = feat.as_object_mut() {
                    map.insert("value".to_owned(), json!(scheme));
                    changed = true;
                }
            }
        }
    }
    if !found {
        features.push(json!({
            "name": "prefers-color-scheme",
            "value": scheme,
        }));
        changed = true;
    }
    changed.then(|| val.to_string())
}

#[derive(Deserialize)]
struct NodeAtRequest {
    x: f64,
    y: f64,
}

async fn active_tab_node_at(
    State(state): State<Arc<AppState>>,
    body: String,
) -> Result<Response, NotInspectable> {
    Ok(resolve_node_at(&state.inspectable_tab(None)?.session, &body).await)
}

async fn tab_node_at(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> Result<Response, NotInspectable> {
    Ok(resolve_node_at(&state.inspectable_tab(Some(id))?.session, &body).await)
}

async fn resolve_node_at(session: &ChromiumSession, body: &str) -> Response {
    let Ok(req) = serde_json::from_str::<NodeAtRequest>(body) else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "expected JSON body with numeric x and y" }),
        );
    };
    if !req.x.is_finite() || !req.y.is_finite() {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "coordinates must be finite" }),
        );
    }
    match session.node_at_location(req.x, req.y).await {
        Ok(backend_node_id) => {
            json_resp(StatusCode::OK, json!({ "backendNodeId": backend_node_id }))
        }
        Err(err) => json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err.to_string() })),
    }
}

#[derive(Deserialize)]
struct FetchResourceRequest {
    url: String,
}

fn is_allowed_fetch_url(raw: &str) -> bool {
    url::Url::parse(raw)
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https"))
}

async fn active_tab_fetch_resource(
    State(state): State<Arc<AppState>>,
    body: String,
) -> Result<Response, NotInspectable> {
    Ok(fetch_remote_resource(&state.inspectable_tab(None)?.session, &body).await)
}

async fn tab_fetch_resource(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> Result<Response, NotInspectable> {
    Ok(fetch_remote_resource(&state.inspectable_tab(Some(id))?.session, &body).await)
}

async fn fetch_remote_resource(session: &ChromiumSession, body: &str) -> Response {
    let Ok(req) = serde_json::from_str::<FetchResourceRequest>(body) else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "expected JSON body with url" }),
        );
    };
    if !is_allowed_fetch_url(&req.url) {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "only http(s) URLs are allowed" }),
        );
    }
    match session.load_network_resource(&req.url).await {
        Ok(payload) => json_resp(StatusCode::OK, payload),
        Err(err) => json_resp(
            StatusCode::BAD_GATEWAY,
            json!({ "statusCode": 502, "error": err.to_string() }),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_rel_path_rejects_traversal() {
        assert_eq!(
            sanitize_rel_path("devtools_app.html"),
            Some(PathBuf::from("devtools_app.html"))
        );
        assert_eq!(
            sanitize_rel_path("entrypoints/devtools_app/devtools_app.js"),
            Some(PathBuf::from("entrypoints/devtools_app/devtools_app.js"))
        );
        for bad in [
            "",
            "../secret",
            "a/../../etc/passwd",
            "/etc/passwd",
            "a\\b.js",
            "foo\0bar.js",
            ".",
        ] {
            assert_eq!(sanitize_rel_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn fetch_url_allows_only_http_and_https() {
        assert!(is_allowed_fetch_url("https://example.com/app.js.map"));
        assert!(is_allowed_fetch_url("http://127.0.0.1:8080/bundle.map"));
        assert!(!is_allowed_fetch_url("file:///etc/passwd"));
        assert!(!is_allowed_fetch_url("chrome://settings"));
        assert!(!is_allowed_fetch_url("javascript:alert(1)"));
        assert!(!is_allowed_fetch_url(""));
    }

    #[test]
    fn discover_reads_version_when_devtools_app_html_present() {
        let tmp =
            std::env::temp_dir().join(format!("browsish-devtools-discover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        assert!(DevToolsAssets::discover(Some(&tmp), None).is_none());

        std::fs::write(tmp.join("devtools_app.html"), "<!doctype html>").unwrap();
        std::fs::write(tmp.join("VERSION"), "abc123def456\n").unwrap();
        let assets = DevToolsAssets::discover(Some(&tmp), None).unwrap();
        assert_eq!(assets.rev.as_deref(), Some("abc123def456"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn preserves_environment_color_scheme_when_devtools_sends_empty_emulation() {
        let empty = r#"{"id":7,"method":"Emulation.setEmulatedMedia","params":{"media":"","features":[{"name":"prefers-color-scheme","value":""},{"name":"prefers-reduced-motion","value":""}]}}"#;
        let rewritten = preserve_environment_color_scheme(empty, Some("dark")).unwrap();
        let parsed: Value = serde_json::from_str(&rewritten).unwrap();
        assert_eq!(parsed["params"]["features"][0]["value"], "dark");
        assert_eq!(parsed["params"]["features"][1]["value"], "");

        // Missing prefers-color-scheme feature gets injected.
        let missing = r#"{"id":8,"method":"Emulation.setEmulatedMedia","params":{"media":"print"}}"#;
        let rewritten = preserve_environment_color_scheme(missing, Some("dark")).unwrap();
        let parsed: Value = serde_json::from_str(&rewritten).unwrap();
        assert_eq!(parsed["params"]["features"][0]["name"], "prefers-color-scheme");
        assert_eq!(parsed["params"]["features"][0]["value"], "dark");

        // Explicit user override in DevTools Rendering drawer is respected.
        let explicit = r#"{"id":9,"method":"Emulation.setEmulatedMedia","params":{"media":"","features":[{"name":"prefers-color-scheme","value":"light"}]}}"#;
        assert_eq!(preserve_environment_color_scheme(explicit, Some("dark")), None);

        // Unrelated methods and unset environment are untouched.
        assert_eq!(
            preserve_environment_color_scheme(r#"{"id":10,"method":"DOM.enable"}"#, Some("dark")),
            None
        );
        assert_eq!(preserve_environment_color_scheme(empty, None), None);
    }
}
