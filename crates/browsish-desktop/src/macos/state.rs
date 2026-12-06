use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bvs_proto::{
    ClientMessage, CursorKind, KeyKind, NavActionKind, PointerKind, Rect, SelectOptionItem,
    ServerMessage, TabInfo, TabKind,
};
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, MainThreadMarker, sel};
use objc2_app_kit::{
    NSAlert, NSApplication, NSBackingStoreType, NSBezelStyle, NSButton, NSColor,
    NSControlStateValueOn, NSCursor, NSEventModifierFlags, NSFont, NSImage, NSImageScaling,
    NSImageView, NSLayoutConstraint, NSLineBreakMode, NSMenu, NSMenuItem, NSPasteboard,
    NSPasteboardTypeString, NSStackView, NSTextAlignment, NSTextField, NSTextFieldBezelStyle,
    NSView, NSWindow, NSWindowOrderingMode, NSWindowStyleMask,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSData, NSString};
use skia_safe::{
    Color, Font as SkFont, FontMgr, Paint as SkPaint, PaintStyle, PathBuilder, RRect,
    Rect as SkRect,
};

use crate::cloud::CloudInstance;
use crate::config::{DEFAULT_REMOTE_HOST, DesktopConfig, RemoteEndpoint, StoredCloudSession};
use crate::exit_node::{ExitNodeHandle, ExitNodeState, exit_node_ws_url_for_base};
use crate::extensions::{ExtensionRecord, SurfaceSlot};
use crate::favicon::{decode_data_url, resolve_favicon_url};
use crate::macos::actions::BrowsishActionTarget;
use crate::macos::metal::MetalSkiaContext;
use crate::macos::metal_view::BrowsishMetalView;
use crate::macos::surface_view::BrowsishSurfaceView;
use crate::renderer::BvsRenderer;
use crate::transport::{ConnectionState, TransportEvent, TransportHandle};

const SCROLL_WIRE_INTERVAL_MS: u128 = 33;
pub const SIDEBAR_EXPANDED_WIDTH: f64 = 232.0;
pub const SIDE_PANEL_EXPANDED_WIDTH: f64 = 340.0;
const PANEL_ANIM_SECS: f32 = 0.18;

#[derive(Debug, Clone)]
pub struct PanelAnim {
    pub from: f64,
    pub to: f64,
    pub started_at: Instant,
    pub duration_secs: f32,
}

impl PanelAnim {
    pub fn start(from: f64, to: f64) -> Self {
        Self {
            from,
            to,
            started_at: Instant::now(),
            duration_secs: PANEL_ANIM_SECS,
        }
    }

    /// Ease-out cubic interpolation; returns `(current_width, finished)`.
    pub fn sample(&self, now: Instant) -> (f64, bool) {
        let t = (now.saturating_duration_since(self.started_at).as_secs_f32() / self.duration_secs)
            .clamp(0.0, 1.0);
        let eased = 1.0 - (1.0 - t).powi(3);
        let cur = self.from + (self.to - self.from) * (eased as f64);
        (cur, t >= 1.0)
    }
}

#[derive(Debug, Clone)]
pub struct PendingScroll {
    pub seq: u64,
    pub scroll_id: u32,
    pub x: f32,
    pub y: f32,
    pub delta_x: f32,
    pub delta_y: f32,
    pub pred_x: f32,
    pub pred_y: f32,
}

#[derive(Debug, Clone)]
pub struct ContextMenuState {
    pub link_url: String,
    pub selection_text: String,
    pub is_editable: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(Debug, Clone)]
pub struct SidebarTabTarget {
    pub cloud_instance_index: Option<usize>,
    pub tab_id: u32,
}

pub struct SurfaceRuntime {
    pub tab_id: u32,
    pub extension_id: String,
    pub renderer: BvsRenderer,
    pub metal: MetalSkiaContext,
    pub view: Retained<BrowsishSurfaceView>,
    pub popup_window: Option<Retained<NSWindow>>,
    pub last_scene_size: Option<(f32, f32)>,
    pub input_seq: u64,
}

pub enum StatusClickOutcome {
    Menu(Retained<NSMenu>, CGPoint, Retained<NSView>),
    PromptConnect {
        mtm: MainThreadMarker,
        prefill: String,
    },
}

const MAX_PARKED_SESSIONS: usize = 6;

/// Live background cloud browser session kept connected so switching between
/// browsers in the sidebar is instant (0 ms) and never disconnects prior instances.
pub struct ParkedBrowserSession {
    pub endpoint: Option<RemoteEndpoint>,
    pub transport: TransportHandle,
    pub transport_rx: std::sync::mpsc::Receiver<TransportEvent>,
    pub wake_flag: Arc<AtomicBool>,
    pub renderer: BvsRenderer,
    pub conn_state: ConnectionState,
    pub connect_started_at: Instant,
    pub conn_state_since: Instant,
    pub extensions: Vec<ExtensionRecord>,
    pub tabs: Vec<TabInfo>,
    pub active_tab_id: u32,
    pub current_url: String,
    pub current_title: String,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub is_loading: bool,
    pub last_viewport_sent: (f32, f32, f32),
    pub last_used_at: Instant,
}

pub struct AppState {
    pub mtm: MainThreadMarker,
    pub config: DesktopConfig,
    pub endpoint: Option<RemoteEndpoint>,
    pub transport: TransportHandle,
    pub transport_rx: std::sync::mpsc::Receiver<TransportEvent>,
    pub wake_flag: Arc<AtomicBool>,
    pub wake_ui: Arc<dyn Fn() + Send + Sync>,
    pub parked_sessions: HashMap<String, ParkedBrowserSession>,
    pub renderer: BvsRenderer,
    pub metal: MetalSkiaContext,

    pub window: Retained<NSWindow>,
    pub metal_view: Retained<BrowsishMetalView>,
    pub url_field: Retained<NSTextField>,
    pub back_btn: Retained<NSButton>,
    pub fwd_btn: Retained<NSButton>,
    pub reload_btn: Retained<NSButton>,
    pub ext_strip_stack: Retained<NSStackView>,
    pub ext_toolbar_buttons: Vec<(String, Retained<NSButton>)>,
    pub ext_menu_btn: Retained<NSButton>,
    pub exit_node_btn: Retained<NSButton>,
    pub exit_node: ExitNodeHandle,
    pub last_exit_node_label: String,
    pub status_btn: Retained<NSButton>,

    // Collapsible left sidebar (grouped by browser with favicons)
    pub sidebar_view: Retained<NSView>,
    pub sidebar_sep: Retained<NSView>,
    pub sidebar_width: Retained<NSLayoutConstraint>,
    pub sidebar_stack: Retained<NSStackView>,
    pub sidebar_rows: Vec<Retained<NSView>>,
    pub sidebar_tab_targets: Vec<SidebarTabTarget>,
    pub sidebar_open: bool,
    pub sidebar_anim: Option<PanelAnim>,

    // Docked right extension side panel
    pub side_panel_view: Retained<NSView>,
    pub side_panel_sep: Retained<NSView>,
    pub side_panel_width: Retained<NSLayoutConstraint>,
    pub side_panel_title: Retained<NSTextField>,
    pub side_panel_icon: Retained<NSImageView>,
    pub side_panel_host: Retained<NSView>,
    pub side_panel_open: bool,
    pub side_panel_anim: Option<PanelAnim>,

    // Extension state & live surfaces
    pub extensions: Vec<ExtensionRecord>,
    pub popup_surface: Option<SurfaceRuntime>,
    pub side_panel_surface: Option<SurfaceRuntime>,

    // Find bar
    pub find_field: Retained<NSTextField>,
    pub find_count_label: Retained<NSTextField>,
    pub find_bar_height: Retained<NSLayoutConstraint>,
    pub find_bar_view: Retained<NSView>,
    pub find_open: bool,
    pub action_target: Retained<BrowsishActionTarget>,

    // Connection & cloud browser state
    pub conn_state: ConnectionState,
    pub connect_started_at: Instant,
    pub conn_state_since: Instant,
    pub status_anim_ticks: u64,
    pub cloud_session: Option<StoredCloudSession>,
    pub cloud_instances: Vec<CloudInstance>,
    pub active_cloud_slug: Option<String>,
    pub cloud_instance_tabs: HashMap<String, Vec<TabInfo>>,

    // Active browser tabs & favicons
    pub tabs: Vec<TabInfo>,
    pub active_tab_id: u32,
    pub favicon_cache: HashMap<String, Option<Retained<NSImage>>>,
    pub favicon_in_flight: HashSet<String>,
    pub default_globe_icon: Option<Retained<NSImage>>,

    pub current_url: String,
    pub current_title: String,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub is_loading: bool,

    pub input_seq: u64,
    pub pending_scroll: Option<PendingScroll>,
    pub last_scroll_flush: Instant,
    pub last_move_sent: Instant,
    pub last_pointer_view: Option<(f32, f32)>,
    pub last_context_menu: Option<ContextMenuState>,
    pub last_select_options: Vec<SelectOptionItem>,
    pub last_viewport_sent: (f32, f32, f32),
    pub show_hud: bool,
    pub hud_font: SkFont,
}

thread_local! {
    static APP_STATE: RefCell<Option<AppState>> = const { RefCell::new(None) };
}

pub fn install_app_state(state: AppState) {
    APP_STATE.with(|cell| {
        *cell.borrow_mut() = Some(state);
    });
}

pub fn with_app<R>(f: impl FnOnce(&mut AppState) -> R) -> Option<R> {
    APP_STATE.with(|cell| {
        let Ok(mut guard) = cell.try_borrow_mut() else {
            return None;
        };
        guard.as_mut().map(f)
    })
}

impl AppState {
    pub fn make_hud_font() -> SkFont {
        let fm = FontMgr::new();
        let tf = fm
            .match_family_style("SF Pro Text", skia_safe::FontStyle::normal())
            .or_else(|| fm.match_family_style("Helvetica Neue", skia_safe::FontStyle::normal()))
            .or_else(|| fm.match_family_style("Menlo", skia_safe::FontStyle::normal()))
            .or_else(|| fm.legacy_make_typeface(None, skia_safe::FontStyle::normal()));
        match tf {
            Some(tf) => SkFont::from_typeface(tf, 12.0),
            None => SkFont::default(),
        }
    }

    pub fn make_default_globe_icon() -> Option<Retained<NSImage>> {
        let img = NSImage::imageWithSystemSymbolName_accessibilityDescription(
            &NSString::from_str("globe"),
            Some(&NSString::from_str("Website")),
        )?;
        img.setSize(CGSize::new(15.0, 15.0));
        Some(img)
    }

    pub fn next_seq(&mut self) -> u64 {
        self.input_seq = self.input_seq.wrapping_add(1);
        self.input_seq
    }

    pub fn viewport_metrics(&self) -> (f32, f32, f32) {
        let bounds = self.metal_view.bounds();
        let w = (bounds.size.width as f32).max(1.0);
        let h = (bounds.size.height as f32).max(1.0);
        let dpr = (self.window.backingScaleFactor() as f32).max(1.0);
        (w, h, dpr)
    }

    pub fn on_metal_view_resized(&mut self) {
        // While a sidebar/side-panel slide animation is running, avoid spamming remote Chrome
        // with 60 ViewportResize frames/sec; send one clean ViewportResize when animation settles.
        let animating = self.sidebar_anim.is_some() || self.side_panel_anim.is_some();
        if !animating {
            self.sync_viewport_if_changed();
        }
        self.render_now(true);
    }

    pub fn sync_viewport_if_changed(&mut self) {
        let (w, h, dpr) = self.viewport_metrics();
        let (pw, ph, pdpr) = self.last_viewport_sent;
        if (w - pw).abs() > 0.5 || (h - ph).abs() > 0.5 || (dpr - pdpr).abs() > 0.01 {
            self.last_viewport_sent = (w, h, dpr);
            self.transport.update_viewport(w, h, dpr);
            self.renderer.dirty = true;
        }
    }

    pub fn view_point_to_scene(&self, vx: f32, vy: f32) -> (f32, f32) {
        let (vw, vh, _) = self.viewport_metrics();
        let fit = self.renderer.current_scene_fit(vw, vh);
        self.renderer.zoom.view_to_scene(fit, vx, vy)
    }

