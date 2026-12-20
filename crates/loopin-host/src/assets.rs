use std::borrow::Cow;
use std::path::{Component, Path, PathBuf};
use wry::http::{Request, Response, StatusCode, header};

/// Serves internal UI assets (`chrome.html`, `popup.html`, JS, CSS, PNG/SVG) for `loopin://app/...`.
pub fn serve_internal_asset(
    ui_dir: &Path,
    request: &Request<Vec<u8>>,
) -> Response<Cow<'static, [u8]>> {
    let raw_path = request.uri().path();
    let trimmed = raw_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "chrome.html"
    } else {
        trimmed
    };

    let Some(path) = safe_join(ui_dir, rel) else {
        return plain_error(StatusCode::FORBIDDEN, "Forbidden");
    };

    match std::fs::read(&path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime_for(&path))
            .header(header::CACHE_CONTROL, "no-store")
            .body(Cow::Owned(bytes))
            .unwrap_or_else(|_| plain_error(StatusCode::INTERNAL_SERVER_ERROR, "Response error")),
        Err(_) => plain_error(StatusCode::NOT_FOUND, "Not found"),
    }
}

fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    for component in Path::new(rel).components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn plain_error(status: StatusCode, body: &'static str) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Cow::Borrowed(body.as_bytes()))
        .unwrap()
}

/// URL used to load an internal page from our custom `loopin` protocol.
pub fn internal_page_url(page: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://loopin.localhost/{page}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("loopin://app/{page}")
    }
}

/// Detects whether a URL targets our internal UI scheme so browsing tabs can never load it.
pub fn is_internal_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("loopin:")
        || lower.starts_with("http://loopin.localhost/")
        || lower == "http://loopin.localhost"
        || lower.starts_with("https://loopin.localhost/")
}
