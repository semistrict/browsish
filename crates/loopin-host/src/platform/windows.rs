use crate::platform::{EvalCallback, NavState, ScreenshotCallback};
use crate::protocol::ScreenshotFormat;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
use windows::Win32::Foundation::{GLOBAL_HANDLE, HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    HWND_TOP, SW_SHOWNORMAL, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos,
};
use windows_core::{HSTRING, PCWSTR, PWSTR};
use wry::{WebView, WebViewExtWindows};

#[derive(Default)]
pub struct PlatformTabState {
    zoom: f64,
    /// Maps Loopin numeric frame IDs (1..) to CDP frame IDs for subframes.
    subframes: Arc<Mutex<HashMap<i64, String>>>,
    next_frame_id: Arc<Mutex<i64>>,
}

impl PlatformTabState {
    pub fn new() -> Self {
        Self {
            zoom: 1.0,
            subframes: Arc::new(Mutex::new(HashMap::new())),
            next_frame_id: Arc::new(Mutex::new(1)),
        }
    }

    pub fn install(&mut self, webview: &WebView) {
        // Enable Page domain so CDP frame queries and screenshots work immediately.
        let core = webview.webview();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
        let _ = unsafe {
            core.CallDevToolsProtocolMethod(
                &HSTRING::from("Page.enable"),
                &HSTRING::from("{}"),
                &handler,
            )
        };
    }

    pub fn clear_subframes(&mut self) {
        if let Ok(mut map) = self.subframes.lock() {
            map.clear();
        }
    }

    pub fn frame_ids(&self) -> Vec<i64> {
        let mut out = vec![0];
        if let Ok(map) = self.subframes.lock() {
            let mut ids: Vec<i64> = map.keys().copied().collect();
            ids.sort_unstable();
            out.extend(ids);
        }
        out
    }

    pub fn cleanup(&mut self, _webview: &WebView) {
        self.clear_subframes();
    }

    pub fn zoom(&self) -> f64 {
        if self.zoom <= 0.0 { 1.0 } else { self.zoom }
    }

    pub fn set_zoom_value(&mut self, zoom: f64) {
        self.zoom = zoom;
    }

    fn resolve_cdp_frame(&self, frame_id: i64) -> Option<String> {
        self.subframes.lock().ok()?.get(&frame_id).cloned()
    }
}

pub fn set_app_icon(_png_bytes: &[u8]) {}

pub fn setup_app_activation(_hidden: bool) {}

pub fn browser_user_agent() -> String {
    // WebView2 already ships with a full Chromium/Edge User-Agent; let it use its native default
    // when empty, or supply a clean Edge UA.
    String::new()
}

pub fn configure_chrome_webview(_webview: &WebView) {}

pub fn configure_popup_webview(_webview: &WebView) {}

pub fn configure_tab_webview(_webview: &WebView) {}

pub fn nav_state(webview: &WebView) -> NavState {
    let core = webview.webview();
    unsafe {
        let mut url_ptr = PWSTR::null();
        let url = if core.Source(&mut url_ptr).is_ok() && !url_ptr.is_null() {
            url_ptr.to_string().ok()
        } else {
            None
        };
        let mut title_ptr = PWSTR::null();
        let title = if core.DocumentTitle(&mut title_ptr).is_ok() && !title_ptr.is_null() {
            title_ptr.to_string().ok()
        } else {
            None
        };
        let mut can_back = windows_core::BOOL::default();
        let _ = core.CanGoBack(&mut can_back);
        let mut can_fwd = windows_core::BOOL::default();
        let _ = core.CanGoForward(&mut can_fwd);
        NavState {
            url,
            title,
            can_go_back: can_back.as_bool(),
            can_go_forward: can_fwd.as_bool(),
        }
    }
}

pub fn go_back(webview: &WebView) {
    let _ = unsafe { webview.webview().GoBack() };
}

pub fn go_forward(webview: &WebView) {
    let _ = unsafe { webview.webview().GoForward() };
}

pub fn stop_loading(webview: &WebView) {
    let _ = unsafe { webview.webview().Stop() };
}

pub fn set_page_zoom(webview: &WebView, zoom: f64) {
    let _ = webview.zoom(zoom);
}

pub fn bring_webview_to_front(webview: &WebView) {
    let hwnd = webview.hwnd();
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOP),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

pub fn write_clipboard(text: &str) -> Result<(), String> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        OpenClipboard(Some(HWND::default())).map_err(|e| e.to_string())?;
        let _ = EmptyClipboard();
        let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, byte_len).map_err(|e| {
            let _ = CloseClipboard();
            e.to_string()
        })?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if !ptr.is_null() {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(hmem);
            let _ = SetClipboardData(CF_UNICODETEXT.0 as u32, Some(GLOBAL_HANDLE(hmem.0)));
        }
        let _ = CloseClipboard();
    }
    Ok(())
}