    pub fn drain_transport(&mut self) {
        self.wake_flag.store(false, Ordering::Release);

        let mut events = Vec::new();
        while let Ok(ev) = self.transport_rx.try_recv() {
            events.push(ev);
        }
        if events.is_empty() {
            return;
        }

        let mut popup_context_menu: Option<(f32, f32)> = None;
        let mut popup_select: Option<(Rect, i32)> = None;
        let mut need_sidebar_rebuild = false;
        let mut need_status_update = false;
        let mut dirty_surfaces = [false; 2];

        for ev in events {
            match ev {
                TransportEvent::BringToFront => {
                    let app = NSApplication::sharedApplication(self.mtm);
                    #[allow(deprecated)]
                    app.activateIgnoringOtherApps(true);
                    self.window.makeKeyAndOrderFront(None);
                }
                TransportEvent::State(st) => {
                    let was_connected = matches!(
                        self.conn_state,
                        ConnectionState::Connected { .. }
                            | ConnectionState::WaitingForFirstFrame { .. }
                    );
                    if st != self.conn_state {
                        self.conn_state_since = Instant::now();
                    }
                    self.conn_state = st.clone();
                    if matches!(st, ConnectionState::Connected { .. }) {
                        if let Some(slug) = &self.active_cloud_slug {
                            if let Some(inst) =
                                self.cloud_instances.iter_mut().find(|i| &i.slug == slug)
                            {
                                if !inst.running {
                                    inst.running = true;
                                    need_sidebar_rebuild = true;
                                }
                            }
                        }
                    }
                    if matches!(
                        st,
                        ConnectionState::WaitingForFirstFrame { .. }
                            | ConnectionState::Connected { .. }
                    ) && !was_connected
                    {
                        self.sync_viewport_if_changed();
                    }
                    need_status_update = true;
                    self.renderer.dirty = true;
                }
                TransportEvent::CloudReady {
                    session,
                    instances,
                    active_slug,
                } => {
                    self.config.save_cloud_session(session.clone());
                    self.cloud_session = Some(session);
                    self.cloud_instances = instances;
                    self.active_cloud_slug = Some(active_slug);
                    self.sync_exit_node_target();
                    need_status_update = true;
                    need_sidebar_rebuild = true;
                }
                TransportEvent::CloudInstanceTabs { slug, tabs } => {
                    for t in &tabs {
                        self.ensure_favicon_requested(&t.favicon_url, &t.url);
                    }
                    self.cloud_instance_tabs.insert(slug, tabs);
                    need_sidebar_rebuild = true;
                }
                TransportEvent::FaviconLoaded { url, bytes } => {
                    self.favicon_in_flight.remove(&url);
                    let img = image_from_bytes(&bytes, 16.0);
                    self.favicon_cache.insert(url, img);
                    need_sidebar_rebuild = true;
                }
                TransportEvent::ExtensionsLoaded(exts) => {
                    self.extensions = exts;
                    self.rebuild_extension_toolbar();
                    self.update_side_panel_header();
                }
                TransportEvent::SurfaceMessage {
                    slot,
                    tab_id,
                    msg,
                    wire_bytes,
                } => {
                    self.handle_surface_server_msg(slot, tab_id, msg, wire_bytes);
                    dirty_surfaces[if slot == SurfaceSlot::Popup { 0 } else { 1 }] = true;
                }
                TransportEvent::SurfaceClosed { slot, tab_id } => {
                    self.handle_surface_closed(slot, tab_id);
                }
                TransportEvent::Message { msg, wire_bytes } => match msg {
                    ServerMessage::HelloAck { .. } => {
                        self.sync_viewport_if_changed();
                    }
                    ServerMessage::PageMeta {
                        url,
                        title,
                        cursor,
                        can_go_back,
                        can_go_forward,
                        is_loading,
                    } => {
                        self.renderer.last_server_cursor = cursor;
                        self.current_url = url;
                        self.current_title = title;
                        self.can_go_back = can_go_back;
                        self.can_go_forward = can_go_forward;
                        self.is_loading = is_loading;
                        self.update_nav_ui();
                        self.apply_cursor_at_last_pointer();
                    }
                    ServerMessage::TabList {
                        active_tab_id,
                        tabs,
                    } => {
                        let mut page_tabs = Vec::new();
                        let mut popup_target: Option<TabInfo> = None;
                        let mut side_panel_target: Option<TabInfo> = None;

                        for t in tabs {
                            match t.kind {
                                TabKind::Tab => page_tabs.push(t),
                                TabKind::ExtensionPopup => popup_target = Some(t),
                                TabKind::ExtensionSidePanel => side_panel_target = Some(t),
                                TabKind::OffscreenDocument => {}
                            }
                        }

                        if self.active_tab_id != active_tab_id {
                            self.renderer.scroll.reset();
                            self.pending_scroll = None;
                            self.transport.refresh_extensions();
                        }
                        for t in &page_tabs {
                            self.ensure_favicon_requested(&t.favicon_url, &t.url);
                        }
                        self.active_tab_id = active_tab_id;
                        if let Some(slug) = &self.active_cloud_slug {
                            self.cloud_instance_tabs
                                .insert(slug.clone(), page_tabs.clone());
                        }
                        self.tabs = page_tabs;
                        need_sidebar_rebuild = true;

                        self.sync_extension_surfaces(popup_target, side_panel_target);
                    }
                    ServerMessage::ClipboardCopy { text } => {
                        write_clipboard(&text);
                    }
                    ServerMessage::FindResult {
                        active_match,
                        total_matches,
                    } => {
                        let label = if total_matches == 0 {
                            "0 / 0".to_owned()
                        } else {
                            format!("{active_match} / {total_matches}")
                        };
                        self.find_count_label
                            .setStringValue(&NSString::from_str(&label));
                    }
                    ServerMessage::ContextMenu {
                        x,
                        y,
                        link_url,
                        selection_text,
                        is_editable,
                        can_go_back,
                        can_go_forward,
                    } => {
                        self.last_context_menu = Some(ContextMenuState {
                            link_url,
                            selection_text,
                            is_editable,
                            can_go_back,
                            can_go_forward,
                        });
                        popup_context_menu = Some((x, y));
                    }
                    ServerMessage::SelectPopup {
                        rect,
                        selected_index,
                        options,
                    } => {
                        self.last_select_options = options;
                        popup_select = Some((rect, selected_index));
                    }
                    other => {
                        self.renderer.handle_message(other, wire_bytes);
                    }
                },
            }
        }

        if need_status_update {
            self.update_status_ui();
        }
        if need_sidebar_rebuild {
            self.rebuild_sidebar();
        }
        if self.renderer.dirty {
            self.render_now(false);
        }
        if dirty_surfaces[0] {
            self.render_surface(SurfaceSlot::Popup, false);
        }
        if dirty_surfaces[1] {
            self.render_surface(SurfaceSlot::SidePanel, false);
        }

        if let Some((sx, sy)) = popup_context_menu {
            if let Some((menu, pt, view)) = self.build_native_context_menu(sx, sy) {
                let menu_ptr = Retained::into_raw(menu) as usize;
                let view_ptr = Retained::into_raw(view) as usize;
                DispatchQueue::main().exec_async(move || unsafe {
                    let menu = Retained::from_raw(menu_ptr as *mut NSMenu).unwrap();
                    let view = Retained::from_raw(view_ptr as *mut NSView).unwrap();
                    menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&view));
                });
            }
        }
        if let Some((rect, selected_index)) = popup_select {
            let (menu, pt, view) = self.build_native_select_menu(rect, selected_index);
            let menu_ptr = Retained::into_raw(menu) as usize;
            let view_ptr = Retained::into_raw(view) as usize;
            DispatchQueue::main().exec_async(move || unsafe {
                let menu = Retained::from_raw(menu_ptr as *mut NSMenu).unwrap();
                let view = Retained::from_raw(view_ptr as *mut NSView).unwrap();
                let picked = menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&view));
                if !picked {
                    with_app(|app| {
                        app.transport
                            .send(ClientMessage::SelectOption { index: -1 });
                    });
                }
            });
        }
    }

    /// Drain events from live parked background browser sessions so their renderers,
    /// connection states, and sidebar tab lists stay fresh while you use another browser.
    fn drain_parked_sessions(&mut self) {
        if self.parked_sessions.is_empty() {
            return;
        }
        let mut need_sidebar_rebuild = false;
        let mut newly_running_slugs = Vec::new();
        let mut tab_updates: Vec<(String, Vec<TabInfo>)> = Vec::new();
        let mut favicon_urls = Vec::new();

        for (slug, sess) in self.parked_sessions.iter_mut() {
            sess.wake_flag.store(false, Ordering::Release);
            while let Ok(ev) = sess.transport_rx.try_recv() {
                match ev {
                    TransportEvent::State(st) => {
                        if st != sess.conn_state {
                            sess.conn_state_since = Instant::now();
                        }
                        if matches!(st, ConnectionState::Connected { .. }) {
                            newly_running_slugs.push(slug.clone());
                        }
                        sess.conn_state = st;
                        need_sidebar_rebuild = true;
                    }
                    TransportEvent::ExtensionsLoaded(exts) => {
                        sess.extensions = exts;
                    }
                    TransportEvent::Message { msg, wire_bytes } => {
                        match &msg {
                            ServerMessage::PageMeta {
                                url,
                                title,
                                can_go_back,
                                can_go_forward,
                                is_loading,
                                ..
                            } => {
                                sess.current_url = url.clone();
                                sess.current_title = title.clone();
                                sess.can_go_back = *can_go_back;
                                sess.can_go_forward = *can_go_forward;
                                sess.is_loading = *is_loading;
                            }
                            ServerMessage::TabList {
                                active_tab_id,
                                tabs,
                            } => {
                                sess.active_tab_id = *active_tab_id;
                                sess.tabs = tabs
                                    .iter()
                                    .filter(|t| t.kind == TabKind::Tab)
                                    .cloned()
                                    .collect();
                                for t in &sess.tabs {
                                    favicon_urls.push((t.favicon_url.clone(), t.url.clone()));
                                }
                                tab_updates.push((slug.clone(), sess.tabs.clone()));
                                need_sidebar_rebuild = true;
                            }
                            _ => {}
                        }
                        sess.renderer.handle_message(msg, wire_bytes);
                    }
                    _ => {}
                }
            }
        }

        for slug in newly_running_slugs {
            if let Some(inst) = self.cloud_instances.iter_mut().find(|i| i.slug == slug) {
                if !inst.running {
                    inst.running = true;
                    need_sidebar_rebuild = true;
                }
            }
        }
        for (slug, tabs) in tab_updates {
            self.cloud_instance_tabs.insert(slug, tabs);
        }
        for (furl, purl) in favicon_urls {
            self.ensure_favicon_requested(&furl, &purl);
        }
        if need_sidebar_rebuild {
            self.rebuild_sidebar();
        }
    }

    pub fn tick(&mut self) {
        // Always drain active + parked transports on the 60Hz tick as a deadlock-proof
        // backstop in case a GCD wake callback collided with a modal menu/sheet borrow.
        self.drain_transport();
        self.drain_parked_sessions();
        self.sync_exit_node_ui();

        let now = Instant::now();
        let mut animated_layout = false;
        let mut anim_finished = false;

        if let Some(anim) = self.sidebar_anim.clone() {
            let (w, done) = anim.sample(now);
            self.sidebar_width.setConstant(w);
            animated_layout = true;
            if done {
                self.sidebar_anim = None;
                anim_finished = true;
                if !self.sidebar_open {
                    self.sidebar_view.setHidden(true);
                    self.sidebar_sep.setHidden(true);
                }
            }
        }

        if let Some(anim) = self.side_panel_anim.clone() {
            let (w, done) = anim.sample(now);
            self.side_panel_width.setConstant(w);
            animated_layout = true;
            if done {
                self.side_panel_anim = None;
                anim_finished = true;
                if !self.side_panel_open {
                    self.side_panel_view.setHidden(true);
                    self.side_panel_sep.setHidden(true);
                }
            }
        }

        if animated_layout {
            self.window.layoutIfNeeded();
            self.render_now(true);
            if self.side_panel_surface.is_some() {
                self.render_surface(SurfaceSlot::SidePanel, true);
            }
            if anim_finished {
                self.sync_viewport_if_changed();
                self.reposition_extension_popup();
            }
        }

        if self.pending_scroll.is_some()
            && now
                .saturating_duration_since(self.last_scroll_flush)
                .as_millis()
                >= SCROLL_WIRE_INTERVAL_MS
        {
            self.flush_pending_scroll();
        }
        if self.renderer.scroll.reconcile_if_quiet(now) {
            self.renderer.dirty = true;
            self.apply_cursor_at_last_pointer();
        }

        if self.renderer.latest_scene.is_none() && self.conn_state.is_busy() {
            self.status_anim_ticks = self.status_anim_ticks.wrapping_add(1);
            if self.status_anim_ticks % 2 == 0 {
                self.renderer.dirty = true;
            }
            if self.status_anim_ticks % 30 == 0 {
                self.update_status_ui();
            }
        }

        if self.renderer.dirty {
            self.render_now(false);
        }
    }

    pub fn render_now(&mut self, sync_present: bool) {
        let (view_w, view_h, dpr) = self.viewport_metrics();
        let show_hud = self.show_hud;
        let conn_state = self.conn_state.clone();
        let elapsed_secs = self.connect_started_at.elapsed().as_secs_f32();
        let stage_elapsed_secs = self.conn_state_since.elapsed().as_secs_f32();
        let hud_font = self.hud_font.clone();
        let renderer = &mut self.renderer;

        self.metal
            .set_needs_readback(renderer.needs_framebuffer_readback());
        self.metal.render(view_w, view_h, dpr, sync_present, |canvas| {
            renderer.composite(canvas, view_w, view_h, dpr);

            if renderer.latest_scene.is_none() {
                draw_status_card(
                    canvas,
                    &hud_font,
                    view_w,
                    view_h,
                    dpr,
                    &conn_state,
                    elapsed_secs,
                    stage_elapsed_secs,
                );
            }
            if show_hud {
                let stats = renderer.stats();
                draw_hud_overlay(canvas, &hud_font, dpr, &stats, &conn_state);
            }
        });
    }

    pub fn toggle_sidebar(&mut self) {
        self.set_sidebar_open(!self.sidebar_open);
    }

    pub fn set_sidebar_open(&mut self, open: bool) {
        if self.sidebar_open == open && self.sidebar_anim.is_none() {
            return;
        }
        self.sidebar_open = open;
        let cur = self.sidebar_width.constant();
        let target = if open { SIDEBAR_EXPANDED_WIDTH } else { 0.0 };
        if open {
            self.sidebar_view.setHidden(false);
            self.sidebar_sep.setHidden(false);
        }
        self.sidebar_anim = Some(PanelAnim::start(cur, target));
    }

    fn set_side_panel_visible(&mut self, open: bool) {
        if self.side_panel_open == open && self.side_panel_anim.is_none() {
            return;
        }
        self.side_panel_open = open;
        let cur = self.side_panel_width.constant();
        let target = if open { SIDE_PANEL_EXPANDED_WIDTH } else { 0.0 };
        if open {
            self.side_panel_view.setHidden(false);
            self.side_panel_sep.setHidden(false);
        }
        self.side_panel_anim = Some(PanelAnim::start(cur, target));
    }

    // --- Extensions Toolbar, Native Floating Popup & Docked Side Panel ---

    fn rebuild_extension_toolbar(&mut self) {
        for (_, btn) in self.ext_toolbar_buttons.drain(..) {
            btn.removeFromSuperview();
        }
        let mut with_action: Vec<&ExtensionRecord> = self
            .extensions
            .iter()
            .filter(|e| e.enabled && !e.is_component && e.action.is_some())
            .collect();
        with_action.sort_by_key(|e| !e.action.as_ref().is_some_and(|a| a.pinned));

        let target: &AnyObject = &self.action_target;
        for (idx, ext) in with_action.into_iter().take(6).enumerate() {
            let action = ext.action.as_ref().unwrap();
            let icon_url = action
                .icon_data_url
                .as_deref()
                .or(ext.icon_data_url.as_deref());
            let icon = icon_url
                .and_then(decode_data_url)
                .and_then(|b| image_from_bytes(&b, 17.0));
            let badge = action.badge_text.trim();
            let btn = if let Some(img) = icon {
                if badge.is_empty() {
                    unsafe {
                        NSButton::buttonWithImage_target_action(
                            &img,
                            Some(target),
                            Some(sel!(onExtensionToolbarClick:)),
                            self.mtm,
                        )
                    }
                } else {
                    let b = unsafe {
                        NSButton::buttonWithTitle_image_target_action(
                            &NSString::from_str(&badge.chars().take(4).collect::<String>()),
                            &img,
                            Some(target),
                            Some(sel!(onExtensionToolbarClick:)),
                            self.mtm,
                        )
                    };
                    b.setFont(Some(&NSFont::boldSystemFontOfSize(9.5)));
                    b
                }
            } else {
                let fallback = ext
                    .name
                    .chars()
                    .next()
                    .unwrap_or('E')
                    .to_ascii_uppercase()
                    .to_string();
                unsafe {
                    NSButton::buttonWithTitle_target_action(
                        &NSString::from_str(&fallback),
                        Some(target),
                        Some(sel!(onExtensionToolbarClick:)),
                        self.mtm,
                    )
                }
            };
            btn.setTag(idx as isize);
            btn.setBezelStyle(NSBezelStyle::AccessoryBarAction);
            btn.setBordered(false);
            btn.setEnabled(action.enabled);
            let tip = if action.title.is_empty() {
                ext.name.as_str()
            } else {
                action.title.as_str()
            };
            btn.setToolTip(Some(&NSString::from_str(tip)));
            btn.setTranslatesAutoresizingMaskIntoConstraints(false);
            btn.heightAnchor()
                .constraintEqualToConstant(26.0)
                .setActive(true);
            if badge.is_empty() {
                btn.widthAnchor()
                    .constraintEqualToConstant(26.0)
                    .setActive(true);
            }
            self.ext_strip_stack.addArrangedSubview(&btn);
            self.ext_toolbar_buttons.push((ext.id.clone(), btn));
        }
    }

    pub fn click_toolbar_extension(&mut self, toolbar_idx: usize) {
        let Some((ext_id, _)) = self.ext_toolbar_buttons.get(toolbar_idx) else {
            return;
        };
        let ext_id = ext_id.clone();
        if self
            .popup_surface
            .as_ref()
            .is_some_and(|s| s.extension_id == ext_id)
        {
            self.dismiss_extension_popup(true);
            return;
        }
        self.transport
            .click_extension_action(ext_id, self.active_tab_id);
    }

    pub fn build_extensions_menu(&mut self) -> (Retained<NSMenu>, CGPoint, Retained<NSView>) {
        self.transport.refresh_extensions();
        let menu = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str("Extensions"));
        menu.setAutoenablesItems(false);
        let target: &AnyObject = &self.action_target;

        let visible: Vec<(usize, &ExtensionRecord)> = self
            .extensions
            .iter()
            .enumerate()
            .filter(|(_, e)| !e.is_component)
            .collect();

        if visible.is_empty() {
            let empty = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    self.mtm.alloc(),
                    &NSString::from_str("No extensions installed"),
                    None,
                    &NSString::from_str(""),
                )
            };
            empty.setEnabled(false);
            menu.addItem(&empty);
        } else {
            for (idx, ext) in visible {
                let title = if ext.enabled {
                    ext.name.clone()
                } else {
                    format!("{} (disabled)", ext.name)
                };
                let item = unsafe {
                    NSMenuItem::initWithTitle_action_keyEquivalent(
                        self.mtm.alloc(),
                        &NSString::from_str(&title),
                        None,
                        &NSString::from_str(""),
                    )
                };
                if let Some(icon) = ext
                    .action
                    .as_ref()
                    .and_then(|a| a.icon_data_url.as_deref())
                    .or(ext.icon_data_url.as_deref())
                    .and_then(decode_data_url)
                    .and_then(|b| image_from_bytes(&b, 16.0))
                {
                    item.setImage(Some(&icon));
                }

                let sub = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str(&ext.name));
                sub.setAutoenablesItems(false);

                let add_sub = |label: &str, action: objc2::runtime::Sel, enabled: bool| {
                    let si = unsafe {
                        NSMenuItem::initWithTitle_action_keyEquivalent(
                            self.mtm.alloc(),
                            &NSString::from_str(label),
                            Some(action),
                            &NSString::from_str(""),
                        )
                    };
                    unsafe { si.setTarget(Some(target)) };
                    si.setTag(idx as isize);
                    si.setEnabled(enabled);
                    sub.addItem(&si);
                };

                add_sub(
                    "Open Popup / Click Action",
                    sel!(onExtensionMenuAction:),
                    ext.enabled,
                );
                add_sub(
                    "Toggle Side Panel",
                    sel!(onExtensionMenuSidePanel:),
                    ext.enabled,
                );
                sub.addItem(&NSMenuItem::separatorItem(self.mtm));
                add_sub("Reload Extension", sel!(onExtensionMenuReload:), ext.enabled);
                add_sub(
                    if ext.enabled { "Disable" } else { "Enable" },
                    sel!(onExtensionMenuToggleEnabled:),
                    true,
                );

                item.setSubmenu(Some(&sub));
                menu.addItem(&item);
            }
        }

        menu.addItem(&NSMenuItem::separatorItem(self.mtm));
        let manage = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Manage Extensions…"),
                Some(sel!(onManageExtensions:)),
                &NSString::from_str(""),
            )
        };
        unsafe { manage.setTarget(Some(target)) };
        menu.addItem(&manage);

        let bounds = self.ext_menu_btn.bounds();
        let view: Retained<NSView> =
            Retained::into_super(Retained::into_super(self.ext_menu_btn.clone()));
        (menu, CGPoint::new(0.0, bounds.size.height), view)
    }

    pub fn trigger_extension_action_by_index(&mut self, idx: usize) {
        if let Some(ext) = self.extensions.get(idx) {
            self.transport
                .click_extension_action(ext.id.clone(), self.active_tab_id);
        }
    }

    pub fn toggle_extension_side_panel_by_index(&mut self, idx: usize) {
        if let Some(ext) = self.extensions.get(idx) {
            self.transport
                .toggle_extension_side_panel(ext.id.clone(), self.active_tab_id);
        }
    }

    pub fn reload_extension_by_index(&mut self, idx: usize) {
        if let Some(ext) = self.extensions.get(idx) {
            self.transport.reload_extension(ext.id.clone());
        }
    }

    pub fn toggle_extension_enabled_by_index(&mut self, idx: usize) {
        if let Some(ext) = self.extensions.get(idx) {
            self.transport
                .set_extension_enabled(ext.id.clone(), !ext.enabled);
        }
    }

    fn sync_extension_surfaces(
        &mut self,
        popup_target: Option<TabInfo>,
        side_panel_target: Option<TabInfo>,
    ) {
        // 1. Extension Popup
        match popup_target {
            Some(target) => {
                let already_open = self
                    .popup_surface
                    .as_ref()
                    .is_some_and(|s| s.tab_id == target.tab_id);
                if !already_open {
                    self.open_extension_popup(target.tab_id, target.extension_id);
                }
            }
            None => {
                if self.popup_surface.is_some() {
                    self.dismiss_extension_popup(false);
                }
            }
        }

        // 2. Extension Side Panel
        match side_panel_target {
            Some(target) => {
                let already_open = self
                    .side_panel_surface
                    .as_ref()
                    .is_some_and(|s| s.tab_id == target.tab_id);
                if !already_open {
                    self.open_extension_side_panel(target.tab_id, target.extension_id);
                }
            }
            None => {
                if self.side_panel_surface.is_some() {
                    self.close_extension_side_panel(false);
                }
            }
        }
    }

    fn open_extension_popup(&mut self, tab_id: u32, extension_id: String) {
        self.dismiss_extension_popup(false);
        let Ok(metal) = MetalSkiaContext::new() else {
            return;
        };
        let view = BrowsishSurfaceView::new(self.mtm, SurfaceSlot::Popup, metal.layer());
        view.setTranslatesAutoresizingMaskIntoConstraints(false);

        let dpr = (self.window.backingScaleFactor() as f32).max(1.0);
        let init_w = 360.0_f64;
        let init_h = 440.0_f64;
        let rect = self.compute_popup_screen_rect(&extension_id, init_w, init_h);

        let popup_win = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                self.mtm.alloc(),
                rect,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        popup_win.setOpaque(false);
        popup_win.setBackgroundColor(Some(&NSColor::clearColor()));
        popup_win.setHasShadow(true);

        if let Some(content) = popup_win.contentView() {
            content.setWantsLayer(true);
            if let Some(layer) = content.layer() {
                layer.setCornerRadius(10.0);
                layer.setMasksToBounds(true);
            }
            content.addSubview(&view);
            view.topAnchor()
                .constraintEqualToAnchor(&content.topAnchor())
                .setActive(true);
            view.leadingAnchor()
                .constraintEqualToAnchor(&content.leadingAnchor())
                .setActive(true);
            view.trailingAnchor()
                .constraintEqualToAnchor(&content.trailingAnchor())
                .setActive(true);
            view.bottomAnchor()
                .constraintEqualToAnchor(&content.bottomAnchor())
                .setActive(true);
        }

        unsafe {
            self.window
                .addChildWindow_ordered(&popup_win, NSWindowOrderingMode::Above);
        }
        popup_win.makeKeyAndOrderFront(None);
        popup_win.makeFirstResponder(Some(&view));

        self.popup_surface = Some(SurfaceRuntime {
            tab_id,
            extension_id,
            renderer: BvsRenderer::new(),
            metal,
            view,
            popup_window: Some(popup_win),
            last_scene_size: None,
            input_seq: 0,
        });
        self.transport
            .open_surface(SurfaceSlot::Popup, tab_id, (init_w as f32, init_h as f32, dpr));
    }

    pub fn dismiss_extension_popup(&mut self, notify_chrome: bool) {
        let Some(surf) = self.popup_surface.take() else {
            return;
        };
        self.transport.close_surface(SurfaceSlot::Popup);
        if let Some(win) = surf.popup_window {
            self.window.removeChildWindow(&win);
            win.orderOut(None);
        }
        if notify_chrome {
            self.transport.close_extension_popup();
        }
    }

    pub fn reposition_extension_popup(&self) {
        let Some(surf) = &self.popup_surface else {
            return;
        };
        let Some(win) = &surf.popup_window else {
            return;
        };
        let (w, h) = surf
            .last_scene_size
            .map(|(sw, sh)| (sw as f64, sh as f64))
            .unwrap_or((360.0, 440.0));
        let rect = self.compute_popup_screen_rect(&surf.extension_id, w, h);
        win.setFrame_display(rect, true);
    }

    fn compute_popup_screen_rect(&self, extension_id: &str, w: f64, h: f64) -> CGRect {
        let anchor_view: &NSView = self
            .ext_toolbar_buttons
            .iter()
            .find(|(id, _)| id == extension_id)
            .map(|(_, b)| -> &NSView { b })
            .unwrap_or(&self.ext_menu_btn);

        let anchor_in_win = anchor_view.convertRect_toView(anchor_view.bounds(), None);
        let anchor_screen = self.window.convertRectToScreen(anchor_in_win);
        let win_frame = self.window.frame();

        let clamped_w = w.clamp(160.0, (win_frame.size.width - 24.0).max(200.0));
        let clamped_h = h.clamp(120.0, (win_frame.size.height - 64.0).max(160.0));

        let right_edge = anchor_screen.origin.x + anchor_screen.size.width;
        let x = (right_edge - clamped_w)
            .max(win_frame.origin.x + 12.0)
            .min(win_frame.origin.x + win_frame.size.width - clamped_w - 12.0);
        let y = (anchor_screen.origin.y - 6.0 - clamped_h).max(win_frame.origin.y + 12.0);
        CGRect::new(CGPoint::new(x, y), CGSize::new(clamped_w, clamped_h))
    }

    fn open_extension_side_panel(&mut self, tab_id: u32, extension_id: String) {
        self.close_extension_side_panel(false);
        let Ok(metal) = MetalSkiaContext::new() else {
            return;
        };
        let view = BrowsishSurfaceView::new(self.mtm, SurfaceSlot::SidePanel, metal.layer());
        view.setTranslatesAutoresizingMaskIntoConstraints(false);

        self.side_panel_host.addSubview(&view);
        view.topAnchor()
            .constraintEqualToAnchor(&self.side_panel_host.topAnchor())
            .setActive(true);
        view.leadingAnchor()
            .constraintEqualToAnchor(&self.side_panel_host.leadingAnchor())
            .setActive(true);
        view.trailingAnchor()
            .constraintEqualToAnchor(&self.side_panel_host.trailingAnchor())
            .setActive(true);
        view.bottomAnchor()
            .constraintEqualToAnchor(&self.side_panel_host.bottomAnchor())
            .setActive(true);

        let dpr = (self.window.backingScaleFactor() as f32).max(1.0);
        let host_h = (self.side_panel_host.bounds().size.height as f32).max(400.0);

        self.side_panel_surface = Some(SurfaceRuntime {
            tab_id,
            extension_id,
            renderer: BvsRenderer::new(),
            metal,
            view,
            popup_window: None,
            last_scene_size: None,
            input_seq: 0,
        });
        self.update_side_panel_header();
        self.set_side_panel_visible(true);
        self.transport.open_surface(
            SurfaceSlot::SidePanel,
            tab_id,
            (SIDE_PANEL_EXPANDED_WIDTH as f32, host_h, dpr),
        );
    }

    pub fn close_extension_side_panel(&mut self, notify_chrome: bool) {
        let Some(surf) = self.side_panel_surface.take() else {
            self.set_side_panel_visible(false);
            return;
        };
        self.transport.close_surface(SurfaceSlot::SidePanel);
        surf.view.removeFromSuperview();
        self.set_side_panel_visible(false);
        if notify_chrome && !surf.extension_id.is_empty() {
            self.transport
                .toggle_extension_side_panel(surf.extension_id, self.active_tab_id);
        }
    }

    fn update_side_panel_header(&self) {
        let Some(surf) = &self.side_panel_surface else {
            return;
        };
        let ext = self.extensions.iter().find(|e| e.id == surf.extension_id);
        let name = ext
            .map(|e| e.name.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Side Panel");
        self.side_panel_title
            .setStringValue(&NSString::from_str(name));
        let icon = ext
            .and_then(|e| {
                e.action
                    .as_ref()
                    .and_then(|a| a.icon_data_url.as_deref())
                    .or(e.icon_data_url.as_deref())
            })
            .and_then(decode_data_url)
            .and_then(|b| image_from_bytes(&b, 16.0))
            .or_else(|| self.default_globe_icon.clone());
        self.side_panel_icon.setImage(icon.as_deref());
    }

    fn surface_mut(&mut self, slot: SurfaceSlot) -> Option<&mut SurfaceRuntime> {
        match slot {
            SurfaceSlot::Popup => self.popup_surface.as_mut(),
            SurfaceSlot::SidePanel => self.side_panel_surface.as_mut(),
        }
    }

    fn handle_surface_server_msg(
        &mut self,
        slot: SurfaceSlot,
        tab_id: u32,
        msg: ServerMessage,
        wire_bytes: usize,
    ) {
        let mut resize_popup: Option<(f32, f32)> = None;
        if let Some(surf) = self.surface_mut(slot) {
            if surf.tab_id != tab_id {
                return;
            }
            match msg {
                ServerMessage::ClipboardCopy { text } => {
                    write_clipboard(&text);
                }
                ServerMessage::PageMeta { cursor, .. } => {
                    surf.renderer.last_server_cursor = cursor;
                }
                ServerMessage::SceneFrame {
                    viewport_w,
                    viewport_h,
                    ..
                } => {
                    if slot == SurfaceSlot::Popup && viewport_w > 1.0 && viewport_h > 1.0 {
                        let changed = surf.last_scene_size.is_none_or(|(pw, ph)| {
                            (pw - viewport_w).abs() > 1.0 || (ph - viewport_h).abs() > 1.0
                        });
                        if changed {
                            surf.last_scene_size = Some((viewport_w, viewport_h));
                            resize_popup = Some((viewport_w, viewport_h));
                        }
                    }
                    surf.renderer.handle_message(msg, wire_bytes);
                }
                other => {
                    surf.renderer.handle_message(other, wire_bytes);
                }
            }
        }
        if resize_popup.is_some() {
            self.reposition_extension_popup();
        }
    }

    fn handle_surface_closed(&mut self, slot: SurfaceSlot, tab_id: u32) {
        match slot {
            SurfaceSlot::Popup => {
                if self
                    .popup_surface
                    .as_ref()
                    .is_some_and(|s| s.tab_id == tab_id)
                {
                    self.dismiss_extension_popup(false);
                }
            }
            SurfaceSlot::SidePanel => {
                if self
                    .side_panel_surface
                    .as_ref()
                    .is_some_and(|s| s.tab_id == tab_id)
                {
                    self.close_extension_side_panel(false);
                }
            }
        }
    }

    pub fn render_surface(&mut self, slot: SurfaceSlot, sync_present: bool) {
        let dpr = (self.window.backingScaleFactor() as f32).max(1.0);
        if let Some(surf) = self.surface_mut(slot) {
            let bounds = surf.view.bounds();
            let w = (bounds.size.width as f32).max(1.0);
            let h = (bounds.size.height as f32).max(1.0);
            let renderer = &mut surf.renderer;
            surf.metal
                .set_needs_readback(renderer.needs_framebuffer_readback());
            surf.metal.render(w, h, dpr, sync_present, |canvas| {
                renderer.composite(canvas, w, h, dpr);
            });
        }
    }

    pub fn handle_surface_pointer(
        &mut self,
        slot: SurfaceSlot,
        kind: PointerKind,
        button: u8,
        click_count: u8,
        vx: f32,
        vy: f32,
        modifiers: u8,
    ) {
        let Some(surf) = self.surface_mut(slot) else {
            return;
        };
        if kind == PointerKind::Move {
            let ck = surf
                .renderer
                .hit_test_cursor(vx, vy)
                .map(|h| h.cursor)
                .unwrap_or(surf.renderer.last_server_cursor);
            cursor_for_kind(ck).set();
        }
        surf.input_seq = surf.input_seq.wrapping_add(1);
        let seq = surf.input_seq;
        let wire_btn = if kind == PointerKind::Move {
            button
        } else {
            (button & 0x0f) | ((click_count.clamp(1, 3) & 0x03) << 4)
        };
        self.transport.send_surface(
            slot,
            ClientMessage::PointerEvent {
                seq,
                kind,
                button: wire_btn,
                x: vx,
                y: vy,
                modifiers,
            },
        );
    }

    pub fn handle_surface_scroll(&mut self, slot: SurfaceSlot, vx: f32, vy: f32, dx: f32, dy: f32) {
        let Some(surf) = self.surface_mut(slot) else {
            return;
        };
        let scroll_id = surf.renderer.scroll.hit_test(vx, vy).unwrap_or(1);
        surf.input_seq = surf.input_seq.wrapping_add(1);
        let seq = surf.input_seq;
        let (pred_x, pred_y, _) =
            surf.renderer
                .scroll
                .apply_local_delta(scroll_id, dx, dy, seq, Instant::now());
        self.render_surface(slot, false);
        self.transport.send_surface(
            slot,
            ClientMessage::ScrollEvent {
                seq,
                scroll_id,
                x: vx,
                y: vy,
                delta_x: dx,
                delta_y: dy,
                predicted_x: pred_x,
                predicted_y: pred_y,
            },
        );
    }

    pub fn send_surface_key(
        &mut self,
        slot: SurfaceSlot,
        kind: KeyKind,
        modifiers: u8,
        code: &str,
        key: &str,
        text: &str,
    ) {
        let Some(surf) = self.surface_mut(slot) else {
            return;
        };
        surf.input_seq = surf.input_seq.wrapping_add(1);
        let seq = surf.input_seq;
        self.transport.send_surface(
            slot,
            ClientMessage::KeyEvent {
                seq,
                kind,
                modifiers,
                code: code.to_owned(),
                key: key.to_owned(),
                text: text.to_owned(),
            },
        );
    }

    pub fn paste_to_surface(&mut self, slot: SurfaceSlot) {
        if let Some(text) = read_clipboard() {
            if !text.is_empty() {
                self.transport
                    .send_surface(slot, ClientMessage::ClipboardPaste { text });
            }
        }
    }

    // --- Connection & Cloud Instances ---

    pub fn connect_remote(
        &mut self,
        raw_url: &str,
        initial_url: Option<String>,
    ) -> Result<(), String> {
        let ep = RemoteEndpoint::parse(raw_url)?;
        let save_str = if ep.should_probe_cloud_auth() {
            ep.origin.clone()
        } else {
            ep.base_url.clone()
        };
        self.config.save_remote_url(&save_str);
        let stored_session = self.config.cloud_sessions.get(&ep.origin).cloned();
        let preferred_slug = stored_session
            .as_ref()
            .and_then(|s| s.last_instance_slug.clone());
        if !ep.should_probe_cloud_auth() {
            self.cloud_instances.clear();
            self.cloud_instance_tabs.clear();
            self.active_cloud_slug = None;
        }
        self.dismiss_extension_popup(false);
        self.close_extension_side_panel(false);
        self.extensions.clear();
        self.rebuild_extension_toolbar();
        self.parked_sessions.clear();

        self.endpoint = Some(ep.clone());
        self.connect_started_at = Instant::now();
        self.conn_state_since = Instant::now();
        self.conn_state = ConnectionState::Connecting {
            name: ep.display_host.clone(),
            host: ep.display_host.clone(),
        };
        self.renderer.reset_for_reconnect();
        self.pending_scroll = None;
        self.tabs.clear();
        self.rebuild_sidebar();
        let (w, h, dpr) = self.viewport_metrics();
        self.last_viewport_sent = (w, h, dpr);
        self.transport.update_viewport(w, h, dpr);
        self.transport.connect(
            ep,
            None,
            false,
            initial_url,
            None,
            stored_session,
            preferred_slug,
        );
        self.sync_exit_node_target();
        self.update_status_ui();
        self.render_now(false);
        Ok(())
    }

    pub fn switch_cloud_instance(&mut self, index: usize, target_tab_id: Option<u32>) {
        let Some(inst) = self.cloud_instances.get(index).cloned() else {
            return;
        };
        if self.active_cloud_slug.as_deref() == Some(inst.slug.as_str()) {
            if let Some(tid) = target_tab_id {
                self.select_tab(tid);
            }
            return;
        }
        let Ok(ep) = RemoteEndpoint::parse(&inst.read_write_url) else {
            return;
        };
        let display_name = if inst.label.trim().is_empty() {
            inst.slug.clone()
        } else {
            inst.label.clone()
        };
        let is_sleeping = !inst.running;
        if let Some(sess) = &mut self.cloud_session {
            sess.last_instance_slug = Some(inst.slug.clone());
            self.config.save_cloud_session(sess.clone());
        }
        self.dismiss_extension_popup(false);
        self.close_extension_side_panel(false);

        let (w, h, dpr) = self.viewport_metrics();

        // Save the currently active cloud browser into `parked_sessions` so its WebSocket,
        // rendered SkPicture/Metal tiles, and tabs stay alive in the background!
        let prev_slug = self.active_cloud_slug.clone();
        if let Some(ref old_slug) = prev_slug {
            if !self.tabs.is_empty() {
                self.cloud_instance_tabs
                    .insert(old_slug.clone(), self.tabs.clone());
            }
        }

        // Case 1: Target browser is ALREADY live in `parked_sessions` — swap in 0ms!
        if let Some(resumed) = self.parked_sessions.remove(&inst.slug) {
            let old_transport = std::mem::replace(&mut self.transport, resumed.transport);
            let old_rx = std::mem::replace(&mut self.transport_rx, resumed.transport_rx);
            let old_wake = std::mem::replace(&mut self.wake_flag, resumed.wake_flag);
            let old_renderer = std::mem::replace(&mut self.renderer, resumed.renderer);
            let old_endpoint = std::mem::replace(&mut self.endpoint, resumed.endpoint);
            let old_conn_state = std::mem::replace(&mut self.conn_state, resumed.conn_state);
            let old_connect_started =
                std::mem::replace(&mut self.connect_started_at, resumed.connect_started_at);
            let old_conn_since =
                std::mem::replace(&mut self.conn_state_since, resumed.conn_state_since);
            let old_extensions = std::mem::replace(&mut self.extensions, resumed.extensions);
            let old_tabs = std::mem::replace(&mut self.tabs, resumed.tabs);
            let old_active_tab =
                std::mem::replace(&mut self.active_tab_id, resumed.active_tab_id);
            let old_url = std::mem::replace(&mut self.current_url, resumed.current_url);
            let old_title = std::mem::replace(&mut self.current_title, resumed.current_title);
            let old_back = std::mem::replace(&mut self.can_go_back, resumed.can_go_back);
            let old_fwd = std::mem::replace(&mut self.can_go_forward, resumed.can_go_forward);
            let old_loading = std::mem::replace(&mut self.is_loading, resumed.is_loading);
            let old_vp =
                std::mem::replace(&mut self.last_viewport_sent, resumed.last_viewport_sent);

            if let Some(old_slug) = prev_slug {
                self.park_session(
                    old_slug,
                    ParkedBrowserSession {
                        endpoint: old_endpoint,
                        transport: old_transport,
                        transport_rx: old_rx,
                        wake_flag: old_wake,
                        renderer: old_renderer,
                        conn_state: old_conn_state,
                        connect_started_at: old_connect_started,
                        conn_state_since: old_conn_since,
                        extensions: old_extensions,
                        tabs: old_tabs,
                        active_tab_id: old_active_tab,
                        current_url: old_url,
                        current_title: old_title,
                        can_go_back: old_back,
                        can_go_forward: old_fwd,
                        is_loading: old_loading,
                        last_viewport_sent: old_vp,
                        last_used_at: Instant::now(),
                    },
                );
            }

            self.active_cloud_slug = Some(inst.slug.clone());
            self.pending_scroll = None;
            if let Some(tid) = target_tab_id {
                if tid != self.active_tab_id {
                    self.active_tab_id = tid;
                    self.transport.send(ClientMessage::TabSelect { tab_id: tid });
                }
            }
            self.sync_viewport_if_changed();
            self.sync_exit_node_target();
            self.update_nav_ui();
            self.update_status_ui();
            self.rebuild_extension_toolbar();
            self.rebuild_sidebar();
            self.renderer.dirty = true;
            self.render_now(false);
            return;
        }

        // Case 2: Target browser is not yet connected — park the current live browser
        // and spawn a dedicated TransportHandle for the target browser so the prior
        // browser NEVER disconnects!
        let new_wake = Arc::new(AtomicBool::new(false));
        let new_wake_cb = Arc::clone(&new_wake);
        let new_wake_ui: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let wf = Arc::clone(&new_wake_cb);
            DispatchQueue::main().exec_async(move || {
                if with_app(|app| app.drain_transport()).is_none() {
                    wf.store(false, Ordering::Release);
                }
            });
        });
        let (new_transport, new_rx) =
            TransportHandle::spawn((w, h, dpr), Arc::clone(&new_wake), new_wake_ui);

        let now = Instant::now();
        let new_conn_state = if is_sleeping {
            ConnectionState::WakingInstance {
                name: display_name.clone(),
                host: ep.display_host.clone(),
            }
        } else {
            ConnectionState::Connecting {
                name: display_name.clone(),
                host: ep.display_host.clone(),
            }
        };
        let cached_tabs = self
            .cloud_instance_tabs
            .get(&inst.slug)
            .cloned()
            .unwrap_or_default();

        let old_transport = std::mem::replace(&mut self.transport, new_transport);
        let old_rx = std::mem::replace(&mut self.transport_rx, new_rx);
        let old_wake = std::mem::replace(&mut self.wake_flag, new_wake);
        let old_renderer = std::mem::replace(&mut self.renderer, BvsRenderer::new());
        let old_endpoint = std::mem::replace(&mut self.endpoint, Some(ep.clone()));
        let old_conn_state = std::mem::replace(&mut self.conn_state, new_conn_state);
        let old_connect_started = std::mem::replace(&mut self.connect_started_at, now);
        let old_conn_since = std::mem::replace(&mut self.conn_state_since, now);
        let old_extensions = std::mem::replace(&mut self.extensions, Vec::new());
        let old_tabs = std::mem::replace(&mut self.tabs, cached_tabs);
        let old_active_tab =
            std::mem::replace(&mut self.active_tab_id, target_tab_id.unwrap_or(0));
        let old_url = std::mem::replace(&mut self.current_url, String::new());
        let old_title = std::mem::replace(&mut self.current_title, String::new());
        let old_back = std::mem::replace(&mut self.can_go_back, false);
        let old_fwd = std::mem::replace(&mut self.can_go_forward, false);
        let old_loading = std::mem::replace(&mut self.is_loading, false);
        let old_vp = std::mem::replace(&mut self.last_viewport_sent, (w, h, dpr));

        if let Some(old_slug) = prev_slug {
            if !matches!(
                old_conn_state,
                ConnectionState::Disconnected | ConnectionState::Error(_)
            ) {
                self.park_session(
                    old_slug,
                    ParkedBrowserSession {
                        endpoint: old_endpoint,
                        transport: old_transport,
                        transport_rx: old_rx,
                        wake_flag: old_wake,
                        renderer: old_renderer,
                        conn_state: old_conn_state,
                        connect_started_at: old_connect_started,
                        conn_state_since: old_conn_since,
                        extensions: old_extensions,
                        tabs: old_tabs,
                        active_tab_id: old_active_tab,
                        current_url: old_url,
                        current_title: old_title,
                        can_go_back: old_back,
                        can_go_forward: old_fwd,
                        is_loading: old_loading,
                        last_viewport_sent: old_vp,
                        last_used_at: Instant::now(),
                    },
                );
            }
        }

        self.active_cloud_slug = Some(inst.slug.clone());
        self.pending_scroll = None;
        self.sync_exit_node_target();
        self.rebuild_extension_toolbar();
        self.rebuild_sidebar();
        self.update_nav_ui();
        self.transport.update_viewport(w, h, dpr);
        self.transport.connect(
            ep,
            Some(display_name),
            is_sleeping,
            None,
            target_tab_id,
            self.cloud_session.clone(),
            Some(inst.slug),
        );
        self.update_status_ui();
        self.render_now(false);
    }

    fn park_session(&mut self, slug: String, sess: ParkedBrowserSession) {
        self.parked_sessions.insert(slug, sess);
        while self.parked_sessions.len() > MAX_PARKED_SESSIONS {
            if let Some(oldest_slug) = self
                .parked_sessions
                .iter()
                .min_by_key(|(_, s)| s.last_used_at)
                .map(|(k, _)| k.clone())
            {
                self.parked_sessions.remove(&oldest_slug);
            } else {
                break;
            }
        }
    }

    pub fn prepare_create_cloud_instance(
        &self,
    ) -> Option<(MainThreadMarker, StoredCloudSession)> {
        self.cloud_session.clone().map(|s| (self.mtm, s))
    }

    pub fn finish_create_cloud_instance(
        &mut self,
        sess: StoredCloudSession,
        label: Option<String>,
    ) {
        self.dismiss_extension_popup(false);
        self.close_extension_side_panel(false);
        self.connect_started_at = Instant::now();
        self.conn_state_since = Instant::now();
        self.renderer.reset_for_reconnect();
        self.tabs.clear();
        self.rebuild_sidebar();
        self.transport.create_cloud_instance(sess, label);
        self.render_now(false);
        self.focus_viewport();
    }

    pub fn sign_out_cloud(&mut self) {
        if let Some(sess) = self.cloud_session.take() {
            self.config.clear_cloud_session(&sess.origin);
        }
        self.cloud_instances.clear();
        self.cloud_instance_tabs.clear();
        self.parked_sessions.clear();
        self.active_cloud_slug = None;
        self.disconnect_remote();
        self.rebuild_sidebar();
    }

    pub fn disconnect_remote(&mut self) {
        self.dismiss_extension_popup(false);
        self.close_extension_side_panel(false);
        self.extensions.clear();
        self.rebuild_extension_toolbar();
        self.parked_sessions.clear();
        self.transport.disconnect();
        self.endpoint = None;
        self.sync_exit_node_target();
        self.conn_state = ConnectionState::Disconnected;
        self.conn_state_since = Instant::now();
        self.update_status_ui();
        self.render_now(false);
    }

    pub fn active_exit_node_ws_url(&self) -> Option<String> {
        if let Some(slug) = &self.active_cloud_slug {
            if let Some(inst) = self.cloud_instances.iter().find(|i| &i.slug == slug) {
                return exit_node_ws_url_for_base(&inst.read_write_url);
            }
        }
        if let Some(ep) = &self.endpoint {
            if ep.is_capability_url {
                return exit_node_ws_url_for_base(&ep.base_url);
            }
        }
        None
    }

    pub fn sync_exit_node_target(&mut self) {
        let target = if self.config.exit_node_enabled {
            self.active_exit_node_ws_url()
        } else {
            None
        };
        self.exit_node
            .configure(target, self.config.exit_node_allow_lan);
        self.sync_exit_node_ui();
    }

    pub fn sync_exit_node_ui(&mut self) {
        let snap = self.exit_node.snapshot();
        let label = if !self.config.exit_node_enabled {
            "Exit: Direct".to_owned()
        } else {
            match &snap.state {
                ExitNodeState::Off => "Exit: Direct".to_owned(),
                ExitNodeState::Connecting => "◌ Exit: Connecting…".to_owned(),
                ExitNodeState::Active => {
                    if let Some(rtt) = snap.rtt_ms {
                        format!("● Exit: This Mac · {rtt}ms")
                    } else {
                        "● Exit: This Mac".to_owned()
                    }
                }
                ExitNodeState::Error(_) => "✕ Exit: Error".to_owned(),
            }
        };
        if label != self.last_exit_node_label {
            self.exit_node_btn.setTitle(&NSString::from_str(&label));
            self.last_exit_node_label = label;
        }
    }

    pub fn toggle_exit_node(&mut self) {
        self.config.exit_node_enabled = !self.config.exit_node_enabled;
        self.config.save();
        self.sync_exit_node_target();
    }

    pub fn toggle_exit_node_allow_lan(&mut self) {
        self.config.exit_node_allow_lan = !self.config.exit_node_allow_lan;
        self.config.save();
        self.sync_exit_node_target();
    }

    pub fn build_exit_node_menu(&mut self) -> (Retained<NSMenu>, CGPoint, Retained<NSView>) {
        let snap = self.exit_node.snapshot();
        let menu = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str("Exit Node"));
        menu.setAutoenablesItems(false);
        let target: &AnyObject = &self.action_target;

        let status_line = if !self.config.exit_node_enabled {
            "Direct cloud egress (not using this Mac)".to_owned()
        } else {
            match &snap.state {
                ExitNodeState::Off => "Waiting for an active cloud browser…".to_owned(),
                ExitNodeState::Connecting => "Connecting exit tunnel to active browser…".to_owned(),
                ExitNodeState::Active => {
                    let bytes = format_bytes(snap.bytes_up + snap.bytes_down);
                    let rtt = snap
                        .rtt_ms
                        .map(|ms| format!(" · {ms}ms"))
                        .unwrap_or_default();
                    let tun_note = if snap.tun_ready { "" } else { " (no TUN)" };
                    format!(
                        "Active{rtt} · {} TCP / {} UDP · {bytes}{tun_note}",
                        snap.active_tcp, snap.active_udp
                    )
                }
                ExitNodeState::Error(err) => format!("Error: {err}"),
            }
        };
        let hdr = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str(&status_line),
                None,
                &NSString::from_str(""),
            )
        };
        hdr.setEnabled(false);
        menu.addItem(&hdr);
        menu.addItem(&NSMenuItem::separatorItem(self.mtm));

        let toggle_item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Use This Mac as Exit Node"),
                Some(sel!(onToggleExitNode:)),
                &NSString::from_str(""),
            )
        };
        unsafe { toggle_item.setTarget(Some(target)) };
        if self.config.exit_node_enabled {
            toggle_item.setState(NSControlStateValueOn);
        }
        menu.addItem(&toggle_item);

        let lan_item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Allow Local Network & localhost"),
                Some(sel!(onToggleExitNodeAllowLan:)),
                &NSString::from_str(""),
            )
        };
        unsafe { lan_item.setTarget(Some(target)) };
        if self.config.exit_node_allow_lan {
            lan_item.setState(NSControlStateValueOn);
        }
        menu.addItem(&lan_item);

        menu.addItem(&NSMenuItem::separatorItem(self.mtm));
        let info = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Routes active browser traffic via this Mac's IP (no Tailscale needed)"),
                None,
                &NSString::from_str(""),
            )
        };
        info.setEnabled(false);
        menu.addItem(&info);

        let view: Retained<NSView> =
            Retained::into_super(Retained::into_super(self.exit_node_btn.clone()));
        let pt = CGPoint::new(0.0, self.exit_node_btn.bounds().size.height + 4.0);
        (menu, pt, view)
    }

    pub fn prepare_connect_remote(&self) -> (MainThreadMarker, String) {
        let prefill = self
            .cloud_session
            .as_ref()
            .map(|s| s.origin.as_str())
            .or_else(|| self.endpoint.as_ref().map(|e| e.base_url.as_str()))
            .or(self.config.last_remote_url.as_deref())
            .unwrap_or(DEFAULT_REMOTE_HOST)
            .to_owned();
        (self.mtm, prefill)
    }

    pub fn prepare_status_click(&mut self) -> StatusClickOutcome {
        if self.cloud_instances.is_empty() && self.cloud_session.is_none() {
            let (mtm, prefill) = self.prepare_connect_remote();
            return StatusClickOutcome::PromptConnect { mtm, prefill };
        }
        let menu = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str("Cloud"));
        menu.setAutoenablesItems(false);
        let target: &AnyObject = &self.action_target;

        if let Some(sess) = &self.cloud_session {
            let hdr = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    self.mtm.alloc(),
                    &NSString::from_str(&sess.origin),
                    None,
                    &NSString::from_str(""),
                )
            };
            hdr.setEnabled(false);
            menu.addItem(&hdr);
        }

        for (i, inst) in self.cloud_instances.iter().enumerate() {
            let dot = if inst.running { "●" } else { "○" };
            let name = if inst.label.trim().is_empty() {
                &inst.slug
            } else {
                &inst.label
            };
            let title = format!("{dot} {name}");
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    self.mtm.alloc(),
                    &NSString::from_str(&title),
                    Some(sel!(onSelectCloudInstance:)),
                    &NSString::from_str(""),
                )
            };
            unsafe { item.setTarget(Some(target)) };
            item.setTag(i as isize);
            if self.active_cloud_slug.as_deref() == Some(inst.slug.as_str()) {
                item.setState(NSControlStateValueOn);
            }
            menu.addItem(&item);
        }

        menu.addItem(&NSMenuItem::separatorItem(self.mtm));

        let new_item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("New Cloud Browser…"),
                Some(sel!(onCreateCloudInstance:)),
                &NSString::from_str(""),
            )
        };
        unsafe { new_item.setTarget(Some(target)) };
        menu.addItem(&new_item);

        let connect_item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Connect to URL…"),
                Some(sel!(onConnectRemote:)),
                &NSString::from_str(""),
            )
        };
        unsafe { connect_item.setTarget(Some(target)) };
        menu.addItem(&connect_item);

        menu.addItem(&NSMenuItem::separatorItem(self.mtm));

        let signout_item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                self.mtm.alloc(),
                &NSString::from_str("Sign Out"),
                Some(sel!(onSignOutCloud:)),
                &NSString::from_str(""),
            )
        };
        unsafe { signout_item.setTarget(Some(target)) };
        menu.addItem(&signout_item);

        let bounds = self.status_btn.bounds();
        let view: Retained<NSView> =
            Retained::into_super(Retained::into_super(self.status_btn.clone()));
        StatusClickOutcome::Menu(menu, CGPoint::new(0.0, bounds.size.height), view)
    }

    pub fn navigate_from_url_bar(&mut self) {
        let raw = self.url_field.stringValue().to_string();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let target = normalize_omnibox_input(trimmed);
        self.transport.send(ClientMessage::Navigate { url: target });
        self.focus_viewport();
    }

    pub fn focus_url_bar(&mut self) {
        self.window.makeFirstResponder(Some(&self.url_field));
        unsafe {
            self.url_field.selectText(None);
        }
    }

    pub fn focus_viewport(&mut self) {
        self.window.makeFirstResponder(Some(&self.metal_view));
    }

    pub fn set_find_open(&mut self, open: bool) {
        self.find_open = open;
        self.find_bar_view.setHidden(!open);
        self.find_bar_height.setConstant(if open { 34.0 } else { 0.0 });
        if open {
            self.window.makeFirstResponder(Some(&self.find_field));
            unsafe {
                self.find_field.selectText(None);
            }
            let q = self.find_field.stringValue().to_string();
            if !q.is_empty() {
                self.transport.send(ClientMessage::FindInPage {
                    query: q,
                    forward: true,
                    next: false,
                });
            }
        } else {
            self.find_count_label.setStringValue(&NSString::from_str(""));
            self.transport.send(ClientMessage::FindInPage {
                query: String::new(),
                forward: true,
                next: false,
            });
            self.focus_viewport();
        }
        self.window.layoutIfNeeded();
        self.sync_viewport_if_changed();
        self.render_now(true);
    }

    pub fn find_query(&mut self, forward: bool, next: bool) {
        let q = self.find_field.stringValue().to_string();
        self.transport.send(ClientMessage::FindInPage {
            query: q,
            forward,
            next,
        });
    }

    pub fn handle_pointer(
        &mut self,
        kind: PointerKind,
        button: u8,
        click_count: u8,
        vx: f32,
        vy: f32,
        modifiers: u8,
    ) {
        self.last_pointer_view = Some((vx, vy));
        if !matches!(
            self.conn_state,
            ConnectionState::Connected { .. } | ConnectionState::WaitingForFirstFrame { .. }
        ) {
            return;
        }
        let (sx, sy) = self.view_point_to_scene(vx, vy);
        let now = Instant::now();

        if kind == PointerKind::Move {
            self.apply_cursor_at_scene(sx, sy);
            if button == 0
                && now.saturating_duration_since(self.last_move_sent) < Duration::from_millis(8)
            {
                return;
            }
            self.last_move_sent = now;
        }

        let wire_btn = if kind == PointerKind::Move {
            button
        } else {
            (button & 0x0f) | ((click_count.clamp(1, 3) & 0x03) << 4)
        };
        let seq = self.next_seq();
        self.transport.send(ClientMessage::PointerEvent {
            seq,
            kind,
            button: wire_btn,
            x: sx,
            y: sy,
            modifiers,
        });
    }

    pub fn request_context_menu(&mut self, vx: f32, vy: f32) {
        if !matches!(self.conn_state, ConnectionState::Connected { .. }) {
            return;
        }
        let (sx, sy) = self.view_point_to_scene(vx, vy);
        self.transport
            .send(ClientMessage::ContextMenuRequest { x: sx, y: sy });
    }

    pub fn handle_scroll(&mut self, vx: f32, vy: f32, delta_x: f32, delta_y: f32) {
        if delta_x.abs() < 0.01 && delta_y.abs() < 0.01 {
            return;
        }
        if self.renderer.latest_scene.is_none() {
            return;
        }
        let (vw, vh, _) = self.viewport_metrics();
        let fit = self.renderer.current_scene_fit(vw, vh);
        let fit_scale = if fit.scale > 0.0 { fit.scale } else { 1.0 };
        let (sx, sy) = self.renderer.zoom.view_to_scene(fit, vx, vy);

        let scroll_dx = delta_x / fit_scale;
        let scroll_dy = delta_y / fit_scale;
        let scroll_id = self.renderer.scroll.hit_test(sx, sy).unwrap_or(1);
        let seq = self.next_seq();
        let now = Instant::now();
        let (pred_x, pred_y, _changed) =
            self.renderer
                .scroll
                .apply_local_delta(scroll_id, scroll_dx, scroll_dy, seq, now);

        self.renderer.dirty = true;
        self.render_now(false);

        if let Some(prev) = &self.pending_scroll {
            if prev.scroll_id != scroll_id {
                self.flush_pending_scroll();
            }
        }
        match &mut self.pending_scroll {
            Some(p) => {
                p.seq = seq;
                p.x = sx;
                p.y = sy;
                p.delta_x += scroll_dx;
                p.delta_y += scroll_dy;
                p.pred_x = pred_x;
                p.pred_y = pred_y;
            }
            None => {
                self.pending_scroll = Some(PendingScroll {
                    seq,
                    scroll_id,
                    x: sx,
                    y: sy,
                    delta_x: scroll_dx,
                    delta_y: scroll_dy,
                    pred_x,
                    pred_y,
                });
            }
        }
        if now
            .saturating_duration_since(self.last_scroll_flush)
            .as_millis()
            >= SCROLL_WIRE_INTERVAL_MS
        {
            self.flush_pending_scroll();
        }
    }

    pub fn flush_pending_scroll(&mut self) {
        if let Some(p) = self.pending_scroll.take() {
            self.last_scroll_flush = Instant::now();
            self.transport.send(ClientMessage::ScrollEvent {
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

    pub fn handle_zoom_factor(&mut self, factor: f32, vx: f32, vy: f32) {
        let (vw, vh, _) = self.viewport_metrics();
        self.renderer.zoom.zoom_at(factor, vx, vy, vw, vh);
        self.renderer.dirty = true;
        self.render_now(false);
    }

    pub fn reset_zoom(&mut self) {
        self.renderer.zoom.reset();
        self.renderer.dirty = true;
        self.render_now(false);
    }

    pub fn send_key(&mut self, kind: KeyKind, modifiers: u8, code: &str, key: &str, text: &str) {
        let seq = self.next_seq();
        self.transport.send(ClientMessage::KeyEvent {
            seq,
            kind,
            modifiers,
            code: code.to_owned(),
            key: key.to_owned(),
            text: text.to_owned(),
        });
    }

    pub fn paste_from_clipboard(&mut self) {
        if let Some(text) = read_clipboard() {
            if !text.is_empty() {
                self.transport.send(ClientMessage::ClipboardPaste { text });
            }
        }
    }

    pub fn select_tab_by_index(&mut self, index: usize) {
        if let Some(tab) = self.tabs.get(index) {
            let tab_id = tab.tab_id;
            self.select_tab(tab_id);
        }
    }

    pub fn select_sidebar_tab(&mut self, row_index: usize) {
        let Some(target) = self.sidebar_tab_targets.get(row_index).cloned() else {
            return;
        };
        match target.cloud_instance_index {
            Some(inst_idx) => self.switch_cloud_instance(inst_idx, Some(target.tab_id)),
            None => self.select_tab(target.tab_id),
        }
    }

    pub fn select_tab(&mut self, tab_id: u32) {
        self.active_tab_id = tab_id;
        self.renderer.scroll.reset();
        self.pending_scroll = None;
        self.transport.send(ClientMessage::TabSelect { tab_id });
        self.rebuild_sidebar();
        self.focus_viewport();
    }

    pub fn close_active_tab(&mut self) {
        if self.active_tab_id != 0 {
            let tab_id = self.active_tab_id;
            self.transport.send(ClientMessage::TabClose { tab_id });
        }
    }

    pub fn close_tab(&mut self, tab_id: u32) {
        self.transport.send(ClientMessage::TabClose { tab_id });
    }

    pub fn create_tab(&mut self, url: &str) {
        self.transport.send(ClientMessage::TabCreate {
            url: url.to_owned(),
        });
    }

    pub fn nav_action(&mut self, action: NavActionKind) {
        self.transport.send(ClientMessage::NavAction { action });
    }

    pub fn apply_cursor_at_last_pointer(&self) {
        if let Some((vx, vy)) = self.last_pointer_view {
            let (sx, sy) = self.view_point_to_scene(vx, vy);
            self.apply_cursor_at_scene(sx, sy);
        }
    }

    pub fn apply_cursor_at_scene(&self, sx: f32, sy: f32) {
        let kind = self
            .renderer
            .hit_test_cursor(sx, sy)
            .map(|h| h.cursor)
            .unwrap_or(self.renderer.last_server_cursor);
        let cursor = cursor_for_kind(kind);
        cursor.set();
    }

    pub fn update_status_ui(&self) {
        let elapsed = self.conn_state_since.elapsed().as_secs();
        let suffix = if elapsed >= 2 {
            format!(" {elapsed}s")
        } else {
            String::new()
        };
        let label = match &self.conn_state {
            ConnectionState::Disconnected => "Connect…".to_owned(),
            ConnectionState::Discovering(_) => format!("◌ Checking…{suffix}"),
            ConnectionState::Authenticating(_) => "Signing in…".to_owned(),
            ConnectionState::LoadingInstances(_) => format!("◌ Loading browsers…{suffix}"),
            ConnectionState::WakingInstance { name, .. } => format!("◌ Waking {name}…{suffix}"),
            ConnectionState::Connecting { name, .. } => format!("◌ Connecting {name}…{suffix}"),
            ConnectionState::WaitingForFirstFrame { name, .. } => {
                format!("◌ Loading {name}…{suffix}")
            }
            ConnectionState::Connected { name, .. } => format!("● {name}"),
            ConnectionState::Reconnecting { name, .. } => format!("↻ {name}…"),
            ConnectionState::Error(_) => "⚠ Remote…".to_owned(),
        };
        self.status_btn.setTitle(&NSString::from_str(&label));
    }

    pub fn update_nav_ui(&self) {
        self.back_btn.setEnabled(self.can_go_back);
        self.fwd_btn.setEnabled(self.can_go_forward);

        let editing_url = self
            .window
            .firstResponder()
            .and_then(|fr| {
                self.url_field.currentEditor().map(|ed| {
                    let fr_ptr: *const objc2_app_kit::NSResponder = &*fr;
                    let ed_ptr: *const objc2_app_kit::NSText = &*ed;
                    (fr_ptr as *const AnyObject) == (ed_ptr as *const AnyObject)
                })
            })
            .unwrap_or(false);
        if !editing_url {
            self.url_field
                .setStringValue(&NSString::from_str(&self.current_url));
        }

        let win_title = if self.current_title.is_empty() {
            "Browsish".to_owned()
        } else {
            format!("{} — Browsish", self.current_title)
        };
        self.window.setTitle(&NSString::from_str(&win_title));
    }

    fn ensure_favicon_requested(&mut self, favicon_url: &str, page_url: &str) {
        let Some(url) = resolve_favicon_url(favicon_url, page_url) else {
            return;
        };
        if self.favicon_cache.contains_key(&url) || self.favicon_in_flight.contains(&url) {
            return;
        }
        if url.starts_with("data:") {
            let img = decode_data_url(&url).and_then(|b| image_from_bytes(&b, 16.0));
            self.favicon_cache.insert(url, img);
            return;
        }
        self.favicon_in_flight.insert(url.clone());
        self.transport.fetch_favicon(url);
    }

    fn favicon_for_tab(&self, tab: &TabInfo) -> Option<Retained<NSImage>> {
        if let Some(url) = resolve_favicon_url(&tab.favicon_url, &tab.url) {
            if let Some(Some(img)) = self.favicon_cache.get(&url) {
                return Some(img.clone());
            }
        }
        self.default_globe_icon.clone()
    }

    pub fn rebuild_sidebar(&mut self) {
        for row in self.sidebar_rows.drain(..) {
            row.removeFromSuperview();
        }
        self.sidebar_tab_targets.clear();

        if !self.cloud_instances.is_empty() {
            let instances = self.cloud_instances.clone();
            let active_slug = self.active_cloud_slug.clone();
            for (idx, inst) in instances.iter().enumerate() {
                let is_active_browser = active_slug.as_deref() == Some(inst.slug.as_str());
                let name = if inst.label.trim().is_empty() {
                    inst.slug.as_str()
                } else {
                    inst.label.as_str()
                };
                let dot = if is_active_browser || inst.running {
                    "●"
                } else {
                    "○"
                };
                let header = self.make_browser_group_header(
                    &format!("{dot} {name}"),
                    Some(idx),
                    is_active_browser,
                );
                self.add_sidebar_row(header);

                let group_tabs: Vec<TabInfo> = if is_active_browser {
                    self.tabs.clone()
                } else {
                    self.cloud_instance_tabs
                        .get(&inst.slug)
                        .cloned()
                        .unwrap_or_default()
                };

                if group_tabs.is_empty() {
                    let hint = if is_active_browser {
                        match &self.conn_state {
                            ConnectionState::WakingInstance { .. } => "◌ Waking browser…",
                            ConnectionState::Connecting { .. } => "◌ Connecting…",
                            ConnectionState::WaitingForFirstFrame { .. } => "◌ Loading page…",
                            ConnectionState::Reconnecting { .. } => "↻ Reconnecting…",
                            _ if self.conn_state.is_busy() => "◌ Loading tabs…",
                            _ => "No open tabs",
                        }
                    } else if inst.running {
                        "Running · click to switch"
                    } else {
                        "Sleeping · click to wake"
                    };
                    let clickable_idx = (!is_active_browser).then_some(idx);
                    let hint_row = self.make_sidebar_hint_row(hint, clickable_idx);
                    self.add_sidebar_row(hint_row);
                } else {
                    for tab in &group_tabs {
                        let is_selected = is_active_browser && tab.tab_id == self.active_tab_id;
                        let target_idx = self.sidebar_tab_targets.len();
                        self.sidebar_tab_targets.push(SidebarTabTarget {
                            cloud_instance_index: Some(idx),
                            tab_id: tab.tab_id,
                        });
                        let row = self.make_sidebar_tab_row(
                            tab,
                            target_idx,
                            is_selected,
                            is_active_browser,
                        );
                        self.add_sidebar_row(row);
                    }
                }
            }
        } else {
            let host_label = self
                .endpoint
                .as_ref()
                .map(|e| e.display_host.as_str())
                .unwrap_or("Browser");
            let dot = if matches!(self.conn_state, ConnectionState::Connected { .. }) {
                "●"
            } else {
                "○"
            };
            let header = self.make_browser_group_header(&format!("{dot} {host_label}"), None, true);
            self.add_sidebar_row(header);

            for tab in self.tabs.clone() {
                let is_selected = tab.tab_id == self.active_tab_id;
                let target_idx = self.sidebar_tab_targets.len();
                self.sidebar_tab_targets.push(SidebarTabTarget {
                    cloud_instance_index: None,
                    tab_id: tab.tab_id,
                });
                let row = self.make_sidebar_tab_row(&tab, target_idx, is_selected, true);
                self.add_sidebar_row(row);
            }
        }
    }

    fn add_sidebar_row(&mut self, row: Retained<NSView>) {
        self.sidebar_stack.addArrangedSubview(&row);
        row.widthAnchor()
            .constraintEqualToAnchor(&self.sidebar_stack.widthAnchor())
            .setActive(true);
        self.sidebar_rows.push(row);
    }

    fn make_browser_group_header(
        &self,
        title: &str,
        cloud_index: Option<usize>,
        is_active: bool,
    ) -> Retained<NSView> {
        let row = NSView::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(220.0, 26.0)),
        );
        row.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.heightAnchor()
            .constraintEqualToConstant(26.0)
            .setActive(true);

        let target: &AnyObject = &self.action_target;
        let btn = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(title),
                cloud_index.map(|_| target),
                cloud_index.map(|_| sel!(onSelectCloudInstance:)),
                self.mtm,
            )
        };
        if let Some(idx) = cloud_index {
            btn.setTag(idx as isize);
        }
        btn.setBordered(false);
        btn.setAlignment(NSTextAlignment::Left);
        btn.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
        let font = if is_active {
            NSFont::boldSystemFontOfSize(12.0)
        } else {
            NSFont::systemFontOfSize(12.0)
        };
        btn.setFont(Some(&font));
        btn.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&btn);

        btn.leadingAnchor()
            .constraintEqualToAnchor_constant(&row.leadingAnchor(), 8.0)
            .setActive(true);
        btn.centerYAnchor()
            .constraintEqualToAnchor(&row.centerYAnchor())
            .setActive(true);

        if is_active {
            let plus_btn = if let Some(img) =
                NSImage::imageWithSystemSymbolName_accessibilityDescription(
                    &NSString::from_str("plus"),
                    Some(&NSString::from_str("New Tab")),
                ) {
                unsafe {
                    NSButton::buttonWithImage_target_action(
                        &img,
                        Some(target),
                        Some(sel!(onNewTab:)),
                        self.mtm,
                    )
                }
            } else {
                unsafe {
                    NSButton::buttonWithTitle_target_action(
                        &NSString::from_str("+"),
                        Some(target),
                        Some(sel!(onNewTab:)),
                        self.mtm,
                    )
                }
            };
            plus_btn.setBordered(false);
            plus_btn.setTranslatesAutoresizingMaskIntoConstraints(false);
            row.addSubview(&plus_btn);

            plus_btn
                .trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
                .setActive(true);
            plus_btn
                .centerYAnchor()
                .constraintEqualToAnchor(&row.centerYAnchor())
                .setActive(true);
            plus_btn
                .widthAnchor()
                .constraintEqualToConstant(22.0)
                .setActive(true);
            btn.trailingAnchor()
                .constraintEqualToAnchor_constant(&plus_btn.leadingAnchor(), -4.0)
                .setActive(true);
        } else {
            btn.trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
                .setActive(true);
        }

        row
    }

    fn make_sidebar_hint_row(&self, text: &str, cloud_index: Option<usize>) -> Retained<NSView> {
        let row = NSView::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(220.0, 24.0)),
        );
        row.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.heightAnchor()
            .constraintEqualToConstant(24.0)
            .setActive(true);

        if let Some(idx) = cloud_index {
            let target: &AnyObject = &self.action_target;
            let btn = unsafe {
                NSButton::buttonWithTitle_target_action(
                    &NSString::from_str(text),
                    Some(target),
                    Some(sel!(onSelectCloudInstance:)),
                    self.mtm,
                )
            };
            btn.setTag(idx as isize);
            btn.setBordered(false);
            btn.setAlignment(NSTextAlignment::Left);
            btn.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
            btn.setFont(Some(&NSFont::systemFontOfSize(11.0)));
            btn.setTranslatesAutoresizingMaskIntoConstraints(false);
            row.addSubview(&btn);

            btn.leadingAnchor()
                .constraintEqualToAnchor_constant(&row.leadingAnchor(), 22.0)
                .setActive(true);
            btn.trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
                .setActive(true);
            btn.centerYAnchor()
                .constraintEqualToAnchor(&row.centerYAnchor())
                .setActive(true);
            return row;
        }

        let label = NSTextField::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(190.0, 18.0)),
        );
        label.setEditable(false);
        label.setBordered(false);
        label.setDrawsBackground(false);
        label.setStringValue(&NSString::from_str(text));
        label.setFont(Some(&NSFont::systemFontOfSize(11.0)));
        label.setTextColor(Some(&NSColor::secondaryLabelColor()));
        label.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&label);

        label
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&row.leadingAnchor(), 22.0)
            .setActive(true);
        label
            .trailingAnchor()
            .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
            .setActive(true);
        label
            .centerYAnchor()
            .constraintEqualToAnchor(&row.centerYAnchor())
            .setActive(true);
        row
    }

    /// Fixed-geometry tab row so favicons & titles line up to the exact pixel whether selected or not.
    fn make_sidebar_tab_row(
        &self,
        tab: &TabInfo,
        target_index: usize,
        is_selected: bool,
        can_close: bool,
    ) -> Retained<NSView> {
        let row = NSView::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(220.0, 28.0)),
        );
        row.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.heightAnchor()
            .constraintEqualToConstant(28.0)
            .setActive(true);
        row.setWantsLayer(true);
        if let Some(layer) = row.layer() {
            layer.setCornerRadius(6.0);
            if is_selected {
                let bg = NSColor::controlAccentColor().colorWithAlphaComponent(0.24);
                let cg = bg.CGColor();
                layer.setBackgroundColor(Some(&cg));
            } else {
                layer.setBackgroundColor(None);
            }
        }

        let target: &AnyObject = &self.action_target;

        // Full-row transparent hit target behind the close button
        let hit_btn = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(""),
                Some(target),
                Some(sel!(onSidebarTabClicked:)),
                self.mtm,
            )
        };
        hit_btn.setTag(target_index as isize);
        hit_btn.setBordered(false);
        hit_btn.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&hit_btn);
        hit_btn
            .topAnchor()
            .constraintEqualToAnchor(&row.topAnchor())
            .setActive(true);
        hit_btn
            .bottomAnchor()
            .constraintEqualToAnchor(&row.bottomAnchor())
            .setActive(true);
        hit_btn
            .leadingAnchor()
            .constraintEqualToAnchor(&row.leadingAnchor())
            .setActive(true);
        hit_btn
            .trailingAnchor()
            .constraintEqualToAnchor(&row.trailingAnchor())
            .setActive(true);

        // Fixed 16×16 favicon image view at x = 14pt (identical for selected & unselected rows!)
        let icon_view = if let Some(icon) = self.favicon_for_tab(tab) {
            NSImageView::imageViewWithImage(&icon, self.mtm)
        } else {
            NSImageView::initWithFrame(
                self.mtm.alloc(),
                CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(16.0, 16.0)),
            )
        };
        icon_view.setImageScaling(NSImageScaling::ScaleProportionallyDown);
        icon_view.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&icon_view);
        icon_view
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&row.leadingAnchor(), 14.0)
            .setActive(true);
        icon_view
            .centerYAnchor()
            .constraintEqualToAnchor(&row.centerYAnchor())
            .setActive(true);
        icon_view
            .widthAnchor()
            .constraintEqualToConstant(16.0)
            .setActive(true);
        icon_view
            .heightAnchor()
            .constraintEqualToConstant(16.0)
            .setActive(true);

        // Title label at fixed x = 36pt
        let title_text = if tab.title.trim().is_empty() {
            if tab.url.is_empty() {
                "New Tab".to_owned()
            } else {
                tab.url.clone()
            }
        } else {
            tab.title.clone()
        };
        let label_str = if tab.is_loading {
            format!("{title_text} …")
        } else {
            title_text
        };
        let title_label = NSTextField::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(148.0, 18.0)),
        );
        title_label.setEditable(false);
        title_label.setSelectable(false);
        title_label.setBordered(false);
        title_label.setDrawsBackground(false);
        title_label.setStringValue(&NSString::from_str(&label_str));
        title_label.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
        let title_font = if is_selected {
            NSFont::systemFontOfSize_weight(12.5, 0.23)
        } else {
            NSFont::systemFontOfSize(12.5)
        };
        title_label.setFont(Some(&title_font));
        let title_color = if is_selected {
            NSColor::labelColor()
        } else {
            NSColor::secondaryLabelColor()
        };
        title_label.setTextColor(Some(&title_color));
        title_label.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&title_label);

        title_label
            .leadingAnchor()
            .constraintEqualToAnchor_constant(&icon_view.trailingAnchor(), 8.0)
            .setActive(true);
        title_label
            .centerYAnchor()
            .constraintEqualToAnchor(&row.centerYAnchor())
            .setActive(true);

        if can_close {
            let close_btn = if let Some(img) =
                NSImage::imageWithSystemSymbolName_accessibilityDescription(
                    &NSString::from_str("xmark"),
                    Some(&NSString::from_str("Close Tab")),
                ) {
                img.setSize(CGSize::new(10.0, 10.0));
                unsafe {
                    NSButton::buttonWithImage_target_action(
                        &img,
                        Some(target),
                        Some(sel!(onCloseTabByTag:)),
                        self.mtm,
                    )
                }
            } else {
                unsafe {
                    NSButton::buttonWithTitle_target_action(
                        &NSString::from_str("×"),
                        Some(target),
                        Some(sel!(onCloseTabByTag:)),
                        self.mtm,
                    )
                }
            };
            close_btn.setTag(tab.tab_id as isize);
            close_btn.setBordered(false);
            close_btn.setTranslatesAutoresizingMaskIntoConstraints(false);
            row.addSubview(&close_btn);

            close_btn
                .trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
                .setActive(true);
            close_btn
                .centerYAnchor()
                .constraintEqualToAnchor(&row.centerYAnchor())
                .setActive(true);
            close_btn
                .widthAnchor()
                .constraintEqualToConstant(20.0)
                .setActive(true);
            title_label
                .trailingAnchor()
                .constraintEqualToAnchor_constant(&close_btn.leadingAnchor(), -4.0)
                .setActive(true);
        } else {
            title_label
                .trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -8.0)
                .setActive(true);
        }

        row
    }

    fn build_native_context_menu(
        &self,
        sx: f32,
        sy: f32,
    ) -> Option<(Retained<NSMenu>, CGPoint, Retained<NSView>)> {
        let ctx = self.last_context_menu.as_ref()?;
        let menu = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str("Context"));
        menu.setAutoenablesItems(false);
        let target: &AnyObject = &self.action_target;

        let add_item = |title: &str, action: objc2::runtime::Sel, enabled: bool| {
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    self.mtm.alloc(),
                    &NSString::from_str(title),
                    Some(action),
                    &NSString::from_str(""),
                )
            };
            unsafe { item.setTarget(Some(target)) };
            item.setEnabled(enabled);
            menu.addItem(&item);
        };

        if !ctx.link_url.is_empty() {
            add_item("Open Link in New Tab", sel!(ctxOpenLinkNewTab:), true);
            add_item("Copy Link Address", sel!(ctxCopyLink:), true);
            menu.addItem(&NSMenuItem::separatorItem(self.mtm));
        }
        if !ctx.selection_text.is_empty() {
            add_item("Copy", sel!(ctxCopySelection:), true);
        }
        if ctx.is_editable {
            add_item("Paste", sel!(ctxPaste:), true);
        }
        add_item("Select All", sel!(ctxSelectAll:), true);
        menu.addItem(&NSMenuItem::separatorItem(self.mtm));
        add_item("Back", sel!(onBack:), ctx.can_go_back);
        add_item("Forward", sel!(onForward:), ctx.can_go_forward);
        add_item("Reload", sel!(onReload:), true);

        let bounds = self.metal_view.bounds();
        let loc = self.last_pointer_view.unwrap_or((sx, sy));
        let pt = CGPoint::new(loc.0 as f64, (bounds.size.height - loc.1 as f64).max(0.0));
        let view: Retained<NSView> = Retained::into_super(self.metal_view.clone());
        Some((menu, pt, view))
    }

    fn build_native_select_menu(
        &self,
        rect: Rect,
        selected_index: i32,
    ) -> (Retained<NSMenu>, CGPoint, Retained<NSView>) {
        let menu = NSMenu::initWithTitle(self.mtm.alloc(), &NSString::from_str("Select"));
        menu.setAutoenablesItems(false);
        let target: &AnyObject = &self.action_target;

        let mut last_group = String::new();
        for opt in &self.last_select_options {
            if !opt.group.is_empty() && opt.group != last_group {
                let hdr = unsafe {
                    NSMenuItem::initWithTitle_action_keyEquivalent(
                        self.mtm.alloc(),
                        &NSString::from_str(&opt.group),
                        None,
                        &NSString::from_str(""),
                    )
                };
                hdr.setEnabled(false);
                menu.addItem(&hdr);
                last_group = opt.group.clone();
            }
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    self.mtm.alloc(),
                    &NSString::from_str(&opt.label),
                    Some(sel!(onSelectOption:)),
                    &NSString::from_str(""),
                )
            };
            unsafe { item.setTarget(Some(target)) };
            item.setTag(opt.index as isize);
            item.setEnabled(!opt.disabled);
            if opt.index as i32 == selected_index {
                item.setState(NSControlStateValueOn);
            }
            menu.addItem(&item);
        }

        let bounds = self.metal_view.bounds();
        let pt = CGPoint::new(
            rect.left as f64,
            (bounds.size.height - rect.bottom as f64).max(0.0),
        );
        let view: Retained<NSView> = Retained::into_super(self.metal_view.clone());
        (menu, pt, view)
    }
}

