use crate::protocol::ScreenshotFormat;
use serde_json::{Map, Value};
use std::path::Path;
use wry::WebView;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::*;

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
mod linux;
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
pub use linux::*;

#[derive(Debug, Clone, Default)]
pub struct NavState {
    pub url: Option<String>,
    pub title: Option<String>,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

/// Deterministic 16-byte UUID derived from a profile identifier/path so each named profile
/// gets its own stable persistent `WKWebsiteDataStore` on macOS.
pub fn profile_uuid(profile_key: &str) -> [u8; 16] {
    let hash = blake3::hash(format!("loopin-browser-profile:{profile_key}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash.as_bytes()[..16]);
    // Set RFC 4122 version 4 & variant bits for cleanliness.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    bytes
}

/// Default downloads folder for the current user.
pub fn downloads_dir() -> std::path::PathBuf {
    if let Ok(custom) = std::env::var("LOOPIN_DOWNLOADS_DIR")
        && !custom.trim().is_empty()
    {
        return std::path::PathBuf::from(custom);
    }
    #[cfg(target_os = "windows")]
    let home = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from);
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    home.unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("Downloads")
}

/// Generates a non-colliding file path inside `dir` for `suggested`.
pub fn unique_download_path(dir: &Path, suggested: &str) -> std::path::PathBuf {
    let clean = Path::new(suggested)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .unwrap_or("download");
    let candidate = dir.join(clean);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(clean)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(clean);
    let ext = Path::new(clean).extension().and_then(|s| s.to_str());
    for i in 2..10000 {
        let name = match ext {
            Some(ext) if !ext.is_empty() => format!("{stem} ({i}).{ext}"),
            _ => format!("{stem} ({i})"),
        };
        let next = dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}-download"))
}

pub const PLATFORM_NAME: &str = if cfg!(target_os = "macos") {
    "macos"
} else if cfg!(target_os = "windows") {
    "windows"
} else {
    "linux"
};

/// Shared callback signature for async `tabs.evaluate` completion.
pub type EvalCallback = Box<dyn FnOnce(Result<Value, String>) + Send + 'static>;

/// Shared callback signature for async `tabs.screenshot` completion.
pub type ScreenshotCallback = Box<dyn FnOnce(Result<String, String>) + Send + 'static>;

/// Common entry point delegating to platform-specific async evaluation.
pub fn evaluate_in_tab(
    webview: &WebView,
    tab_state: &mut PlatformTabState,
    tab_id: u64,
    body: &str,
    args: &Map<String, Value>,
    frame_id: Option<i64>,
    cb: EvalCallback,
) {
    platform_evaluate_in_tab(webview, tab_state, tab_id, body, args, frame_id, cb);
}

/// Common entry point delegating to platform-specific viewport screenshot capture.
pub fn capture_tab_screenshot(
    webview: &WebView,
    tab_id: u64,
    format: ScreenshotFormat,
    quality: Option<f64>,
    cb: ScreenshotCallback,
) {
    platform_capture_screenshot(webview, tab_id, format, quality, cb);
}
