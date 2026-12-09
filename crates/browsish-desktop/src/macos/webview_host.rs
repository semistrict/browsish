use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use bvs_proto::{
    A11yActionKind, ClientMessage, KeyKind, NavActionKind, PointerKind, ServerMessage, TabKind,
};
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
use tracing::{debug, info, warn};

use crate::bridge::{DeviceBridgeHandle, DeviceBridgeState, bridge_ws_url_for_base};
use crate::cloud::open_system_browser;
use crate::config::{DEFAULT_REMOTE_HOST, DesktopConfig, RemoteEndpoint};
use crate::exit_node::{ExitNodeHandle, ExitNodeState, exit_node_ws_url_for_base};
use crate::foreground::{ForegroundPause, Transition};
use crate::macos::metal::MetalSkiaContext;
use crate::renderer::BvsRenderer;
use crate::transport::{ConnectionState, TransportEvent, TransportHandle, WS_CLOSE_SELF_NESTED};

const MAX_PARKED_VIEWS: usize = 6;
const SCROLL_WIRE_INTERVAL_MS: u128 = 33;
const SCROLL_SYNC_INTERVAL_MS: u128 = 16;
const STATS_INTERVAL_MS: u128 = 500;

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

#[derive(Debug, Clone, Copy)]
struct ViewRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
}

impl Default for ViewRect {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
            visible: false,
        }
    }
}

#[derive(Debug, Clone)]
struct PendingScroll {
    seq: u64,
    scroll_id: u32,
    x: f32,
    y: f32,
    delta_x: f32,
    delta_y: f32,
    pred_x: f32,
    pred_y: f32,
}

struct NativeViewSession {
    view_id: u32,
    ws_url: String,
    transport: TransportHandle,
    transport_rx: std::sync::mpsc::Receiver<TransportEvent>,
    wake_flag: Arc<AtomicBool>,
    renderer: BvsRenderer,
    connected: bool,
    input_seq: u64,
    pending_scroll: Option<PendingScroll>,
    last_scroll_flush: Instant,
    last_scroll_sync: Option<(f32, f32, Instant)>,
    last_stats_push: Instant,
    last_scene_size: Option<(f32, f32, f32)>,
    last_page_meta_event: Option<Value>,
    last_tab_list_event: Option<Value>,
    last_cursor_regions_event: Option<Value>,
    rect: ViewRect,
    dpr: f32,
    last_used_at: Instant,
    /// Its browser fell asleep for lack of use; it stays disconnected until the page wakes it.
    asleep: bool,
    /// Multi-device session pause (`("sessionConflict" | "sessionTakenOver", reason)`); stays
    /// disconnected until the user chooses to take over or share.
    session_pause: Option<(&'static str, String)>,
    /// Disconnected because the app sat in the background (see foreground.rs).
    background_paused: bool,
}

fn set_ws_session_mode(ws_url: &mut String, mode: &str) {
    let Ok(mut parsed) = url::Url::parse(ws_url) else {
        return;
    };
    let mut pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| k != "session")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if matches!(mode, "ask" | "takeover" | "share") {
        pairs.push(("session".to_owned(), mode.to_owned()));
    }
    if pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut ser = parsed.query_pairs_mut();
        ser.clear();
        for (k, v) in pairs {
            ser.append_pair(&k, &v);
        }
    }
    *ws_url = parsed.to_string();
}

fn ws_session_mode_is_takeover(ws_url: &str) -> bool {
    url::Url::parse(ws_url).ok().is_some_and(|u| {
        u.query_pairs()
            .any(|(k, v)| k == "session" && v == "takeover")
    })
}

impl NativeViewSession {
    /// Connects to its browser again, waking it if it sleeps.
    fn reconnect(&mut self) {
        self.asleep = false;
        self.session_pause = None;
        self.background_paused = false;
        if let Ok(ep) = RemoteEndpoint::parse(&self.ws_url) {
            self.transport.connect(ep, None, false, None, None, None, None);
        }
    }
}

/// How recently the browser must have played audio to count as being listened to.
const AUDIBLE_WINDOW: Duration = Duration::from_secs(5);

struct HostState {
    config: DesktopConfig,
    root_origin: String,
    window: Retained<NSWindow>,
    metal_view: Retained<NSView>,
    webview: Retained<WKWebView>,
    metal: MetalSkiaContext,
    exit_node: ExitNodeHandle,
    device_bridge: DeviceBridgeHandle,
    active_exit_base_url: Option<String>,
    last_exit_json: String,
    last_bridge_json: String,
    active_view: Option<NativeViewSession>,
    parked_views: HashMap<String, NativeViewSession>,
    foreground: ForegroundPause,
    /// When the view on screen last played audio.
    last_audio_at: Option<Instant>,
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

fn make_wake_callback(wake_flag: Arc<AtomicBool>) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        let wf = Arc::clone(&wake_flag);
        DispatchQueue::main().exec_async(move || {
            if with_host(|host| host.drain_all()).is_none() {
                wf.store(false, Ordering::Release);
            }
        });
    })
}

impl HostState {
    fn drain_all(&mut self) {
        self.update_foreground();
        self.drain_active_view();
        self.drain_parked_views();
        self.sync_exit_node_to_js(false);
        self.sync_device_bridge_to_js(false);
    }

