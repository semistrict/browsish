mod activity;
mod chrome_api;
mod collab;
mod collab_api;
mod devtools;
mod environment;
mod extensions_api;
mod handoff;
mod image_lane;
mod multiplayer;
mod reference_frames_api;
mod surfaces;
mod tab_link;
mod targets;
mod wt;

use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, OsString, c_char, c_int};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, Request as AxumRequest, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use axum::routing::{delete, get, post};
use base64::Engine as _;
use bvs_producer_chromium::{
    BrowserDisplay, ChromiumError, ChromiumSession, ClientKnownResources, DownloadRegistry, Understands,
    DownloadStore, InProcessTabHandle, SubscriberFilter,
};
use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, ServerMessage, TabInfo, TabKind, decode_client_message, encode_server_message,
};
use chrome_api::ChromeBridge;
use clap::Parser;
use environment::{ClientEnvironment, OwnedEnvironment};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;
use wt::WtInfo;

use activity::Activity;
pub(crate) use activity::now_epoch_ms;

mod embedded_client {
    include!(concat!(env!("OUT_DIR"), "/embedded_client.rs"));
}

/// C-ABI host callbacks provided by Chromium's in-process `BrowsishBrowserHost` / `BrowsishChromeHost`.
/// Must match `chromium/browsish_capture/browsish_ffi.h`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BrowsishHostCallbacks {
    pub open_tab: extern "C" fn(
        tab_id: u64,
        url: *const c_char,
        url_len: usize,
        width: u32,
        height: u32,
    ),
    pub close_tab: extern "C" fn(tab_id: u64),
    pub send_cdp: extern "C" fn(tab_id: u64, json: *const c_char, json_len: usize),
    pub shutdown_browser: extern "C" fn(),
    pub send_host_cmd: Option<extern "C" fn(json: *const c_char, json_len: usize)>,
}

// SAFETY: Every function pointer in BrowsishHostCallbacks posts to Chromium's
// BrowserMainThread via thread-safe SingleThreadTaskRunner::PostTask.
unsafe impl Send for BrowsishHostCallbacks {}
unsafe impl Sync for BrowsishHostCallbacks {}

fn inproc_tab_handles() -> &'static Mutex<HashMap<u64, InProcessTabHandle>> {
    static HANDLES: OnceLock<Mutex<HashMap<u64, InProcessTabHandle>>> = OnceLock::new();
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn inproc_host_event_sink() -> &'static Mutex<Option<mpsc::UnboundedSender<String>>> {
    static SINK: OnceLock<Mutex<Option<mpsc::UnboundedSender<String>>>> = OnceLock::new();
    SINK.get_or_init(|| Mutex::new(None))
}

fn inproc_tab_closed_sink() -> &'static Mutex<Option<mpsc::UnboundedSender<u64>>> {
    static SINK: OnceLock<Mutex<Option<mpsc::UnboundedSender<u64>>>> = OnceLock::new();
    SINK.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Parser)]
#[command(name = "browsish", about = "browsish BVS vector-stream session server")]
struct Args {
    /// HTTP/WebSocket address to listen on.
    #[arg(long, default_value = "127.0.0.1:4747")]
    listen: SocketAddr,

    /// Optional WebTransport (HTTP/3 QUIC UDP) address to listen on (e.g. 0.0.0.0:4748).
    #[arg(long)]
    wt_listen: Option<SocketAddr>,

    /// Optional PEM certificate path for WebTransport (omit to generate a 14-day self-signed ECDSA cert).
    #[arg(long)]
    wt_cert: Option<PathBuf>,

    /// Optional PEM private key path for WebTransport.
    #[arg(long)]
    wt_key: Option<PathBuf>,

    /// Extra Subject Alternative Names (hostnames/IPs) for self-signed WebTransport certs.
    #[arg(long = "wt-san")]
    wt_sans: Vec<String>,

    /// Optional directory containing built web client assets (overrides embedded client/dist).
    #[arg(long)]
    client_dir: Option<PathBuf>,

    /// Optional directory containing extracted Chrome DevTools frontend assets (served at /devtools/).
    #[arg(long)]
    devtools_dir: Option<PathBuf>,

    /// Path to external patched `headless_shell` binary (when omitted in single-binary mode, uses in-process Chromium).
    #[arg(long)]
    chromium_bin: Option<PathBuf>,

    /// Force the built-in synthetic BVS producer instead of Chromium.
    #[arg(long)]
    synthetic: bool,

    /// Initial URL opened when creating a new tab.
    #[arg(long, default_value = "https://news.ycombinator.com")]
    start_url: String,

    /// Optional persistent Chromium profile directory (cookies, logins, localStorage survive restarts).
    #[arg(long)]
    user_data_dir: Option<PathBuf>,

    /// Optional shared bearer token required on API, WebSocket, and WebTransport requests
    /// (also read from `BROWSISH_AUTH_TOKEN`).
    #[arg(long)]
    auth_token: Option<String>,
}

#[derive(Clone)]
struct ChromiumLaunch {
    bin: PathBuf,
    extra_args: Vec<String>,
}

#[derive(Clone)]
enum ProducerBackend {
    InProcess(BrowsishHostCallbacks),
    ExternalChromium(ChromiumLaunch),
    Synthetic,
}

struct TabEntry {
    tab_id: u32,
    session: Arc<ChromiumSession>,
    kind: TabKind,
    /// Owning extension for extension popups, side panels and offscreen documents.
    extension_id: Option<String>,
}

impl TabEntry {
    fn tab(tab_id: u32, session: Arc<ChromiumSession>) -> Self {
        Self {
            tab_id,
            session,
            kind: TabKind::Tab,
            extension_id: None,
        }
    }

    fn info(&self) -> TabInfo {
        let (title, url, is_loading, favicon_url) = self.session.tab_summary();
        TabInfo {
            tab_id: self.tab_id,
            kind: self.kind,
            title,
            url,
            is_loading,
            favicon_url,
            extension_id: self.extension_id.clone().unwrap_or_default(),
        }
    }
}

/// A tab removed from the pool, and the tab that became active instead.
struct RemovedTab {
    session: Arc<ChromiumSession>,
    next_active: Option<(u32, Arc<ChromiumSession>)>,
    was_active: bool,
}

struct TabPool {
    tabs: Vec<TabEntry>,
    /// DevTools target id of each tab, as seen by CDP clients on `--remote-debugging-port`.
    devtools_ids: HashMap<u32, String>,
    /// Chrome-created targets that closed while their adoption was still in flight.
    closed_before_adoption: HashSet<u32>,
    active_tab_id: u32,
    /// The tab last given input focus (see `AppState::focus_active_tab`).
    focused_tab_id: u32,
    next_tab_id: u32,
    last_viewport: (f32, f32, f32),
    /// Shared tab groups (see [`tab_link`]).
    shared_groups: HashMap<u32, tab_link::SharedTabGroup>,
    /// Live member `tab_id -> group_id`.
    tab_to_group: HashMap<u32, u32>,
    /// Original link `root_tab_id -> group_id` (kept while any tab in the group remains open).
    root_tab_to_group: HashMap<u32, u32>,
    next_group_id: u32,
    /// Monotonic generation stamped on every `set_tab_site_lock` command so
    /// out-of-order updates (e.g. a stale `Drop`) cannot overwrite a newer lock.
    site_lock_gen: u64,
    shutting_down: bool,
}

impl Default for TabPool {
    fn default() -> Self {
        Self {
            tabs: Vec::new(),
            devtools_ids: HashMap::new(),
            closed_before_adoption: HashSet::new(),
            active_tab_id: 0,
            focused_tab_id: 0,
            next_tab_id: 1,
            last_viewport: (1280.0, 800.0, 1.0),
            shared_groups: HashMap::new(),
            tab_to_group: HashMap::new(),
            root_tab_to_group: HashMap::new(),
            next_group_id: 1,
            site_lock_gen: 0,
            shutting_down: false,
        }
    }
}

impl TabPool {
    fn drain_for_shutdown(&mut self) -> Vec<Arc<ChromiumSession>> {
        self.shutting_down = true;
        self.active_tab_id = 0;
        self.focused_tab_id = 0;
        self.devtools_ids.clear();
        self.tabs.drain(..).map(|t| t.session).collect()
    }

    /// The session page viewers show: the active browser tab's, else the first tab's.
    /// Never an extension surface, which viewers show beside the page (see [`surfaces`]).
    fn active_session(&self) -> Option<(u32, Arc<ChromiumSession>)> {
        let tab_id = self.active_page_tab_id()?;
        self.session_by_id(tab_id).map(|s| (tab_id, s))
    }

    fn session_by_id(&self, tab_id: u32) -> Option<Arc<ChromiumSession>> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == tab_id)
            .map(|t| Arc::clone(&t.session))
    }

    /// Whether `tab_id` is an open browser tab (not an extension surface).
    fn is_page_tab(&self, tab_id: u32) -> bool {
        self.tabs
            .iter()
            .any(|t| t.tab_id == tab_id && t.kind == TabKind::Tab)
    }

    /// The session of `tab_id` when it is an open extension popup or side panel.
    fn surface_session(&self, tab_id: u32) -> Option<Arc<ChromiumSession>> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == tab_id && surfaces::is_viewer_surface(t.kind))
            .map(|t| Arc::clone(&t.session))
    }

    /// The browser tab extension actions, commands and context menus apply to:
    /// the active entry when it is a tab, otherwise the first tab.
    fn active_page_tab_id(&self) -> Option<u32> {
        self.tabs
            .iter()
            .find(|t| t.tab_id == self.active_tab_id && t.kind == TabKind::Tab)
            .or_else(|| self.tabs.iter().find(|t| t.kind == TabKind::Tab))
            .map(|t| t.tab_id)
    }

    /// Removes `tab_id`; if it was active, activates a neighbouring browser tab.
    fn remove(&mut self, tab_id: u32) -> Option<RemovedTab> {
        let pos = self.tabs.iter().position(|t| t.tab_id == tab_id)?;
        let entry = self.tabs.remove(pos);
        self.devtools_ids.remove(&tab_id);
        if let Some(group_id) = self.tab_to_group.remove(&tab_id)
            && let Some(g) = self.shared_groups.get_mut(&group_id)
        {
            g.tab_ids.retain(|&id| id != tab_id);
            if g.tab_ids.is_empty() {
                self.shared_groups.remove(&group_id);
                self.root_tab_to_group.retain(|_, &mut gid| gid != group_id);
            }
        }
        let was_active = self.active_tab_id == tab_id;
        let mut next_active = None;
        if was_active {
            let next = self
                .tabs
                .iter()
                .skip(pos.min(self.tabs.len()))
                .chain(self.tabs.iter().take(pos))
                .find(|t| t.kind == TabKind::Tab);
            next_active = next.map(|t| (t.tab_id, Arc::clone(&t.session)));
            self.active_tab_id = next_active.as_ref().map_or(0, |(id, _)| *id);
        }
        Some(RemovedTab {
            session: entry.session,
            next_active,
            was_active,
        })
    }

    fn alloc_tab_id(&mut self) -> u32 {
        let id = self.next_tab_id;
        self.next_tab_id += 1;
        id
    }

    fn group_for_tab(&self, tab_id: u32) -> Option<&tab_link::SharedTabGroup> {
        let gid = self.tab_to_group.get(&tab_id)?;
        self.shared_groups.get(gid)
    }

    fn group_for_root_or_tab(&self, root_tab_id: u32) -> Option<&tab_link::SharedTabGroup> {
        let gid = self
            .tab_to_group
            .get(&root_tab_id)
            .or_else(|| self.root_tab_to_group.get(&root_tab_id))?;
        self.shared_groups.get(gid)
    }

    fn ensure_group_for_tab(&mut self, root_tab_id: u32, initial_site: Option<&str>) -> Option<u32> {
        if let Some(&gid) = self
            .tab_to_group
            .get(&root_tab_id)
            .or_else(|| self.root_tab_to_group.get(&root_tab_id))
            && let Some(g) = self.shared_groups.get_mut(&gid)
            && !g.tab_ids.is_empty()
        {
            if let Some(site) = initial_site
                && !site.is_empty()
                && g.allowlist.is_none()
            {
                g.allowlist = Some(tab_link::SharedSiteAllowlist::new(site));
            }
            return Some(gid);
        }
        if !self.is_page_tab(root_tab_id) {
            return None;
        }
        let gid = self.next_group_id;
        self.next_group_id += 1;
        let group = tab_link::SharedTabGroup::new(gid, root_tab_id, initial_site);
        self.shared_groups.insert(gid, group);
        self.tab_to_group.insert(root_tab_id, gid);
        self.root_tab_to_group.insert(root_tab_id, gid);
        Some(gid)
    }

    fn tab_list_message(&self) -> ServerMessage {
        ServerMessage::TabList {
            active_tab_id: self.active_tab_id,
            tabs: self.tabs.iter().map(TabEntry::info).collect(),
        }
    }

    /// The tab list a shared tab-group viewer gets: all live tabs in `group_id`, with
    /// `active_tab_id` set to the viewer's own selected tab.
    fn group_tab_list_message(&self, group_id: u32, active_tab_id: u32) -> ServerMessage {
        let member_ids = self
            .shared_groups
            .get(&group_id)
            .map(|g| g.tab_ids.as_slice())
            .unwrap_or(&[]);
        let tabs = member_ids
            .iter()
            .filter_map(|&tid| self.tabs.iter().find(|t| t.tab_id == tid && t.kind == TabKind::Tab))
            .map(TabEntry::info)
            .collect();
        ServerMessage::TabList {
            active_tab_id,
            tabs,
        }
    }
}

struct SyntheticSubscriber {
    peer_id: u32,
    tx: mpsc::Sender<Vec<u8>>,
    cache: ClientCache,
    last_ack_seq: u64,
}

struct SyntheticRoom {
    producer: SyntheticProducer,
    subscribers: Vec<SyntheticSubscriber>,
    tick_started: bool,
    last_scene_metrics: Option<(f32, f32)>,
}

impl Default for SyntheticRoom {
    fn default() -> Self {
        Self {
            producer: SyntheticProducer::new(1280.0, 800.0, 2.0),
            subscribers: Vec::new(),
            tick_started: false,
            last_scene_metrics: None,
        }
    }
}

impl SyntheticRoom {
    fn tab_list_msg() -> ServerMessage {
        ServerMessage::TabList {
            active_tab_id: 1,
            tabs: vec![TabInfo {
                tab_id: 1,
                kind: TabKind::Tab,
                title: "browsish://demo".to_owned(),
                url: "browsish://demo".to_owned(),
                is_loading: false,
                favicon_url: String::new(),
                extension_id: String::new(),
            }],
        }
    }

    fn send_msgs_to_sub(sub: &mut SyntheticSubscriber, msgs: &[ServerMessage]) -> bool {
        for msg in msgs {
            let patched;
            let effective = if let ServerMessage::SceneFrame {
                frame_seq,
                viewport_w,
                viewport_h,
                dpr,
                clear_color,
                scroll_nodes,
                layers,
                text_caret,
                ..
            } = msg
            {
                patched = ServerMessage::SceneFrame {
                    frame_seq: *frame_seq,
                    ack_input_seq: sub.last_ack_seq,
                    viewport_w: *viewport_w,
                    viewport_h: *viewport_h,
                    dpr: *dpr,
                    clear_color: *clear_color,
                    scroll_nodes: scroll_nodes.clone(),
                    layers: layers.clone(),
                    text_caret: *text_caret,
                };
                &patched
            } else {
                msg
            };
            let bytes = encode_server_message(effective);
            if !sub.cache.should_send(effective, &bytes) {
                continue;
            }
            if sub.tx.try_send(bytes).is_err() && sub.tx.is_closed() {
                return false;
            }
        }
        true
    }

    fn record_scene_metrics(&mut self, msgs: &[ServerMessage]) {
        for msg in msgs {
            if let ServerMessage::SceneFrame {
                viewport_h,
                scroll_nodes,
                ..
            } = msg
            {
                let content_h = bvs_producer_chromium::root_scroll_content_height(scroll_nodes);
                self.last_scene_metrics = Some((
                    *viewport_h,
                    if content_h > 0.0 { content_h } else { *viewport_h },
                ));
            }
        }
    }

    fn attach(&mut self, peer_id: u32, tx: mpsc::Sender<Vec<u8>>) {
        let mut msgs = self.producer.initial_sync();
        self.record_scene_metrics(&msgs);
        msgs.push(Self::tab_list_msg());
        let mut sub = SyntheticSubscriber {
            peer_id,
            tx,
            cache: ClientCache::default(),
            last_ack_seq: 0,
        };
        if Self::send_msgs_to_sub(&mut sub, &msgs) {
            self.subscribers.retain(|s| s.peer_id != peer_id && !s.tx.is_closed());
            self.subscribers.push(sub);
        }
    }

