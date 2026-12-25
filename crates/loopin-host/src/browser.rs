use crate::assets::{internal_page_url, is_internal_url, serve_internal_asset};
use crate::menu::MenuAction;
use crate::platform::{
    self, PLATFORM_NAME, PlatformTabState, browser_user_agent, capture_tab_screenshot,
    configure_chrome_webview, configure_popup_webview, configure_tab_webview, downloads_dir,
    evaluate_in_tab, go_back, go_forward, nav_state, open_external_url, profile_uuid,
    set_page_zoom, stop_loading, unique_download_path, write_clipboard,
};
use crate::protocol::{
    ChromeState, ChromeTabView, DownloadNotice, InboundMessage, IndicatorState, OutboundMessage,
    ScreenshotFormat, TabChangeInfo, TabInfo, TabStatus, is_web_scheme, parse_address_input,
    validate_agent_url,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event_loop::EventLoopProxy;
use tao::window::Window;
use url::Url;
use wry::{NewWindowResponse, PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder};

#[cfg(target_os = "macos")]
use wry::WebViewBuilderExtDarwin;

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
use gtk::prelude::*;
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
use tao::platform::unix::WindowExtUnix;
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
use wry::WebViewBuilderExtUnix;

pub const TOOLBAR_HEIGHT: f64 = 46.0;
pub const SIDEBAR_WIDTH: f64 = 228.0;
const POPUP_WIDTH: f64 = 320.0;
const POPUP_DEFAULT_HEIGHT: f64 = 360.0;
const POPUP_MAX_HEIGHT: f64 = 640.0;
const POPUP_MIN_HEIGHT: f64 = 80.0;
const POPUP_RIGHT_MARGIN: f64 = 10.0;
const WINDOW_ID: u64 = 1;

#[derive(Debug)]
pub enum UserEvent {
    Inbound(InboundMessage),
    StdinClosed,
    Menu(MenuAction),
    ChromeIpc(String),
    PopupIpc(String),
    TabPageLoad {
        tab_id: u64,
        started: bool,
        url: String,
    },
    TabTitleChanged {
        tab_id: u64,
        title: String,
    },
    TabOpenNew {
        url: String,
        active: bool,
    },
    FaviconDiscovered {
        tab_id: u64,
        fav_icon_url: Option<String>,
    },
    DownloadStarted {
        id: u64,
        filename: String,
        path: String,
    },
    DownloadCompleted {
        id: u64,
        success: bool,
    },
    EvalCompleted {
        rpc_id: Value,
        result: Result<Value, String>,
    },
    ScreenshotCompleted {
        rpc_id: Value,
        result: Result<String, String>,
    },
}

struct TabEntry {
    id: u64,
    webview: WebView,
    platform: PlatformTabState,
    url: String,
    title: String,
    fav_icon_url: Option<String>,
    status: TabStatus,
    can_go_back: bool,
    can_go_forward: bool,
}

impl TabEntry {
    fn info(&self, active: bool) -> TabInfo {
        TabInfo {
            tab_id: self.id,
            window_id: WINDOW_ID,
            url: self.url.clone(),
            title: self.title.clone(),
            fav_icon_url: self.fav_icon_url.clone(),
            status: self.status,
            active,
        }
    }
}

pub struct HostConfig {
    pub ui_dir: PathBuf,
    pub profile_dir: PathBuf,
    pub profile_id: String,
    pub initial_urls: Vec<String>,
    pub hidden: bool,
}

pub struct BrowserHost {
    window: Window,
    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    gtk_fixed: gtk::Fixed,
    proxy: EventLoopProxy<UserEvent>,
    stdout: Arc<Mutex<io::Stdout>>,
    ui_dir: PathBuf,
    profile_uuid: [u8; 16],
    web_context: WebContext,
    /// For the toolbar and popup. WebView2 otherwise keeps their data next to the executable, which
    /// is inside the installed npm package. Other platforms write nothing there.
    #[cfg(target_os = "windows")]
    ui_context: WebContext,
    session_id: String,
    user_agent: String,
    chrome_webview: WebView,
    chrome_ready: bool,
    sidebar_open: bool,
    popup_webview: Option<WebView>,
    popup_height: f64,
    tabs: HashMap<u64, TabEntry>,
    tab_order: Vec<u64>,
    active_tab_id: Option<u64>,
    next_tab_id: u64,
    next_download_id: Arc<Mutex<u64>>,
    downloads: Vec<DownloadNotice>,
    global_indicator: Option<IndicatorState>,
    tab_indicators: HashMap<u64, IndicatorState>,
    /// Tracks Host→Node RPC IDs (e.g. `core.request`) back to popup `callId`s.
    pending_popup_calls: HashMap<String, String>,
    next_host_rpc_id: u64,
    should_quit: bool,
}

impl BrowserHost {
    pub fn new(
        window: Window,
        proxy: EventLoopProxy<UserEvent>,
        config: HostConfig,
    ) -> Result<Self, String> {
        let _ = std::fs::create_dir_all(&config.profile_dir);
        let webview_data_dir = config.profile_dir.join("webview-data");
        let _ = std::fs::create_dir_all(&webview_data_dir);

        let web_context = WebContext::new(Some(webview_data_dir));
        #[cfg(target_os = "windows")]
        let mut ui_context = WebContext::new(Some(config.profile_dir.join("ui-data")));
        let p_uuid = profile_uuid(&config.profile_id);
        let ua = browser_user_agent();
        let session_id = format!(
            "loopin-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );

        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd"
        ))]
        let gtk_fixed = {
            let fixed = gtk::Fixed::new();
            if let Some(vbox) = window.default_vbox() {
                vbox.pack_start(&fixed, true, true, 0);
                fixed.show_all();
            }
            fixed
        };

        let size = logical_window_size(&window);
        let ui_dir_chrome = config.ui_dir.clone();
        let proxy_chrome = proxy.clone();
        #[cfg(target_os = "windows")]
        let chrome_builder = WebViewBuilder::new_with_web_context(&mut ui_context);
        #[cfg(not(target_os = "windows"))]
        let chrome_builder = WebViewBuilder::new();
        let chrome_builder = chrome_builder
            .with_bounds(Rect {
                position: LogicalPosition::new(0.0, 0.0).into(),
                size: LogicalSize::new(size.width, size.height).into(),
            })
            .with_custom_protocol("loopin".to_string(), move |_id, req| {
                serve_internal_asset(&ui_dir_chrome, &req)
            })
            .with_url(internal_page_url("chrome.html"))
            .with_ipc_handler(move |req| {
                let _ = proxy_chrome.send_event(UserEvent::ChromeIpc(req.into_body()));
            })
            .with_clipboard(true)
            .with_devtools(true);

        #[cfg(target_os = "macos")]
        let chrome_webview = chrome_builder
            .with_accept_first_mouse(true)
            .build_as_child(&window)
            .map_err(|e| format!("Failed to create chrome webview: {e}"))?;

        #[cfg(target_os = "windows")]
        let chrome_webview = chrome_builder
            .build_as_child(&window)
            .map_err(|e| format!("Failed to create chrome webview: {e}"))?;

        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd"
        ))]
        let chrome_webview = chrome_builder
            .build_gtk(&gtk_fixed)
            .map_err(|e| format!("Failed to create chrome webview: {e}"))?;

        configure_chrome_webview(&chrome_webview);

        let mut host = Self {
            window,
            #[cfg(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "openbsd",
                target_os = "netbsd"
            ))]
            gtk_fixed,
            proxy,
            stdout: Arc::new(Mutex::new(io::stdout())),
            ui_dir: config.ui_dir,
            profile_uuid: p_uuid,
            web_context,
            #[cfg(target_os = "windows")]
            ui_context,
            session_id,
            user_agent: ua,
            chrome_webview,
            chrome_ready: false,
            sidebar_open: true,
            popup_webview: None,
            popup_height: POPUP_DEFAULT_HEIGHT,
            tabs: HashMap::new(),
            tab_order: Vec::new(),
            active_tab_id: None,
            next_tab_id: 1,
            next_download_id: Arc::new(Mutex::new(1)),
            downloads: Vec::new(),
            global_indicator: None,
            tab_indicators: HashMap::new(),
            pending_popup_calls: HashMap::new(),
            next_host_rpc_id: 1,
            should_quit: false,
        };

        // Open initial URLs (or a blank starting tab).
        let urls = if config.initial_urls.is_empty() {
            vec!["about:blank".to_string()]
        } else {
            config.initial_urls
        };
        for (i, url) in urls.into_iter().enumerate() {
            let _ = host.create_tab_internal(&url, i == 0);
        }

        if !config.hidden {
            host.window.set_visible(true);
            host.window.set_focus();
        }

        // Announce readiness to Node.
        let tabs = host.list_tabs();
        host.emit_event(
            "host.ready",
            json!({
                "sessionId": host.session_id,
                "tabs": tabs,
                "platform": PLATFORM_NAME,
            }),
        );

        Ok(host)
    }

    pub fn should_quit(&self) -> bool {
        self.should_quit
    }

    pub fn window(&self) -> &Window {
        &self.window
    }

    pub fn handle_resize(&mut self) {
        self.layout_webviews();
    }

    pub fn handle_window_close(&mut self) {
        self.emit_event("host.closed", json!({}));
        self.should_quit = true;
    }

    pub fn handle_user_event(&mut self, event: UserEvent) {
        match event {
            UserEvent::Inbound(msg) => self.handle_inbound(msg),
            UserEvent::StdinClosed => {
                self.should_quit = true;
            }
            UserEvent::Menu(action) => self.handle_menu_action(action),
            UserEvent::ChromeIpc(body) => self.handle_chrome_ipc(&body),
            UserEvent::PopupIpc(body) => self.handle_popup_ipc(&body),
            UserEvent::TabPageLoad {
                tab_id,
                started,
                url,
            } => self.handle_tab_page_load(tab_id, started, url),
            UserEvent::TabTitleChanged { tab_id, title } => {
                self.handle_tab_title_changed(tab_id, title)
            }
            UserEvent::TabOpenNew { url, active } => {
                let _ = self.create_tab_internal(&url, active);
                self.push_chrome_state();
            }
            UserEvent::FaviconDiscovered {
                tab_id,
                fav_icon_url,
            } => {
                if let Some(tab) = self.tabs.get_mut(&tab_id)
                    && tab.fav_icon_url != fav_icon_url
                {
                    tab.fav_icon_url = fav_icon_url.clone();
                    let active = self.active_tab_id == Some(tab_id);
                    let info = tab.info(active);
                    let change = TabChangeInfo {
                        fav_icon_url,
                        ..Default::default()
                    };
                    self.emit_tab_updated(tab_id, change, info);
                    self.push_chrome_state();
                }
            }
            UserEvent::DownloadStarted { id, filename, path } => {
                self.downloads.push(DownloadNotice {
                    id,
                    filename,
                    status: "downloading".to_string(),
                    path: Some(path),
                });
                if self.downloads.len() > 5 {
                    self.downloads.remove(0);
                }
                self.push_chrome_state();
            }
            UserEvent::DownloadCompleted { id, success } => {
                if let Some(item) = self.downloads.iter_mut().find(|d| d.id == id) {
                    item.status = if success {
                        "complete".to_string()
                    } else {
                        "failed".to_string()
                    };
                    self.push_chrome_state();
                }
            }
            UserEvent::EvalCompleted { rpc_id, result } => match result {
                Ok(val) => self.send_ok(rpc_id, val),
                Err(err) => self.send_err(rpc_id, err),
            },
            UserEvent::ScreenshotCompleted { rpc_id, result } => match result {
                Ok(base64) => self.send_ok(rpc_id, json!({ "base64": base64 })),
                Err(err) => self.send_err(rpc_id, err),
            },
        }
    }

    // -------------------------------------------------------------------------
    // Node <-> Host NDJSON-RPC
    // -------------------------------------------------------------------------

    fn send_outbound(&self, msg: &OutboundMessage) {
        if let Ok(line) = serde_json::to_string(msg)
            && let Ok(mut out) = self.stdout.lock()
        {
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
    }

    fn send_ok(&self, id: Value, result: Value) {
        self.send_outbound(&OutboundMessage::ResponseOk { id, result });
    }

    fn send_err(&self, id: Value, error: impl Into<String>) {
        self.send_outbound(&OutboundMessage::ResponseErr {
            id,
            error: error.into(),
        });
    }

    fn emit_event(&self, event: &str, params: Value) {
        self.send_outbound(&OutboundMessage::Event {
            event: event.to_string(),
            params,
        });
    }

    fn emit_tab_updated(&self, tab_id: u64, change: TabChangeInfo, tab: TabInfo) {
        if change.is_empty() {
            return;
        }
        self.emit_event(
            "tabs.updated",
            json!({
                "tabId": tab_id,
                "changeInfo": change,
                "tab": tab,
            }),
        );
    }

    fn handle_inbound(&mut self, msg: InboundMessage) {
        match msg {
            InboundMessage::Response { id, result, error } => {
                if let Some(call_id) = self.pending_popup_calls.remove(&id) {
                    self.reply_to_popup(&call_id, result, error);
                }
            }
            InboundMessage::Request { id, method, params } => {
                self.dispatch_rpc(id, &method, params);
            }
        }
    }

    fn dispatch_rpc(&mut self, id: Value, method: &str, params: Value) {
        match method {
            "tabs.sessionId" => self.send_ok(id, Value::String(self.session_id.clone())),
            "tabs.list" => {
                let list = self.list_tabs();
                self.send_ok(id, serde_json::to_value(list).unwrap_or(Value::Array(vec![])));
            }
            "tabs.get" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                match self.tabs.get(&tab_id) {
                    Some(tab) => {
                        let info = tab.info(self.active_tab_id == Some(tab_id));
                        self.send_ok(id, serde_json::to_value(info).unwrap_or(Value::Null));
                    }
                    None => self.send_err(id, format!("No tab with id {tab_id}")),
                }
            }
            "tabs.active" => {
                let active = self
                    .active_tab_id
                    .and_then(|tid| self.tabs.get(&tid))
                    .map(|t| t.info(true));
                self.send_ok(id, serde_json::to_value(active).unwrap_or(Value::Null));
            }
            "tabs.create" => {
                let raw_url = params
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("about:blank");
                let active = params.get("active").and_then(Value::as_bool).unwrap_or(true);
                match validate_agent_url(raw_url) {
                    Ok(url) => match self.create_tab_internal(&url, active) {
                        Ok(info) => {
                            self.push_chrome_state();
                            self.send_ok(id, serde_json::to_value(info).unwrap_or(Value::Null));
                        }
                        Err(err) => self.send_err(id, err),
                    },
                    Err(err) => self.send_err(id, err),
                }
            }
            "tabs.navigate" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                let Some(raw_url) = params.get("url").and_then(Value::as_str) else {
                    self.send_err(id, "Missing url");
                    return;
                };
                let url = match validate_agent_url(raw_url) {
                    Ok(u) => u,
                    Err(err) => {
                        self.send_err(id, err);
                        return;
                    }
                };
                match self.navigate_tab(tab_id, &url) {
                    Ok(()) => self.send_ok(id, Value::Null),
                    Err(err) => self.send_err(id, err),
                }
            }
            "tabs.activate" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                if !self.tabs.contains_key(&tab_id) {
                    self.send_err(id, format!("No tab with id {tab_id}"));
                    return;
                }
                self.select_tab(tab_id);
                self.window.set_focus();
                self.send_ok(id, Value::Null);
            }
            "tabs.close" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                if !self.tabs.contains_key(&tab_id) {
                    self.send_err(id, format!("No tab with id {tab_id}"));
                    return;
                }
                self.close_tab(tab_id, false);
                self.send_ok(id, Value::Null);
            }
            "tabs.frames" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                match self.tabs.get(&tab_id) {
                    Some(tab) => {
                        let frames = tab.platform.frame_ids();
                        self.send_ok(id, serde_json::to_value(frames).unwrap_or(json!([0])));
                    }
                    None => self.send_err(id, format!("No tab with id {tab_id}")),
                }
            }
            "tabs.evaluate" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                let Some(body) = params.get("body").and_then(Value::as_str) else {
                    self.send_err(id, "Missing body");
                    return;
                };
                let args = params
                    .get("args")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let frame_id = params.get("frameId").and_then(Value::as_i64);
                let Some(tab) = self.tabs.get_mut(&tab_id) else {
                    self.send_err(id, format!("No tab with id {tab_id}"));
                    return;
                };
                let proxy = self.proxy.clone();
                evaluate_in_tab(
                    &tab.webview,
                    &mut tab.platform,
                    tab_id,
                    body,
                    &args,
                    frame_id,
                    Box::new(move |result| {
                        let _ = proxy.send_event(UserEvent::EvalCompleted { rpc_id: id, result });
                    }),
                );
            }
            "tabs.screenshot" => {
                let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) else {
                    self.send_err(id, "Missing tabId");
                    return;
                };
                let format: ScreenshotFormat = params
                    .get("format")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or(ScreenshotFormat::Png);
                let quality = params.get("quality").and_then(Value::as_f64);
                let Some(tab) = self.tabs.get(&tab_id) else {
                    self.send_err(id, format!("No tab with id {tab_id}"));
                    return;
                };
                let proxy = self.proxy.clone();
                capture_tab_screenshot(
                    &tab.webview,
                    tab_id,
                    format,
                    quality,
                    Box::new(move |result| {
                        let _ = proxy.send_event(UserEvent::ScreenshotCompleted {
                            rpc_id: id,
                            result,
                        });
                    }),
                );
            }
            "indicator.set" => {
                let tab_id = params.get("tabId").and_then(Value::as_u64);
                let state: Option<IndicatorState> = params
                    .get("state")
                    .cloned()
                    .and_then(|v| if v.is_null() { None } else { serde_json::from_value(v).ok() });
                match tab_id {
                    Some(tid) => {
                        if !self.tabs.contains_key(&tid) {
                            self.send_err(id, format!("No tab with id {tid}"));
                            return;
                        }
                        match state {
                            Some(s) => {
                                self.tab_indicators.insert(tid, s);
                            }
                            None => {
                                self.tab_indicators.remove(&tid);
                            }
                        }
                    }
                    None => {
                        self.global_indicator = state;
                    }
                }
                self.push_chrome_state();
                self.send_ok(id, Value::Null);
            }
            "clipboard.writeText" => {
                let text = params.get("text").and_then(Value::as_str).unwrap_or("");
                match write_clipboard(text) {
                    Ok(()) => self.send_ok(id, Value::Null),
                    Err(err) => self.send_err(id, err),
                }
            }
            "popup.open" => {
                self.open_popup();
                self.send_ok(id, Value::Null);
            }
            "popup.close" => {
                self.close_popup();
                self.send_ok(id, Value::Null);
            }
            "popup.notifyStateChanged" => {
                self.emit_popup_event("storage.changed", json!({}));
                self.send_ok(id, Value::Null);
            }
            "debug.snapshotSurface" => {
                let surface = params
                    .get("surface")
                    .and_then(Value::as_str)
                    .unwrap_or("chrome");
                let target = match surface {
                    "chrome" => Some(&self.chrome_webview),
                    "popup" => self.popup_webview.as_ref(),
                    _ => None,
                };
                let Some(wv) = target else {
                    self.send_err(id, format!("Surface {surface} is not open"));
                    return;
                };
                let proxy = self.proxy.clone();
                capture_tab_screenshot(
                    wv,
                    0,
                    ScreenshotFormat::Png,
                    None,
                    Box::new(move |result| {
                        let _ = proxy.send_event(UserEvent::ScreenshotCompleted {
                            rpc_id: id,
                            result,
                        });
                    }),
                );
            }
            "host.quit" => {
                self.send_ok(id, Value::Null);
                self.should_quit = true;
            }
            other => self.send_err(id, format!("Unknown method: {other}")),
        }
    }

    // -------------------------------------------------------------------------
    // Tab management
    // -------------------------------------------------------------------------

    fn list_tabs(&self) -> Vec<TabInfo> {
        self.tab_order
            .iter()
            .filter_map(|id| self.tabs.get(id))
            .map(|tab| tab.info(self.active_tab_id == Some(tab.id)))
            .collect()
    }

    fn sidebar_width(&self) -> f64 {
        if self.sidebar_open {
            SIDEBAR_WIDTH
        } else {
            0.0
        }
    }

    fn content_rect(&self) -> Rect {
        let size = logical_window_size(&self.window);
        let sw = self.sidebar_width();
        Rect {
            position: LogicalPosition::new(sw, TOOLBAR_HEIGHT).into(),
            size: LogicalSize::new(
                (size.width - sw).max(200.0),
                (size.height - TOOLBAR_HEIGHT).max(100.0),
            )
            .into(),
        }
    }

    fn popup_rect(&self) -> Rect {
        let size = logical_window_size(&self.window);
        let h = self.popup_height.clamp(
            POPUP_MIN_HEIGHT,
            (size.height - TOOLBAR_HEIGHT - 16.0)
                .min(POPUP_MAX_HEIGHT)
                .max(POPUP_MIN_HEIGHT),
        );
        let w = POPUP_WIDTH.min((size.width - 20.0).max(260.0));
        let x = (size.width - w - POPUP_RIGHT_MARGIN).max(8.0);
        Rect {
            position: LogicalPosition::new(x, TOOLBAR_HEIGHT + 6.0).into(),
            size: LogicalSize::new(w, h).into(),
        }
    }

    fn create_tab_internal(&mut self, url: &str, select: bool) -> Result<TabInfo, String> {
        let tab_id = self.next_tab_id;
        self.next_tab_id += 1;

        let rect = self.content_rect();
        let proxy_load = self.proxy.clone();
        let proxy_title = self.proxy.clone();
        let proxy_new_win = self.proxy.clone();
        let proxy_dl_start = self.proxy.clone();
        let proxy_dl_done = self.proxy.clone();
        let dl_counter = Arc::clone(&self.next_download_id);
        let active_dl_id: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
        let active_dl_id_done = Arc::clone(&active_dl_id);

        let initial_url = if url.is_empty() { "about:blank" } else { url };

        let mut builder = WebViewBuilder::new_with_web_context(&mut self.web_context)
            .with_bounds(rect)
            .with_visible(select)
            .with_url(initial_url)
            .with_clipboard(true)
            .with_devtools(true)
            .with_back_forward_navigation_gestures(true)
            .with_navigation_handler(|nav_url| {
                if is_internal_url(&nav_url) {
                    return false;
                }
                if let Ok(parsed) = Url::parse(&nav_url)
                    && !is_web_scheme(parsed.scheme())
                {
                    open_external_url(&nav_url);
                    return false;
                }
                true
            })
            .with_on_page_load_handler(move |event, loaded_url| {
                let started = matches!(event, PageLoadEvent::Started);
                let _ = proxy_load.send_event(UserEvent::TabPageLoad {
                    tab_id,
                    started,
                    url: loaded_url,
                });
            })
            .with_document_title_changed_handler(move |title| {
                let _ = proxy_title.send_event(UserEvent::TabTitleChanged { tab_id, title });
            })
            .with_new_window_req_handler(move |target_url, _features| {
                if !target_url.is_empty() && !is_internal_url(&target_url) {
                    let _ = proxy_new_win.send_event(UserEvent::TabOpenNew {
                        url: target_url,
                        active: true,
                    });
                }
                NewWindowResponse::Deny
            })
            .with_download_started_handler(move |download_url, dest_path| {
                let dir = downloads_dir();
                let _ = std::fs::create_dir_all(&dir);
                let suggested = dest_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .or_else(|| {
                        Url::parse(&download_url).ok().and_then(|u| {
                            u.path_segments()
                                .and_then(|mut s| s.next_back())
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                        })
                    })
                    .unwrap_or_else(|| "download".to_string());
                let target = unique_download_path(&dir, &suggested);
                let filename = target
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("download")
                    .to_string();
                let path_str = target.to_string_lossy().to_string();
                *dest_path = target;
                let id = {
                    let mut n = dl_counter.lock().unwrap();
                    let v = *n;
                    *n += 1;
                    v
                };
                if let Ok(mut slot) = active_dl_id.lock() {
                    *slot = Some(id);
                }
                let _ = proxy_dl_start.send_event(UserEvent::DownloadStarted {
                    id,
                    filename,
                    path: path_str,
                });
                true
            })
            .with_download_completed_handler(move |_url, _path, success| {
                if let Ok(mut slot) = active_dl_id_done.lock()
                    && let Some(id) = slot.take()
                {
                    let _ = proxy_dl_done.send_event(UserEvent::DownloadCompleted { id, success });
                }
            });

        if !self.user_agent.is_empty() {
            builder = builder.with_user_agent(&self.user_agent);
        }

        #[cfg(target_os = "macos")]
        let webview = builder
            .with_data_store_identifier(self.profile_uuid)
            .with_accept_first_mouse(true)
            .build_as_child(&self.window)
            .map_err(|e| format!("Failed to create tab webview: {e}"))?;

        #[cfg(target_os = "windows")]
        let webview = builder
            .build_as_child(&self.window)
            .map_err(|e| format!("Failed to create tab webview: {e}"))?;

        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd"
        ))]
        let webview = builder
            .build_gtk(&self.gtk_fixed)
            .map_err(|e| format!("Failed to create tab webview: {e}"))?;

        configure_tab_webview(&webview);
        let mut p_state = PlatformTabState::new();
        p_state.install(&webview);

        let entry = TabEntry {
            id: tab_id,
            webview,
            platform: p_state,
            url: initial_url.to_string(),
            title: String::new(),
            fav_icon_url: None,
            status: if initial_url == "about:blank" {
                TabStatus::Complete
            } else {
                TabStatus::Loading
            },
            can_go_back: false,
            can_go_forward: false,
        };

        // Insert right after the active tab (standard browser behavior), or at the end.
        let insert_idx = self
            .active_tab_id
            .and_then(|aid| self.tab_order.iter().position(|id| *id == aid))
            .map(|idx| idx + 1)
            .unwrap_or(self.tab_order.len());
        self.tab_order.insert(insert_idx, tab_id);
        self.tabs.insert(tab_id, entry);

        if select || self.active_tab_id.is_none() {
            self.select_tab(tab_id);
        } else if let Some(popup) = &self.popup_webview {
            platform::bring_webview_to_front(popup);
        }

        let info = self
            .tabs
            .get(&tab_id)
            .unwrap()
            .info(self.active_tab_id == Some(tab_id));
        self.emit_tab_updated(
            tab_id,
            TabChangeInfo {
                status: Some(info.status),
                url: Some(info.url.clone()),
                ..Default::default()
            },
            info.clone(),
        );
        Ok(info)
    }

    fn navigate_tab(&mut self, tab_id: u64, url: &str) -> Result<(), String> {
        let Some(tab) = self.tabs.get_mut(&tab_id) else {
            return Err(format!("No tab with id {tab_id}"));
        };
        tab.platform.clear_subframes();
        tab.url = url.to_string();
        tab.status = if url == "about:blank" {
            TabStatus::Complete
        } else {
            TabStatus::Loading
        };
        tab.webview
            .load_url(url)
            .map_err(|e| format!("Failed to navigate tab {tab_id}: {e}"))?;
        let active = self.active_tab_id == Some(tab_id);
        let info = tab.info(active);
        self.emit_tab_updated(
            tab_id,
            TabChangeInfo {
                status: Some(info.status),
                url: Some(info.url.clone()),
                ..Default::default()
            },
            info,
        );
        self.push_chrome_state();
        Ok(())
    }

    fn select_tab(&mut self, tab_id: u64) {
        if !self.tabs.contains_key(&tab_id) {
            return;
        }
        if let Some(prev) = self.active_tab_id
            && prev != tab_id
            && let Some(prev_tab) = self.tabs.get(&prev)
        {
            let _ = prev_tab.webview.set_visible(false);
        }
        self.active_tab_id = Some(tab_id);
        let rect = self.content_rect();
        if let Some(tab) = self.tabs.get_mut(&tab_id) {
            let _ = tab.webview.set_bounds(rect);
            let _ = tab.webview.set_visible(true);
            let nav = nav_state(&tab.webview);
            tab.can_go_back = nav.can_go_back;
            tab.can_go_forward = nav.can_go_forward;
        }
        if let Some(popup) = &self.popup_webview {
            platform::bring_webview_to_front(popup);
        }
        self.update_window_title();
        self.push_chrome_state();
    }

    fn close_tab(&mut self, tab_id: u64, quit_if_last: bool) {
        let Some(pos) = self.tab_order.iter().position(|id| *id == tab_id) else {
            return;
        };
        self.tab_order.remove(pos);
        self.tab_indicators.remove(&tab_id);
        if let Some(mut tab) = self.tabs.remove(&tab_id) {
            tab.platform.cleanup(&tab.webview);
            let _ = tab.webview.set_visible(false);
        }
        self.emit_event("tabs.removed", json!({ "tabId": tab_id }));

        if self.tab_order.is_empty() {
            self.active_tab_id = None;
            if quit_if_last {
                self.emit_event("host.closed", json!({}));
                self.should_quit = true;
                return;
            }
            let _ = self.create_tab_internal("about:blank", true);
            self.focus_address_bar();
        } else if self.active_tab_id == Some(tab_id) {
            let next_idx = pos.min(self.tab_order.len() - 1);
            let next_id = self.tab_order[next_idx];
            self.select_tab(next_id);
        }
        self.push_chrome_state();
    }

    fn handle_tab_page_load(&mut self, tab_id: u64, started: bool, loaded_url: String) {
        let Some(tab) = self.tabs.get_mut(&tab_id) else {
            return;
        };
        let mut change = TabChangeInfo::default();
        if started {
            tab.platform.clear_subframes();
        }
        let nav = nav_state(&tab.webview);
        tab.can_go_back = nav.can_go_back;
        tab.can_go_forward = nav.can_go_forward;

        let effective_url = if !loaded_url.is_empty() {
            loaded_url
        } else {
            nav.url.unwrap_or_else(|| tab.url.clone())
        };
        if !effective_url.is_empty() && effective_url != tab.url {
            tab.url = effective_url.clone();
            change.url = Some(effective_url.clone());
        }
        if let Some(t) = nav.title
            && t != tab.title
        {
            tab.title = t.clone();
            change.title = Some(t);
        }
        let new_status = if started {
            TabStatus::Loading
        } else {
            TabStatus::Complete
        };
        if tab.status != new_status {
            tab.status = new_status;
            change.status = Some(new_status);
        }
        let active = self.active_tab_id == Some(tab_id);
        let info = tab.info(active);
        let should_discover_favicon = !started
            && (tab.url.starts_with("http://") || tab.url.starts_with("https://"));
        self.emit_tab_updated(tab_id, change, info);
        self.update_window_title();
        self.push_chrome_state();

        if should_discover_favicon {
            self.discover_favicon(tab_id);
        }
    }

    fn handle_tab_title_changed(&mut self, tab_id: u64, title: String) {
        let Some(tab) = self.tabs.get_mut(&tab_id) else {
            return;
        };
        if tab.title == title {
            return;
        }
        tab.title = title.clone();
        let active = self.active_tab_id == Some(tab_id);
        let info = tab.info(active);
        self.emit_tab_updated(
            tab_id,
            TabChangeInfo {
                title: Some(title),
                ..Default::default()
            },
            info,
        );
        self.update_window_title();
        self.push_chrome_state();
    }

    fn discover_favicon(&mut self, tab_id: u64) {
        let Some(tab) = self.tabs.get_mut(&tab_id) else {
            return;
        };
        let proxy = self.proxy.clone();
        let body = r#"
const link = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
if (link && link.href) return link.href;
if (location.origin && location.origin !== "null") return location.origin + "/favicon.ico";
return null;
"#;
        let empty = Map::new();
        evaluate_in_tab(
            &tab.webview,
            &mut tab.platform,
            tab_id,
            body,
            &empty,
            None,
            Box::new(move |res| {
                if let Ok(val) = res {
                    let fav = val.as_str().map(ToString::to_string);
                    let _ = proxy.send_event(UserEvent::FaviconDiscovered {
                        tab_id,
                        fav_icon_url: fav,
                    });
                }
            }),
        );
    }

    // -------------------------------------------------------------------------
    // Chrome & Popup UI
    // -------------------------------------------------------------------------

    fn layout_webviews(&mut self) {
        let size = logical_window_size(&self.window);
        let _ = self.chrome_webview.set_bounds(Rect {
            position: LogicalPosition::new(0.0, 0.0).into(),
            size: LogicalSize::new(size.width.max(200.0), size.height.max(120.0)).into(),
        });
        let content = self.content_rect();
        for tab in self.tabs.values() {
            let _ = tab.webview.set_bounds(content);
        }
        if let Some(popup) = &self.popup_webview {
            let _ = popup.set_bounds(self.popup_rect());
            platform::bring_webview_to_front(popup);
        }
    }

    fn update_window_title(&self) {
        let title = self
            .active_tab_id
            .and_then(|id| self.tabs.get(&id))
            .map(|t| {
                if !t.title.is_empty() {
                    format!("{} — Loopin", t.title)
                } else if t.url != "about:blank" {
                    format!("{} — Loopin", t.url)
                } else {
                    "Loopin".to_string()
                }
            })
            .unwrap_or_else(|| "Loopin".to_string());
        self.window.set_title(&title);
    }

    fn push_chrome_state(&self) {
        if !self.chrome_ready {
            return;
        }
        let active_tab = self.active_tab_id.and_then(|id| self.tabs.get(&id));
        let active_indicator = self
            .active_tab_id
            .and_then(|id| self.tab_indicators.get(&id))
            .or(self.global_indicator.as_ref())
            .cloned();
        let tabs: Vec<ChromeTabView> = self
            .tab_order
            .iter()
            .filter_map(|id| self.tabs.get(id))
            .map(|t| ChromeTabView {
                tab_id: t.id,
                url: t.url.clone(),
                title: t.title.clone(),
                fav_icon_url: t.fav_icon_url.clone(),
                status: t.status,
                active: self.active_tab_id == Some(t.id),
                indicator: self.tab_indicators.get(&t.id).cloned(),
            })
            .collect();
        let state = ChromeState {
            tabs,
            active_tab_id: self.active_tab_id,
            url: active_tab.map(|t| t.url.clone()).unwrap_or_default(),
            title: active_tab.map(|t| t.title.clone()).unwrap_or_default(),
            is_loading: active_tab
                .map(|t| t.status == TabStatus::Loading)
                .unwrap_or(false),
            can_go_back: active_tab.map(|t| t.can_go_back).unwrap_or(false),
            can_go_forward: active_tab.map(|t| t.can_go_forward).unwrap_or(false),
            indicator: active_indicator,
            popup_open: self.popup_webview.is_some(),
            sidebar_open: self.sidebar_open,
            downloads: self.downloads.clone(),
            platform: PLATFORM_NAME,
        };
        if let Ok(json_str) = serde_json::to_string(&state) {
            let script = format!("window.__loopinChrome?.setState({json_str});");
            let _ = self.chrome_webview.evaluate_script(&script);
        }
    }

    fn focus_address_bar(&self) {
        let _ = self.chrome_webview.focus();
        let _ = self
            .chrome_webview
            .evaluate_script("window.__loopinChrome?.focusAddressBar();");
    }

    fn toggle_popup(&mut self) {
        if self.popup_webview.is_some() {
            self.close_popup();
        } else {
            self.open_popup();
        }
    }

    fn open_popup(&mut self) {
        if self.popup_webview.is_some() {
            return;
        }
        self.popup_height = POPUP_DEFAULT_HEIGHT;
        let rect = self.popup_rect();
        let ui_dir = self.ui_dir.clone();
        let proxy = self.proxy.clone();
        #[cfg(target_os = "windows")]
        let builder = WebViewBuilder::new_with_web_context(&mut self.ui_context);
        #[cfg(not(target_os = "windows"))]
        let builder = WebViewBuilder::new();
        let builder = builder
            .with_bounds(rect)
            .with_transparent(true)
            .with_custom_protocol("loopin".to_string(), move |_id, req| {
                serve_internal_asset(&ui_dir, &req)
            })
            .with_url(internal_page_url("popup.html"))
            .with_navigation_handler(|nav_url| {
                if is_internal_url(&nav_url) {
                    return true;
                }
                if nav_url.starts_with("http://") || nav_url.starts_with("https://") {
                    open_external_url(&nav_url);
                }
                false
            })
            .with_new_window_req_handler(|target_url, _| {
                if target_url.starts_with("http://") || target_url.starts_with("https://") {
                    open_external_url(&target_url);
                }
                NewWindowResponse::Deny
            })
            .with_ipc_handler(move |req| {
                let _ = proxy.send_event(UserEvent::PopupIpc(req.into_body()));
            })
            .with_clipboard(true)
            .with_devtools(true);

        #[cfg(target_os = "macos")]
        let res = builder.with_accept_first_mouse(true).build_as_child(&self.window);
        #[cfg(target_os = "windows")]
        let res = builder.build_as_child(&self.window);
        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd"
        ))]
        let res = builder.build_gtk(&self.gtk_fixed);

        if let Ok(wv) = res {
            configure_popup_webview(&wv);
            platform::bring_webview_to_front(&wv);
            let _ = wv.focus();
            self.popup_webview = Some(wv);
            self.push_chrome_state();
        }
    }

    fn close_popup(&mut self) {
        if self.popup_webview.take().is_some() {
            self.pending_popup_calls.clear();
            self.push_chrome_state();
        }
    }

    fn handle_chrome_ipc(&mut self, body: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let Some(kind) = msg.get("type").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "chrome.ready" => {
                self.chrome_ready = true;
                self.push_chrome_state();
            }
            "ui.newTab" => {
                self.close_popup();
                let url = msg
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("about:blank");
                let _ = self.create_tab_internal(url, true);
                self.push_chrome_state();
                if url == "about:blank" {
                    self.focus_address_bar();
                }
            }
            "ui.closeTab" => {
                if let Some(tab_id) = msg.get("tabId").and_then(Value::as_u64) {
                    self.close_tab(tab_id, false);
                }
            }
            "ui.selectTab" => {
                self.close_popup();
                if let Some(tab_id) = msg.get("tabId").and_then(Value::as_u64) {
                    self.select_tab(tab_id);
                }
            }
            "ui.navigate" => {
                self.close_popup();
                let input = msg.get("input").and_then(Value::as_str).unwrap_or("");
                if let Some(url) = parse_address_input(input) {
                    if let Some(active) = self.active_tab_id {
                        let _ = self.navigate_tab(active, &url);
                    } else {
                        let _ = self.create_tab_internal(&url, true);
                        self.push_chrome_state();
                    }
                }
            }
            "ui.back" => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    go_back(&tab.webview);
                }
            }
            "ui.forward" => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    go_forward(&tab.webview);
                }
            }
            "ui.reload" => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    let _ = tab.webview.reload();
                }
            }
            "ui.stop" => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    stop_loading(&tab.webview);
                }
            }
            "ui.togglePopup" => self.toggle_popup(),
            "ui.closePopup" => self.close_popup(),
            "ui.toggleSidebar" => {
                self.sidebar_open = !self.sidebar_open;
                self.layout_webviews();
                self.push_chrome_state();
            }
            "ui.openDevtools" => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    tab.webview.open_devtools();
                }
            }
            "ui.dismissDownloads" => {
                self.downloads.clear();
                self.push_chrome_state();
            }
            _ => {}
        }
    }

    fn handle_popup_ipc(&mut self, body: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let Some(kind) = msg.get("type").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "popup.resize" => {
                if let Some(h) = msg.get("height").and_then(Value::as_f64)
                    && h.is_finite()
                {
                    self.popup_height = h.clamp(POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT);
                    if let Some(popup) = &self.popup_webview {
                        let _ = popup.set_bounds(self.popup_rect());
                    }
                }
            }
            "popup.close" => self.close_popup(),
            "bridge.call" => {
                let Some(call_id) = msg.get("callId").and_then(Value::as_str).map(ToString::to_string)
                else {
                    return;
                };
                let Some(method) = msg.get("method").and_then(Value::as_str) else {
                    self.reply_to_popup(&call_id, None, Some("Missing method".to_string()));
                    return;
                };
                let params = msg.get("params").cloned().unwrap_or(json!({}));
                self.handle_popup_bridge_call(call_id, method, params);
            }
            _ => {}
        }
    }

    fn handle_popup_bridge_call(&mut self, call_id: String, method: &str, params: Value) {
        match method {
            "tabs.active" => {
                let active = self
                    .active_tab_id
                    .and_then(|tid| self.tabs.get(&tid))
                    .map(|t| t.info(true));
                self.reply_to_popup(
                    &call_id,
                    Some(serde_json::to_value(active).unwrap_or(Value::Null)),
                    None,
                );
            }
            "tabs.activate" => {
                if let Some(tab_id) = params.get("tabId").and_then(Value::as_u64) {
                    if self.tabs.contains_key(&tab_id) {
                        self.select_tab(tab_id);
                        self.window.set_focus();
                        self.reply_to_popup(&call_id, Some(Value::Null), None);
                    } else {
                        self.reply_to_popup(
                            &call_id,
                            None,
                            Some(format!("No tab with id {tab_id}")),
                        );
                    }
                } else {
                    self.reply_to_popup(&call_id, None, Some("Missing tabId".to_string()));
                }
            }
            "clipboard.writeText" => {
                let text = params.get("text").and_then(Value::as_str).unwrap_or("");
                match write_clipboard(text) {
                    Ok(()) => self.reply_to_popup(&call_id, Some(Value::Null), None),
                    Err(err) => self.reply_to_popup(&call_id, None, Some(err)),
                }
            }
            "popup.close" => {
                self.reply_to_popup(&call_id, Some(Value::Null), None);
                self.close_popup();
            }
            "core.request" => {
                let host_id = format!("h{}", self.next_host_rpc_id);
                self.next_host_rpc_id += 1;
                self.pending_popup_calls.insert(host_id.clone(), call_id);
                self.send_outbound(&OutboundMessage::Request {
                    id: host_id,
                    method: "core.request".to_string(),
                    params,
                });
            }
            other => {
                self.reply_to_popup(&call_id, None, Some(format!("Unknown popup method: {other}")));
            }
        }
    }

    fn reply_to_popup(&self, call_id: &str, result: Option<Value>, error: Option<String>) {
        let Some(popup) = &self.popup_webview else {
            return;
        };
        let payload = match error {
            Some(err) => json!({ "callId": call_id, "error": err }),
            None => json!({ "callId": call_id, "result": result.unwrap_or(Value::Null) }),
        };
        if let Ok(s) = serde_json::to_string(&payload) {
            let _ = popup.evaluate_script(&format!("window.__loopinPopup?.reply({s});"));
        }
    }

    fn emit_popup_event(&self, event: &str, payload: Value) {
        let Some(popup) = &self.popup_webview else {
            return;
        };
        if let Ok(event_json) = serde_json::to_string(event)
            && let Ok(payload_json) = serde_json::to_string(&payload)
        {
            let _ = popup.evaluate_script(&format!(
                "window.__loopinPopup?.emit({event_json}, {payload_json});"
            ));
        }
    }

    // -------------------------------------------------------------------------
    // Native menu actions & shortcuts
    // -------------------------------------------------------------------------

    fn handle_menu_action(&mut self, action: MenuAction) {
        match action {
            MenuAction::NewTab => {
                self.close_popup();
                let _ = self.create_tab_internal("about:blank", true);
                self.push_chrome_state();
                self.focus_address_bar();
            }
            MenuAction::CloseTab => {
                if let Some(active) = self.active_tab_id {
                    self.close_tab(active, false);
                }
            }
            MenuAction::FocusAddressBar => {
                self.close_popup();
                self.focus_address_bar();
            }
            MenuAction::Reload => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    let _ = tab.webview.reload();
                }
            }
            MenuAction::ToggleSidebar => {
                self.sidebar_open = !self.sidebar_open;
                self.layout_webviews();
                self.push_chrome_state();
            }
            MenuAction::ZoomIn => self.adjust_zoom(1.1),
            MenuAction::ZoomOut => self.adjust_zoom(1.0 / 1.1),
            MenuAction::ZoomReset => self.reset_zoom(),
            MenuAction::ToggleDevTools => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    if tab.webview.is_devtools_open() {
                        tab.webview.close_devtools();
                    } else {
                        tab.webview.open_devtools();
                    }
                }
            }
            MenuAction::TogglePopup => self.toggle_popup(),
            MenuAction::GoBack => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    go_back(&tab.webview);
                }
            }
            MenuAction::GoForward => {
                if let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get(&id)) {
                    go_forward(&tab.webview);
                }
            }
            MenuAction::PrevTab => self.cycle_tab(-1),
            MenuAction::NextTab => self.cycle_tab(1),
            MenuAction::SelectTab(num) => {
                if self.tab_order.is_empty() {
                    return;
                }
                let idx = if num == 9 {
                    self.tab_order.len() - 1
                } else {
                    (num - 1).min(self.tab_order.len() - 1)
                };
                self.select_tab(self.tab_order[idx]);
            }
            MenuAction::Quit => {
                self.emit_event("host.closed", json!({}));
                self.should_quit = true;
            }
        }
    }

    fn adjust_zoom(&mut self, factor: f64) {
        let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get_mut(&id)) else {
            return;
        };
        let next = (tab.platform.zoom() * factor).clamp(0.5, 3.0);
        tab.platform.set_zoom_value(next);
        set_page_zoom(&tab.webview, next);
    }

    fn reset_zoom(&mut self) {
        let Some(tab) = self.active_tab_id.and_then(|id| self.tabs.get_mut(&id)) else {
            return;
        };
        tab.platform.set_zoom_value(1.0);
        set_page_zoom(&tab.webview, 1.0);
    }

    fn cycle_tab(&mut self, delta: isize) {
        if self.tab_order.len() <= 1 {
            return;
        }
        let current = self
            .active_tab_id
            .and_then(|id| self.tab_order.iter().position(|t| *t == id))
            .unwrap_or(0) as isize;
        let len = self.tab_order.len() as isize;
        let next = ((current + delta) % len + len) % len;
        self.select_tab(self.tab_order[next as usize]);
    }
}

fn logical_window_size(window: &Window) -> LogicalSize<f64> {
    let scale = window.scale_factor();
    let phys = window.inner_size();
    phys.to_logical::<f64>(scale)
}
