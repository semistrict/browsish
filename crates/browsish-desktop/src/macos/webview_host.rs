use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use browsish_native_core::cloud::open_system_browser;
use browsish_native_core::config::{DEFAULT_REMOTE_HOST, DesktopConfig, RemoteEndpoint};
use browsish_native_core::host::{HostConfig, HostPlatform, NativeHostCore, ViewRect};
use browsish_native_core::metal::MetalSkiaContext;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{MainThreadMarker, MainThreadOnly, Message, define_class, msg_send, sel};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAppearance, NSApplication, NSApplicationActivationPolicy,
    NSApplicationDelegate, NSAutoresizingMaskOptions, NSBackingStoreType, NSColor,
    NSEventModifierFlags, NSMenu, NSMenuItem, NSPasteboard, NSPasteboardTypeString, NSTextField,
    NSView, NSWindow, NSWindowButton, NSWindowDelegate, NSWindowStyleMask, NSWindowTitleVisibility,
    NSWorkspace,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{
    NSArray, NSData, NSError, NSHTTPURLResponse, NSNotification, NSNumber, NSObject,
    NSObjectProtocol, NSString, NSTimer, NSURL, NSURLRequest, NSURLResponse,
};
use objc2_quartz_core::CATransaction;
use objc2_web_kit::{
    WKDownload, WKDownloadDelegate, WKFrameInfo, WKNavigation, WKNavigationAction,
    WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse,
    WKNavigationResponsePolicy, WKScriptMessage, WKScriptMessageHandler, WKUIDelegate,
    WKUserContentController, WKUserScript, WKUserScriptInjectionTime, WKWebView,
    WKWebViewConfiguration, WKWebsiteDataStore, WKWindowFeatures,
};
use serde_json::{Value, json};
use skia_safe::Canvas;
use tracing::{debug, info, warn};

use crate::bridge::{DeviceBridgeHandle, DeviceBridgeState, bridge_ws_url_for_base};
use crate::exit_node::{ExitNodeHandle, ExitNodeState, exit_node_ws_url_for_base};