    fn detach(&mut self, peer_id: u32) {
        self.subscribers.retain(|s| s.peer_id != peer_id && !s.tx.is_closed());
    }

    fn broadcast(&mut self, msgs: &[ServerMessage]) {
        if msgs.is_empty() {
            return;
        }
        self.record_scene_metrics(msgs);
        self.subscribers
            .retain_mut(|sub| Self::send_msgs_to_sub(sub, msgs));
    }

    fn note_ack(&mut self, peer_id: u32, seq: u64) {
        if let Some(sub) = self.subscribers.iter_mut().find(|s| s.peer_id == peer_id) {
            sub.last_ack_seq = sub.last_ack_seq.max(seq);
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    backend: ProducerBackend,
    start_url: String,
    tab_pool: Arc<Mutex<TabPool>>,
    downloads: DownloadRegistry,
    meta_notify_tx: mpsc::UnboundedSender<()>,
    open_tab_tx: mpsc::UnboundedSender<(String, bool)>,
    ui_event_tx: mpsc::UnboundedSender<Value>,
    chrome_bridge: Arc<ChromeBridge>,
    tab_list_watch: watch::Sender<u64>,
    image_lanes: Arc<image_lane::ImageLanes>,
    wt_info: Option<WtInfo>,
    activity: Arc<Activity>,
    environment: Arc<Mutex<OwnedEnvironment>>,
    /// The shared headless display of the in-process browser's windows.
    display: Arc<BrowserDisplay>,
    auth_token: Option<String>,
    /// Names this browser start, so tab links name one tab for good (see [`tab_link`]).
    boot_id: String,
    handoff_keypair: Arc<handoff::HandoffKeypair>,
    multiplayer: Arc<multiplayer::MultiplayerHub>,
    collab: Arc<collab::CollabHub>,
    synthetic_room: Arc<Mutex<SyntheticRoom>>,
    devtools: Option<devtools::DevToolsAssets>,
    cdp_debug_port: Option<u16>,
}

impl AppState {
    fn bump_tab_list(&self) {
        self.focus_active_tab();
        let next = self.tab_list_watch.borrow().wrapping_add(1);
        let _ = self.tab_list_watch.send(next);
    }

    /// Gives the active tab input focus when it changes, as a foreground browser window
    /// would; a headless window is otherwise never focused, which pages can see in
    /// `document.hasFocus()`.
    fn focus_active_tab(&self) {
        let session = {
            let mut pool = self.tab_pool.lock().unwrap();
            let active = pool.active_tab_id;
            if active == 0 || pool.focused_tab_id == active {
                return;
            }
            let Some(entry) = pool
                .tabs
                .iter()
                .find(|t| t.tab_id == active && t.kind == TabKind::Tab)
            else {
                return;
            };
            let session = Arc::clone(&entry.session);
            pool.focused_tab_id = active;
            session
        };
        session.bring_to_front();
    }

    fn apply_environment(&self, session: &ChromiumSession) {
        self.environment.lock().unwrap().current().apply_to(session);
    }

    /// Merges a client's environment report (see `OwnedEnvironment::update`) and, when it
    /// takes effect, applies it to every tab. Returns whether it took effect.
    fn update_environment(&self, update: ClientEnvironment, initial: bool) -> bool {
        let current = {
            let mut owned = self.environment.lock().unwrap();
            if !owned.update(update, initial) {
                return false;
            }
            owned.current().clone()
        };
        let sessions: Vec<Arc<ChromiumSession>> = self
            .tab_pool
            .lock()
            .unwrap()
            .tabs
            .iter()
            .map(|t| Arc::clone(&t.session))
            .collect();
        for session in &sessions {
            current.apply_to(session);
        }
        tracing::info!(environment = %current.to_json(), tabs = sessions.len(), "applied client environment");
        true
    }

    /// Sender for tabs a page asks to open (window.open, target=_blank, modifier clicks).
    /// Full Chrome opens those natively and Browsish adopts them as targets, so only the
    /// headless backends emulate them.
    fn page_open_tab_tx(&self) -> Option<mpsc::UnboundedSender<(String, bool)>> {
        if self.chrome_bridge.has_chrome_host() {
            None
        } else {
            Some(self.open_tab_tx.clone())
        }
    }

    fn activate_chrome_tab(&self, tab_id: u32) {
        if tab_id != 0 && self.chrome_bridge.has_chrome_host() {
            self.chrome_bridge.send_fire_and_forget(json!({
                "cmd": "activate_tab",
                "tab_id": tab_id,
            }));
        }
    }

    /// When any open tab last played audio (epoch ms), or 0.
    fn last_audio_ms(&self) -> u64 {
        let pool = self.tab_pool.lock().unwrap();
        pool.tabs
            .iter()
            .map(|t| t.session.last_audio_ms())
            .max()
            .unwrap_or(0)
    }
}

/// Tracks which content-addressed resources a connected client already holds in cache (synthetic mode).
#[derive(Default)]
struct ClientCache {
    fonts: HashSet<u64>,
    images: HashSet<u64>,
    display_lists: HashMap<u64, u64>,
}

impl ClientCache {
    fn should_send(&mut self, msg: &ServerMessage, wire_bytes: &[u8]) -> bool {
        match msg {
            ServerMessage::DefineFont { font_id, .. } => self.fonts.insert(*font_id),
            ServerMessage::DefineImage { image_id, .. } => self.images.insert(*image_id),
            ServerMessage::DefineDisplayList {
                display_list_id, ..
            } => {
                let hash = bvs_proto::content_id(wire_bytes);
                let prev = self.display_lists.insert(*display_list_id, hash);
                prev != Some(hash)
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for id in fonts {
                    self.fonts.remove(id);
                }
                for id in images {
                    self.images.remove(id);
                }
                for id in display_lists {
                    self.display_lists.remove(id);
                }
                true
            }
            _ => true,
        }
    }
}

fn collect_c_args(argc: c_int, argv: *const *const c_char) -> Vec<OsString> {
    let mut args = Vec::with_capacity(argc.max(0) as usize);
    if !argv.is_null() && argc > 0 {
        for i in 0..(argc as usize) {
            let ptr = unsafe { *argv.add(i) };
            if ptr.is_null() {
                break;
            }
            let cstr = unsafe { CStr::from_ptr(ptr) };
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                args.push(OsString::from(std::ffi::OsStr::from_bytes(cstr.to_bytes())));
            }
            #[cfg(not(unix))]
            {
                args.push(OsString::from(cstr.to_string_lossy().into_owned()));
            }
        }
    }
    if args.is_empty() {
        args.push(OsString::from("browsish"));
    }
    args
}

/// Runs the browsish server CLI synchronously (standalone binary or `--synthetic` / `--chromium-bin`).
pub fn run_from_args<I, T>(args: I, default_self_chromium: bool) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let args = match Args::try_parse_from(args) {
        Ok(a) => a,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            return code;
        }
    };

    init_tracing();

    let chromium_bin = if args.synthetic {
        None
    } else if let Some(bin) = args.chromium_bin.clone() {
        Some(bin)
    } else if default_self_chromium {
        match std::env::current_exe() {
            Ok(bin) => Some(bin),
            Err(err) => {
                tracing::error!(%err, "failed to resolve current_exe");
                return 1;
            }
        }
    } else {
        None
    };
    let backend = match chromium_bin {
        Some(bin) => {
            // Tells a Browsish binary to run as Chromium alone; any other Chromium ignores it.
            let mut extra_args = vec!["--browsish-chromium".to_owned()];
            if let Some(dir) = &args.user_data_dir {
                extra_args.push(format!("--user-data-dir={}", dir.display()));
            }
            ProducerBackend::ExternalChromium(ChromiumLaunch { bin, extra_args })
        }
        None => ProducerBackend::Synthetic,
    };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");

    let rc = rt.block_on(run_server(args, backend, true));
    // Cancel any remaining in-flight tasks (e.g. an in-progress Chromium spawn) so their
    // `kill_on_drop` children are terminated before the process exits.
    rt.shutdown_timeout(Duration::from_secs(2));
    rc
}

/// C-ABI entrypoint invoked by Chromium's browser process (`browsish_main.cc`)
/// after `HeadlessBrowser` initializes. Starts the Axum/Tokio server on a
/// background thread backed by in-process `HeadlessWebContents` + Mojo `BrowsishBvsSink`.
///
/// # Safety
/// `argv` must contain `argc` valid NUL-terminated strings and `host` must be valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_start(
    argc: c_int,
    argv: *const *const c_char,
    host: *const BrowsishHostCallbacks,
) -> c_int {
    if host.is_null() {
        return 1;
    }
    let host = unsafe { *host };
    let args_vec = collect_c_args(argc, argv);
    let args = match Args::try_parse_from(args_vec) {
        Ok(a) => a,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            return code as c_int;
        }
    };

    init_tracing();

    let backend = ProducerBackend::InProcess(host);
    let spawn_res = std::thread::Builder::new()
        .name("browsish-server".to_owned())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("failed to build tokio runtime");
            let rc = rt.block_on(run_server(args, backend, false));
            if rc != 0 {
                (host.shutdown_browser)();
            }
        });

    match spawn_res {
        Ok(_) => 0,
        Err(err) => {
            tracing::error!(%err, "failed to spawn browsish-server thread");
            1
        }
    }
}

/// Called on Chromium's browser UI thread when a sandboxed renderer sends a BVS
/// v1 envelope over Mojo for `tab_id`. Non-blocking.
///
/// # Safety
/// `data` must be valid for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_on_bvs_envelope(
    tab_id: u64,
    conn_id: u64,
    data: *const u8,
    len: usize,
) {
    if data.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { std::slice::from_raw_parts(data, len) };
    let handle = inproc_tab_handles().lock().unwrap().get(&tab_id).cloned();
    if let Some(handle) = handle {
        handle.push_bvs_envelope(conn_id, slice);
    }
}

/// Called on Chromium's browser UI thread when in-process `DevToolsAgentHost`
/// delivers a JSON-RPC response or event for `tab_id`. Non-blocking.
///
/// # Safety
/// `json` must be valid UTF-8 bytes of length `len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_on_cdp_message(
    tab_id: u64,
    json: *const c_char,
    len: usize,
) {
    if json.is_null() || len == 0 {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(json.cast::<u8>(), len) };
    let Ok(txt) = std::str::from_utf8(bytes) else {
        return;
    };
    let handle = inproc_tab_handles().lock().unwrap().get(&tab_id).cloned();
    if let Some(handle) = handle {
        handle.push_cdp_message(txt);
    }
}

/// Called when Chromium closes a tab externally (e.g. `window.close()`).
#[unsafe(no_mangle)]
pub extern "C" fn browsish_inproc_on_tab_closed(tab_id: u64) {
    inproc_tab_handles().lock().unwrap().remove(&tab_id);
    if let Some(tx) = inproc_tab_closed_sink().lock().unwrap().as_ref() {
        let _ = tx.send(tab_id);
    }
}

/// Called by Chromium's `BrowsishChromeHost` with a JSON event or command reply
/// (prompts, notifications, permissions, extensions).
///
/// # Safety
/// `json` must point to `len` valid bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_inproc_on_host_event(json: *const c_char, len: usize) {
    if json.is_null() || len == 0 {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(json as *const u8, len) };
    let Ok(txt) = std::str::from_utf8(bytes) else {
        return;
    };
    if let Some(tx) = inproc_host_event_sink().lock().unwrap().as_ref() {
        let _ = tx.send(txt.to_owned());
    }
}

/// Standalone busybox C-ABI entrypoint (used for `--help`, `--synthetic`, `--chromium-bin`).
///
/// # Safety
/// `argv` must point to `argc` valid NUL-terminated C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn browsish_server_main(argc: c_int, argv: *const *const c_char) -> c_int {
    let args = collect_c_args(argc, argv);
    run_from_args(args, true) as c_int
}

fn init_tracing() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();
}

