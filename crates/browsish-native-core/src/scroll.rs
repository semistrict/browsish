use std::collections::HashMap;
use std::time::Instant;

use bvs_proto::{OverscrollBehavior, Rect, ScrollInput, ScrollNode, StickyConstraint};

/// Offset changes smaller than this (px) are float noise, not movement.
const SCROLL_EPSILON: f32 = 1e-3;

/// Whether the browser says `node` scrolls a viewport (inner or outer).
fn is_viewport(node: &ScrollNode) -> bool {
    node.input
        .is_some_and(|i| i.inner_viewport || i.outer_viewport)
}

/// Whether a wheel event `node` cannot take goes on to its parent: not when its
/// `overscroll-behavior` is contain or none on an axis the event moves along (cc's
/// `CanPropagate`). Chromium then latches the event to `node`, which does not move.
fn passes_on(node: &ScrollNode, delta_x: f32, delta_y: f32) -> bool {
    node.input.is_none_or(|i| {
        (delta_x == 0.0 || i.overscroll_x == OverscrollBehavior::Auto)
            && (delta_y == 0.0 || i.overscroll_y == OverscrollBehavior::Auto)
    })
}

/// One scroller standing at another offset than its predicted one.
#[derive(Debug, Clone, Copy)]
pub struct ScrollAt {
    pub scroll_id: u32,
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone)]
struct ScrollState {
    node: ScrollNode,
    predicted_x: f32,
    predicted_y: f32,
    last_local_seq: u64,
    last_ack_seq: u64,
    last_local_at: Option<Instant>,
    /// Packets sent that moved it and that no scene has acknowledged, oldest first.
    sent: Vec<SentScroll>,
    /// Scenes in a row that found Chromium well off where it should be (`follow_server`).
    off_scenes: u8,
    /// Latest packet sequence checked by `follow_server` so duplicate acks never double-count.
    last_checked_ack_seq: Option<u64>,
    /// Chromium's scroll offset at `last_checked_ack_seq` to detect forward catch-up progress.
    last_checked_server_x: Option<f32>,
    last_checked_server_y: Option<f32>,
    /// Chromium went its own way during this gesture: until the gesture ends, the scroller
    /// stands where Chromium's scenes put it, and local scrolls do not move it.
    following: bool,
}

/// A packet sent that moved a scroller: where that should leave it, and how far it moved it.
#[derive(Debug, Clone, Copy)]
struct SentScroll {
    seq: u64,
    x: f32,
    y: f32,
    delta_x: f32,
    delta_y: f32,
}

/// How far (px) Chromium may stand from where an acknowledged packet should have left a
/// scroller before the viewer believes Chromium did not follow it, at the least; and as a
/// multiple of that packet's own movement, which a scene drawn as the packet landed may not show.
const OFF_COURSE_MIN_PX: f32 = 48.0;
const OFF_COURSE_PACKETS: f32 = 2.0;
/// Scenes in a row that must find Chromium off course before the viewer follows it.
const OFF_COURSE_SCENES: u8 = 2;

/// Client-side 120fps scroll predictor with server ack reconciliation.
/// Mirrors `client/src/renderer/scroll.ts` so cached SkPictures scroll at 0ms RTT
/// and reconcile cleanly once the server acknowledges the input sequence.
#[derive(Debug, Default)]
pub struct ScrollPredictor {
    order: Vec<u32>,
    states: HashMap<u32, ScrollState>,
}

impl ScrollPredictor {
    pub fn reset(&mut self) {
        self.order.clear();
        self.states.clear();
    }

    /// Serializes the predictor state in the exact `ScrollPredictorState` JSON shape
    /// expected by `client/src/replay/replayer.ts` (with `{"$n": "..."}` bigint tags).
    pub fn capture_state_json(&self, recorder_epoch: Instant) -> serde_json::Value {
        let overscroll_str = |o: OverscrollBehavior| match o {
            OverscrollBehavior::Auto => "auto",
            OverscrollBehavior::Contain => "contain",
            OverscrollBehavior::None => "none",
        };
        let mut items = Vec::with_capacity(self.order.len());
        for &id in &self.order {
            let Some(st) = self.states.get(&id) else {
                continue;
            };
            let n = st.node;
            let mut node_obj = serde_json::json!({
                "scrollId": n.scroll_id,
                "parentScrollId": n.parent_scroll_id,
                "viewportRect": [
                    n.viewport_rect.left,
                    n.viewport_rect.top,
                    n.viewport_rect.right,
                    n.viewport_rect.bottom
                ],
                "contentW": n.content_w,
                "contentH": n.content_h,
                "scrollX": n.scroll_x,
                "scrollY": n.scroll_y,
            });
            if let Some(inp) = n.input {
                node_obj["input"] = serde_json::json!({
                    "userScrollableX": inp.user_scrollable_x,
                    "userScrollableY": inp.user_scrollable_y,
                    "innerViewport": inp.inner_viewport,
                    "outerViewport": inp.outer_viewport,
                    "overscrollX": overscroll_str(inp.overscroll_x),
                    "overscrollY": overscroll_str(inp.overscroll_y),
                });
            }
            let last_local_ms = st
                .last_local_at
                .map(|t| t.saturating_duration_since(recorder_epoch).as_secs_f64() * 1000.0)
                .unwrap_or(0.0);
            let sent: Vec<serde_json::Value> = st
                .sent
                .iter()
                .map(|s| {
                    serde_json::json!({
                        "seq": { "$n": s.seq.to_string() },
                        "x": s.x,
                        "y": s.y,
                        "deltaX": s.delta_x,
                        "deltaY": s.delta_y,
                    })
                })
                .collect();
            items.push(serde_json::json!({
                "node": node_obj,
                "predictedX": st.predicted_x,
                "predictedY": st.predicted_y,
                "lastLocalSeq": { "$n": st.last_local_seq.to_string() },
                "lastAckSeq": { "$n": st.last_ack_seq.to_string() },
                "lastLocalTimeMs": last_local_ms,
                "sent": sent,
                "offScenes": st.off_scenes,
                "following": st.following,
            }));
        }
        serde_json::Value::Array(items)
    }