const NATIVE_BRIDGE_JS: &str = r#"
(() => {
  if (window.__BROWSISH_NATIVE__) return;
  const viewListeners = new Map();
  const exitListeners = new Set();
  const bridgeListeners = new Set();
  let cachedExitState = {
    enabled: false,
    allowLan: false,
    state: "off",
    tunReady: false,
    rttMs: null,
    activeTcp: 0,
    activeUdp: 0,
    bytesUp: 0,
    bytesDown: 0,
    error: null
  };
  let cachedBridgeState = {
    state: "off",
    rttMs: null,
    hasAppleBrowserEntitlement: false,
    applePasskeysAuthState: "unentitled",
    applePasskeysAvailable: false,
    touchIdAvailable: false,
    passkeysBackend: "touch_id_fallback",
    hosts: [],
    activeChannels: 0
  };

  function post(payload) {
    try {
      window.webkit.messageHandlers.browsish.postMessage(JSON.stringify(payload));
    } catch (e) {
      console.error("[browsish-native] postMessage failed:", e);
    }
  }

  window.__BROWSISH_NATIVE__ = {
    version: "0.2.0",
    platform: "macos-metal",
    capabilities: { capture: true, recording: true, audioStream: true },

    createView(viewId, config) {
      post({ type: "view.create", viewId, config });
    },
    setViewRect(viewId, rect) {
      post({
        type: "view.rect",
        viewId,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        visible: !!rect.visible
      });
    },
    command(viewId, name, args) {
      post({ type: "view.cmd", viewId, name, args });
    },
    fling(viewId, x, y, vx, vy) {
      post({ type: "view.fling", viewId, x, y, vx, vy });
    },
    disposeView(viewId) {
      viewListeners.delete(viewId);
      post({ type: "view.dispose", viewId });
    },
    onViewEvent(viewId, cb) {
      viewListeners.set(viewId, cb);
      return () => {
        if (viewListeners.get(viewId) === cb) viewListeners.delete(viewId);
      };
    },

    setActiveInstance(baseUrl) {
      post({ type: "exitNode.setInstance", baseUrl: baseUrl || null });
    },
    setExitNode(enabled, allowLan) {
      post({
        type: "exitNode.setConfig",
        enabled: !!enabled,
        allowLan: allowLan === undefined ? !!cachedExitState.allowLan : !!allowLan
      });
    },
    getExitNodeState() {
      return cachedExitState;
    },
    onExitNodeState(cb) {
      exitListeners.add(cb);
      try { cb(cachedExitState); } catch {}
      return () => exitListeners.delete(cb);
    },
    getDeviceBridgeState() {
      return cachedBridgeState;
    },
    onDeviceBridgeState(cb) {
      bridgeListeners.add(cb);
      try { cb(cachedBridgeState); } catch {}
      return () => bridgeListeners.delete(cb);
    },
    startWindowDrag() {
      post({ type: "window.drag" });
    },
    toggleWindowZoom() {
      post({ type: "window.zoom" });
    },
    setChromeVisible(visible) {
      post({ type: "window.chromeVisible", visible: !!visible });
    },
    requestPaste() {
      post({ type: "clipboard.paste" });
    },
    writeClipboard(text) {
      post({ type: "clipboard.write", text: String(text ?? "") });
    },
    /** Opens an http(s) URL in the user's own browser (e.g. to approve a sign-in there). */
    openExternal(url) {
      post({ type: "app.openExternal", url: String(url ?? "") });
    },
    /** Brings the app back in front of the browser it sent the user to. */
    focusApp() {
      post({ type: "app.focus" });
    },
    /** Reveals a saved download in Finder. */
    revealDownload(path) {
      post({ type: "download.reveal", path: String(path ?? "") });
    },

    _handleNativePaste(text) {
      if (typeof text !== "string" || !text.length) return;
      const el = document.activeElement;
      const isTextInput =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement &&
          !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(
            (el.type || "text").toLowerCase(),
          ));
      if (isTextInput && !el.readOnly && !el.disabled) {
        const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
        const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
        el.setRangeText(text, start, end, "end");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        document.execCommand("insertText", false, text);
        return;
      }
      post({ type: "clipboard.pasteToActiveView", text });
    },
    _handleNativeEdit(action) {
      const el = document.activeElement;
      const isTextInput =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement &&
          !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(
            (el.type || "text").toLowerCase(),
          ));
      const isLocalEditable =
        (isTextInput && !el.disabled) || (el instanceof HTMLElement && el.isContentEditable);
      if (isLocalEditable) {
        if (action === "selectAll" && isTextInput) {
          el.select();
          return;
        }
        if ((action === "copy" || action === "cut") && isTextInput) {
          const start = typeof el.selectionStart === "number" ? el.selectionStart : 0;
          const end = typeof el.selectionEnd === "number" ? el.selectionEnd : 0;
          const selected = el.value.slice(start, end);
          if (selected) {
            post({ type: "clipboard.write", text: selected });
            if (action === "cut" && !el.readOnly) {
              el.setRangeText("", start, end, "end");
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }
          }
          return;
        }
        document.execCommand(action);
        return;
      }
      post({ type: "edit.forwardToActiveView", action });
    },

    _dispatchViewEvent(viewId, ev) {
      const cb = viewListeners.get(viewId);
      if (cb) {
        try { cb(ev); } catch (e) { console.error("[browsish-native] view listener error:", e); }
      }
    },
    _dispatchExitNodeState(state) {
      cachedExitState = state || cachedExitState;
      for (const cb of exitListeners) {
        try { cb(cachedExitState); } catch (e) { console.error("[browsish-native] exit listener error:", e); }
      }
    },
    _dispatchDeviceBridgeState(state) {
      cachedBridgeState = state || cachedBridgeState;
      for (const cb of bridgeListeners) {
        try { cb(cachedBridgeState); } catch (e) { console.error("[browsish-native] bridge listener error:", e); }
      }
    }
  };

  // Integrate macOS traffic lights seamlessly into the web chrome (no separate titlebar strip).
  function installFramelessChrome() {
    document.documentElement.classList.add("browsish-native-macos");
    if (!document.getElementById("browsish-native-macos-style")) {
      const style = document.createElement("style");
      style.id = "browsish-native-macos-style";
      style.textContent = `
        html.browsish-native-macos #tab-bar:not(.vertical-sidebar) {
          padding-left: 78px !important;
          min-height: 38px !important;
          padding-top: 6px !important;
          padding-bottom: 0 !important;
          align-items: flex-end !important;
          -webkit-user-select: none;
          user-select: none;
        }
        html.browsish-native-macos #tab-bar:not(.vertical-sidebar) .tab-item {
          height: 30px;
        }
        html.browsish-native-macos.browsish-has-vertical-tabs #chrome {
          padding-left: 78px !important;
          min-height: 44px !important;
          -webkit-user-select: none;
          user-select: none;
        }
        html.browsish-native-macos:not(.browsish-has-tabbar) .page {
          padding-top: 42px !important;
        }
        html.browsish-native-macos:not(.browsish-has-tabbar) body > .card,
        html.browsish-native-macos:not(.browsish-has-tabbar) main {
          margin-top: 28px;
        }
      `;
      (document.head || document.documentElement).appendChild(style);
    }

    const syncHasTabbar = () => {
      const tabBarEl = document.getElementById("tab-bar");
      const hasTabBar = !!tabBarEl;
      const hasVerticalTabs = !!(tabBarEl && tabBarEl.classList.contains("vertical-sidebar"));
      document.documentElement.classList.toggle("browsish-has-tabbar", hasTabBar);
      document.documentElement.classList.toggle("browsish-has-vertical-tabs", hasVerticalTabs);
      const hudEl = document.getElementById("hud");
      if (hudEl && /canvaskit/i.test(hudEl.textContent || "")) {
        hudEl.textContent = "connecting Metal…";
      }
      const urlInput = document.getElementById("url-input");
      if (urlInput instanceof HTMLInputElement && !urlInput.__browsishSelectAllWired) {
        urlInput.__browsishSelectAllWired = true;
        let selectOnUp = false;
        urlInput.addEventListener("mousedown", () => {
          if (document.activeElement !== urlInput) {
            selectOnUp = true;
          }
        });
        urlInput.addEventListener("focus", () => {
          urlInput.select();
        });
        urlInput.addEventListener("mouseup", (e) => {
          if (selectOnUp) {
            selectOnUp = false;
            e.preventDefault();
            urlInput.select();
          }
        });
        urlInput.addEventListener("blur", () => {
          selectOnUp = false;
        });
      }
    };
    syncHasTabbar();

    const isInteractive = (el) => {
      if (!(el instanceof Element)) return false;
      return !!el.closest("button, a, input, select, textarea, label, [role='button'], [role='tab'], .tab-item, .tab-close");
    };

    const inWindowDragZone = (target, clientY) => {
      const tabBar = document.getElementById("tab-bar");
      const chromeBar = document.getElementById("chrome");
      const chromeVisible =
        chromeBar &&
        (!chromeBar.classList.contains("collapsed") ||
          chromeBar.classList.contains("hover-revealed"));
      const inTabBar = tabBar && target instanceof Node && tabBar.contains(target);
      const inChromeBar = chromeVisible && target instanceof Node && chromeBar.contains(target);
      const inTopStrip = !tabBar && !chromeBar && clientY <= 38;
      return !!(inTabBar || inChromeBar || inTopStrip);
    };

    window.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isInteractive(e.target)) return;
      if (inWindowDragZone(e.target, e.clientY)) {
        e.preventDefault();
        window.__BROWSISH_NATIVE__.startWindowDrag();
      }
    }, true);

    window.addEventListener("dblclick", (e) => {
      if (isInteractive(e.target)) return;
      if (inWindowDragZone(e.target, e.clientY)) {
        e.preventDefault();
        window.__BROWSISH_NATIVE__.toggleWindowZoom();
      }
    }, true);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", installFramelessChrome, { once: true });
  } else {
    installFramelessChrome();
  }
})();
"#;

