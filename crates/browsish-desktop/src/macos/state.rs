use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bvs_proto::{
    ClientMessage, CursorKind, KeyKind, NavActionKind, PointerKind, Rect, SelectOptionItem,
    ServerMessage, TabInfo, TabKind,
};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, MainThreadMarker, sel};
use objc2_app_kit::{
    NSAlert, NSApplication, NSBezelStyle, NSButton, NSCellImagePosition, NSColor,
    NSControlStateValueOff, NSControlStateValueOn, NSCursor, NSEventModifierFlags, NSFont, NSImage,
    NSImageScaling, NSLayoutConstraint, NSLineBreakMode, NSMenu, NSMenuItem, NSPasteboard,
    NSPasteboardTypeString, NSStackView, NSTextAlignment, NSTextField, NSTextFieldBezelStyle,
    NSView, NSWindow,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSData, NSString};
use skia_safe::{
    Color, Font as SkFont, FontMgr, Paint as SkPaint, PaintStyle, PathBuilder, RRect,
    Rect as SkRect,
};

use crate::cloud::CloudInstance;
use crate::config::{DEFAULT_REMOTE_HOST, DesktopConfig, RemoteEndpoint, StoredCloudSession};
use crate::favicon::{decode_data_url, resolve_favicon_url};
use crate::macos::actions::BrowsishActionTarget;
use crate::macos::metal::MetalSkiaContext;
use crate::macos::metal_view::BrowsishMetalView;
use crate::renderer::BvsRenderer;
use crate::transport::{ConnectionState, TransportEvent, TransportHandle};

const SCROLL_WIRE_INTERVAL_MS: u128 = 33;
pub const SIDEBAR_EXPANDED_WIDTH: f64 = 232.0;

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
    /// `Some(idx)` for a cloud browser in `cloud_instances`, `None` for direct/active browser.
    pub cloud_instance_index: Option<usize>,
    pub tab_id: u32,
}

pub struct AppState {
    pub mtm: MainThreadMarker,
    pub config: DesktopConfig,
    pub endpoint: Option<RemoteEndpoint>,
    pub transport: TransportHandle,
    pub transport_rx: std::sync::mpsc::Receiver<TransportEvent>,
    pub wake_flag: Arc<AtomicBool>,
    pub renderer: BvsRenderer,
    pub metal: MetalSkiaContext,

    pub window: Retained<NSWindow>,
    pub metal_view: Retained<BrowsishMetalView>,
    pub url_field: Retained<NSTextField>,
    pub back_btn: Retained<NSButton>,
    pub fwd_btn: Retained<NSButton>,
    pub reload_btn: Retained<NSButton>,
    pub status_btn: Retained<NSButton>,

    // Collapsible left sidebar (grouped by browser with favicons)
    pub sidebar_view: Retained<NSView>,
    pub sidebar_sep: Retained<NSView>,
    pub sidebar_width: Retained<NSLayoutConstraint>,
    pub sidebar_stack: Retained<NSStackView>,
    pub sidebar_rows: Vec<Retained<NSView>>,
    pub sidebar_tab_targets: Vec<SidebarTabTarget>,
    pub sidebar_open: bool,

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
        // Clear coalescing flag before draining so any events arriving mid-drain reschedule a wake.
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
                    let img = image_from_bytes(&bytes);
                    self.favicon_cache.insert(url, img);
                    need_sidebar_rebuild = true;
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
                        let page_tabs: Vec<TabInfo> = tabs
                            .into_iter()
                            .filter(|t| t.kind == TabKind::Tab)
                            .collect();
                        if self.active_tab_id != active_tab_id {
                            self.renderer.scroll.reset();
                            self.pending_scroll = None;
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
            self.render_now();
        }