    pub fn sync_from_server(&mut self, nodes: &[ScrollNode], ack_input_seq: u64, now: Instant) {
        let mut active = Vec::with_capacity(nodes.len());
        for &node in nodes {
            active.push(node.scroll_id);
            if let Some(existing) = self.states.get_mut(&node.scroll_id) {
                let prev_node_x = existing.node.scroll_x;
                let prev_node_y = existing.node.scroll_y;
                existing.node = node;
                if ack_input_seq > existing.last_ack_seq {
                    existing.last_ack_seq = ack_input_seq;
                }
                let quiet = existing
                    .last_local_at
                    .is_none_or(|t| now.saturating_duration_since(t).as_millis() >= 120);
                if ack_input_seq >= existing.last_local_seq && quiet {
                    existing.predicted_x = node.scroll_x;
                    existing.predicted_y = node.scroll_y;
                    existing.sent.clear();
                    existing.off_scenes = 0;
                    existing.last_checked_ack_seq = None;
                    existing.last_checked_server_x = None;
                    existing.last_checked_server_y = None;
                    existing.following = false;
                } else if existing.following {
                    existing.predicted_x = node.scroll_x;
                    existing.predicted_y = node.scroll_y;
                } else {
                    Self::follow_server(existing, ack_input_seq, prev_node_x, prev_node_y);
                }
            } else {
                self.states.insert(
                    node.scroll_id,
                    ScrollState {
                        node,
                        predicted_x: node.scroll_x,
                        predicted_y: node.scroll_y,
                        last_local_seq: 0,
                        last_ack_seq: ack_input_seq,
                        last_local_at: None,
                        sent: Vec::new(),
                        off_scenes: 0,
                        last_checked_ack_seq: None,
                        last_checked_server_x: None,
                        last_checked_server_y: None,
                        following: false,
                    },
                );
            }
        }
        self.states.retain(|id, _| active.contains(id));
        self.order = active;
    }

    pub fn reconcile_if_quiet(&mut self, now: Instant) -> bool {
        let mut adjusted = false;
        for st in self.states.values_mut() {
            let quiet = st
                .last_local_at
                .is_none_or(|t| now.saturating_duration_since(t).as_millis() >= 120);
            if st.last_ack_seq < st.last_local_seq || !quiet {
                continue;
            }
            // The gesture is over: the next one predicts afresh.
            st.following = false;
            st.off_scenes = 0;
            st.last_checked_ack_seq = None;
            st.last_checked_server_x = None;
            st.last_checked_server_y = None;
            if st.predicted_x != st.node.scroll_x || st.predicted_y != st.node.scroll_y {
                st.predicted_x = st.node.scroll_x;
                st.predicted_y = st.node.scroll_y;
                adjusted = true;
            }
        }
        adjusted
    }

    pub fn hit_test(&self, x: f32, y: f32) -> Option<u32> {
        let mut matched = None;
        for &id in &self.order {
            if let Some(vp) = self.get_clipped_screen_viewport_rect(id)
                && vp.contains(x, y)
            {
                matched = Some(id);
            }
        }
        matched
    }

    /// The scroller Chromium moves with a wheel event of `(delta_x, delta_y)` over `start_id`,
    /// if any (cc's `InputHandler::FindNodeToLatch`). DevTools delivers each wheel event as a
    /// gesture of its own, so Chromium chooses afresh for every one: from the scroller under the
    /// pointer outwards, the first that can move by the delta on either axis, stopping at the
    /// viewport. Only that scroller moves; what it cannot take is dropped, not passed outwards.
    /// Mirrors `ScrollPredictor.latchFor` in client/src/renderer/scroll.ts.
    ///
    /// `at` stands one scroller at another offset: where it stood when a packet of deltas began.
    pub fn latch_for(
        &self,
        start_id: u32,
        delta_x: f32,
        delta_y: f32,
        at: Option<ScrollAt>,
    ) -> Option<u32> {
        let viewport = self.viewport_id();
        let mut cur = self.states.get(&start_id);
        for _ in 0..32 {
            let st = cur?;
            let id = st.node.scroll_id;
            if is_viewport(&st.node) {
                return viewport.or(Some(id));
            }
            if Some(id) == viewport
                || Self::can_consume(st, delta_x, delta_y, at)
                || !passes_on(&st.node, delta_x, delta_y)
            {
                return Some(id);
            }
            let parent = st.node.parent_scroll_id;
            cur = if parent != 0 && parent != id {
                self.states.get(&parent)
            } else if Some(id) != viewport {
                viewport.and_then(|v| self.states.get(&v))
            } else {
                None
            };
        }
        None
    }

    /// Scrolls one scroller by `(delta_x, delta_y)`, clamped to its range on the axes it
    /// scrolls, and nothing else: the latched scroller of `latch_for` (cc's
    /// `ScrollLatchedScroller`). Returns its offset and whether it moved.
    pub fn scroll_by(
        &mut self,
        scroll_id: u32,
        delta_x: f32,
        delta_y: f32,
        seq: u64,
        now: Instant,
    ) -> (f32, f32, bool) {
        let Some(st) = self.states.get_mut(&scroll_id) else {
            return (0.0, 0.0, false);
        };
        if st.following {
            // Chromium leads this gesture: the scroll goes to it, and its scenes show what it did.
            st.last_local_seq = seq;
            st.last_local_at = Some(now);
            return (st.predicted_x, st.predicted_y, false);
        }
        let (x, y) = Self::offset_after(st, st.predicted_x, st.predicted_y, delta_x, delta_y);
        let changed =
            (x - st.predicted_x).abs() > SCROLL_EPSILON || (y - st.predicted_y).abs() > SCROLL_EPSILON;
        if changed {
            st.predicted_x = x;
            st.predicted_y = y;
            st.last_local_seq = seq;
            st.last_local_at = Some(now);
        }
        (st.predicted_x, st.predicted_y, changed)
    }

    /// Scrolls what Chromium scrolls with one wheel event of `(delta_x, delta_y)` over
    /// `start_id`: `latch_for`, then `scroll_by`. For callers that send each delta as an event
    /// of its own; packets of several go through [`ScrollWire`].
    pub fn wheel(
        &mut self,
        start_id: u32,
        delta_x: f32,
        delta_y: f32,
        seq: u64,
        now: Instant,
    ) -> (f32, f32, bool) {
        match self.latch_for(start_id, delta_x, delta_y, None) {
            Some(id) => self.scroll_by(id, delta_x, delta_y, seq, now),
            None => (0.0, 0.0, false),
        }
    }

