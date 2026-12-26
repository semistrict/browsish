use std::collections::{HashMap, HashSet};

use bvs_proto::{
    BlendMode, LayerQuad, LayerQuadKind, Matrix2d, Rect, ScrollNode, ServerMessage, TextCaret,
};

/// What one renderer process draws of the page.
#[derive(Clone)]
pub struct RendererScene {
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub dpr: f32,
    pub clear_color: u32,
    pub scroll_nodes: Vec<ScrollNode>,
    pub layers: Vec<LayerQuad>,
    pub text_caret: Option<TextCaret>,
}

struct LiveScene {
    conn_id: u64,
    updated_tick: u64,
    scene: RendererScene,
}

/// Composes multi-process Chromium renderer trees (main frame + cross-origin OOPIFs)
/// into a single unified, Z-ordered pure-vector BVS `SceneFrame`.
#[derive(Default)]
pub struct OopifComposer {
    scenes: HashMap<u64, LiveScene>,
    tick: u64,
    composed_seq: u64,
}

impl OopifComposer {
    pub fn update_scene(&mut self, embed_token_id: u64, conn_id: u64, scene: RendererScene) {
        self.tick += 1;
        self.scenes
            .insert(embed_token_id, LiveScene { conn_id, updated_tick: self.tick, scene });
    }

    pub fn remove_connection(&mut self, conn_id: u64) -> bool {
        let before = self.scenes.len();
        self.scenes.retain(|_, s| s.conn_id != conn_id);
        self.scenes.len() != before
    }