async fn shutdown_signal() -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => Some(s),
            Err(err) => {
                tracing::warn!(%err, "failed to install SIGTERM handler");
                None
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "SIGINT",
            _ = async {
                match sigterm.as_mut() {
                    Some(s) => {
                        s.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            } => "SIGTERM",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "SIGINT"
    }
}

async fn run_server(args: Args, backend: ProducerBackend, handle_signals: bool) -> i32 {
    let (meta_notify_tx, mut meta_notify_rx) = mpsc::unbounded_channel::<()>();
    let (open_tab_tx, mut open_tab_rx) = mpsc::unbounded_channel::<(String, bool)>();
    let (tab_list_watch, _) = watch::channel(0u64);
    let mut bg_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    let wt_listener = if let Some(wt_addr) = args.wt_listen {
        match wt::bind_webtransport(wt_addr, args.wt_cert, args.wt_key, &args.wt_sans).await {
            Ok(listener) => Some(listener),
            Err(err) => {
                tracing::error!(%wt_addr, %err, "failed to bind WebTransport endpoint");
                return 1;
            }
        }
    } else {
        None
    };

    let send_host_cmd = match &backend {
        ProducerBackend::InProcess(host) => host.send_host_cmd,
        _ => None,
    };
    let chrome_bridge = ChromeBridge::new(send_host_cmd, args.user_data_dir.clone());

    let (host_ev_tx, mut host_ev_rx) = mpsc::unbounded_channel::<String>();
    *inproc_host_event_sink().lock().unwrap() = Some(host_ev_tx);
    let host_ev_bridge = Arc::clone(&chrome_bridge);
    bg_tasks.push(tokio::spawn(async move {
        while let Some(raw) = host_ev_rx.recv().await {
            host_ev_bridge.ingest_host_json(&raw);
        }
    }));

    let (ui_event_tx, mut ui_event_rx) = mpsc::unbounded_channel::<Value>();
    let ui_ev_bridge = Arc::clone(&chrome_bridge);
    bg_tasks.push(tokio::spawn(async move {
        while let Some(ev) = ui_event_rx.recv().await {
            ui_ev_bridge.ingest_ui_event(ev);
        }
    }));

    let devtools_assets =
        devtools::DevToolsAssets::discover(args.devtools_dir.as_deref(), args.client_dir.as_deref());
    if let Some(assets) = &devtools_assets {
        tracing::info!(
            path = %assets.root.display(),
            rev = assets.rev.as_deref().unwrap_or("unknown"),
            "serving on-demand Chrome DevTools frontend at /devtools/"
        );
    }
    let cdp_debug_port = devtools::detect_remote_debugging_port(chrome_bridge.has_chrome_host());

    let state = Arc::new(AppState {
        backend,
        start_url: args.start_url,
        tab_pool: Arc::new(Mutex::new(TabPool::default())),
        downloads: Arc::new(DownloadStore::new()),
        meta_notify_tx,
        open_tab_tx,
        ui_event_tx,
        chrome_bridge,
        tab_list_watch,
        image_lanes: Arc::default(),
        wt_info: wt_listener.as_ref().map(|l| l.info.clone()),
        activity: Arc::new(Activity::new()),
        environment: Arc::new(Mutex::new(OwnedEnvironment::default())),
        display: BrowserDisplay::new(),
        auth_token: args
            .auth_token
            .or_else(|| std::env::var("BROWSISH_AUTH_TOKEN").ok())
            .filter(|t| !t.is_empty()),
        boot_id: tab_link::new_boot_id(),
        handoff_keypair: Arc::new(handoff::HandoffKeypair::generate()),
        multiplayer: Arc::new(multiplayer::MultiplayerHub::new()),
        collab: Arc::new(collab::CollabHub::new()),
        synthetic_room: Arc::new(Mutex::new(SyntheticRoom::default())),
        devtools: devtools_assets,
        cdp_debug_port,
    });

    // Forward tab metadata changes to connected clients, and reset multiplayer independent
    // scroll height whenever a tab navigates to a new document (including link clicks & SPAs).
    let meta_state = Arc::clone(&state);
    bg_tasks.push(tokio::spawn(async move {
        let mut last_tab_urls: HashMap<u32, String> = HashMap::new();
        while meta_notify_rx.recv().await.is_some() {
            while meta_notify_rx.try_recv().is_ok() {}
            let snapshot: Vec<(u32, Arc<ChromiumSession>, String)> = {
                let pool = meta_state.tab_pool.lock().unwrap();
                pool.tabs
                    .iter()
                    .filter(|t| t.kind == TabKind::Tab)
                    .map(|t| {
                        let url = t.session.meta_snapshot().url;
                        let base_url = url.split('#').next().unwrap_or("").to_owned();
                        (t.tab_id, Arc::clone(&t.session), base_url)
                    })
                    .collect()
            };
            let live_ids: HashSet<u32> = snapshot.iter().map(|(id, _, _)| *id).collect();
            last_tab_urls.retain(|id, _| live_ids.contains(id));
            for (tid, session, base_url) in snapshot {
                if base_url.is_empty() {
                    continue;
                }
                let navigated = match last_tab_urls.get(&tid) {
                    Some(prev) if prev != &base_url => true,
                    _ => false,
                };
                last_tab_urls.insert(tid, base_url);
                if navigated
                    && let Some(envelope) = meta_state.multiplayer.reset_tab_scroll(Some(tid))
                {
                    meta_state.tab_pool.lock().unwrap().last_viewport = envelope;
                    session.handle_client_message(ClientMessage::ViewportResize {
                        viewport_w: envelope.0,
                        viewport_h: envelope.1,
                        dpr: envelope.2,
                    });
                }
            }
            tab_link::reconcile_group_prompts(&meta_state);
            let next = meta_state.tab_list_watch.borrow().wrapping_add(1);
            let _ = meta_state.tab_list_watch.send(next);
        }
    }));

    // Clean up tabs closed externally by Chromium (e.g. window.close() or renderer crash).
    let (tab_closed_tx, mut tab_closed_rx) = mpsc::unbounded_channel::<u64>();
    *inproc_tab_closed_sink().lock().unwrap() = Some(tab_closed_tx);
    let tab_closed_state = Arc::clone(&state);
    bg_tasks.push(tokio::spawn(async move {
        while let Some(raw_id) = tab_closed_rx.recv().await {
            let id = raw_id as u32;
            let removed = {
                let mut pool = tab_closed_state.tab_pool.lock().unwrap();
                let removed = pool.remove(id);
                if removed.is_none() && targets::is_chrome_created(id) {
                    // Adoption may still be awaiting Chrome's attach reply.
                    pool.closed_before_adoption.insert(id);
                }
                removed
            };
            if let Some(removed) = removed {
                tab_closed_state.collab.remove_tab(id);
                let next_active_id = removed.next_active.as_ref().map_or(0, |(id, _)| *id);
                tracing::info!(tab_id = id, next_active_id, "removed externally closed tab from pool");
                if removed.was_active {
                    tab_closed_state.activate_chrome_tab(next_active_id);
                }
                tab_link::reconcile_group_prompts(&tab_closed_state);
                tab_link::emit_tab_groups_event(&tab_closed_state);
                tab_closed_state.bump_tab_list();
                let session = removed.session;
                tokio::spawn(async move {
                    session.shutdown().await;
                });
            }
        }
    }));

    // Adopt tabs, popups, side panels and offscreen documents that Chrome creates itself,
    // and show the favicons the browser downloads.
    let (tab_event_tx, mut tab_event_rx) = mpsc::unbounded_channel::<Value>();
    state.chrome_bridge.set_tab_event_sink(tab_event_tx);
    let tab_event_state = Arc::clone(&state);
    bg_tasks.push(tokio::spawn(async move {
        while let Some(event) = tab_event_rx.recv().await {
            targets::handle_tab_event(&tab_event_state, &event).await;
        }
    }));

    // Handle Cmd+Click / middle-click / target=_blank / window.open() tab requests from Chromium tabs.
    let open_tab_state = Arc::clone(&state);
    bg_tasks.push(tokio::spawn(async move {
        while let Some((raw_url, activate)) = open_tab_rx.recv().await {
            let target_url = normalize_url(&raw_url);
            let vp = open_tab_state.tab_pool.lock().unwrap().last_viewport;
            match open_tab_session(&open_tab_state, &target_url, vp.0, vp.1, vp.2).await {
                Ok((tab_id, session)) => {
                    let pushed = {
                        let mut pool = open_tab_state.tab_pool.lock().unwrap();
                        if pool.shutting_down {
                            false
                        } else {
                            pool.tabs.push(TabEntry::tab(tab_id, Arc::clone(&session)));
                            if activate || pool.active_tab_id == 0 {
                                pool.active_tab_id = tab_id;
                            }
                            true
                        }
                    };
                    if !pushed {
                        session.shutdown().await;
                        break;
                    }
                    tracing::info!(tab_id, %target_url, activate, "opened tab from page link/window.open");
                    open_tab_state.bump_tab_list();
                }
                Err(err) => {
                    tracing::warn!(%target_url, %err, "failed to open tab from page request");
                }
            }
        }
    }));

    if let Some(listener) = wt_listener {
        let wt_state = Arc::clone(&state);
        bg_tasks.push(tokio::spawn(async move {
            wt::serve_webtransport(listener, wt_state).await;
        }));
    }

    match &state.backend {
        ProducerBackend::InProcess(_) => {
            tracing::info!(
                start_url = %state.start_url,
                "producer mode: in-process Chromium (sandboxed Mojo BVS + in-process DevTools, persistent multi-tab)"
            );
        }
        ProducerBackend::ExternalChromium(launch) => {
            tracing::info!(
                bin = %launch.bin.display(),
                self_exec = !launch.extra_args.is_empty(),
                start_url = %state.start_url,
                "producer mode: external patched Chromium (persistent multi-tab)"
            );
        }
        ProducerBackend::Synthetic => {
            tracing::info!("producer mode: synthetic BVS producer");
        }
    }

    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/api/activity", get(activity_handler))
        .route("/api/capabilities", get(capabilities_handler))
        .route(
            "/api/environment",
            get(get_environment_handler).post(set_environment_handler),
        )
        .route("/api/viewport", post(set_viewport_handler))
        .route("/ws", get(ws_handler))
        .route("/ws/surface", get(surface_ws_handler))
        .route("/media-stream", get(media_stream_handler))
        .route("/image-stream", get(image_stream_handler))
        .route("/api/events", get(events_ws_handler))
        .route("/api/wt-info", get(wt_info_handler))
        .route("/api/upload", post(upload_files_handler))
        .route("/api/downloads", get(list_downloads_handler))
        .route("/api/downloads/{id}", get(download_file_handler))
        .route("/api/tabs", get(list_tabs).post(create_tab))
        .route("/api/tabs/{id}", delete(delete_tab))
        .route(
            "/api/tab-groups",
            get(tab_link::list_tab_groups_handler).post(tab_link::ensure_tab_group_handler),
        )
        .route(
            "/api/tab-groups/{group_id}/destination",
            post(tab_link::decide_destination_handler),
        )
        .route(
            "/api/tab-groups/{group_id}/tabs",
            post(tab_link::add_group_tab_handler),
        )
        .route(
            "/api/tab-groups/{group_id}/tabs/{tab_id}",
            delete(tab_link::remove_group_tab_handler),
        )
        .route("/api/tabs/{id}/emulation", post(tab_emulation_handler))
        .route("/api/tabs/{id}/reference.png", get(tab_reference_png))
        .route("/api/reference.png", get(latest_reference_png))
        .route("/api/sessions/{id}/reference.png", get(session_reference_png))
        .route("/api/cdp/json", get(cdp_json_list))
        .route("/api/cdp/json/list", get(cdp_json_list))
        .route("/api/cdp/json/version", get(cdp_json_version))
        .route("/api/cdp", get(active_tab_cdp_ws))
        .route("/api/tabs/{id}/cdp", get(tab_cdp_ws))
        .route("/api/archive.mhtml", get(active_tab_archive_mhtml))
        .route("/api/tabs/{id}/archive.mhtml", get(tab_archive_mhtml))
        .route("/api/fonts", get(active_tab_fonts))
        .route("/api/tabs/{id}/fonts", get(tab_fonts))
        .route("/api/prompts", get(list_prompts_handler))
        .route("/api/prompts/{id}/resolve", post(resolve_prompt_handler))
        .route(
            "/api/notifications",
            get(list_notifications_handler).delete(clear_notifications_handler),
        )
        .route("/api/notifications/read-all", post(read_all_notifications_handler))
        .route("/api/notifications/test", post(test_notification_handler))
        .route("/api/notifications/{id}/click", post(click_notification_handler))
        .route("/api/notifications/{id}/dismiss", post(dismiss_notification_handler))
        .route(
            "/api/permissions",
            get(list_permissions_handler).put(set_permission_handler),
        )
        .route("/api/handoff/pubkey", get(handoff::pubkey_handler))
        .route("/api/handoff/session", post(handoff::session_handler))
        .merge(extensions_api::routes())
        .merge(collab_api::routes())
        .merge(reference_frames_api::routes())
        .merge(devtools::routes())
        .with_state(Arc::clone(&state))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            input_activity_middleware,
        ))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            tab_link::guard_middleware,
        ))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            origin_and_auth_middleware,
        ))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024));

    if let Some(dir) = &args.client_dir {
        tracing::info!(path = %dir.display(), "serving web client assets from disk");
        app = app.fallback_service(ServeDir::new(dir));
    } else if !embedded_client::EMBEDDED_CLIENT.is_empty() {
        tracing::info!(
            files = embedded_client::EMBEDDED_CLIENT.len(),
            "serving embedded web client assets"
        );
        app = app.fallback(serve_embedded_client);
    } else {
        tracing::warn!(
            "no --client-dir specified and no embedded client/dist assets compiled in"
        );
    }

    let listener = match tokio::net::TcpListener::bind(args.listen).await {
        Ok(l) => l,
        Err(err) => {
            tracing::error!(addr = %args.listen, %err, "failed to bind listen address");
            return 1;
        }
    };
    tracing::info!(addr = %args.listen, "browsish-server listening");

    let serve_result = if handle_signals {
        tokio::select! {
            res = axum::serve(listener, app) => Some(res),
            sig = shutdown_signal() => {
                tracing::info!(signal = sig, "received shutdown signal; tearing down browsish-server");
                None
            }
        }
    } else {
        Some(axum::serve(listener, app).await)
    };

    for task in bg_tasks {
        task.abort();
    }
    let sessions = state.tab_pool.lock().unwrap().drain_for_shutdown();
    if !sessions.is_empty() {
        tracing::info!(tabs = sessions.len(), "shutting down Chromium tab sessions");
        futures_util::future::join_all(sessions.iter().map(|s| s.shutdown())).await;
    }

    if let Some(Err(err)) = serve_result {
        tracing::error!(%err, "server error");
        return 1;
    }
    0
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn normalize_authority(raw: &str, default_port: Option<&str>) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if let Some(port) = default_port
        && let Some(stripped) = trimmed.strip_suffix(&format!(":{port}"))
        && !stripped.contains(']')
        && !stripped.contains(':')
    {
        return stripped.to_owned();
    }
    trimmed
}

fn extract_origin_authority(origin: &str) -> Option<(String, Option<&'static str>)> {
    let trimmed = origin.trim();
    let (rest, default_port) = if let Some(r) = trimmed.strip_prefix("https://") {
        (r, Some("443"))
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (r, Some("80"))
    } else {
        return None;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    Some((normalize_authority(authority, default_port), default_port))
}

fn authority_hostname(authority: &str) -> &str {
    let trimmed = authority.trim();
    if let Some(bracketed) = trimmed.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or(trimmed)
    } else {
        trimmed.split(':').next().unwrap_or(trimmed)
    }
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            return Some(v);
        }
    }
    None
}

fn check_bearer_or_query_token(
    expected: &str,
    auth_header: Option<&str>,
    query: Option<&str>,
) -> bool {
    if let Some(auth) = auth_header
        && let Some(token) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer "))
        && constant_time_eq(token.trim().as_bytes(), expected.as_bytes())
    {
        return true;
    }
    if let Some(q) = query
        && let Some(token) = query_param(q, "token")
        && constant_time_eq(token.as_bytes(), expected.as_bytes())
    {
        return true;
    }
    false
}

pub(crate) fn check_wt_origin_and_auth(
    state: &AppState,
    origin: Option<&str>,
    authority: &str,
    path: &str,
    auth_header: Option<&str>,
) -> Result<(), &'static str> {
    if let Some(expected) = state.auth_token.as_deref() {
        let query = path.split_once('?').map(|(_, q)| q);
        if !check_bearer_or_query_token(expected, auth_header, query) {
            return Err("unauthorized WebTransport session");
        }
    }
    if let Some(orig) = origin {
        let Some((orig_auth, _)) = extract_origin_authority(orig) else {
            return Err("invalid WebTransport origin");
        };
        let orig_host = authority_hostname(&orig_auth);
        let lower_authority = authority.to_ascii_lowercase();
        let target_host = authority_hostname(&lower_authority);
        if orig_host != target_host {
            return Err("cross-origin WebTransport session rejected");
        }
    }
    Ok(())
}

/// Requests that change the browser are someone (or an agent) using it, for the idle policy
/// (activity.rs). Reads are not, nor what a viewer sends on its own as it connects: its
/// environment (color scheme, timezone).
async fn input_activity_middleware(
    State(state): State<Arc<AppState>>,
    req: AxumRequest,
    next: Next,
) -> axum::response::Response {
    if is_user_input_request(req.method(), req.uri().path()) {
        state.activity.record_input();
    }
    next.run(req).await
}

fn is_user_input_request(method: &Method, path: &str) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
        && path.starts_with("/api/")
        && path != "/api/environment"
}

async fn origin_and_auth_middleware(
    State(state): State<Arc<AppState>>,
    req: AxumRequest,
    next: Next,
) -> axum::response::Response {
    let path = req.uri().path();
    if path == "/healthz" {
        return next.run(req).await;
    }

    let headers = req.headers();

    if let Some(expected) = state.auth_token.as_deref() {
        let auth_hdr = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        if !check_bearer_or_query_token(expected, auth_hdr, req.uri().query()) {
            return (StatusCode::UNAUTHORIZED, "unauthorized\n").into_response();
        }
    }

    if let Some(origin_raw) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let Some((origin_auth, default_port)) = extract_origin_authority(origin_raw) else {
            return (StatusCode::FORBIDDEN, "invalid origin\n").into_response();
        };
        let host_raw = headers
            .get("x-forwarded-host")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| headers.get(header::HOST).and_then(|v| v.to_str().ok()));
        let Some(host_raw) = host_raw else {
            return (StatusCode::FORBIDDEN, "missing host\n").into_response();
        };
        let expected_auth = normalize_authority(host_raw, default_port);
        if origin_auth != expected_auth {
            tracing::warn!(%origin_raw, %host_raw, %path, "rejected cross-origin request");
            return (StatusCode::FORBIDDEN, "cross-origin request rejected\n").into_response();
        }
    }

    if (path.starts_with("/api/")
        || path == "/ws"
        || path == "/media-stream"
        || path == "/image-stream"
        || path == "/devtools"
        || path.starts_with("/devtools/"))
        && headers
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("cross-site"))
    {
        tracing::warn!(%path, "rejected cross-site fetch to API/WS");
        return (StatusCode::FORBIDDEN, "cross-site request rejected\n").into_response();
    }

    next.run(req).await
}

async fn activity_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let body = state.activity.report(state.last_audio_ms());
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

fn json_resp(status: StatusCode, body: Value) -> axum::response::Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

async fn capabilities_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let full_chrome = state.chrome_bridge.has_chrome_host();
    let pending_prompts = state.chrome_bridge.prompts.lock().unwrap().pending_count();
    let unread_notifications = state.chrome_bridge.notifications.lock().unwrap().unread_count();
    let environment = state.environment.lock().unwrap().current().to_json();
    json_resp(
        StatusCode::OK,
        json!({
            "full_chrome": full_chrome,
            "extensions": full_chrome,
            "permissions": full_chrome,
            "notifications": true,
            "prompts": true,
            "chrome_urls": full_chrome,
            "pending_prompts": pending_prompts,
            "unread_notifications": unread_notifications,
            "environment": environment,
            "multiplayer": true,
            "max_seats": bvs_proto::MAX_MULTIPLAYER_SEATS,
            "active_seats": state.multiplayer.active_seat_count(),
            "devtools": state.devtools.is_some(),
            "devtools_rev": state.devtools.as_ref().and_then(|d| d.rev.as_deref()),
        }),
    )
}

async fn get_environment_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let environment = state.environment.lock().unwrap().current().to_json();
    json_resp(StatusCode::OK, environment)
}

/// A read/write client reports its color scheme and timezone: on connect with
/// `initial: true` (claiming the environment if nobody has), then as they change.
async fn set_environment_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let update = match ClientEnvironment::from_json(&parsed) {
        Ok(update) => update,
        Err(error) => return json_resp(StatusCode::BAD_REQUEST, json!({ "error": error })),
    };
    let initial = parsed
        .get("initial")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let applied = state.update_environment(update, initial);
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "applied": applied,
            "environment": state.environment.lock().unwrap().current().to_json(),
        }),
    )
}

