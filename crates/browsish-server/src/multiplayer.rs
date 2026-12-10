//! Multiplayer room state: up to 4 active player seats, shared envelope viewport sizing
//! (`max(w) × max(h)` across active seats), live remote cursors, click ripples, typing
//! indicators, and graceful spectator overflow with automatic seat promotion.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use bvs_proto::{
    CursorKind, MAX_MULTIPLAYER_SEATS, MultiplayerPeer, PEER_FLAG_CURSOR_VISIBLE,
    PEER_FLAG_READ_ONLY, PEER_FLAG_TAB_LINK, PEER_FLAG_TYPING, PointerKind, SEAT_SPECTATOR,
    encode_multiplayer_state_uncompressed,
};
use tokio::sync::{mpsc, oneshot};

/// How a whole-browser read-write connection handles an already-active session of the same user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionJoinMode {
    /// Reject with `SessionConflict` if another device already holds an active session.
    Ask,
    /// Disconnect other active whole-browser sessions of the same user and start a fresh solo session.
    Takeover,
    /// Explicitly join alongside existing sessions as a multiplayer sharing session.
    Share,
}

impl SessionJoinMode {
    pub fn from_query(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("ask") => Self::Ask,
            Some("takeover") => Self::Takeover,
            Some("share") => Self::Share,
            _ => Self::Share,
        }
    }
}

/// Why an existing peer's WebSocket driver was evicted by a newer connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvictReason {
    /// Another device took over this user's session (`WS_CLOSE_SESSION_TAKEN_OVER`).
    TakenOver,
    /// Same tab/viewer reconnected while its previous socket was still closing.
    Replaced,
}

/// Summary of an existing whole-browser session that blocked a `SessionJoinMode::Ask` join.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionConflict {
    pub other_count: usize,
    pub other_viewport: Option<(u32, u32)>,
}

impl SessionConflict {
    pub fn close_reason(&self) -> String {
        let mut out = format!(
            "browsish:session-conflict;count={}",
            self.other_count.max(1)
        );
        if let Some((w, h)) = self.other_viewport {
            out.push_str(&format!(";vp={w}x{h}"));
        }
        out
    }
}

pub fn sanitize_viewer_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if (8..=64).contains(&trimmed.len())
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

pub fn sanitize_viewer_sub(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed.bytes().all(|b| !b.is_ascii_control())
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

/// Distinct high-contrast ARGB8888 seat colors for Players 1..4.
pub const SEAT_COLORS: [u32; 4] = [
    0xFF38_BDF8, // P1: Sky Blue
    0xFFFB_7185, // P2: Coral Rose
    0xFF34_D399, // P3: Emerald
    0xFFFB_BF24, // P4: Amber
];

pub const SPECTATOR_COLOR: u32 = 0xFF94_A3B8;

const TYPING_INDICATOR_TTL: Duration = Duration::from_millis(1600);
const CURSOR_BROADCAST_INTERVAL: Duration = Duration::from_millis(16);
const MAX_DISPLAY_NAME_CHARS: usize = 36;
/// Maximum height the shared virtual Chrome viewport can extend to when multiplayer viewers
/// scroll independently down a long page.
pub const MAX_VIRTUAL_VIEWPORT_H: f32 = 16384.0;
const SCROLL_LOOKAHEAD_PX: f32 = 800.0;
const SCROLL_GROW_TRIGGER_PX: f32 = 200.0;
const SCROLL_STEP_PX: f32 = 400.0;
const SCROLL_SHRINK_HYSTERESIS_PX: f32 = 800.0;

fn clamp_scroll_y(scroll_y: f32) -> f32 {
    if scroll_y.is_finite() {
        scroll_y.clamp(0.0, MAX_VIRTUAL_VIEWPORT_H)
    } else {
        0.0
    }
}

fn clamp_virtual_envelope(w: f32, h: f32, dpr: f32) -> (f32, f32, f32) {
    let w = if w.is_finite() {
        w.clamp(200.0, 7680.0)
    } else {
        1280.0
    };
    let h = if h.is_finite() {
        h.clamp(120.0, MAX_VIRTUAL_VIEWPORT_H)
    } else {
        800.0
    };
    let dpr = if dpr.is_finite() {
        dpr.clamp(0.5, 4.0)
    } else {
        1.0
    };
    (w, h, dpr)
}

fn clamp_viewport(w: f32, h: f32, dpr: f32) -> (f32, f32, f32) {
    let w = if w.is_finite() {
        w.clamp(200.0, 7680.0)
    } else {
        1280.0
    };
    let h = if h.is_finite() {
        h.clamp(120.0, 4320.0)
    } else {
        800.0
    };
    let dpr = if dpr.is_finite() {
        dpr.clamp(0.5, 4.0)
    } else {
        1.0
    };
    (w, h, dpr)
}

pub fn sanitize_display_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DISPLAY_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn parse_hex_argb(raw: &str) -> Option<u32> {
    let hex = raw.trim().strip_prefix('#')?;
    if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        u32::from_str_radix(hex, 16)
            .ok()
            .map(|rgb| 0xff00_0000 | rgb)
    } else {
        None
    }
}

