use crate::platform::{EvalCallback, NavState, ScreenshotCallback};
use crate::protocol::ScreenshotFormat;
use base64::Engine as _;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, DefinedClass, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSAutoresizingMaskOptions, NSBitmapImageFileType,
    NSBitmapImageRep, NSImage, NSImageCompressionFactor, NSPasteboard, NSPasteboardTypeString,
    NSWindowOrderingMode, NSWorkspace,
};
use objc2_foundation::{
    MainThreadMarker, NSArray, NSBundle, NSData, NSDictionary, NSError, NSJSONReadingOptions,
    NSJSONSerialization, NSJSONWritingOptions, NSNull, NSNumber, NSObject, NSObjectProtocol,
    NSString, NSURL, ns_string,
};
use objc2_web_kit::{
    WKContentWorld, WKErrorCode, WKFrameInfo, WKScriptMessage, WKScriptMessageHandler,
    WKSnapshotConfiguration, WKUserScript, WKUserScriptInjectionTime,
};
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::Mutex;
use wry::{WebView, WebViewExtMacOS};

const SUBFRAME_HANDLER_NAME: &str = "loopinFrames";
const SUBFRAME_ANNOUNCEMENT_SCRIPT: &str = r#"(() => {
  if (window === window.top) return;
  const key = Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
  const post = (type) => {
    try { window.webkit?.messageHandlers?.loopinFrames?.postMessage({ type, key }); } catch {}
  };
  post("ready");
  window.addEventListener("pageshow", () => post("ready"));
  window.addEventListener("pagehide", () => post("hide"));
})();"#;

#[derive(Default)]
struct SubframeRegistry {
    by_id: HashMap<i64, Retained<WKFrameInfo>>,
    id_by_key: HashMap<String, i64>,
    next_id: i64,
}

impl SubframeRegistry {
    fn new() -> Self {
        Self {
            by_id: HashMap::new(),
            id_by_key: HashMap::new(),
            next_id: 1,
        }
    }

    fn register(&mut self, key: String, frame: Retained<WKFrameInfo>) {
        if let Some(&existing) = self.id_by_key.get(&key) {
            self.by_id.insert(existing, frame);
            return;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.id_by_key.insert(key, id);
        self.by_id.insert(id, frame);
    }

    fn unregister(&mut self, key: &str) {
        if let Some(id) = self.id_by_key.remove(key) {
            self.by_id.remove(&id);
        }
    }

    fn remove_by_id(&mut self, id: i64) {
        self.by_id.remove(&id);
        self.id_by_key.retain(|_, v| *v != id);
    }

    fn clear(&mut self) {
        self.by_id.clear();
        self.id_by_key.clear();
    }

    fn frame_ids(&self) -> Vec<i64> {
        let mut ids: Vec<i64> = self.by_id.keys().copied().collect();
        ids.sort_unstable();
        let mut out = Vec::with_capacity(ids.len() + 1);
        out.push(0);
        out.extend(ids);
        out
    }

    fn get(&self, id: i64) -> Option<Retained<WKFrameInfo>> {
        self.by_id.get(&id).cloned()
    }
}

struct SubframeHandlerIvars {
    registry: Rc<RefCell<SubframeRegistry>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "LoopinSubframeHandler"]
    #[ivars = SubframeHandlerIvars]
    struct LoopinSubframeHandler;

    unsafe impl NSObjectProtocol for LoopinSubframeHandler {}

    unsafe impl WKScriptMessageHandler for LoopinSubframeHandler {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        fn did_receive(
            &self,
            _controller: &objc2_web_kit::WKUserContentController,
            message: &WKScriptMessage,
        ) {
            let frame_info = unsafe { message.frameInfo() };
            if unsafe { frame_info.isMainFrame() } {
                return;
            }
            let body = unsafe { message.body() };
            let Some(json) = objc_to_json(&body).ok() else {
                return;
            };
            let Some(obj) = json.as_object() else {
                return;
            };
            let Some(msg_type) = obj.get("type").and_then(Value::as_str) else {
                return;
            };
            let Some(key) = obj
                .get("key")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return;
            };
            let mut reg = self.ivars().registry.borrow_mut();
            match msg_type {
                "ready" => reg.register(key.to_string(), frame_info),
                "hide" => reg.unregister(key),
                _ => {}
            }
        }
    }
);

impl LoopinSubframeHandler {
    fn new(mtm: MainThreadMarker, registry: Rc<RefCell<SubframeRegistry>>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(SubframeHandlerIvars { registry });
        unsafe { msg_send![super(this), init] }
    }
}

pub struct PlatformTabState {
    registry: Rc<RefCell<SubframeRegistry>>,
    _handler: Option<Retained<LoopinSubframeHandler>>,
    zoom: f64,
}