async fn set_viewport_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let Some(width) = parsed.get("width").and_then(Value::as_f64) else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "missing numeric width" }),
        );
    };
    let Some(height) = parsed.get("height").and_then(Value::as_f64) else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "missing numeric height" }),
        );
    };
    let dpr = parsed
        .get("dpr")
        .and_then(Value::as_f64)
        .unwrap_or(1.0)
        .clamp(0.5, 4.0) as f32;
    let w = (width as f32).clamp(200.0, 7680.0);
    let h = (height as f32).clamp(120.0, multiplayer::MAX_VIRTUAL_VIEWPORT_H);

    // "Resize to this device" also makes this device the environment's owner.
    let environment = ClientEnvironment::from_json(&parsed).unwrap_or_default();
    state.update_environment(environment, false);

    state.multiplayer.set_fallback_viewport(w, h, dpr);
    let sessions: Vec<Arc<ChromiumSession>> = {
        let mut pool = state.tab_pool.lock().unwrap();
        pool.last_viewport = (w, h, dpr);
        pool.tabs.iter().map(|t| Arc::clone(&t.session)).collect()
    };

    for s in &sessions {
        s.set_viewport(w, h);
    }

    tracing::info!(
        width = w,
        height = h,
        dpr,
        tabs = sessions.len(),
        "resized remote Chrome window to current device"
    );

    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "width": w.round() as u32,
            "height": h.round() as u32,
            "dpr": dpr,
            "environment": state.environment.lock().unwrap().current().to_json(),
            "tabs_updated": sessions.len(),
        }),
    )
}

async fn events_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_events_ws_socket(socket, state))
}

async fn handle_events_ws_socket(socket: WebSocket, state: Arc<AppState>) {
    let mut rx = state.chrome_bridge.subscribe();
    let (mut ws_tx, mut ws_rx) = socket.split();

    // Send initial snapshot of pending prompts + unread notifications on connect.
    let snapshot = {
        let prompts: Vec<Value> = state
            .chrome_bridge
            .prompts
            .lock()
            .unwrap()
            .list(Some("pending"), None)
            .into_iter()
            .map(|p| p.to_json())
            .collect();
        let notif_store = state.chrome_bridge.notifications.lock().unwrap();
        let notifications: Vec<Value> = notif_store
            .list()
            .into_iter()
            .take(50)
            .map(|n| n.to_json())
            .collect();
        let unread_count = notif_store.unread_count();
        json!({
            "type": "events.snapshot",
            "full_chrome": state.chrome_bridge.has_chrome_host(),
            "prompts": prompts,
            "notifications": notifications,
            "unread_count": unread_count,
            "tab_groups": tab_link::shared_groups_json(&state),
        })
    };
    if ws_tx
        .send(Message::Text(snapshot.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Ok(val) => {
                        if ws_tx.send(Message::Text(val.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_tx.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

async fn tab_emulation_handler(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let mobile = parsed
        .get("mobile")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let user_agent = parsed.get("user_agent").and_then(Value::as_str);
    let session = {
        let pool = state.tab_pool.lock().unwrap();
        if id == 0 {
            pool.active_session().map(|(_, s)| s)
        } else {
            pool.session_by_id(id)
        }
    };
    let Some(session) = session else {
        return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not found" }));
    };
    match session.set_emulation_mode(mobile, user_agent).await {
        Ok(()) => json_resp(
            StatusCode::OK,
            json!({ "ok": true, "mobile": session.is_mobile_emulation() }),
        ),
        Err(err) => json_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": err.to_string() }),
        ),
    }
}

async fn list_prompts_handler(
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let state_filter = params.get("state").map(String::as_str);
    let kind_filter = params.get("kind").map(String::as_str);
    let store = state.chrome_bridge.prompts.lock().unwrap();
    let prompts: Vec<Value> = store
        .list(state_filter, kind_filter)
        .into_iter()
        .map(|p| p.to_json())
        .collect();
    let pending_count = store.pending_count();
    json_resp(
        StatusCode::OK,
        json!({
            "prompts": prompts,
            "pending_count": pending_count,
        }),
    )
}

async fn resolve_prompt_handler(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }));
    };
    let action = parsed
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("dismiss");
    let decided_by = parsed
        .get("decided_by")
        .and_then(Value::as_str)
        .unwrap_or("api");
    let prompt_text = parsed.get("prompt_text").and_then(Value::as_str);

    let Some(existing) = state.chrome_bridge.prompts.lock().unwrap().get(&id) else {
        return json_resp(StatusCode::NOT_FOUND, json!({ "error": "prompt not found" }));
    };
    if existing.state != "pending" {
        return json_resp(
            StatusCode::CONFLICT,
            json!({ "error": "prompt already resolved", "prompt": existing.to_json() }),
        );
    }

    let resolved_state = match action {
        "accept" | "accept_once" => "accepted",
        "deny" => "denied",
        _ => "dismissed",
    };

    match existing.kind.as_str() {
        "permission" | "extension_install" => {
            if let Err(err) = state
                .chrome_bridge
                .call_host(json!({
                    "cmd": "resolve_prompt",
                    "prompt_id": id,
                    "action": action,
                    "decided_by": decided_by,
                }))
                .await
            {
                return json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err }));
            }
        }
        "javascript_dialog" => {
            let accept = matches!(action, "accept" | "accept_once");
            let session = {
                let pool = state.tab_pool.lock().unwrap();
                existing
                    .tab_id
                    .and_then(|tid| pool.session_by_id(tid))
                    .or_else(|| pool.active_session().map(|(_, s)| s))
            };
            let Some(session) = session else {
                return json_resp(
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({ "error": "tab session not available" }),
                );
            };
            if let Err(err) = session.handle_javascript_dialog(accept, prompt_text).await {
                return json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err.to_string() }));
            }
        }
        _ => {}
    }

    let updated = state.chrome_bridge.prompts.lock().unwrap().resolve(
        &id,
        resolved_state,
        decided_by,
        Some(json!({
            "action": action,
            "prompt_text": prompt_text,
        })),
    );
    if let Some(rec) = updated {
        state.chrome_bridge.emit_event(json!({
            "type": "prompt.resolved",
            "prompt": rec.to_json(),
        }));
        json_resp(StatusCode::OK, json!({ "ok": true, "prompt": rec.to_json() }))
    } else {
        json_resp(StatusCode::NOT_FOUND, json!({ "error": "prompt disappeared" }))
    }
}

async fn list_notifications_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let store = state.chrome_bridge.notifications.lock().unwrap();
    let notifications: Vec<Value> = store.list().into_iter().map(|n| n.to_json()).collect();
    let unread_count = store.unread_count();
    json_resp(
        StatusCode::OK,
        json!({
            "notifications": notifications,
            "unread_count": unread_count,
        }),
    )
}

async fn clear_notifications_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let removed = state.chrome_bridge.notifications.lock().unwrap().clear_closed();
    let unread_count = state.chrome_bridge.notifications.lock().unwrap().unread_count();
    state.chrome_bridge.emit_event(json!({
        "type": "notifications.cleared",
        "removed": removed,
        "unread_count": unread_count,
    }));
    json_resp(StatusCode::OK, json!({ "ok": true, "removed": removed }))
}

async fn read_all_notifications_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let marked = state.chrome_bridge.notifications.lock().unwrap().mark_all_read();
    state.chrome_bridge.emit_event(json!({
        "type": "notifications.read_all",
        "unread_count": 0,
    }));
    json_resp(StatusCode::OK, json!({ "ok": true, "marked": marked }))
}

async fn test_notification_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let title = parsed
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Browsish Notification")
        .to_owned();
    let msg_body = parsed
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("Notifications and push alerts are working.")
        .to_owned();
    let origin = parsed
        .get("origin")
        .and_then(Value::as_str)
        .unwrap_or("browsish://system")
        .to_owned();
    let rec = state
        .chrome_bridge
        .record_synthetic_notification(title, msg_body, origin);
    json_resp(StatusCode::OK, json!({ "ok": true, "notification": rec.to_json() }))
}

async fn click_notification_handler(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    // Synthetic notifications (POST /api/notifications/test) exist only in Browsish.
    if state.chrome_bridge.has_chrome_host() && !chrome_api::is_synthetic_notification_id(&id) {
        let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
        let mut cmd = json!({
            "cmd": "notification_action",
            "id": id,
            "action": "click",
        });
        if let Some(button) = parsed.get("button_index").and_then(Value::as_u64) {
            cmd["button_index"] = json!(button);
        }
        if let Err(err) = state.chrome_bridge.call_host(cmd).await {
            return json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err }));
        }
    }
    let updated = state
        .chrome_bridge
        .notifications
        .lock()
        .unwrap()
        .mark_state(&id, "clicked", true);
    let unread = state.chrome_bridge.notifications.lock().unwrap().unread_count();
    if let Some(rec) = updated {
        state.chrome_bridge.emit_event(json!({
            "type": "notification.updated",
            "notification": rec.to_json(),
            "unread_count": unread,
        }));
        json_resp(StatusCode::OK, json!({ "ok": true, "notification": rec.to_json() }))
    } else {
        json_resp(StatusCode::NOT_FOUND, json!({ "error": "notification not found" }))
    }
}

async fn dismiss_notification_handler(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    if state.chrome_bridge.has_chrome_host() {
        let _ = state
            .chrome_bridge
            .call_host(json!({
                "cmd": "notification_action",
                "id": id,
                "action": "dismiss",
            }))
            .await;
    }
    let updated = state
        .chrome_bridge
        .notifications
        .lock()
        .unwrap()
        .mark_state(&id, "dismissed", true);
    let unread = state.chrome_bridge.notifications.lock().unwrap().unread_count();
    if let Some(rec) = updated {
        state.chrome_bridge.emit_event(json!({
            "type": "notification.updated",
            "notification": rec.to_json(),
            "unread_count": unread,
        }));
        json_resp(StatusCode::OK, json!({ "ok": true, "notification": rec.to_json() }))
    } else {
        json_resp(StatusCode::NOT_FOUND, json!({ "error": "notification not found" }))
    }
}

async fn list_permissions_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if !state.chrome_bridge.has_chrome_host() {
        return json_resp(
            StatusCode::OK,
            json!({ "permissions": [], "full_chrome": false }),
        );
    }
    match state
        .chrome_bridge
        .call_host(json!({ "cmd": "list_permissions" }))
        .await
    {
        Ok(reply) => json_resp(StatusCode::OK, reply),
        Err(err) => json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err })),
    }
}

async fn set_permission_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }));
    };
    let origin = parsed.get("origin").and_then(Value::as_str).unwrap_or("");
    let permission = parsed
        .get("permission")
        .and_then(Value::as_str)
        .unwrap_or("");
    let setting = parsed
        .get("setting")
        .and_then(Value::as_str)
        .unwrap_or("default");
    if origin.is_empty() || permission.is_empty() {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "origin and permission are required" }),
        );
    }
    match state
        .chrome_bridge
        .call_host(json!({
            "cmd": "set_permission",
            "origin": origin,
            "permission": permission,
            "setting": setting,
        }))
        .await
    {
        Ok(reply) => {
            state.chrome_bridge.emit_event(json!({
                "type": "permission.updated",
                "origin": origin,
                "permission": permission,
                "setting": setting,
            }));
            json_resp(StatusCode::OK, reply)
        }
        Err(err) => json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err })),
    }
}

async fn wt_info_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let body = match &state.wt_info {
        Some(info) => json!({
            "enabled": true,
            "port": info.port,
            "certHashBase64": info.cert_hash_base64,
        }),
        None => json!({ "enabled": false }),
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

async fn upload_files_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "invalid JSON body" }).to_string(),
        );
    };
    let Some(backend_dom_node_id) = parsed.get("backend_dom_node_id").and_then(Value::as_u64)
    else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "missing backend_dom_node_id" }).to_string(),
        );
    };
    let tab_id = parsed
        .get("tab_id")
        .and_then(Value::as_u64)
        .map(|v| v as u32);
    let session = {
        let pool = state.tab_pool.lock().unwrap();
        if let Some(id) = tab_id {
            match pool.session_by_id(id) {
                Some(s) => Some(s),
                None => {
                    return (
                        StatusCode::NOT_FOUND,
                        [(header::CONTENT_TYPE, "application/json")],
                        json!({ "error": format!("tab {id} not found") }).to_string(),
                    );
                }
            }
        } else {
            pool.active_session().map(|(_, s)| s)
        }
    };
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium tab" }).to_string(),
        );
    };

    let files_arr = parsed
        .get("files")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let upload_dir = std::env::temp_dir()
        .join("browsish-uploads")
        .join(format!("up-{unique:x}"));
    if let Err(err) = std::fs::create_dir_all(&upload_dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("mkdir failed: {err}") }).to_string(),
        );
    }

    let mut disk_paths = Vec::with_capacity(files_arr.len());
    for (idx, item) in files_arr.iter().enumerate() {
        let raw_name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("upload.bin");
        let safe_name: String = std::path::Path::new(raw_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("upload.bin")
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let final_name = if safe_name.is_empty() {
            format!("file-{idx}.bin")
        } else {
            safe_name
        };
        let b64 = item
            .get("data_base64")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else {
            return (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": format!("invalid base64 for {final_name}") }).to_string(),
            );
        };
        let path = upload_dir.join(&final_name);
        if let Err(err) = std::fs::write(&path, &bytes) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": format!("write failed: {err}") }).to_string(),
            );
        }
        disk_paths.push(path.to_string_lossy().into_owned());
    }

    match session
        .set_file_input_files(backend_dom_node_id as u32, disk_paths.clone())
        .await
    {
        Ok(()) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "attached": disk_paths.len() }).to_string(),
        ),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("DOM.setFileInputFiles failed: {err}") }).to_string(),
        ),
    }
}

fn format_attachment_content_disposition(filename: &str) -> String {
    let base = filename.trim();
    let base = if base.is_empty() { "download.bin" } else { base };
    let ascii_fallback: String = base
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_ascii_control() && !matches!(c, '"' | '\\' | '/' | ';') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii_fallback = if ascii_fallback.trim_matches('_').is_empty() {
        "download.bin".to_owned()
    } else {
        ascii_fallback
    };
    let mut encoded = String::with_capacity(base.len() * 3);
    for &b in base.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~') {
            encoded.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{b:02X}");
        }
    }
    format!("attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}")
}

async fn list_downloads_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let items: Vec<Value> = state
        .downloads
        .list()
        .into_iter()
        .filter(|d| d.path.is_file())
        .map(|d| {
            json!({
                "download_id": d.download_id,
                "filename": d.filename,
                "size_bytes": d.size_bytes,
                "created_at_ms": d.created_at_ms,
            })
        })
        .collect();
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        json!({ "downloads": items }).to_string(),
    )
}

async fn download_file_handler(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let Some(entry) = state.downloads.get(&id) else {
        return (StatusCode::NOT_FOUND, "download not found").into_response();
    };
    let file = match tokio::fs::File::open(&entry.path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "download file missing").into_response(),
    };
    let content_len = file.metadata().await.ok().map(|m| m.len());
    let disposition = format_attachment_content_disposition(&entry.filename);
    let stream = futures_util::stream::try_unfold(file, |mut f| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => Ok(None),
            Ok(n) => {
                buf.truncate(n);
                Ok(Some((buf, f)))
            }
            Err(e) => Err(e),
        }
    });
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(val) = header::HeaderValue::from_str(&disposition) {
        headers.insert(header::CONTENT_DISPOSITION, val);
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-store"),
    );
    if let Some(len) = content_len
        && let Ok(val) = header::HeaderValue::from_str(&len.to_string())
    {
        headers.insert(header::CONTENT_LENGTH, val);
    }
    (StatusCode::OK, headers, Body::from_stream(stream)).into_response()
}

