use std::collections::HashSet;

use browsish_desktop::renderer::CachedScene;
use bvs_proto::{BlendMode, LayerQuad, LayerQuadKind, ScrollNode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SceneInvariantViolation {
    pub layer_id: u32,
    pub message: String,
}

/// Validates structural coordinate-space and compositing invariants on a BVS scene.
///
/// Designed to catch entire classes of capture/compositor bugs before users hit them:
/// - Non-finite (`NaN`/`inf`) transforms, clips, opacities, or blur sigmas
/// - Destructive Porter-Duff mask blend modes (`Clear`, `DstIn`, `DstOut`) leaking into
///   flattened root-canvas quads
/// - Dangling `scroll_id` / `clip_scroll_id` references missing from `scroll_nodes`
/// - Non-scrolling layers with a fixed `clip_rect` anchored near `(0, 0)` that is completely
///   disjoint from the layer's screen-space transform (the classic RenderSurface target-space
///   clip leak that breaks offset modals and text carets inside `backdrop-filter` containers)
pub fn validate_scene_invariants(
    layers: &[LayerQuad],
    scroll_nodes: &[ScrollNode],
) -> Vec<SceneInvariantViolation> {
    let mut violations = Vec::new();
    let scroll_ids: HashSet<u32> = scroll_nodes.iter().map(|s| s.scroll_id).collect();

    for l in layers {
        if !l.opacity.is_finite()
            || !l.filter_blur_sigma.is_finite()
            || !l.backdrop_blur_sigma.is_finite()
            || l.transform.iter().any(|v| !v.is_finite())
        {
            violations.push(SceneInvariantViolation {
                layer_id: l.layer_id,
                message: format!(
                    "non-finite transform/effect values: xform={:?} op={} blur={} bd_blur={}",
                    l.transform, l.opacity, l.filter_blur_sigma, l.backdrop_blur_sigma
                ),
            });
        }

        if let Some(cr) = l.clip_rect
            && (!cr.left.is_finite()
                || !cr.top.is_finite()
                || !cr.right.is_finite()
                || !cr.bottom.is_finite())
        {
            violations.push(SceneInvariantViolation {
                layer_id: l.layer_id,
                message: format!("non-finite clip_rect: {cr:?}"),
            });
        }

        if matches!(
            l.blend_mode,
            BlendMode::Clear | BlendMode::DstIn | BlendMode::DstOut
        ) {
            violations.push(SceneInvariantViolation {
                layer_id: l.layer_id,
                message: format!(
                    "destructive mask blend mode {:?} leaked into flattened SceneFrame",
                    l.blend_mode
                ),
            });
        }

        if l.scroll_id != 0 && !scroll_ids.contains(&l.scroll_id) {
            violations.push(SceneInvariantViolation {
                layer_id: l.layer_id,
                message: format!("dangling scroll_id {} not in scroll_nodes", l.scroll_id),
            });
        }
        if l.clip_scroll_id != 0 && !scroll_ids.contains(&l.clip_scroll_id) {
            violations.push(SceneInvariantViolation {
                layer_id: l.layer_id,
                message: format!(
                    "dangling clip_scroll_id {} not in scroll_nodes",
                    l.clip_scroll_id
                ),
            });
        }

        // Detect RenderSurface target-space clip leak: a fixed-position thin caret or
        // backdrop-filter/composited layer positioned well away from the origin whose fixed
        // non-empty clip_rect starts near (0, 0) and is completely disjoint from the layer's
        // own screen-space position.
        if l.scroll_id == 0
            && l.clip_scroll_id == 0
            && let Some(cr) = l.clip_rect
            && cr.width() > 0.0
            && cr.height() > 0.0
            && cr.left <= 64.0
            && cr.top <= 64.0
        {
            let tx = l.transform[2];
            let ty = l.transform[5];
            let (lw, lh) = match l.kind {
                LayerQuadKind::SolidColor { rect, .. } => (rect.width(), rect.height()),
                LayerQuadKind::ExternalTexture { dst_rect, .. } => {
                    (dst_rect.width(), dst_rect.height())
                }
                LayerQuadKind::DisplayList { .. } => (1.0, 1.0),
            };
            let is_far_from_origin = tx >= 150.0 || ty >= 150.0;
            let disjoint =
                cr.right <= tx || cr.left >= tx + lw || cr.bottom <= ty || cr.top >= ty + lh;
            if is_far_from_origin && disjoint {
                violations.push(SceneInvariantViolation {
                    layer_id: l.layer_id,
                    message: format!(
                        "suspicious origin-anchored clip_rect {cr:?} disjoint from layer at ({tx}, {ty}, {lw}x{lh}) — possible RenderSurface target-space clip leak"
                    ),
                });
            }
        }
    }

    violations
}

pub fn validate_cached_scene(scene: &CachedScene) -> Vec<SceneInvariantViolation> {
    validate_scene_invariants(&scene.layers, &scene.scroll_nodes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::{IDENTITY_MATRIX, Rect};

    #[test]
    fn flags_chatgpt_caret_target_space_clip_leak() {
        let layers = vec![LayerQuad {
            layer_id: 194,
            scroll_id: 0,
            clip_scroll_id: 0,
            opacity: 1.0,
            transform: [1.0, 0.0, 483.0, 0.0, 1.0, 769.0],
            clip_rect: Some(Rect::new(52.0, 13.0, 554.0, 39.0)),
            kind: LayerQuadKind::SolidColor {
                rect: Rect::xywh(0.0, 0.0, 1.0, 19.0),
                color: 0xffededed,
            },
            blend_mode: BlendMode::SrcOver,
            filter_blur_sigma: 0.0,
            backdrop_blur_sigma: 0.0,
            sticky: None,
        }];
        let v = validate_scene_invariants(&layers, &[]);
        assert_eq!(
            v.len(),
            1,
            "expected target-space clip leak violation: {v:?}"
        );
        assert_eq!(v[0].layer_id, 194);
    }

    #[test]
    fn accepts_valid_screen_space_caret_clip() {
        let layers = vec![LayerQuad {
            layer_id: 194,
            scroll_id: 0,
            clip_scroll_id: 0,
            opacity: 1.0,
            transform: [1.0, 0.0, 483.0, 0.0, 1.0, 769.0],
            clip_rect: Some(Rect::new(483.0, 766.0, 985.0, 792.0)),
            kind: LayerQuadKind::SolidColor {
                rect: Rect::xywh(0.0, 0.0, 1.0, 19.0),
                color: 0xffededed,
            },
            blend_mode: BlendMode::SrcOver,
            filter_blur_sigma: 0.0,
            backdrop_blur_sigma: 0.0,
            sticky: None,
        }];
        assert!(validate_scene_invariants(&layers, &[]).is_empty());
    }

    #[test]
    fn flags_destructive_mask_blend_mode() {
        let layers = vec![LayerQuad {
            layer_id: 7,
            scroll_id: 0,
            clip_scroll_id: 0,
            opacity: 1.0,
            transform: IDENTITY_MATRIX,
            clip_rect: None,
            kind: LayerQuadKind::SolidColor {
                rect: Rect::xywh(0.0, 0.0, 100.0, 100.0),
                color: 0xffffffff,
            },
            blend_mode: BlendMode::DstIn,
            filter_blur_sigma: 0.0,
            backdrop_blur_sigma: 0.0,
            sticky: None,
        }];
        let v = validate_scene_invariants(&layers, &[]);
        assert_eq!(v.len(), 1);
    }
}