impl PlatformTabState {
    pub fn new() -> Self {
        Self {
            registry: Rc::new(RefCell::new(SubframeRegistry::new())),
            _handler: None,
            zoom: 1.0,
        }
    }

    pub fn install(&mut self, webview: &WebView) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let manager = webview.manager();
        let handler = LoopinSubframeHandler::new(mtm, Rc::clone(&self.registry));
        let world = unsafe { WKContentWorld::defaultClientWorld(mtm) };
        let name = NSString::from_str(SUBFRAME_HANDLER_NAME);
        let proto: &objc2::runtime::ProtocolObject<dyn WKScriptMessageHandler> =
            objc2::runtime::ProtocolObject::from_ref(&*handler);
        unsafe {
            manager.addScriptMessageHandler_contentWorld_name(proto, &world, &name);
            let source = NSString::from_str(SUBFRAME_ANNOUNCEMENT_SCRIPT);
            let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                WKUserScript::alloc(mtm),
                &source,
                WKUserScriptInjectionTime::AtDocumentStart,
                false,
                &world,
            );
            manager.addUserScript(&script);
        }
        self._handler = Some(handler);
    }

    pub fn clear_subframes(&mut self) {
        self.registry.borrow_mut().clear();
    }

    pub fn frame_ids(&self) -> Vec<i64> {
        self.registry.borrow().frame_ids()
    }

    pub fn cleanup(&mut self, webview: &WebView) {
        self.clear_subframes();
        if let Some(mtm) = MainThreadMarker::new() {
            let manager = webview.manager();
            let world = unsafe { WKContentWorld::defaultClientWorld(mtm) };
            let name = NSString::from_str(SUBFRAME_HANDLER_NAME);
            unsafe {
                manager.removeScriptMessageHandlerForName_contentWorld(&name, &world);
            }
        }
        self._handler = None;
    }

    pub fn zoom(&self) -> f64 {
        self.zoom
    }

    pub fn set_zoom_value(&mut self, zoom: f64) {
        self.zoom = zoom;
    }
}

pub fn set_app_icon(png_bytes: &[u8]) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let data = NSData::with_bytes(png_bytes);
    if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
        let app = NSApplication::sharedApplication(mtm);
        unsafe {
            app.setApplicationIconImage(Some(&image));
        }
    }
}

pub fn setup_app_activation(hidden: bool) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    let policy = if hidden {
        NSApplicationActivationPolicy::Accessory
    } else {
        NSApplicationActivationPolicy::Regular
    };
    app.setActivationPolicy(policy);
    if !hidden {
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
}

/// Safari-compatible User-Agent so sites (including Google/GitHub OAuth) serve their normal WebKit experience.
pub fn browser_user_agent() -> String {
    let path = ns_string!("/Applications/Safari.app");
    let safari_version = NSBundle::bundleWithPath(path)
        .and_then(|b| b.objectForInfoDictionaryKey(ns_string!("CFBundleShortVersionString")))
        .and_then(|v| v.downcast::<NSString>().ok())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "18.0".to_string());
    format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{safari_version} Safari/605.1.15"
    )
}

pub fn configure_chrome_webview(webview: &WebView) {
    let wk = webview.webview();
    wk.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    unsafe {
        wk.setInspectable(true);
    }
}

pub fn configure_popup_webview(webview: &WebView) {
    let wk = webview.webview();
    wk.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewMinXMargin | NSAutoresizingMaskOptions::ViewMinYMargin,
    );
    wk.setWantsLayer(true);
    unsafe {
        wk.setInspectable(true);
        let layer: *mut AnyObject = msg_send![&*wk, layer];
        if !layer.is_null() {
            let _: () = msg_send![layer, setCornerRadius: 12.0f64];
            let _: () = msg_send![layer, setMasksToBounds: true];
        }
    }
}

pub fn configure_tab_webview(webview: &WebView) {
    let wk = webview.webview();
    wk.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    unsafe {
        wk.setInspectable(true);
        wk.setAllowsMagnification(true);
        wk.setAllowsBackForwardNavigationGestures(true);
        let config = wk.configuration();
        let prefs = config.preferences();
        prefs.setElementFullscreenEnabled(true);
    }
}

pub fn nav_state(webview: &WebView) -> NavState {
    let wk = webview.webview();
    unsafe {
        let url = wk
            .URL()
            .and_then(|u| u.absoluteString())
            .map(|s| s.to_string());
        let title = wk.title().map(|s| s.to_string());
        NavState {
            url,
            title,
            can_go_back: wk.canGoBack(),
            can_go_forward: wk.canGoForward(),
        }
    }
}

pub fn go_back(webview: &WebView) {
    let wk = webview.webview();
    unsafe {
        let _ = wk.goBack();
    }
}

