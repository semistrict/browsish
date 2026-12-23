use crate::platform::{EvalCallback, NavState, ScreenshotCallback};
use crate::protocol::ScreenshotFormat;
use base64::Engine as _;
use gtk::prelude::*;
use javascriptcore::ValueExt as _;
use serde_json::{Map, Value};
use std::sync::Mutex;
use webkit2gtk::{SettingsExt as _, SnapshotOptions, SnapshotRegion, WebViewExt};
use wry::{WebView, WebViewExtUnix};

pub struct PlatformTabState {
    zoom: f64,
}

impl PlatformTabState {
    pub fn new() -> Self {
        Self { zoom: 1.0 }
    }

    pub fn install(&mut self, _webview: &WebView) {}

    pub fn clear_subframes(&mut self) {}

    pub fn frame_ids(&self) -> Vec<i64> {
        vec![0]
    }

    pub fn cleanup(&mut self, _webview: &WebView) {}

    pub fn zoom(&self) -> f64 {
        self.zoom
    }

    pub fn set_zoom_value(&mut self, zoom: f64) {
        self.zoom = zoom;
    }
}

pub fn set_app_icon(_png_bytes: &[u8]) {}

pub fn setup_app_activation(_hidden: bool) {}

pub fn browser_user_agent() -> String {
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15".to_string()
}

pub fn configure_chrome_webview(_webview: &WebView) {}

pub fn configure_popup_webview(_webview: &WebView) {}

pub fn configure_tab_webview(webview: &WebView) {
    let wk = webview.webview();
    if let Some(settings) = WebViewExt::settings(&wk) {
        settings.set_enable_developer_extras(true);
        settings.set_enable_fullscreen(true);
    }
}

pub fn nav_state(webview: &WebView) -> NavState {
    let wk = webview.webview();
    NavState {
        url: wk.uri().map(|s| s.to_string()),
        title: wk.title().map(|s| s.to_string()),
        can_go_back: wk.can_go_back(),
        can_go_forward: wk.can_go_forward(),
    }
}

pub fn go_back(webview: &WebView) {
    webview.webview().go_back();
}

pub fn go_forward(webview: &WebView) {
    webview.webview().go_forward();
}

pub fn stop_loading(webview: &WebView) {
    webview.webview().stop_loading();
}

pub fn set_page_zoom(webview: &WebView, zoom: f64) {
    webview.webview().set_zoom_level(zoom);
}

pub fn bring_webview_to_front(webview: &WebView) {
    let wk = webview.webview();
    wk.show();
}

pub fn write_clipboard(text: &str) -> Result<(), String> {
    let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    clipboard.set_text(text);
    clipboard.store();
    Ok(())
}

pub fn open_external_url(url: &str) {
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

pub fn platform_evaluate_in_tab(
    webview: &WebView,
    _tab_state: &mut PlatformTabState,
    tab_id: u64,
    body: &str,
    args: &Map<String, Value>,
    frame_id: Option<i64>,
    cb: EvalCallback,
) {
    if let Some(fid) = frame_id
        && fid != 0
    {
        cb(Err(format!(
            "The frame targeted in tab {tab_id} no longer exists"
        )));
        return;
    }

    let mut param_names = Vec::with_capacity(args.len());
    let mut param_values = Vec::with_capacity(args.len());
    for (k, v) in args {
        param_names.push(k.as_str());
        param_values.push(v);
    }
    let args_json = match serde_json::to_string(&param_values) {
        Ok(s) => s,
        Err(e) => {
            cb(Err(format!("Failed to serialize arguments: {e}")));
            return;
        }
    };
    let wrapped = format!(
        "return JSON.stringify((await (async ({}) => {{\n{}\n}})(...{})) ?? null);",
        param_names.join(", "),
        body,
        args_json
    );

    let wk = webview.webview();
    let cb_slot = Mutex::new(Some(cb));
    wk.call_async_javascript_function(
        &wrapped,
        None,
        None,
        None,
        None::<&webkit2gtk::gio::Cancellable>,
        move |res| {
            let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
                return;
            };
            match res {
                Ok(val) => {
                    if val.is_null() || val.is_undefined() {
                        callback(Ok(Value::Null));
                    } else {
                        let s = val.to_str();
                        match serde_json::from_str::<Value>(s.as_str()) {
                            Ok(v) => callback(Ok(v)),
                            Err(e) => callback(Err(format!(
                                "The result in tab {tab_id} is not JSON-serializable: {e}"
                            ))),
                        }
                    }
                }
                Err(err) => callback(Err(format!("JavaScript exception in tab {tab_id}: {err}"))),
            }
        },
    );
}

pub fn platform_capture_screenshot(
    webview: &WebView,
    tab_id: u64,
    format: ScreenshotFormat,
    quality: Option<f64>,
    cb: ScreenshotCallback,
) {
    let wk = webview.webview();
    let cb_slot = Mutex::new(Some(cb));
    wk.snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::NONE,
        None::<&webkit2gtk::gio::Cancellable>,
        move |res| {
            let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
                return;
            };
            let surface = match res {
                Ok(s) => s,
                Err(e) => {
                    callback(Err(format!("Could not capture tab {tab_id}: {e}")));
                    return;
                }
            };
            let img = match gdk::cairo::ImageSurface::try_from(surface) {
                Ok(img) => img,
                Err(_) => {
                    callback(Err(format!(
                        "Screenshot surface was not an image surface for tab {tab_id}"
                    )));
                    return;
                }
            };
            let width = img.width();
            let height = img.height();
            let Some(pixbuf) = gdk::pixbuf_get_from_surface(&img, 0, 0, width, height) else {
                callback(Err(format!("Screenshot produced no image data for tab {tab_id}")));
                return;
            };
            let encoded = match format {
                ScreenshotFormat::Png => pixbuf.save_to_bufferv("png", &[]),
                ScreenshotFormat::Jpeg => {
                    let q = format!("{}", quality.unwrap_or(92.0).clamp(0.0, 100.0).round() as u8);
                    pixbuf.save_to_bufferv("jpeg", &[("quality", q.as_str())])
                }
            };
            match encoded {
                Ok(bytes) => {
                    callback(Ok(base64::engine::general_purpose::STANDARD.encode(bytes)));
                }
                Err(e) => callback(Err(format!("Could not encode screenshot: {e}"))),
            }
        },
    );
}