#[derive(Debug, Clone)]
pub struct LaunchOptions {
    pub remote_url: Option<String>,
    pub initial_page_url: Option<String>,
    pub show_hud: bool,
}

struct MacPlatform {
    window: Retained<NSWindow>,
    metal_view: Retained<NSView>,
    webview: Retained<WKWebView>,
    metal: MetalSkiaContext,
    pending_browser_base_url: Option<String>,
    pending_connection_sync: bool,
}

impl MacPlatform {
    fn eval_js(&self, script: &str) {
        let ns = NSString::from_str(script);
        unsafe {
            self.webview
                .evaluateJavaScript_completionHandler(&ns, None);
        }
    }
}

impl HostPlatform for MacPlatform {
    fn default_scale(&self) -> f32 {
        (self.window.backingScaleFactor() as f32).max(1.0)
    }

    fn is_metal_view_hidden(&self) -> bool {
        self.metal_view.isHidden()
    }

    fn eval_js(&mut self, script: &str) {
        MacPlatform::eval_js(self, script);
    }

    fn write_clipboard(&mut self, text: &str) {
        write_macos_clipboard_text(text);
    }

    fn set_metal_frame(&mut self, rect: ViewRect) {
        let content_h = self
            .window
            .contentView()
            .map(|v| v.bounds().size.height)
            .unwrap_or(860.0);
        let visible = rect.visible && rect.width >= 1.0 && rect.height >= 1.0;

        CATransaction::begin();
        CATransaction::setDisableActions(true);
        if visible {
            let appkit_y = (content_h - rect.y - rect.height).max(0.0);
            self.metal_view.setFrame(CGRect::new(
                CGPoint::new(rect.x, appkit_y),
                CGSize::new(rect.width, rect.height),
            ));
            self.metal_view.setHidden(false);
        } else {
            self.metal_view.setHidden(true);
        }
        CATransaction::commit();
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
        self.metal.set_needs_readback(needs_readback);
        self.metal.render(view_w, view_h, dpr, sync_present, |canvas| {
            draw(canvas);
        });
    }

    fn make_wake_callback(&self, wake_flag: Arc<AtomicBool>) -> Arc<dyn Fn() + Send + Sync> {
        Arc::new(move || {
            let wf = Arc::clone(&wake_flag);
            DispatchQueue::main().exec_async(move || {
                if with_host(|host| host.drain_all()).is_none() {
                    wf.store(false, Ordering::Release);
                }
            });
        })
    }

    fn on_browser_base_url(&mut self, base_url: &str) {
        self.pending_browser_base_url = Some(base_url.to_owned());
    }

    fn on_connection_changed(&mut self) {
        self.pending_connection_sync = true;
    }
}

struct HostState {
    config: DesktopConfig,
    root_origin: String,
    platform: MacPlatform,
    core: NativeHostCore,
    exit_node: ExitNodeHandle,
    device_bridge: DeviceBridgeHandle,
    active_exit_base_url: Option<String>,
    last_exit_json: String,
    last_bridge_json: String,
    /// In-flight WKWebView downloads (`ptr -> (Retained<WKDownload>, destination_path)`).
    active_downloads: HashMap<usize, (Retained<WKDownload>, Option<PathBuf>)>,
}

thread_local! {
    static HOST: RefCell<Option<HostState>> = const { RefCell::new(None) };
}

fn with_host<R>(f: impl FnOnce(&mut HostState) -> R) -> Option<R> {
    HOST.with(|cell| {
        let Ok(mut borrow) = cell.try_borrow_mut() else {
            return None;
        };
        borrow.as_mut().map(f)
    })
}

impl HostState {
    fn flush_platform_side_effects(&mut self) {
        let mut need_sync = self.platform.pending_connection_sync;
        self.platform.pending_connection_sync = false;
        if let Some(base_url) = self.platform.pending_browser_base_url.take() {
            self.active_exit_base_url = Some(base_url);
            need_sync = true;
        }
        if need_sync {
            self.sync_exit_node_target();
        }
    }