    /// Mid-gesture, notices when Chromium does not scroll a scroller as the viewer does (the
    /// page cancels the wheel, snaps, or scrolls itself) and from then on, until the gesture
    /// ends, shows the scroller where Chromium has it. Mirrors `followServer` in
    /// client/src/renderer/scroll.ts.
    fn follow_server(
        st: &mut ScrollState,
        ack_input_seq: u64,
        prev_node_x: f32,
        prev_node_y: f32,
    ) {
        let mut acked = None;
        while st.sent.first().is_some_and(|p| p.seq <= ack_input_seq) {
            acked = Some(st.sent.remove(0));
        }
        let Some(acked) = acked else {
            return;
        };
        if st.last_checked_ack_seq.is_some_and(|prev| acked.seq <= prev) {
            st.sent.insert(0, acked);
            return;
        }
        let prev_x = st.last_checked_server_x.unwrap_or(prev_node_x);
        let prev_y = st.last_checked_server_y.unwrap_or(prev_node_y);
        st.last_checked_ack_seq = Some(acked.seq);
        st.last_checked_server_x = Some(st.node.scroll_x);
        st.last_checked_server_y = Some(st.node.scroll_y);

        let gap_x = acked.x - st.node.scroll_x;
        let gap_y = acked.y - st.node.scroll_y;
        let off = |gap: f32, delta: f32| {
            gap.abs() > OFF_COURSE_MIN_PX.max(OFF_COURSE_PACKETS * delta.abs())
        };
        let advancing_x = (st.node.scroll_x - prev_x) * gap_x > 0.5;
        let advancing_y = (st.node.scroll_y - prev_y) * gap_y > 0.5;
        let stalled_x = off(gap_x, acked.delta_x) && !advancing_x;
        let stalled_y = off(gap_y, acked.delta_y) && !advancing_y;
        if !stalled_x && !stalled_y {
            st.off_scenes = 0;
            st.sent.insert(0, acked);
            return;
        }
        st.off_scenes += 1;
        if st.off_scenes < OFF_COURSE_SCENES {
            st.sent.insert(0, acked);
            return;
        }
        st.off_scenes = 0;
        st.last_checked_ack_seq = None;
        st.last_checked_server_x = None;
        st.last_checked_server_y = None;
        st.following = true;
        st.sent.clear();
        st.predicted_x = st.node.scroll_x;
        st.predicted_y = st.node.scroll_y;
    }

    /// A packet that moves `scroll_id` left: it should leave it at `(x, y)`.
    fn note_sent(&mut self, scroll_id: u32, sent: SentScroll) {
        let Some(st) = self.states.get_mut(&scroll_id) else {
            return;
        };
        if st.following {
            return;
        }
        st.sent.push(sent);
        if st.sent.len() > 64 {
            st.sent.remove(0);
        }
    }

    /// Whether `st` would move by `(delta_x, delta_y)` on either axis (cc's `CanConsumeDelta`).
    fn can_consume(st: &ScrollState, delta_x: f32, delta_y: f32, at: Option<ScrollAt>) -> bool {
        if delta_x == 0.0 && delta_y == 0.0 {
            return true;
        }
        let (from_x, from_y) = match at {
            Some(at) if at.scroll_id == st.node.scroll_id => (at.x, at.y),
            _ => (st.predicted_x, st.predicted_y),
        };
        let (x, y) = Self::offset_after(st, from_x, from_y, delta_x, delta_y);
        (x - from_x).abs() > SCROLL_EPSILON || (y - from_y).abs() > SCROLL_EPSILON
    }

    /// Where `st` stands after scrolling by the delta from `(x, y)`: held to its scroll range,
    /// and unmoved on an axis it does not scroll.
    fn offset_after(st: &ScrollState, x: f32, y: f32, delta_x: f32, delta_y: f32) -> (f32, f32) {
        let max_x = (st.node.content_w - st.node.viewport_rect.width()).max(0.0);
        let max_y = (st.node.content_h - st.node.viewport_rect.height()).max(0.0);
        // Without the browser's word, a scroller scrolls on each axis it overflows.
        let input = st.node.input;
        let scrolls_x = input.is_none_or(|i| i.user_scrollable_x) && max_x > SCROLL_EPSILON;
        let scrolls_y = input.is_none_or(|i| i.user_scrollable_y) && max_y > SCROLL_EPSILON;
        let along = |from: f32, delta: f32, max: f32, scrolls: bool| {
            if scrolls {
                (from + delta).clamp(0.0, max)
            } else {
                from
            }
        };
        (
            along(x, delta_x, max_x, scrolls_x),
            along(y, delta_y, max_y, scrolls_y),
        )
    }

    /// The viewport's scroller, which ends every walk: the document's own (outer viewport)
    /// when the browser says which that is, else the pinch-zoom (inner) viewport; from older
    /// browsers, the largest top-level scroller that fills the view from its corner. None when
    /// the document does not scroll.
    fn viewport_id(&self) -> Option<u32> {
        let told = |want: fn(&ScrollInput) -> bool| {
            self.order.iter().copied().find(|id| {
                self.states
                    .get(id)
                    .and_then(|st| st.node.input)
                    .is_some_and(|i| want(&i))
            })
        };
        if self.states.values().any(|st| st.node.input.is_some()) {
            return told(|i| i.outer_viewport).or_else(|| told(|i| i.inner_viewport));
        }
        let mut best: Option<(u32, f32)> = None;
        for &id in &self.order {
            let Some(st) = self.states.get(&id) else {
                continue;
            };
            let r = st.node.viewport_rect;
            if st.node.parent_scroll_id != 0 || r.left != 0.0 || r.top != 0.0 {
                continue;
            }
            let area = r.width().max(0.0) * r.height().max(0.0);
            if best.is_none_or(|(_, a)| area > a) {
                best = Some((id, area));
            }
        }
        best.map(|(id, _)| id)
    }

    pub fn get_offset(&self, scroll_id: u32) -> (f32, f32) {
        self.states
            .get(&scroll_id)
            .map_or((0.0, 0.0), |st| (st.predicted_x, st.predicted_y))
    }

    /// Cumulative predicted scroll offset summing `scroll_id` and all of its ancestors.
    pub fn get_cumulative_offset(&self, scroll_id: u32) -> (f32, f32) {
        let mut sx = 0.0f32;
        let mut sy = 0.0f32;
        let mut cur = scroll_id;
        let mut depth = 0usize;
        while cur != 0 && depth < 16 {
            depth += 1;
            let Some(st) = self.states.get(&cur) else {
                break;
            };
            sx += st.predicted_x;
            sy += st.predicted_y;
            let parent = st.node.parent_scroll_id;
            if parent == cur {
                break;
            }
            cur = parent;
        }
        (sx, sy)
    }