        if let Some((sx, sy)) = popup_context_menu {
            self.show_native_context_menu(sx, sy);
        }
        if let Some((rect, selected_index)) = popup_select {
            self.show_native_select_menu(rect, selected_index);
        }
    }

    pub fn tick(&mut self) {
        let now = Instant::now();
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

        // Keep spinner & elapsed seconds smoothly animating while connecting/waking.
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
            self.render_now();
        }
    }

    pub fn render_now(&mut self) {
        let (view_w, view_h, dpr) = self.viewport_metrics();
        let show_hud = self.show_hud;
        let conn_state = self.conn_state.clone();
        let elapsed_secs = self.connect_started_at.elapsed().as_secs_f32();
        let stage_elapsed_secs = self.conn_state_since.elapsed().as_secs_f32();
        let hud_font = self.hud_font.clone();
        let renderer = &mut self.renderer;

        self.metal.render(view_w, view_h, dpr, |canvas| {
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
        self.sidebar_open = open;
        self.sidebar_view.setHidden(!open);
        self.sidebar_sep.setHidden(!open);
        self.sidebar_width
            .setConstant(if open { SIDEBAR_EXPANDED_WIDTH } else { 0.0 });
        self.window.layoutIfNeeded();
        self.sync_viewport_if_changed();
        self.render_now();
    }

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
        self.endpoint = Some(ep.clone());
        self.connect_started_at = Instant::now();
        self.conn_state_since = Instant::now();
        self.renderer.reset_for_reconnect();
        self.pending_scroll = None;
        self.tabs.clear();
        self.rebuild_sidebar();
        let (w, h, dpr) = self.viewport_metrics();
        self.last_viewport_sent = (w, h, dpr);
        self.transport.update_viewport(w, h, dpr);
        self.transport
            .connect(ep, initial_url, None, stored_session, preferred_slug);
        self.update_status_ui();
        self.render_now();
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
        if let Some(sess) = &mut self.cloud_session {
            sess.last_instance_slug = Some(inst.slug.clone());
            self.config.save_cloud_session(sess.clone());
        }
        self.active_cloud_slug = Some(inst.slug.clone());
        self.connect_started_at = Instant::now();
        self.conn_state_since = Instant::now();
        self.renderer.reset_for_reconnect();
        self.pending_scroll = None;
        self.tabs = self
            .cloud_instance_tabs
            .get(&inst.slug)
            .cloned()
            .unwrap_or_default();
        self.active_tab_id = target_tab_id.unwrap_or(0);
        self.rebuild_sidebar();
        let (w, h, dpr) = self.viewport_metrics();
        self.last_viewport_sent = (w, h, dpr);
        self.transport.update_viewport(w, h, dpr);
        self.transport.connect(
            ep,
            None,
            target_tab_id,
            self.cloud_session.clone(),
            Some(inst.slug),
        );
        self.update_status_ui();
        self.render_now();
    }

    pub fn prompt_create_cloud_instance(&mut self) {
        let Some(sess) = self.cloud_session.clone() else {
            self.create_tab("");
            self.focus_url_bar();
            return;
        };
        let alert = NSAlert::new(self.mtm);
        alert.setMessageText(&NSString::from_str("New Cloud Browser"));
        alert.setInformativeText(&NSString::from_str(
            "Give this persistent cloud browser a name (optional).",
        ));
        alert.addButtonWithTitle(&NSString::from_str("Create"));
        alert.addButtonWithTitle(&NSString::from_str("Cancel"));
        let input = NSTextField::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(320.0, 26.0)),
        );
        input.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
        input.setPlaceholderString(Some(&NSString::from_str("e.g. Work, Research")));
        alert.setAccessoryView(Some(&input));
        if alert.runModal() == 1000 {
            let label = input.stringValue().to_string();
            let opt = (!label.trim().is_empty()).then_some(label);
            self.connect_started_at = Instant::now();
            self.conn_state_since = Instant::now();
            self.renderer.reset_for_reconnect();
            self.tabs.clear();
            self.rebuild_sidebar();
            self.transport.create_cloud_instance(sess, opt);
            self.render_now();
        }
        self.focus_viewport();
    }

    pub fn sign_out_cloud(&mut self) {
        if let Some(sess) = self.cloud_session.take() {
            self.config.clear_cloud_session(&sess.origin);
        }
        self.cloud_instances.clear();
        self.cloud_instance_tabs.clear();
        self.active_cloud_slug = None;
        self.disconnect_remote();
        self.rebuild_sidebar();
    }

    pub fn disconnect_remote(&mut self) {
        self.transport.disconnect();
        self.conn_state = ConnectionState::Disconnected;
        self.conn_state_since = Instant::now();
        self.update_status_ui();
        self.render_now();
    }

    pub fn show_status_menu_or_connect(&mut self) {
        if self.cloud_instances.is_empty() && self.cloud_session.is_none() {
            self.prompt_connect_remote();
            return;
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
        menu.popUpMenuPositioningItem_atLocation_inView(
            None,
            CGPoint::new(0.0, bounds.size.height),
            Some(&self.status_btn),
        );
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
        // Don't send pointer traffic before the WebSocket is live.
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
        self.render_now();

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
        self.render_now();
    }

    pub fn reset_zoom(&mut self) {
        self.renderer.zoom.reset();
        self.renderer.dirty = true;
        self.render_now();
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
            let img = decode_data_url(&url).and_then(|b| image_from_bytes(&b));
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

    /// Rebuilds the vertical sidebar grouped by browser instance, with favicons and close buttons.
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
                        if self.conn_state.is_busy() {
                            "Loading tabs…"
                        } else {
                            "No open tabs"
                        }
                    } else if inst.running {
                        "Running · click to switch"
                    } else {
                        "Sleeping · click to wake"
                    };
                    let hint_row = self.make_sidebar_hint_row(hint);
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
            // Direct / local / standalone capability URL: single browser group.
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
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(212.0, 26.0)),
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
            .constraintEqualToAnchor_constant(&row.leadingAnchor(), 4.0)
            .setActive(true);
        btn.centerYAnchor()
            .constraintEqualToAnchor(&row.centerYAnchor())
            .setActive(true);

        if is_active {
            let plus_btn = if let Some(img) = NSImage::imageWithSystemSymbolName_accessibilityDescription(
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
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -4.0)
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

    fn make_sidebar_hint_row(&self, text: &str) -> Retained<NSView> {
        let row = NSView::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(212.0, 22.0)),
        );
        row.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.heightAnchor()
            .constraintEqualToConstant(22.0)
            .setActive(true);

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

    fn make_sidebar_tab_row(
        &self,
        tab: &TabInfo,
        target_index: usize,
        is_selected: bool,
        can_close: bool,
    ) -> Retained<NSView> {
        let row = NSView::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(212.0, 28.0)),
        );
        row.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.heightAnchor()
            .constraintEqualToConstant(28.0)
            .setActive(true);

        let title_text = if tab.title.trim().is_empty() {
            if tab.url.is_empty() {
                "New Tab".to_owned()
            } else {
                tab.url.clone()
            }
        } else {
            tab.title.clone()
        };
        let label = if tab.is_loading {
            format!(" {title_text} …")
        } else {
            format!(" {title_text}")
        };

        let target: &AnyObject = &self.action_target;
        let btn = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(&label),
                Some(target),
                Some(sel!(onSidebarTabClicked:)),
                self.mtm,
            )
        };
        btn.setTag(target_index as isize);
        if let Some(icon) = self.favicon_for_tab(tab) {
            btn.setImage(Some(&icon));
            btn.setImagePosition(NSCellImagePosition::ImageLeft);
            btn.setImageScaling(NSImageScaling::ScaleProportionallyDown);
        }
        btn.setAlignment(NSTextAlignment::Left);
        btn.setLineBreakMode(NSLineBreakMode::ByTruncatingTail);
        btn.setBezelStyle(NSBezelStyle::AccessoryBarAction);
        btn.setBordered(is_selected);
        btn.setState(if is_selected {
            NSControlStateValueOn
        } else {
            NSControlStateValueOff
        });
        btn.setFont(Some(&NSFont::systemFontOfSize(12.5)));
        btn.setTranslatesAutoresizingMaskIntoConstraints(false);
        row.addSubview(&btn);

        btn.leadingAnchor()
            .constraintEqualToAnchor_constant(&row.leadingAnchor(), 12.0)
            .setActive(true);
        btn.topAnchor()
            .constraintEqualToAnchor_constant(&row.topAnchor(), 1.0)
            .setActive(true);
        btn.bottomAnchor()
            .constraintEqualToAnchor_constant(&row.bottomAnchor(), -1.0)
            .setActive(true);

        if can_close {
            let close_btn = if let Some(img) = NSImage::imageWithSystemSymbolName_accessibilityDescription(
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
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -4.0)
                .setActive(true);
            close_btn
                .centerYAnchor()
                .constraintEqualToAnchor(&row.centerYAnchor())
                .setActive(true);
            close_btn
                .widthAnchor()
                .constraintEqualToConstant(20.0)
                .setActive(true);
            btn.trailingAnchor()
                .constraintEqualToAnchor_constant(&close_btn.leadingAnchor(), -2.0)
                .setActive(true);
        } else {
            btn.trailingAnchor()
                .constraintEqualToAnchor_constant(&row.trailingAnchor(), -6.0)
                .setActive(true);
        }

        row
    }

    pub fn prompt_connect_remote(&mut self) {
        let alert = NSAlert::new(self.mtm);
        alert.setMessageText(&NSString::from_str("Connect to Remote Browsish"));
        alert.setInformativeText(&NSString::from_str(
            "Enter a Browsish cloud host (e.g. https://browsish.semistrict.com), a signed capability link (/i/<token>/), or a local server.",
        ));
        alert.addButtonWithTitle(&NSString::from_str("Connect"));
        alert.addButtonWithTitle(&NSString::from_str("Cancel"));

        let input = NSTextField::initWithFrame(
            self.mtm.alloc(),
            CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(420.0, 26.0)),
        );
        input.setBezelStyle(NSTextFieldBezelStyle::RoundedBezel);
        input.setPlaceholderString(Some(&NSString::from_str(DEFAULT_REMOTE_HOST)));
        let prefill = self
            .cloud_session
            .as_ref()
            .map(|s| s.origin.as_str())
            .or_else(|| self.endpoint.as_ref().map(|e| e.base_url.as_str()))
            .or(self.config.last_remote_url.as_deref())
            .unwrap_or(DEFAULT_REMOTE_HOST);
        input.setStringValue(&NSString::from_str(prefill));
        alert.setAccessoryView(Some(&input));

        if alert.runModal() == 1000 {
            let entered = input.stringValue().to_string();
            if let Err(err) = self.connect_remote(&entered, None) {
                self.conn_state = ConnectionState::Error(err);
                self.conn_state_since = Instant::now();
                self.update_status_ui();
                self.render_now();
            }
        }
        self.focus_viewport();
    }

    fn show_native_context_menu(&self, sx: f32, sy: f32) {
        let Some(ctx) = &self.last_context_menu else {
            return;
        };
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
        menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&self.metal_view));
    }

    fn show_native_select_menu(&self, rect: Rect, selected_index: i32) {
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
        let picked =
            menu.popUpMenuPositioningItem_atLocation_inView(None, pt, Some(&self.metal_view));
        if !picked {
            self.transport
                .send(ClientMessage::SelectOption { index: -1 });
        }
    }
}

fn image_from_bytes(bytes: &[u8]) -> Option<Retained<NSImage>> {
    if bytes.is_empty() {
        return None;
    }
    let data = NSData::with_bytes(bytes);
    let img = NSImage::initWithData(NSImage::alloc(), &data)?;
    img.setSize(CGSize::new(16.0, 16.0));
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

    // Animated spinner arc when busy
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

    // 4-step live checklist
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
        let (glyph, col) = if is_err && i == step_idx {
            ("✕", Color::from_argb(0xff, 0xf8, 0x71, 0x71))
        } else if i < step_idx {
            ("✓", Color::from_argb(0xff, 0x4a, 0xde, 0x80))
        } else if i == step_idx && state.is_busy() {
            ("●", Color::from_argb(0xff, 0x38, 0xbd, 0xf8))
        } else {
            ("○", Color::from_argb(0xff, 0x47, 0x55, 0x69))
        };
        let mut p = SkPaint::default();
        p.set_anti_alias(true);
        p.set_color(col);
        canvas.draw_str(glyph, (cx + 24.0, y), &step_font, &p);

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