pub fn run_create_cloud_instance_modal(mtm: MainThreadMarker, sess: StoredCloudSession) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str("New Cloud Browser"));
    alert.setInformativeText(&NSString::from_str(
        "Give this persistent cloud browser a name (optional).",
    ));
    alert.addButtonWithTitle(&NSString::from_str("Create"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let input = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(320.0, 26.0)),
    );
    input.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
    input.setPlaceholderString(Some(&NSString::from_str("e.g. Work, Research")));
    alert.setAccessoryView(Some(&input));
    if alert.runModal() == 1000 {
        let label = input.stringValue().to_string();
        let opt = (!label.trim().is_empty()).then_some(label);
        with_app(|app| app.finish_create_cloud_instance(sess, opt));
    } else {
        with_app(|app| app.focus_viewport());
    }
}

pub fn run_connect_remote_modal(mtm: MainThreadMarker, prefill: &str) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str("Connect to Browsish"));
    alert.setInformativeText(&NSString::from_str(
        "Enter a cloud host (e.g. https://browsish.semistrict.com), a signed /i/<token> link, or a local server (127.0.0.1:4747).",
    ));
    alert.addButtonWithTitle(&NSString::from_str("Connect"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let input = NSTextField::initWithFrame(
        mtm.alloc(),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(360.0, 26.0)),
    );
    input.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
    input.setPlaceholderString(Some(&NSString::from_str(DEFAULT_REMOTE_HOST)));
    input.setStringValue(&NSString::from_str(prefill));
    alert.setAccessoryView(Some(&input));
    if alert.runModal() == 1000 {
        let entered = input.stringValue().to_string();
        with_app(|app| {
            if let Err(err) = app.connect_remote(&entered, None) {
                app.conn_state = ConnectionState::Error(err);
                app.conn_state_since = Instant::now();
                app.update_status_ui();
                app.render_now(false);
            }
            app.focus_viewport();
        });
    } else {
        with_app(|app| app.focus_viewport());
    }
}