    /// Returns a scroll container's current screen-space viewport rect by subtracting its
    /// ancestor chain's cumulative predicted scroll offset from `node.viewport_rect`.
    pub fn get_screen_viewport_rect(&self, scroll_id: u32) -> Option<Rect> {
        let st = self.states.get(&scroll_id)?;
        let (px, py) = if st.node.parent_scroll_id != 0 {
            self.get_cumulative_offset(st.node.parent_scroll_id)
        } else {
            (0.0, 0.0)
        };
        let r = st.node.viewport_rect;
        Some(Rect::new(r.left - px, r.top - py, r.right - px, r.bottom - py))
    }

    /// Returns a scroll container's visible screen-space viewport rect intersected with every
    /// ancestor `ScrollNode`'s screen-space viewport rect (returns `None` if fully clipped out).
    pub fn get_clipped_screen_viewport_rect(&self, scroll_id: u32) -> Option<Rect> {
        let mut rect = self.get_screen_viewport_rect(scroll_id)?;
        let mut cur = self.states.get(&scroll_id)?.node.parent_scroll_id;
        let mut depth = 0usize;
        while cur != 0 && depth < 16 {
            depth += 1;
            let Some(anc) = self.get_screen_viewport_rect(cur) else {
                break;
            };
            rect = Rect::new(
                rect.left.max(anc.left),
                rect.top.max(anc.top),
                rect.right.min(anc.right),
                rect.bottom.min(anc.bottom),
            );
            if rect.right <= rect.left || rect.bottom <= rect.top {
                return None;
            }
            let Some(st) = self.states.get(&cur) else {
                break;
            };
            let parent = st.node.parent_scroll_id;
            if parent == cur {
                break;
            }
            cur = parent;
        }
        if rect.right <= rect.left || rect.bottom <= rect.top {
            None
        } else {
            Some(rect)
        }
    }

    /// Evaluates a layer's client-side `position: sticky` offset at its scroll container's
    /// current predicted scroll position.
    pub fn sticky_offset(&self, sticky: StickyConstraint) -> (f32, f32) {
        let (px, py) = self.get_offset(sticky.scroll_id);
        let sx = if sticky.end_x > sticky.start_x {
            (px - sticky.start_x).clamp(0.0, sticky.end_x - sticky.start_x)
        } else {
            0.0
        };
        let sy = if sticky.end_y > sticky.start_y {
            (py - sticky.start_y).clamp(0.0, sticky.end_y - sticky.start_y)
        } else {
            0.0
        };
        (sx, sy)
    }

    pub fn get_node(&self, scroll_id: u32) -> Option<&ScrollNode> {
        self.states.get(&scroll_id).map(|st| &st.node)
    }

    fn document_scroll_state(&self) -> Option<&ScrollState> {
        let mut best: Option<(&ScrollState, f32)> = None;
        for st in self.states.values() {
            let area = st.node.viewport_rect.width().max(0.0) * st.node.viewport_rect.height().max(0.0);
            let is_root = st.node.parent_scroll_id == 0;
            let replace = match best {
                None => true,
                Some((prev, prev_area)) => {
                    let prev_root = prev.node.parent_scroll_id == 0;
                    (is_root && !prev_root) || (is_root == prev_root && area > prev_area)
                }
            };
            if replace {
                best = Some((st, area));
            }
        }
        best.map(|(st, _)| st)
    }

    pub fn document_scroll_offsets(&self) -> (f32, f32) {
        self.document_scroll_state()
            .map_or((0.0, 0.0), |st| (st.predicted_x, st.predicted_y))
    }

    pub fn document_content_height(&self) -> f32 {
        self.document_scroll_state()
            .map_or(0.0, |st| {
                if st.node.content_h.is_finite() {
                    st.node.content_h.max(0.0)
                } else {
                    0.0
                }
            })
    }

    pub fn document_server_scroll_offsets(&self) -> (f32, f32) {
        self.document_scroll_state()
            .map_or((0.0, 0.0), |st| (st.node.scroll_x, st.node.scroll_y))
    }
}

/// A packet of wheel deltas on its way to the browser, where it arrives as one wheel event.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScrollPacket {
    /// The last input it carries; the browser acknowledges that.
    pub seq: u64,
    /// The scroller under the pointer.
    pub scroll_id: u32,
    /// The scroller Chromium moves with it (`ScrollPredictor::latch_for`); 0 when none.
    pub latch_id: u32,
    pub x: f32,
    pub y: f32,
    pub delta_x: f32,
    pub delta_y: f32,
    /// Where the latched scroller stands here after it.
    pub pred_x: f32,
    pub pred_y: f32,
    /// Where the latched scroller stood when the packet began.
    base_x: f32,
    base_y: f32,
}

/// Scrolls locally at once and sends the browser the same scrolls, coalesced into ~30Hz
/// packets. Chromium picks the scroller for each packet from the packet's summed delta, so each
/// local delta goes to the scroller its packet will move, and a delta that would change that
/// choice starts a packet of its own. Mirrors `ScrollWire` in client/src/renderer/scroll.ts.
#[derive(Debug)]
pub struct ScrollWire {
    pending: Option<ScrollPacket>,
    last_flush: Option<Instant>,
    interval_ms: u128,
}

impl ScrollWire {
    pub fn new(interval_ms: u128) -> Self {
        Self {
            pending: None,
            last_flush: None,
            interval_ms,
        }
    }

    /// A wheel delta at `(x, y)` over the scroller `scroll_id` (`ScrollPredictor::hit_test`):
    /// scrolls what Chromium will scroll with it and queues it, handing `send` any packet due.
    /// Returns whether anything moved here.
    #[allow(clippy::too_many_arguments)]
    pub fn wheel(
        &mut self,
        predictor: &mut ScrollPredictor,
        scroll_id: u32,
        x: f32,
        y: f32,
        delta_x: f32,
        delta_y: f32,
        seq: u64,
        now: Instant,
        send: &mut dyn FnMut(ScrollPacket),
    ) -> bool {
        if let Some(packet) = self.pending
            && !Self::joins(predictor, &packet, scroll_id, delta_x, delta_y)
        {
            self.flush(predictor, now, send);
        }
        let packet = self.pending.get_or_insert_with(|| {
            let latch_id = predictor
                .latch_for(scroll_id, delta_x, delta_y, None)
                .unwrap_or(0);
            let (base_x, base_y) = predictor.get_offset(latch_id);
            ScrollPacket {
                seq,
                scroll_id,
                latch_id,
                x,
                y,
                delta_x: 0.0,
                delta_y: 0.0,
                pred_x: base_x,
                pred_y: base_y,
                base_x,
                base_y,
            }
        });
        let mut changed = false;
        if packet.latch_id != 0 {
            let (px, py, moved) = predictor.scroll_by(packet.latch_id, delta_x, delta_y, seq, now);
            packet.pred_x = px;
            packet.pred_y = py;
            changed = moved;
        }
        packet.seq = seq;
        packet.x = x;
        packet.y = y;
        packet.delta_x += delta_x;
        packet.delta_y += delta_y;
        self.tick(predictor, now, send);
        changed
    }

