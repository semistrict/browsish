use std::collections::{HashMap, HashSet};
use std::time::Instant;

use bvs_proto::{
    BlendMode, CursorKind, CursorRegion, FontAxis, ImageEncoding, LayerQuad, LayerQuadKind,
    Matrix2d, Paint, PaintOp, PaintShader, PathVerb, Rect, ScrollNode, ServerMessage, TextureCodec,
    TileMode, CURSOR_REGION_EDITABLE, CURSOR_REGION_FIXED, CURSOR_REGION_PASS_THROUGH,
};
use skia_safe::canvas::{SaveLayerRec, SrcRectConstraint};
use skia_safe::font_arguments::variation_position::Coordinate;
use skia_safe::font_arguments::VariationPosition;
use skia_safe::gradient::{Colors as GradientColors, Gradient, Interpolation};
use skia_safe::{
    AlphaType, BlendMode as SkBlendMode, BlurStyle, Canvas, ClipOp, Color, Color4f, ColorSpace,
    ColorType, Data, FilterMode, Font, FontArguments, FontMgr, FourByteTag, Image, ImageInfo,
    MaskFilter, Matrix, MipmapMode, Paint as SkPaint, PaintStyle, Path, PathBuilder, PathEffect,
    PathFillType, Picture, PictureRecorder, Point, RRect, Rect as SkRect, SamplingOptions, Shader,
    TileMode as SkTileMode, Typeface, image_filters, images, shaders,
};

use crate::scroll::{SceneFit, ScrollPredictor, ViewZoom};

#[derive(Debug, Clone)]
pub struct CachedScene {
    pub frame_seq: u64,
    pub ack_input_seq: u64,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub dpr: f32,
    pub clear_color: u32,
    pub scroll_nodes: Vec<ScrollNode>,
    pub layers: Vec<LayerQuad>,
}

#[derive(Debug, Clone)]
struct PendingDl {
    id: u64,
    generation: u64,
    bounds: Rect,
    ops: Vec<PaintOp>,
}

#[derive(Debug, Clone, Copy)]
pub struct CursorHit {
    pub cursor: CursorKind,
    pub pass_through: bool,
    pub editable: bool,
}

#[derive(Debug, Default, Clone)]
pub struct RenderStats {
    pub fonts_cached: usize,
    pub images_cached: usize,
    pub pictures_cached: usize,
    pub layers: usize,
    pub frame_seq: u64,
    pub wire_bytes_total: u64,
    pub last_composite_ms: f32,
}

pub struct BvsRenderer {
    font_mgr: FontMgr,
    fallback_typeface: Option<Typeface>,
    typefaces: HashMap<u64, Typeface>,
    images: HashMap<u64, Image>,
    image_declared_dims: HashMap<u64, (u32, u32)>,
    external_textures: HashMap<u64, Image>,
    pictures: HashMap<u64, Picture>,
    picture_cull_rects: HashMap<u64, Rect>,
    dl_generation: HashMap<u64, u64>,
    next_dl_gen: u64,
    pending_image_deps: HashMap<u64, Vec<PendingDl>>,
    picture_deps: HashMap<u64, Vec<PendingDl>>,

    pub latest_scene: Option<CachedScene>,
    pub scroll: ScrollPredictor,
    pub zoom: ViewZoom,
    pub cursor_regions: Option<(f32, f32, Vec<CursorRegion>)>,
    pub last_server_cursor: CursorKind,
    pub dirty: bool,
    pub wire_bytes_total: u64,
    pub last_composite_ms: f32,
}

impl Default for BvsRenderer {
    fn default() -> Self {
        Self::new()
    }
}

impl BvsRenderer {
    pub fn new() -> Self {
        let font_mgr = FontMgr::new();
        let fallback_typeface = font_mgr
            .match_family_style("Helvetica Neue", skia_safe::FontStyle::normal())
            .or_else(|| font_mgr.match_family_style("Helvetica", skia_safe::FontStyle::normal()))
            .or_else(|| font_mgr.legacy_make_typeface(None, skia_safe::FontStyle::normal()));
        Self {
            font_mgr,
            fallback_typeface,
            typefaces: HashMap::new(),
            images: HashMap::new(),
            image_declared_dims: HashMap::new(),
            external_textures: HashMap::new(),
            pictures: HashMap::new(),
            picture_cull_rects: HashMap::new(),
            dl_generation: HashMap::new(),
            next_dl_gen: 1,
            pending_image_deps: HashMap::new(),
            picture_deps: HashMap::new(),
            latest_scene: None,
            scroll: ScrollPredictor::default(),
            zoom: ViewZoom::default(),
            cursor_regions: None,
            last_server_cursor: CursorKind::Default,
            dirty: false,
            wire_bytes_total: 0,
            last_composite_ms: 0.0,
        }
    }

    pub fn reset_for_reconnect(&mut self) {
        self.scroll.reset();
        self.zoom.reset();
        self.cursor_regions = None;
        self.latest_scene = None;
        self.dirty = true;
    }

    pub fn stats(&self) -> RenderStats {
        RenderStats {
            fonts_cached: self.typefaces.len(),
            images_cached: self.images.len(),
            pictures_cached: self.pictures.len(),
            layers: self.latest_scene.as_ref().map_or(0, |s| s.layers.len()),
            frame_seq: self.latest_scene.as_ref().map_or(0, |s| s.frame_seq),
            wire_bytes_total: self.wire_bytes_total,
            last_composite_ms: self.last_composite_ms,
        }
    }