/// Validates and strips a Bouncer `user.avatar` JSON object (`{ url, color, style, shape, palette, seed }`)
/// so only safe, canonical avatar fields are stored and broadcast to peers.
pub fn sanitize_viewer_avatar(raw: &str) -> Option<serde_json::Value> {
    if raw.len() > 2048 {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    let style = obj.get("style")?.as_str()?;
    if !matches!(style, "critter" | "pixel" | "bubbles") {
        return None;
    }
    let shape = obj.get("shape")?.as_str()?;
    if !matches!(shape, "circle" | "squircle" | "square" | "none") {
        return None;
    }
    let seed = obj.get("seed")?.as_str()?;
    if seed.is_empty()
        || seed.len() > 64
        || !seed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let palette_raw = obj.get("palette")?.as_array()?;
    if !(2..=8).contains(&palette_raw.len()) {
        return None;
    }
    let mut palette = Vec::with_capacity(palette_raw.len());
    for item in palette_raw {
        let s = item.as_str()?.trim().to_ascii_lowercase();
        parse_hex_argb(&s)?;
        palette.push(serde_json::Value::String(s));
    }

    let mut out = serde_json::Map::new();
    out.insert("style".into(), serde_json::Value::String(style.to_owned()));
    out.insert("shape".into(), serde_json::Value::String(shape.to_owned()));
    out.insert("palette".into(), serde_json::Value::Array(palette));
    out.insert("seed".into(), serde_json::Value::String(seed.to_owned()));
    if let Some(color) = obj.get("color").and_then(|v| v.as_str()) {
        let lower = color.trim().to_ascii_lowercase();
        if parse_hex_argb(&lower).is_some() {
            out.insert("color".into(), serde_json::Value::String(lower));
        }
    }
    if let Some(url) = obj.get("url").and_then(|v| v.as_str()) {
        let trimmed = url.trim();
        if trimmed.len() <= 512
            && (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        {
            out.insert("url".into(), serde_json::Value::String(trimmed.to_owned()));
        }
    }
    Some(serde_json::Value::Object(out))
}

fn default_name_for_seat(seat: Option<u8>, read_only: bool) -> String {
    match seat {
        Some(s) => format!("Player {}", s + 1),
        None if read_only => "Viewer".to_owned(),
        None => "Spectator".to_owned(),
    }
}

struct PeerEntry {
    peer_id: u32,
    seat: Option<u8>,
    wants_seat: bool,
    read_only: bool,
    custom_name: bool,
    name: String,
    avatar: Option<serde_json::Value>,
    avatar_color: Option<u32>,
    tab_id: u32,
    /// When `Some(tid)`, this connection is a tab-link viewer scoped strictly to `tid`.
    tab_link_tab_id: Option<u32>,
    /// Per-tab client identifier so reloads/reconnects of the same tab replace cleanly.
    viewer_id: Option<String>,
    /// Authenticated user subject (when available) so conflict/takeover is scoped to the same user.
    viewer_sub: Option<String>,
    /// Signals this peer's connection driver to close when replaced or taken over.
    evict_tx: Option<oneshot::Sender<EvictReason>>,
    viewport: Option<(f32, f32, f32)>,
    scroll_y: f32,
    cursor_x: f32,
    cursor_y: f32,
    cursor_visible: bool,
    cursor_kind: CursorKind,
    buttons: u8,
    click_seq: u32,
    last_key_at: Option<Instant>,
    tx: mpsc::Sender<Vec<u8>>,
}

impl PeerEntry {
    fn color(&self) -> u32 {
        if let Some(c) = self.avatar_color {
            return c;
        }
        match self.seat {
            Some(s) => SEAT_COLORS[(s as usize) % SEAT_COLORS.len()],
            None => SPECTATOR_COLOR,
        }
    }

    fn is_typing(&self, now: Instant) -> bool {
        self.last_key_at
            .is_some_and(|t| now.saturating_duration_since(t) < TYPING_INDICATOR_TTL)
    }

    fn to_wire(&self, now: Instant) -> MultiplayerPeer {
        let mut flags = 0u8;
        if self.read_only || self.seat.is_none() {
            flags |= PEER_FLAG_READ_ONLY;
        }
        if self.cursor_visible {
            flags |= PEER_FLAG_CURSOR_VISIBLE;
        }
        if self.is_typing(now) {
            flags |= PEER_FLAG_TYPING;
        }
        if self.tab_link_tab_id.is_some() {
            flags |= PEER_FLAG_TAB_LINK;
        }
        let (viewport_w, viewport_h) = self.viewport.map_or((0.0, 0.0), |(w, h, _)| (w, h));
        MultiplayerPeer {
            peer_id: self.peer_id,
            seat: self.seat.unwrap_or(SEAT_SPECTATOR),
            color: self.color(),
            name: self.name.clone(),
            tab_id: self.tab_id,
            viewport_w,
            viewport_h,
            scroll_y: self.scroll_y,
            cursor_x: self.cursor_x,
            cursor_y: self.cursor_y,
            cursor_kind: self.cursor_kind,
            buttons: self.buttons,
            flags,
            click_seq: self.click_seq,
        }
    }
}

#[derive(Default, Clone, Copy)]
struct TabScrollState {
    /// Scroll-extended virtual Chrome viewport height (with hysteresis to avoid
    /// resize thrashing while scrolling).
    virtual_h: Option<f32>,
    /// True document content height observed independent of virtual viewport inflation.
    doc_content_h: Option<f32>,
    /// Last `(viewport_h, content_h)` observed from Chromium's `SceneFrame`.
    last_observed: Option<(f32, f32)>,
}

struct HubInner {
    next_peer_id: u32,
    peers: Vec<PeerEntry>,
    last_cursor_broadcast: Option<Instant>,
    /// Fallback viewport when no seated peer has reported one yet.
    fallback_viewport: (f32, f32, f32),
    /// Per-tab virtual viewport height and observed document height cap.
    /// Key 0 is used before a tab id is assigned.
    tab_scroll: HashMap<u32, TabScrollState>,
}

impl Default for HubInner {
    fn default() -> Self {
        Self {
            next_peer_id: 1,
            peers: Vec::new(),
            last_cursor_broadcast: None,
            fallback_viewport: (1280.0, 800.0, 1.0),
            tab_scroll: HashMap::new(),
        }
    }
}

impl HubInner {
    fn free_seat(&self) -> Option<u8> {
        (0..MAX_MULTIPLAYER_SEATS).find(|&s| !self.peers.iter().any(|p| p.seat == Some(s)))
    }

    fn base_height_for_tab(&self, tab_id: Option<u32>) -> f32 {
        let mut base_h = 0.0f32;
        if let Some(tid) = tab_id
            && tid != 0
        {
            for p in &self.peers {
                if p.seat.is_some()
                    && p.tab_id == tid
                    && let Some((_, h, _)) = p.viewport
                {
                    base_h = base_h.max(h);
                }
            }
        }
        if base_h <= 0.0 {
            for p in &self.peers {
                if p.seat.is_some()
                    && let Some((_, h, _)) = p.viewport
                {
                    base_h = base_h.max(h);
                }
            }
        }
        if base_h > 0.0 {
            base_h
        } else {
            self.fallback_viewport.1
        }
    }

    fn envelope_for_tab(&mut self, tab_id: Option<u32>) -> (f32, f32, f32) {
        let key = tab_id.unwrap_or(0);
        let mut base: Option<(f32, f32, f32)> = None;
        let mut seated_count = 0usize;
        let mut max_scroll_y = 0.0f32;
        let mut max_reach_y = 0.0f32;

        let accumulate = |base: &mut Option<(f32, f32, f32)>,
                          seated_count: &mut usize,
                          max_scroll_y: &mut f32,
                          max_reach_y: &mut f32,
                          vp: (f32, f32, f32),
                          scroll_y: f32| {
            *seated_count += 1;
            *max_scroll_y = (*max_scroll_y).max(scroll_y);
            *max_reach_y = (*max_reach_y).max(vp.1 + scroll_y);
            *base = Some(match *base {
                Some((w, h, dpr)) => (w.max(vp.0), h.max(vp.1), dpr.max(vp.2)),
                None => vp,
            });
        };

        if let Some(tid) = tab_id
            && tid != 0
        {
            for p in &self.peers {
                if p.seat.is_some()
                    && p.tab_id == tid
                    && let Some(vp) = p.viewport
                {
                    accumulate(
                        &mut base,
                        &mut seated_count,
                        &mut max_scroll_y,
                        &mut max_reach_y,
                        vp,
                        p.scroll_y,
                    );
                }
            }
        }

        if base.is_none() {
            for p in &self.peers {
                if p.seat.is_some()
                    && p.tab_link_tab_id.is_none()
                    && let Some(vp) = p.viewport
                {
                    accumulate(
                        &mut base,
                        &mut seated_count,
                        &mut max_scroll_y,
                        &mut max_reach_y,
                        vp,
                        p.scroll_y,
                    );
                }
            }
        }

        if base.is_none() {
            for p in &self.peers {
                if p.seat.is_some()
                    && let Some(vp) = p.viewport
                {
                    accumulate(
                        &mut base,
                        &mut seated_count,
                        &mut max_scroll_y,
                        &mut max_reach_y,
                        vp,
                        p.scroll_y,
                    );
                }
            }
        }

        let (base_w, base_h, base_dpr) = match base {
            Some(vp) => vp,
            None => self.fallback_viewport,
        };

        // Include read-only viewers on this tab in independent scroll reach (without
        // letting unseated viewports inflate `base_w`/`base_h`/`base_dpr`) so hundreds
        // of read-only viewers can scroll their own viewports independently.
        let mut total_viewers_on_tab = seated_count;
        let mut readonly_scrolled = false;
        if let Some(tid) = tab_id
            && tid != 0
        {
            for p in &self.peers {
                if p.seat.is_none() && p.tab_id == tid {
                    total_viewers_on_tab += 1;
                    if p.scroll_y > 0.5 {
                        readonly_scrolled = true;
                        max_scroll_y = max_scroll_y.max(p.scroll_y);
                        let eff_h = p.viewport.map_or(base_h, |vp| vp.1).min(base_h);
                        max_reach_y = max_reach_y.max(eff_h + p.scroll_y);
                    }
                }
            }
        }

        if base.is_none() && !readonly_scrolled {
            if let Some(st) = self.tab_scroll.get_mut(&key) {
                st.virtual_h = None;
            }
            return self.fallback_viewport;
        }

        // In solo mode or when every active viewer on the tab is at the top of the page,
        // keep virtual Chrome at the exact base envelope height.
        if (total_viewers_on_tab <= 1 && !readonly_scrolled) || max_scroll_y <= 0.5 {
            if let Some(st) = self.tab_scroll.get_mut(&key) {
                st.virtual_h = None;
            }
            return clamp_viewport(base_w, base_h, base_dpr);
        }

        // Cap virtual viewport growth to the document's observed content height so lookahead
        // never stretches Chrome past the real end of a page (which would otherwise inflate
        // `ScrollNode.content_h` and create an infinite scroll feedback loop).
        let doc_cap = self
            .tab_scroll
            .get(&key)
            .and_then(|st| st.doc_content_h)
            .map(|h| h.clamp(base_h, MAX_VIRTUAL_VIEWPORT_H))
            .unwrap_or(base_h);

        if doc_cap <= base_h + 0.5 {
            if let Some(st) = self.tab_scroll.get_mut(&key) {
                st.virtual_h = None;
            }
            return clamp_viewport(base_w, base_h, base_dpr);
        }

        // Multiplayer independent scroll: extend virtual Chrome's height with a lookahead
        // buffer rounded to SCROLL_STEP_PX increments, capped strictly at `doc_cap`, and
        // shrink with hysteresis so small upward adjustments don't thrash Chrome resizes.
        let effective_reach = max_reach_y.min(doc_cap);
        let target_raw = (effective_reach + SCROLL_LOOKAHEAD_PX).min(doc_cap);
        let stepped = ((target_raw / SCROLL_STEP_PX).ceil() * SCROLL_STEP_PX)
            .clamp(base_h, doc_cap);

        let entry = self.tab_scroll.entry(key).or_default();
        let next_h = match entry.virtual_h {
            Some(prev_h) => {
                let prev_clamped = prev_h.clamp(base_h, doc_cap);
                if effective_reach + SCROLL_GROW_TRIGGER_PX > prev_clamped && prev_clamped < doc_cap
                {
                    stepped.max(prev_clamped).min(doc_cap)
                } else if prev_clamped > stepped + SCROLL_SHRINK_HYSTERESIS_PX {
                    stepped
                } else {
                    prev_clamped
                }
            }
            None => stepped,
        };
        entry.virtual_h = Some(next_h);
        clamp_virtual_envelope(base_w, next_h, base_dpr)
    }

    fn broadcast(&mut self, now: Instant) {
        self.peers.retain(|p| !p.tx.is_closed());
        if self.peers.is_empty() {
            return;
        }
        let mut wire_peers: Vec<(Option<u8>, u32, MultiplayerPeer)> = self
            .peers
            .iter()
            .map(|p| (p.seat, p.peer_id, p.to_wire(now)))
            .collect();
        wire_peers.sort_by_key(|(seat, id, _)| (seat.unwrap_or(SEAT_SPECTATOR), *id));

        let recipient_tabs: Vec<(u32, Option<u32>, u32)> = self
            .peers
            .iter()
            .map(|r| (r.peer_id, r.tab_link_tab_id, r.tab_id))
            .collect();
        let mut envelopes = HashMap::new();
        for &(_, scoped_tab, tab_id) in &recipient_tabs {
            let eff = scoped_tab.or((tab_id != 0).then_some(tab_id));
            envelopes
                .entry(eff)
                .or_insert_with(|| self.envelope_for_tab(eff));
        }

        // Encode each distinct (scoped_tab, effective_envelope_tab) template ONCE and patch
        // the 4-byte little-endian `self_peer_id` at bytes 10..14 per recipient. This keeps
        // broadcasts O(N) instead of O(N^2) when hundreds of read-only viewers are connected.
        let mut templates: HashMap<(Option<u32>, Option<u32>), Vec<u8>> = HashMap::new();
        for recipient in &self.peers {
            let scoped_tab = recipient.tab_link_tab_id;
            let eff = scoped_tab.or((recipient.tab_id != 0).then_some(recipient.tab_id));
            let key = (scoped_tab, eff);
            let template = templates.entry(key).or_insert_with(|| {
                let (shared_viewport_w, shared_viewport_h, _) =
                    envelopes.get(&eff).copied().unwrap_or(self.fallback_viewport);
                let peers: Vec<MultiplayerPeer> = wire_peers
                    .iter()
                    .filter(|(_, _, wp)| scoped_tab.is_none_or(|tid| wp.tab_id == tid))
                    .map(|(_, _, wp)| wp.clone())
                    .collect();
                encode_multiplayer_state_uncompressed(
                    0,
                    MAX_MULTIPLAYER_SEATS,
                    shared_viewport_w,
                    shared_viewport_h,
                    &peers,
                )
            });
            let mut frame = template.clone();
            debug_assert!(frame.len() >= 14);
            frame[10..14].copy_from_slice(&recipient.peer_id.to_le_bytes());
            let _ = recipient.tx.try_send(frame);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JoinResult {
    pub peer_id: u32,
    pub seat: Option<u8>,
}

pub struct JoinWithPolicyResult {
    pub peer_id: u32,
    #[allow(dead_code)]
    pub seat: Option<u8>,
    pub evict_rx: oneshot::Receiver<EvictReason>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PeerIdentity {
    pub peer_id: u32,
    pub seat: u8,
    pub color: u32,
    pub name: String,
    pub avatar: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LeaveResult {
    pub was_seated: bool,
    pub promoted_peer_id: Option<u32>,
    pub envelope_viewport: (f32, f32, f32),
}

#[derive(Default)]
pub struct MultiplayerHub {
    inner: Mutex<HubInner>,
}

impl MultiplayerHub {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(dead_code)]
    pub fn join(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        read_only: bool,
        tab_link_tab_id: Option<u32>,
        preferred_name: Option<&str>,
    ) -> JoinResult {
        self.join_with_avatar(tx, read_only, tab_link_tab_id, preferred_name, None)
    }

    pub fn join_with_avatar(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        read_only: bool,
        tab_link_tab_id: Option<u32>,
        preferred_name: Option<&str>,
        avatar: Option<serde_json::Value>,
    ) -> JoinResult {
        let joined = self
            .join_with_policy(
                tx,
                read_only,
                tab_link_tab_id,
                preferred_name,
                avatar,
                None,
                None,
                SessionJoinMode::Share,
                None,
            )
            .expect("SessionJoinMode::Share never conflicts");
        JoinResult {
            peer_id: joined.peer_id,
            seat: joined.seat,
        }
    }

    /// Joins the multiplayer hub while enforcing single-user multi-device session policy for
    /// whole-browser read-write connections (`tab_link_tab_id.is_none() && !read_only`).
    ///
    /// When `initial_frame` is supplied (e.g. `HelloAck`), it is queued on `tx` only after
    /// admission succeeds and before the initial `MultiplayerState` broadcast.
    #[allow(clippy::too_many_arguments)]
    pub fn join_with_policy(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        read_only: bool,
        tab_link_tab_id: Option<u32>,
        preferred_name: Option<&str>,
        avatar: Option<serde_json::Value>,
        viewer_id: Option<String>,
        viewer_sub: Option<String>,
        mode: SessionJoinMode,
        initial_frame: Option<Vec<u8>>,
    ) -> Result<JoinWithPolicyResult, SessionConflict> {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        inner.peers.retain(|p| !p.tx.is_closed());

        if tab_link_tab_id.is_none() && !read_only {
            let is_same_user = |p: &PeerEntry| {
                p.tab_link_tab_id.is_none() && !p.read_only && p.viewer_sub == viewer_sub
            };
            let is_same_viewer = |p: &PeerEntry| {
                viewer_id.is_some() && p.viewer_id == viewer_id
            };

            if mode == SessionJoinMode::Ask {
                let mut other_count = 0usize;
                let mut other_viewport: Option<(u32, u32)> = None;
                for p in &inner.peers {
                    if is_same_user(p) && !is_same_viewer(p) {
                        other_count += 1;
                        if other_viewport.is_none()
                            && let Some((w, h, _)) = p.viewport
                        {
                            other_viewport = Some((w.round() as u32, h.round() as u32));
                        }
                    }
                }
                if other_count > 0 {
                    return Err(SessionConflict {
                        other_count,
                        other_viewport,
                    });
                }
            }

            let mut kept = Vec::with_capacity(inner.peers.len() + 1);
            let mut evicted_any_other = false;
            for mut p in inner.peers.drain(..) {
                if is_same_user(&p) {
                    if is_same_viewer(&p) {
                        if let Some(etx) = p.evict_tx.take() {
                            let _ = etx.send(EvictReason::Replaced);
                        }
                        continue;
                    }
                    if mode == SessionJoinMode::Takeover {
                        if let Some(etx) = p.evict_tx.take() {
                            let _ = etx.send(EvictReason::TakenOver);
                        }
                        evicted_any_other = true;
                        continue;
                    }
                }
                kept.push(p);
            }
            inner.peers = kept;
            if evicted_any_other {
                inner.tab_scroll.clear();
            }
        }

        if let Some(frame) = initial_frame {
            let _ = tx.try_send(frame);
        }

        let peer_id = inner.next_peer_id;
        inner.next_peer_id = inner.next_peer_id.wrapping_add(1).max(1);
        let seat = if read_only { None } else { inner.free_seat() };
        let sanitized = preferred_name.and_then(sanitize_display_name);
        let custom_name = sanitized.is_some();
        let name = sanitized.unwrap_or_else(|| default_name_for_seat(seat, read_only));
        let avatar_color = avatar
            .as_ref()
            .and_then(|a| a.get("color"))
            .and_then(|c| c.as_str())
            .and_then(parse_hex_argb);
        let (evict_tx, evict_rx) = oneshot::channel();
        inner.peers.push(PeerEntry {
            peer_id,
            seat,
            wants_seat: !read_only,
            read_only,
            custom_name,
            name,
            avatar,
            avatar_color,
            tab_id: tab_link_tab_id.unwrap_or(0),
            tab_link_tab_id,
            viewer_id,
            viewer_sub,
            evict_tx: Some(evict_tx),
            viewport: None,
            scroll_y: 0.0,
            cursor_x: 0.0,
            cursor_y: 0.0,
            cursor_visible: false,
            cursor_kind: CursorKind::Default,
            buttons: 0,
            click_seq: 0,
            last_key_at: None,
            tx,
        });
        inner.broadcast(now);
        Ok(JoinWithPolicyResult {
            peer_id,
            seat,
            evict_rx,
        })
    }

    /// Returns whether `peer_id` currently holds one of the active interactive seats (0..4).
    pub fn can_control(&self, peer_id: u32) -> bool {
        self.inner
            .lock()
            .unwrap()
            .peers
            .iter()
            .find(|p| p.peer_id == peer_id)
            .is_some_and(|p| !p.read_only && p.seat.is_some())
    }

    pub fn set_fallback_viewport(&self, w: f32, h: f32, dpr: f32) {
        let mut inner = self.inner.lock().unwrap();
        inner.fallback_viewport = clamp_viewport(w, h, dpr);
    }

    /// Updates `peer_id`'s reported viewport and returns the recomputed shared envelope viewport
    /// (`max(w) × max(h)`) across active seats on `tab_id`.
    pub fn set_viewport(
        &self,
        peer_id: u32,
        w: f32,
        h: f32,
        dpr: f32,
        tab_id: Option<u32>,
    ) -> (f32, f32, f32) {
        let now = Instant::now();
        let vp = clamp_viewport(w, h, dpr);
        let mut inner = self.inner.lock().unwrap();
        let mut is_seated = false;
        if let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) {
            p.viewport = Some(vp);
            if let Some(tid) = tab_id
                && tid != 0
            {
                p.tab_id = tid;
            }
            is_seated = p.seat.is_some();
        }
        let envelope = inner.envelope_for_tab(tab_id);
        if is_seated {
            inner.fallback_viewport = envelope;
        }
        inner.broadcast(now);
        envelope
    }

    pub fn set_tab(&self, peer_id: u32, tab_id: u32) -> (f32, f32, f32) {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let mut prev_tab_id = 0u32;
        if let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) {
            prev_tab_id = p.tab_id;
            if p.tab_id != tab_id {
                p.scroll_y = 0.0;
            }
            p.tab_id = tab_id;
            if p.tab_link_tab_id.is_some() && tab_id != 0 {
                p.tab_link_tab_id = Some(tab_id);
            }
            p.cursor_visible = false;
        }
        if prev_tab_id != 0 && prev_tab_id != tab_id {
            let _ = inner.envelope_for_tab(Some(prev_tab_id));
        }
        let envelope = inner.envelope_for_tab((tab_id != 0).then_some(tab_id));
        inner.broadcast(now);
        envelope
    }

    /// Records the rendered `(viewport_h, root_content_h)` of `tab_id` so multiplayer
    /// virtual Chrome growth is strictly capped at the document's true height.
    pub fn observe_scene_metrics(&self, tab_id: u32, viewport_h: f32, content_h: f32) {
        if !viewport_h.is_finite() || viewport_h <= 0.0 || !content_h.is_finite() || content_h <= 0.0
        {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        let tab_opt = (tab_id != 0).then_some(tab_id);
        let base_h = inner.base_height_for_tab(tab_opt);
        let st = inner.tab_scroll.entry(tab_id).or_default();
        let (last_vp_h, last_content_h) = st.last_observed.unwrap_or((0.0, 0.0));
        let vp_grew = last_vp_h > 0.0 && viewport_h > last_vp_h + 1.0;
        let content_grew = last_content_h > 0.0 && content_h > last_content_h + 1.0;
        let dv = viewport_h - last_vp_h;
        let dc = content_h - last_content_h;

        if viewport_h <= base_h + 1.0 {
            st.doc_content_h = Some(content_h.max(base_h).min(MAX_VIRTUAL_VIEWPORT_H));
        } else if content_h > viewport_h + 1.0 {
            // Document overflows the extended viewport: allow genuine dynamic growth
            // (infinite scroll / expanded sections), but ignore 100vh-coupled stretch that
            // grows 1:1 with the viewport right after a virtual resize.
            if !(vp_grew && content_grew && dc <= dv + 32.0) {
                st.doc_content_h = Some(content_h.min(MAX_VIRTUAL_VIEWPORT_H));
            }
        } else if st.doc_content_h.is_none() {
            st.doc_content_h = Some(content_h.max(base_h).min(MAX_VIRTUAL_VIEWPORT_H));
        } else if !vp_grew {
            // Viewport was stable and the document fits inside it: allow shrinking.
            st.doc_content_h = st
                .doc_content_h
                .map(|d| d.min(content_h.max(base_h)).min(MAX_VIRTUAL_VIEWPORT_H));
        }
        st.last_observed = Some((viewport_h, content_h));
    }

    /// Updates `peer_id`'s independent vertical scroll offset in multiplayer mode.
    /// Returns `Some(new_envelope)` when the shared virtual Chrome viewport size changed
    /// (e.g., grew taller to cover a viewer scrolling further down, or shrank back).
    pub fn set_scroll(
        &self,
        peer_id: u32,
        scroll_y: f32,
        tab_id: Option<u32>,
    ) -> Option<(f32, f32, f32)> {
        let now = Instant::now();
        let next_scroll = clamp_scroll_y(scroll_y);
        let mut inner = self.inner.lock().unwrap();
        let effective_tab = tab_id.or_else(|| {
            inner
                .peers
                .iter()
                .find(|p| p.peer_id == peer_id)
                .and_then(|p| (p.tab_id != 0).then_some(p.tab_id))
        });
        let key = effective_tab.unwrap_or(0);
        let prev_h = inner
            .tab_scroll
            .get(&key)
            .and_then(|st| st.virtual_h)
            .unwrap_or_else(|| inner.base_height_for_tab(effective_tab));
        let mut changed_scroll = false;
        let is_seated;
        let is_read_only;
        if let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) {
            if (p.scroll_y - next_scroll).abs() > 0.25 {
                p.scroll_y = next_scroll;
                changed_scroll = true;
            }
            is_seated = p.seat.is_some();
            is_read_only = p.read_only;
        } else {
            return None;
        }
        let next_envelope = inner.envelope_for_tab(effective_tab);
        let envelope_changed = (next_envelope.1 - prev_h).abs() > 0.5;
        if !changed_scroll && !envelope_changed {
            return None;
        }
        let due = inner
            .last_cursor_broadcast
            .is_none_or(|t| now.saturating_duration_since(t) >= CURSOR_BROADCAST_INTERVAL);
        if envelope_changed || due || next_scroll <= 0.5 {
            inner.last_cursor_broadcast = Some(now);
            inner.broadcast(now);
        }
        if (is_seated || is_read_only) && envelope_changed {
            Some(next_envelope)
        } else {
            None
        }
    }

    /// Resets every peer's independent scroll offset on `tab_id` (e.g. after navigation)
    /// and returns `Some(new_envelope)` if the tab's virtual viewport height shrank back.
    pub fn reset_tab_scroll(&self, tab_id: Option<u32>) -> Option<(f32, f32, f32)> {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let key = tab_id.unwrap_or(0);
        let prev_h = inner
            .tab_scroll
            .get(&key)
            .and_then(|st| st.virtual_h)
            .unwrap_or_else(|| inner.base_height_for_tab(tab_id));
        let mut any_reset = false;
        for p in &mut inner.peers {
            let on_tab = tab_id.is_none_or(|tid| tid == 0 || p.tab_id == tid);
            if on_tab && p.scroll_y > 0.0 {
                p.scroll_y = 0.0;
                any_reset = true;
            }
        }
        let removed_virtual = inner.tab_scroll.remove(&key).is_some();
        if !any_reset && !removed_virtual {
            return None;
        }
        let next_envelope = inner.envelope_for_tab(tab_id);
        inner.broadcast(now);
        if (next_envelope.1 - prev_h).abs() > 0.5 {
            Some(next_envelope)
        } else {
            None
        }
    }

    pub fn envelope_viewport(&self, tab_id: Option<u32>) -> (f32, f32, f32) {
        self.inner.lock().unwrap().envelope_for_tab(tab_id)
    }

    pub fn update_pointer(&self, peer_id: u32, kind: PointerKind, button: u8, x: f32, y: f32) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let mut immediate = false;
        if let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) {
            // Read-only / unseated spectators never show remote cursors; ignore pointer
            // traffic early so hundreds of read-only viewers never cause broadcast storms.
            if p.read_only || p.seat.is_none() {
                return;
            }
            if !p.cursor_visible {
                immediate = true;
            }
            p.cursor_x = x;
            p.cursor_y = y;
            p.cursor_visible = true;
            match kind {
                PointerKind::Down => {
                    let raw_btn = button & 0x0f;
                    let mask = match raw_btn {
                        0 => 1u8,
                        1 => 4u8,
                        2 => 2u8,
                        _ => 0u8,
                    };
                    p.buttons |= mask;
                    p.click_seq = p.click_seq.wrapping_add(1);
                    immediate = true;
                }
                PointerKind::Up => {
                    let raw_btn = button & 0x0f;
                    let mask = match raw_btn {
                        0 => 1u8,
                        1 => 4u8,
                        2 => 2u8,
                        _ => 0u8,
                    };
                    p.buttons &= !mask;
                    immediate = true;
                }
                PointerKind::Move => {
                    if (button & 0x80) != 0 {
                        let next_buttons = button & 0x07;
                        if next_buttons != p.buttons {
                            p.buttons = next_buttons;
                            immediate = true;
                        }
                    }
                }
            }
        } else {
            return;
        }

        let due = inner
            .last_cursor_broadcast
            .is_none_or(|t| now.saturating_duration_since(t) >= CURSOR_BROADCAST_INTERVAL);
        if immediate || due {
            inner.last_cursor_broadcast = Some(now);
            inner.broadcast(now);
        }
    }

    /// Marks `peer_id` as actively typing. Returns `true` if a delayed expiry broadcast
    /// should be scheduled to clear the typing indicator after `TYPING_INDICATOR_TTL`.
    pub fn note_typing(&self, peer_id: u32) -> bool {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) else {
            return false;
        };
        let was_typing = p.is_typing(now);
        p.last_key_at = Some(now);
        if !was_typing {
            inner.broadcast(now);
            true
        } else {
            false
        }
    }

    pub fn flush_expired_typing(&self) {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let mut cleared = false;
        for p in &mut inner.peers {
            if let Some(t) = p.last_key_at
                && now.saturating_duration_since(t) >= TYPING_INDICATOR_TTL
            {
                p.last_key_at = None;
                cleared = true;
            }
        }
        if cleared {
            inner.broadcast(now);
        }
    }

    pub fn update_presence(&self, peer_id: u32, name: &str, cursor_visible: u8) {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let mut changed = false;
        if let Some(p) = inner.peers.iter_mut().find(|p| p.peer_id == peer_id) {
            if let Some(clean) = sanitize_display_name(name)
                && p.name != clean
            {
                p.name = clean;
                p.custom_name = true;
                changed = true;
            }
            match cursor_visible {
                0 if p.cursor_visible => {
                    p.cursor_visible = false;
                    changed = true;
                }
                1 if !p.cursor_visible => {
                    p.cursor_visible = true;
                    changed = true;
                }
                _ => {}
            }
        }
        if changed {
            inner.broadcast(now);
        }
    }

    pub fn leave(&self, peer_id: u32, tab_id: Option<u32>) -> LeaveResult {
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        let Some(pos) = inner.peers.iter().position(|p| p.peer_id == peer_id) else {
            let envelope_viewport = inner.envelope_for_tab(tab_id);
            return LeaveResult {
                was_seated: false,
                promoted_peer_id: None,
                envelope_viewport,
            };
        };
        let removed = inner.peers.remove(pos);
        let was_seated = removed.seat.is_some();
        let mut promoted_peer_id = None;
        if was_seated && let Some(free_seat) = inner.free_seat() {
            if let Some(waiting) = inner
                .peers
                .iter_mut()
                .find(|p| p.wants_seat && p.seat.is_none())
            {
                waiting.seat = Some(free_seat);
                if !waiting.custom_name {
                    waiting.name = default_name_for_seat(Some(free_seat), false);
                }
                promoted_peer_id = Some(waiting.peer_id);
            }
        }
        let envelope_viewport = inner.envelope_for_tab(tab_id);
        if inner.peers.iter().any(|p| p.seat.is_some()) {
            inner.fallback_viewport = envelope_viewport;
        }
        inner.broadcast(now);
        LeaveResult {
            was_seated,
            promoted_peer_id,
            envelope_viewport,
        }
    }

    pub fn active_seat_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap()
            .peers
            .iter()
            .filter(|p| p.seat.is_some())
            .count()
    }

    pub fn peer_identity(&self, peer_id: u32) -> Option<PeerIdentity> {
        let inner = self.inner.lock().unwrap();
        inner.peers.iter().find(|p| p.peer_id == peer_id).map(|p| PeerIdentity {
            peer_id: p.peer_id,
            seat: p.seat.unwrap_or(SEAT_SPECTATOR),
            color: p.color(),
            name: p.name.clone(),
            avatar: p.avatar.clone(),
        })
    }

    /// Returns a map of `peer_id -> BouncerAvatar` for connected peers visible on `tab_id`.
    pub fn peer_avatars_for_tab(&self, tab_id: u32) -> HashMap<u32, serde_json::Value> {
        let inner = self.inner.lock().unwrap();
        let mut out = HashMap::new();
        for peer in &inner.peers {
            if let Some(av) = &peer.avatar
                && (peer.tab_link_tab_id.is_none() || peer.tab_link_tab_id == Some(tab_id))
            {
                out.insert(peer.peer_id, av.clone());
            }
        }
        out
    }

    /// Sends a pre-encoded BVS server frame to every connected peer currently viewing `tab_id`.
    pub fn broadcast_to_tab(&self, tab_id: u32, bytes: &[u8]) {
        let inner = self.inner.lock().unwrap();
        for p in &inner.peers {
            let eff_tab = p.tab_link_tab_id.unwrap_or(p.tab_id);
            if eff_tab == tab_id || (tab_id == 1 && eff_tab == 0) {
                let _ = p.tx.try_send(bytes.to_vec());
            }
        }
    }
}