    /// Sends the packet being built once a packet interval has passed since the last.
    pub fn tick(
        &mut self,
        predictor: &mut ScrollPredictor,
        now: Instant,
        send: &mut dyn FnMut(ScrollPacket),
    ) {
        let due = self
            .last_flush
            .is_none_or(|t| now.saturating_duration_since(t).as_millis() >= self.interval_ms);
        if self.pending.is_some() && due {
            self.flush(predictor, now, send);
        }
    }

    /// Drops what has not been sent: the tab it was for is gone.
    pub fn reset(&mut self) {
        self.pending = None;
    }

    pub fn capture_state_json(&self, recorder_epoch: Instant) -> serde_json::Value {
        let pending = self.pending.map(|p| {
            serde_json::json!({
                "seq": { "$n": p.seq.to_string() },
                "scrollId": p.scroll_id,
                "latchId": p.latch_id,
                "x": p.x,
                "y": p.y,
                "deltaX": p.delta_x,
                "deltaY": p.delta_y,
                "predX": p.pred_x,
                "predY": p.pred_y,
                "baseX": p.base_x,
                "baseY": p.base_y,
            })
        });
        let last_flush_ms = self
            .last_flush
            .map(|t| t.saturating_duration_since(recorder_epoch).as_secs_f64() * 1000.0)
            .unwrap_or(-1e15);
        serde_json::json!({
            "pending": pending,
            "lastFlushMs": last_flush_ms,
        })
    }

    /// Whether a delta can ride in `packet`: it is over the same scroller, and Chromium, handed
    /// the packet's sum with it from where the packet began, still moves the scroller it moves.
    fn joins(
        predictor: &ScrollPredictor,
        packet: &ScrollPacket,
        scroll_id: u32,
        delta_x: f32,
        delta_y: f32,
    ) -> bool {
        if packet.scroll_id != scroll_id {
            return false;
        }
        let at = ScrollAt {
            scroll_id: packet.latch_id,
            x: packet.base_x,
            y: packet.base_y,
        };
        let latch_id = predictor
            .latch_for(
                scroll_id,
                packet.delta_x + delta_x,
                packet.delta_y + delta_y,
                Some(at),
            )
            .unwrap_or(0);
        latch_id == packet.latch_id
    }