pub fn go_forward(webview: &WebView) {
    let wk = webview.webview();
    unsafe {
        let _ = wk.goForward();
    }
}

pub fn stop_loading(webview: &WebView) {
    let wk = webview.webview();
    unsafe {
        wk.stopLoading();
    }
}

pub fn set_page_zoom(webview: &WebView, zoom: f64) {
    let wk = webview.webview();
    unsafe {
        wk.setPageZoom(zoom);
    }
}

pub fn bring_webview_to_front(webview: &WebView) {
    let wk = webview.webview();
    unsafe {
        if let Some(superview) = wk.superview() {
            superview.addSubview_positioned_relativeTo(&wk, NSWindowOrderingMode::Above, None);
        }
    }
}

pub fn write_clipboard(text: &str) -> Result<(), String> {
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    let ns_text = NSString::from_str(text);
    let ok = unsafe { pb.setString_forType(&ns_text, NSPasteboardTypeString) };
    if ok {
        Ok(())
    } else {
        Err("Could not write to macOS pasteboard".to_string())
    }
}

pub fn open_external_url(url: &str) {
    let ns_str = NSString::from_str(url);
    if let Some(ns_url) = NSURL::URLWithString(&ns_str) {
        let workspace = NSWorkspace::sharedWorkspace();
        workspace.openURL(&ns_url);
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
    let Some(mtm) = MainThreadMarker::new() else {
        cb(Err("JavaScript evaluation must run on main thread".to_string()));
        return;
    };

    let target_frame = match frame_id {
        Some(fid) if fid != 0 => match tab_state.registry.borrow().get(fid) {
            Some(frame) => Some(frame),
            None => {
                cb(Err(format!(
                    "The frame targeted in tab {tab_id} no longer exists"
                )));
                return;
            }
        },
        _ => None,
    };

    let args_dict = match json_map_to_nsdictionary(args) {
        Ok(dict) => dict,
        Err(err) => {
            cb(Err(err));
            return;
        }
    };

    let wk = webview.webview();
    let ns_body = NSString::from_str(body);
    let world = unsafe { WKContentWorld::pageWorld(mtm) };
    let cb_slot = Mutex::new(Some(cb));
    let registry_for_cleanup = if let Some(fid) = frame_id.filter(|f| *f != 0) {
        Some((Rc::clone(&tab_state.registry), fid))
    } else {
        None
    };

    let block = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
        let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
            return;
        };
        if !error.is_null() {
            let err_ref = unsafe { &*error };
            let message = describe_wk_error(err_ref, tab_id);
            if let Some((reg, fid)) = &registry_for_cleanup
                && message.contains("no longer exists")
            {
                reg.borrow_mut().remove_by_id(*fid);
            }
            callback(Err(message));
            return;
        }
        if value.is_null() {
            callback(Ok(Value::Null));
            return;
        }
        let obj_ref = unsafe { &*value };
        match objc_to_json(obj_ref) {
            Ok(json) => callback(Ok(json)),
            Err(err) => callback(Err(format!(
                "The result in tab {tab_id} is not JSON-serializable: {err}"
            ))),
        }
    });

    unsafe {
        wk.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
            &ns_body,
            Some(&args_dict),
            target_frame.as_deref(),
            &world,
            Some(&block),
        );
    }
}

pub fn platform_capture_screenshot(
    webview: &WebView,
    tab_id: u64,
    format: ScreenshotFormat,
    quality: Option<f64>,
    cb: ScreenshotCallback,
) {
    let Some(mtm) = MainThreadMarker::new() else {
        cb(Err("Screenshot capture must run on main thread".to_string()));
        return;
    };
    let wk = webview.webview();
    let config = unsafe { WKSnapshotConfiguration::new(mtm) };
    unsafe {
        config.setAfterScreenUpdates(true);
    }

    let cb_slot = Mutex::new(Some(cb));
    let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        let Some(callback) = cb_slot.lock().ok().and_then(|mut g| g.take()) else {
            return;
        };
        if !error.is_null() {
            let err_ref = unsafe { &*error };
            callback(Err(format!(
                "Could not capture tab {tab_id}: {}",
                err_ref.localizedDescription()
            )));
            return;
        }
        if image.is_null() {
            callback(Err(format!("Screenshot produced no image data for tab {tab_id}")));
            return;
        }
        let img = unsafe { &*image };
        match encode_ns_image(img, format, quality) {
            Ok(b64) => callback(Ok(b64)),
            Err(err) => callback(Err(err)),
        }
    });

    unsafe {
        wk.takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
    }
}