async fn serve_embedded_client(uri: Uri) -> impl IntoResponse {
    let raw_path = uri.path().trim_start_matches('/');
    let rel_path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    if let Some((_, mime, bytes)) = embedded_client::EMBEDDED_CLIENT
        .iter()
        .find(|(path, _, _)| *path == rel_path)
    {
        let cache_control = if rel_path.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, *mime),
                (header::CACHE_CONTROL, cache_control),
            ],
            *bytes,
        )
            .into_response();
    }

    (StatusCode::NOT_FOUND, "not found").into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let takes = ClientTakes::from_query(&params);
    let viewer = match tab_link::tab_scope(&headers, &state.boot_id) {
        tab_link::TabScope::Browser => Viewer::Page {
            requested_tab: params.get("tab").and_then(|v| v.parse::<u32>().ok()),
            takes,
        },
        tab_link::TabScope::Tab(tab_id) => Viewer::Tab {
            tab_id,
            site: tab_link::SiteLock::from_headers(&headers),
            takes,
        },
        // No tab has id 0: the viewer learns its tab has closed.
        tab_link::TabScope::Gone => Viewer::Tab {
            tab_id: 0,
            site: tab_link::SiteLock::from_headers(&headers),
            takes,
        },
    };
    let read_only = is_read_only(&headers);
    let viewer_name = viewer_name_from_headers(&headers);
    let viewer_avatar = viewer_avatar_from_headers(&headers);
    let session_policy = ViewerSessionPolicy {
        viewer_id: params
            .get("viewer_id")
            .and_then(|v| multiplayer::sanitize_viewer_id(v)),
        viewer_sub: viewer_sub_from_headers(&headers),
        mode: multiplayer::SessionJoinMode::from_query(params.get("session").map(String::as_str)),
    };
    let images = params.get("images").and_then(|key| state.image_lanes.connect(key));
    ws.on_upgrade(move |socket| {
        handle_ws_socket(
            socket,
            state,
            viewer,
            images,
            read_only,
            viewer_name,
            viewer_avatar,
            session_policy,
        )
    })
}

/// `GET /media-stream`: dedicated HTTP/3-friendly streaming media lane carrying
/// length-prefixed `[len:u32 LE][bvs_envelope]` media frames (`ConfigureExternalVideo`,
/// `UpdateExternalTexture`, `PresentExternalTexture`, `AudioChunk`) off the main BVS
/// WebSocket so slow last-mile links never head-of-line block vector UI or input.
async fn media_stream_handler(
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let requested_tab = params.get("tab").and_then(|v| v.parse::<u32>().ok());
    let scope = tab_link::tab_scope(&headers, &state.boot_id);
    let site = tab_link::SiteLock::from_headers(&headers).filter(|_| scope != tab_link::TabScope::Browser);
    let (wire_tx, wire_rx) = mpsc::channel::<Vec<u8>>(128);

    tokio::spawn(async move {
        let mut tab_list_rx = state.tab_list_watch.subscribe();
        let (raw_tx, mut raw_rx) = mpsc::channel::<Vec<u8>>(128);
        let mut active: Option<(u32, Arc<ChromiumSession>, u64)> = None;

        let pick_target =
            |state: &AppState| -> Option<(u32, Arc<ChromiumSession>, Option<bvs_producer_chromium::PageScope>)> {
                match scope {
                    tab_link::TabScope::Browser => {
                        let pool = state.tab_pool.lock().unwrap();
                        requested_tab
                            .and_then(|tid| pool.session_by_id(tid).map(|s| (tid, s, None)))
                            .or_else(|| pool.active_session().map(|(tid, s)| (tid, s, None)))
                    }
                    tab_link::TabScope::Tab(tab_id) => {
                        tab_link::media_target_for_tab_link(state, tab_id, requested_tab, site.as_ref())
                    }
                    tab_link::TabScope::Gone => None,
                }
            };

        if let Some((tid, sess, media_scope)) = pick_target(&state) {
            let sub_id = sess.attach_media(raw_tx.clone(), media_scope);
            active = Some((tid, sess, sub_id));
        }

        let mut keepalive = tokio::time::interval(STREAM_KEEPALIVE);
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        keepalive.tick().await; // consume immediate tick

        loop {
            tokio::select! {
                changed = tab_list_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let cur_id = active.as_ref().map(|(id, _, _)| *id);
                    if let Some((next_id, next_s, media_scope)) = pick_target(&state) {
                        if cur_id != Some(next_id) {
                            if let Some((_, prev, sub_id)) = active.take() {
                                prev.detach_if(sub_id);
                            }
                            let sub_id = next_s.attach_media(raw_tx.clone(), media_scope);
                            active = Some((next_id, next_s, sub_id));
                        }
                    } else if let Some((_, prev, sub_id)) = active.take() {
                        prev.detach_if(sub_id);
                    }
                }
                maybe_frame = raw_rx.recv() => {
                    let Some(frame) = maybe_frame else {
                        break;
                    };
                    if wire_tx.send(length_prefixed(&frame)).await.is_err() {
                        break;
                    }
                }
                _ = keepalive.tick() => {
                    if wire_tx.send(length_prefixed(&[])).await.is_err() {
                        break;
                    }
                }
            }
        }

        if let Some((_, prev, sub_id)) = active.take() {
            prev.detach_if(sub_id);
        }
    });

    let frames = futures_util::stream::unfold(wire_rx, |mut rx| async move {
        rx.recv().await.map(|bytes| (bytes, rx))
    });
    streamed_frames(frames)
}

/// `GET /image-stream?key=`: the images of the viewer that connected with `images=<key>` (see
/// [`image_lane`]), as `[len:u32 LE][bvs_envelope]` frames. A length of 0 only keeps the stream
/// alive, and at its start tells the viewer that it flows.
async fn image_stream_handler(
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> axum::response::Response {
    let key = params.get("key").map_or("", String::as_str);
    let images = match state.image_lanes.open(key) {
        Ok(images) => images,
        Err(image_lane::NoStream::ImagesInline) => {
            return (StatusCode::NOT_FOUND, "no viewer waits for its images here\n").into_response();
        }
        Err(image_lane::NoStream::Taken) => {
            return (StatusCode::CONFLICT, "another request had this stream\n").into_response();
        }
    };
    let keepalive = tokio::time::interval(STREAM_KEEPALIVE);
    let frames = futures_util::stream::unfold((images, keepalive), |(images, mut keepalive)| async move {
        let frame = tokio::select! {
            biased;
            _ = keepalive.tick() => Vec::new(),
            frame = images.next() => frame?,
        };
        Some((length_prefixed(&frame), (images, keepalive)))
    });
    streamed_frames(frames).into_response()
}

/// How often a stream with nothing to say says so, for the proxies that would close it.
const STREAM_KEEPALIVE: Duration = Duration::from_secs(20);

fn length_prefixed(frame: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + frame.len());
    out.extend_from_slice(&(frame.len() as u32).to_le_bytes());
    out.extend_from_slice(frame);
    out
}

/// An endless response of `frames`, each sent on as it comes.
fn streamed_frames(
    frames: impl futures_util::Stream<Item = Vec<u8>> + Send + 'static,
) -> impl IntoResponse {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(frames.map(Ok::<_, std::io::Error>)),
    )
}

/// `/ws/surface?tab=<id>`: streams an extension popup or side panel (see [`surfaces`]).
async fn surface_ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> axum::response::Response {
    let Some(tab_id) = params.get("tab").and_then(|v| v.parse::<u32>().ok()) else {
        return (StatusCode::BAD_REQUEST, "`tab` must be a surface's tab id").into_response();
    };
    let read_only = is_read_only(&headers);
    ws.on_upgrade(move |socket| {
        handle_ws_socket(
            socket,
            state,
            Viewer::Surface { tab_id, takes: ClientTakes::from_query(&params) },
            None,
            read_only,
            None,
            None,
            ViewerSessionPolicy::default(),
        )
    })
}

/// Whether the edge marked this request as coming from a read-only link.
fn is_read_only(headers: &HeaderMap) -> bool {
    headers
        .get("x-browsish-readonly")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// Optional display name supplied by the trusted edge proxy (e.g. signed-in user).
pub(crate) fn viewer_name_from_headers(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-browsish-viewer-name")
        .and_then(|v| v.to_str().ok())
        .and_then(multiplayer::sanitize_display_name)
}

/// Optional Bouncer procedural avatar JSON supplied by the trusted edge proxy.
pub(crate) fn viewer_avatar_from_headers(headers: &HeaderMap) -> Option<Value> {
    headers
        .get("x-browsish-viewer-avatar")
        .and_then(|v| v.to_str().ok())
        .and_then(multiplayer::sanitize_viewer_avatar)
}

/// Optional authenticated user subject supplied by the trusted edge proxy.
pub(crate) fn viewer_sub_from_headers(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-browsish-viewer-sub")
        .and_then(|v| v.to_str().ok())
        .and_then(multiplayer::sanitize_viewer_sub)
}

/// Broadcasts the latest `CollabState` (including active peer Bouncer avatars) to every viewer on `tab_id`.
pub(crate) fn broadcast_collab_for_tab(state: &AppState, tab_id: u32) {
    let avatars = state.multiplayer.peer_avatars_for_tab(tab_id);
    let frame = state.collab.encoded_state_for_tab_with_avatars(tab_id, avatars);
    state.multiplayer.broadcast_to_tab(tab_id, &frame);
}

async fn list_tabs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (active_tab_id, items): (u32, Vec<Value>) = {
        let pool = state.tab_pool.lock().unwrap();
        let items = pool
            .tabs
            .iter()
            .map(|t| {
                let meta = t.session.meta_snapshot();
                json!({
                    "tab_id": t.tab_id,
                    "kind": t.kind.as_str(),
                    "extension_id": t.extension_id,
                    "devtools_id": pool.devtools_ids.get(&t.tab_id),
                    // What a Share link to the tab is locked to (see tab_link.rs).
                    "site": tab_link::site_of(&meta.url),
                    "url": meta.url,
                    "title": meta.title,
                    "is_loading": meta.is_loading,
                    "favicon_url": meta.favicon_url,
                    "persistent": true,
                })
            })
            .collect();
        (pool.active_tab_id, items)
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({
            "active_tab_id": active_tab_id,
            "boot_id": state.boot_id,
            "tabs": items,
        })
        .to_string(),
    )
}

async fn create_tab(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    if matches!(state.backend, ProducerBackend::Synthetic) {
        return (
            StatusCode::NOT_IMPLEMENTED,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "multi-tab API requires Chromium mode" }).to_string(),
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let raw_url = parsed
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let target_url = match raw_url {
        Some(u) => normalize_url(u),
        None => state.start_url.clone(),
    };
    let width = parsed
        .get("width")
        .and_then(Value::as_f64)
        .unwrap_or(1280.0) as f32;
    let height = parsed
        .get("height")
        .and_then(Value::as_f64)
        .unwrap_or(800.0) as f32;

    match open_tab_session(&state, &target_url, width, height, 1.0).await {
        Ok((tab_id, session)) => {
            let active_id = {
                let mut pool = state.tab_pool.lock().unwrap();
                if pool.shutting_down {
                    None
                } else {
                    pool.tabs.push(TabEntry::tab(tab_id, Arc::clone(&session)));
                    if pool.active_tab_id == 0 {
                        pool.active_tab_id = tab_id;
                    }
                    Some(pool.active_tab_id)
                }
            };
            let Some(active_id) = active_id else {
                session.shutdown().await;
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    [(header::CONTENT_TYPE, "application/json")],
                    json!({ "error": "server is shutting down" }).to_string(),
                );
            };
            state.activate_chrome_tab(active_id);
            state.bump_tab_list();
            (
                StatusCode::CREATED,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "tab_id": tab_id }).to_string(),
            )
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": format!("failed to open tab: {err}") }).to_string(),
        ),
    }
}

async fn delete_tab(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let removed = state.tab_pool.lock().unwrap().remove(id);
    let Some(removed) = removed else {
        return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not found" }));
    };
    if removed.was_active {
        state.activate_chrome_tab(removed.next_active.as_ref().map_or(0, |(id, _)| *id));
    }
    removed.session.shutdown().await;
    drop(removed);
    tab_link::reconcile_group_prompts(&state);
    tab_link::emit_tab_groups_event(&state);
    state.bump_tab_list();
    json_resp(StatusCode::OK, json!({ "closed": id }))
}

async fn tab_reference_png(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.tab_pool.lock().unwrap().session_by_id(id);
    render_reference_png(session).await
}

async fn latest_reference_png(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let session = state
        .tab_pool
        .lock()
        .unwrap()
        .active_session()
        .map(|(_, s)| s);
    render_reference_png(session).await
}

async fn session_reference_png(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = {
        let pool = state.tab_pool.lock().unwrap();
        id.strip_prefix("tab-")
            .and_then(|n| n.parse::<u32>().ok())
            .and_then(|tab_id| pool.session_by_id(tab_id))
            .or_else(|| pool.active_session().map(|(_, s)| s))
    };
    render_reference_png(session).await
}

async fn render_reference_png(session: Option<Arc<ChromiumSession>>) -> impl IntoResponse {
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/plain")],
            b"no active Chromium session".to_vec(),
        );
    };
    match session.capture_reference_png().await {
        Ok(png) => (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], png),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            format!("reference capture failed: {err}").into_bytes(),
        ),
    }
}

fn cdp_ws_origin(headers: &HeaderMap) -> (String, String, String) {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_ascii_lowercase())
        .unwrap_or_else(|| "http".to_owned());
    let ws_scheme = if proto == "https" || proto == "wss" {
        "wss".to_owned()
    } else {
        "ws".to_owned()
    };
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_owned());
    let prefix = headers
        .get("x-forwarded-prefix")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .unwrap_or_default();
    (ws_scheme, host, prefix)
}

async fn cdp_json_list(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let (ws_scheme, host, prefix) = cdp_ws_origin(&headers);
    let items: Vec<Value> = {
        let pool = state.tab_pool.lock().unwrap();
        pool.tabs
            .iter()
            .map(|t| {
                let meta = t.session.meta_snapshot();
                let ws_path = format!("{host}{prefix}/api/tabs/{}/cdp", t.tab_id);
                let ws_url = format!("{ws_scheme}://{ws_path}");
                let devtools_param = if ws_scheme == "wss" { "wss" } else { "ws" };
                json!({
                    "description": "",
                    "devtoolsFrontendUrl": format!(
                        "devtools://devtools/bundled/inspector.html?{devtools_param}={ws_path}"
                    ),
                    "id": format!("tab-{}", t.tab_id),
                    "tab_id": t.tab_id,
                    "kind": t.kind.as_str(),
                    "title": meta.title,
                    "type": "page",
                    "url": meta.url,
                    "webSocketDebuggerUrl": ws_url,
                })
            })
            .collect()
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        Value::Array(items).to_string(),
    )
}

async fn cdp_json_version(headers: HeaderMap) -> impl IntoResponse {
    let (ws_scheme, host, prefix) = cdp_ws_origin(&headers);
    let ws_url = format!("{ws_scheme}://{host}{prefix}/api/cdp");
    let body = json!({
        "Browser": "Browsish/1.0",
        "Protocol-Version": "1.3",
        "webSocketDebuggerUrl": ws_url,
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
}

async fn active_tab_cdp_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state
        .tab_pool
        .lock()
        .unwrap()
        .active_session()
        .map(|(_, s)| s);
    upgrade_cdp_ws(ws, state, session)
}

async fn tab_cdp_ws(
    AxumPath(id): AxumPath<u32>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.tab_pool.lock().unwrap().session_by_id(id);
    upgrade_cdp_ws(ws, state, session)
}

fn upgrade_cdp_ws(
    ws: WebSocketUpgrade,
    state: Arc<AppState>,
    session: Option<Arc<ChromiumSession>>,
) -> axum::response::Response {
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium session" }).to_string(),
        )
            .into_response();
    };
    ws.on_upgrade(move |socket| handle_cdp_ws_socket(socket, state, session, false))
        .into_response()
}

async fn handle_cdp_ws_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    session: Arc<ChromiumSession>,
    preserve_color_scheme: bool,
) {
    let _client = state.activity.enter_client();
    let mut proxy = session.open_cdp_proxy();
    let (mut ws_tx, mut ws_rx) = socket.split();

    loop {
        tokio::select! {
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        // An agent driving the browser over CDP is using it.
                        state.activity.record_input();
                        let rewritten = if preserve_color_scheme {
                            let default_scheme = state
                                .environment
                                .lock()
                                .unwrap()
                                .current()
                                .color_scheme_str();
                            devtools::preserve_environment_color_scheme(
                                txt.as_str(),
                                default_scheme,
                            )
                        } else {
                            None
                        };
                        let payload = rewritten.as_deref().unwrap_or(txt.as_str());
                        if let Err(err) = proxy.send_raw(payload) {
                            let err_payload = json!({
                                "error": { "code": -32600, "message": err.to_string() }
                            }).to_string();
                            if ws_tx.send(Message::Text(err_payload.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        if ws_tx.send(Message::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Binary(_))) => {
                        // CDP is JSON-over-text.
                    }
                    Some(Err(_)) => break,
                }
            }
            outgoing = proxy.recv() => {
                match outgoing {
                    Some(raw) => {
                        if ws_tx.send(Message::Text(raw.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        }
    }
}

async fn active_tab_archive_mhtml(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let entry = state.tab_pool.lock().unwrap().active_session();
    render_archive_mhtml(entry).await
}

async fn tab_archive_mhtml(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let entry = state
        .tab_pool
        .lock()
        .unwrap()
        .session_by_id(id)
        .map(|s| (id, s));
    render_archive_mhtml(entry).await
}

async fn render_archive_mhtml(
    entry: Option<(u32, Arc<ChromiumSession>)>,
) -> axum::response::Response {
    let Some((tab_id, session)) = entry else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/plain")],
            b"no active Chromium session".to_vec(),
        )
            .into_response();
    };
    match session.capture_mhtml().await {
        Ok(mhtml) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    "multipart/related; type=\"text/html\"; charset=utf-8".to_owned(),
                ),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"tab-{tab_id}.mhtml\""),
                ),
            ],
            mhtml.into_bytes(),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            format!("MHTML capture failed: {err}").into_bytes(),
        )
            .into_response(),
    }
}

