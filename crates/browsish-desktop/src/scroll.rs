use std::collections::HashMap;
use std::time::Instant;

use bvs_proto::ScrollNode;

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
        for id in &self.order {
            if let Some(st) = self.states.get(id) {
                if st.node.viewport_rect.contains(x, y) {
                    matched = Some(st.node.scroll_id);
                }
            }
        }
        matched
    }

    pub fn apply_local_delta(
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
        let max_x = (st.node.content_w - st.node.viewport_rect.width()).max(0.0);
        let max_y = (st.node.content_h - st.node.viewport_rect.height()).max(0.0);
        let next_x = (st.predicted_x + delta_x).clamp(0.0, max_x);
        let next_y = (st.predicted_y + delta_y).clamp(0.0, max_y);
        let changed = (next_x - st.predicted_x).abs() > f32::EPSILON
            || (next_y - st.predicted_y).abs() > f32::EPSILON;
        st.predicted_x = next_x;
        st.predicted_y = next_y;
        st.last_local_seq = seq;
        st.last_local_at = Some(now);
        (next_x, next_y, changed)
    }

    pub fn get_offset(&self, scroll_id: u32) -> (f32, f32) {
        self.states
            .get(&scroll_id)
            .map_or((0.0, 0.0), |st| (st.predicted_x, st.predicted_y))
    }

    pub fn get_node(&self, scroll_id: u32) -> Option<&ScrollNode> {
        self.states.get(&scroll_id).map(|st| &st.node)
    }

    pub fn document_scroll_offsets(&self) -> (f32, f32) {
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
        best.map_or((0.0, 0.0), |(st, _)| (st.predicted_x, st.predicted_y))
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
}
