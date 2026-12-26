//! Shared platform-agnostic host state machine for native Metal + WKWebView shells (macOS & iOS).
//!
//! Owns the active and parked [`NativeViewSession`]s, BVS transport draining, 120Hz kinetic fling
//! deceleration, scroll coalescing & reconciliation, foreground pause/resume, and JSON bridge
//! translation between `bvs_proto::ServerMessage` and `window.__BROWSISH_NATIVE__`.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use bvs_proto::{
    A11yActionKind, ClientMessage, KeyKind, NavActionKind, PointerKind, ServerMessage, TabKind,
};
use serde_json::{Value, json};
use skia_safe::Canvas;
use tracing::{debug, info};

use crate::config::RemoteEndpoint;
use crate::foreground::{BACKGROUND_PAUSE, ForegroundPause, Transition};
use crate::recorder::{DEFAULT_RECORDER_MAX_BYTES, FlightRecorder, IOS_RECORDER_MAX_BYTES};
use crate::renderer::{
    BvsRenderer, DEFAULT_GPU_TILE_CACHE_BUDGET_BYTES, IOS_GPU_TILE_CACHE_BUDGET_BYTES,
};
use crate::scroll::{KineticScroller, ScrollPacket, ScrollRails, ScrollWire, TOUCH_SLOP_PX};
use crate::transport::{ConnectionState, TransportEvent, TransportHandle, WS_CLOSE_SELF_NESTED};

pub const DEFAULT_MAX_PARKED_VIEWS: usize = 6;
pub const IOS_MAX_PARKED_VIEWS: usize = 1;
const SCROLL_WIRE_INTERVAL_MS: u128 = 33;
const SCROLL_SYNC_INTERVAL_MS: u128 = 16;
const STATS_INTERVAL_MS: u128 = 500;
/// How recently the browser must have played audio to count as being listened to.
const AUDIBLE_WINDOW: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ViewRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct HostConfig {
    pub max_parked_views: usize,
    pub tile_cache_budget_bytes: usize,
    pub background_pause_delay: Duration,
    /// When true (iOS CADisplayLink), coalesce all wheel/fling/network/rect renders into
    /// a single VSync-locked `render_active()` inside `drain_all()` so `CAMetalLayer`'s
    /// 3-drawable pool is never exhausted mid-frame.
    pub defer_render_to_tick: bool,
    /// When true (macOS live window/sidebar resize), present synchronously inside the
    /// CoreAnimation transaction (`presentsWithTransaction` + `waitUntilScheduled`).
    /// Disabled on iOS so mobile chrome auto-hide never stalls the main thread on GPU sync.
    pub sync_present_on_rect_change: bool,
    /// Per-frame wall-clock budget (ms) for compiling queued DisplayLists and image-dep rebuilds.
    pub compile_budget_ms: u64,
    /// Minimum interval (ms) between `scrollSync` JS notifications during active scroll.
    pub scroll_sync_interval_ms: u128,
    /// Maximum memory budget (bytes) for the rolling `.brec` flight recorder.
    pub recorder_max_bytes: usize,
}

impl HostConfig {
    pub fn macos() -> Self {
        Self {
            max_parked_views: DEFAULT_MAX_PARKED_VIEWS,
            tile_cache_budget_bytes: DEFAULT_GPU_TILE_CACHE_BUDGET_BYTES,
            background_pause_delay: BACKGROUND_PAUSE,
            defer_render_to_tick: false,
            sync_present_on_rect_change: true,
            compile_budget_ms: 4,
            scroll_sync_interval_ms: SCROLL_SYNC_INTERVAL_MS,
            recorder_max_bytes: DEFAULT_RECORDER_MAX_BYTES,
        }
    }

    pub fn ios() -> Self {
        Self {
            max_parked_views: IOS_MAX_PARKED_VIEWS,
            tile_cache_budget_bytes: IOS_GPU_TILE_CACHE_BUDGET_BYTES,
            background_pause_delay: Duration::ZERO,
            defer_render_to_tick: true,
            sync_present_on_rect_change: false,
            compile_budget_ms: 3,
            scroll_sync_interval_ms: 48,
            recorder_max_bytes: IOS_RECORDER_MAX_BYTES,
        }
    }
}

/// Platform surface implemented by the macOS AppKit shell and the iOS UIKit/Swift FFI shell.
pub trait HostPlatform {
    fn default_scale(&self) -> f32;
    fn is_metal_view_hidden(&self) -> bool;
    fn eval_js(&mut self, script: &str);
    fn write_clipboard(&mut self, text: &str);
    fn set_metal_frame(&mut self, rect: ViewRect);
    fn render_frame(
        &mut self,
        view_w: f32,
        view_h: f32,
        dpr: f32,
        needs_readback: bool,
        sync_present: bool,
        draw: &mut dyn FnMut(&Canvas),
    );
    fn make_wake_callback(&self, wake_flag: Arc<AtomicBool>) -> Arc<dyn Fn() + Send + Sync>;

    /// Called when a view connects to a `/i/<token>/` capability URL.
    fn on_capability_base_url(&mut self, _base_url: &str) {}
    /// Called when the active view's connection state or foreground pause changes.
    fn on_connection_changed(&mut self) {}
}