    pub fn handle_message(&mut self, msg: ServerMessage, wire_bytes: usize) {
        self.wire_bytes_total = self.wire_bytes_total.saturating_add(wire_bytes as u64);
        match msg {
            ServerMessage::DefineFont {
                font_id,
                ttc_index,
                axes,
                data,
                ..
            } => {
                self.define_font(font_id, ttc_index, &axes, &data);
            }
            ServerMessage::DefineImage {
                image_id,
                encoding,
                width,
                height,
                data,
            } => {
                self.define_image(image_id, encoding, width, height, &data);
            }
            ServerMessage::DefineDisplayList {
                display_list_id,
                bounds,
                ops,
            } => {
                self.define_display_list(display_list_id, bounds, ops);
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for id in fonts {
                    self.typefaces.remove(&id);
                }
                for id in images {
                    self.images.remove(&id);
                    self.image_declared_dims.remove(&id);
                    self.pending_image_deps.remove(&id);
                }
                for id in display_lists {
                    self.pictures.remove(&id);
                    self.picture_cull_rects.remove(&id);
                    self.dl_generation.remove(&id);
                    self.picture_deps.remove(&id);
                }
            }
            ServerMessage::SceneFrame {
                frame_seq,
                ack_input_seq,
                viewport_w,
                viewport_h,
                dpr,
                clear_color,
                scroll_nodes,
                layers,
            } => {
                let now = Instant::now();
                self.scroll.sync_from_server(&scroll_nodes, ack_input_seq, now);
                self.latest_scene = Some(CachedScene {
                    frame_seq,
                    ack_input_seq,
                    viewport_w,
                    viewport_h,
                    dpr,
                    clear_color,
                    scroll_nodes,
                    layers,
                });
                self.dirty = true;
            }
            ServerMessage::UpdateExternalTexture {
                surface_id,
                codec,
                width,
                height,
                data,
                ..
            } => {
                self.update_external_texture(surface_id, codec, width, height, &data);
            }
            ServerMessage::CursorRegions {
                scroll_x,
                scroll_y,
                regions,
            } => {
                self.cursor_regions = Some((scroll_x, scroll_y, regions));
            }
            ServerMessage::PageMeta { cursor, .. } => {
                self.last_server_cursor = cursor;
            }
            _ => {}
        }
    }

    pub fn hit_test_cursor(&self, x: f32, y: f32) -> Option<CursorHit> {
        let (reg_sx, reg_sy, regions) = self.cursor_regions.as_ref()?;
        if regions.is_empty() {
            return None;
        }
        let (local_sx, local_sy) = self.scroll.document_scroll_offsets();
        let dx = local_sx - *reg_sx;
        let dy = local_sy - *reg_sy;
        for r in regions.iter().rev() {
            let fixed = (r.flags & CURSOR_REGION_FIXED) != 0;
            let px = if fixed { x } else { x + dx };
            let py = if fixed { y } else { y + dy };
            if r.rect.contains(px, py) {
                let editable = (r.flags & CURSOR_REGION_EDITABLE) != 0;
                if (r.flags & CURSOR_REGION_PASS_THROUGH) != 0 {
                    return Some(CursorHit {
                        cursor: self.last_server_cursor,
                        pass_through: true,
                        editable,
                    });
                }
                return Some(CursorHit {
                    cursor: r.cursor,
                    pass_through: false,
                    editable,
                });
            }
        }
        Some(CursorHit {
            cursor: CursorKind::Default,
            pass_through: false,
            editable: false,
        })
    }

    pub fn current_scene_fit(&self, view_w: f32, view_h: f32) -> SceneFit {
        match &self.latest_scene {
            Some(s) => SceneFit::compute(view_w, view_h, s.viewport_w, s.viewport_h),
            None => SceneFit {
                scale: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
                letterboxed: false,
            },
        }
    }