    /// Selects the root (main-frame) scene and recursively inlines all embedded OOPIF child scenes.
    pub fn compose(&mut self, ack_input_seq: u64) -> Option<ServerMessage> {
        let root_token = self.select_root_token()?;
        let root = self.scenes.get(&root_token)?.scene.clone();

        let mut out_layers = Vec::with_capacity(root.layers.len() + 8);
        let mut visited = HashSet::new();
        visited.insert(root_token);

        let root_scrolls: HashMap<u32, ScrollNode> = root
            .scroll_nodes
            .iter()
            .map(|s| (s.scroll_id, *s))
            .collect();

        for layer in &root.layers {
            self.emit_layer(
                layer,
                [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                None,
                1.0,
                0,
                0,
                None,
                &root_scrolls,
                &mut visited,
                0,
                &mut out_layers,
            );
        }

        if out_layers.is_empty() {
            return None;
        }

        self.composed_seq += 1;
        Some(ServerMessage::SceneFrame {
            frame_seq: self.composed_seq,
            ack_input_seq,
            viewport_w: root.viewport_w,
            viewport_h: root.viewport_h,
            dpr: root.dpr,
            clear_color: root.clear_color,
            scroll_nodes: root.scroll_nodes,
            layers: out_layers,
            text_caret: root.text_caret,
        })
    }

    fn select_root_token(&self) -> Option<u64> {
        if self.scenes.is_empty() {
            return None;
        }
        // Collect all embed_token_ids referenced as child SurfaceLayers by any live scene.
        let mut referenced_children: HashSet<u64> = HashSet::new();
        for scene in self.scenes.values() {
            for layer in &scene.scene.layers {
                if let LayerQuadKind::ExternalTexture { surface_id, .. } = layer.kind
                    && self.scenes.contains_key(&surface_id)
                {
                    referenced_children.insert(surface_id);
                }
            }
        }
        // Prefer the most recently updated scene that is NOT embedded as a child of another scene.
        self.scenes
            .iter()
            .filter(|(tok, _)| !referenced_children.contains(tok))
            .max_by_key(|(_, s)| s.updated_tick)
            .or_else(|| self.scenes.iter().max_by_key(|(_, s)| s.updated_tick))
            .map(|(&tok, _)| tok)
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_layer(
        &self,
        layer: &LayerQuad,
        outer_xform: Matrix2d,
        outer_clip_xform: Matrix2d,
        outer_clip: Option<Rect>,
        outer_opacity: f32,
        inherited_scroll_id: u32,
        inherited_clip_scroll_id: u32,
        inherited_sticky: Option<bvs_proto::StickyConstraint>,
        current_scrolls: &HashMap<u32, ScrollNode>,
        visited: &mut HashSet<u64>,
        depth: usize,
        out: &mut Vec<LayerQuad>,
    ) {
        if let LayerQuadKind::ExternalTexture {
            surface_id,
            dst_rect,
        } = layer.kind
            && depth < 6
            && !visited.contains(&surface_id)
            && let Some(LiveScene { scene: child, .. }) = self.scenes.get(&surface_id)
        {
            visited.insert(surface_id);

            let eff_scroll_id = if depth == 0 {
                layer.scroll_id
            } else {
                inherited_scroll_id
            };
            let eff_sticky = if depth == 0 {
                layer.sticky
            } else {
                inherited_sticky
            };
            // Express the iframe's clip in `eff_scroll_id`'s unscrolled space when non-sticky or
            // not yet pinned so both iframe and descendant clips track 120fps optimistic scroll.
            // Only when a root sticky iframe is actively displaced by sticky (`|st| > 0.5`),
            // switch both the iframe clip and descendant clip transform to screen space
            // (`clip_scroll_id = 0`) so iframe and descendant clips remain in one consistent space.
            let (root_sx, root_sy) = if depth == 0 {
                cumulative_scroll(current_scrolls, layer.scroll_id)
            } else {
                (0.0, 0.0)
            };
            let (root_stx, root_sty) = if depth == 0 {
                child_sticky_offset(current_scrolls, eff_sticky)
            } else {
                (0.0, 0.0)
            };
            let root_pinned_sticky_iframe =
                depth == 0 && (root_stx.abs() > 0.5 || root_sty.abs() > 0.5);
            let eff_clip_scroll_id = if root_pinned_sticky_iframe {
                0
            } else if depth == 0 {
                layer.scroll_id
            } else {
                inherited_clip_scroll_id
            };

            let mut local_xform = layer.transform;
            if depth > 0 {
                let (sx, sy) = cumulative_scroll(current_scrolls, layer.scroll_id);
                let (stx, sty) = child_sticky_offset(current_scrolls, layer.sticky);
                local_xform[2] -= sx - stx;
                local_xform[5] -= sy - sty;
            }
            let combined_xform = mat_mul(outer_xform, local_xform);
            let mut combined_clip_xform = mat_mul(outer_clip_xform, local_xform);
            if root_pinned_sticky_iframe {
                combined_clip_xform[2] -= root_sx - root_stx;
                combined_clip_xform[5] -= root_sy - root_sty;
            }

            let mut iframe_clip = map_rect(combined_clip_xform, dst_rect);
            if let Some(lc) = layer.clip_rect {
                let mapped_lc = if depth == 0 {
                    // Convert `lc` from `layer.clip_scroll_id` unscrolled space into `eff_clip_scroll_id` space.
                    let (csx, csy) = cumulative_scroll(current_scrolls, layer.clip_scroll_id);
                    let (esx, esy) = cumulative_scroll(current_scrolls, eff_clip_scroll_id);
                    offset_rect(lc, esx - csx, esy - csy)
                } else {
                    let (csx, csy) = cumulative_scroll(current_scrolls, layer.clip_scroll_id);
                    map_rect(outer_clip_xform, offset_rect(lc, -csx, -csy))
                };
                iframe_clip = intersect_rect(iframe_clip, mapped_lc);
            }
            if depth > 0
                && let Some(vp_clip) = ancestor_viewport_clip(current_scrolls, layer.scroll_id)
            {
                iframe_clip = intersect_rect(iframe_clip, map_rect(outer_clip_xform, vp_clip));
            }
            if let Some(oc) = outer_clip {
                iframe_clip = intersect_rect(iframe_clip, oc);
            }
            let eff_opacity = outer_opacity * layer.opacity;

            // Emit child's opaque/semi-transparent background clear color inside the iframe rect.
            if (child.clear_color >> 24) != 0 {
                out.push(LayerQuad {
                    layer_id: layer.layer_id,
                    scroll_id: eff_scroll_id,
                    clip_scroll_id: eff_clip_scroll_id,
                    opacity: eff_opacity,
                    transform: combined_xform,
                    clip_rect: Some(iframe_clip),
                    kind: LayerQuadKind::SolidColor {
                        rect: dst_rect,
                        color: child.clear_color,
                    },
                    blend_mode: layer.blend_mode,
                    filter_blur_sigma: layer.filter_blur_sigma,
                    backdrop_blur_sigma: 0.0,
                    sticky: eff_sticky,
                });
            }

            let child_scrolls: HashMap<u32, ScrollNode> = child
                .scroll_nodes
                .iter()
                .map(|s| (s.scroll_id, *s))
                .collect();

            for cl in &child.layers {
                self.emit_layer(
                    cl,
                    combined_xform,
                    combined_clip_xform,
                    Some(iframe_clip),
                    eff_opacity,
                    eff_scroll_id,
                    eff_clip_scroll_id,
                    eff_sticky,
                    &child_scrolls,
                    visited,
                    depth + 1,
                    out,
                );
            }

            visited.remove(&surface_id);
            return;
        }

        if depth == 0 {
            out.push(*layer);
            return;
        }

        let mut local_xform = layer.transform;
        let (sx, sy) = cumulative_scroll(current_scrolls, layer.scroll_id);
        let (stx, sty) = child_sticky_offset(current_scrolls, layer.sticky);
        local_xform[2] -= sx - stx;
        local_xform[5] -= sy - sty;
        let combined_xform = mat_mul(outer_xform, local_xform);

        let mut eff_clip = outer_clip;
        if let Some(vp_clip) = ancestor_viewport_clip(current_scrolls, layer.scroll_id) {
            let mapped = map_rect(outer_clip_xform, vp_clip);
            eff_clip = Some(match eff_clip {
                Some(oc) => intersect_rect(oc, mapped),
                None => mapped,
            });
        }
        if let Some(lc) = layer.clip_rect {
            let (csx, csy) = cumulative_scroll(current_scrolls, layer.clip_scroll_id);
            let mapped = map_rect(outer_clip_xform, offset_rect(lc, -csx, -csy));
            eff_clip = Some(match eff_clip {
                Some(oc) => intersect_rect(oc, mapped),
                None => mapped,
            });
        }

        out.push(LayerQuad {
            layer_id: layer.layer_id,
            scroll_id: inherited_scroll_id,
            clip_scroll_id: inherited_clip_scroll_id,
            opacity: outer_opacity * layer.opacity,
            transform: combined_xform,
            clip_rect: eff_clip,
            kind: layer.kind,
            blend_mode: if layer.blend_mode != BlendMode::SrcOver {
                layer.blend_mode
            } else {
                BlendMode::SrcOver
            },
            filter_blur_sigma: layer.filter_blur_sigma,
            backdrop_blur_sigma: layer.backdrop_blur_sigma,
            sticky: inherited_sticky,
        });
    }
}

fn cumulative_scroll(scrolls: &HashMap<u32, ScrollNode>, scroll_id: u32) -> (f32, f32) {
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut cur = scroll_id;
    for _ in 0..16 {
        if cur == 0 {
            break;
        }
        let Some(node) = scrolls.get(&cur) else {
            break;
        };
        sx += node.scroll_x;
        sy += node.scroll_y;
        if node.parent_scroll_id == cur {
            break;
        }
        cur = node.parent_scroll_id;
    }
    (sx, sy)
}

fn child_sticky_offset(
    scrolls: &HashMap<u32, ScrollNode>,
    sticky: Option<bvs_proto::StickyConstraint>,
) -> (f32, f32) {
    let Some(st) = sticky else {
        return (0.0, 0.0);
    };
    let (px, py) = scrolls
        .get(&st.scroll_id)
        .map_or((0.0, 0.0), |n| (n.scroll_x, n.scroll_y));
    let sx = if st.end_x > st.start_x {
        (px - st.start_x).clamp(0.0, st.end_x - st.start_x)
    } else {
        0.0
    };
    let sy = if st.end_y > st.start_y {
        (py - st.start_y).clamp(0.0, st.end_y - st.start_y)
    } else {
        0.0
    };
    (sx, sy)
}

fn ancestor_viewport_clip(scrolls: &HashMap<u32, ScrollNode>, scroll_id: u32) -> Option<Rect> {
    let mut cur = scroll_id;
    let mut clip: Option<Rect> = None;
    for _ in 0..16 {
        if cur == 0 {
            break;
        }
        let Some(node) = scrolls.get(&cur) else {
            break;
        };
        let (px, py) = if node.parent_scroll_id != 0 {
            cumulative_scroll(scrolls, node.parent_scroll_id)
        } else {
            (0.0, 0.0)
        };
        let vp = offset_rect(node.viewport_rect, -px, -py);
        clip = Some(match clip {
            Some(c) => intersect_rect(c, vp),
            None => vp,
        });
        if node.parent_scroll_id == cur {
            break;
        }
        cur = node.parent_scroll_id;
    }
    clip
}

fn offset_rect(r: Rect, dx: f32, dy: f32) -> Rect {
    Rect::new(r.left + dx, r.top + dy, r.right + dx, r.bottom + dy)
}

fn mat_mul(a: Matrix2d, b: Matrix2d) -> Matrix2d {
    [
        a[0] * b[0] + a[1] * b[3],
        a[0] * b[1] + a[1] * b[4],
        a[0] * b[2] + a[1] * b[5] + a[2],
        a[3] * b[0] + a[4] * b[3],
        a[3] * b[1] + a[4] * b[4],
        a[3] * b[2] + a[4] * b[5] + a[5],
    ]
}

fn map_rect(m: Matrix2d, r: Rect) -> Rect {
    let pts = [
        (r.left, r.top),
        (r.right, r.top),
        (r.left, r.bottom),
        (r.right, r.bottom),
    ];
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for (x, y) in pts {
        let tx = m[0] * x + m[1] * y + m[2];
        let ty = m[3] * x + m[4] * y + m[5];
        min_x = min_x.min(tx);
        min_y = min_y.min(ty);
        max_x = max_x.max(tx);
        max_y = max_y.max(ty);
    }
    Rect {
        left: min_x,
        top: min_y,
        right: max_x,
        bottom: max_y,
    }
}

fn intersect_rect(a: Rect, b: Rect) -> Rect {
    let left = a.left.max(b.left);
    let top = a.top.max(b.top);
    let right = a.right.min(b.right).max(left);
    let bottom = a.bottom.min(b.bottom).max(top);
    Rect {
        left,
        top,
        right,
        bottom,
    }
}

#[cfg(test)]
mod tests {
    use bvs_proto::IDENTITY_MATRIX;

    use super::*;

    #[test]
    fn composes_oopif_child_layers_with_transform_clip_and_preserves_video_surfaces() {
        let mut composer = OopifComposer::default();
        let root_tok = 0xC000_0000_0000_0001;
        let child_tok = 0xC000_0000_0000_0002;
        let video_surf = 0xD000_0000_0000_0099;

        // Child OOPIF arrives first
        composer.update_scene(
            child_tok,
            2,
            RendererScene {
                viewport_w: 300.0,
                viewport_h: 200.0,
                dpr: 1.0,
                clear_color: 0xFF1E_293B,
                scroll_nodes: vec![],
                layers: vec![LayerQuad {
                layer_id: 10,
                scroll_id: 0,
                clip_scroll_id: 0,
                opacity: 0.5,
                transform: [1.0, 0.0, 12.0, 0.0, 1.0, 8.0],
                clip_rect: None,
                kind: LayerQuadKind::DisplayList {
                    display_list_id: 0x4000_0002_0000_000A,
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: None,
            }],
                text_caret: None,
            },
        );

        // Parent root frame embeds child OOPIF at (100, 50) and a <video> surface at (500, 50)
        composer.update_scene(
            root_tok,
            1,
            RendererScene {
                viewport_w: 1280.0,
                viewport_h: 800.0,
                dpr: 1.0,
                clear_color: 0xFFFF_FFFF,
                scroll_nodes: vec![],
                layers: vec![
                LayerQuad {
                    layer_id: 1,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: IDENTITY_MATRIX,
                    clip_rect: None,
                    kind: LayerQuadKind::DisplayList {
                        display_list_id: 0x4000_0001_0000_0001,
                    },
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                },
                LayerQuad {
                    layer_id: 2,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 0.8,
                    transform: [1.0, 0.0, 100.0, 0.0, 1.0, 50.0],
                    clip_rect: None,
                    kind: LayerQuadKind::ExternalTexture {
                        surface_id: child_tok,
                        dst_rect: Rect::xywh(0.0, 0.0, 300.0, 200.0),
                    },
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                },
                LayerQuad {
                    layer_id: 3,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: [1.0, 0.0, 500.0, 0.0, 1.0, 50.0],
                    clip_rect: None,
                    kind: LayerQuadKind::ExternalTexture {
                        surface_id: video_surf,
                        dst_rect: Rect::xywh(0.0, 0.0, 320.0, 180.0),
                    },
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                },
            ],
                text_caret: None,
            },
        );

        let ServerMessage::SceneFrame { layers, .. } = composer.compose(42).unwrap() else {
            panic!("expected SceneFrame");
        };
        // Expect: root DL, child clear SolidColor, child inlined DL, untouched video ExternalTexture
        assert_eq!(layers.len(), 4);
        assert!(matches!(
            layers[0].kind,
            LayerQuadKind::DisplayList {
                display_list_id: 0x4000_0001_0000_0001
            }
        ));
        assert!(matches!(
            layers[1].kind,
            LayerQuadKind::SolidColor {
                color: 0xFF1E_293B,
                ..
            }
        ));
        assert_eq!(layers[1].clip_rect, Some(Rect::xywh(100.0, 50.0, 300.0, 200.0)));
        assert!(matches!(
            layers[2].kind,
            LayerQuadKind::DisplayList {
                display_list_id: 0x4000_0002_0000_000A
            }
        ));
        // Child transform composed: (100 + 12, 50 + 8) = (112, 58)
        assert_eq!(layers[2].transform, [1.0, 0.0, 112.0, 0.0, 1.0, 58.0]);
        assert!((layers[2].opacity - 0.4).abs() < 1e-5);
        assert_eq!(layers[2].clip_rect, Some(Rect::xywh(100.0, 50.0, 300.0, 200.0)));
        // Video ExternalTexture was NOT replaced
        assert!(matches!(
            layers[3].kind,
            LayerQuadKind::ExternalTexture { surface_id, .. } if surface_id == video_surf
        ));
    }

    #[test]
    fn composes_child_nested_scroll_sticky_and_container_space_clip() {
        let mut composer = OopifComposer::default();
        let root_tok = 0x10;
        let child_tok = 0x20;

        // Child iframe scrolled vertically by 150px, containing a nested table scrolled horizontally
        // by 20px, plus a sticky header pinned between y=50..500 (so at scrollY=150, sticky=+100).
        composer.update_scene(
            child_tok,
            1,
            RendererScene {
                viewport_w: 300.0,
                viewport_h: 200.0,
                dpr: 1.0,
                clear_color: 0x0000_0000,
                scroll_nodes: vec![
                ScrollNode {
                    scroll_id: 1,
                    parent_scroll_id: 0,
                    viewport_rect: Rect::xywh(0.0, 0.0, 300.0, 200.0),
                    content_w: 300.0,
                    content_h: 1000.0,
                    scroll_x: 0.0,
                    scroll_y: 150.0,
                    input: None,
                },
                ScrollNode {
                    scroll_id: 2,
                    parent_scroll_id: 1,
                    viewport_rect: Rect::new(10.0, 200.0, 290.0, 280.0),
                    content_w: 600.0,
                    content_h: 80.0,
                    scroll_x: 20.0,
                    scroll_y: 0.0,
                    input: None,
                },
            ],
                layers: vec![
                // Nested table layer in child unscrolled space at (10, 200) -> screen (10-20, 200-150) = (-10, 50)
                LayerQuad {
                    layer_id: 11,
                    scroll_id: 2,
                    clip_scroll_id: 1,
                    opacity: 1.0,
                    transform: [1.0, 0.0, 10.0, 0.0, 1.0, 200.0],
                    clip_rect: Some(Rect::new(0.0, 180.0, 300.0, 300.0)),
                    kind: LayerQuadKind::SolidColor {
                        rect: Rect::xywh(0.0, 0.0, 600.0, 80.0),
                        color: 0xFF00_FF00,
                    },
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                },
                // Sticky header inside child at unscrolled y=50, sticky [50..500] -> screen y = 50 - 150 + 100 = 0
                LayerQuad {
                    layer_id: 12,
                    scroll_id: 1,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: [1.0, 0.0, 0.0, 0.0, 1.0, 50.0],
                    clip_rect: None,
                    kind: LayerQuadKind::SolidColor {
                        rect: Rect::xywh(0.0, 0.0, 300.0, 30.0),
                        color: 0xFF00_00FF,
                    },
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: Some(bvs_proto::StickyConstraint {
                        scroll_id: 1,
                        start_x: 0.0,
                        end_x: 0.0,
                        start_y: 50.0,
                        end_y: 500.0,
                    }),
                },
            ],
                text_caret: None,
            },
        );

        composer.update_scene(
            root_tok,
            1,
            RendererScene {
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 1.0,
                clear_color: 0xFFFF_FFFF,
                scroll_nodes: vec![],
                layers: vec![LayerQuad {
                layer_id: 1,
                scroll_id: 0,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform: [1.0, 0.0, 100.0, 0.0, 1.0, 40.0],
                clip_rect: None,
                kind: LayerQuadKind::ExternalTexture {
                    surface_id: child_tok,
                    dst_rect: Rect::xywh(0.0, 0.0, 300.0, 200.0),
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: None,
            }],
                text_caret: None,
            },
        );

        let ServerMessage::SceneFrame { layers, .. } = composer.compose(1).unwrap() else {
            panic!("expected SceneFrame");
        };
        assert_eq!(layers.len(), 2);
        // Nested table: iframe (100, 40) + (-10, 50) = (90, 90); clip intersected with table viewport (110, 90..170)
        assert_eq!(layers[0].transform, [1.0, 0.0, 90.0, 0.0, 1.0, 90.0]);
        assert_eq!(layers[0].clip_rect, Some(Rect::new(110.0, 90.0, 390.0, 170.0)));
        // Sticky header: iframe (100, 40) + (0, 0) = (100, 40)
        assert_eq!(layers[1].transform, [1.0, 0.0, 100.0, 0.0, 1.0, 40.0]);
    }

    #[test]
    fn sticky_root_iframe_keeps_visible_viewport_clip_at_sticky_position() {
        let mut composer = OopifComposer::default();
        let root_tok = 0x30;
        let child_tok = 0x40;

        composer.update_scene(
            child_tok,
            1,
            RendererScene {
                viewport_w: 300.0,
                viewport_h: 60.0,
                dpr: 1.0,
                clear_color: 0xFFFF_0000,
                scroll_nodes: vec![],
                layers: vec![LayerQuad {
                layer_id: 21,
                scroll_id: 0,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                clip_rect: Some(Rect::new(0.0, 0.0, 300.0, 40.0)),
                kind: LayerQuadKind::SolidColor {
                    rect: Rect::xywh(0.0, 0.0, 300.0, 60.0),
                    color: 0xFF00_FF00,
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: None,
            }],
                text_caret: None,
            },
        );

        // Case 1: Unpinned sticky iframe (scroll_y=50 < start_y=100): keeps document-space clips
        // for both iframe and clipped child so they move cleanly during optimistic scroll.
        composer.update_scene(
            root_tok,
            1,
            RendererScene {
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 1.0,
                clear_color: 0xFFFF_FFFF,
                scroll_nodes: vec![ScrollNode {
                scroll_id: 1,
                parent_scroll_id: 0,
                viewport_rect: Rect::xywh(0.0, 0.0, 800.0, 600.0),
                content_w: 800.0,
                content_h: 2000.0,
                scroll_x: 0.0,
                scroll_y: 50.0,
                input: None,
            }],
                layers: vec![LayerQuad {
                layer_id: 1,
                scroll_id: 1,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform: [1.0, 0.0, 0.0, 0.0, 1.0, 100.0],
                clip_rect: None,
                kind: LayerQuadKind::ExternalTexture {
                    surface_id: child_tok,
                    dst_rect: Rect::xywh(0.0, 0.0, 300.0, 60.0),
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: Some(bvs_proto::StickyConstraint {
                    scroll_id: 1,
                    start_x: 0.0,
                    end_x: 0.0,
                    start_y: 100.0,
                    end_y: 500.0,
                }),
            }],
                text_caret: None,
            },
        );
        let ServerMessage::SceneFrame { layers, .. } = composer.compose(1).unwrap() else {
            panic!("expected SceneFrame");
        };
        assert_eq!(layers.len(), 2);
        assert_eq!(layers[0].clip_scroll_id, 1);
        assert_eq!(layers[0].clip_rect, Some(Rect::new(0.0, 100.0, 300.0, 160.0)));
        assert_eq!(layers[1].clip_scroll_id, 1);
        assert_eq!(layers[1].clip_rect, Some(Rect::new(0.0, 100.0, 300.0, 140.0)));

        // Case 2: Pinned sticky iframe (scroll_y=200 inside [100..500]): both iframe and clipped
        // child switch consistently to screen-space clips [0..60] and [0..40].
        composer.update_scene(
            root_tok,
            2,
            RendererScene {
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 1.0,
                clear_color: 0xFFFF_FFFF,
                scroll_nodes: vec![ScrollNode {
                scroll_id: 1,
                parent_scroll_id: 0,
                viewport_rect: Rect::xywh(0.0, 0.0, 800.0, 600.0),
                content_w: 800.0,
                content_h: 2000.0,
                scroll_x: 0.0,
                scroll_y: 200.0,
                input: None,
            }],
                layers: vec![LayerQuad {
                layer_id: 1,
                scroll_id: 1,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform: [1.0, 0.0, 0.0, 0.0, 1.0, 100.0],
                clip_rect: None,
                kind: LayerQuadKind::ExternalTexture {
                    surface_id: child_tok,
                    dst_rect: Rect::xywh(0.0, 0.0, 300.0, 60.0),
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: Some(bvs_proto::StickyConstraint {
                    scroll_id: 1,
                    start_x: 0.0,
                    end_x: 0.0,
                    start_y: 100.0,
                    end_y: 500.0,
                }),
            }],
                text_caret: None,
            },
        );

        let ServerMessage::SceneFrame { layers, .. } = composer.compose(2).unwrap() else {
            panic!("expected SceneFrame");
        };
        assert_eq!(layers.len(), 2);
        assert_eq!(layers[0].clip_scroll_id, 0);
        assert_eq!(layers[0].clip_rect, Some(Rect::new(0.0, 0.0, 300.0, 60.0)));
        assert_eq!(layers[1].clip_scroll_id, 0);
        assert_eq!(layers[1].clip_rect, Some(Rect::new(0.0, 0.0, 300.0, 40.0)));
    }
}