    fn flush(
        &mut self,
        predictor: &mut ScrollPredictor,
        now: Instant,
        send: &mut dyn FnMut(ScrollPacket),
    ) {
        if let Some(packet) = self.pending.take() {
            self.last_flush = Some(now);
            if packet.latch_id != 0 {
                predictor.note_sent(
                    packet.latch_id,
                    SentScroll {
                        seq: packet.seq,
                        x: packet.pred_x,
                        y: packet.pred_y,
                        delta_x: packet.delta_x,
                        delta_y: packet.delta_y,
                    },
                );
            }
            send(packet);
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SceneFit {
    pub scale: f32,
    pub offset_x: f32,
    pub offset_y: f32,
    pub letterboxed: bool,
}

impl SceneFit {
    pub fn compute(view_w: f32, view_h: f32, scene_w: f32, scene_h: f32) -> Self {
        if view_w <= 0.0 || view_h <= 0.0 || scene_w <= 0.0 || scene_h <= 0.0 {
            return Self {
                scale: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
                letterboxed: false,
            };
        }
        let close = (view_w - scene_w).abs() <= 2.0 && (view_h - scene_h).abs() <= 2.0;
        if close {
            return Self {
                scale: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
                letterboxed: false,
            };
        }
        let sx = view_w / scene_w;
        let sy = view_h / scene_h;
        let scale = sx.min(sy);
        let draw_w = scene_w * scale;
        let draw_h = scene_h * scale;
        let offset_x = ((view_w - draw_w) * 0.5).max(0.0);
        let offset_y = ((view_h - draw_h) * 0.5).max(0.0);
        Self {
            scale,
            offset_x,
            offset_y,
            letterboxed: (scale - 1.0).abs() > 0.002 || offset_x > 1.0 || offset_y > 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ViewZoom {
    pub scale: f32,
    pub pan_x: f32,
    pub pan_y: f32,
}

impl Default for ViewZoom {
    fn default() -> Self {
        Self {
            scale: 1.0,
            pan_x: 0.0,
            pan_y: 0.0,
        }
    }
}

impl ViewZoom {
    pub fn is_zoomed(&self) -> bool {
        (self.scale - 1.0).abs() > 0.005 || self.pan_x.abs() > 0.5 || self.pan_y.abs() > 0.5
    }

    pub fn reset(&mut self) {
        self.scale = 1.0;
        self.pan_x = 0.0;
        self.pan_y = 0.0;
    }

    pub fn zoom_at(&mut self, factor: f32, origin_x: f32, origin_y: f32, view_w: f32, view_h: f32) {
        let old = self.scale;
        let next = (old * factor).clamp(0.5, 5.0);
        if (next - 1.0).abs() < 0.02 {
            self.reset();
            return;
        }
        let ratio = next / old;
        self.pan_x = origin_x - (origin_x - self.pan_x) * ratio;
        self.pan_y = origin_y - (origin_y - self.pan_y) * ratio;
        self.scale = next;
        self.clamp_pan(view_w, view_h);
    }

    pub fn clamp_pan(&mut self, view_w: f32, view_h: f32) {
        if self.scale <= 1.0 {
            self.pan_x = (view_w * (1.0 - self.scale)) * 0.5;
            self.pan_y = (view_h * (1.0 - self.scale)) * 0.5;
        } else {
            let min_x = view_w * (1.0 - self.scale);
            let min_y = view_h * (1.0 - self.scale);
            self.pan_x = self.pan_x.clamp(min_x, 0.0);
            self.pan_y = self.pan_y.clamp(min_y, 0.0);
        }
    }

    pub fn view_to_scene(&self, fit: SceneFit, vx: f32, vy: f32) -> (f32, f32) {
        let ux = (vx - self.pan_x) / self.scale;
        let uy = (vy - self.pan_y) / self.scale;
        let s = if fit.scale > 0.0 { fit.scale } else { 1.0 };
        ((ux - fit.offset_x) / s, (uy - fit.offset_y) / s)
    }
}

/// Exponential-friction inertial scroll physics matching `client/src/renderer/touch.ts`
/// (`0.94` per 16ms frame, refresh-rate independent) so touch flings decelerate smoothly at
/// 60–120Hz ProMotion inside the native Metal compositor.
pub const KINETIC_FRICTION_PER_FRAME: f32 = 0.94;
pub const KINETIC_STOP_SPEED_PX_PER_FRAME: f32 = 0.4;

#[derive(Debug, Clone, Default)]
pub struct KineticScroller {
    anchor_x: f32,
    anchor_y: f32,
    vx: f32, // px/ms in scroll direction
    vy: f32,
    last_step: Option<Instant>,
    active: bool,
}

impl KineticScroller {
    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn speed_px_per_frame(&self) -> f32 {
        if !self.active {
            return 0.0;
        }
        self.vx.hypot(self.vy) * 16.0
    }

    pub fn capture_state_json(&self, recorder_epoch: Instant) -> (serde_json::Value, f32, f32, f64) {
        let last_tick_ms = self
            .last_step
            .map(|t| t.saturating_duration_since(recorder_epoch).as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        (
            serde_json::json!({
                "vx": self.vx,
                "vy": self.vy,
                "active": self.active,
            }),
            self.anchor_x,
            self.anchor_y,
            last_tick_ms,
        )
    }

    pub fn start(&mut self, x: f32, y: f32, vx_px_per_ms: f32, vy_px_per_ms: f32, now: Instant) -> bool {
        let speed_per_frame = vx_px_per_ms.hypot(vy_px_per_ms) * 16.0;
        if !speed_per_frame.is_finite() || speed_per_frame < KINETIC_STOP_SPEED_PX_PER_FRAME {
            self.cancel();
            return false;
        }
        self.anchor_x = x;
        self.anchor_y = y;
        self.vx = vx_px_per_ms;
        self.vy = vy_px_per_ms;
        self.last_step = Some(now);
        self.active = true;
        true
    }

    pub fn cancel(&mut self) {
        self.vx = 0.0;
        self.vy = 0.0;
        self.last_step = None;
        self.active = false;
    }

    /// Advances inertial physics to `now`, returning `(anchor_x, anchor_y, dx, dy)` when active.
    pub fn step(&mut self, now: Instant) -> Option<(f32, f32, f32, f32)> {
        if !self.active {
            return None;
        }
        let prev = self.last_step.replace(now).unwrap_or(now);
        let raw_dt_ms = now.saturating_duration_since(prev).as_secs_f32() * 1000.0;
        if raw_dt_ms < 0.5 {
            return None;
        }
        let dt_ms = raw_dt_ms.clamp(1.0, 64.0);
        let dx = self.vx * dt_ms;
        let dy = self.vy * dt_ms;
        let decay = KINETIC_FRICTION_PER_FRAME.powf(dt_ms / 16.0);
        self.vx *= decay;
        self.vy *= decay;
        if self.vx.hypot(self.vy) * 16.0 < KINETIC_STOP_SPEED_PX_PER_FRAME {
            self.cancel();
        }
        Some((self.anchor_x, self.anchor_y, dx, dy))
    }
}

/// Touch scroll axis railing (port of `client/src/renderer/scroll_rails.ts` / Chromium
/// `SnapScrollController`) so vertical finger drags on mobile stay locked to the vertical axis
/// instead of letting sideways thumb jitter accidentally latch horizontal carousels.
const RAIL_MIN_RATIO: f32 = 1.25;
const RAIL_CHANNEL_PER_SLOP: f32 = 1.5;
const RAIL_CHANNEL_PER_DIAGONAL: f32 = 480.0;
pub const TOUCH_SLOP_PX: f32 = 8.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RailMode {
    Pending,
    Vertical,
    Horizontal,
    #[default]
    Free,
}

#[derive(Debug, Clone)]
pub struct ScrollRails {
    mode: RailMode,
    down_x: f32,
    down_y: f32,
    off_axis_x: f32,
    off_axis_y: f32,
    slop: f32,
    channel: f32,
}

impl Default for ScrollRails {
    fn default() -> Self {
        Self::new(TOUCH_SLOP_PX, 430.0, 932.0)
    }
}

impl ScrollRails {
    pub fn new(slop: f32, display_w: f32, display_h: f32) -> Self {
        let min = slop * RAIL_CHANNEL_PER_SLOP;
        let max = min * 3.0;
        let channel = if display_w > 0.0 && display_h > 0.0 {
            (display_w.hypot(display_h) * (min / RAIL_CHANNEL_PER_DIAGONAL)).clamp(min, max)
        } else {
            min
        };
        Self {
            mode: RailMode::Free,
            down_x: 0.0,
            down_y: 0.0,
            off_axis_x: 0.0,
            off_axis_y: 0.0,
            slop,
            channel,
        }
    }

    pub fn mode(&self) -> RailMode {
        self.mode
    }

    pub fn down(&mut self, x: f32, y: f32) {
        self.mode = RailMode::Pending;
        self.down_x = x;
        self.down_y = y;
        self.off_axis_x = 0.0;
        self.off_axis_y = 0.0;
    }

    pub fn move_to(&mut self, x: f32, y: f32) {
        if self.mode != RailMode::Pending {
            return;
        }
        let dx = (x - self.down_x).abs();
        let dy = (y - self.down_y).abs();
        let max_bound = self.slop * 2.0;
        if dx * dx + dy * dy > self.slop * self.slop {
            if dy == 0.0 || (dx / dy > RAIL_MIN_RATIO && dy < max_bound) {
                self.mode = RailMode::Horizontal;
            } else if dx == 0.0 || (dy / dx > RAIL_MIN_RATIO && dx < max_bound) {
                self.mode = RailMode::Vertical;
            }
        }
        if self.mode == RailMode::Pending && dx > max_bound && dy > max_bound {
            self.mode = RailMode::Free;
        }
    }

    pub fn scroll(&mut self, dx: f32, dy: f32) -> (f32, f32) {
        if matches!(self.mode, RailMode::Vertical | RailMode::Horizontal) {
            self.off_axis_x += dx.abs();
            self.off_axis_y += dy.abs();
            let (along, across) = if self.mode == RailMode::Vertical {
                (self.off_axis_y, self.off_axis_x)
            } else {
                (self.off_axis_x, self.off_axis_y)
            };
            if across > self.channel {
                self.mode = RailMode::Free;
            } else if along > self.channel {
                self.off_axis_x = 0.0;
                self.off_axis_y = 0.0;
            }
        }
        self.railed(dx, dy)
    }

    pub fn fling(&self, vx: f32, vy: f32) -> (f32, f32) {
        self.railed(vx, vy)
    }

    fn railed(&self, dx: f32, dy: f32) -> (f32, f32) {
        match self.mode {
            RailMode::Vertical => (0.0, dy),
            RailMode::Horizontal => (dx, 0.0),
            RailMode::Pending | RailMode::Free => (dx, dy),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::Rect;
    use std::time::Duration;

    #[test]
    fn scroll_rails_lock_vertical_swipe_and_strip_sideways_jitter() {
        let mut rails = ScrollRails::new(TOUCH_SLOP_PX, 430.0, 932.0);
        rails.down(200.0, 400.0);
        rails.move_to(202.0, 420.0);
        assert_eq!(rails.mode(), RailMode::Vertical);
        assert_eq!(rails.scroll(1.5, 18.0), (0.0, 18.0));
        assert_eq!(rails.fling(0.2, 2.5), (0.0, 2.5));
    }

    #[test]
    fn a_hundred_point_drag_moves_the_page_and_the_browser_a_hundred_points() {
        let start = Instant::now();
        let mut predictor = ScrollPredictor::default();
        let node = ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 390.0, 792.0),
            content_w: 390.0,
            content_h: 2400.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        predictor.sync_from_server(&[node], 0, start);
        let mut wire = ScrollWire::new(33);
        let mut rails = ScrollRails::default();
        rails.down(150.0, 300.0);
        let mut sent = 0.0;
        let mut send = |p: ScrollPacket| sent += p.delta_y;
        let mut last_y = 300.0;
        for (i, y) in [290.0, 260.0, 230.0, 240.0, 200.0].into_iter().enumerate() {
            let seq = i as u64 + 1;
            let now = start + Duration::from_millis(seq * 8);
            rails.move_to(150.0, y);
            let (dx, dy) = rails.scroll(0.0, last_y - y);
            wire.wheel(&mut predictor, 1, 150.0, 300.0, dx, dy, seq, now, &mut send);
            assert_eq!(predictor.get_offset(1).1, 300.0 - y);
            last_y = y;
        }
        wire.tick(&mut predictor, start + Duration::from_millis(80), &mut send);
        assert_eq!(sent, 100.0);
    }

    #[test]
    fn predicts_and_reconciles_scroll() {
        let mut pred = ScrollPredictor::default();
        let t0 = Instant::now();
        let node = ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 800.0, 600.0),
            content_w: 800.0,
            content_h: 2400.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[node], 0, t0);
        assert_eq!(pred.hit_test(100.0, 100.0), Some(1));
        let (x, y, changed) = pred.scroll_by(1, 0.0, 250.0, 1, t0);
        assert!(changed);
        assert_eq!((x, y), (0.0, 250.0));

        // Server acks seq 1 with slightly different scroll_y while still within 120ms quiescence.
        let mut acked_node = node;
        acked_node.scroll_y = 240.0;
        pred.sync_from_server(&[acked_node], 1, t0 + Duration::from_millis(50));
        assert_eq!(pred.get_offset(1), (0.0, 250.0));

        // After 120ms quiescence, reconciles to authoritative server scroll.
        assert!(pred.reconcile_if_quiet(t0 + Duration::from_millis(150)));
        assert_eq!(pred.get_offset(1), (0.0, 240.0));
    }

    #[test]
    fn nested_horizontal_table_tracks_parent_viewport_and_each_wheel_moves_one_scroller() {
        let mut pred = ScrollPredictor::default();
        let t0 = Instant::now();
        let root = ScrollNode {
            scroll_id: 3,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 640.0, 800.0),
            content_w: 640.0,
            content_h: 4000.0,
            scroll_x: 0.0,
            scroll_y: 300.0,
            input: None,
        };
        let table = ScrollNode {
            scroll_id: 6,
            parent_scroll_id: 3,
            // Document-space (parent-unscrolled) rect at y = 700..820 -> screen y = 400..520
            viewport_rect: Rect::new(32.0, 700.0, 608.0, 820.0),
            content_w: 900.0,
            content_h: 120.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[root, table], 0, t0);

        assert_eq!(
            pred.get_screen_viewport_rect(6),
            Some(Rect::new(32.0, 400.0, 608.0, 520.0))
        );
        assert_eq!(pred.hit_test(320.0, 450.0), Some(6));

        // A vertical wheel over the horizontally-scrollable table goes on to the root (3),
        // which the table rides along with.
        assert_eq!(pred.latch_for(6, 0.0, 80.0, None), Some(3));
        let (_, _, changed) = pred.scroll_by(3, 0.0, 80.0, 1, t0);
        assert!(changed);
        assert_eq!(pred.get_offset(6), (0.0, 0.0));
        assert_eq!(pred.get_offset(3), (0.0, 380.0));
        assert_eq!(pred.get_cumulative_offset(6), (0.0, 380.0));
        assert_eq!(
            pred.get_screen_viewport_rect(6),
            Some(Rect::new(32.0, 320.0, 608.0, 440.0))
        );

        // A diagonal wheel the table can take part of goes to the table alone, as in Chromium:
        // its vertical part is dropped, not passed on to the page.
        assert_eq!(pred.latch_for(6, 25.0, 40.0, None), Some(6));
        let (_, _, diag_changed) = pred.scroll_by(6, 25.0, 40.0, 2, t0);
        assert!(diag_changed);
        assert_eq!(pred.get_cumulative_offset(6), (25.0, 380.0));
    }

    #[test]
    fn sticky_offset_clamps_smoothly_across_thresholds() {
        let mut pred = ScrollPredictor::default();
        let t0 = Instant::now();
        let root = ScrollNode {
            scroll_id: 3,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 1280.0, 800.0),
            content_w: 1280.0,
            content_h: 4000.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[root], 0, t0);
        let st = StickyConstraint {
            scroll_id: 3,
            start_x: 0.0,
            end_x: 0.0,
            start_y: 200.0,
            end_y: 1200.0,
        };
        assert_eq!(pred.sticky_offset(st), (0.0, 0.0));
        pred.scroll_by(3, 0.0, 150.0, 1, t0);
        assert_eq!(pred.sticky_offset(st), (0.0, 0.0));
        pred.scroll_by(3, 0.0, 200.0, 2, t0); // y = 350
        assert_eq!(pred.sticky_offset(st), (0.0, 150.0));
        pred.scroll_by(3, 0.0, 1050.0, 3, t0); // y = 1400
        assert_eq!(pred.sticky_offset(st), (0.0, 1000.0));
    }

    #[test]
    fn hit_test_ignores_descendant_scrolled_outside_ancestor_viewport() {
        let mut pred = ScrollPredictor::default();
        let t0 = Instant::now();
        let doc = ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 800.0, 600.0),
            content_w: 800.0,
            content_h: 2000.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        let panel = ScrollNode {
            scroll_id: 2,
            parent_scroll_id: 1,
            viewport_rect: Rect::new(20.0, 50.0, 400.0, 150.0),
            content_w: 380.0,
            content_h: 800.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        let child = ScrollNode {
            scroll_id: 3,
            parent_scroll_id: 2,
            // Positioned below panel's visible bottom (y=170..250 vs panel y=50..150).
            viewport_rect: Rect::new(30.0, 170.0, 390.0, 250.0),
            content_w: 900.0,
            content_h: 80.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[doc, panel, child], 0, t0);
        // Pointer at y=200 is outside panel (50..150), so invisible child (3) must NOT win.
        assert_eq!(pred.hit_test(100.0, 200.0), Some(1));
        assert_eq!(pred.get_clipped_screen_viewport_rect(3), None);
        // Once panel scrolls down 100px, child moves to y=70..150 (inside panel) and CAN be hit.
        pred.scroll_by(2, 0.0, 100.0, 1, t0);
        assert_eq!(pred.hit_test(100.0, 100.0), Some(3));
    }

    #[test]
    fn document_content_height_tracks_root_scroller_over_nested_panels() {
        let mut pred = ScrollPredictor::default();
        assert_eq!(pred.document_content_height(), 0.0);

        let t0 = Instant::now();
        let doc = ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 1200.0, 800.0),
            content_w: 1200.0,
            content_h: 3200.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        let nested = ScrollNode {
            scroll_id: 2,
            parent_scroll_id: 1,
            viewport_rect: Rect::xywh(10.0, 10.0, 300.0, 400.0),
            content_w: 300.0,
            content_h: 9000.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[nested, doc], 0, t0);
        assert_eq!(pred.document_content_height(), 3200.0);
    }

    /// A phone-sized page with a horizontally scrolling card row (report R-AVUI6D4ZB8LUR).
    fn page_with_row(t0: Instant) -> ScrollPredictor {
        let mut pred = ScrollPredictor::default();
        let page = ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 430.0, 775.0),
            content_w: 430.0,
            content_h: 3964.0,
            scroll_x: 0.0,
            scroll_y: 800.0,
            input: None,
        };
        let row = ScrollNode {
            scroll_id: 2,
            parent_scroll_id: 1,
            viewport_rect: Rect::new(12.0, 1400.0, 418.0, 1650.0),
            content_w: 9008.0,
            content_h: 250.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        pred.sync_from_server(&[page, row], 0, t0);
        pred
    }

    #[test]
    fn a_wheel_with_sideways_drift_over_a_card_row_moves_the_row_not_the_page() {
        let pred = page_with_row(Instant::now());
        assert_eq!(pred.hit_test(312.0, 652.0), Some(2));
        assert_eq!(pred.latch_for(2, 1.3, 17.7, None), Some(2));
        assert_eq!(pred.latch_for(2, 0.0, 22.0, None), Some(1));
        assert_eq!(pred.latch_for(2, -1.3, 23.0, None), Some(1));
    }

    #[test]
    fn scroll_wire_splits_packets_where_chromium_would_choose_another_scroller() {
        let t0 = Instant::now();
        let mut pred = page_with_row(t0);
        let mut wire = ScrollWire::new(33);
        let mut sent = Vec::new();
        let ms = |n| t0 + Duration::from_millis(n);
        assert!(wire.wheel(&mut pred, 2, 312.0, 652.0, 0.0, 10.0, 1, ms(0), &mut |p| sent.push(p)));
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].latch_id, 1);
        wire.wheel(&mut pred, 2, 312.0, 652.0, 0.0, 10.0, 2, ms(8), &mut |p| sent.push(p));
        assert_eq!(sent.len(), 1);
        wire.wheel(&mut pred, 2, 312.0, 652.0, 2.0, 10.0, 3, ms(16), &mut |p| sent.push(p));
        assert_eq!(sent.len(), 2);
        assert_eq!((sent[1].latch_id, sent[1].delta_y, sent[1].seq), (1, 10.0, 2));
        assert_eq!(pred.get_offset(1), (0.0, 820.0));
        assert_eq!(pred.get_offset(2), (2.0, 0.0));
        wire.tick(&mut pred, ms(40), &mut |p| sent.push(p));
        assert_eq!(sent.len(), 2);
        wire.tick(&mut pred, ms(49), &mut |p| sent.push(p));
        assert_eq!(sent.len(), 3);
        assert_eq!((sent[2].latch_id, sent[2].delta_x), (2, 2.0));
    }

