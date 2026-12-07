use std::collections::{HashMap, HashSet};

use bvs_proto::{BlendMode, LayerQuad, LayerQuadKind, Matrix2d, Rect, ScrollNode, ServerMessage};

#[derive(Clone)]
pub struct RendererScene {
    pub conn_id: u64,
    pub updated_tick: u64,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub dpr: f32,
    pub clear_color: u32,
    pub scroll_nodes: Vec<ScrollNode>,
    pub layers: Vec<LayerQuad>,
}

/// Composes multi-process Chromium renderer trees (main frame + cross-origin OOPIFs)
/// into a single unified, Z-ordered pure-vector BVS `SceneFrame`.
#[derive(Default)]
pub struct OopifComposer {
    scenes: HashMap<u64, RendererScene>,
    tick: u64,
    composed_seq: u64,
}

impl OopifComposer {
    #[allow(clippy::too_many_arguments)]
    pub fn update_scene(
        &mut self,
        embed_token_id: u64,
        conn_id: u64,
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        clear_color: u32,
        scroll_nodes: Vec<ScrollNode>,
        layers: Vec<LayerQuad>,
    ) {
        self.tick += 1;
        self.scenes.insert(
            embed_token_id,
            RendererScene {
                conn_id,
                updated_tick: self.tick,
                viewport_w,
                viewport_h,
                dpr,
                clear_color,
                scroll_nodes,
                layers,
            },
        );
    }

    pub fn remove_connection(&mut self, conn_id: u64) -> bool {
        let before = self.scenes.len();
        self.scenes.retain(|_, s| s.conn_id != conn_id);
        self.scenes.len() != before
    }

    /// Selects the root (main-frame) scene and recursively inlines all embedded OOPIF child scenes.
    pub fn compose(&mut self, ack_input_seq: u64) -> Option<ServerMessage> {
        let root_token = self.select_root_token()?;
        let root = self.scenes.get(&root_token)?.clone();

        let mut out_layers = Vec::with_capacity(root.layers.len() + 8);
        let mut visited = HashSet::new();
        visited.insert(root_token);

        let root_scrolls: HashMap<u32, (f32, f32)> = root
            .scroll_nodes
            .iter()
            .map(|s| (s.scroll_id, (s.scroll_x, s.scroll_y)))
            .collect();

        for layer in &root.layers {
            self.emit_layer(
                layer,
                [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                None,
                1.0,
                0,
                0,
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
        })
    }

    fn select_root_token(&self) -> Option<u64> {
        if self.scenes.is_empty() {
            return None;
        }
        // Collect all embed_token_ids referenced as child SurfaceLayers by any live scene.
        let mut referenced_children: HashSet<u64> = HashSet::new();
        for scene in self.scenes.values() {
            for layer in &scene.layers {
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
        outer_clip: Option<Rect>,
        outer_opacity: f32,
        inherited_scroll_id: u32,
        inherited_clip_scroll_id: u32,
        current_scrolls: &HashMap<u32, (f32, f32)>,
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
            && let Some(child) = self.scenes.get(&surface_id)
        {
            visited.insert(surface_id);

            let eff_scroll_id = if depth == 0 {
                layer.scroll_id
            } else {
                inherited_scroll_id
            };
            let eff_clip_scroll_id = if depth == 0 {
                layer.clip_scroll_id
            } else {
                inherited_clip_scroll_id
            };

            let mut local_xform = layer.transform;
            if depth > 0
                && let Some(&(sx, sy)) = current_scrolls.get(&layer.scroll_id)
            {
                local_xform[2] -= sx;
                local_xform[5] -= sy;
            }
            let combined_xform = mat_mul(outer_xform, local_xform);

            // Compute iframe viewport clip (accounting for current root scroll offset when depth == 0).
            let mut clip_xform = combined_xform;
            if depth == 0
                && let Some(&(sx, sy)) = current_scrolls.get(&layer.scroll_id)
            {
                clip_xform[2] -= sx;
                clip_xform[5] -= sy;
            }
            let mut iframe_clip = map_rect(clip_xform, dst_rect);
            if let Some(lc) = layer.clip_rect {
                let mapped_lc = if depth == 0 {
                    lc
                } else {
                    map_rect(outer_xform, lc)
                };
                iframe_clip = intersect_rect(iframe_clip, mapped_lc);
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
                    sticky: layer.sticky,
                });
            }

            let child_scrolls: HashMap<u32, (f32, f32)> = child
                .scroll_nodes
                .iter()
                .map(|s| (s.scroll_id, (s.scroll_x, s.scroll_y)))
                .collect();

            for cl in &child.layers {
                self.emit_layer(
                    cl,
                    combined_xform,
                    Some(iframe_clip),
                    eff_opacity,
                    eff_scroll_id,
                    eff_clip_scroll_id,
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
        if let Some(&(sx, sy)) = current_scrolls.get(&layer.scroll_id) {
            local_xform[2] -= sx;
            local_xform[5] -= sy;
        }
        let combined_xform = mat_mul(outer_xform, local_xform);

        let mut eff_clip = outer_clip;
        if let Some(lc) = layer.clip_rect {
            let mapped = map_rect(outer_xform, lc);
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
            sticky: None,
        });
    }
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
            300.0,
            200.0,
            1.0,
            0xFF1E_293B,
            vec![],
            vec![LayerQuad {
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
        );

        // Parent root frame embeds child OOPIF at (100, 50) and a <video> surface at (500, 50)
        composer.update_scene(
            root_tok,
            1,
            1280.0,
            800.0,
            1.0,
            0xFFFF_FFFF,
            vec![],
            vec![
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
}