    fn drain_all(&mut self) {
        let foreground = MainThreadMarker::new()
            .is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive());
        self.core.drain_all(foreground, &mut self.platform);
        self.flush_platform_side_effects();
        self.sync_exit_node_to_js(false);
        self.sync_device_bridge_to_js(false);
    }

    fn build_exit_node_json(&self) -> Value {
        let snap = self.exit_node.snapshot();
        let (state_str, err_msg) = match &snap.state {
            ExitNodeState::Off => ("off", None),
            ExitNodeState::Connecting => ("connecting", None),
            ExitNodeState::Active => ("active", None),
            ExitNodeState::Error(e) => ("error", Some(e.clone())),
        };
        json!({
            "enabled": self.config.exit_node_enabled,
            "allowLan": self.config.exit_node_allow_lan,
            "state": state_str,
            "tunReady": snap.tun_ready,
            "rttMs": snap.rtt_ms,
            "activeTcp": snap.active_tcp,
            "activeUdp": snap.active_udp,
            "bytesUp": snap.bytes_up,
            "bytesDown": snap.bytes_down,
            "error": err_msg,
        })
    }

    fn sync_exit_node_target(&mut self) {
        // The tunnel and the bridge serve a browser in use: off while the app sits in the
        // background or its view is not connected (its browser asleep, say), so that neither
        // keeps a browser awake nor wakes one.
        let live = !self.core.is_foreground_paused() && self.core.is_active_view_connected();
        let live_base = if live {
            self.active_exit_base_url.clone()
        } else {
            None
        };
        let target = if self.config.exit_node_enabled {
            live_base.as_deref().and_then(exit_node_ws_url_for_base)
        } else {
            None
        };
        self.exit_node
            .configure(target, self.config.exit_node_allow_lan);
        self.sync_exit_node_to_js(true);

        let bridge_target = std::env::var("BROWSISH_BRIDGE_WS")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| live_base.as_deref().and_then(bridge_ws_url_for_base));
        self.device_bridge.configure(bridge_target);
        self.sync_device_bridge_to_js(true);
    }

    fn sync_exit_node_to_js(&mut self, force: bool) {
        let payload = self.build_exit_node_json();
        let serialized = serde_json::to_string(&payload).unwrap_or_default();
        if !force && serialized == self.last_exit_json {
            return;
        }
        self.last_exit_json = serialized.clone();
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._dispatchExitNodeState({serialized});"
        );
        self.platform.eval_js(&script);
    }

    fn sync_device_bridge_to_js(&mut self, force: bool) {
        let snap = self.device_bridge.snapshot();
        let (state_str, err_msg) = match &snap.state {
            DeviceBridgeState::Off => ("off", None),
            DeviceBridgeState::Connecting => ("connecting", None),
            DeviceBridgeState::Active => ("active", None),
            DeviceBridgeState::Error(e) => ("error", Some(e.clone())),
        };
        let payload = json!({
            "state": state_str,
            "error": err_msg,
            "rttMs": snap.rtt_ms,
            "hasAppleBrowserEntitlement": snap.has_apple_browser_entitlement,
            "applePasskeysAuthState": snap.apple_passkeys_auth_state,
            "applePasskeysAvailable": snap.apple_passkeys_available,
            "touchIdAvailable": snap.touch_id_available,
            "passkeysBackend": snap.passkeys_backend,
            "hosts": snap.hosts,
            "activeChannels": snap.active_channels,
        });
        let serialized = serde_json::to_string(&payload).unwrap_or_default();
        if !force && serialized == self.last_bridge_json {
            return;
        }
        self.last_bridge_json = serialized.clone();
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._dispatchDeviceBridgeState({serialized});"
        );
        self.platform.eval_js(&script);
    }

    /// URLs macOS hands the app: web links open as remote tabs; the app's own scheme (e.g. Bouncer's
    /// "Return to Browsish" after a sign-in approved in the user's browser) only brings it back.
    fn open_external_urls(&mut self, urls: &[String]) {
        for raw in urls {
            self.core.open_external_url_in_tab(raw);
        }
        self.bring_to_front();
    }

    fn bring_to_front(&self) {
        if let Some(mtm) = MainThreadMarker::new() {
            #[allow(deprecated)]
            NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        }
        self.platform.window.makeKeyAndOrderFront(None);
    }

    fn handle_native_paste(&self) {
        let Some(text) = read_macos_clipboard_text() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        let encoded = serde_json::to_string(&text).unwrap_or_else(|_| "\"\"".to_owned());
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._handleNativePaste({encoded});"
        );
        self.platform.eval_js(&script);
    }

    fn handle_native_edit(&self, action: &str) {
        let encoded = serde_json::to_string(action).unwrap_or_else(|_| "\"\"".to_owned());
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._handleNativeEdit({encoded});"
        );
        self.platform.eval_js(&script);
    }

    fn on_js_message(&mut self, raw: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(raw) else {
            warn!("ignoring invalid JSON message from WKWebView");
            return;
        };
        let Some(kind) = msg.get("type").and_then(|v| v.as_str()) else {
            return;
        };
        if self.core.handle_js_message(kind, &msg, &mut self.platform) {
            self.flush_platform_side_effects();
            return;
        }
        match kind {
            "exitNode.setInstance" => {
                self.active_exit_base_url = msg
                    .get("baseUrl")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_owned());
                self.sync_exit_node_target();
            }
            "exitNode.setConfig" => {
                if let Some(enabled) = msg.get("enabled").and_then(|v| v.as_bool()) {
                    self.config.exit_node_enabled = enabled;
                }
                if let Some(allow_lan) = msg.get("allowLan").and_then(|v| v.as_bool()) {
                    self.config.exit_node_allow_lan = allow_lan;
                }
                self.config.save();
                self.sync_exit_node_target();
            }
            "window.drag" => {
                if let Some(mtm) = MainThreadMarker::new() {
                    let app = NSApplication::sharedApplication(mtm);
                    if let Some(ev) = app.currentEvent() {
                        self.platform.window.performWindowDragWithEvent(&ev);
                    }
                }
            }
            "window.zoom" => {
                self.platform.window.performZoom(None);
            }
            "window.chromeVisible" => {
                let visible = msg
                    .get("visible")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                for btn in [
                    NSWindowButton::CloseButton,
                    NSWindowButton::MiniaturizeButton,
                    NSWindowButton::ZoomButton,
                ] {
                    if let Some(control) = self.platform.window.standardWindowButton(btn) {
                        control.setHidden(!visible);
                    }
                }
            }
            "app.openExternal" => {
                if let Some(url) = msg.get("url").and_then(|v| v.as_str()) {
                    open_external_url(url);
                }
            }
            "app.focus" => self.bring_to_front(),
            "download.reveal" => {
                if let Some(path) = msg.get("path").and_then(|v| v.as_str()) {
                    reveal_download_in_finder(path);
                }
            }
            "clipboard.paste" => {
                self.handle_native_paste();
            }
            "clipboard.write" => {
                if let Some(text) = msg.get("text").and_then(|v| v.as_str()) {
                    write_macos_clipboard_text(text);
                }
            }
            _ => debug!(kind, "ignoring unknown native bridge message"),
        }
    }

    fn shutdown(&mut self) {
        self.exit_node.configure(None, false);
        self.device_bridge.configure(None);
        self.core.shutdown();
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BrowsishWebHostDelegate"]
    struct WebHostDelegate;

    unsafe impl NSObjectProtocol for WebHostDelegate {}

    unsafe impl NSApplicationDelegate for WebHostDelegate {
        #[unsafe(method(applicationShouldTerminateAfterLastWindowClosed:))]
        fn should_terminate(&self, _sender: &NSApplication) -> bool {
            true
        }

        #[unsafe(method(application:openURLs:))]
        fn open_urls(&self, _sender: &NSApplication, urls: &objc2_foundation::NSArray<NSURL>) {
            let list: Vec<String> = urls
                .iter()
                .filter_map(|u| u.absoluteString().map(|s| s.to_string()))
                .collect();
            if !list.is_empty() {
                with_host(|host| host.open_external_urls(&list));
            }
        }

        #[unsafe(method(applicationWillTerminate:))]
        fn will_terminate(&self, _notification: &NSNotification) {
            with_host(|host| host.shutdown());
            std::thread::sleep(Duration::from_millis(120));
        }
    }

    unsafe impl NSWindowDelegate for WebHostDelegate {
        #[unsafe(method(windowDidResize:))]
        fn window_did_resize(&self, _notification: &NSNotification) {
            with_host(|host| {
                if let Some(rect) = host.core.active_view_rect() {
                    host.core.apply_metal_frame(rect, true, &mut host.platform);
                }
            });
        }

        #[unsafe(method(windowDidChangeBackingProperties:))]
        fn window_did_change_backing(&self, _notification: &NSNotification) {
            with_host(|host| host.core.render_active(true, &mut host.platform));
        }
    }

    unsafe impl WKScriptMessageHandler for WebHostDelegate {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        fn did_receive_script_message(
            &self,
            _controller: &WKUserContentController,
            message: &WKScriptMessage,
        ) {
            let body = unsafe { message.body() };
            let raw = body
                .downcast_ref::<NSString>()
                .map(|s| s.to_string())
                .unwrap_or_default();
            if !raw.is_empty() {
                with_host(|host| host.on_js_message(&raw));
            }
        }
    }

    unsafe impl WKNavigationDelegate for WebHostDelegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_policy_for_navigation_action(
            &self,
            _web_view: &WKWebView,
            navigation_action: &WKNavigationAction,
            decision_handler: &block2::DynBlock<dyn Fn(WKNavigationActionPolicy)>,
        ) {
            let policy = if unsafe { navigation_action.shouldPerformDownload() } {
                WKNavigationActionPolicy::Download
            } else {
                WKNavigationActionPolicy::Allow
            };
            decision_handler.call((policy,));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn decide_policy_for_navigation_response(
            &self,
            _web_view: &WKWebView,
            navigation_response: &WKNavigationResponse,
            decision_handler: &block2::DynBlock<dyn Fn(WKNavigationResponsePolicy)>,
        ) {
            let can_show = unsafe { navigation_response.canShowMIMEType() };
            let is_attachment = unsafe { navigation_response.response() }
                .downcast_ref::<NSHTTPURLResponse>()
                .and_then(|resp| {
                    resp.valueForHTTPHeaderField(&NSString::from_str("Content-Disposition"))
                })
                .map(|v| {
                    v.to_string()
                        .trim_start()
                        .to_ascii_lowercase()
                        .starts_with("attachment")
                })
                .unwrap_or(false);
            let policy = if !can_show || is_attachment {
                WKNavigationResponsePolicy::Download
            } else {
                WKNavigationResponsePolicy::Allow
            };
            decision_handler.call((policy,));
        }

        #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
        fn navigation_action_did_become_download(
            &self,
            _web_view: &WKWebView,
            _navigation_action: &WKNavigationAction,
            download: &WKDownload,
        ) {
            let delegate_proto = ProtocolObject::from_ref(self);
            unsafe {
                download.setDelegate(Some(delegate_proto));
            }
            let key = download as *const WKDownload as usize;
            let retained = download.retain();
            with_host(|host| {
                host.active_downloads.insert(key, (retained, None));
            });
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        fn navigation_response_did_become_download(
            &self,
            _web_view: &WKWebView,
            _navigation_response: &WKNavigationResponse,
            download: &WKDownload,
        ) {
            let delegate_proto = ProtocolObject::from_ref(self);
            unsafe {
                download.setDelegate(Some(delegate_proto));
            }
            let key = download as *const WKDownload as usize;
            let retained = download.retain();
            with_host(|host| {
                host.active_downloads.insert(key, (retained, None));
            });
        }

        #[unsafe(method(webView:didFinishNavigation:))]
        fn did_finish_navigation(&self, web_view: &WKWebView, _navigation: Option<&WKNavigation>) {
            with_host(|host| {
                if let Some(title) = unsafe { web_view.title() } {
                    let t = title.to_string();
                    if !t.is_empty() {
                        host.platform.window.setTitle(&NSString::from_str(&t));
                    }
                }
                if let Some(url) = unsafe { web_view.URL() } {
                    if let Some(s) = url.absoluteString() {
                        let url_str = s.to_string();
                        if !RemoteEndpoint::parse(&url_str).is_ok_and(|ep| ep.is_browser_url) {
                            host.active_exit_base_url = None;
                            host.sync_exit_node_target();
                        }
                    }
                }
                host.sync_exit_node_to_js(true);
                host.sync_device_bridge_to_js(true);
            });
        }
    }

    unsafe impl WKDownloadDelegate for WebHostDelegate {
        #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
        fn decide_destination(
            &self,
            download: &WKDownload,
            _response: &NSURLResponse,
            suggested_filename: &NSString,
            completion_handler: &block2::DynBlock<dyn Fn(*mut NSURL)>,
        ) {
            let dir = user_downloads_dir();
            let dest = unique_download_path(&dir, &suggested_filename.to_string());
            let key = download as *const WKDownload as usize;
            with_host(|host| {
                if let Some(slot) = host.active_downloads.get_mut(&key) {
                    slot.1 = Some(dest.clone());
                } else {
                    host.active_downloads
                        .insert(key, (download.retain(), Some(dest.clone())));
                }
            });
            let file_url = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
            completion_handler.call((Retained::as_ptr(&file_url) as *mut NSURL,));
        }

        #[unsafe(method(downloadDidFinish:))]
        fn download_did_finish(&self, download: &WKDownload) {
            let key = download as *const WKDownload as usize;
            with_host(|host| {
                let dest = host
                    .active_downloads
                    .remove(&key)
                    .and_then(|(_, path)| path);
                if let Some(path) = dest {
                    let filename = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("download")
                        .to_owned();
                    info!(path = %path.display(), "WKWebView download saved");
                    let detail = json!({
                        "filename": filename,
                        "path": path.to_string_lossy(),
                    });
                    let script = format!(
                        "window.dispatchEvent(new CustomEvent('browsish:native-download-saved', {{ detail: {} }}));",
                        detail
                    );
                    host.platform.eval_js(&script);
                }
            });
        }

        #[unsafe(method(download:didFailWithError:resumeData:))]
        fn download_did_fail(
            &self,
            download: &WKDownload,
            error: &NSError,
            _resume_data: Option<&NSData>,
        ) {
            let key = download as *const WKDownload as usize;
            with_host(|host| {
                host.active_downloads.remove(&key);
            });
            warn!(error = %error.localizedDescription(), "WKWebView download failed");
        }
    }

    unsafe impl WKUIDelegate for WebHostDelegate {
        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_webview(
            &self,
            web_view: &WKWebView,
            _configuration: &WKWebViewConfiguration,
            navigation_action: &WKNavigationAction,
            _window_features: &WKWindowFeatures,
        ) -> Option<Retained<WKWebView>> {
            let req = unsafe { navigation_action.request() };
            if let Some(url) = req.URL() {
                if let Some(abs) = url.absoluteString() {
                    let s = abs.to_string();
                    let same_origin =
                        with_host(|host| s.starts_with(&host.root_origin)).unwrap_or(false);
                    if same_origin {
                        unsafe {
                            let _ = web_view.loadRequest(&req);
                        }
                    } else {
                        let _ = open_system_browser(&s);
                    }
                }
            }
            None
        }

        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn js_alert(
            &self,
            _web_view: &WKWebView,
            message: &NSString,
            _frame: &WKFrameInfo,
            completion_handler: &block2::Block<dyn Fn()>,
        ) {
            if let Some(mtm) = MainThreadMarker::new() {
                let alert = NSAlert::new(mtm);
                alert.setMessageText(&NSString::from_str("Browsish"));
                alert.setInformativeText(message);
                alert.addButtonWithTitle(&NSString::from_str("OK"));
                alert.runModal();
            }
            completion_handler.call(());
        }

        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn js_confirm(
            &self,
            _web_view: &WKWebView,
            message: &NSString,
            _frame: &WKFrameInfo,
            completion_handler: &block2::Block<dyn Fn(objc2::runtime::Bool)>,
        ) {
            let ok = if let Some(mtm) = MainThreadMarker::new() {
                let alert = NSAlert::new(mtm);
                alert.setMessageText(&NSString::from_str("Browsish"));
                alert.setInformativeText(message);
                alert.addButtonWithTitle(&NSString::from_str("OK"));
                alert.addButtonWithTitle(&NSString::from_str("Cancel"));
                alert.runModal() == NSAlertFirstButtonReturn
            } else {
                false
            };
            completion_handler.call((objc2::runtime::Bool::new(ok),));
        }

        #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
        fn js_prompt(
            &self,
            _web_view: &WKWebView,
            prompt: &NSString,
            default_text: Option<&NSString>,
            _frame: &WKFrameInfo,
            completion_handler: &block2::Block<dyn Fn(*mut NSString)>,
        ) {
            let result = if let Some(mtm) = MainThreadMarker::new() {
                let alert = NSAlert::new(mtm);
                alert.setMessageText(prompt);
                alert.addButtonWithTitle(&NSString::from_str("OK"));
                alert.addButtonWithTitle(&NSString::from_str("Cancel"));
                let input = NSTextField::initWithFrame(
                    mtm.alloc(),
                    CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(300.0, 24.0)),
                );
                if let Some(dt) = default_text {
                    input.setStringValue(dt);
                }
                alert.setAccessoryView(Some(&input));
                if alert.runModal() == NSAlertFirstButtonReturn {
                    Some(input.stringValue())
                } else {
                    None
                }
            } else {
                None
            };
            match result {
                Some(s) => completion_handler.call((Retained::as_ptr(&s) as *mut NSString,)),
                None => completion_handler.call((std::ptr::null_mut(),)),
            }
        }
    }

    impl WebHostDelegate {
        #[unsafe(method(onTick:))]
        fn on_tick(&self, _timer: &NSTimer) {
            with_host(|host| host.drain_all());
        }

        #[unsafe(method(onOpenDashboard:))]
        fn on_open_dashboard(&self, _sender: Option<&AnyObject>) {
            with_host(|host| {
                let url_str = format!("{}/", host.root_origin.trim_end_matches('/'));
                if let Some(ns_url) = NSURL::URLWithString(&NSString::from_str(&url_str)) {
                    let req = NSURLRequest::requestWithURL(&ns_url);
                    unsafe {
                        let _ = host.platform.webview.loadRequest(&req);
                    }
                }
            });
        }

        #[unsafe(method(onReloadPage:))]
        fn on_reload_page(&self, _sender: Option<&AnyObject>) {
            with_host(|host| unsafe {
                let _ = host.platform.webview.reload();
            });
        }

        #[unsafe(method(onPaste:))]
        fn on_paste(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_paste());
        }

        #[unsafe(method(onCopy:))]
        fn on_copy(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_edit("copy"));
        }

        #[unsafe(method(onCut:))]
        fn on_cut(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_edit("cut"));
        }

        #[unsafe(method(onSelectAll:))]
        fn on_select_all(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_edit("selectAll"));
        }

        #[unsafe(method(onUndo:))]
        fn on_undo(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_edit("undo"));
        }

        #[unsafe(method(onRedo:))]
        fn on_redo(&self, _sender: Option<&AnyObject>) {
            with_host(|host| host.handle_native_edit("redo"));
        }
    }
);

