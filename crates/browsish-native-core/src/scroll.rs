use std::collections::HashMap;
use std::time::Instant;

use bvs_proto::{Rect, ScrollNode, StickyConstraint};

#[derive(Debug, Clone)]
struct ScrollState {
    node: ScrollNode,
    predicted_x: f32,
    predicted_y: f32,
    last_local_seq: u64,
    last_ack_seq: u64,
    last_local_at: Option<Instant>,
}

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

    pub fn sync_from_server(&mut self, nodes: &[ScrollNode], ack_input_seq: u64, now: Instant) {
        let mut active = Vec::with_capacity(nodes.len());
        for &node in nodes {
            active.push(node.scroll_id);
            if let Some(existing) = self.states.get_mut(&node.scroll_id) {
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
            if st.last_ack_seq >= st.last_local_seq
                && quiet
                && (st.predicted_x != st.node.scroll_x || st.predicted_y != st.node.scroll_y)
            {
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

    /// Applies `(delta_x, delta_y)` starting at `scroll_id` with independent-axis scroll
    /// chaining up the `parent_scroll_id` hierarchy (so vertical scrolling over a
    /// horizontally-scrollable nested container like a GitHub table smoothly scrolls the page).
    pub fn apply_local_delta(
        &mut self,
        scroll_id: u32,
        delta_x: f32,
        delta_y: f32,
        seq: u64,
        now: Instant,
    ) -> (f32, f32, bool) {
        let mut rem_x = delta_x;
        let mut rem_y = delta_y;
        let mut cur = scroll_id;
        let mut any_changed = false;
        let mut primary_pos = self.get_offset(scroll_id);
        let mut depth = 0usize;

        while cur != 0 && depth < 16 {
            if rem_x.abs() <= f32::EPSILON && rem_y.abs() <= f32::EPSILON {
                break;
            }
            depth += 1;
            let Some(st) = self.states.get_mut(&cur) else {
                break;
            };
            let max_x = (st.node.content_w - st.node.viewport_rect.width()).max(0.0);
            let max_y = (st.node.content_h - st.node.viewport_rect.height()).max(0.0);
            let next_x = (st.predicted_x + rem_x).clamp(0.0, max_x);
            let next_y = (st.predicted_y + rem_y).clamp(0.0, max_y);
            let used_x = next_x - st.predicted_x;
            let used_y = next_y - st.predicted_y;
            if used_x.abs() > f32::EPSILON || used_y.abs() > f32::EPSILON {
                st.predicted_x = next_x;
                st.predicted_y = next_y;
                st.last_local_seq = seq;
                st.last_local_at = Some(now);
                if !any_changed {
                    primary_pos = (next_x, next_y);
                }
                any_changed = true;
                rem_x -= used_x;
                rem_y -= used_y;
            }
            let parent = st.node.parent_scroll_id;
            if parent == cur {
                break;
            }
            cur = parent;
        }
        (primary_pos.0, primary_pos.1, any_changed)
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

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::Rect;
    use std::time::Duration;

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
        };
        pred.sync_from_server(&[node], 0, t0);
        assert_eq!(pred.hit_test(100.0, 100.0), Some(1));
        let (x, y, changed) = pred.apply_local_delta(1, 0.0, 250.0, 1, t0);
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
    fn nested_horizontal_table_chains_vertical_scroll_and_tracks_parent_viewport() {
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
        };
        pred.sync_from_server(&[root, table], 0, t0);

        assert_eq!(
            pred.get_screen_viewport_rect(6),
            Some(Rect::new(32.0, 400.0, 608.0, 520.0))
        );
        assert_eq!(pred.hit_test(320.0, 450.0), Some(6));

        // Vertical scroll while pointer is over horizontal-only table chains up to root (3).
        let (_, _, changed) = pred.apply_local_delta(6, 0.0, 80.0, 1, t0);
        assert!(changed);
        assert_eq!(pred.get_offset(6), (0.0, 0.0));
        assert_eq!(pred.get_offset(3), (0.0, 380.0));
        assert_eq!(pred.get_cumulative_offset(6), (0.0, 380.0));
        assert_eq!(
            pred.get_screen_viewport_rect(6),
            Some(Rect::new(32.0, 320.0, 608.0, 440.0))
        );

        // Diagonal trackpad wheel scrolls table horizontally and page vertically together.
        let (_, _, diag_changed) = pred.apply_local_delta(6, 25.0, 40.0, 2, t0);
        assert!(diag_changed);
        assert_eq!(pred.get_cumulative_offset(6), (25.0, 420.0));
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
        pred.apply_local_delta(3, 0.0, 150.0, 1, t0);
        assert_eq!(pred.sticky_offset(st), (0.0, 0.0));
        pred.apply_local_delta(3, 0.0, 200.0, 2, t0); // y = 350
        assert_eq!(pred.sticky_offset(st), (0.0, 150.0));
        pred.apply_local_delta(3, 0.0, 1050.0, 3, t0); // y = 1400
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
        };
        let panel = ScrollNode {
            scroll_id: 2,
            parent_scroll_id: 1,
            viewport_rect: Rect::new(20.0, 50.0, 400.0, 150.0),
            content_w: 380.0,
            content_h: 800.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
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
        };
        pred.sync_from_server(&[doc, panel, child], 0, t0);
        // Pointer at y=200 is outside panel (50..150), so invisible child (3) must NOT win.
        assert_eq!(pred.hit_test(100.0, 200.0), Some(1));
        assert_eq!(pred.get_clipped_screen_viewport_rect(3), None);
        // Once panel scrolls down 100px, child moves to y=70..150 (inside panel) and CAN be hit.
        pred.apply_local_delta(2, 0.0, 100.0, 1, t0);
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
        };
        let nested = ScrollNode {
            scroll_id: 2,
            parent_scroll_id: 1,
            viewport_rect: Rect::xywh(10.0, 10.0, 300.0, 400.0),
            content_w: 300.0,
            content_h: 9000.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
        };
        pred.sync_from_server(&[nested, doc], 0, t0);
        assert_eq!(pred.document_content_height(), 3200.0);
    }
}