fn image_from_bytes(bytes: &[u8], size_pt: f64) -> Option<Retained<NSImage>> {
    if bytes.is_empty() {
        return None;
    }
    let data = NSData::with_bytes(bytes);
    let img = NSImage::initWithData(NSImage::alloc(), &data)?;
    img.setSize(CGSize::new(size_pt, size_pt));
    Some(img)
}

pub fn normalize_omnibox_input(raw: &str) -> String {
    let s = raw.trim();
    if s.contains("://")
        || s.starts_with("about:")
        || s.starts_with("data:")
        || s.starts_with("chrome:")
        || s.starts_with("browsish:")
    {
        return s.to_owned();
    }
    if !s.contains(' ') && (s.contains('.') || s.starts_with("localhost")) {
        if s.starts_with("localhost") || s.starts_with("127.0.0.1") {
            return format!("http://{s}");
        }
        return format!("https://{s}");
    }
    let encoded: String = url::form_urlencoded::byte_serialize(s.as_bytes()).collect();
    format!("https://www.google.com/search?q={encoded}")
}

pub fn modifiers_from_ns(flags: NSEventModifierFlags) -> u8 {
    let mut m = 0u8;
    if flags.contains(NSEventModifierFlags::Shift) {
        m |= 1;
    }
    if flags.contains(NSEventModifierFlags::Control) {
        m |= 2;
    }
    if flags.contains(NSEventModifierFlags::Option) {
        m |= 4;
    }
    if flags.contains(NSEventModifierFlags::Command) {
        m |= 8;
    }
    m
}