/// Opens a page's `openExternal` request in the user's browser: http(s) only, never a scheme that
/// would launch some other app on the page's say-so.
fn open_external_url(raw: &str) {
    match url::Url::parse(raw) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => {
            if let Err(err) = open_system_browser(url.as_str()) {
                warn!(%err, "failed to open external URL");
            }
        }
        _ => warn!(url = raw, "refusing to open non-http(s) external URL"),
    }
}

fn read_macos_clipboard_text() -> Option<String> {
    let pb = NSPasteboard::generalPasteboard();
    let s = pb.stringForType(unsafe { NSPasteboardTypeString })?;
    Some(s.to_string())
}

fn write_macos_clipboard_text(text: &str) {
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    let _ = pb.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString });
}

impl WebHostDelegate {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = mtm.alloc().set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

fn install_minimal_menu(mtm: MainThreadMarker, app: &NSApplication, target: &AnyObject) {
    let main_menu = NSMenu::new(mtm);

    // App menu
    let app_item = NSMenuItem::new(mtm);
    let app_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("Browsish"));
    let quit = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(
            mtm.alloc(),
            &NSString::from_str("Quit Browsish"),
            Some(sel!(terminate:)),
            &NSString::from_str("q"),
        )
    };
    app_menu.addItem(&quit);
    app_item.setSubmenu(Some(&app_menu));
    main_menu.addItem(&app_item);

    // Edit menu (essential so Cmd+C / Cmd+V / Cmd+X / Cmd+A / Cmd+Z work inside WKWebView!)
    let edit_item = NSMenuItem::new(mtm);
    let edit_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("Edit"));
    for (title, action, key) in [
        ("Undo", sel!(onUndo:), "z"),
        ("Redo", sel!(onRedo:), "Z"),
        ("Cut", sel!(onCut:), "x"),
        ("Copy", sel!(onCopy:), "c"),
        ("Paste", sel!(onPaste:), "v"),
        ("Select All", sel!(onSelectAll:), "a"),
    ] {
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                mtm.alloc(),
                &NSString::from_str(title),
                Some(action),
                &NSString::from_str(key),
            )
        };
        unsafe { item.setTarget(Some(target)) };
        edit_menu.addItem(&item);
    }
    edit_item.setSubmenu(Some(&edit_menu));
    main_menu.addItem(&edit_item);

    // View menu
    let view_item = NSMenuItem::new(mtm);
    let view_menu = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str("View"));
    let dash = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(
            mtm.alloc(),
            &NSString::from_str("Browsers Dashboard"),
            Some(sel!(onOpenDashboard:)),
            &NSString::from_str("h"),
        )
    };
    unsafe { dash.setTarget(Some(target)) };
    dash.setKeyEquivalentModifierMask(
        NSEventModifierFlags::Command | NSEventModifierFlags::Shift,
    );
    view_menu.addItem(&dash);

    let reload = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(
            mtm.alloc(),
            &NSString::from_str("Reload Shell"),
            Some(sel!(onReloadPage:)),
            &NSString::from_str("r"),
        )
    };
    unsafe { reload.setTarget(Some(target)) };
    reload.setKeyEquivalentModifierMask(
        NSEventModifierFlags::Command | NSEventModifierFlags::Shift,
    );
    view_menu.addItem(&reload);

    view_item.setSubmenu(Some(&view_menu));
    main_menu.addItem(&view_item);

    app.setMainMenu(Some(&main_menu));
}