    pub fn composite(&mut self, canvas: &Canvas, view_w: f32, view_h: f32, dpr: f32) {
        let t0 = Instant::now();
        let Some(scene) = self.latest_scene.clone() else {
            canvas.clear(Color::from_argb(0xff, 0x12, 0x14, 0x1a));
            return;
        };

        let fit = SceneFit::compute(view_w, view_h, scene.viewport_w, scene.viewport_h);
        let zoom = self.zoom;

        canvas.save();
        if zoom.scale < 1.0 || fit.letterboxed {
            canvas.clear(argb_to_color(0xff070b14));
        } else {
            canvas.clear(argb_to_color(scene.clear_color));
        }

        canvas.scale((dpr, dpr));
        if (zoom.scale - 1.0).abs() > 1e-4 || zoom.pan_x != 0.0 || zoom.pan_y != 0.0 {
            canvas.translate((zoom.pan_x, zoom.pan_y));
            canvas.scale((zoom.scale, zoom.scale));
        }
        if fit.offset_x != 0.0 || fit.offset_y != 0.0 {
            canvas.translate((fit.offset_x, fit.offset_y));
        }
        if (fit.scale - 1.0).abs() > 1e-4 {
            canvas.scale((fit.scale, fit.scale));
        }

        if (zoom.scale < 1.0 || fit.letterboxed) && scene.viewport_w > 0.0 && scene.viewport_h > 0.0
        {
            let vp_rect = SkRect::from_ltrb(0.0, 0.0, scene.viewport_w, scene.viewport_h);
            canvas.clip_rect(vp_rect, ClipOp::Intersect, false);
            let mut bg = SkPaint::default();
            bg.set_color(argb_to_color(scene.clear_color));
            canvas.draw_rect(vp_rect, &bg);
        }

        for layer in &scene.layers {
            // Never apply destructive Porter-Duff mask blend modes directly onto flattened root.
            if matches!(
                layer.blend_mode,
                BlendMode::Clear | BlendMode::DstIn | BlendMode::DstOut
            ) {
                continue;
            }

            let [sx, kx, tx, ky, sy, ty] = layer.transform;
            let (off_x, off_y) = if layer.scroll_id != 0 {
                self.scroll.get_offset(layer.scroll_id)
            } else {
                (0.0, 0.0)
            };

            // Offscreen culling for unrotated DisplayList layers at 1x zoom.
            if let LayerQuadKind::DisplayList { display_list_id } = layer.kind {
                if !zoom.is_zoomed()
                    && kx == 0.0
                    && ky == 0.0
                    && sx > 0.0
                    && sy > 0.0
                    && layer.filter_blur_sigma == 0.0
                    && layer.backdrop_blur_sigma == 0.0
                {
                    if let Some(cr) = self.picture_cull_rects.get(&display_list_id) {
                        let l = cr.left * sx + tx - off_x;
                        let t = cr.top * sy + ty - off_y;
                        let r = cr.right * sx + tx - off_x;
                        let b = cr.bottom * sy + ty - off_y;
                        if r < 0.0 || b < 0.0 || l > scene.viewport_w || t > scene.viewport_h {
                            continue;
                        }
                    }
                }
            }

            canvas.save();

            if layer.clip_scroll_id != 0 {
                if let Some(snode) = self.scroll.get_node(layer.clip_scroll_id) {
                    canvas.clip_rect(to_sk_rect(snode.viewport_rect), ClipOp::Intersect, false);
                }
            }
            if let Some(clip) = layer.clip_rect {
                canvas.clip_rect(to_sk_rect(clip), ClipOp::Intersect, true);
            }

            if layer.scroll_id != 0 {
                canvas.translate((-off_x, -off_y));
            }
            if !is_identity_matrix(layer.transform) {
                canvas.concat(&to_sk_matrix(layer.transform));
            }

            let needs_layer = layer.opacity < 0.999
                || layer.blend_mode != BlendMode::SrcOver
                || layer.filter_blur_sigma > 0.0
                || layer.backdrop_blur_sigma > 0.0;

            if needs_layer {
                let mut lp = SkPaint::default();
                lp.set_alpha_f(layer.opacity.clamp(0.0, 1.0));
                if layer.blend_mode != BlendMode::SrcOver {
                    lp.set_blend_mode(to_sk_blend_mode(layer.blend_mode));
                }
                if layer.filter_blur_sigma > 0.0 {
                    if let Some(blur) = image_filters::blur(
                        (layer.filter_blur_sigma, layer.filter_blur_sigma),
                        SkTileMode::Decal,
                        None,
                        None,
                    ) {
                        lp.set_image_filter(blur);
                    }
                }
                let backdrop = if layer.backdrop_blur_sigma > 0.0 {
                    image_filters::blur(
                        (layer.backdrop_blur_sigma, layer.backdrop_blur_sigma),
                        SkTileMode::Clamp,
                        None,
                        None,
                    )
                } else {
                    None
                };
                let bounds = if layer.backdrop_blur_sigma > 0.0 {
                    match layer.kind {
                        LayerQuadKind::DisplayList { display_list_id } => {
                            self.pictures.get(&display_list_id).map(|p| p.cull_rect())
                        }
                        LayerQuadKind::SolidColor { rect, .. } => Some(to_sk_rect(rect)),
                        LayerQuadKind::ExternalTexture { dst_rect, .. } => {
                            Some(to_sk_rect(dst_rect))
                        }
                    }
                } else {
                    None
                };
                let mut rec = SaveLayerRec::default().paint(&lp);
                if let Some(ref b) = bounds {
                    rec = rec.bounds(b);
                }
                if let Some(ref bf) = backdrop {
                    rec = rec.backdrop(bf);
                }
                canvas.save_layer(&rec);
            }

            match layer.kind {
                LayerQuadKind::DisplayList { display_list_id } => {
                    if let Some(pic) = self.pictures.get(&display_list_id) {
                        canvas.draw_picture(pic, None, None);
                    }
                }
                LayerQuadKind::SolidColor { rect, color } => {
                    let mut p = SkPaint::default();
                    p.set_color(argb_to_color(color));
                    canvas.draw_rect(to_sk_rect(rect), &p);
                }
                LayerQuadKind::ExternalTexture {
                    surface_id,
                    dst_rect,
                } => {
                    if let Some(tex) = self.external_textures.get(&surface_id) {
                        let mut p = SkPaint::default();
                        p.set_anti_alias(true);
                        let src = SkRect::from_wh(tex.width() as f32, tex.height() as f32);
                        canvas.draw_image_rect_with_sampling_options(
                            tex,
                            Some((&src, SrcRectConstraint::Fast)),
                            to_sk_rect(dst_rect),
                            SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
                            &p,
                        );
                    }
                }
            }

            if needs_layer {
                canvas.restore();
            }
            canvas.restore();
        }

        canvas.restore();
        self.dirty = false;
        self.last_composite_ms = t0.elapsed().as_secs_f32() * 1000.0;
    }

