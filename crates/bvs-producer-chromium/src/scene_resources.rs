//! The resources a scene draws: what a page-scoped subscriber of a [`SessionSink`] is sent
//! when it starts to see a page, instead of everything the session still holds, some of which
//! earlier pages drew (see `PageScope`).
//!
//! [`SessionSink`]: crate::SessionSink

use std::collections::HashSet;

use bvs_proto::{LayerQuadKind, PaintOp, PaintShader, ServerMessage, decode_server_message};

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct SceneResources {
    pub fonts: HashSet<u64>,
    pub images: HashSet<u64>,
    pub display_lists: HashSet<u64>,
    /// External textures and video surfaces.
    pub surfaces: HashSet<u64>,
    /// What the letters typed next look like (see `TextCaret`).
    pub alphabet: Option<u64>,
}

/// The resources the encoded `SceneFrame` `scene` draws: its layers' display lists and surfaces,
/// and, through `display_list` (an encoded `DefineDisplayList` by id), the fonts, images and
/// picture-shader display lists those draw. A frame that does not decode draws nothing.
pub(crate) fn scene_resources<'a>(
    scene: &[u8],
    display_list: impl Fn(u64) -> Option<&'a [u8]>,
) -> SceneResources {
    let mut found = SceneResources::default();
    let Ok(ServerMessage::SceneFrame { layers, text_caret, .. }) = decode_server_message(scene)
    else {
        return found;
    };
    found.alphabet = text_caret.map(|caret| caret.alphabet_id);
    let mut pending = Vec::new();
    for layer in &layers {
        match layer.kind {
            LayerQuadKind::DisplayList { display_list_id } => pending.push(display_list_id),
            LayerQuadKind::ExternalTexture { surface_id, .. } => {
                found.surfaces.insert(surface_id);
            }
            LayerQuadKind::SolidColor { .. } => {}
        }
    }
    while let Some(id) = pending.pop() {
        if !found.display_lists.insert(id) {
            continue;
        }
        let Some(Ok(ServerMessage::DefineDisplayList { ops, .. })) =
            display_list(id).map(decode_server_message)
        else {
            continue;
        };
        for op in &ops {
            let shader = match op {
                PaintOp::DrawImageRect { image_id, .. } => {
                    found.images.insert(*image_id);
                    None
                }
                PaintOp::DrawGlyphs { font_id, paint, .. } | PaintOp::DrawText { font_id, paint, .. } => {
                    found.fonts.insert(*font_id);
                    paint.shader.as_ref()
                }
                PaintOp::DrawRect { paint, .. }
                | PaintOp::DrawRRect { paint, .. }
                | PaintOp::DrawDRRect { paint, .. }
                | PaintOp::DrawOval { paint, .. }
                | PaintOp::DrawCircle { paint, .. }
                | PaintOp::DrawLine { paint, .. }
                | PaintOp::DrawPath { paint, .. } => paint.shader.as_ref(),
                _ => None,
            };
            match shader {
                Some(PaintShader::Image { image_id, .. }) => {
                    found.images.insert(*image_id);
                }
                Some(PaintShader::Picture { display_list_id, .. }) => pending.push(*display_list_id),
                _ => {}
            }
        }
    }
    found
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use bvs_proto::{
        BlendMode, IDENTITY_MATRIX, LayerQuad, Paint, Rect, TileMode, encode_server_message,
    };
    use std::collections::HashMap;

    pub(crate) fn scene_of(layers: Vec<LayerQuadKind>) -> Vec<u8> {
        encode_server_message(&ServerMessage::SceneFrame {
            frame_seq: 1,
            ack_input_seq: 0,
            viewport_w: 800.0,
            viewport_h: 600.0,
            dpr: 1.0,
            clear_color: 0xFFFF_FFFF,
            scroll_nodes: Vec::new(),
            layers: layers
                .into_iter()
                .enumerate()
                .map(|(i, kind)| LayerQuad {
                    layer_id: i as u32,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: IDENTITY_MATRIX,
                    clip_rect: None,
                    kind,
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                })
                .collect(),
            text_caret: None,
        })
    }

    pub(crate) fn display_list_of(id: u64, ops: Vec<PaintOp>) -> Vec<u8> {
        encode_server_message(&ServerMessage::DefineDisplayList {
            display_list_id: id,
            bounds: Rect::xywh(0.0, 0.0, 800.0, 600.0),
            ops,
        })
    }

    pub(crate) fn glyphs(font_id: u64) -> PaintOp {
        PaintOp::DrawGlyphs {
            font_id,
            size: 12.0,
            origin_x: 0.0,
            origin_y: 0.0,
            paint: Paint::fill(0xFF00_0000),
            glyphs: vec![1],
            positions: vec![0.0, 0.0],
        }
    }

    pub(crate) fn image(image_id: u64) -> PaintOp {
        PaintOp::DrawImageRect {
            image_id,
            src: Rect::xywh(0.0, 0.0, 1.0, 1.0),
            dst: Rect::xywh(0.0, 0.0, 1.0, 1.0),
            sampling: 0,
            alpha: 255,
        }
    }

    fn shaded(shader: PaintShader) -> PaintOp {
        let mut paint = Paint::fill(0xFF00_0000);
        paint.shader = Some(shader);
        PaintOp::DrawRect { rect: Rect::xywh(0.0, 0.0, 10.0, 10.0), paint }
    }

    #[test]
    fn finds_what_a_scene_draws_through_its_display_lists_and_nothing_else() {
        let identity = IDENTITY_MATRIX;
        let lists: HashMap<u64, Vec<u8>> = [
            (
                0x4000_0000_0000_0001,
                display_list_of(
                    0x4000_0000_0000_0001,
                    vec![
                        glyphs(10),
                        image(20),
                        shaded(PaintShader::Picture {
                            display_list_id: 0x5000_0000_0000_0001,
                            tile: Rect::xywh(0.0, 0.0, 4.0, 4.0),
                            tmx: TileMode::Repeat,
                            tmy: TileMode::Repeat,
                            matrix: identity,
                        }),
                    ],
                ),
            ),
            (
                0x5000_0000_0000_0001,
                display_list_of(
                    0x5000_0000_0000_0001,
                    vec![shaded(PaintShader::Image {
                        image_id: 21,
                        tmx: TileMode::Clamp,
                        tmy: TileMode::Clamp,
                        matrix: identity,
                    })],
                ),
            ),
            // Held from an earlier page, drawn by nothing in the scene.
            (0x4000_0000_0000_0009, display_list_of(0x4000_0000_0000_0009, vec![glyphs(11), image(22)])),
        ]
        .into_iter()
        .collect();
        let scene = scene_of(vec![
            LayerQuadKind::DisplayList { display_list_id: 0x4000_0000_0000_0001 },
            LayerQuadKind::SolidColor { rect: Rect::xywh(0.0, 0.0, 8.0, 8.0), color: 0xFF11_2233 },
            LayerQuadKind::ExternalTexture { surface_id: 7, dst_rect: Rect::xywh(0.0, 0.0, 8.0, 8.0) },
        ]);

        let found = scene_resources(&scene, |id| lists.get(&id).map(Vec::as_slice));
        assert_eq!(found.fonts, HashSet::from([10]));
        assert_eq!(found.images, HashSet::from([20, 21]));
        assert_eq!(
            found.display_lists,
            HashSet::from([0x4000_0000_0000_0001, 0x5000_0000_0000_0001])
        );
        assert_eq!(found.surfaces, HashSet::from([7]));
    }

    #[test]
    fn a_frame_that_is_not_a_scene_draws_nothing() {
        assert_eq!(scene_resources(b"not-a-scene", |_| None), SceneResources::default());
    }
}