pub fn run(opts: LaunchOptions) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or_else(|| "must run on macOS main thread".to_owned())?;
    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Regular);

    if let Some(dark) =
        NSAppearance::appearanceNamed(&NSString::from_str("NSAppearanceNameDarkAqua"))
    {
        app.setAppearance(Some(&dark));
    }

    let delegate = WebHostDelegate::new(mtm);
    let delegate_obj: &AnyObject = &delegate;
    app.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    install_minimal_menu(mtm, &app, delegate_obj);

    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable
        | NSWindowStyleMask::FullSizeContentView;
    let window_frame = CGRect::new(CGPoint::new(100.0, 100.0), CGSize::new(1360.0, 860.0));
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            mtm.alloc(),
            window_frame,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    window.setTitle(&NSString::from_str("Browsish"));
    window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    window.setTitlebarAppearsTransparent(true);
    window.setMinSize(CGSize::new(640.0, 420.0));
    window.setBackgroundColor(Some(&NSColor::colorWithSRGBRed_green_blue_alpha(
        0.027, 0.043, 0.078, 1.0,
    )));
    window.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    window.center();

    let content_view = window
        .contentView()
        .ok_or_else(|| "window missing contentView".to_owned())?;
    let bounds = content_view.bounds();

    // 1. Native Metal backing view (sits behind the transparent WKWebView)
    let metal = MetalSkiaContext::new()?;
    let metal_view = NSView::initWithFrame(mtm.alloc(), bounds);
    metal_view.setWantsLayer(true);
    metal_view.setLayer(Some(metal.layer()));
    metal_view.setHidden(true);
    content_view.addSubview(&metal_view);

    // 2. Transparent WKWebView (renders 100% of the shared web UI above Metal)
    let config = unsafe { WKWebViewConfiguration::new(mtm) };
    let data_store = unsafe { WKWebsiteDataStore::defaultDataStore(mtm) };
    // The app's own connections to a link carry the access token the web view holds for it.
    let cookie_store = unsafe { data_store.httpCookieStore() };
    super::cookie_mirror::start(&cookie_store, mtm);
    unsafe {
        config.setWebsiteDataStore(&data_store);
        config.setApplicationNameForUserAgent(Some(&NSString::from_str(
            "Version/18.0 Safari/605.1.15 Browsish/0.2",
        )));
    }

    let user_content = unsafe { WKUserContentController::new(mtm) };
    let bridge_script = unsafe {
        WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
            mtm.alloc(),
            &NSString::from_str(NATIVE_BRIDGE_JS),
            WKUserScriptInjectionTime::AtDocumentStart,
            true,
        )
    };
    unsafe {
        user_content.addUserScript(&bridge_script);
        user_content.addScriptMessageHandler_name(
            ProtocolObject::from_ref(&*delegate),
            &NSString::from_str("browsish"),
        );
        config.setUserContentController(&user_content);
    }

    let webview =
        unsafe { WKWebView::initWithFrame_configuration(mtm.alloc(), bounds, &config) };
    webview.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    unsafe {
        // Transparent WKWebView background so our CAMetalLayer shines cleanly through `#surface`.
        let false_num = NSNumber::new_bool(false);
        let _: () = msg_send![
            &*webview,
            setValue: &*false_num,
            forKey: &*NSString::from_str("drawsBackground")
        ];
        // Enable Safari Web Inspector when running macOS 13.3+.
        let can_inspect: bool = msg_send![&*webview, respondsToSelector: sel!(setInspectable:)];
        if can_inspect {
            let _: () = msg_send![&*webview, setInspectable: true];
        }
        webview.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        webview.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    }
    content_view.addSubview(&webview);

    let desktop_cfg = DesktopConfig::load();
    let initial_raw = opts
        .remote_url
        .or_else(|| desktop_cfg.last_remote_url.clone())
        .unwrap_or_else(|| DEFAULT_REMOTE_HOST.to_owned());
    let normalized_url = if initial_raw.contains("://") {
        initial_raw
    } else if initial_raw.starts_with("127.0.0.1") || initial_raw.starts_with("localhost") {
        format!("http://{initial_raw}")
    } else {
        format!("https://{initial_raw}")
    };
    let parsed_start = url::Url::parse(&normalized_url)
        .unwrap_or_else(|_| url::Url::parse(DEFAULT_REMOTE_HOST).unwrap());
    let root_origin = format!(
        "{}://{}{}",
        parsed_start.scheme(),
        parsed_start.host_str().unwrap_or("browsish.semistrict.com"),
        parsed_start
            .port()
            .map(|p| format!(":{p}"))
            .unwrap_or_default()
    );

    let exit_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
        DispatchQueue::main().exec_async(|| {
            with_host(|host| host.sync_exit_node_to_js(false));
        });
    });
    let exit_node = ExitNodeHandle::spawn(exit_wake);

    let bridge_wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
        DispatchQueue::main().exec_async(|| {
            with_host(|host| host.sync_device_bridge_to_js(false));
        });
    });
    let device_bridge = DeviceBridgeHandle::spawn(bridge_wake);
    if let Ok(override_ws) = std::env::var("BROWSISH_BRIDGE_WS") {
        if !override_ws.trim().is_empty() {
            device_bridge.configure(Some(override_ws));
        }
    }

    HOST.with(|cell| {
        *cell.borrow_mut() = Some(HostState {
            config: desktop_cfg,
            root_origin,
            platform: MacPlatform {
                window: window.clone(),
                metal_view,
                webview: webview.clone(),
                metal,
                pending_browser_base_url: None,
                pending_connection_sync: false,
            },
            core: NativeHostCore::new(HostConfig::macos()),
            exit_node,
            device_bridge,
            active_exit_base_url: None,
            last_exit_json: String::new(),
            last_bridge_json: String::new(),
            active_downloads: HashMap::new(),
        });
    });

    // Navigate WKWebView to the target Browsish URL (append ?url=... if --url was supplied).
    let mut final_url = parsed_start;
    if let Some(page_url) = opts.initial_page_url {
        final_url.query_pairs_mut().append_pair("url", &page_url);
    }
    if opts.show_hud {
        final_url.query_pairs_mut().append_pair("hud", "1");
    }
    if let Some(ns_url) = NSURL::URLWithString(&NSString::from_str(final_url.as_str())) {
        let req = NSURLRequest::requestWithURL(&ns_url);
        unsafe {
            let _ = webview.loadRequest(&req);
        }
    }

    // 60 Hz tick backstop for transport drain, kinetic scroll, reconciliation, and stats updates.
    let _timer = unsafe {
        NSTimer::scheduledTimerWithTimeInterval_target_selector_userInfo_repeats(
            1.0 / 60.0,
            delegate_obj,
            sel!(onTick:),
            None,
            true,
        )
    };

    window.makeKeyAndOrderFront(None);
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
    app.run();
    Ok(())
}