    fn define_font(&mut self, font_id: u64, ttc_index: u32, axes: &[FontAxis], data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let Some(base) = self.font_mgr.new_from_data(Data::new_copy(data), Some(ttc_index)) else {
            tracing::debug!(font_id, ttc_index, len = data.len(), "failed to decode font");
            return;
        };
        let tf = if !axes.is_empty() {
            let coords: Vec<Coordinate> = axes
                .iter()
                .map(|a| Coordinate {
                    axis: FourByteTag::new(a.tag),
                    value: a.value,
                })
                .collect();
            let args = FontArguments::new().set_variation_design_position(VariationPosition {
                coordinates: &coords,
            });
            base.clone_with_arguments(&args).unwrap_or(base)
        } else {
            base
        };
        self.typefaces.insert(font_id, tf);
        self.dirty = true;
    }

    fn define_image(
        &mut self,
        image_id: u64,
        encoding: ImageEncoding,
        width: u32,
        height: u32,
        data: &[u8],
    ) {
        if width > 0 && height > 0 {
            self.image_declared_dims.insert(image_id, (width, height));
        }
        let img = match encoding {
            ImageEncoding::Rgba8888 => {
                let info = ImageInfo::new(
                    (width as i32, height as i32),
                    ColorType::RGBA8888,
                    AlphaType::Unpremul,
                    Some(ColorSpace::new_srgb()),
                );
                images::raster_from_data(&info, Data::new_copy(data), (width as usize) * 4)
            }
            _ => Image::from_encoded(Data::new_copy(data)),
        };
        if let Some(img) = img {
            self.commit_decoded_image(image_id, img);
        } else {
            tracing::debug!(image_id, ?encoding, len = data.len(), "failed to decode image");
        }
    }

    fn update_external_texture(
        &mut self,
        surface_id: u64,
        codec: TextureCodec,
        width: u32,
        height: u32,
        data: &[u8],
    ) {
        let img = match codec {
            TextureCodec::Rgba8888 => {
                let info = ImageInfo::new(
                    (width as i32, height as i32),
                    ColorType::RGBA8888,
                    AlphaType::Unpremul,
                    Some(ColorSpace::new_srgb()),
                );
                images::raster_from_data(&info, Data::new_copy(data), (width as usize) * 4)
            }
            TextureCodec::Jpeg | TextureCodec::Webp | TextureCodec::Png => {
                Image::from_encoded(Data::new_copy(data))
            }
            TextureCodec::H264 | TextureCodec::Vp8 | TextureCodec::Vp9 => {
                // Hardware video decode (VideoToolbox) is planned for Phase 2.
                None
            }
        };
        if let Some(img) = img {
            self.external_textures.insert(surface_id, img);
            self.dirty = true;
        }
    }

    fn commit_decoded_image(&mut self, image_id: u64, img: Image) {
        self.images.insert(image_id, img);
        if let Some(deps) = self.pending_image_deps.remove(&image_id) {
            let mut rebuilt = Vec::new();
            for dep in deps {
                if self.rebuild_dl_if_current(&dep) {
                    rebuilt.push(dep.id);
                }
            }
            let mut visited: HashSet<u64> = rebuilt.iter().copied().collect();
            let mut idx = 0;
            while idx < rebuilt.len() {
                let child_id = rebuilt[idx];
                idx += 1;
                if let Some(parents) = self.picture_deps.remove(&child_id) {
                    let mut still_live = Vec::new();
                    for p in parents {
                        if self.dl_generation.get(&p.id).copied() != Some(p.generation) {
                            continue;
                        }
                        if !visited.contains(&p.id) && self.rebuild_dl_if_current(&p) {
                            visited.insert(p.id);
                            rebuilt.push(p.id);
                        }
                        still_live.push(p);
                    }
                    if !still_live.is_empty() {
                        self.picture_deps.insert(child_id, still_live);
                    }
                }
            }
        }
        self.dirty = true;
    }

    fn rebuild_dl_if_current(&mut self, dep: &PendingDl) -> bool {
        if self.dl_generation.get(&dep.id).copied() != Some(dep.generation)
            || !self.pictures.contains_key(&dep.id)
        {
            return false;
        }
        if let Some(pic) =
            self.compile_display_list(dep.id, dep.generation, dep.bounds, &dep.ops)
        {
            self.store_picture(dep.id, pic);
            return true;
        }
        false
    }

    fn define_display_list(&mut self, id: u64, bounds: Rect, ops: Vec<PaintOp>) {
        let generation = self.next_dl_gen;
        self.next_dl_gen += 1;
        self.dl_generation.insert(id, generation);
        if let Some(pic) = self.compile_display_list(id, generation, bounds, &ops) {
            self.store_picture(id, pic);
        }
        self.dirty = true;
    }