async fn active_tab_fonts(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let entry = state.tab_pool.lock().unwrap().active_session();
    render_tab_fonts(entry)
}

async fn tab_fonts(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let entry = state
        .tab_pool
        .lock()
        .unwrap()
        .session_by_id(id)
        .map(|s| (id, s));
    render_tab_fonts(entry)
}

fn render_tab_fonts(entry: Option<(u32, Arc<ChromiumSession>)>) -> axum::response::Response {
    let Some((tab_id, session)) = entry else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "application/json")],
            json!({ "error": "no active Chromium session" }).to_string(),
        )
            .into_response();
    };
    let meta = session.meta_snapshot();
    let body = json!({
        "tab_id": tab_id,
        "url": meta.url,
        "title": meta.title,
        "fonts": session.font_diagnostics(),
    });
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("://") || trimmed.starts_with("data:") || trimmed.starts_with("about:") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    }
}

async fn open_tab_session(
    state: &AppState,
    url: &str,
    viewport_w: f32,
    viewport_h: f32,
    dpr: f32,
) -> Result<(u32, Arc<ChromiumSession>), ChromiumError> {
    let tab_id = {
        let mut pool = state.tab_pool.lock().unwrap();
        if pool.shutting_down {
            return Err(ChromiumError::Cdp("server is shutting down".into()));
        }
        pool.alloc_tab_id()
    };
    match &state.backend {
        ProducerBackend::InProcess(host) => {
            let host = *host;
            let tab_id_u64 = u64::from(tab_id);
            let w = (viewport_w.round() as u32).clamp(200, 7680);
            let h = (viewport_h.round() as u32).clamp(120, multiplayer::MAX_VIRTUAL_VIEWPORT_H as u32);

            let send_cdp_cb = host.send_cdp;
            let close_tab_cb = host.close_tab;

            let (session, handle) = ChromiumSession::from_in_process(
                url,
                Arc::clone(&state.display),
                Some(state.meta_notify_tx.clone()),
                state.page_open_tab_tx(),
                Some(Arc::clone(&state.downloads)),
                move |json_str| {
                    send_cdp_cb(tab_id_u64, json_str.as_ptr().cast::<c_char>(), json_str.len());
                },
                move || {
                    inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
                    close_tab_cb(tab_id_u64);
                },
            );

            // Register the handle BEFORE posting open_tab so incoming Mojo BVS frames
            // and DevTools events are routed immediately from the very first frame,
            // and post initial CDP setup AFTER open_tab so BrowserMainThread executes
            // OpenTabOnUIThread first.
            inproc_tab_handles()
                .lock()
                .unwrap()
                .insert(tab_id_u64, handle);
            (host.open_tab)(tab_id_u64, url.as_ptr().cast::<c_char>(), url.len(), w, h);
            session.set_ui_event_tx(tab_id, state.ui_event_tx.clone());
            session.initialize_in_process(viewport_w, viewport_h);
            state.apply_environment(&session);

            Ok((tab_id, Arc::new(session)))
        }
        ProducerBackend::ExternalChromium(launch) => {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_micros();
            let tab_sess_id = format!("tab{tab_id}-{unique:x}");
            let session = ChromiumSession::spawn_with_args(
                &launch.bin,
                &launch.extra_args,
                &tab_sess_id,
                url,
                viewport_w,
                viewport_h,
                dpr,
                Some(state.meta_notify_tx.clone()),
                Some(state.open_tab_tx.clone()),
                Some(Arc::clone(&state.downloads)),
            )
            .await?;
            if state.tab_pool.lock().unwrap().shutting_down {
                session.shutdown().await;
                return Err(ChromiumError::Cdp("server is shutting down".into()));
            }
            session.set_ui_event_tx(tab_id, state.ui_event_tx.clone());
            state.apply_environment(&session);
            Ok((tab_id, Arc::new(session)))
        }
        ProducerBackend::Synthetic => Err(ChromiumError::Cdp(
            "cannot open Chromium tab in synthetic mode".into(),
        )),
    }
}

const WS_CLOSE_SELF_NESTED: u16 = 4009;
const WS_CLOSE_SELF_NESTED_REASON: &str = "browsish:self-nested";
const WS_CLOSE_SESSION_CONFLICT: u16 = 4013;
const WS_CLOSE_SESSION_TAKEN_OVER: u16 = 4014;
const WS_CLOSE_SESSION_TAKEN_OVER_REASON: &str = "browsish:session-taken-over";

#[derive(Debug, Clone)]
struct ViewerSessionPolicy {
    viewer_id: Option<String>,
    viewer_sub: Option<String>,
    mode: multiplayer::SessionJoinMode,
}