pub fn open_external_url(url: &str) {
    let wide = HSTRING::from(url);
    let open = HSTRING::from("open");
    unsafe {
        ShellExecuteW(
            None,
            PCWSTR(open.as_ptr()),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn platform_evaluate_in_tab(
    webview: &WebView,
    tab_state: &mut PlatformTabState,
    tab_id: u64,
    body: &str,
    args: &Map<String, Value>,
    frame_id: Option<i64>,
    cb: EvalCallback,
) {
    let core = webview.webview();

    // Build an async IIFE binding each argument by name, matching WKWebView's callAsyncJavaScript.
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
    let expr = format!(
        "(async ({}) => {{\n{}\n}})(...{})",
        param_names.join(", "),
        body,
        args_json
    );

    if let Some(fid) = frame_id
        && fid != 0
    {
        let Some(cdp_frame_id) = tab_state.resolve_cdp_frame(fid) else {
            cb(Err(format!(
                "The frame targeted in tab {tab_id} no longer exists"
            )));
            return;
        };
        // Create an isolated-or-page world? Use Page.createIsolatedWorld with empty worldName or
        // evaluate via Runtime.evaluate on the frame's execution context.
        let world_params = json!({ "frameId": cdp_frame_id }).to_string();
        let core_clone = core.clone();
        let cb_slot = Mutex::new(Some(cb));
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
            move |hr, result_json| {
                let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
                    return Ok(());
                };
                if let Err(e) = hr {
                    callback(Err(format!(
                        "The frame targeted in tab {tab_id} no longer exists ({e})"
                    )));
                    return Ok(());
                }
                let parsed: Value = serde_json::from_str(&result_json).unwrap_or(Value::Null);
                let Some(ctx_id) = parsed.get("executionContextId").and_then(Value::as_i64) else {
                    callback(Err(format!(
                        "The frame targeted in tab {tab_id} no longer exists"
                    )));
                    return Ok(());
                };
                run_cdp_runtime_evaluate(&core_clone, tab_id, &expr, Some(ctx_id), callback);
                Ok(())
            },
        ));
        if let Err(e) = unsafe {
            core.CallDevToolsProtocolMethod(
                &HSTRING::from("Page.createIsolatedWorld"),
                &HSTRING::from(world_params),
                &handler,
            )
        } {
            // Note: handler may not have run
            let _ = e;
        }
        return;
    }

    run_cdp_runtime_evaluate(&core, tab_id, &expr, None, cb);
}

fn run_cdp_runtime_evaluate(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    tab_id: u64,
    expression: &str,
    context_id: Option<i64>,
    cb: EvalCallback,
) {
    let mut params = Map::new();
    params.insert("expression".into(), Value::String(expression.to_string()));
    params.insert("awaitPromise".into(), Value::Bool(true));
    params.insert("returnByValue".into(), Value::Bool(true));
    if let Some(cid) = context_id {
        params.insert("contextId".into(), Value::Number(cid.into()));
    }
    let params_str = Value::Object(params).to_string();
    let cb_slot = Mutex::new(Some(cb));
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
        move |hr, result_json| {
            let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
                return Ok(());
            };
            if let Err(e) = hr {
                callback(Err(format!("JavaScript call in tab {tab_id} failed: {e}")));
                return Ok(());
            }
            let parsed: Value = match serde_json::from_str(&result_json) {
                Ok(v) => v,
                Err(e) => {
                    callback(Err(format!(
                        "The result in tab {tab_id} is not JSON-serializable: {e}"
                    )));
                    return Ok(());
                }
            };
            if let Some(exc) = parsed.get("exceptionDetails") {
                let msg = exc
                    .get("exception")
                    .and_then(|e| e.get("description"))
                    .and_then(Value::as_str)
                    .or_else(|| exc.get("text").and_then(Value::as_str))
                    .unwrap_or("Uncaught exception");
                callback(Err(format!("JavaScript exception in tab {tab_id}: {msg}")));
                return Ok(());
            }
            let val = parsed
                .get("result")
                .and_then(|r| r.get("value"))
                .cloned()
                .unwrap_or(Value::Null);
            callback(Ok(val));
            Ok(())
        },
    ));
    let _ = unsafe {
        core.CallDevToolsProtocolMethod(
            &HSTRING::from("Runtime.evaluate"),
            &HSTRING::from(params_str),
            &handler,
        )
    };
}

pub fn platform_capture_screenshot(
    webview: &WebView,
    tab_id: u64,
    format: ScreenshotFormat,
    quality: Option<f64>,
    cb: ScreenshotCallback,
) {
    let core = webview.webview();
    let mut params = Map::new();
    match format {
        ScreenshotFormat::Png => {
            params.insert("format".into(), Value::String("png".into()));
        }
        ScreenshotFormat::Jpeg => {
            params.insert("format".into(), Value::String("jpeg".into()));
            let q = quality.unwrap_or(92.0).clamp(0.0, 100.0).round() as i64;
            params.insert("quality".into(), Value::Number(q.into()));
        }
    }
    let params_str = Value::Object(params).to_string();
    let cb_slot = Mutex::new(Some(cb));
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
        move |hr, result_json| {
            let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
                return Ok(());
            };
            if let Err(e) = hr {
                callback(Err(format!("Could not capture tab {tab_id}: {e}")));
                return Ok(());
            }
            let parsed: Value = serde_json::from_str(&result_json).unwrap_or(Value::Null);
            match parsed.get("data").and_then(Value::as_str) {
                Some(b64) => callback(Ok(b64.to_string())),
                None => callback(Err(format!("Screenshot produced no image data for tab {tab_id}"))),
            }
            Ok(())
        },
    ));
    let _ = unsafe {
        core.CallDevToolsProtocolMethod(
            &HSTRING::from("Page.captureScreenshot"),
            &HSTRING::from(params_str),
            &handler,
        )
    };
}