fn sanitize_download_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('.');
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '\0') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "download".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn unique_download_path(dir: &Path, suggested: &str) -> PathBuf {
    let filename = sanitize_download_filename(suggested);
    let candidate = dir.join(&filename);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(&filename);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&filename);
    let ext = path.extension().and_then(|e| e.to_str());
    for idx in 1..=10_000u32 {
        let name = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
            _ => format!("{stem} ({idx})"),
        };
        let next = dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}-{}", std::process::id()))
}

fn user_downloads_dir() -> PathBuf {
    let dir = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join("Downloads"))
        .unwrap_or_else(std::env::temp_dir);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn reveal_download_in_finder(raw_path: &str) {
    let path = Path::new(raw_path);
    let Ok(canon_file) = std::fs::canonicalize(path) else {
        return;
    };
    let Ok(canon_dir) = std::fs::canonicalize(user_downloads_dir()) else {
        return;
    };
    if !canon_file.starts_with(&canon_dir) {
        return;
    }
    let url = NSURL::fileURLWithPath(&NSString::from_str(&canon_file.to_string_lossy()));
    let urls = NSArray::from_retained_slice(&[url]);
    NSWorkspace::sharedWorkspace().activateFileViewerSelectingURLs(&urls);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_and_deduplicate_download_paths() {
        assert_eq!(sanitize_download_filename("report.pdf"), "report.pdf");
        assert_eq!(sanitize_download_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_download_filename(".."), "download");
        assert_eq!(sanitize_download_filename("   "), "download");
        assert_eq!(sanitize_download_filename("a:b\nc.txt"), "a_b_c.txt");

        let dir = std::env::temp_dir().join(format!("browsish-dl-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p1 = unique_download_path(&dir, "invoice.pdf");
        assert_eq!(p1, dir.join("invoice.pdf"));
        std::fs::write(&p1, b"1").unwrap();
        let p2 = unique_download_path(&dir, "invoice.pdf");
        assert_eq!(p2, dir.join("invoice (1).pdf"));
        std::fs::write(&p2, b"2").unwrap();
        let p3 = unique_download_path(&dir, "invoice.pdf");
        assert_eq!(p3, dir.join("invoice (2).pdf"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