impl Default for ViewerSessionPolicy {
    fn default() -> Self {
        Self {
            viewer_id: None,
            viewer_sub: None,
            mode: multiplayer::SessionJoinMode::Share,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SessionExit {
    Normal,
    SelfNested,
    /// The popup or side panel a surface viewer showed has closed.
    SurfaceClosed,
    /// The tab a tab link showed has closed (or belonged to an earlier browser start).
    TabClosed,
    /// Another device of the same user already holds an active session; client should prompt.
    SessionConflict(String),
    /// Another device of the same user took over the session; stay closed until user acts.
    TakenOver,
}

impl SessionExit {
    /// The close frame that tells the client not to reconnect, if any.
    fn close_frame(&self) -> Option<CloseFrame> {
        let (code, reason): (u16, String) = match self {
            Self::Normal => return None,
            Self::SelfNested => (WS_CLOSE_SELF_NESTED, WS_CLOSE_SELF_NESTED_REASON.to_owned()),
            Self::SurfaceClosed => (
                surfaces::WS_CLOSE_SURFACE_CLOSED,
                surfaces::WS_CLOSE_SURFACE_CLOSED_REASON.to_owned(),
            ),
            Self::TabClosed => (
                tab_link::WS_CLOSE_TAB_CLOSED,
                tab_link::WS_CLOSE_TAB_CLOSED_REASON.to_owned(),
            ),
            Self::SessionConflict(reason) => (WS_CLOSE_SESSION_CONFLICT, reason.clone()),
            Self::TakenOver => (
                WS_CLOSE_SESSION_TAKEN_OVER,
                WS_CLOSE_SESSION_TAKEN_OVER_REASON.to_owned(),
            ),
        };
        Some(CloseFrame {
            code,
            reason: reason.into(),
        })
    }
}

/// How a viewer's client can take what it is sent, which it says in its `/ws` URL.
#[derive(Debug, Clone, Copy, Default)]
struct ClientTakes {
    /// `media_split=1`: video and audio come over `/media-stream` instead.
    media_split: bool,
    /// `patches=1`, `typing=1`.
    understands: Understands,
}

impl ClientTakes {
    fn from_query(params: &HashMap<String, String>) -> Self {
        let set = |name| {
            params
                .get(name)
                .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        };
        Self {
            media_split: set("media_split"),
            understands: Understands { patches: set("patches"), typing: set("typing") },
        }
    }

    fn filter(self) -> SubscriberFilter {
        if self.media_split {
            SubscriberFilter::UiOnly
        } else {
            SubscriberFilter::All
        }
    }

    /// What a client that has just connected holds: nothing yet.
    fn known_resources(self) -> Arc<Mutex<ClientKnownResources>> {
        Arc::new(Mutex::new(ClientKnownResources::new(self.understands)))
    }
}

/// What a BVS connection shows.
#[derive(Debug, Clone)]
enum Viewer {
    /// The active browser tab (`?tab=` picks one), following tab switches. Tab
    /// management, navigation and the shared viewport go through these connections.
    Page {
        requested_tab: Option<u32>,
        takes: ClientTakes,
    },
    /// One extension popup or side panel, which the client draws over or beside the
    /// page (see [`surfaces`]).
    Surface { tab_id: u32, takes: ClientTakes },
    /// One tab only, for a tab link (see [`tab_link`]), locked to a site or not.
    Tab {
        tab_id: u32,
        site: Option<tab_link::SiteLock>,
        takes: ClientTakes,
    },
}

fn hello_ack(session_id: &str) -> ServerMessage {
    ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    }
}

fn parse_client_token(client_name: &str) -> Option<&str> {
    let (_, token) = client_name.rsplit_once('#')?;
    if token.len() >= 8
        && token.len() <= 128
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(token)
    } else {
        None
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    viewer: Viewer,
    images: Option<image_lane::ViewerLane>,
    read_only: bool,
    viewer_name: Option<String>,
    viewer_avatar: Option<Value>,
    session_policy: ViewerSessionPolicy,
) {
    let session_id = format!(
        "sess-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, ?viewer, read_only, mode = ?session_policy.mode, "client connected");

    let (mut ws_tx, mut ws_rx) = socket.split();
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(256);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Vec<u8>>(512);

    let sid_clone = session_id.clone();
    let driver_state = Arc::clone(&state);
    let driver = tokio::spawn(async move {
        drive_viewer(
            &sid_clone,
            inbound_rx,
            outbound_tx,
            driver_state,
            viewer,
            read_only,
            viewer_name,
            viewer_avatar,
            session_policy,
        )
        .await
    });

    'connection: loop {
        tokio::select! {
            maybe_frame = outbound_rx.recv() => {
                let Some(frame) = maybe_frame else {
                    break;
                };
                let frame = match &images {
                    Some(lane) => lane.route(frame),
                    None => Some(frame),
                };
                if let Some(frame) = frame
                    && ws_tx.send(Message::Binary(frame.into())).await.is_err()
                {
                    break;
                }
            }
            frames = async { images.as_ref().unwrap().overdue().await }, if images.is_some() => {
                for frame in frames {
                    if ws_tx.send(Message::Binary(frame.into())).await.is_err() {
                        break 'connection;
                    }
                }
            }
            incoming = ws_rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => {
                        state.activity.touch();
                        if inbound_tx.send(data.to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    drop(inbound_tx);
    let exit = driver.await.unwrap_or(SessionExit::Normal);
    if let Some(frame) = exit.close_frame() {
        let _ = ws_tx.send(Message::Close(Some(frame))).await;
    }
    tracing::info!(%session_id, ?exit, "client disconnected");
}

/// Transport-agnostic BVS session driver shared by WebSocket (`/ws`) and WebTransport (HTTP/3 QUIC).
pub async fn drive_session(
    session_id: &str,
    inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
) {
    let page = Viewer::Page {
        requested_tab: None,
        takes: ClientTakes::default(),
    };
    let _ = drive_viewer(
        session_id,
        inbound_rx,
        outbound_tx,
        state,
        page,
        false,
        None,
        None,
        ViewerSessionPolicy::default(),
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn drive_viewer(
    session_id: &str,
    inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
    viewer: Viewer,
    read_only: bool,
    viewer_name: Option<String>,
    viewer_avatar: Option<Value>,
    session_policy: ViewerSessionPolicy,
) -> SessionExit {
    let _client = state.activity.enter_client();
    let chromium = matches!(
        state.backend,
        ProducerBackend::InProcess(_) | ProducerBackend::ExternalChromium(_)
    );
    match viewer {
        Viewer::Page {
            requested_tab,
            takes,
        } if chromium => {
            drive_chromium_session(
                session_id,
                state.start_url.clone(),
                inbound_rx,
                outbound_tx,
                state,
                requested_tab,
                read_only,
                takes,
                viewer_name,
                viewer_avatar,
                session_policy,
            )
            .await
        }
        Viewer::Page { .. } => {
            drive_synthetic_session(
                session_id,
                inbound_rx,
                outbound_tx,
                state,
                read_only,
                viewer_name,
                viewer_avatar,
                session_policy,
            )
            .await
        }
        Viewer::Tab { tab_id, site, takes } if chromium => {
            tab_link::drive_tab_session(
                session_id,
                inbound_rx,
                outbound_tx,
                state,
                tab_id,
                site,
                read_only,
                takes,
                viewer_name,
                viewer_avatar,
            )
            .await
        }
        Viewer::Tab { .. } => SessionExit::TabClosed,
        Viewer::Surface { tab_id, takes } => {
            surfaces::drive_surface_session(
                session_id,
                inbound_rx,
                outbound_tx,
                &state,
                tab_id,
                read_only,
                takes,
            )
            .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn drive_chromium_session(
    session_id: &str,
    start_url: String,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
    requested_tab: Option<u32>,
    read_only: bool,
    takes: ClientTakes,
    viewer_name: Option<String>,
    viewer_avatar: Option<Value>,
    session_policy: ViewerSessionPolicy,
) -> SessionExit {
    let sub_filter = takes.filter();

    let peer = match state.multiplayer.join_with_policy(
        out_tx.clone(),
        read_only,
        None,
        viewer_name.as_deref(),
        viewer_avatar,
        session_policy.viewer_id,
        session_policy.viewer_sub,
        session_policy.mode,
        Some(encode_server_message(&hello_ack(session_id))),
    ) {
        Ok(joined) => joined,
        Err(conflict) => {
            tracing::info!(
                %session_id,
                other_count = conflict.other_count,
                ?conflict.other_viewport,
                "rejecting concurrent same-user viewer until user chooses takeover or share"
            );
            return SessionExit::SessionConflict(conflict.close_reason());
        }
    };
    let peer_id = peer.peer_id;
    let mut evict_rx = peer.evict_rx;
    let client_id = u64::from(peer_id);

    let known = takes.known_resources();
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let mut download_rx = state.downloads.subscribe();
    let mut last_tab_list_bytes: Vec<u8> = Vec::new();
    let mut active: Option<(u32, Arc<ChromiumSession>, u64)> = None;
    let mut hello_received = false;
    let mut last_media_kbps: u32 = 0;

    let send_tab_list = |state: &AppState,
                         out_tx: &mpsc::Sender<Vec<u8>>,
                         last: &mut Vec<u8>,
                         force: bool| {
        let msg = state.tab_pool.lock().unwrap().tab_list_message();
        let bytes = encode_server_message(&msg);
        if force || bytes != *last {
            *last = bytes.clone();
            let _ = out_tx.try_send(bytes);
        }
    };

    let apply_envelope = |state: &AppState, session: &ChromiumSession, vp: (f32, f32, f32)| {
        state.tab_pool.lock().unwrap().last_viewport = vp;
        session.handle_client_message_from(
            client_id,
            ClientMessage::ViewportResize {
                viewport_w: vp.0,
                viewport_h: vp.1,
                dpr: vp.2,
            },
        );
    };

    let exit = loop {
        tokio::select! {
            evicted = &mut evict_rx => {
                break match evicted {
                    Ok(multiplayer::EvictReason::TakenOver) => SessionExit::TakenOver,
                    _ => SessionExit::Normal,
                };
            }
            dl = download_rx.recv(), if !read_only => {
                if let Ok(dl) = dl {
                    let msg = ServerMessage::DownloadReady {
                        download_id: dl.download_id,
                        filename: dl.filename,
                        size_bytes: dl.size_bytes,
                    };
                    let _ = out_tx.try_send(encode_server_message(&msg));
                }
            }
            changed = tab_list_rx.changed() => {
                if changed.is_ok() && (active.is_some() || hello_received) {
                    // If a foreground tab was opened externally (e.g. target=_blank / window.open),
                    // or a read-only viewer was waiting for the first tab, smoothly attach to the active tab.
                    let maybe_switch = {
                        let cur_id = active.as_ref().map(|(id, _, _)| *id);
                        let pool = state.tab_pool.lock().unwrap();
                        pool.active_session().filter(|(id, _)| cur_id != Some(*id))
                    };
                    if let Some((next_id, next_s)) = maybe_switch {
                        if let Some((_, prev, sub_id)) = active.take() {
                            prev.release_client_input(client_id);
                            prev.detach_if(sub_id);
                        }
                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, false);
                        let envelope = state.multiplayer.set_tab(peer_id, next_id);
                        if state.multiplayer.can_control(peer_id) {
                            apply_envelope(&state, &next_s, envelope);
                        }
                        let sub_id = next_s.attach_client(
                            client_id,
                            out_tx.clone(),
                            Arc::clone(&known),
                            sub_filter,
                            None,
                        );
                        if last_media_kbps > 0 {
                            next_s.apply_last_mile_kbps(last_media_kbps);
                        }
                        active = Some((next_id, next_s, sub_id));
                        broadcast_collab_for_tab(&state, next_id);
                    } else {
                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, false);
                    }
                }
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break SessionExit::Normal;
                };
                match decode_client_message(&data) {
                    Ok(msg) => {
                        let can_control = state.multiplayer.can_control(peer_id);
                        if !can_control
                            && !matches!(
                                msg,
                                ClientMessage::ClientHello { .. }
                                    | ClientMessage::ViewportResize { .. }
                                    | ClientMessage::PresenceUpdate { .. }
                                    | ClientMessage::MultiplayerScroll { .. }
                                    | ClientMessage::CollabAction { .. }
                            )
                        {
                            continue;
                        }
                        if can_control && msg.is_user_input() {
                            state.activity.record_input();
                        }
                        match msg {
                        ClientMessage::ClientHello { viewport_w, viewport_h, dpr, client_name } => {
                            if is_self_nested(&state, &client_name).await {
                                tracing::warn!(
                                    %session_id,
                                    "rejecting self-nested browsish client to prevent viewport/frame feedback loop"
                                );
                                break SessionExit::SelfNested;
                            }
                            hello_received = true;
                            if !can_control {
                                let existing = {
                                    let pool = state.tab_pool.lock().unwrap();
                                    requested_tab
                                        .and_then(|tid| pool.session_by_id(tid).map(|s| (tid, s)))
                                        .or_else(|| pool.active_session())
                                };
                                if let Some((_, prev, sub_id)) = active.take() {
                                    prev.release_client_input(client_id);
                                    prev.detach_if(sub_id);
                                }
                                send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                let tid_opt = existing.as_ref().map(|(tid, _)| *tid);
                                state.multiplayer.set_viewport(peer_id, viewport_w, viewport_h, dpr, tid_opt);
                                if let Some((tid, s)) = existing {
                                    tracing::info!(%session_id, tab_id = tid, read_only, "attaching spectator viewer without mutating viewport");
                                    let sub_id = s.attach_client(
                                        client_id,
                                        out_tx.clone(),
                                        Arc::clone(&known),
                                        sub_filter,
                                        None,
                                    );
                                    active = Some((tid, s, sub_id));
                                }
                                continue;
                            }
                            let existing = {
                                let mut pool = state.tab_pool.lock().unwrap();
                                if let Some(tid) = requested_tab
                                    && pool.is_page_tab(tid)
                                    && let Some(s) = pool.session_by_id(tid)
                                {
                                    pool.active_tab_id = tid;
                                    Some((tid, s))
                                } else {
                                    pool.active_session()
                                }
                            };
                            let existing_tid = existing.as_ref().map(|(tid, _)| *tid);
                            let envelope = state.multiplayer.set_viewport(
                                peer_id,
                                viewport_w,
                                viewport_h,
                                dpr,
                                existing_tid,
                            );
                            state.tab_pool.lock().unwrap().last_viewport = envelope;
                            let (tab_id, session) = if let Some((tid, s)) = existing {
                                tracing::info!(
                                    %session_id,
                                    tab_id = tid,
                                    shared_w = envelope.0,
                                    shared_h = envelope.1,
                                    "reattaching to persistent Chromium tab pool (multiplayer envelope)"
                                );
                                apply_envelope(&state, &s, envelope);
                                (tid, s)
                            } else {
                                match open_tab_session(
                                    &state,
                                    &start_url,
                                    envelope.0,
                                    envelope.1,
                                    envelope.2,
                                ).await {
                                    Ok((tab_id, s)) => {
                                        let pushed = {
                                            let mut pool = state.tab_pool.lock().unwrap();
                                            if pool.shutting_down {
                                                false
                                            } else {
                                                pool.tabs.push(TabEntry::tab(tab_id, Arc::clone(&s)));
                                                pool.active_tab_id = tab_id;
                                                true
                                            }
                                        };
                                        if !pushed {
                                            s.shutdown().await;
                                            break SessionExit::Normal;
                                        }
                                        state.multiplayer.set_tab(peer_id, tab_id);
                                        state.bump_tab_list();
                                        (tab_id, s)
                                    }
                                    Err(err) => {
                                        tracing::error!(%session_id, %err, "failed to launch initial Chromium tab");
                                        break SessionExit::Normal;
                                    }
                                }
                            };
                            if let Some((_, prev, sub_id)) = active.take() {
                                prev.release_client_input(client_id);
                                prev.detach_if(sub_id);
                            }
                            send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                            let sub_id = session.attach_client(
                                client_id,
                                out_tx.clone(),
                                Arc::clone(&known),
                                sub_filter,
                                None,
                            );
                            if last_media_kbps > 0 {
                                session.apply_last_mile_kbps(last_media_kbps);
                            }
                            active = Some((tab_id, session, sub_id));
                            broadcast_collab_for_tab(&state, tab_id);
                            // A requested tab can become active without a tab list change.
                            state.focus_active_tab();
                        }
                        ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                            let cur_tid = active.as_ref().map(|(tid, _, _)| *tid);
                            let envelope = state.multiplayer.set_viewport(
                                peer_id,
                                viewport_w,
                                viewport_h,
                                dpr,
                                cur_tid,
                            );
                            if can_control {
                                state.tab_pool.lock().unwrap().last_viewport = envelope;
                                if let Some((_, s, _)) = &active {
                                    apply_envelope(&state, s, envelope);
                                }
                            }
                        }
                        ClientMessage::PresenceUpdate { name, cursor_visible } => {
                            state.multiplayer.update_presence(peer_id, &name, cursor_visible);
                        }
                        ClientMessage::MultiplayerScroll { scroll_y } => {
                            let cur_tid = active.as_ref().map(|(tid, _, _)| *tid);
                            if let Some((tid, s, _)) = &active
                                && let Some((vp_h, content_h)) = s.rendered_scene_metrics()
                            {
                                state
                                    .multiplayer
                                    .observe_scene_metrics(*tid, vp_h, content_h);
                            }
                            if let Some(envelope) =
                                state.multiplayer.set_scroll(peer_id, scroll_y, cur_tid)
                                && can_control
                            {
                                state.tab_pool.lock().unwrap().last_viewport = envelope;
                                if let Some((_, s, _)) = &active {
                                    apply_envelope(&state, s, envelope);
                                }
                            }
                        }
                        ClientMessage::CollabAction { payload_json } => {
                            let cur_tid = active.as_ref().map_or(1, |(tid, _, _)| *tid);
                            if let Some(author) = state.multiplayer.peer_identity(peer_id)
                                && let Some((tid, _)) =
                                    state.collab.apply_action(&author, None, cur_tid, &payload_json)
                            {
                                broadcast_collab_for_tab(&state, tid);
                            }
                        }
                        ClientMessage::TabCreate { url } => {
                            let target_url = if url.trim().is_empty() {
                                start_url.clone()
                            } else {
                                normalize_url(&url)
                            };
                            let envelope = state.multiplayer.envelope_viewport(None);
                            match open_tab_session(
                                &state,
                                &target_url,
                                envelope.0,
                                envelope.1,
                                envelope.2,
                            ).await {
                                Ok((tab_id, s)) => {
                                    if let Some((_, prev, sub_id)) = active.take() {
                                        prev.release_client_input(client_id);
                                        prev.detach_if(sub_id);
                                    }
                                    let pushed = {
                                        let mut pool = state.tab_pool.lock().unwrap();
                                        if pool.shutting_down {
                                            false
                                        } else {
                                            pool.tabs.push(TabEntry::tab(tab_id, Arc::clone(&s)));
                                            pool.active_tab_id = tab_id;
                                            true
                                        }
                                    };
                                    if !pushed {
                                        s.shutdown().await;
                                        break SessionExit::Normal;
                                    }
                                    state.multiplayer.set_tab(peer_id, tab_id);
                                    state.bump_tab_list();
                                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                    let sub_id = s.attach_client(
                                        client_id,
                                        out_tx.clone(),
                                        Arc::clone(&known),
                                        sub_filter,
                                        None,
                                    );
                                    if last_media_kbps > 0 {
                                        s.apply_last_mile_kbps(last_media_kbps);
                                    }
                                    active = Some((tab_id, s, sub_id));
                                    broadcast_collab_for_tab(&state, tab_id);
                                }
                                Err(err) => {
                                    tracing::error!(%session_id, %err, "failed to create tab");
                                }
                            }
                        }
                        ClientMessage::TabSelect { tab_id } => {
                            // Only browser tabs: extension surfaces have connections of
                            // their own and never replace the page.
                            let target = {
                                let mut pool = state.tab_pool.lock().unwrap();
                                let found = pool
                                    .is_page_tab(tab_id)
                                    .then(|| pool.session_by_id(tab_id))
                                    .flatten();
                                if found.is_some() {
                                    pool.active_tab_id = tab_id;
                                }
                                found
                            };
                            if let Some(s) = target {
                                state.activate_chrome_tab(tab_id);
                                if let Some((_, prev, sub_id)) = active.take() {
                                    prev.release_client_input(client_id);
                                    prev.detach_if(sub_id);
                                }
                                let envelope = state.multiplayer.set_tab(peer_id, tab_id);
                                state.bump_tab_list();
                                send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                apply_envelope(&state, &s, envelope);
                                let sub_id = s.attach_client(
                                    client_id,
                                    out_tx.clone(),
                                    Arc::clone(&known),
                                    sub_filter,
                                    None,
                                );
                                if last_media_kbps > 0 {
                                    s.apply_last_mile_kbps(last_media_kbps);
                                }
                                active = Some((tab_id, s, sub_id));
                                broadcast_collab_for_tab(&state, tab_id);
                            }
                        }
                        ClientMessage::TabClose { tab_id } => {
                            state.collab.remove_tab(tab_id);
                            let removed = state.tab_pool.lock().unwrap().remove(tab_id);
                            let (removed, next_active, was_active) = match removed {
                                Some(r) => (Some(r.session), r.next_active, r.was_active),
                                None => (None, None, false),
                            };

                            if let Some(closed_session) = removed {
                                tab_link::reconcile_group_prompts(&state);
                                tab_link::emit_tab_groups_event(&state);
                                if was_active {
                                    if let Some((_, prev, sub_id)) = active.take() {
                                        prev.release_client_input(client_id);
                                        prev.detach_if(sub_id);
                                    }
                                    if let Some((next_id, next_s)) = next_active {
                                        state.activate_chrome_tab(next_id);
                                        let envelope = state.multiplayer.set_tab(peer_id, next_id);
                                        state.bump_tab_list();
                                        send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                        apply_envelope(&state, &next_s, envelope);
                                        let sub_id = next_s.attach_client(
                                            client_id,
                                            out_tx.clone(),
                                            Arc::clone(&known),
                                            sub_filter,
                                            None,
                                        );
                                        if last_media_kbps > 0 {
                                            next_s.apply_last_mile_kbps(last_media_kbps);
                                        }
                                        active = Some((next_id, next_s, sub_id));
                                        broadcast_collab_for_tab(&state, next_id);
                                    } else {
                                        let envelope = state.multiplayer.envelope_viewport(None);
                                        if let Ok((new_id, fresh)) = open_tab_session(
                                            &state,
                                            &start_url,
                                            envelope.0,
                                            envelope.1,
                                            envelope.2,
                                        ).await {
                                            let pushed = {
                                                let mut pool = state.tab_pool.lock().unwrap();
                                                if pool.shutting_down {
                                                    false
                                                } else {
                                                    pool.tabs.push(TabEntry::tab(new_id, Arc::clone(&fresh)));
                                                    pool.active_tab_id = new_id;
                                                    true
                                                }
                                            };
                                            if !pushed {
                                                fresh.shutdown().await;
                                                break SessionExit::Normal;
                                            }
                                            state.multiplayer.set_tab(peer_id, new_id);
                                            state.bump_tab_list();
                                            send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                            let sub_id = fresh.attach_client(
                                                client_id,
                                                out_tx.clone(),
                                                Arc::clone(&known),
                                                sub_filter,
                                                None,
                                            );
                                            if last_media_kbps > 0 {
                                                fresh.apply_last_mile_kbps(last_media_kbps);
                                            }
                                            active = Some((new_id, fresh, sub_id));
                                            broadcast_collab_for_tab(&state, new_id);
                                        }
                                    }
                                } else {
                                    state.bump_tab_list();
                                    send_tab_list(&state, &out_tx, &mut last_tab_list_bytes, true);
                                }
                                tokio::spawn(async move {
                                    closed_session.shutdown().await;
                                });
                            }
                        }
                        ClientMessage::MediaFeedback {
                            last_mile_kbps,
                            supported_codecs,
                            request_keyframe_surface_id,
                        } => {
                            last_media_kbps = last_mile_kbps;
                            state.chrome_bridge.send_fire_and_forget(json!({
                                "cmd": "media_hints",
                                "target_kbps": last_mile_kbps,
                                "supported_codecs": supported_codecs,
                                "request_keyframe_surface_id": request_keyframe_surface_id as f64,
                            }));
                            if let Some((_, s, _)) = &active {
                                s.apply_last_mile_kbps(last_mile_kbps);
                            }
                        }
                        ClientMessage::PointerEvent {
                            seq,
                            kind,
                            button,
                            x,
                            y,
                            modifiers,
                        } => {
                            state.multiplayer.update_pointer(peer_id, kind, button, x, y);
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message_from(
                                    client_id,
                                    ClientMessage::PointerEvent {
                                        seq,
                                        kind,
                                        button,
                                        x,
                                        y,
                                        modifiers,
                                    },
                                );
                            }
                        }
                        ClientMessage::KeyEvent {
                            seq,
                            kind,
                            modifiers,
                            code,
                            key,
                            text,
                        } => {
                            if kind == bvs_proto::KeyKind::Down
                                && state.multiplayer.note_typing(peer_id)
                            {
                                multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                            }
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message_from(
                                    client_id,
                                    ClientMessage::KeyEvent {
                                        seq,
                                        kind,
                                        modifiers,
                                        code,
                                        key,
                                        text,
                                    },
                                );
                            }
                        }
                        ClientMessage::ClipboardPaste { text } => {
                            if !text.is_empty() && state.multiplayer.note_typing(peer_id) {
                                multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                            }
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message_from(
                                    client_id,
                                    ClientMessage::ClipboardPaste { text },
                                );
                            }
                        }
                        ClientMessage::Navigate { url } => {
                            let cur_tid = active.as_ref().map(|(tid, _, _)| *tid);
                            if let Some(envelope) = state.multiplayer.reset_tab_scroll(cur_tid) {
                                state.tab_pool.lock().unwrap().last_viewport = envelope;
                                if let Some((_, s, _)) = &active {
                                    apply_envelope(&state, s, envelope);
                                }
                            }
                            if let Some((tid, s, _)) = &active {
                                let normalized = normalize_url(&url);
                                if state.chrome_bridge.has_chrome_host()
                                    && tab_link::tab_has_site_lock(&state, *tid)
                                {
                                    state.chrome_bridge.send_fire_and_forget(json!({
                                        "cmd": "owner_navigate",
                                        "tab_id": tid,
                                        "url": normalized,
                                    }));
                                } else {
                                    s.handle_client_message_from(
                                        client_id,
                                        ClientMessage::Navigate { url: normalized },
                                    );
                                }
                            }
                        }
                        ClientMessage::NavAction { action } => {
                            let cur_tid = active.as_ref().map(|(tid, _, _)| *tid);
                            if let Some(envelope) = state.multiplayer.reset_tab_scroll(cur_tid) {
                                state.tab_pool.lock().unwrap().last_viewport = envelope;
                                if let Some((_, s, _)) = &active {
                                    apply_envelope(&state, s, envelope);
                                }
                            }
                            if let Some((tid, s, _)) = &active {
                                let owner_action = match action {
                                    bvs_proto::NavActionKind::Back => Some("back"),
                                    bvs_proto::NavActionKind::Forward => Some("forward"),
                                    bvs_proto::NavActionKind::Reload => Some("reload"),
                                };
                                if let Some(act) = owner_action
                                    && state.chrome_bridge.has_chrome_host()
                                    && tab_link::tab_has_site_lock(&state, *tid)
                                {
                                    state.chrome_bridge.send_fire_and_forget(json!({
                                        "cmd": "owner_nav_action",
                                        "tab_id": tid,
                                        "action": act,
                                    }));
                                } else {
                                    s.handle_client_message_from(
                                        client_id,
                                        ClientMessage::NavAction { action },
                                    );
                                }
                            }
                        }
                        other => {
                            if let Some((_, s, _)) = &active {
                                s.handle_client_message_from(client_id, other);
                            }
                        }
                    }
                    }
                    Err(err) => {
                        tracing::warn!(%session_id, %err, "invalid BVS client message");
                    }
                }
            }
        }
    };

    let last_tab_id = active.as_ref().map(|(tid, _, _)| *tid);
    if let Some((_, s, sub_id)) = active.take() {
        s.release_client_input(client_id);
        s.detach_if(sub_id);
    }
    let left = state.multiplayer.leave(peer_id, last_tab_id);
    for (tid, frame) in state.collab.clear_peer_typing(peer_id) {
        state.multiplayer.broadcast_to_tab(tid, &frame);
    }
    if left.was_seated && state.multiplayer.active_seat_count() > 0 {
        let (w, h, dpr) = left.envelope_viewport;
        let active_session = {
            let mut pool = state.tab_pool.lock().unwrap();
            pool.last_viewport = (w, h, dpr);
            pool.active_session().map(|(_, s)| s)
        };
        if let Some(s) = active_session {
            tracing::info!(
                %session_id,
                viewport_w = w,
                viewport_h = h,
                "resizing shared viewport to remaining multiplayer seats after disconnect"
            );
            s.handle_client_message(ClientMessage::ViewportResize {
                viewport_w: w,
                viewport_h: h,
                dpr,
            });
        }
    }
    exit
}

/// Whether a client's hello shows it runs inside one of this browser's own tabs.
async fn is_self_nested(state: &AppState, client_name: &str) -> bool {
    let Some(token) = parse_client_token(client_name) else {
        return false;
    };
    let open_sessions: Vec<Arc<ChromiumSession>> = {
        let pool = state.tab_pool.lock().unwrap();
        pool.tabs.iter().map(|t| Arc::clone(&t.session)).collect()
    };
    futures_util::future::join_all(open_sessions.iter().map(|s| s.has_client_token(token)))
        .await
        .into_iter()
        .any(|matched| matched)
}

#[allow(clippy::too_many_arguments)]
async fn drive_synthetic_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
    read_only: bool,
    viewer_name: Option<String>,
    viewer_avatar: Option<Value>,
    session_policy: ViewerSessionPolicy,
) -> SessionExit {
    let peer = match state.multiplayer.join_with_policy(
        out_tx.clone(),
        read_only,
        None,
        viewer_name.as_deref(),
        viewer_avatar,
        session_policy.viewer_id,
        session_policy.viewer_sub,
        session_policy.mode,
        Some(encode_server_message(&hello_ack(session_id))),
    ) {
        Ok(joined) => joined,
        Err(conflict) => {
            tracing::info!(
                %session_id,
                other_count = conflict.other_count,
                ?conflict.other_viewport,
                "rejecting concurrent same-user synthetic viewer until user chooses takeover or share"
            );
            return SessionExit::SessionConflict(conflict.close_reason());
        }
    };
    let peer_id = peer.peer_id;
    let mut evict_rx = peer.evict_rx;

    // Start one shared tick loop for the synthetic room so all multiplayer peers share one
    // synchronized synthetic scene.
    {
        let mut room = state.synthetic_room.lock().unwrap();
        if !room.tick_started {
            room.tick_started = true;
            let tick_room = Arc::clone(&state.synthetic_room);
            tokio::spawn(async move {
                let mut tick_interval = tokio::time::interval(Duration::from_millis(100));
                tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tick_interval.tick().await;
                    let mut guard = tick_room.lock().unwrap();
                    if guard.subscribers.is_empty() {
                        continue;
                    }
                    let batch = guard.producer.tick();
                    guard.broadcast(&batch);
                }
            });
        }
    }

    let mut attached = false;

    let exit = loop {
        let data = tokio::select! {
            evicted = &mut evict_rx => {
                break match evicted {
                    Ok(multiplayer::EvictReason::TakenOver) => SessionExit::TakenOver,
                    _ => SessionExit::Normal,
                };
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break SessionExit::Normal;
                };
                data
            }
        };
        match decode_client_message(&data) {
            Ok(msg) => {
                let can_control = state.multiplayer.can_control(peer_id);
                if !can_control
                    && !matches!(
                        msg,
                        ClientMessage::ClientHello { .. }
                            | ClientMessage::ViewportResize { .. }
                            | ClientMessage::PresenceUpdate { .. }
                            | ClientMessage::MultiplayerScroll { .. }
                            | ClientMessage::CollabAction { .. }
                    )
                {
                    continue;
                }
                match msg {
                    ClientMessage::ClientHello {
                        viewport_w,
                        viewport_h,
                        dpr,
                        client_name,
                    } => {
                        tracing::info!(
                            %session_id,
                            %client_name,
                            viewport_w,
                            viewport_h,
                            dpr,
                            read_only,
                            peer_id,
                            "synthetic client hello"
                        );
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(1),
                        );
                        let mut room = state.synthetic_room.lock().unwrap();
                        if can_control {
                            let resized = room.producer.resize(envelope.0, envelope.1, envelope.2);
                            room.broadcast(&resized);
                        }
                        room.attach(peer_id, out_tx.clone());
                        attached = true;
                        broadcast_collab_for_tab(&state, 1);
                    }
                    ClientMessage::ViewportResize {
                        viewport_w,
                        viewport_h,
                        dpr,
                    } => {
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(1),
                        );
                        if can_control {
                            let mut room = state.synthetic_room.lock().unwrap();
                            let out = room.producer.resize(envelope.0, envelope.1, envelope.2);
                            room.broadcast(&out);
                        }
                    }
                    ClientMessage::PresenceUpdate {
                        name,
                        cursor_visible,
                    } => {
                        state.multiplayer.update_presence(peer_id, &name, cursor_visible);
                    }
                    ClientMessage::MultiplayerScroll { scroll_y } => {
                        let metrics = state.synthetic_room.lock().unwrap().last_scene_metrics;
                        if let Some((vp_h, content_h)) = metrics {
                            state.multiplayer.observe_scene_metrics(1, vp_h, content_h);
                        }
                        if let Some(envelope) =
                            state.multiplayer.set_scroll(peer_id, scroll_y, Some(1))
                            && can_control
                        {
                            let mut room = state.synthetic_room.lock().unwrap();
                            let out = room.producer.resize(envelope.0, envelope.1, envelope.2);
                            room.broadcast(&out);
                        }
                    }
                    ClientMessage::CollabAction { payload_json } => {
                        if let Some(author) = state.multiplayer.peer_identity(peer_id)
                            && let Some((tid, _)) =
                                state.collab.apply_action(&author, None, 1, &payload_json)
                        {
                            broadcast_collab_for_tab(&state, tid);
                        }
                    }
                    ClientMessage::Navigate { url } => {
                        if let Some(envelope) = state.multiplayer.reset_tab_scroll(Some(1)) {
                            let mut room = state.synthetic_room.lock().unwrap();
                            let out = room.producer.resize(envelope.0, envelope.1, envelope.2);
                            room.broadcast(&out);
                        }
                        let mut room = state.synthetic_room.lock().unwrap();
                        let out = room.producer.navigate(&url);
                        room.broadcast(&out);
                    }
                    ClientMessage::PointerEvent {
                        seq,
                        kind,
                        button,
                        x,
                        y,
                        ..
                    } => {
                        state.multiplayer.update_pointer(peer_id, kind, button, x, y);
                        let mut room = state.synthetic_room.lock().unwrap();
                        room.note_ack(peer_id, seq);
                        let out = room.producer.handle_pointer(seq, kind, button, x, y);
                        room.broadcast(&out);
                    }
                    ClientMessage::ScrollEvent {
                        seq,
                        scroll_id,
                        delta_y,
                        predicted_y,
                        ..
                    } => {
                        let mut room = state.synthetic_room.lock().unwrap();
                        room.note_ack(peer_id, seq);
                        let out = room
                            .producer
                            .handle_scroll(seq, scroll_id, delta_y, predicted_y);
                        room.broadcast(&out);
                    }
                    ClientMessage::KeyEvent {
                        seq,
                        kind,
                        key,
                        text,
                        ..
                    } => {
                        if kind == bvs_proto::KeyKind::Down
                            && state.multiplayer.note_typing(peer_id)
                        {
                            multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        let mut room = state.synthetic_room.lock().unwrap();
                        room.note_ack(peer_id, seq);
                        let out = room.producer.handle_key(seq, kind, &key, &text);
                        room.broadcast(&out);
                    }
                    ClientMessage::NavAction { action } => {
                        let mut room = state.synthetic_room.lock().unwrap();
                        let out = room.producer.nav_action(action);
                        room.broadcast(&out);
                    }
                    ClientMessage::ClipboardPaste { text } => {
                        if !text.is_empty() && state.multiplayer.note_typing(peer_id) {
                            multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        let mut room = state.synthetic_room.lock().unwrap();
                        let out = room
                            .producer
                            .handle_key(0, bvs_proto::KeyKind::Down, "", &text);
                        room.broadcast(&out);
                    }
                    ClientMessage::TabCreate { .. }
                    | ClientMessage::TabSelect { .. }
                    | ClientMessage::TabClose { .. }
                    | ClientMessage::A11yAction { .. }
                    | ClientMessage::FindInPage { .. }
                    | ClientMessage::SelectOption { .. }
                    | ClientMessage::ContextMenuRequest { .. }
                    | ClientMessage::MediaFeedback { .. } => {}
                }
            }
            Err(err) => {
                tracing::warn!(%session_id, %err, "invalid BVS client message");
            }
        }
    };

    if attached {
        state.synthetic_room.lock().unwrap().detach(peer_id);
    }
    let left = state.multiplayer.leave(peer_id, Some(1));
    for (tid, frame) in state.collab.clear_peer_typing(peer_id) {
        state.multiplayer.broadcast_to_tab(tid, &frame);
    }
    if left.was_seated && state.multiplayer.active_seat_count() > 0 {
        let (w, h, dpr) = left.envelope_viewport;
        let mut room = state.synthetic_room.lock().unwrap();
        let out = room.producer.resize(w, h, dpr);
        room.broadcast(&out);
    }
    exit
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_requests_that_change_the_browser_are_input() {
        assert!(is_user_input_request(&Method::POST, "/api/tabs"));
        assert!(is_user_input_request(&Method::DELETE, "/api/tabs/3"));
        assert!(is_user_input_request(&Method::PUT, "/api/permissions"));
        assert!(is_user_input_request(&Method::POST, "/api/extensions/abc/action"));
        assert!(!is_user_input_request(&Method::GET, "/api/tabs"));
        assert!(!is_user_input_request(&Method::GET, "/api/activity"));
        // Sent by every viewer as it connects, whether or not anyone is there.
        assert!(!is_user_input_request(&Method::POST, "/api/environment"));
        assert!(!is_user_input_request(&Method::POST, "/healthz"));
    }

    #[test]
    fn origin_authority_normalization_matches_same_origin() {
        let (auth, port) = extract_origin_authority("https://Browsish.Example.com:443").unwrap();
        assert_eq!(auth, "browsish.example.com");
        assert_eq!(normalize_authority("browsish.example.com", port), auth);
        assert_eq!(normalize_authority("browsish.example.com:443", port), auth);
        assert_ne!(normalize_authority("evil.example.com", port), auth);

        let (local, lport) = extract_origin_authority("http://127.0.0.1:4747").unwrap();
        assert_eq!(local, "127.0.0.1:4747");
        assert_eq!(normalize_authority("127.0.0.1:4747", lport), local);
        assert_ne!(normalize_authority("127.0.0.1:4748", lport), local);
        assert!(extract_origin_authority("null").is_none());
    }

    #[test]
    fn bearer_and_query_token_validation() {
        assert!(check_bearer_or_query_token("s3cr3t", Some("Bearer s3cr3t"), None));
        assert!(check_bearer_or_query_token("s3cr3t", None, Some("tab=1&token=s3cr3t")));
        assert!(!check_bearer_or_query_token("s3cr3t", Some("Bearer wrong"), None));
        assert!(!check_bearer_or_query_token("s3cr3t", None, Some("tab=1")));
    }

    #[test]
    fn parse_client_token_extracts_valid_tokens_only() {
        assert_eq!(
            parse_client_token("browsish-web-offscreen-worker#a1b2c3d4-e5f6"),
            Some("a1b2c3d4-e5f6")
        );
        assert_eq!(parse_client_token("browsish-web-canvaskit"), None);
        assert_eq!(parse_client_token("client#short"), None);
        assert_eq!(parse_client_token("client#bad space token"), None);
    }

    fn test_session() -> Arc<ChromiumSession> {
        let (session, _handle) = ChromiumSession::from_in_process(
            "about:blank",
            BrowserDisplay::new(),
            None,
            None,
            None,
            |_| {},
            || {},
        );
        Arc::new(session)
    }

    fn surface(tab_id: u32, kind: TabKind) -> TabEntry {
        TabEntry {
            tab_id,
            session: test_session(),
            kind,
            extension_id: Some("hmaofbgpjonamenppkpekefbacnbpmll".into()),
        }
    }

    #[tokio::test]
    async fn page_viewers_show_browser_tabs_and_surface_viewers_show_surfaces() {
        let popup = 1 << 30;
        let panel = popup + 1;
        let mut pool = TabPool::default();
        pool.tabs.push(surface(popup, TabKind::ExtensionPopup));
        pool.tabs.push(surface(panel, TabKind::ExtensionSidePanel));
        pool.tabs.push(surface(panel + 1, TabKind::OffscreenDocument));
        assert!(pool.active_session().is_none(), "a popup is never the page");

        pool.tabs.push(TabEntry::tab(1, test_session()));
        pool.tabs.push(TabEntry::tab(2, test_session()));
        assert_eq!(pool.active_session().map(|(id, _)| id), Some(1));
        pool.active_tab_id = 2;
        assert_eq!(pool.active_session().map(|(id, _)| id), Some(2));

        assert!(pool.surface_session(popup).is_some());
        assert!(pool.surface_session(panel).is_some());
        assert!(pool.surface_session(panel + 1).is_none());
        assert!(pool.surface_session(2).is_none());
    }

    #[tokio::test]
    async fn closing_the_last_tab_never_activates_a_surface() {
        let mut pool = TabPool::default();
        pool.tabs.push(TabEntry::tab(1, test_session()));
        pool.tabs.push(surface(1 << 30, TabKind::ExtensionPopup));
        pool.active_tab_id = 1;

        let removed = pool.remove(1).expect("tab 1 was open");
        assert!(removed.was_active);
        assert!(removed.next_active.is_none());
        assert_eq!(pool.active_tab_id, 0);
    }

    #[test]
    fn content_disposition_encodes_ascii_and_unicode_filenames() {
        let plain = format_attachment_content_disposition("report.pdf");
        assert_eq!(
            plain,
            "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"
        );
        let unicode = format_attachment_content_disposition("résumé 2026\u{202f}PM.txt");
        assert!(unicode.is_ascii());
        assert!(unicode.contains("filename=\"r_sum_ 2026_PM.txt\""));
        assert!(unicode.contains("filename*=UTF-8''r%C3%A9sum%C3%A9%202026%E2%80%AFPM.txt"));
        let unsafe_name = format_attachment_content_disposition("bad\"name\\;\r\n.bin");
        assert!(unsafe_name.is_ascii());
        assert!(!unsafe_name.contains('\r'));
        assert!(!unsafe_name.contains('\n'));
    }

    #[test]
    fn download_store_deduplicates_and_lists_newest_first() {
        let store = DownloadStore::new();
        let mut rx = store.subscribe();
        let first = store.register("g1".into(), PathBuf::from("/tmp/g1"), "a.txt".into(), 10);
        assert!(first.is_some());
        assert!(
            store
                .register("g1".into(), PathBuf::from("/tmp/g1"), "download.bin".into(), 10)
                .is_none(),
            "duplicate download_id must be ignored"
        );
        assert!(store
            .register("g2".into(), PathBuf::from("/tmp/g2"), "a.txt".into(), 20)
            .is_some());
        let listed = store.list();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].download_id, "g2");
        assert_eq!(listed[1].download_id, "g1");
        assert_eq!(rx.try_recv().unwrap().download_id, "g1");
        assert_eq!(rx.try_recv().unwrap().download_id, "g2");
        assert!(rx.try_recv().is_err());
    }
}