pub fn schedule_typing_expiry(hub: std::sync::Arc<MultiplayerHub>) {
    tokio::spawn(async move {
        tokio::time::sleep(TYPING_INDICATOR_TTL + Duration::from_millis(80)).await;
        hub.flush_expired_typing();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::{ServerMessage, decode_server_message};

    fn drain_latest(rx: &mut mpsc::Receiver<Vec<u8>>) -> Option<ServerMessage> {
        let mut last = None;
        while let Ok(bytes) = rx.try_recv() {
            last = Some(decode_server_message(&bytes).unwrap());
        }
        last
    }

    #[test]
    fn envelope_viewport_spans_up_to_four_viewers_and_shrinks_on_leave() {
        let hub = MultiplayerHub::new();
        let (tx1, mut rx1) = mpsc::channel(32);
        let (tx2, mut rx2) = mpsc::channel(32);
        let (tx3, _rx3) = mpsc::channel(32);
        let (tx4, _rx4) = mpsc::channel(32);
        let (tx5, mut rx5) = mpsc::channel(32);

        let p1 = hub.join(tx1, false, None, Some("Alice"));
        let p2 = hub.join(tx2, false, None, Some("Bob"));
        let p3 = hub.join(tx3, false, None, None);
        let p4 = hub.join(tx4, false, None, None);
        let p5 = hub.join(tx5, false, None, Some("Eve"));

        assert_eq!(p1.seat, Some(0));
        assert_eq!(p2.seat, Some(1));
        assert_eq!(p3.seat, Some(2));
        assert_eq!(p4.seat, Some(3));
        // 5th interactive viewer waits as spectator until a seat opens.
        assert_eq!(p5.seat, None);
        assert!(!hub.can_control(p5.peer_id));

        assert_eq!(
            hub.set_viewport(p1.peer_id, 1440.0, 900.0, 2.0, Some(1)),
            (1440.0, 900.0, 2.0)
        );
        // Second viewer is narrower but taller -> envelope takes max(w) x max(h).
        assert_eq!(
            hub.set_viewport(p2.peer_id, 1280.0, 1080.0, 1.0, Some(1)),
            (1440.0, 1080.0, 2.0)
        );
        // Third viewer is wider -> expands width.
        assert_eq!(
            hub.set_viewport(p3.peer_id, 1920.0, 800.0, 1.0, Some(1)),
            (1920.0, 1080.0, 2.0)
        );
        // Fourth viewer is phone-sized -> does NOT shrink desktop envelope!
        assert_eq!(
            hub.set_viewport(p4.peer_id, 390.0, 844.0, 3.0, Some(1)),
            (1920.0, 1080.0, 3.0)
        );
        // 5th spectator's huge viewport is ignored while unseated.
        assert_eq!(
            hub.set_viewport(p5.peer_id, 2560.0, 1440.0, 2.0, Some(1)),
            (1920.0, 1080.0, 3.0)
        );

        // When P3 leaves, P5 is auto-promoted into seat 2 and P5's viewport joins the envelope!
        let left = hub.leave(p3.peer_id, Some(1));
        assert!(left.was_seated);
        assert_eq!(left.promoted_peer_id, Some(p5.peer_id));
        assert!(hub.can_control(p5.peer_id));
        assert_eq!(left.envelope_viewport, (2560.0, 1440.0, 3.0));

        // When P5 leaves, envelope shrinks back to remaining seats (P1, P2, P4).
        let left5 = hub.leave(p5.peer_id, Some(1));
        assert_eq!(left5.envelope_viewport, (1440.0, 1080.0, 3.0));

        // Latest broadcast to P1 and P2 contains accurate self_peer_id & shared viewport.
        let Some(ServerMessage::MultiplayerState {
            self_peer_id,
            max_seats,
            shared_viewport_w,
            shared_viewport_h,
            peers,
        }) = drain_latest(&mut rx1)
        else {
            panic!("expected MultiplayerState for p1");
        };
        assert_eq!(self_peer_id, p1.peer_id);
        assert_eq!(max_seats, 4);
        assert_eq!((shared_viewport_w, shared_viewport_h), (1440.0, 1080.0));
        assert_eq!(peers.len(), 3);
        assert!(drain_latest(&mut rx2).is_some());
        assert!(drain_latest(&mut rx5).is_some());
    }

    #[test]
    fn tab_link_viewers_only_see_peers_on_their_tab() {
        let hub = MultiplayerHub::new();
        let (tx1, _rx1) = mpsc::channel(16);
        let (tx2, _rx2) = mpsc::channel(16);
        let (tx_tab, mut rx_tab) = mpsc::channel(16);

        let p1 = hub.join(tx1, false, None, Some("Owner"));
        let p2 = hub.join(tx2, false, None, Some("OtherTab"));
        let p3 = hub.join(tx_tab, false, Some(2), Some("Guest"));

        hub.set_viewport(p1.peer_id, 1440.0, 900.0, 2.0, Some(2));
        hub.set_viewport(p2.peer_id, 1600.0, 900.0, 1.0, Some(5));
        hub.set_viewport(p3.peer_id, 1280.0, 1024.0, 1.0, Some(2));

        let Some(ServerMessage::MultiplayerState {
            self_peer_id,
            shared_viewport_w,
            shared_viewport_h,
            peers,
            ..
        }) = drain_latest(&mut rx_tab)
        else {
            panic!("expected MultiplayerState for tab link");
        };
        assert_eq!(self_peer_id, p3.peer_id);
        assert_eq!((shared_viewport_w, shared_viewport_h), (1440.0, 1024.0));
        assert_eq!(peers.len(), 2);
        assert!(peers.iter().all(|p| p.tab_id == 2));
        let owner_wire = peers.iter().find(|p| p.peer_id == p1.peer_id).unwrap();
        let guest_wire = peers.iter().find(|p| p.peer_id == p3.peer_id).unwrap();
        assert_eq!(owner_wire.flags & PEER_FLAG_TAB_LINK, 0);
        assert_ne!(guest_wire.flags & PEER_FLAG_TAB_LINK, 0);
    }

    #[test]
    fn pointer_clicks_increment_click_seq_and_hide_on_presence_update() {
        let hub = MultiplayerHub::new();
        let (tx1, mut rx1) = mpsc::channel(32);
        let (tx2, mut rx2) = mpsc::channel(32);
        let p1 = hub.join(tx1, false, None, None);
        let _p2 = hub.join(tx2, false, None, None);
        let _ = drain_latest(&mut rx1);
        let _ = drain_latest(&mut rx2);

        hub.update_pointer(p1.peer_id, PointerKind::Down, 0, 320.0, 180.0);
        let Some(ServerMessage::MultiplayerState { peers, .. }) = drain_latest(&mut rx2) else {
            panic!("expected cursor broadcast");
        };
        let p1_wire = peers.iter().find(|p| p.peer_id == p1.peer_id).unwrap();
        assert_eq!(p1_wire.click_seq, 1);
        assert_eq!(p1_wire.buttons, 1);
        assert_ne!(p1_wire.flags & PEER_FLAG_CURSOR_VISIBLE, 0);

        hub.update_presence(p1.peer_id, "Ramon", 0);
        let Some(ServerMessage::MultiplayerState { peers, .. }) = drain_latest(&mut rx2) else {
            panic!("expected presence broadcast");
        };
        let p1_wire = peers.iter().find(|p| p.peer_id == p1.peer_id).unwrap();
        assert_eq!(p1_wire.name, "Ramon");
        assert_eq!(p1_wire.flags & PEER_FLAG_CURSOR_VISIBLE, 0);
    }

    #[test]
    fn independent_scroll_grows_virtual_viewport_and_shrinks_back() {
        let hub = MultiplayerHub::new();
        let (tx1, mut rx1) = mpsc::channel(32);
        let (tx2, mut rx2) = mpsc::channel(32);
        let p1 = hub.join(tx1, false, None, Some("Alice"));
        let p2 = hub.join(tx2, false, None, Some("Bob"));
        assert_eq!(
            hub.set_viewport(p1.peer_id, 1400.0, 820.0, 2.0, Some(1)),
            (1400.0, 820.0, 2.0)
        );
        assert_eq!(
            hub.set_viewport(p2.peer_id, 1280.0, 800.0, 2.0, Some(1)),
            (1400.0, 820.0, 2.0)
        );
        // Long document (9000px) observed at base viewport height.
        hub.observe_scene_metrics(1, 820.0, 9000.0);
        let _ = drain_latest(&mut rx1);
        let _ = drain_latest(&mut rx2);

        // Bob scrolls down 300px while Alice stays at y=0 -> Chrome grows to cover 800+300+800 = 1900 -> 2000px.
        let grown1 = hub.set_scroll(p2.peer_id, 300.0, Some(1)).unwrap();
        assert_eq!(grown1, (1400.0, 2000.0, 2.0));

        // Scrolling inside the lookahead buffer (300 -> 900; reach=1700, 1700+200<=2000) does NOT thrash Chrome.
        assert_eq!(hub.set_scroll(p2.peer_id, 900.0, Some(1)), None);

        // Scrolling deeper (2200px; reach=3000) grows Chrome further (3000+800 -> 4000px).
        let grown2 = hub.set_scroll(p2.peer_id, 2200.0, Some(1)).unwrap();
        assert_eq!(grown2, (1400.0, 4000.0, 2.0));

        // Scrolling deeper still (4600px; reach=5400) grows Chrome past 4320px (5400+800 -> 6400px)!
        let grown3 = hub.set_scroll(p2.peer_id, 4600.0, Some(1)).unwrap();
        assert_eq!(grown3, (1400.0, 6400.0, 2.0));

        // Alice receives Bob's updated scroll_y and the extended shared_viewport_h.
        let Some(ServerMessage::MultiplayerState {
            shared_viewport_h,
            peers,
            ..
        }) = drain_latest(&mut rx1)
        else {
            panic!("expected MultiplayerState for Alice");
        };
        assert_eq!(shared_viewport_h, 6400.0);
        let bob_wire = peers.iter().find(|p| p.peer_id == p2.peer_id).unwrap();
        assert_eq!(bob_wire.scroll_y, 4600.0);

        // Scrolling back to y=0 shrinks Chrome cleanly back to base height (820px).
        let shrunk = hub.set_scroll(p2.peer_id, 0.0, Some(1)).unwrap();
        assert_eq!(shrunk, (1400.0, 820.0, 2.0));

        // Scroll down again, then disconnect Bob -> solo Alice shrinks cleanly back to 1400x820.
        assert!(hub.set_scroll(p2.peer_id, 3000.0, Some(1)).is_some());
        let left = hub.leave(p2.peer_id, Some(1));
        assert_eq!(left.envelope_viewport, (1400.0, 820.0, 2.0));
    }

    #[test]
    fn independent_scroll_caps_at_document_height_and_blocks_feedback_loop() {
        let hub = MultiplayerHub::new();
        let (tx1, _rx1) = mpsc::channel(32);
        let (tx2, _rx2) = mpsc::channel(32);
        let p1 = hub.join(tx1, false, None, Some("Alice"));
        let p2 = hub.join(tx2, false, None, Some("Bob"));
        assert_eq!(
            hub.set_viewport(p1.peer_id, 1276.0, 817.0, 2.0, Some(1)),
            (1276.0, 817.0, 2.0)
        );
        assert_eq!(
            hub.set_viewport(p2.peer_id, 1276.0, 817.0, 2.0, Some(1)),
            (1276.0, 817.0, 2.0)
        );

        // Hacker News-sized page: natural height 1480px at 817px viewport.
        hub.observe_scene_metrics(1, 817.0, 1480.0);

        // Scrolling down 300px wants 817+300+800=1917 -> capped strictly at 1480px (NOT 2000px!).
        let grown = hub.set_scroll(p2.peer_id, 300.0, Some(1)).unwrap();
        assert_eq!(grown, (1276.0, 1480.0, 2.0));

        // Chrome renders at 1480px and reports content_h=1480px -> scrolling to bottom or
        // beyond NEVER triggers further viewport growth.
        hub.observe_scene_metrics(1, 1480.0, 1480.0);
        assert_eq!(hub.set_scroll(p2.peer_id, 663.0, Some(1)), None);
        assert_eq!(hub.set_scroll(p2.peer_id, 5000.0, Some(1)), None);
        assert_eq!(hub.envelope_viewport(Some(1)), (1276.0, 1480.0, 2.0));

        // Dynamic content growth (e.g., infinite scroll while viewport_h stays 1480 -> content_h=3400)
        // unlocks growing up to the new real height!
        hub.observe_scene_metrics(1, 1480.0, 3400.0);
        let expanded = hub.set_scroll(p2.peer_id, 1800.0, Some(1)).unwrap();
        assert_eq!(expanded, (1276.0, 3400.0, 2.0));

        // 100vh-coupled stretch right after viewport growth (dv=+1920, dc=+1920 -> 5320)
        // must NOT inflate the document cap into an infinite cascade.
        hub.observe_scene_metrics(1, 3400.0, 5320.0);
        assert_eq!(hub.set_scroll(p2.peer_id, 4000.0, Some(1)), None);
        assert_eq!(hub.envelope_viewport(Some(1)), (1276.0, 3400.0, 2.0));

        // Navigating to a short page (817px) resets scroll & cap cleanly.
        assert_eq!(
            hub.reset_tab_scroll(Some(1)),
            Some((1276.0, 817.0, 2.0))
        );
        hub.observe_scene_metrics(1, 817.0, 817.0);
        assert_eq!(hub.set_scroll(p2.peer_id, 400.0, Some(1)), None);
        assert_eq!(hub.envelope_viewport(Some(1)), (1276.0, 817.0, 2.0));
    }

    #[test]
    fn sanitize_viewer_avatar_validates_fields_and_tints_peer_color() {
        let raw = r##"{"style":"critter","shape":"circle","palette":["#FF8FAB","#ffd166","#06d6a0"],"seed":"AAAAAAAAAAAAAAAAAAAAAA","color":"#FF8FAB","url":"https://bouncer.semistrict.com/avatar/v1/critter/circle/ff8fab.ffd166.06d6a0/AAAAAAAAAAAAAAAAAAAAAA.svg","extra":"stripped"}"##;
        let sanitized = sanitize_viewer_avatar(raw).expect("valid avatar");
        assert_eq!(sanitized["style"], "critter");
        assert_eq!(sanitized["color"], "#ff8fab");
        assert!(sanitized.get("extra").is_none());

        assert!(sanitize_viewer_avatar(r##"{"style":"evil","shape":"circle","palette":["#111111","#222222"],"seed":"abc"}"##).is_none());
        assert!(sanitize_viewer_avatar(r##"{"style":"critter","shape":"circle","palette":["#111111"],"seed":"abc"}"##).is_none());

        let hub = MultiplayerHub::new();
        let (tx, _rx) = mpsc::channel(16);
        let joined = hub.join_with_avatar(tx, false, None, Some("Ramon"), Some(sanitized.clone()));
        let ident = hub.peer_identity(joined.peer_id).unwrap();
        assert_eq!(ident.color, 0xffff_8fab);
        assert_eq!(ident.avatar, Some(sanitized.clone()));
        let map = hub.peer_avatars_for_tab(1);
        assert_eq!(map.get(&joined.peer_id), Some(&sanitized));
    }

    #[test]
    fn session_policy_ask_conflicts_for_same_user_different_device_and_allows_reload() {
        let hub = MultiplayerHub::new();
        let (tx1, _rx1) = mpsc::channel(16);
        let p1 = hub
            .join_with_policy(
                tx1,
                false,
                None,
                Some("Ramon"),
                None,
                Some("viewer-device-1".into()),
                Some("usr_ramon".into()),
                SessionJoinMode::Ask,
                None,
            )
            .expect("first device connects solo");
        hub.set_viewport(p1.peer_id, 1440.0, 900.0, 2.0, Some(1));

        // Second device of same user under Ask -> SessionConflict with viewport info.
        let (tx2, _rx2) = mpsc::channel(16);
        let conflict = hub
            .join_with_policy(
                tx2,
                false,
                None,
                Some("Ramon"),
                None,
                Some("viewer-device-2".into()),
                Some("usr_ramon".into()),
                SessionJoinMode::Ask,
                None,
            )
            .err()
            .expect("expected conflict for second device");
        assert_eq!(conflict.other_count, 1);
        assert_eq!(conflict.other_viewport, Some((1440, 900)));
        assert_eq!(
            conflict.close_reason(),
            "browsish:session-conflict;count=1;vp=1440x900"
        );

        // Same tab reload (same viewer_id) replaces cleanly without conflict.
        let (tx1_reload, _rx1_reload) = mpsc::channel(16);
        let mut p1_evict = p1.evict_rx;
        let p1_new = hub
            .join_with_policy(
                tx1_reload,
                false,
                None,
                Some("Ramon"),
                None,
                Some("viewer-device-1".into()),
                Some("usr_ramon".into()),
                SessionJoinMode::Ask,
                None,
            )
            .expect("same-tab reload replaces cleanly");
        assert_eq!(p1_evict.try_recv(), Ok(EvictReason::Replaced));
        assert_eq!(hub.active_seat_count(), 1);
        assert_eq!(p1_new.seat, Some(0));
    }

    #[test]
    fn session_policy_takeover_evicts_other_device_resets_scroll_and_keeps_tab_link_guest() {
        let hub = MultiplayerHub::new();
        let (tx1, _rx1) = mpsc::channel(16);
        let (tx_guest, _rx_guest) = mpsc::channel(16);
        let (tx_other_user, _rx_other_user) = mpsc::channel(16);

        let p1 = hub
            .join_with_policy(
                tx1,
                false,
                None,
                Some("Ramon"),
                None,
                Some("viewer-laptop-1".into()),
                Some("usr_ramon".into()),
                SessionJoinMode::Ask,
                None,
            )
            .expect("laptop joins");
        hub.set_viewport(p1.peer_id, 1440.0, 900.0, 2.0, Some(1));

        // Tab-link guest on tab 2 and another signed-in user should not be evicted by Ramon's takeover.
        let _guest = hub.join(tx_guest, false, Some(2), Some("Guest"));
        let other_user = hub
            .join_with_policy(
                tx_other_user,
                false,
                None,
                Some("Alice"),
                None,
                Some("viewer-alice-1".into()),
                Some("usr_alice".into()),
                SessionJoinMode::Ask,
                None,
            )
            .expect("different user never conflicts");

        // Takeover from Ramon's phone evicts laptop with TakenOver and leaves Guest + Alice intact.
        let (tx2, _rx2) = mpsc::channel(16);
        let mut p1_evict = p1.evict_rx;
        let mut alice_evict = other_user.evict_rx;
        let p2 = hub
            .join_with_policy(
                tx2,
                false,
                None,
                Some("Ramon"),
                None,
                Some("viewer-phone-2".into()),
                Some("usr_ramon".into()),
                SessionJoinMode::Takeover,
                None,
            )
            .expect("takeover succeeds");
        assert_eq!(p1_evict.try_recv(), Ok(EvictReason::TakenOver));
        assert!(alice_evict.try_recv().is_err());

        // Phone gets solo native viewport on tab 1 without laptop's 1440x900 envelope.
        let env = hub.set_viewport(p2.peer_id, 390.0, 844.0, 3.0, Some(1));
        assert_eq!(env, (390.0, 844.0, 3.0));

        // Evicted laptop's teardown leave() is a no-op and does not disturb phone.
        let left = hub.leave(p1.peer_id, Some(1));
        assert!(!left.was_seated);
        assert_eq!(hub.envelope_viewport(Some(1)), (390.0, 844.0, 3.0));
    }

    #[test]
    fn hundreds_of_read_only_viewers_get_independent_scroll_and_exact_self_peer_id() {
        let hub = MultiplayerHub::new();
        let (owner_tx, mut owner_rx) = mpsc::channel(64);
        let owner = hub.join(owner_tx, false, None, Some("Owner"));
        assert_eq!(owner.seat, Some(0));
        hub.set_viewport(owner.peer_id, 1280.0, 800.0, 1.0, Some(1));
        hub.observe_scene_metrics(1, 800.0, 3200.0);

        let mut ro_rxs = Vec::new();
        let mut ro_ids = Vec::new();
        for i in 0..250 {
            let (tx, rx) = mpsc::channel(16);
            let j = hub.join(tx, true, Some(1), Some(&format!("Viewer {i}")));
            assert_eq!(j.seat, None);
            assert!(!hub.can_control(j.peer_id));
            ro_ids.push(j.peer_id);
            ro_rxs.push(rx);
        }

        // Only 1 seated interactive peer, 251 total peers on tab 1.
        assert_eq!(hub.active_seat_count(), 1);
        let last_ro_id = *ro_ids.last().unwrap();
        let last_msg = drain_latest(ro_rxs.last_mut().unwrap()).unwrap();
        match last_msg {
            ServerMessage::MultiplayerState {
                self_peer_id,
                max_seats,
                peers,
                ..
            } => {
                assert_eq!(self_peer_id, last_ro_id);
                assert_eq!(max_seats, 4);
                assert_eq!(peers.len(), 251);
            }
            other => panic!("unexpected {other:?}"),
        }

        // Read-only viewer can scroll independently and extend Chrome's virtual height
        // without changing base width/DPR.
        let env = hub
            .set_scroll(ro_ids[100], 900.0, Some(1))
            .expect("read-only scroll should extend virtual viewport height");
        assert_eq!(env.0, 1280.0);
        assert!(env.1 > 800.0 && env.1 <= 3200.0);
        assert_eq!(env.2, 1.0);

        // Read-only pointer moves are ignored without broadcasting.
        let _ = drain_latest(&mut owner_rx);
        hub.update_pointer(ro_ids[0], PointerKind::Move, 0, 100.0, 100.0);
        assert!(drain_latest(&mut owner_rx).is_none());
    }
}