    #[test]
    fn mid_gesture_when_chromium_does_not_follow_the_viewer_goes_to_it_and_stays() {
        let t0 = Instant::now();
        let page = |scroll_y| ScrollNode {
            scroll_id: 1,
            parent_scroll_id: 0,
            viewport_rect: Rect::xywh(0.0, 0.0, 430.0, 775.0),
            content_w: 430.0,
            content_h: 3964.0,
            scroll_x: 0.0,
            scroll_y,
            input: None,
        };
        let ms = |n| t0 + Duration::from_millis(n);
        let swipe = |chromium: &dyn Fn(u64) -> f32| {
            let mut pred = ScrollPredictor::default();
            pred.sync_from_server(&[page(0.0)], 0, t0);
            let mut wire = ScrollWire::new(33);
            let mut seen = Vec::new();
            for i in 1..=10u64 {
                let now = ms(1000 + 40 * i);
                wire.wheel(&mut pred, 1, 200.0, 400.0, 0.0, 20.0, i, now, &mut |_| {});
                pred.sync_from_server(&[page(chromium(i))], i, now + Duration::from_millis(5));
                seen.push(pred.get_offset(1).1);
            }
            seen
        };
        // One packet behind, as a scene drawn just before the scroll lands: nothing changes.
        assert_eq!(swipe(&|i| (i - 1) as f32 * 20.0).last(), Some(&200.0));
        // The page cancels the wheel: after two scenes well off course, the viewer stays with
        // Chromium for the rest of the gesture.
        let cancelled = swipe(&|_| 0.0);
        assert!(cancelled.iter().all(|&y| y <= 80.0), "{cancelled:?}");
        assert_eq!(&cancelled[4..], &[0.0; 6], "{cancelled:?}");
    }
}