fn encode_ns_image(
    image: &NSImage,
    format: ScreenshotFormat,
    quality: Option<f64>,
) -> Result<String, String> {
    let tiff = image
        .TIFFRepresentation()
        .ok_or_else(|| "Screenshot produced no TIFF representation".to_string())?;
    let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)
        .ok_or_else(|| "Could not build bitmap representation from screenshot".to_string())?;
    let data = match format {
        ScreenshotFormat::Png => {
            let empty: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::new();
            unsafe {
                bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &empty)
            }
        }
        ScreenshotFormat::Jpeg => {
            let q = quality.unwrap_or(92.0).clamp(0.0, 100.0) / 100.0;
            let num: Retained<AnyObject> = Retained::into_super(Retained::into_super(
                NSNumber::new_f64(q),
            ))
            .into();
            let key = unsafe { NSImageCompressionFactor };
            let props = NSDictionary::from_slices(&[key], &[&*num]);
            unsafe {
                bitmap.representationUsingType_properties(NSBitmapImageFileType::JPEG, &props)
            }
        }
    }
    .ok_or_else(|| "Could not encode screenshot image".to_string())?;

    let bytes = unsafe { data.as_bytes_unchecked() };
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn json_map_to_nsdictionary(
    map: &Map<String, Value>,
) -> Result<Retained<NSDictionary<NSString, AnyObject>>, String> {
    if map.is_empty() {
        return Ok(NSDictionary::new());
    }
    let bytes = serde_json::to_vec(map).map_err(|e| format!("Failed to encode arguments: {e}"))?;
    let ns_data = NSData::with_bytes(&bytes);
    let obj = NSJSONSerialization::JSONObjectWithData_options_error(
        &ns_data,
        NSJSONReadingOptions::empty(),
    )
    .map_err(|e| format!("Failed to deserialize arguments for WebKit: {}", e.localizedDescription()))?;
    let dict = obj
        .downcast::<NSDictionary>()
        .map_err(|_| "Arguments did not deserialize as dictionary".to_string())?;
    // SAFETY: JSON object keys are always NSString and values are Foundation JSON objects.
    let typed: Retained<NSDictionary<NSString, AnyObject>> = unsafe { Retained::cast_unchecked(dict) };
    Ok(typed)
}

fn objc_to_json(obj: &AnyObject) -> Result<Value, String> {
    if obj.downcast_ref::<NSNull>().is_some() {
        return Ok(Value::Null);
    }
    let mut ptrs = [NonNull::from(obj)];
    let wrapped = unsafe {
        NSArray::arrayWithObjects_count(NonNull::new_unchecked(ptrs.as_mut_ptr()), 1)
    };
    let valid = unsafe { NSJSONSerialization::isValidJSONObject(&wrapped) };
    if !valid {
        return Err("value is not valid JSON".to_string());
    }
    let data = unsafe {
        NSJSONSerialization::dataWithJSONObject_options_error(
            &wrapped,
            NSJSONWritingOptions::empty(),
        )
    }
    .map_err(|e| e.localizedDescription().to_string())?;
    let bytes = unsafe { data.as_bytes_unchecked() };
    let parsed: Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    match parsed {
        Value::Array(mut arr) if arr.len() == 1 => Ok(arr.remove(0)),
        _ => Err("unexpected JSON wrapper".to_string()),
    }
}

fn describe_wk_error(err: &NSError, tab_id: u64) -> String {
    let domain = err.domain().to_string();
    let code = err.code();
    let localized = err.localizedDescription().to_string();
    if domain != "WKErrorDomain" {
        return format!("JavaScript call in tab {tab_id} failed: {localized}");
    }
    let wk_code = WKErrorCode(code);
    if wk_code == WKErrorCode::JavaScriptExceptionOccurred {
        let user_info = err.userInfo();
        let message = user_info
            .objectForKey(ns_string!("WKJavaScriptExceptionMessage"))
            .and_then(|v| v.downcast::<NSString>().ok())
            .map(|s| s.to_string())
            .unwrap_or(localized);
        if message.contains("no longer reachable") {
            return format!("Navigation interrupted the JavaScript call in tab {tab_id}");
        }
        return format!("JavaScript exception in tab {tab_id}: {message}");
    }
    if wk_code == WKErrorCode::JavaScriptResultTypeIsUnsupported {
        return format!("The result in tab {tab_id} is not JSON-serializable");
    }
    if wk_code == WKErrorCode::JavaScriptInvalidFrameTarget {
        return format!("The frame targeted in tab {tab_id} no longer exists");
    }
    if wk_code == WKErrorCode::WebContentProcessTerminated || wk_code == WKErrorCode::WebViewInvalidated
    {
        return format!("The page in tab {tab_id} crashed or was closed during the JavaScript call");
    }
    format!("JavaScript call in tab {tab_id} failed: {localized}")
}
