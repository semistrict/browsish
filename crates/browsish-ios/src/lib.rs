//! C ABI bridge exposing `browsish-native-core` (Skia Metal renderer, BVS transport,
//! 120Hz kinetic scroll, cookie jar, and view session state machine) to the Swift/UIKit iOS shell.

use std::ffi::c_void;
use std::slice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once};

use browsish_native_core::host::{HostConfig, HostPlatform, NativeHostCore, ViewRect};
use browsish_native_core::link_access::{self, StoredCookie};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use browsish_native_core::metal::{IOS_SKIA_RESOURCE_CACHE_BYTES, MetalSkiaContext};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2::rc::Retained;
#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2_quartz_core::CAMetalLayer;
use serde::Deserialize;
use serde_json::Value;
use skia_safe::Canvas;
use tracing::{error, info, warn};

static LOG_INIT: Once = Once::new();

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BrowsishIosCallbacks {
    pub user_data: *mut c_void,
    pub eval_js: Option<unsafe extern "C" fn(*mut c_void, *const u8, usize)>,
    pub set_metal_frame: Option<unsafe extern "C" fn(*mut c_void, f64, f64, f64, f64, bool)>,
    pub write_clipboard: Option<unsafe extern "C" fn(*mut c_void, *const u8, usize)>,
    pub wake_main: Option<unsafe extern "C" fn(*mut c_void)>,
}

/// Wrapper so `wake_main` callback + `user_data` can cross into Tokio transport threads safely
/// while guarded by an `alive` flag cleared before host teardown.
#[derive(Clone)]
struct WakeBridge {
    user_data: usize,
    wake_fn: Option<unsafe extern "C" fn(*mut c_void)>,
    alive: Arc<AtomicBool>,
}

impl WakeBridge {
    fn wake(&self) {
        if !self.alive.load(Ordering::Acquire) {
            return;
        }
        if let Some(f) = self.wake_fn {
            unsafe {
                f(self.user_data as *mut c_void);
            }
        }
    }
}

struct IosPlatform {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    metal: MetalSkiaContext,
    callbacks: BrowsishIosCallbacks,
    wake: WakeBridge,
    scale: f32,
    metal_hidden: bool,
}

impl HostPlatform for IosPlatform {
    fn default_scale(&self) -> f32 {
        self.scale.max(1.0)
    }

    fn is_metal_view_hidden(&self) -> bool {
        self.metal_hidden
    }

    fn eval_js(&mut self, script: &str) {
        if let Some(f) = self.callbacks.eval_js {
            unsafe {
                f(self.callbacks.user_data, script.as_ptr(), script.len());
            }
        }
    }

    fn write_clipboard(&mut self, text: &str) {
        if let Some(f) = self.callbacks.write_clipboard {
            unsafe {
                f(self.callbacks.user_data, text.as_ptr(), text.len());
            }
        }
    }

    fn set_metal_frame(&mut self, rect: ViewRect) {
        let visible = rect.visible && rect.width >= 1.0 && rect.height >= 1.0;
        self.metal_hidden = !visible;
        if let Some(f) = self.callbacks.set_metal_frame {
            unsafe {
                f(
                    self.callbacks.user_data,
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height,
                    visible,
                );
            }
        }
    }

    fn render_frame(
        &mut self,
        view_w: f32,
        view_h: f32,
        dpr: f32,
        needs_readback: bool,
        sync_present: bool,
        draw: &mut dyn FnMut(&Canvas),
    ) {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            self.metal.set_needs_readback(needs_readback);
            self.metal
                .render(view_w, view_h, dpr, sync_present, |canvas| {
                    draw(canvas);
                });
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            let _ = (view_w, view_h, dpr, needs_readback, sync_present, draw);
        }
    }

    fn make_wake_callback(&self, wake_flag: Arc<AtomicBool>) -> Arc<dyn Fn() + Send + Sync> {
        let bridge = self.wake.clone();
        Arc::new(move || {
            if !bridge.alive.load(Ordering::Acquire) {
                wake_flag.store(false, Ordering::Release);
                return;
            }
            bridge.wake();
        })
    }
}

pub struct BrowsishIosHost {
    platform: IosPlatform,
    core: NativeHostCore,
    alive: Arc<AtomicBool>,
}

#[derive(Deserialize)]
struct JsCookieInput {
    name: String,
    value: String,
    domain: String,
    path: String,
    secure: bool,
}

unsafe fn utf8_from_raw<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if ptr.is_null() || len == 0 {
        return None;
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).ok()
}