/// Sends a packet of scroll deltas (`ScrollWire`) to the browser.
fn send_scroll_packet(transport: &TransportHandle, p: ScrollPacket) {
    transport.send(ClientMessage::ScrollEvent {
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

struct NativeViewSession {
    view_id: u32,
    ws_url: String,
    transport: TransportHandle,
    transport_rx: std::sync::mpsc::Receiver<TransportEvent>,
    wake_flag: Arc<AtomicBool>,
    renderer: BvsRenderer,
    recorder: FlightRecorder,
    kinetic: KineticScroller,
    touch_rails: ScrollRails,
    touch_anchor: (f32, f32),
    peak_composite_ms: f32,
    peak_compile_ms: f32,
    last_active_tab_id: u32,
    last_local_scroll_at: Option<Instant>,
    scene_frame_counter: u64,
    connected: bool,
    input_seq: u64,
    scroll_wire: ScrollWire,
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

impl NativeViewSession {
    fn reconnect(&mut self) {
        self.asleep = false;
        self.session_pause = None;
        self.background_paused = false;
        if let Ok(ep) = RemoteEndpoint::parse(&self.ws_url) {
            self.transport
                .connect(ep, None, false, None, None, None, None);
        }
    }
}

pub struct NativeHostCore {
    config: HostConfig,
    active_view: Option<NativeViewSession>,
    parked_views: HashMap<String, NativeViewSession>,
    foreground: ForegroundPause,
    last_audio_at: Option<Instant>,
}

impl NativeHostCore {
    pub fn new(config: HostConfig) -> Self {
        Self {
            config,
            active_view: None,
            parked_views: HashMap::new(),
            foreground: ForegroundPause::with_pause_after(config.background_pause_delay),
            last_audio_at: None,
        }
    }

    pub fn is_foreground_paused(&self) -> bool {
        self.foreground.paused()
    }

    pub fn is_active_view_connected(&self) -> bool {
        self.active_view.as_ref().is_some_and(|v| v.connected)
    }

    pub fn active_view_rect(&self) -> Option<ViewRect> {
        self.active_view.as_ref().map(|v| v.rect)
    }

    pub fn has_active_animation(&self) -> bool {
        self.active_view.as_ref().is_some_and(|v| {
            v.kinetic.is_active() || v.renderer.dirty || v.renderer.has_pending_work()
        })
    }

    pub fn is_active_view_zoomed(&self) -> bool {
        self.active_view
            .as_ref()
            .is_some_and(|v| v.renderer.zoom.is_zoomed())
    }

    pub fn is_fast_fling(&self) -> bool {
        self.active_view
            .as_ref()
            .is_some_and(|v| v.kinetic.speed_px_per_frame() > 1.5)
    }

    pub fn cancel_fling(&mut self) {
        if let Some(view) = self.active_view.as_mut() {
            view.kinetic.cancel();
        }
    }

    /// Starts a native 120Hz touch scroll drag (bypassing WKWebView 60Hz pointer IPC).
    pub fn touch_scroll_begin(&mut self, anchor_x: f32, anchor_y: f32, view_w: f32, view_h: f32) {
        if let Some(view) = self.active_view.as_mut() {
            view.kinetic.cancel();
            view.touch_rails = ScrollRails::new(TOUCH_SLOP_PX, view_w, view_h);
            view.touch_rails.down(anchor_x, anchor_y);
            view.touch_anchor = (anchor_x, anchor_y);
        }
    }

    /// Applies one native 120Hz touch drag delta `(dx, dy)` in scroll direction (finger drag negated).
    pub fn touch_scroll_move(
        &mut self,
        cur_x: f32,
        cur_y: f32,
        dx: f32,
        dy: f32,
        platform: &mut impl HostPlatform,
    ) {
        let (anchor_x, anchor_y, rdx, rdy) = {
            let Some(view) = self.active_view.as_mut() else {
                return;
            };
            view.touch_rails.move_to(cur_x, cur_y);
            let (rdx, rdy) = view.touch_rails.scroll(dx, dy);
            (view.touch_anchor.0, view.touch_anchor.1, rdx, rdy)
        };
        if rdx.abs() > 1e-4 || rdy.abs() > 1e-4 {
            if let Some(view) = self.active_view.as_mut() {
                view.recorder.record_command(
                    "wheel",
                    &[json!(anchor_x), json!(anchor_y), json!(rdx), json!(rdy)],
                    Instant::now(),
                );
            }
            let allow_immediate = !self.config.defer_render_to_tick;
            self.apply_wheel_inner(anchor_x, anchor_y, rdx, rdy, true, allow_immediate, platform);
        }
    }

    /// Finishes a native 120Hz touch drag and launches railed inertial fling physics.
    pub fn touch_scroll_end(
        &mut self,
        vx_px_per_ms: f32,
        vy_px_per_ms: f32,
        platform: &mut impl HostPlatform,
    ) {
        let (anchor_x, anchor_y, rvx, rvy, started) = {
            let Some(view) = self.active_view.as_mut() else {
                return;
            };
            let (rvx, rvy) = view.touch_rails.fling(vx_px_per_ms, vy_px_per_ms);
            let rvx = rvx.clamp(-8.0, 8.0);
            let rvy = rvy.clamp(-8.0, 8.0);
            let (ax, ay) = view.touch_anchor;
            let now = Instant::now();
            let started = view.kinetic.start(ax, ay, rvx, rvy, now);
            if started {
                view.recorder.record_fling(ax, ay, rvx, rvy, now);
            }
            (ax, ay, rvx, rvy, started)
        };
        if started {
            let allow_immediate = !self.config.defer_render_to_tick;
            let moved = self.apply_wheel_inner(
                anchor_x,
                anchor_y,
                rvx * 8.0,
                rvy * 8.0,
                false,
                allow_immediate,
                platform,
            );
            if !moved {
                if let Some(view) = self.active_view.as_mut() {
                    view.kinetic.cancel();
                }
            }
        }
    }

    pub fn open_external_url_in_tab(&self, raw_url: &str) {
        let trimmed = raw_url.trim();
        if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
            return;
        }
        if let Some(view) = self.active_view.as_ref() {
            view.transport.send(ClientMessage::TabCreate {
                url: trimmed.to_owned(),
            });
        }
    }

    /// Drops parked views, transient GPU tile caches, and recorder buffers under OS memory pressure.
    pub fn trim_memory(&mut self) {
        for (_, evicted) in self.parked_views.drain() {
            evicted.transport.disconnect();
        }
        if let Some(view) = self.active_view.as_mut() {
            view.renderer.trim_memory();
            view.recorder.reset();
        }
    }

    pub fn shutdown(&mut self) {
        if let Some(v) = self.active_view.take() {
            v.transport.disconnect();
        }
        for (_, v) in self.parked_views.drain() {
            v.transport.disconnect();
        }
    }

    /// Handles shared native bridge messages (`view.*`, `clipboard.pasteToActiveView`,
    /// `edit.forwardToActiveView`). Returns `true` if handled.
    pub fn handle_js_message(
        &mut self,
        kind: &str,
        msg: &Value,
        platform: &mut impl HostPlatform,
    ) -> bool {
        match kind {
            "view.create" => self.handle_view_create(msg, platform),
            "view.rect" => self.handle_view_rect(msg, platform),
            "view.cmd" => self.handle_view_cmd(msg, platform),
            "view.fling" => self.handle_view_fling(msg, platform),
            "view.dispose" => self.handle_view_dispose(msg, platform),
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
            _ => return false,
        }
        true
    }

    pub fn apply_metal_frame(
        &mut self,
        rect: ViewRect,
        sync_present: bool,
        platform: &mut impl HostPlatform,
    ) {
        platform.set_metal_frame(rect);
        let visible = rect.visible && rect.width >= 1.0 && rect.height >= 1.0;
        if visible {
            self.render_active(sync_present, platform);
        }
    }

    pub fn render_active(&mut self, sync_present: bool, platform: &mut impl HostPlatform) {
        let Some(view) = self.active_view.as_mut() else {
            return;
        };
        if !view.rect.visible || view.rect.width < 1.0 || view.rect.height < 1.0 {
            return;
        }
        let dpr = platform.default_scale().max(1.0);
        view.dpr = dpr;
        let vw = view.rect.width as f32;
        let vh = view.rect.height as f32;
        let needs_readback = view.renderer.needs_framebuffer_readback();
        let renderer = &mut view.renderer;
        platform.render_frame(vw, vh, dpr, needs_readback, sync_present, &mut |canvas| {
            renderer.composite(canvas, vw, vh, dpr);
        });
        view.peak_composite_ms = view.peak_composite_ms.max(view.renderer.last_composite_ms);
        view.peak_compile_ms = view.peak_compile_ms.max(view.renderer.last_compile_ms);

        // Log the drawn frame into the rolling `.brec` flight recorder (cuts a keyframe every ~5s).
        if let Some(scene) = view.renderer.latest_scene.as_ref() {
            let now = Instant::now();
            let frame_seq = scene.frame_seq;
            let (local_x, local_y) = view.renderer.scroll.document_scroll_offsets();
            let settled = !view.renderer.has_pending_work();
            let epoch = view.recorder.started_at();
            let input_seq = view.input_seq;
            let last_active_tab_id = view.last_active_tab_id;
            let scene_frame_counter = view.scene_frame_counter;
            let last_local_scroll_ms = view
                .last_local_scroll_at
                .map(|t| t.saturating_duration_since(epoch).as_secs_f64() * 1000.0)
                .unwrap_or(0.0);
            let zoom = view.renderer.zoom;
            let dirty = view.renderer.dirty;
            let scroll_json = view.renderer.scroll.capture_state_json(epoch);
            let scroll_wire_json = view.scroll_wire.capture_state_json(epoch);
            let (kinetic_json, k_ax, k_ay, k_last_ms) = view.kinetic.capture_state_json(epoch);
            view.recorder
                .record_draw(frame_seq, local_x, local_y, settled, now, |_| {
                    json!({
                        "viewport": { "w": vw, "h": vh, "dpr": dpr },
                        "inputSeq": { "$n": input_seq.to_string() },
                        "lastActiveTabId": last_active_tab_id,
                        "renderer": {
                            "cssWidth": vw,
                            "cssHeight": vh,
                            "dpr": dpr,
                            "pendingResizeUntilMs": 0.0,
                            "pendingResizeW": 0.0,
                            "pendingResizeH": 0.0,
                            "lastLocalScrollMs": last_local_scroll_ms,
                            "sceneFrameCounter": scene_frame_counter,
                            "scroll": scroll_json,
                            "zoom": {
                                "scale": zoom.scale,
                                "panX": zoom.pan_x,
                                "panY": zoom.pan_y,
                            },
                            "kinetic": kinetic_json,
                            "kineticAnchorX": k_ax,
                            "kineticAnchorY": k_ay,
                            "kineticLastTickMs": k_last_ms,
                            "dirty": dirty,
                            "multiplayerActive": false,
                            "mpScrollY": 0.0,
                        },
                        "scrollWire": scroll_wire_json,
                    })
                });
        }
    }

    pub fn drain_all(&mut self, foreground: bool, platform: &mut impl HostPlatform) {
        self.update_foreground(foreground, platform);
        self.step_kinetic(platform);
        let need_render = self.drain_active_view(platform);
        if need_render {
            self.render_active(false, platform);
        }
        self.drain_parked_views(platform);
    }

    fn update_foreground(&mut self, foreground: bool, platform: &mut impl HostPlatform) {
        let now = Instant::now();
        let audible = self
            .last_audio_at
            .is_some_and(|t| now.duration_since(t) < AUDIBLE_WINDOW);
        match self.foreground.update(foreground, audible, now) {
            Some(Transition::Pause) => {
                info!("app in the background; disconnecting its views");
                for view in self
                    .active_view
                    .iter_mut()
                    .chain(self.parked_views.values_mut())
                {
                    if !view.asleep && view.session_pause.is_none() && !view.background_paused {
                        view.kinetic.cancel();
                        set_ws_session_mode(&mut view.ws_url, "ask");
                        view.transport.disconnect();
                        view.background_paused = true;
                    }
                }
                platform.on_connection_changed();
            }
            Some(Transition::Resume) => {
                info!("app in the foreground again; reconnecting its view");
                if let Some(view) = self.active_view.as_mut() {
                    if view.background_paused {
                        view.reconnect();
                    }
                }
                platform.on_connection_changed();
            }
            None => {}
        }
    }

    fn step_kinetic(&mut self, platform: &mut impl HostPlatform) {
        let step = {
            let Some(view) = self.active_view.as_mut() else {
                return;
            };
            view.kinetic.step(Instant::now())
        };
        if let Some((x, y, dx, dy)) = step {
            if dx.abs() > 1e-3 || dy.abs() > 1e-3 {
                // Defer rendering to the single unified `render_active()` at the end of `drain_all()`
                // so kinetic scroll + incoming SceneFrames never render twice in the same VSync.
                let moved = self.apply_wheel_inner(x, y, dx, dy, false, false, platform);
                if !moved {
                    if let Some(view) = self.active_view.as_mut() {
                        view.kinetic.cancel();
                    }
                }
            }
        }
    }

    fn dispatch_view_event(platform: &mut impl HostPlatform, view_id: u32, ev: &Value) {
        let json_str = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_owned());
        let script = format!(
            "window.__BROWSISH_NATIVE__&&window.__BROWSISH_NATIVE__._dispatchViewEvent({view_id},{json_str});"
        );
        platform.eval_js(&script);
    }

    /// Batches multiple outgoing view events into a single `eval_js` IPC round-trip.
    fn dispatch_view_events(platform: &mut impl HostPlatform, events: &[(u32, Value)]) {
        if events.is_empty() {
            return;
        }
        if events.len() == 1 {
            Self::dispatch_view_event(platform, events[0].0, &events[0].1);
            return;
        }
        let mut script = String::with_capacity(events.len() * 128 + 64);
        script.push_str("if(window.__BROWSISH_NATIVE__){var _n=window.__BROWSISH_NATIVE__;");
        for (vid, ev) in events {
            let json_str = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_owned());
            script.push_str("_n._dispatchViewEvent(");
            script.push_str(&vid.to_string());
            script.push(',');
            script.push_str(&json_str);
            script.push_str(");");
        }
        script.push('}');
        platform.eval_js(&script);
    }

    fn park_view(&mut self, mut session: NativeViewSession) {
        session.rect.visible = false;
        session.kinetic.cancel();
        session.last_used_at = Instant::now();
        if self.config.max_parked_views == 0 {
            session.transport.disconnect();
            return;
        }
        let key = session.ws_url.clone();
        self.parked_views.insert(key, session);
        while self.parked_views.len() > self.config.max_parked_views {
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

    fn handle_view_create(&mut self, msg: &Value, platform: &mut impl HostPlatform) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let Some(cfg) = msg.get("config") else {
            return;
        };
        let Some(ws_url) = cfg
            .get("wsUrl")
            .and_then(|v| v.as_str())
            .map(|s| s.to_owned())
        else {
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
            .map(|v| v as f32)
            .unwrap_or_else(|| platform.default_scale());
        let initial_route = cfg
            .get("initialRoute")
            .and_then(|v| v.as_str())
            .map(|s| s.to_owned());

        // Park any previously active view (if different URL) so switching back is instant.
        if let Some(prev) = self.active_view.take() {
            if prev.ws_url != ws_url && prev.connected {
                self.park_view(prev);
            } else if prev.ws_url == ws_url {
                let mut reused = prev;
                reused.view_id = view_id;
                reused.dpr = dpr;
                reused.kinetic.cancel();
                reused.transport.update_viewport(vp_w, vp_h, dpr);
                reused.renderer.dirty = true;
                let replay_status = reused.connected;
                let replay_meta = reused.last_page_meta_event.clone();
                let replay_tabs = reused.last_tab_list_event.clone();
                let replay_cursors = reused.last_cursor_regions_event.clone();
                let reuse_rect = reused.rect;
                self.active_view = Some(reused);
                if replay_status {
                    Self::dispatch_view_event(
                        platform,
                        view_id,
                        &json!({ "type": "status", "connected": true, "transport": "ws" }),
                    );
                }
                if let Some(t) = replay_tabs {
                    Self::dispatch_view_event(platform, view_id, &t);
                }
                if let Some(m) = replay_meta {
                    Self::dispatch_view_event(platform, view_id, &m);
                }
                if let Some(c) = replay_cursors {
                    Self::dispatch_view_event(platform, view_id, &c);
                }
                self.apply_metal_frame(reuse_rect, true, platform);
                return;
            }
        }

        // Check parked pool first for 0ms instant switch!
        if let Some(mut parked) = self.parked_views.remove(&ws_url) {
            info!(%ws_url, view_id, "resuming parked native Metal view");
            parked.view_id = view_id;
            parked.dpr = dpr;
            parked.kinetic.cancel();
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
                Self::dispatch_view_event(
                    platform,
                    view_id,
                    &json!({ "type": "status", "connected": true, "transport": "ws" }),
                );
            }
            if let Some(t) = replay_tabs {
                Self::dispatch_view_event(platform, view_id, &t);
            }
            if let Some(m) = replay_meta {
                Self::dispatch_view_event(platform, view_id, &m);
            }
            if let Some(c) = replay_cursors {
                Self::dispatch_view_event(platform, view_id, &c);
            }
            if let Some((sw, sh, ch)) = replay_scene {
                Self::dispatch_view_event(
                    platform,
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
                Self::dispatch_view_event(platform, view_id, &json!({ "type": "asleep" }));
            } else if let Some((kind, reason)) = resumed.session_pause.clone() {
                Self::dispatch_view_event(
                    platform,
                    view_id,
                    &json!({ "type": kind, "reason": reason }),
                );
            } else if resumed.background_paused && !self.foreground.paused() {
                resumed.reconnect();
            }
            platform.on_connection_changed();
            if parked_rect.visible {
                self.apply_metal_frame(parked_rect, true, platform);
            }
            return;
        }

        let Ok(ep) = RemoteEndpoint::parse(&ws_url) else {
            Self::dispatch_view_event(
                platform,
                view_id,
                &json!({ "type": "error", "message": format!("Invalid WebSocket URL: {ws_url}") }),
            );
            return;
        };

        if ep.is_capability_url {
            platform.on_capability_base_url(&ep.base_url);
        }

        let wake_flag = Arc::new(AtomicBool::new(false));
        let wake_cb = platform.make_wake_callback(Arc::clone(&wake_flag));
        let (transport, transport_rx) =
            TransportHandle::spawn((vp_w, vp_h, dpr), Arc::clone(&wake_flag), wake_cb);
        transport.connect(ep, None, false, initial_route, None, None, None);

        let now = Instant::now();
        info!(%ws_url, view_id, "created native Metal view");
        let mut renderer =
            BvsRenderer::with_tile_cache_budget(self.config.tile_cache_budget_bytes);
        renderer.set_budgeted_compilation(true);
        #[cfg(target_os = "ios")]
        let recorder_ua = "Browsish-ios/0.2 (Metal)";
        #[cfg(not(target_os = "ios"))]
        let recorder_ua = "Browsish-macos/0.2 (Metal)";
        self.active_view = Some(NativeViewSession {
            view_id,
            ws_url,
            transport,
            transport_rx,
            wake_flag,
            renderer,
            recorder: FlightRecorder::new(self.config.recorder_max_bytes, recorder_ua),
            kinetic: KineticScroller::default(),
            touch_rails: ScrollRails::new(TOUCH_SLOP_PX, vp_w, vp_h),
            touch_anchor: (0.0, 0.0),
            peak_composite_ms: 0.0,
            peak_compile_ms: 0.0,
            last_active_tab_id: 0,
            last_local_scroll_at: None,
            scene_frame_counter: 0,
            connected: false,
            input_seq: 1,
            scroll_wire: ScrollWire::new(SCROLL_WIRE_INTERVAL_MS),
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

    fn handle_view_rect(&mut self, msg: &Value, platform: &mut impl HostPlatform) {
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
                let visibility_mismatch = rect.visible == platform.is_metal_view_hidden();
                let changed = visibility_mismatch
                    || (view.rect.x - rect.x).abs() > 0.25
                    || (view.rect.y - rect.y).abs() > 0.25
                    || (view.rect.width - rect.width).abs() > 0.25
                    || (view.rect.height - rect.height).abs() > 0.25
                    || view.rect.visible != rect.visible;
                view.rect = rect;
                if changed {
                    if self.config.defer_render_to_tick {
                        platform.set_metal_frame(rect);
                        view.renderer.dirty = true;
                    } else {
                        self.apply_metal_frame(
                            rect,
                            self.config.sync_present_on_rect_change,
                            platform,
                        );
                    }
                }
            }
        }
    }

    fn handle_view_dispose(&mut self, msg: &Value, platform: &mut impl HostPlatform) {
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
                platform.set_metal_frame(ViewRect::default());
            }
        }
    }

    fn handle_view_fling(&mut self, msg: &Value, platform: &mut impl HostPlatform) {
        let Some(view_id) = msg.get("viewId").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            return;
        };
        let x = msg.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let y = msg.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let vx = msg.get("vx").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        let vy = msg.get("vy").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;

        let started = if let Some(view) = self.active_view.as_mut() {
            if view.view_id != view_id {
                return;
            }
            let now = Instant::now();
            let ok = view.kinetic.start(x, y, vx, vy, now);
            if ok {
                view.recorder.record_fling(x, y, vx, vy, now);
            }
            ok
        } else {
            return;
        };

        // Apply an immediate first-frame impulse so touch-up momentum has zero stall frame.
        if started {
            let allow_immediate = !self.config.defer_render_to_tick;
            let moved = self.apply_wheel_inner(
                x,
                y,
                vx * 8.0,
                vy * 8.0,
                false,
                allow_immediate,
                platform,
            );
            if !moved {
                if let Some(view) = self.active_view.as_mut() {
                    view.kinetic.cancel();
                }
            }
        }
    }

    /// Applies a scroll delta; returns `true` if any scroll container actually moved.
    #[allow(clippy::too_many_arguments)]
    fn apply_wheel_inner(
        &mut self,
        x: f32,
        y: f32,
        dx: f32,
        dy: f32,
        cancel_kinetic: bool,
        allow_immediate_render: bool,
        platform: &mut impl HostPlatform,
    ) -> bool {
        let Some(view) = self.active_view.as_mut() else {
            return false;
        };
        if cancel_kinetic {
            view.kinetic.cancel();
        }
        let Some(scroll_id) = view.renderer.scroll.hit_test(x, y) else {
            if cancel_kinetic {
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
            }
            return false;
        };
        let seq = view.input_seq;
        view.input_seq += 1;
        let now = Instant::now();
        let transport = &view.transport;
        let moved = view.scroll_wire.wheel(
            &mut view.renderer.scroll,
            scroll_id,
            x,
            y,
            dx,
            dy,
            seq,
            now,
            &mut |p| send_scroll_packet(transport, p),
        );
        if !moved && !cancel_kinetic {
            return false;
        }
        view.last_local_scroll_at = Some(now);
        view.renderer.dirty = true;
        if allow_immediate_render {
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
            self.render_active(false, platform);
            if let Some((vid, ev)) = scroll_sync_ev {
                Self::dispatch_view_event(platform, vid, &ev);
            }
        }
        moved
    }

    fn handle_view_cmd(&mut self, msg: &Value, platform: &mut impl HostPlatform) {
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

        if !matches!(name, "capturePng" | "captureThumb" | "exportRecording") {
            view.recorder.record_command(name, &args, Instant::now());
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
                view.kinetic.cancel();
                view.last_scroll_sync = None;
                view.transport
                    .send(ClientMessage::Navigate { url: arg_str(0) });
            }
            "navAction" => {
                if let Some(action) = NavActionKind::from_u8(arg_u8(0)) {
                    view.kinetic.cancel();
                    view.transport.send(ClientMessage::NavAction { action });
                }
            }
            "pointer" => {
                if let Some(kind) = PointerKind::from_u8(arg_u8(0)) {
                    if matches!(kind, PointerKind::Down) {
                        view.kinetic.cancel();
                    }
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
                let allow_immediate = !self.config.defer_render_to_tick;
                self.apply_wheel_inner(x, y, dx, dy, true, allow_immediate, platform);
            }
            "cancelFling" => {
                view.kinetic.cancel();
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
                view.kinetic.cancel();
                view.last_scroll_sync = None;
                view.transport
                    .send(ClientMessage::TabCreate { url: arg_str(0) });
            }
            "tabSelect" => {
                view.kinetic.cancel();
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
                let scale = arg_f32(0).clamp(0.5, 4.0);
                let pan_x = args.get(3).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                let pan_y = args.get(4).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                view.renderer.zoom.scale = scale;
                view.renderer.zoom.pan_x = pan_x;
                view.renderer.zoom.pan_y = pan_y;
                view.renderer.dirty = true;
                if !self.config.defer_render_to_tick {
                    self.render_active(false, platform);
                }
            }
            "setPaused" => {
                if arg_bool(0) {
                    view.kinetic.cancel();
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
            "capturePng" => {
                let req_id = arg_u32(0);
                let vw = view.rect.width.max(1.0) as f32;
                let vh = view.rect.height.max(1.0) as f32;
                let dpr = platform.default_scale().max(1.0);
                let png_b64 = view
                    .renderer
                    .capture_png(vw, vh, dpr)
                    .map(|bytes| BASE64.encode(bytes));
                Self::dispatch_view_event(
                    platform,
                    view_id,
                    &json!({
                        "type": "capturePngResult",
                        "reqId": req_id,
                        "pngB64": png_b64,
                    }),
                );
            }
            "captureThumb" => {
                let req_id = arg_u32(0);
                let max_width = arg_u32(1).clamp(16, 512);
                let vw = view.rect.width.max(1.0) as f32;
                let vh = view.rect.height.max(1.0) as f32;
                let ev = match view.renderer.capture_thumb(vw, vh, max_width) {
                    Some((w, h, frame_seq, rgba)) => json!({
                        "type": "captureThumbResult",
                        "reqId": req_id,
                        "width": w,
                        "height": h,
                        "frameSeq": frame_seq,
                        "rgbaB64": BASE64.encode(rgba),
                    }),
                    None => json!({
                        "type": "captureThumbResult",
                        "reqId": req_id,
                        "rgbaB64": Value::Null,
                    }),
                };
                Self::dispatch_view_event(platform, view_id, &ev);
            }
            "exportRecording" => {
                let req_id = arg_u32(0);
                match view.recorder.export_brec(Instant::now()) {
                    Ok(bytes) => {
                        const CHUNK_BYTES: usize = 1_572_864; // 1.5 MiB raw (~2 MiB base64)
                        let total_bytes = bytes.len();
                        let mut offset = 0usize;
                        while offset < total_bytes {
                            let end = (offset + CHUNK_BYTES).min(total_bytes);
                            Self::dispatch_view_event(
                                platform,
                                view_id,
                                &json!({
                                    "type": "exportRecordingChunk",
                                    "reqId": req_id,
                                    "offset": offset,
                                    "totalBytes": total_bytes,
                                    "dataB64": BASE64.encode(&bytes[offset..end]),
                                }),
                            );
                            offset = end;
                        }
                        Self::dispatch_view_event(
                            platform,
                            view_id,
                            &json!({
                                "type": "exportRecordingResult",
                                "reqId": req_id,
                                "totalBytes": total_bytes,
                            }),
                        );
                    }
                    Err(reason) => {
                        Self::dispatch_view_event(
                            platform,
                            view_id,
                            &json!({
                                "type": "exportRecordingResult",
                                "reqId": req_id,
                                "unavailable": reason,
                            }),
                        );
                    }
                }
            }
            "setMultiplayerActive" | "setNetProfile" | "resetBench" => {}
            _ => debug!(name, "unhandled native view command"),
        }
    }

    fn drain_active_view(&mut self, platform: &mut impl HostPlatform) -> bool {
        let mut outgoing_events: Vec<(u32, Value)> = Vec::new();
        let mut clipboard_copies: Vec<String> = Vec::new();
        let mut need_render = false;
        let mut connection_changed = false;
        let compile_budget = Duration::from_millis(self.config.compile_budget_ms);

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
                    TransportEvent::Message {
                        msg,
                        raw_frame,
                        wire_bytes,
                    } => {
                        let now_msg = Instant::now();
                        view.recorder.record_server_message(&msg, raw_frame, now_msg);
                        let scene_dims = if let ServerMessage::SceneFrame {
                            viewport_w,
                            viewport_h,
                            ..
                        } = &msg
                        {
                            view.scene_frame_counter = view.scene_frame_counter.wrapping_add(1);
                            Some((*viewport_w, *viewport_h))
                        } else {
                            None
                        };
                        if let ServerMessage::TabList { active_tab_id, .. } = &msg {
                            view.last_active_tab_id = *active_tab_id;
                        }

                        if let ServerMessage::ClipboardCopy { text } = &msg {
                            if !text.is_empty() {
                                clipboard_copies.push(text.clone());
                            }
                        }

                        if matches!(msg, ServerMessage::AudioChunk { .. }) {
                            self.last_audio_at = Some(now_msg);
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
                        let keyframe_reqs = view.renderer.take_video_keyframe_requests();
                        if !keyframe_reqs.is_empty() {
                            let supported_codecs = crate::video::supported_codec_mask();
                            for surface_id in keyframe_reqs {
                                view.transport.send(ClientMessage::MediaFeedback {
                                    last_mile_kbps: 25_000,
                                    supported_codecs,
                                    request_keyframe_surface_id: surface_id,
                                });
                            }
                        }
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
                    TransportEvent::RawDisplayList {
                        display_list_id,
                        payload,
                        raw_frame,
                        restored_frame,
                        wire_bytes,
                    } => {
                        view.recorder.record_raw_display_list(
                            display_list_id,
                            raw_frame,
                            restored_frame,
                            Instant::now(),
                        );
                        view.renderer
                            .define_display_list_raw(display_list_id, payload, wire_bytes);
                        if view.renderer.dirty {
                            need_render = true;
                        }
                    }
                    TransportEvent::DecodedImage {
                        image_id,
                        width,
                        height,
                        declared_w,
                        declared_h,
                        bgra_premul,
                        raw_frame,
                        wire_bytes,
                    } => {
                        view.recorder
                            .record_decoded_image(image_id, raw_frame, Instant::now());
                        view.renderer.define_predecoded_image(
                            image_id,
                            width,
                            height,
                            declared_w,
                            declared_h,
                            &bgra_premul,
                            wire_bytes,
                        );
                        if view.renderer.dirty {
                            need_render = true;
                        }
                    }
                    _ => {}
                }
            }

            // Compile queued DisplayLists and coalesced image-dep rebuilds within the per-frame budget.
            if view.renderer.process_pending_work(compile_budget) {
                need_render = true;
            }
            if view.renderer.dirty {
                need_render = true;
            }

            // Flush coalesced scroll + reconcile quiet prediction + push periodic HUD stats.
            let now = Instant::now();
            let transport = &view.transport;
            view.scroll_wire.tick(&mut view.renderer.scroll, now, &mut |p| {
                send_scroll_packet(transport, p)
            });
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
                                || now.duration_since(at).as_millis()
                                    >= self.config.scroll_sync_interval_ms)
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
                let peak_comp = view.peak_composite_ms.max(st.last_composite_ms);
                let peak_cmpl = view.peak_compile_ms.max(st.last_compile_ms);
                view.peak_composite_ms = 0.0;
                view.peak_compile_ms = 0.0;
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
                            "lastCompositeMs": peak_comp,
                            "peakCompileMs": peak_cmpl,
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

        for text in clipboard_copies {
            platform.write_clipboard(&text);
        }
        Self::dispatch_view_events(platform, &outgoing_events);
        if connection_changed {
            platform.on_connection_changed();
        }
        need_render
    }

    fn drain_parked_views(&mut self, platform: &mut impl HostPlatform) {
        let mut clipboard_copies: Vec<String> = Vec::new();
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
                    TransportEvent::Message {
                        msg,
                        raw_frame,
                        wire_bytes,
                    } => {
                        view.recorder
                            .record_server_message(&msg, raw_frame, Instant::now());
                        if let ServerMessage::ClipboardCopy { text } = &msg {
                            if !text.is_empty() {
                                clipboard_copies.push(text.clone());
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
                        let keyframe_reqs = view.renderer.take_video_keyframe_requests();
                        if !keyframe_reqs.is_empty() {
                            let supported_codecs = crate::video::supported_codec_mask();
                            for surface_id in keyframe_reqs {
                                view.transport.send(ClientMessage::MediaFeedback {
                                    last_mile_kbps: 25_000,
                                    supported_codecs,
                                    request_keyframe_surface_id: surface_id,
                                });
                            }
                        }
                        if let Some((viewport_w, viewport_h)) = scene_dims {
                            let content_h = view.renderer.scroll.document_content_height();
                            view.last_scene_size = Some((viewport_w, viewport_h, content_h));
                        }
                    }
                    TransportEvent::RawDisplayList {
                        display_list_id,
                        payload,
                        raw_frame,
                        restored_frame,
                        wire_bytes,
                    } => {
                        view.recorder.record_raw_display_list(
                            display_list_id,
                            raw_frame,
                            restored_frame,
                            Instant::now(),
                        );
                        view.renderer
                            .define_display_list_raw(display_list_id, payload, wire_bytes);
                    }
                    TransportEvent::DecodedImage {
                        image_id,
                        width,
                        height,
                        declared_w,
                        declared_h,
                        bgra_premul,
                        raw_frame,
                        wire_bytes,
                    } => {
                        view.recorder
                            .record_decoded_image(image_id, raw_frame, Instant::now());
                        view.renderer.define_predecoded_image(
                            image_id,
                            width,
                            height,
                            declared_w,
                            declared_h,
                            &bgra_premul,
                            wire_bytes,
                        );
                    }
                    _ => {}
                }
            }
        }
        for text in clipboard_copies {
            platform.write_clipboard(&text);
        }
    }
}

pub fn set_ws_session_mode(ws_url: &mut String, mode: &str) {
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

pub fn ws_session_mode_is_takeover(ws_url: &str) -> bool {
    url::Url::parse(ws_url).ok().is_some_and(|u| {
        u.query_pairs()
            .any(|(k, v)| k == "session" && v == "takeover")
    })
}

fn tab_kind_str(k: TabKind) -> &'static str {
    match k {
        TabKind::Tab => "tab",
        TabKind::ExtensionPopup => "extension_popup",
        TabKind::ExtensionSidePanel => "extension_side_panel",
        TabKind::OffscreenDocument => "offscreen_document",
    }
}

pub fn server_msg_to_js_event(msg: &ServerMessage) -> Option<Value> {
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
        | ServerMessage::DefineAlphabet { .. }
        | ServerMessage::InputAck { .. }
        | ServerMessage::DefineImage { .. }
        | ServerMessage::DefineDisplayList { .. }
        | ServerMessage::EvictResources { .. }
        | ServerMessage::SceneFrame { .. }
        | ServerMessage::UpdateExternalTexture { .. }
        | ServerMessage::ConfigureExternalVideo { .. }
        | ServerMessage::PresentExternalTexture { .. } => None,
    }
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
    fn kinetic_scroller_decelerates_and_stops() {
        let mut scroller = KineticScroller::default();
        let t0 = Instant::now();
        assert!(!scroller.start(10.0, 20.0, 0.0, 0.01, t0));
        assert!(!scroller.is_active());

        assert!(scroller.start(10.0, 20.0, 0.0, 2.0, t0));
        assert!(scroller.is_active());

        let mut total_dy = 0.0f32;
        let mut t = t0;
        let mut steps = 0;
        while scroller.is_active() && steps < 300 {
            t += Duration::from_millis(8); // 120Hz ProMotion step
            if let Some((ax, ay, dx, dy)) = scroller.step(t) {
                assert_eq!((ax, ay), (10.0, 20.0));
                assert_eq!(dx, 0.0);
                assert!(dy > 0.0);
                total_dy += dy;
            }
            steps += 1;
        }
        assert!(!scroller.is_active(), "fling should stop after friction decay");
        assert!(total_dy > 200.0 && total_dy < 800.0, "unexpected total_dy={total_dy}");
    }
}