    fn store_picture(&mut self, id: u64, pic: Picture) {
        let cr = pic.cull_rect();
        self.picture_cull_rects
            .insert(id, Rect::new(cr.left, cr.top, cr.right, cr.bottom));
        self.pictures.insert(id, pic);
    }

    fn compile_display_list(
        &mut self,
        id: u64,
        generation: u64,
        bounds: Rect,
        ops: &[PaintOp],
    ) -> Option<Picture> {
        let mut missing_images = Vec::new();
        let mut picture_refs = Vec::new();
        for op in ops {
            match op {
                PaintOp::DrawImageRect { image_id, .. } => {
                    if !self.images.contains_key(image_id) {
                        missing_images.push(*image_id);
                    }
                }
                _ => {
                    if let Some(paint) = op_paint(op) {
                        match &paint.shader {
                            Some(PaintShader::Image { image_id, .. }) => {
                                if !self.images.contains_key(image_id) {
                                    missing_images.push(*image_id);
                                }
                            }
                            Some(PaintShader::Picture {
                                display_list_id, ..
                            }) => {
                                picture_refs.push(*display_list_id);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        if !missing_images.is_empty() {
            let entry = PendingDl {
                id,
                generation,
                bounds,
                ops: ops.to_vec(),
            };
            for img_id in missing_images {
                let list = self.pending_image_deps.entry(img_id).or_default();
                if let Some(slot) = list.iter_mut().find(|d| d.id == id) {
                    *slot = entry.clone();
                } else {
                    list.push(entry.clone());
                }
            }
        }
        if !picture_refs.is_empty() {
            let entry = PendingDl {
                id,
                generation,
                bounds,
                ops: ops.to_vec(),
            };
            for child_id in picture_refs {
                let list = self.picture_deps.entry(child_id).or_default();
                if let Some(slot) = list.iter_mut().find(|d| d.id == id) {
                    *slot = entry.clone();
                } else {
                    list.push(entry.clone());
                }
            }
        }

        let mut recorder = PictureRecorder::new();
        let canvas = recorder.begin_recording(to_sk_rect(bounds), true);
        for op in ops {
            self.replay_op(canvas, op);
        }
        recorder.finish_recording_as_picture(None)
    }

    fn font_for(&self, font_id: u64, size: f32) -> Font {
        let tf = self
            .typefaces
            .get(&font_id)
            .or(self.fallback_typeface.as_ref());
        let mut font = match tf {
            Some(tf) => Font::from_typeface(tf, size),
            None => Font::default(),
        };
        font.set_subpixel(true);
        font.set_edging(skia_safe::font::Edging::SubpixelAntiAlias);
        font
    }

    fn build_paint(&self, paint: &Paint) -> SkPaint {
        let mut sk = SkPaint::default();
        sk.set_anti_alias(paint.antialias);
        sk.set_color4f(argb_to_color4f(paint.color), None);
        sk.set_style(if paint.stroke {
            PaintStyle::Stroke
        } else {
            PaintStyle::Fill
        });
        if paint.stroke {
            sk.set_stroke_width(paint.stroke_width);
        }
        if paint.blend_mode != BlendMode::SrcOver {
            sk.set_blend_mode(to_sk_blend_mode(paint.blend_mode));
        }
        if let Some(shader) = &paint.shader {
            if let Some(sk_shader) = self.build_shader(shader) {
                sk.set_shader(sk_shader);
            }
        }
        if let Some(sigma) = paint.blur_sigma {
            if sigma > 0.0 {
                if let Some(mf) = MaskFilter::blur(BlurStyle::Normal, sigma, true) {
                    sk.set_mask_filter(mf);
                }
            }
        }
        if let Some(dash) = &paint.dash {
            if dash.intervals.len() >= 2 {
                if let Some(pe) = PathEffect::dash(&dash.intervals, dash.phase) {
                    sk.set_path_effect(pe);
                }
            }
        }
        sk
    }

    fn build_shader(&self, shader: &PaintShader) -> Option<Shader> {
        match shader {
            PaintShader::Linear(g) => {
                let colors: Vec<Color4f> = g.colors.iter().map(|&c| argb_to_color4f(c)).collect();
                let pos = (!g.positions.is_empty()).then_some(g.positions.as_slice());
                let mat = (!is_identity_matrix(g.matrix)).then(|| to_sk_matrix(g.matrix));
                let gc = GradientColors::new(&colors, pos, to_sk_tile_mode(g.tile_mode), None);
                let grad = Gradient::new(gc, Interpolation::default());
                shaders::linear_gradient(
                    (Point::new(g.x0, g.y0), Point::new(g.x1, g.y1)),
                    &grad,
                    mat.as_ref(),
                )
            }
            PaintShader::Radial(g) => {
                let colors: Vec<Color4f> = g.colors.iter().map(|&c| argb_to_color4f(c)).collect();
                let pos = (!g.positions.is_empty()).then_some(g.positions.as_slice());
                let mat = (!is_identity_matrix(g.matrix)).then(|| to_sk_matrix(g.matrix));
                let gc = GradientColors::new(&colors, pos, to_sk_tile_mode(g.tile_mode), None);
                let grad = Gradient::new(gc, Interpolation::default());
                shaders::radial_gradient((Point::new(g.cx, g.cy), g.radius), &grad, mat.as_ref())
            }
            PaintShader::Conical(g) => {
                let colors: Vec<Color4f> = g.colors.iter().map(|&c| argb_to_color4f(c)).collect();
                let pos = (!g.positions.is_empty()).then_some(g.positions.as_slice());
                let mat = (!is_identity_matrix(g.matrix)).then(|| to_sk_matrix(g.matrix));
                let gc = GradientColors::new(&colors, pos, to_sk_tile_mode(g.tile_mode), None);
                let grad = Gradient::new(gc, Interpolation::default());
                shaders::two_point_conical_gradient(
                    (Point::new(g.start_x, g.start_y), g.start_r),
                    (Point::new(g.end_x, g.end_y), g.end_r),
                    &grad,
                    mat.as_ref(),
                )
            }
            PaintShader::Sweep(g) => {
                let colors: Vec<Color4f> = g.colors.iter().map(|&c| argb_to_color4f(c)).collect();
                let pos = (!g.positions.is_empty()).then_some(g.positions.as_slice());
                let mat = (!is_identity_matrix(g.matrix)).then(|| to_sk_matrix(g.matrix));
                let gc = GradientColors::new(&colors, pos, to_sk_tile_mode(g.tile_mode), None);
                let grad = Gradient::new(gc, Interpolation::default());
                shaders::sweep_gradient(
                    Point::new(g.cx, g.cy),
                    (g.start_angle, g.end_angle),
                    &grad,
                    mat.as_ref(),
                )
            }
            PaintShader::Image {
                image_id,
                tmx,
                tmy,
                matrix,
            } => {
                let img = self.images.get(image_id)?;
                let adj = image_shader_matrix(
                    *matrix,
                    self.image_declared_dims.get(image_id).copied(),
                    img.width() as u32,
                    img.height() as u32,
                );
                let mat = (!is_identity_matrix(adj)).then(|| to_sk_matrix(adj));
                img.to_shader(
                    (to_sk_tile_mode(*tmx), to_sk_tile_mode(*tmy)),
                    SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
                    mat.as_ref(),
                )
            }
            PaintShader::Picture {
                display_list_id,
                tile,
                tmx,
                tmy,
                matrix,
            } => {
                let pic = self.pictures.get(display_list_id)?;
                let mat = (!is_identity_matrix(*matrix)).then(|| to_sk_matrix(*matrix));
                let tile_rect = to_sk_rect(*tile);
                Some(pic.to_shader(
                    (to_sk_tile_mode(*tmx), to_sk_tile_mode(*tmy)),
                    FilterMode::Linear,
                    mat.as_ref(),
                    Some(&tile_rect),
                ))
            }
        }
    }

    fn replay_op(&self, canvas: &Canvas, op: &PaintOp) {
        match op {
            PaintOp::Save => {
                canvas.save();
            }
            PaintOp::Restore => {
                canvas.restore();
            }
            PaintOp::SaveLayer {
                bounds,
                alpha,
                blend_mode,
                blur_sigma,
            } => {
                let mut p = SkPaint::default();
                p.set_alpha(*alpha);
                p.set_blend_mode(to_sk_blend_mode(*blend_mode));
                if *blur_sigma > 0.0 {
                    if let Some(blur) = image_filters::blur(
                        (*blur_sigma, *blur_sigma),
                        SkTileMode::Decal,
                        None,
                        None,
                    ) {
                        p.set_image_filter(blur);
                    }
                }
                let b = bounds.map(to_sk_rect);
                let mut rec = SaveLayerRec::default().paint(&p);
                if let Some(ref r) = b {
                    rec = rec.bounds(r);
                }
                canvas.save_layer(&rec);
            }
            PaintOp::Translate { dx, dy } => {
                canvas.translate((*dx, *dy));
            }
            PaintOp::Scale { sx, sy } => {
                canvas.scale((*sx, *sy));
            }
            PaintOp::ConcatMatrix { matrix } => {
                canvas.concat(&to_sk_matrix(*matrix));
            }
            PaintOp::ClipRect {
                rect,
                antialias,
                difference,
            } => {
                canvas.clip_rect(
                    to_sk_rect(*rect),
                    if *difference {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    *antialias,
                );
            }
            PaintOp::ClipRRect {
                rect,
                rx,
                ry,
                antialias,
                difference,
            } => {
                canvas.clip_rrect(
                    RRect::new_rect_xy(to_sk_rect(*rect), *rx, *ry),
                    if *difference {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    *antialias,
                );
            }
            PaintOp::ClipPath {
                verbs,
                points,
                antialias,
                difference,
                even_odd,
                inverse,
            } => {
                let path = build_path(verbs, points, *even_odd);
                let is_diff = *difference != *inverse;
                canvas.clip_path(
                    &path,
                    if is_diff {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    *antialias,
                );
            }
            PaintOp::DrawRect { rect, paint } => {
                canvas.draw_rect(to_sk_rect(*rect), &self.build_paint(paint));
            }
            PaintOp::DrawRRect {
                rect,
                rx,
                ry,
                paint,
            } => {
                canvas.draw_rrect(
                    RRect::new_rect_xy(to_sk_rect(*rect), *rx, *ry),
                    &self.build_paint(paint),
                );
            }
            PaintOp::DrawDRRect {
                outer,
                outer_rx,
                outer_ry,
                inner,
                inner_rx,
                inner_ry,
                paint,
            } => {
                canvas.draw_drrect(
                    RRect::new_rect_xy(to_sk_rect(*outer), *outer_rx, *outer_ry),
                    RRect::new_rect_xy(to_sk_rect(*inner), *inner_rx, *inner_ry),
                    &self.build_paint(paint),
                );
            }
            PaintOp::DrawOval { rect, paint } => {
                canvas.draw_oval(to_sk_rect(*rect), &self.build_paint(paint));
            }
            PaintOp::DrawCircle {
                cx,
                cy,
                radius,
                paint,
            } => {
                canvas.draw_circle((*cx, *cy), *radius, &self.build_paint(paint));
            }
            PaintOp::DrawLine {
                x0,
                y0,
                x1,
                y1,
                paint,
            } => {
                canvas.draw_line((*x0, *y0), (*x1, *y1), &self.build_paint(paint));
            }
            PaintOp::DrawPath {
                verbs,
                points,
                even_odd,
                inverse,
                paint,
            } => {
                let path = build_path(verbs, points, *even_odd);
                let sk_paint = self.build_paint(paint);
                if *inverse {
                    canvas.save();
                    canvas.clip_path(&path, ClipOp::Difference, paint.antialias);
                    canvas.draw_paint(&sk_paint);
                    canvas.restore();
                } else {
                    canvas.draw_path(&path, &sk_paint);
                }
            }
            PaintOp::DrawImageRect {
                image_id,
                src,
                dst,
                sampling,
                alpha,
            } => {
                let Some(img) = self.images.get(image_id) else {
                    return;
                };
                let adj_src = image_source_rect(
                    *src,
                    self.image_declared_dims.get(image_id).copied(),
                    img.width() as u32,
                    img.height() as u32,
                );
                let sk_src = to_sk_rect(adj_src);
                let mut p = SkPaint::default();
                p.set_alpha(*alpha);
                let filter = if *sampling == 0 {
                    FilterMode::Nearest
                } else {
                    FilterMode::Linear
                };
                canvas.draw_image_rect_with_sampling_options(
                    img,
                    Some((&sk_src, SrcRectConstraint::Fast)),
                    to_sk_rect(*dst),
                    SamplingOptions::new(filter, MipmapMode::None),
                    &p,
                );
            }
            PaintOp::DrawGlyphs {
                font_id,
                size,
                origin_x,
                origin_y,
                paint,
                glyphs,
                positions,
            } => {
                if glyphs.is_empty() || positions.len() < glyphs.len() * 2 {
                    return;
                }
                let font = self.font_for(*font_id, *size);
                let sk_paint = self.build_paint(paint);
                let pts: Vec<Point> = positions
                    .chunks_exact(2)
                    .take(glyphs.len())
                    .map(|c| Point::new(c[0], c[1]))
                    .collect();
                canvas.draw_glyphs_at(
                    glyphs,
                    pts.as_slice(),
                    Point::new(*origin_x, *origin_y),
                    &font,
                    &sk_paint,
                );
            }
            PaintOp::DrawText {
                font_id,
                size,
                x,
                y,
                paint,
                text,
            } => {
                let font = self.font_for(*font_id, *size);
                let sk_paint = self.build_paint(paint);
                canvas.draw_str(text, (*x, *y), &font, &sk_paint);
            }
        }
    }
}

fn op_paint(op: &PaintOp) -> Option<&Paint> {
    match op {
        PaintOp::DrawRect { paint, .. }
        | PaintOp::DrawRRect { paint, .. }
        | PaintOp::DrawDRRect { paint, .. }
        | PaintOp::DrawOval { paint, .. }
        | PaintOp::DrawCircle { paint, .. }
        | PaintOp::DrawLine { paint, .. }
        | PaintOp::DrawPath { paint, .. }
        | PaintOp::DrawGlyphs { paint, .. }
        | PaintOp::DrawText { paint, .. } => Some(paint),
        _ => None,
    }
}

fn build_path(verbs: &[PathVerb], points: &[f32], even_odd: bool) -> Path {
    let mut pb = PathBuilder::new_with_fill_type(if even_odd {
        PathFillType::EvenOdd
    } else {
        PathFillType::Winding
    });
    let mut pi = 0usize;
    for verb in verbs {
        match verb {
            PathVerb::Move => {
                if pi + 1 < points.len() {
                    pb.move_to((points[pi], points[pi + 1]));
                }
                pi += 2;
            }
            PathVerb::Line => {
                if pi + 1 < points.len() {
                    pb.line_to((points[pi], points[pi + 1]));
                }
                pi += 2;
            }
            PathVerb::Quad => {
                if pi + 3 < points.len() {
                    pb.quad_to(
                        (points[pi], points[pi + 1]),
                        (points[pi + 2], points[pi + 3]),
                    );
                }
                pi += 4;
            }
            PathVerb::Cubic => {
                if pi + 5 < points.len() {
                    pb.cubic_to(
                        (points[pi], points[pi + 1]),
                        (points[pi + 2], points[pi + 3]),
                        (points[pi + 4], points[pi + 5]),
                    );
                }
                pi += 6;
            }
            PathVerb::Close => {
                pb.close();
            }
        }
    }
    pb.detach()
}

fn argb_to_color(argb: u32) -> Color {
    Color::from_argb(
        ((argb >> 24) & 0xff) as u8,
        ((argb >> 16) & 0xff) as u8,
        ((argb >> 8) & 0xff) as u8,
        (argb & 0xff) as u8,
    )
}

fn argb_to_color4f(argb: u32) -> Color4f {
    Color4f::new(
        ((argb >> 16) & 0xff) as f32 / 255.0,
        ((argb >> 8) & 0xff) as f32 / 255.0,
        (argb & 0xff) as f32 / 255.0,
        ((argb >> 24) & 0xff) as f32 / 255.0,
    )
}

fn to_sk_rect(r: Rect) -> SkRect {
    SkRect::from_ltrb(r.left, r.top, r.right, r.bottom)
}

fn is_identity_matrix(m: Matrix2d) -> bool {
    m[0] == 1.0 && m[1] == 0.0 && m[2] == 0.0 && m[3] == 0.0 && m[4] == 1.0 && m[5] == 0.0
}

fn to_sk_matrix(m: Matrix2d) -> Matrix {
    Matrix::new_all(m[0], m[1], m[2], m[3], m[4], m[5], 0.0, 0.0, 1.0)
}

fn to_sk_tile_mode(m: TileMode) -> SkTileMode {
    match m {
        TileMode::Clamp => SkTileMode::Clamp,
        TileMode::Repeat => SkTileMode::Repeat,
        TileMode::Mirror => SkTileMode::Mirror,
        TileMode::Decal => SkTileMode::Decal,
    }
}

fn to_sk_blend_mode(m: BlendMode) -> SkBlendMode {
    match m {
        BlendMode::SrcOver => SkBlendMode::SrcOver,
        BlendMode::Multiply => SkBlendMode::Multiply,
        BlendMode::Screen => SkBlendMode::Screen,
        BlendMode::Overlay => SkBlendMode::Overlay,
        BlendMode::Src => SkBlendMode::Src,
        BlendMode::Clear => SkBlendMode::Clear,
        BlendMode::Dst => SkBlendMode::Dst,
        BlendMode::SrcIn => SkBlendMode::SrcIn,
        BlendMode::DstIn => SkBlendMode::DstIn,
        BlendMode::SrcOut => SkBlendMode::SrcOut,
        BlendMode::DstOut => SkBlendMode::DstOut,
        BlendMode::SrcATop => SkBlendMode::SrcATop,
        BlendMode::DstATop => SkBlendMode::DstATop,
        BlendMode::Xor => SkBlendMode::Xor,
        BlendMode::Plus => SkBlendMode::Plus,
        BlendMode::Modulate => SkBlendMode::Modulate,
        BlendMode::Darken => SkBlendMode::Darken,
        BlendMode::Lighten => SkBlendMode::Lighten,
        BlendMode::ColorDodge => SkBlendMode::ColorDodge,
        BlendMode::ColorBurn => SkBlendMode::ColorBurn,
        BlendMode::HardLight => SkBlendMode::HardLight,
        BlendMode::SoftLight => SkBlendMode::SoftLight,
        BlendMode::Difference => SkBlendMode::Difference,
        BlendMode::Exclusion => SkBlendMode::Exclusion,
        BlendMode::Hue => SkBlendMode::Hue,
        BlendMode::Saturation => SkBlendMode::Saturation,
        BlendMode::Color => SkBlendMode::Color,
        BlendMode::Luminosity => SkBlendMode::Luminosity,
    }
}

fn image_source_rect(src: Rect, declared: Option<(u32, u32)>, width: u32, height: u32) -> Rect {
    let Some((dw, dh)) = declared else {
        return src;
    };
    if dw == 0 || dh == 0 || (width == dw && height == dh) {
        return src;
    }
    let sx = width as f32 / dw as f32;
    let sy = height as f32 / dh as f32;
    Rect::new(src.left * sx, src.top * sy, src.right * sx, src.bottom * sy)
}

fn image_shader_matrix(
    matrix: Matrix2d,
    declared: Option<(u32, u32)>,
    width: u32,
    height: u32,
) -> Matrix2d {
    let Some((dw, dh)) = declared else {
        return matrix;
    };
    if width == 0 || height == 0 || (width == dw && height == dh) {
        return matrix;
    }
    let sx = dw as f32 / width as f32;
    let sy = dh as f32 / height as f32;
    let [a, b, tx, c, d, ty] = matrix;
    [a * sx, b * sy, tx, c * sx, d * sy, ty]
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_producer_synth::SyntheticProducer;

    #[test]
    fn renders_synthetic_demo_scene_with_skia() {
        let mut synth = SyntheticProducer::new(800.0, 600.0, 2.0);
        let msgs = synth.initial_sync();
        let mut renderer = BvsRenderer::new();
        for msg in msgs {
            renderer.handle_message(msg, 0);
        }
        assert!(renderer.latest_scene.is_some());
        assert!(renderer.stats().pictures_cached > 0);

        let mut surface = skia_safe::surfaces::raster_n32_premul((800, 600)).unwrap();
        renderer.composite(surface.canvas(), 800.0, 600.0, 1.0);
        let img = surface.image_snapshot();
        let data = img
            .encode(None, skia_safe::EncodedImageFormat::PNG, Some(100))
            .unwrap();
        assert!(data.len() > 2000, "rendered PNG unexpectedly tiny: {}", data.len());
    }
}