    /// Applies foreground.rs: disconnects every view once the app has sat in the background a
    /// while, and reconnects the one on screen when the app comes back to the front.
    fn update_foreground(&mut self) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let foreground = NSApplication::sharedApplication(mtm).isActive();
        let now = Instant::now();
        let audible = self
            .last_audio_at
            .is_some_and(|t| now.duration_since(t) < AUDIBLE_WINDOW);
        match self.foreground.update(foreground, audible, now) {
            Some(Transition::Pause) => {
                info!("app in the background; disconnecting its views");
                for view in self.active_view.iter_mut().chain(self.parked_views.values_mut()) {
                    if !view.asleep && view.session_pause.is_none() && !view.background_paused {
                        set_ws_session_mode(&mut view.ws_url, "ask");
                        view.transport.disconnect();
                        view.background_paused = true;
                    }
                }
                self.sync_exit_node_target();
            }
            Some(Transition::Resume) => {
                info!("app in the foreground again; reconnecting its view");
                if let Some(view) = self.active_view.as_mut() {
                    if view.background_paused {
                        view.reconnect();
                    }
                }
                self.sync_exit_node_target();
            }
            None => {}
        }
    }

    fn eval_js(&self, script: &str) {
        let ns = NSString::from_str(script);
        unsafe {
            self.webview
                .evaluateJavaScript_completionHandler(&ns, None);
        }
    }

    fn dispatch_view_event(&self, view_id: u32, ev: &Value) {
        let json_str = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_owned());
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._dispatchViewEvent({view_id},{json_str});"
        );
        self.eval_js(&script);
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
        let live = !self.foreground.paused()
            && self.active_view.as_ref().is_some_and(|v| v.connected);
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
        self.eval_js(&script);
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
        self.eval_js(&script);
    }

    /// URLs macOS hands the app: web links open as remote tabs; the app's own scheme (e.g. Bouncer's
    /// "Return to Browsish" after a sign-in approved in the user's browser) only brings it back.
    fn open_external_urls(&mut self, urls: &[String]) {
        for raw in urls {
            let trimmed = raw.trim();
            if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
                continue;
            }
            if let Some(view) = self.active_view.as_ref() {
                view.transport.send(ClientMessage::TabCreate {
                    url: trimmed.to_owned(),
                });
            }
        }
        self.bring_to_front();
    }

    fn bring_to_front(&self) {
        if let Some(mtm) = MainThreadMarker::new() {
            #[allow(deprecated)]
            NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        }
        self.window.makeKeyAndOrderFront(None);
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
        self.eval_js(&script);
    }

    fn handle_native_edit(&self, action: &str) {
        let encoded = serde_json::to_string(action).unwrap_or_else(|_| "\"\"".to_owned());
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._handleNativeEdit({encoded});"
        );
        self.eval_js(&script);
    }

    fn apply_metal_frame(&mut self, rect: ViewRect, sync_present: bool) {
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

        if visible {
            self.render_active(sync_present);
        }
    }

    fn render_active(&mut self, sync_present: bool) {
        let Some(view) = self.active_view.as_mut() else {
            return;
        };
        if !view.rect.visible || view.rect.width < 1.0 || view.rect.height < 1.0 {
            return;
        }
        let dpr = (self.window.backingScaleFactor() as f32).max(1.0);
        view.dpr = dpr;
        let vw = view.rect.width as f32;
        let vh = view.rect.height as f32;
        self.metal
            .set_needs_readback(view.renderer.needs_framebuffer_readback());
        self.metal.render(vw, vh, dpr, sync_present, |canvas| {
            view.renderer.composite(canvas, vw, vh, dpr);
        });
    }

    fn on_js_message(&mut self, raw: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(raw) else {
            warn!("ignoring invalid JSON message from WKWebView");
            return;
        };
        let Some(kind) = msg.get("type").and_then(|v| v.as_str()) else {
            return;
        };
        match kind {
            "view.create" => self.handle_view_create(&msg),
            "view.rect" => self.handle_view_rect(&msg),
            "view.cmd" => self.handle_view_cmd(&msg),
            "view.fling" => self.handle_view_fling(&msg),
            "view.dispose" => self.handle_view_dispose(&msg),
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
                        self.window.performWindowDragWithEvent(&ev);
                    }
                }
            }
            "window.zoom" => {
                self.window.performZoom(None);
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
                    if let Some(control) = self.window.standardWindowButton(btn) {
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
            "clipboard.pasteToActiveView" => {
                if let Some(text) = msg.get("text").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        if let Some(view) = self.active_view.as_ref() {
                            view.transport.send(ClientMessage::ClipboardPaste {
                                text: text.to_owned(),
                            });
                        }
                    }
                }
            }
            "clipboard.write" => {
                if let Some(text) = msg.get("text").and_then(|v| v.as_str()) {
                    write_macos_clipboard_text(text);
                }
            }
            "edit.forwardToActiveView" => {
                if let Some(action) = msg.get("action").and_then(|v| v.as_str()) {
                    let key_spec = match action {
                        "copy" => Some((8u8, "KeyC", "c")),
                        "cut" => Some((8u8, "KeyX", "x")),
                        "selectAll" => Some((8u8, "KeyA", "a")),
                        "undo" => Some((8u8, "KeyZ", "z")),
                        "redo" => Some((9u8, "KeyZ", "z")),
                        _ => None,
                    };
                    if let (Some((modifiers, code, key)), Some(view)) =
                        (key_spec, self.active_view.as_mut())
                    {
                        let seq_down = view.input_seq;
                        view.input_seq = view.input_seq.wrapping_add(1);
                        view.transport.send(ClientMessage::KeyEvent {
                            seq: seq_down,
                            kind: KeyKind::Down,
                            modifiers,
                            code: code.to_owned(),
                            key: key.to_owned(),
                            text: String::new(),
                        });
                        let seq_up = view.input_seq;
                        view.input_seq = view.input_seq.wrapping_add(1);
                        view.transport.send(ClientMessage::KeyEvent {
                            seq: seq_up,
                            kind: KeyKind::Up,
                            modifiers,
                            code: code.to_owned(),
                            key: key.to_owned(),
                            text: String::new(),
                        });
                    }
                }
            }
            _ => debug!(kind, "ignoring unknown native bridge message"),
        }
    }

    fn park_view(&mut self, mut session: NativeViewSession) {
        session.rect.visible = false;
        session.last_used_at = Instant::now();
        let key = session.ws_url.clone();
        self.parked_views.insert(key, session);
        while self.parked_views.len() > MAX_PARKED_VIEWS {
            if let Some(oldest) = self
                .parked_views
                .iter()
                .min_by_key(|(_, s)| s.last_used_at)
                .map(|(k, _)| k.clone())
            {
                if let Some(evicted) = self.parked_views.remove(&oldest) {
                    evicted.transport.disconnect();
                }
            } else {
                break;
            }
        }
    }

    fn handle_view_create(&mut self, msg: &Value) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let Some(cfg) = msg.get("config") else {
            return;
        };
        let Some(ws_url) = cfg.get("wsUrl").and_then(|v| v.as_str()).map(|s| s.to_owned()) else {
            return;
        };
        let vp_w = cfg
            .get("viewportW")
            .and_then(|v| v.as_f64())
            .unwrap_or(1280.0) as f32;
        let vp_h = cfg
            .get("viewportH")
            .and_then(|v| v.as_f64())
            .unwrap_or(760.0) as f32;
        let dpr = cfg
            .get("dpr")
            .and_then(|v| v.as_f64())
            .unwrap_or_else(|| self.window.backingScaleFactor()) as f32;
        let initial_route = cfg
            .get("initialRoute")
            .and_then(|v| v.as_str())
            .map(|s| s.to_owned());

        // Park any previously active view (if different URL) so switching back is instant.
        if let Some(prev) = self.active_view.take() {
            if prev.ws_url != ws_url && prev.connected {
                self.park_view(prev);
            } else if prev.ws_url == ws_url {
                // Reuse directly!
                let mut reused = prev;
                reused.view_id = view_id;
                reused.dpr = dpr;
                reused.transport.update_viewport(vp_w, vp_h, dpr);
                reused.renderer.dirty = true;
                let replay_status = reused.connected;
                let replay_meta = reused.last_page_meta_event.clone();
                let replay_tabs = reused.last_tab_list_event.clone();
                let replay_cursors = reused.last_cursor_regions_event.clone();
                let reuse_rect = reused.rect;
                self.active_view = Some(reused);
                if replay_status {
                    self.dispatch_view_event(
                        view_id,
                        &json!({ "type": "status", "connected": true, "transport": "ws" }),
                    );
                }
                if let Some(t) = replay_tabs {
                    self.dispatch_view_event(view_id, &t);
                }
                if let Some(m) = replay_meta {
                    self.dispatch_view_event(view_id, &m);
                }
                if let Some(c) = replay_cursors {
                    self.dispatch_view_event(view_id, &c);
                }
                self.apply_metal_frame(reuse_rect, true);
                return;
            }
        }

        // Check parked pool first for 0ms instant switch!
        if let Some(mut parked) = self.parked_views.remove(&ws_url) {
            info!(%ws_url, view_id, "resuming parked native Metal view");
            parked.view_id = view_id;
            parked.dpr = dpr;
            parked.transport.update_viewport(vp_w, vp_h, dpr);
            parked.transport.send(ClientMessage::ViewportResize {
                viewport_w: vp_w,
                viewport_h: vp_h,
                dpr,
            });
            parked.renderer.dirty = true;
            let replay_status = parked.connected;
            let replay_meta = parked.last_page_meta_event.clone();
            let replay_tabs = parked.last_tab_list_event.clone();
            let replay_cursors = parked.last_cursor_regions_event.clone();
            let replay_scene = parked.last_scene_size;
            let parked_rect = parked.rect;
            self.active_view = Some(parked);
            if replay_status {
                self.dispatch_view_event(
                    view_id,
                    &json!({ "type": "status", "connected": true, "transport": "ws" }),
                );
            }
            if let Some(t) = replay_tabs {
                self.dispatch_view_event(view_id, &t);
            }
            if let Some(m) = replay_meta {
                self.dispatch_view_event(view_id, &m);
            }
            if let Some(c) = replay_cursors {
                self.dispatch_view_event(view_id, &c);
            }
            if let Some((sw, sh, ch)) = replay_scene {
                self.dispatch_view_event(
                    view_id,
                    &json!({
                        "type": "sceneViewport",
                        "viewportW": sw,
                        "viewportH": sh,
                        "contentH": ch,
                    }),
                );
            }
            let resumed = self.active_view.as_mut().expect("just resumed");
            if resumed.asleep {
                self.dispatch_view_event(view_id, &json!({ "type": "asleep" }));
            } else if let Some((kind, reason)) = resumed.session_pause.clone() {
                self.dispatch_view_event(view_id, &json!({ "type": kind, "reason": reason }));
            } else if resumed.background_paused && !self.foreground.paused() {
                resumed.reconnect();
            }
            self.sync_exit_node_target();
            if parked_rect.visible {
                self.apply_metal_frame(parked_rect, true);
            }
            return;
        }

        let Ok(ep) = RemoteEndpoint::parse(&ws_url) else {
            self.dispatch_view_event(
                view_id,
                &json!({ "type": "error", "message": format!("Invalid WebSocket URL: {ws_url}") }),
            );
            return;
        };

        // If this view connects to a capability URL, remember its base for Exit Node auto-attach.
        if ep.is_capability_url {
            self.active_exit_base_url = Some(ep.base_url.clone());
            self.sync_exit_node_target();
        }

        let wake_flag = Arc::new(AtomicBool::new(false));
        let wake_cb = make_wake_callback(Arc::clone(&wake_flag));
        let (transport, transport_rx) =
            TransportHandle::spawn((vp_w, vp_h, dpr), Arc::clone(&wake_flag), wake_cb);
        transport.connect(ep, None, false, initial_route, None, None, None);

        let now = Instant::now();
        info!(%ws_url, view_id, "created native Metal view");
        self.active_view = Some(NativeViewSession {
            view_id,
            ws_url,
            transport,
            transport_rx,
            wake_flag,
            renderer: BvsRenderer::new(),
            connected: false,
            input_seq: 1,
            pending_scroll: None,
            last_scroll_flush: now,
            last_scroll_sync: None,
            last_stats_push: now,
            last_scene_size: None,
            last_page_meta_event: None,
            last_tab_list_event: None,
            last_cursor_regions_event: None,
            rect: ViewRect::default(),
            dpr,
            last_used_at: now,
            asleep: false,
            session_pause: None,
            background_paused: false,
        });
    }

    fn handle_view_rect(&mut self, msg: &Value) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let rect = ViewRect {
            x: msg.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
            y: msg.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
            width: msg.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0),
            height: msg.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0),
            visible: msg.get("visible").and_then(|v| v.as_bool()).unwrap_or(false),
        };
        if let Some(view) = self.active_view.as_mut() {
            if view.view_id == view_id {
                let visibility_mismatch = rect.visible == self.metal_view.isHidden();
                let changed = visibility_mismatch
                    || (view.rect.x - rect.x).abs() > 0.25
                    || (view.rect.y - rect.y).abs() > 0.25
                    || (view.rect.width - rect.width).abs() > 0.25
                    || (view.rect.height - rect.height).abs() > 0.25
                    || view.rect.visible != rect.visible;
                view.rect = rect;
                if changed {
                    self.apply_metal_frame(rect, true);
                }
            }
        }
    }

    fn handle_view_dispose(&mut self, msg: &Value) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        if let Some(active) = self.active_view.as_ref() {
            if active.view_id == view_id {
                let session = self.active_view.take().unwrap();
                if session.connected {
                    self.park_view(session);
                } else {
                    session.transport.disconnect();
                }
                self.metal_view.setHidden(true);
            }
        }
    }

    fn handle_view_fling(&mut self, msg: &Value) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let Some(view) = self.active_view.as_mut() else {
            return;
        };
        if view.view_id != view_id {
            return;
        }
        let x = msg.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let y = msg.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let vx = msg.get("vx").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let vy = msg.get("vy").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        // Translate a fling impulse into a smooth initial scroll delta.
        self.apply_wheel(x, y, vx * 0.016, vy * 0.016);
    }

    fn apply_wheel(&mut self, x: f32, y: f32, dx: f32, dy: f32) {
        let Some(view) = self.active_view.as_mut() else {
            return;
        };
        let Some(scroll_id) = view.renderer.scroll.hit_test(x, y) else {
            let seq = view.input_seq;
            view.input_seq += 1;
            view.transport.send(ClientMessage::ScrollEvent {
                seq,
                scroll_id: 0,
                x,
                y,
                delta_x: dx,
                delta_y: dy,
                predicted_x: 0.0,
                predicted_y: 0.0,
            });
            return;
        };
        let seq = view.input_seq;
        view.input_seq += 1;
        let now = Instant::now();
        let (pred_x, pred_y, _) = view
            .renderer
            .scroll
            .apply_local_delta(scroll_id, dx, dy, seq, now);
        view.renderer.dirty = true;

        match &mut view.pending_scroll {
            Some(p) if p.scroll_id == scroll_id => {
                p.seq = seq;
                p.x = x;
                p.y = y;
                p.delta_x += dx;
                p.delta_y += dy;
                p.pred_x = pred_x;
                p.pred_y = pred_y;
            }
            _ => {
                if let Some(prev) = view.pending_scroll.take() {
                    view.last_scroll_flush = now;
                    view.transport.send(ClientMessage::ScrollEvent {
                        seq: prev.seq,
                        scroll_id: prev.scroll_id,
                        x: prev.x,
                        y: prev.y,
                        delta_x: prev.delta_x,
                        delta_y: prev.delta_y,
                        predicted_x: prev.pred_x,
                        predicted_y: prev.pred_y,
                    });
                }
                view.pending_scroll = Some(PendingScroll {
                    seq,
                    scroll_id,
                    x,
                    y,
                    delta_x: dx,
                    delta_y: dy,
                    pred_x,
                    pred_y,
                });
            }
        }
        if now.duration_since(view.last_scroll_flush).as_millis() >= SCROLL_WIRE_INTERVAL_MS {
            if let Some(p) = view.pending_scroll.take() {
                view.last_scroll_flush = now;
                view.transport.send(ClientMessage::ScrollEvent {
                    seq: p.seq,
                    scroll_id: p.scroll_id,
                    x: p.x,
                    y: p.y,
                    delta_x: p.delta_x,
                    delta_y: p.delta_y,
                    predicted_x: p.pred_x,
                    predicted_y: p.pred_y,
                });
            }
        }
        let scroll_sync_ev = {
            let (lx, ly) = view.renderer.scroll.document_scroll_offsets();
            let should_emit = match view.last_scroll_sync {
                None => true,
                Some((px, py, at)) => {
                    ((lx - px).abs() > 0.25 || (ly - py).abs() > 0.25)
                        && (ly <= 1.0
                            || now.duration_since(at).as_millis() >= SCROLL_SYNC_INTERVAL_MS)
                }
            };
            if should_emit {
                view.last_scroll_sync = Some((lx, ly, now));
                Some((
                    view.view_id,
                    json!({ "type": "scrollSync", "localX": lx, "localY": ly }),
                ))
            } else {
                None
            }
        };
        self.render_active(false);
        if let Some((vid, ev)) = scroll_sync_ev {
            self.dispatch_view_event(vid, &ev);
        }
    }

    fn handle_view_cmd(&mut self, msg: &Value) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let Some(name) = msg.get("name").and_then(|v| v.as_str()) else {
            return;
        };
        let args = msg
            .get("args")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let Some(view) = self.active_view.as_mut() else {
            return;
        };
        if view.view_id != view_id {
            return;
        }

        let arg_f32 = |i: usize| args.get(i).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let arg_u32 = |i: usize| args.get(i).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let arg_i32 = |i: usize| args.get(i).and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let arg_u8 = |i: usize| args.get(i).and_then(|v| v.as_u64()).unwrap_or(0) as u8;
        let arg_bool = |i: usize| args.get(i).and_then(|v| v.as_bool()).unwrap_or(false);
        let arg_str = |i: usize| {
            args.get(i)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned()
        };

        match name {
            "resize" => {
                let w = arg_f32(0).max(1.0);
                let h = arg_f32(1).max(1.0);
                let dpr = arg_f32(2).max(1.0);
                view.dpr = dpr;
                view.transport.update_viewport(w, h, dpr);
                view.transport.send(ClientMessage::ViewportResize {
                    viewport_w: w,
                    viewport_h: h,
                    dpr,
                });
            }
            "navigate" => {
                view.last_scroll_sync = None;
                view.transport.send(ClientMessage::Navigate { url: arg_str(0) });
            }
            "navAction" => {
                if let Some(action) = NavActionKind::from_u8(arg_u8(0)) {
                    view.transport.send(ClientMessage::NavAction { action });
                }
            }
            "pointer" => {
                if let Some(kind) = PointerKind::from_u8(arg_u8(0)) {
                    let seq = view.input_seq;
                    view.input_seq += 1;
                    view.transport.send(ClientMessage::PointerEvent {
                        seq,
                        kind,
                        button: arg_u8(1),
                        x: arg_f32(2),
                        y: arg_f32(3),
                        modifiers: arg_u8(4),
                    });
                }
            }
            "wheel" => {
                let x = arg_f32(0);
                let y = arg_f32(1);
                let dx = arg_f32(2);
                let dy = arg_f32(3);
                self.apply_wheel(x, y, dx, dy);
            }
            "key" => {
                if let Some(kind) = KeyKind::from_u8(arg_u8(0)) {
                    let seq = view.input_seq;
                    view.input_seq += 1;
                    view.transport.send(ClientMessage::KeyEvent {
                        seq,
                        kind,
                        modifiers: arg_u8(1),
                        code: arg_str(2),
                        key: arg_str(3),
                        text: arg_str(4),
                    });
                }
            }
            "clipboardPaste" => {
                view.transport
                    .send(ClientMessage::ClipboardPaste { text: arg_str(0) });
            }
            "tabCreate" => {
                view.last_scroll_sync = None;
                view.transport
                    .send(ClientMessage::TabCreate { url: arg_str(0) });
            }
            "tabSelect" => {
                view.last_scroll_sync = None;
                view.transport
                    .send(ClientMessage::TabSelect { tab_id: arg_u32(0) });
            }
            "tabClose" => {
                view.transport
                    .send(ClientMessage::TabClose { tab_id: arg_u32(0) });
            }
            "a11yAction" => {
                if let Some(action) = A11yActionKind::from_u8(arg_u8(1)) {
                    view.transport.send(ClientMessage::A11yAction {
                        backend_dom_node_id: arg_u32(0),
                        action,
                        value: arg_str(2),
                    });
                }
            }
            "findInPage" => {
                view.transport.send(ClientMessage::FindInPage {
                    query: arg_str(0),
                    forward: arg_bool(1),
                    next: arg_bool(2),
                });
            }
            "selectOption" => {
                view.transport
                    .send(ClientMessage::SelectOption { index: arg_i32(0) });
            }
            "requestContextMenu" => {
                view.transport.send(ClientMessage::ContextMenuRequest {
                    x: arg_f32(0),
                    y: arg_f32(1),
                });
            }
            "setViewZoom" => {
                let scale = arg_f32(0).clamp(1.0, 5.0);
                let pan_x = args.get(3).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                let pan_y = args.get(4).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                view.renderer.zoom.scale = scale;
                view.renderer.zoom.pan_x = pan_x;
                view.renderer.zoom.pan_y = pan_y;
                view.renderer.dirty = true;
                self.render_active(false);
            }
            "setPaused" => {
                if arg_bool(0) {
                    view.transport.disconnect();
                } else {
                    view.reconnect();
                }
            }
            "setSessionMode" => {
                let mode = arg_str(0);
                set_ws_session_mode(&mut view.ws_url, &mode);
            }
            "presenceUpdate" => {
                let name = arg_str(0);
                let cursor_visible = arg_u32(1).min(2) as u8;
                view.transport.send(ClientMessage::PresenceUpdate {
                    name,
                    cursor_visible,
                });
            }
            "sendCollabAction" => {
                let payload_json = arg_str(0);
                view.transport
                    .send(ClientMessage::CollabAction { payload_json });
            }
            "setMultiplayerScroll" => {
                let scroll_y = arg_f32(0).max(0.0);
                view.transport
                    .send(ClientMessage::MultiplayerScroll { scroll_y });
            }
            "setMultiplayerActive" | "cancelFling" | "setNetProfile" | "resetBench" => {}
            _ => debug!(name, "unhandled native view command"),
        }
    }

    fn drain_active_view(&mut self) {
        let mut outgoing_events: Vec<(u32, Value)> = Vec::new();
        let mut need_render = false;
        let mut connection_changed = false;

        if let Some(view) = self.active_view.as_mut() {
            view.wake_flag.store(false, Ordering::Release);
            let view_id = view.view_id;

            while let Ok(ev) = view.transport_rx.try_recv() {
                match ev {
                    TransportEvent::State(st) => {
                        let now_connected = matches!(
                            st,
                            ConnectionState::Connected { .. }
                                | ConnectionState::WaitingForFirstFrame { .. }
                        );
                        if now_connected != view.connected {
                            view.connected = now_connected;
                            connection_changed = true;
                            outgoing_events.push((
                                view_id,
                                json!({
                                    "type": "status",
                                    "connected": now_connected,
                                    "transport": "ws",
                                }),
                            ));
                        }
                        if now_connected && ws_session_mode_is_takeover(&view.ws_url) {
                            set_ws_session_mode(&mut view.ws_url, "ask");
                        }
                        if matches!(st, ConnectionState::Asleep { .. }) {
                            view.asleep = true;
                            outgoing_events.push((view_id, json!({ "type": "asleep" })));
                        }
                        if let ConnectionState::SessionConflict { reason, .. } = &st {
                            view.session_pause = Some(("sessionConflict", reason.clone()));
                            outgoing_events.push((
                                view_id,
                                json!({ "type": "sessionConflict", "reason": reason }),
                            ));
                        }
                        if let ConnectionState::SessionTakenOver { reason, .. } = &st {
                            view.session_pause = Some(("sessionTakenOver", reason.clone()));
                            outgoing_events.push((
                                view_id,
                                json!({ "type": "sessionTakenOver", "reason": reason }),
                            ));
                        }
                        if let ConnectionState::Error(msg) = &st {
                            if msg.contains("self-nested") {
                                outgoing_events.push((
                                    view_id,
                                    json!({
                                        "type": "fatalClose",
                                        "code": WS_CLOSE_SELF_NESTED,
                                        "reason": msg,
                                    }),
                                ));
                            }
                        }
                    }
                    TransportEvent::Message { msg, wire_bytes } => {
                        let scene_dims = if let ServerMessage::SceneFrame {
                            viewport_w,
                            viewport_h,
                            ..
                        } = &msg
                        {
                            Some((*viewport_w, *viewport_h))
                        } else {
                            None
                        };

                        if let ServerMessage::ClipboardCopy { text } = &msg {
                            if !text.is_empty() {
                                write_macos_clipboard_text(text);
                            }
                        }

                        if matches!(msg, ServerMessage::AudioChunk { .. }) {
                            self.last_audio_at = Some(Instant::now());
                        }
                        if let Some(js_ev) = server_msg_to_js_event(&msg) {
                            if matches!(msg, ServerMessage::PageMeta { .. }) {
                                view.last_page_meta_event = Some(js_ev.clone());
                            } else if matches!(msg, ServerMessage::TabList { .. }) {
                                view.last_tab_list_event = Some(js_ev.clone());
                            } else if matches!(msg, ServerMessage::CursorRegions { .. }) {
                                view.last_cursor_regions_event = Some(js_ev.clone());
                            }
                            outgoing_events.push((view_id, js_ev));
                        }

                        view.renderer.handle_message(msg, wire_bytes);
                        if let Some((viewport_w, viewport_h)) = scene_dims {
                            let content_h = view.renderer.scroll.document_content_height();
                            let sz = (viewport_w, viewport_h, content_h);
                            if view.last_scene_size != Some(sz) {
                                view.last_scene_size = Some(sz);
                                outgoing_events.push((
                                    view_id,
                                    json!({
                                        "type": "sceneViewport",
                                        "viewportW": viewport_w,
                                        "viewportH": viewport_h,
                                        "contentH": content_h,
                                    }),
                                ));
                            }
                        }
                        if view.renderer.dirty {
                            need_render = true;
                        }
                    }
                    _ => {}
                }
            }

            // Flush coalesced scroll + reconcile quiet prediction + push periodic HUD stats.
            let now = Instant::now();
            if let Some(p) = &view.pending_scroll {
                if now.duration_since(view.last_scroll_flush).as_millis() >= SCROLL_WIRE_INTERVAL_MS
                {
                    let p = p.clone();
                    view.pending_scroll = None;
                    view.last_scroll_flush = now;
                    view.transport.send(ClientMessage::ScrollEvent {
                        seq: p.seq,
                        scroll_id: p.scroll_id,
                        x: p.x,
                        y: p.y,
                        delta_x: p.delta_x,
                        delta_y: p.delta_y,
                        predicted_x: p.pred_x,
                        predicted_y: p.pred_y,
                    });
                }
            }
            if view.renderer.scroll.reconcile_if_quiet(now) {
                view.renderer.dirty = true;
                need_render = true;
            }
            {
                let (local_x, local_y) = view.renderer.scroll.document_scroll_offsets();
                let should_emit = match view.last_scroll_sync {
                    None => local_x != 0.0 || local_y != 0.0,
                    Some((px, py, at)) => {
                        ((local_x - px).abs() > 0.25 || (local_y - py).abs() > 0.25)
                            && (local_y <= 1.0
                                || now.duration_since(at).as_millis() >= SCROLL_SYNC_INTERVAL_MS)
                    }
                };
                if should_emit {
                    view.last_scroll_sync = Some((local_x, local_y, now));
                    outgoing_events.push((
                        view_id,
                        json!({
                            "type": "scrollSync",
                            "localX": local_x,
                            "localY": local_y,
                        }),
                    ));
                }
            }
            if now.duration_since(view.last_stats_push).as_millis() >= STATS_INTERVAL_MS
                || (need_render && view.renderer.stats().frame_seq <= 2)
            {
                view.last_stats_push = now;
                let st = view.renderer.stats();
                let (local_x, local_y) = view.renderer.scroll.document_scroll_offsets();
                let (server_x, server_y) = view.renderer.scroll.document_server_scroll_offsets();
                outgoing_events.push((
                    view_id,
                    json!({
                        "type": "stats",
                        "render": {
                            "mode": "Native",
                            "backend": "Metal",
                            "frameSeq": st.frame_seq,
                            "layers": st.layers,
                            "fontsCached": st.fonts_cached,
                            "imagesCached": st.images_cached,
                            "picturesCached": st.pictures_cached,
                            "lastCompositeMs": st.last_composite_ms,
                            "peakCompileMs": st.last_composite_ms,
                            "peakImageDecodeMs": 0.0,
                            "wireBytesPerSec": 0.0,
                            "wireBytesTotal": st.wire_bytes_total,
                        },
                        "net": {
                            "rxQueuedBytes": 0,
                            "profile": {
                                "rttMs": 0,
                                "downlinkKbps": 0,
                            },
                        },
                        "localScrollX": local_x.round() as i64,
                        "localScrollY": local_y.round() as i64,
                        "serverScrollX": server_x.round() as i64,
                        "serverScrollY": server_y.round() as i64,
                    }),
                ));
            }
        }

        for (vid, ev) in outgoing_events {
            self.dispatch_view_event(vid, &ev);
        }
        if connection_changed {
            self.sync_exit_node_target();
        }
        if need_render {
            self.render_active(false);
        }
    }

    fn drain_parked_views(&mut self) {
        for view in self.parked_views.values_mut() {
            view.wake_flag.store(false, Ordering::Release);
            while let Ok(ev) = view.transport_rx.try_recv() {
                match ev {
                    TransportEvent::State(st) => {
                        view.connected = matches!(
                            st,
                            ConnectionState::Connected { .. }
                                | ConnectionState::WaitingForFirstFrame { .. }
                        );
                        if matches!(st, ConnectionState::Asleep { .. }) {
                            view.asleep = true;
                        }
                        if let ConnectionState::SessionConflict { reason, .. } = &st {
                            view.session_pause = Some(("sessionConflict", reason.clone()));
                        }
                        if let ConnectionState::SessionTakenOver { reason, .. } = &st {
                            view.session_pause = Some(("sessionTakenOver", reason.clone()));
                        }
                    }
                    TransportEvent::Message { msg, wire_bytes } => {
                        if let ServerMessage::ClipboardCopy { text } = &msg {
                            if !text.is_empty() {
                                write_macos_clipboard_text(text);
                            }
                        }

                        if let Some(js_ev) = server_msg_to_js_event(&msg) {
                            if matches!(msg, ServerMessage::PageMeta { .. }) {
                                view.last_page_meta_event = Some(js_ev);
                            } else if matches!(msg, ServerMessage::TabList { .. }) {
                                view.last_tab_list_event = Some(js_ev);
                            } else if matches!(msg, ServerMessage::CursorRegions { .. }) {
                                view.last_cursor_regions_event = Some(js_ev);
                            }
                        }
                        let scene_dims = if let ServerMessage::SceneFrame {
                            viewport_w,
                            viewport_h,
                            ..
                        } = &msg
                        {
                            Some((*viewport_w, *viewport_h))
                        } else {
                            None
                        };
                        view.renderer.handle_message(msg, wire_bytes);
                        if let Some((viewport_w, viewport_h)) = scene_dims {
                            let content_h = view.renderer.scroll.document_content_height();
                            view.last_scene_size = Some((viewport_w, viewport_h, content_h));
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn shutdown(&mut self) {
        self.exit_node.configure(None, false);
        self.device_bridge.configure(None);
        if let Some(v) = self.active_view.take() {
            v.transport.disconnect();
        }
        for (_, v) in self.parked_views.drain() {
            v.transport.disconnect();
        }
    }
}

fn tab_kind_str(k: TabKind) -> &'static str {
    match k {
        TabKind::Tab => "tab",
        TabKind::ExtensionPopup => "extension_popup",
        TabKind::ExtensionSidePanel => "extension_side_panel",
        TabKind::OffscreenDocument => "offscreen_document",
    }
}

fn server_msg_to_js_event(msg: &ServerMessage) -> Option<Value> {
    match msg {
        ServerMessage::PageMeta {
            url,
            title,
            cursor,
            can_go_back,
            can_go_forward,
            is_loading,
        } => Some(json!({
            "type": "pageMeta",
            "url": url,
            "title": title,
            "cursor": *cursor as u8,
            "canGoBack": can_go_back,
            "canGoForward": can_go_forward,
            "isLoading": is_loading,
        })),
        ServerMessage::ClipboardCopy { text } => Some(json!({
            "type": "clipboardCopy",
            "text": text,
        })),
        ServerMessage::TabList {
            active_tab_id,
            tabs,
        } => {
            let items: Vec<Value> = tabs
                .iter()
                .map(|t| {
                    json!({
                        "tabId": t.tab_id,
                        "kind": tab_kind_str(t.kind),
                        "title": t.title,
                        "url": t.url,
                        "isLoading": t.is_loading,
                        "faviconUrl": t.favicon_url,
                        "extensionId": t.extension_id,
                    })
                })
                .collect();
            Some(json!({
                "type": "tabList",
                "activeTabId": active_tab_id,
                "tabs": items,
            }))
        }
        ServerMessage::AccessibilityTree {
            tree_seq,
            focused_node_id,
            nodes,
        } => {
            let items: Vec<Value> = nodes
                .iter()
                .map(|n| {
                    json!({
                        "nodeId": n.node_id,
                        "parentId": n.parent_id,
                        "backendDomNodeId": n.backend_dom_node_id,
                        "role": n.role,
                        "name": n.name,
                        "description": n.description,
                        "value": n.value,
                        "bounds": n.bounds.map(|b| json!([b.left, b.top, b.right, b.bottom])),
                        "flags": n.flags,
                        "headingLevel": n.heading_level,
                        "live": n.live,
                        "href": n.href,
                    })
                })
                .collect();
            Some(json!({
                "type": "a11yTree",
                "treeSeq": tree_seq.to_string(),
                "focusedNodeId": focused_node_id,
                "nodes": items,
            }))
        }
        ServerMessage::AudioChunk {
            stream_id,
            codec,
            sample_rate,
            channels,
            timestamp_us,
            data,
        } => Some(json!({
            "type": "audioChunk",
            "streamId": stream_id,
            "codec": *codec as u8,
            "sampleRate": sample_rate,
            "channels": channels,
            "timestampUs": timestamp_us.to_string(),
            "dataB64": BASE64.encode(data),
        })),
        ServerMessage::FindResult {
            active_match,
            total_matches,
        } => Some(json!({
            "type": "findResult",
            "activeMatch": active_match,
            "totalMatches": total_matches,
        })),
        ServerMessage::SelectPopup {
            rect,
            selected_index,
            options,
        } => {
            let opts: Vec<Value> = options
                .iter()
                .map(|o| {
                    json!({
                        "index": o.index,
                        "label": o.label,
                        "disabled": o.disabled,
                        "group": o.group,
                    })
                })
                .collect();
            Some(json!({
                "type": "selectPopup",
                "rect": [rect.left, rect.top, rect.right, rect.bottom],
                "selectedIndex": selected_index,
                "options": opts,
            }))
        }
        ServerMessage::FileChooserOpened {
            backend_dom_node_id,
            multiple,
        } => Some(json!({
            "type": "fileChooserOpened",
            "backendDomNodeId": backend_dom_node_id,
            "multiple": multiple,
        })),
        ServerMessage::DownloadReady {
            download_id,
            filename,
            size_bytes,
        } => Some(json!({
            "type": "downloadReady",
            "downloadId": download_id,
            "filename": filename,
            "sizeBytes": size_bytes.to_string(),
        })),
        ServerMessage::CursorRegions {
            scroll_x,
            scroll_y,
            regions,
        } => {
            let regs: Vec<Value> = regions
                .iter()
                .map(|r| {
                    json!({
                        "rect": [r.rect.left, r.rect.top, r.rect.right, r.rect.bottom],
                        "cursor": r.cursor as u8,
                        "flags": r.flags,
                    })
                })
                .collect();
            Some(json!({
                "type": "cursorRegions",
                "scrollX": scroll_x,
                "scrollY": scroll_y,
                "regions": regs,
            }))
        }
        ServerMessage::ContextMenu {
            x,
            y,
            link_url,
            selection_text,
            is_editable,
            can_go_back,
            can_go_forward,
        } => Some(json!({
            "type": "contextMenu",
            "x": x,
            "y": y,
            "linkUrl": link_url,
            "selectionText": selection_text,
            "isEditable": is_editable,
            "canGoBack": can_go_back,
            "canGoForward": can_go_forward,
        })),
        ServerMessage::MultiplayerState {
            self_peer_id,
            max_seats,
            shared_viewport_w,
            shared_viewport_h,
            peers,
        } => {
            let wire_peers: Vec<Value> = peers
                .iter()
                .map(|p| {
                    json!({
                        "peerId": p.peer_id,
                        "seat": p.seat,
                        "color": p.color,
                        "name": p.name,
                        "tabId": p.tab_id,
                        "viewportW": p.viewport_w,
                        "viewportH": p.viewport_h,
                        "scrollY": p.scroll_y,
                        "cursorX": p.cursor_x,
                        "cursorY": p.cursor_y,
                        "cursorKind": p.cursor_kind as u8,
                        "buttons": p.buttons,
                        "flags": p.flags,
                        "clickSeq": p.click_seq,
                    })
                })
                .collect();
            Some(json!({
                "type": "multiplayerState",
                "selfPeerId": self_peer_id,
                "maxSeats": max_seats,
                "sharedViewportW": shared_viewport_w,
                "sharedViewportH": shared_viewport_h,
                "peers": wire_peers,
            }))
        }
        ServerMessage::PageWithheld { withheld } => Some(json!({
            "type": "pageWithheld",
            "withheld": withheld,
        })),
        ServerMessage::CollabState {
            tab_id,
            payload_json,
        } => Some(json!({
            "type": "collabState",
            "tabId": tab_id,
            "payloadJson": payload_json,
        })),
        // Rendering-only messages stay 100% in native Rust + Metal GPU!
        ServerMessage::HelloAck { .. }
        | ServerMessage::DefineFont { .. }
        | ServerMessage::DefineImage { .. }
        | ServerMessage::DefineDisplayList { .. }
        | ServerMessage::EvictResources { .. }
        | ServerMessage::SceneFrame { .. }
        | ServerMessage::UpdateExternalTexture { .. }
        | ServerMessage::ConfigureExternalVideo { .. }
        | ServerMessage::PresentExternalTexture { .. } => None,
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
                if let Some(rect) = host.active_view.as_ref().map(|v| v.rect) {
                    host.apply_metal_frame(rect, true);
                }
            });
        }

        #[unsafe(method(windowDidChangeBackingProperties:))]
        fn window_did_change_backing(&self, _notification: &NSNotification) {
            with_host(|host| host.render_active(true));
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
                        host.window.setTitle(&NSString::from_str(&t));
                    }
                }
                if let Some(url) = unsafe { web_view.URL() } {
                    if let Some(s) = url.absoluteString() {
                        let url_str = s.to_string();
                        if !url_str.contains("/i/") {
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
                    unsafe {
                        host.webview
                            .evaluateJavaScript_completionHandler(&NSString::from_str(&script), None);
                    }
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
                    let same_origin = with_host(|host| s.starts_with(&host.root_origin)).unwrap_or(false);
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
                        let _ = host.webview.loadRequest(&req);
                    }
                }
            });
        }

        #[unsafe(method(onReloadPage:))]
        fn on_reload_page(&self, _sender: Option<&AnyObject>) {
            with_host(|host| unsafe {
                let _ = host.webview.reload();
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
            window: window.clone(),
            metal_view,
            webview: webview.clone(),
            metal,
            exit_node,
            device_bridge,
            active_exit_base_url: None,
            last_exit_json: String::new(),
            last_bridge_json: String::new(),
            active_view: None,
            parked_views: HashMap::new(),
            foreground: ForegroundPause::new(),
            last_audio_at: None,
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

    // 60 Hz tick backstop for transport drain, scroll reconciliation, and stats updates.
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
    use bvs_proto::{AxNode, CursorKind, CursorRegion, Rect, SelectOptionItem};

    #[test]
    fn server_msg_rects_serialize_as_four_element_arrays_for_web_client() {
        let rect = Rect {
            left: 10.0,
            top: 20.0,
            right: 110.0,
            bottom: 45.0,
        };

        let cr = server_msg_to_js_event(&ServerMessage::CursorRegions {
            scroll_x: 0.0,
            scroll_y: 12.0,
            regions: vec![CursorRegion {
                rect,
                cursor: CursorKind::Text,
                flags: 0,
            }],
        })
        .unwrap();
        assert_eq!(cr["regions"][0]["rect"], json!([10.0, 20.0, 110.0, 45.0]));
        assert_eq!(cr["regions"][0]["cursor"], json!(CursorKind::Text as u8));

        let sp = server_msg_to_js_event(&ServerMessage::SelectPopup {
            rect,
            selected_index: 0,
            options: vec![SelectOptionItem {
                index: 0,
                label: "One".into(),
                disabled: false,
                group: String::new(),
            }],
        })
        .unwrap();
        assert_eq!(sp["rect"], json!([10.0, 20.0, 110.0, 45.0]));

        let ax = server_msg_to_js_event(&ServerMessage::AccessibilityTree {
            tree_seq: 1,
            focused_node_id: 0,
            nodes: vec![AxNode {
                node_id: 1,
                parent_id: 0,
                backend_dom_node_id: 1,
                role: "link".into(),
                name: "HN".into(),
                description: String::new(),
                value: String::new(),
                bounds: Some(rect),
                flags: 0,
                heading_level: 0,
                live: 0,
                href: "https://news.ycombinator.com/".into(),
            }],
        })
        .unwrap();
        assert_eq!(ax["nodes"][0]["bounds"], json!([10.0, 20.0, 110.0, 45.0]));
    }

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