#[unsafe(no_mangle)]
pub extern "C" fn browsish_ios_init_logging() {
    LOG_INIT.call_once(|| {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .with_ansi(false)
            .try_init();
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn browsish_ios_begin_cookie_mirroring() {
    link_access::begin_mirroring();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_set_cookies_json(json_utf8: *const u8, json_len: usize) {
    let Some(raw) = (unsafe { utf8_from_raw(json_utf8, json_len) }) else {
        link_access::JAR.replace_all([]);
        return;
    };
    match serde_json::from_str::<Vec<JsCookieInput>>(raw) {
        Ok(list) => {
            link_access::JAR.replace_all(list.into_iter().map(|c| StoredCookie {
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path,
                secure: c.secure,
            }));
        }
        Err(err) => {
            warn!(%err, "failed to parse cookies JSON from WKHTTPCookieStore");
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_host_create(
    ca_metal_layer: *mut c_void,
    initial_scale: f64,
    callbacks: BrowsishIosCallbacks,
) -> *mut BrowsishIosHost {
    browsish_ios_init_logging();

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let metal = {
        if ca_metal_layer.is_null() {
            error!("browsish_ios_host_create called with null CAMetalLayer");
            return std::ptr::null_mut();
        }
        let Some(layer) = (unsafe { Retained::retain(ca_metal_layer as *mut CAMetalLayer) }) else {
            error!("failed to retain CAMetalLayer pointer");
            return std::ptr::null_mut();
        };
        match MetalSkiaContext::with_existing_layer(layer, IOS_SKIA_RESOURCE_CACHE_BYTES) {
            Ok(ctx) => ctx,
            Err(err) => {
                error!(%err, "failed to create MetalSkiaContext for iOS");
                return std::ptr::null_mut();
            }
        }
    };
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let _ = ca_metal_layer;

    let alive = Arc::new(AtomicBool::new(true));
    let wake = WakeBridge {
        user_data: callbacks.user_data as usize,
        wake_fn: callbacks.wake_main,
        alive: Arc::clone(&alive),
    };

    let host = BrowsishIosHost {
        platform: IosPlatform {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            metal,
            callbacks,
            wake,
            scale: (initial_scale as f32).max(1.0),
            metal_hidden: true,
        },
        core: NativeHostCore::new(HostConfig::ios()),
        alive,
    };

    info!("initialized Browsish iOS Metal host");
    Box::into_raw(Box::new(host))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_host_destroy(host: *mut BrowsishIosHost) {
    if host.is_null() {
        return;
    }
    let mut boxed = unsafe { Box::from_raw(host) };
    boxed.alive.store(false, Ordering::Release);
    boxed.core.shutdown();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_on_js_message(
    host: *mut BrowsishIosHost,
    json_utf8: *const u8,
    json_len: usize,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    let Some(raw) = (unsafe { utf8_from_raw(json_utf8, json_len) }) else {
        return;
    };
    let Ok(msg) = serde_json::from_str::<Value>(raw) else {
        warn!("ignoring invalid JSON message from iOS WKWebView");
        return;
    };
    let Some(kind) = msg.get("type").and_then(|v| v.as_str()) else {
        return;
    };
    let _ = host.core.handle_js_message(kind, &msg, &mut host.platform);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_tick(
    host: *mut BrowsishIosHost,
    scale: f64,
    is_foreground: bool,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    if scale.is_finite() && scale >= 1.0 {
        host.platform.scale = scale as f32;
    }
    host.core.drain_all(is_foreground, &mut host.platform);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_render(
    host: *mut BrowsishIosHost,
    scale: f64,
    sync_present: bool,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    if scale.is_finite() && scale >= 1.0 {
        host.platform.scale = scale as f32;
    }
    host.core.render_active(sync_present, &mut host.platform);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_open_external_url(
    host: *mut BrowsishIosHost,
    url_utf8: *const u8,
    url_len: usize,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    let Some(url) = (unsafe { utf8_from_raw(url_utf8, url_len) }) else {
        return;
    };
    host.core.open_external_url_in_tab(url);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_did_receive_memory_warning(host: *mut BrowsishIosHost) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    info!("iOS memory warning: trimming parked views and GPU caches");
    host.core.trim_memory();
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    host.platform.metal.purge_resources();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_has_active_animation(host: *const BrowsishIosHost) -> bool {
    let Some(host) = (unsafe { host.as_ref() }) else {
        return false;
    };
    host.core.has_active_animation()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_is_zoomed(host: *const BrowsishIosHost) -> bool {
    let Some(host) = (unsafe { host.as_ref() }) else {
        return false;
    };
    host.core.is_active_view_zoomed()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_is_fast_fling(host: *const BrowsishIosHost) -> bool {
    let Some(host) = (unsafe { host.as_ref() }) else {
        return false;
    };
    host.core.is_fast_fling()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_cancel_fling(host: *mut BrowsishIosHost) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    host.core.cancel_fling();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_touch_scroll_begin(
    host: *mut BrowsishIosHost,
    anchor_x: f32,
    anchor_y: f32,
    view_w: f32,
    view_h: f32,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    host.core
        .touch_scroll_begin(anchor_x, anchor_y, view_w, view_h);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_touch_scroll_move(
    host: *mut BrowsishIosHost,
    cur_x: f32,
    cur_y: f32,
    dx: f32,
    dy: f32,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    host.core
        .touch_scroll_move(cur_x, cur_y, dx, dy, &mut host.platform);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_ios_touch_scroll_end(
    host: *mut BrowsishIosHost,
    vx_px_per_ms: f32,
    vy_px_per_ms: f32,
) {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return;
    };
    host.core
        .touch_scroll_end(vx_px_per_ms, vy_px_per_ms, &mut host.platform);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_json_mirror_populates_link_access_jar() {
        let json = r#"[
            {"name":"browsish_access","value":"tok123","domain":"browsish.example.com","path":"/i/abc","secure":true},
            {"name":"browsish_grant","value":"secret","domain":"browsish.example.com","path":"/i/abc","secure":true}
        ]"#;
        unsafe {
            browsish_ios_set_cookies_json(json.as_ptr(), json.len());
        }
        assert!(link_access::access_for(
            "https://browsish.example.com/i/abc/ws"
        ).is_some());
        assert!(!link_access::access_for(
            "https://browsish.example.com/"
        ).is_some());
        unsafe {
            browsish_ios_set_cookies_json(std::ptr::null(), 0);
        }
        assert!(!link_access::access_for(
            "https://browsish.example.com/i/abc/ws"
        ).is_some());
    }
}