pub fn write_clipboard(text: &str) {
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    unsafe {
        pb.setString_forType(&NSString::from_str(text), NSPasteboardTypeString);
    }
}

pub fn read_clipboard() -> Option<String> {
    let pb = NSPasteboard::generalPasteboard();
    let s = unsafe { pb.stringForType(NSPasteboardTypeString) }?;
    Some(s.to_string())
}

#[allow(deprecated)]
fn cursor_for_kind(kind: CursorKind) -> Retained<NSCursor> {
    match kind {
        CursorKind::Pointer => NSCursor::pointingHandCursor(),
        CursorKind::Text => NSCursor::IBeamCursor(),
        CursorKind::VerticalText => NSCursor::IBeamCursorForVerticalLayout(),
        CursorKind::Grab => NSCursor::openHandCursor(),
        CursorKind::Grabbing => NSCursor::closedHandCursor(),
        CursorKind::NotAllowed => NSCursor::operationNotAllowedCursor(),
        CursorKind::EwResize => NSCursor::resizeLeftRightCursor(),
        CursorKind::NsResize => NSCursor::resizeUpDownCursor(),
        CursorKind::Crosshair => NSCursor::crosshairCursor(),
        CursorKind::ContextMenu => NSCursor::contextualMenuCursor(),
        _ => NSCursor::arrowCursor(),
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_status_card(
    canvas: &skia_safe::Canvas,
    font: &SkFont,
    view_w: f32,
    view_h: f32,
    dpr: f32,
    state: &ConnectionState,
    total_elapsed: f32,
    stage_elapsed: f32,
) {
    canvas.save();
    canvas.scale((dpr, dpr));

    let (headline, detail, step_idx, is_err) = match state {
        ConnectionState::Disconnected => (
            "Not connected".to_owned(),
            "Press ⌘K or click Connect… to open browsish.semistrict.com".to_owned(),
            0usize,
            false,
        ),
        ConnectionState::Discovering(h) => (
            format!("Connecting to {h}…"),
            format!("Checking endpoint · {stage_elapsed:.1}s"),
            0,
            false,
        ),
        ConnectionState::Authenticating(h) => (
            "Finish signing in in your browser".to_owned(),
            format!("Waiting for {h} sign-in callback · {stage_elapsed:.0}s"),
            0,
            false,
        ),
        ConnectionState::LoadingInstances(h) => (
            "Loading your cloud browsers…".to_owned(),
            format!("Fetching instances from {h} · {stage_elapsed:.1}s"),
            1,
            false,
        ),
        ConnectionState::WakingInstance { name, host } => (
            format!("Waking cloud browser '{name}'…"),
            format!("Booting Chrome container on {host} · {stage_elapsed:.1}s"),
            2,
            false,
        ),
        ConnectionState::Connecting { name, host } => (
            format!("Connecting to '{name}'…"),
            format!("Opening vector stream on {host} · {stage_elapsed:.1}s"),
            2,
            false,
        ),
        ConnectionState::WaitingForFirstFrame { name, host } => (
            format!("Loading '{name}'…"),
            format!("Waiting for first vector frame from {host} · {stage_elapsed:.1}s"),
            3,
            false,
        ),
        ConnectionState::Connected { name, host } => (
            format!("Connected to '{name}'"),
            format!("{host} · {total_elapsed:.1}s"),
            4,
            false,
        ),
        ConnectionState::Reconnecting { name, reason } => (
            format!("Reconnecting to '{name}'…"),
            format!("{reason} · {stage_elapsed:.1}s"),
            2,
            false,
        ),
        ConnectionState::Error(err) => (
            "Connection error".to_owned(),
            format!("{err}  (press ⌘K to reconnect)"),
            0,
            true,
        ),
    };

    let card_w = 420.0_f32.min((view_w - 40.0).max(260.0));
    let card_h = 200.0_f32;
    let cx = (view_w - card_w) * 0.5;
    let cy = (view_h - card_h) * 0.5;
    let card_rect = SkRect::from_xywh(cx, cy, card_w, card_h);

    let mut card_bg = SkPaint::default();
    card_bg.set_anti_alias(true);
    card_bg.set_color(Color::from_argb(0xf0, 0x18, 0x1b, 0x24));
    canvas.draw_rrect(RRect::new_rect_xy(card_rect, 12.0, 12.0), &card_bg);

    let mut border = SkPaint::default();
    border.set_anti_alias(true);
    border.set_style(PaintStyle::Stroke);
    border.set_stroke_width(1.0);
    border.set_color(if is_err {
        Color::from_argb(0xaa, 0xf8, 0x71, 0x71)
    } else {
        Color::from_argb(0x44, 0x94, 0xa3, 0xb8)
    });
    canvas.draw_rrect(RRect::new_rect_xy(card_rect, 12.0, 12.0), &border);

    if state.is_busy() {
        let spin_cx = cx + 30.0;
        let spin_cy = cy + 34.0;
        let r = 9.0;
        let mut track = SkPaint::default();
        track.set_anti_alias(true);
        track.set_style(PaintStyle::Stroke);
        track.set_stroke_width(2.2);
        track.set_color(Color::from_argb(0x33, 0x94, 0xa3, 0xb8));
        canvas.draw_circle((spin_cx, spin_cy), r, &track);

        let mut arc_paint = SkPaint::default();
        arc_paint.set_anti_alias(true);
        arc_paint.set_style(PaintStyle::Stroke);
        arc_paint.set_stroke_width(2.4);
        arc_paint.set_color(Color::from_argb(0xff, 0x38, 0xbd, 0xf8));
        let start_deg = (total_elapsed * 320.0) % 360.0;
        let oval = SkRect::from_xywh(spin_cx - r, spin_cy - r, r * 2.0, r * 2.0);
        let mut pb = PathBuilder::new();
        pb.add_arc(oval, start_deg, 110.0);
        canvas.draw_path(&pb.detach(), &arc_paint);
    }

    let mut title_font = font.clone();
    title_font.set_size(14.5);
    let mut title_paint = SkPaint::default();
    title_paint.set_anti_alias(true);
    title_paint.set_color(if is_err {
        Color::from_argb(0xff, 0xfc, 0xa5, 0xa5)
    } else {
        Color::from_argb(0xff, 0xf1, 0xf5, 0xf9)
    });
    let text_x = if state.is_busy() { cx + 50.0 } else { cx + 22.0 };
    canvas.draw_str(&headline, (text_x, cy + 39.0), &title_font, &title_paint);

    let mut sub_font = font.clone();
    sub_font.set_size(11.5);
    let mut sub_paint = SkPaint::default();
    sub_paint.set_anti_alias(true);
    sub_paint.set_color(Color::from_argb(0xff, 0x94, 0xa3, 0xb8));
    let clipped_detail: String = detail.chars().take(60).collect();
    canvas.draw_str(&clipped_detail, (cx + 22.0, cy + 62.0), &sub_font, &sub_paint);

    let steps = [
        "Authenticate with cloud host",
        "Load cloud browser instances",
        "Wake container & open BVS stream",
        "Render first vector frame",
    ];
    let mut step_font = font.clone();
    step_font.set_size(12.0);
    for (i, label) in steps.iter().enumerate() {
        let y = cy + 96.0 + (i as f32) * 23.0;
        let icon_x = cx + 28.0;
        let icon_y = y - 4.0;
        let mut p = SkPaint::default();
        p.set_anti_alias(true);

        if is_err && i == step_idx {
            p.set_style(PaintStyle::Stroke);
            p.set_stroke_width(1.8);
            p.set_color(Color::from_argb(0xff, 0xf8, 0x71, 0x71));
            let mut pb = PathBuilder::new();
            pb.move_to((icon_x - 3.5, icon_y - 3.5));
            pb.line_to((icon_x + 3.5, icon_y + 3.5));
            pb.move_to((icon_x + 3.5, icon_y - 3.5));
            pb.line_to((icon_x - 3.5, icon_y + 3.5));
            canvas.draw_path(&pb.detach(), &p);
        } else if i < step_idx {
            p.set_style(PaintStyle::Stroke);
            p.set_stroke_width(1.8);
            p.set_color(Color::from_argb(0xff, 0x4a, 0xde, 0x80));
            let mut pb = PathBuilder::new();
            pb.move_to((icon_x - 4.0, icon_y + 0.2));
            pb.line_to((icon_x - 1.2, icon_y + 3.0));
            pb.line_to((icon_x + 4.2, icon_y - 3.0));
            canvas.draw_path(&pb.detach(), &p);
        } else if i == step_idx && state.is_busy() {
            p.set_style(PaintStyle::Fill);
            p.set_color(Color::from_argb(0xff, 0x38, 0xbd, 0xf8));
            canvas.draw_circle((icon_x, icon_y), 3.2, &p);
        } else {
            p.set_style(PaintStyle::Stroke);
            p.set_stroke_width(1.4);
            p.set_color(Color::from_argb(0xff, 0x47, 0x55, 0x69));
            canvas.draw_circle((icon_x, icon_y), 3.4, &p);
        }

        let mut lp = SkPaint::default();
        lp.set_anti_alias(true);
        lp.set_color(if i <= step_idx {
            Color::from_argb(0xff, 0xe2, 0xe8, 0xf0)
        } else {
            Color::from_argb(0xff, 0x64, 0x74, 0x8b)
        });
        canvas.draw_str(label, (cx + 46.0, y), &step_font, &lp);
    }

    canvas.restore();
}

fn draw_hud_overlay(
    canvas: &skia_safe::Canvas,
    font: &SkFont,
    dpr: f32,
    stats: &crate::renderer::RenderStats,
    state: &ConnectionState,
) {
    canvas.save();
    canvas.scale((dpr, dpr));
    let lines = [
        "renderer  Skia Ganesh (Metal)".to_owned(),
        format!("status    {state:?}"),
        format!(
            "frame     #{} · {} layers · {:.2}ms",
            stats.frame_seq, stats.layers, stats.last_composite_ms
        ),
        format!(
            "cache     {}f / {}i / {}dl",
            stats.fonts_cached, stats.images_cached, stats.pictures_cached
        ),
        format!(
            "wire      {:.1} KB total",
            stats.wire_bytes_total as f64 / 1024.0
        ),
    ];
    let box_rect = SkRect::from_xywh(12.0, 12.0, 320.0, 20.0 + lines.len() as f32 * 16.0);
    let mut bg = SkPaint::default();
    bg.set_anti_alias(true);
    bg.set_color(Color::from_argb(0xcc, 0x0b, 0x0e, 0x14));
    canvas.draw_rrect(RRect::new_rect_xy(box_rect, 8.0, 8.0), &bg);

    let mut text_paint = SkPaint::default();
    text_paint.set_anti_alias(true);
    text_paint.set_color(Color::from_argb(0xff, 0x98, 0xe4, 0xc2));
    for (i, line) in lines.iter().enumerate() {
        canvas.draw_str(line, (22.0, 30.0 + i as f32 * 16.0), font, &text_paint);
    }
    canvas.restore();
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}
