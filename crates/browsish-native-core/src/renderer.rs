use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bvs_proto::{
    BlendMode, BorrowedPaint, BorrowedPaintOp, CursorKind, CursorRegion, DecodeError, FontAxis,
    ImageEncoding, LayerQuad, LayerQuadKind, MSG_DEFINE_DISPLAY_LIST, Matrix2d, Paint, PaintOp,
    PaintShader, PathVerb, Rect, ScrollNode, ServerMessage, TextureCodec, TileMode,
    CURSOR_REGION_EDITABLE, CURSOR_REGION_FIXED, CURSOR_REGION_PASS_THROUGH,
    decode_server_envelope, decode_server_message, visit_display_list_payload,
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
use crate::video::ExternalVideoManager;

/// Physical-pixel dimensions of one cached GPU strip tile.
/// 1280×384 BGRA8888 = 1.875 MiB per strip: spans the full width of a 3× Retina iPhone
/// (1170–1290 px) in a single Metal texture so scrolling vertically into a new band triggers
/// 1 offscreen surface rasterization instead of 2–3 and cuts composite draw calls.
const GPU_TILE_W: i32 = 1280;
const GPU_TILE_H: i32 = 384;
const MIN_TILED_AREA_PX: i64 = 192 * 192;
const MAX_VISIBLE_TILES_PER_DRAW: i32 = 48;
const MAX_NEW_TILES_PER_FRAME: u32 = 2;
const NEW_TILE_BUDGET_MS: f32 = 2.0;
const PREWARM_COMPOSITE_HEADROOM_MS: f32 = 2.0;
const VOLATILE_MUTATION_THRESHOLD: u32 = 3;
const VOLATILE_WINDOW: Duration = Duration::from_millis(1500);

pub const DEFAULT_GPU_TILE_CACHE_BUDGET_BYTES: usize = 96 * 1024 * 1024;
pub const IOS_GPU_TILE_CACHE_BUDGET_BYTES: usize = 48 * 1024 * 1024;

/// Tracks per-DisplayList mutation frequency so animated layers (news tickers, live ads,
/// CSS transitions) bypass Metal tile FBO allocation instead of thrashing every frame.
#[derive(Default)]
struct LayerStabilityTracker {
    history: HashMap<u64, (u32, Instant, Instant)>,
}

impl LayerStabilityTracker {
    fn record_mutation(&mut self, dl_id: u64, now: Instant) {
        match self.history.get_mut(&dl_id) {
            Some((count, window_start, last_mutated))
                if now.saturating_duration_since(*window_start) <= VOLATILE_WINDOW =>
            {
                *count = count.saturating_add(1);
                *last_mutated = now;
            }
            _ => {
                self.history.insert(dl_id, (1, now, now));
            }
        }
    }

    fn is_volatile(&mut self, dl_id: u64, now: Instant) -> bool {
        let Some(&(count, _, last_mutated)) = self.history.get(&dl_id) else {
            return false;
        };
        if now.saturating_duration_since(last_mutated) > VOLATILE_WINDOW {
            self.history.remove(&dl_id);
            return false;
        }
        count >= VOLATILE_MUTATION_THRESHOLD
    }

    fn remove(&mut self, dl_id: u64) {
        self.history.remove(&dl_id);
    }

    fn clear(&mut self) {
        self.history.clear();
    }
}

#[derive(Clone, Copy)]
struct PrewarmCandidate {
    dl_id: u64,
    key: TileKey,
    tile_px_l: i32,
    tile_px_t: i32,
    tile_px_r: i32,
    tile_px_b: i32,
    eff_sx: f32,
    eff_sy: f32,
}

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
enum PendingDlSource {
    /// Zero-copy decompressed `MSG_DEFINE_DISPLAY_LIST` wire payload (no `Vec<PaintOp>` heap tree).
    Raw(Arc<[u8]>),
    Ops {
        bounds: Rect,
        ops: Vec<PaintOp>,
    },
}

#[derive(Debug, Clone)]
struct PendingDl {
    id: u64,
    generation: u64,
    source: PendingDlSource,
}

#[derive(Debug, Clone, Copy)]
struct PictureMeta {
    cull_rect: Rect,
    /// True if any op inside the picture uses a non-SrcOver blend mode (which must blend
    /// directly against the root framebuffer rather than an isolated transparent tile).
    has_non_src_over: bool,
    op_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TileKey {
    dl_id: u64,
    scale_x_q: u32,
    scale_y_q: u32,
    tx: i32,
    ty: i32,
}

struct CachedTile {
    image: Image,
    local_rect: SkRect,
    bytes: usize,
    last_used: u64,
}

struct GpuTileCache {
    tiles: HashMap<TileKey, CachedTile>,
    total_bytes: usize,
    budget_bytes: usize,
    clock: u64,
    hits: u64,
    misses: u64,
}

impl Default for GpuTileCache {
    fn default() -> Self {
        Self::with_budget(DEFAULT_GPU_TILE_CACHE_BUDGET_BYTES)
    }
}

impl GpuTileCache {
    fn with_budget(budget_bytes: usize) -> Self {
        Self {
            tiles: HashMap::new(),
            total_bytes: 0,
            budget_bytes: budget_bytes.max(4 * 1024 * 1024),
            clock: 0,
            hits: 0,
            misses: 0,
        }
    }

    fn invalidate_dl(&mut self, dl_id: u64) {
        self.tiles.retain(|k, v| {
            if k.dl_id == dl_id {
                self.total_bytes = self.total_bytes.saturating_sub(v.bytes);
                false
            } else {
                true
            }
        });
    }

    fn clear(&mut self) {
        self.tiles.clear();
        self.total_bytes = 0;
    }

    fn insert(&mut self, key: TileKey, image: Image, local_rect: SkRect, bytes: usize) {
        self.clock = self.clock.wrapping_add(1);
        if let Some(old) = self.tiles.insert(
            key,
            CachedTile {
                image,
                local_rect,
                bytes,
                last_used: self.clock,
            },
        ) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if self.total_bytes > self.budget_bytes {
            self.evict_lru();
        }
    }

    fn contains(&self, key: &TileKey) -> bool {
        self.tiles.contains_key(key)
    }

    fn get(&mut self, key: &TileKey) -> Option<(&Image, SkRect)> {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        if let Some(entry) = self.tiles.get_mut(key) {
            self.hits += 1;
            entry.last_used = clock;
            Some((&entry.image, entry.local_rect))
        } else {
            None
        }
    }

    fn evict_lru(&mut self) {
        let target = self.budget_bytes * 3 / 4;
        let mut order: Vec<(u64, TileKey)> = self
            .tiles
            .iter()
            .map(|(k, v)| (v.last_used, *k))
            .collect();
        order.sort_unstable_by_key(|(tick, _)| *tick);
        for (_, key) in order {
            if self.total_bytes <= target {
                break;
            }
            if let Some(removed) = self.tiles.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
        }
    }
}

/// Reusable `SkPaint` state tracker that avoids constructing/dropping a C++ `SkPaint` across FFI
/// on every PaintOp during DisplayList compilation.
struct ReusableSkPaint {
    sk: SkPaint,
    color: u32,
    antialias: bool,
    stroke: bool,
    stroke_width: f32,
    blend_mode: BlendMode,
    has_shader: bool,
    has_blur: bool,
    has_dash: bool,
}

impl ReusableSkPaint {
    fn new() -> Self {
        let mut sk = SkPaint::default();
        sk.set_anti_alias(true);
        sk.set_color(Color::BLACK);
        sk.set_style(PaintStyle::Fill);
        Self {
            sk,
            color: 0xff000000,
            antialias: true,
            stroke: false,
            stroke_width: 0.0,
            blend_mode: BlendMode::SrcOver,
            has_shader: false,
            has_blur: false,
            has_dash: false,
        }
    }

    #[inline(always)]
    fn apply_common(
        &mut self,
        color: u32,
        antialias: bool,
        stroke: bool,
        stroke_width: f32,
        blend_mode: BlendMode,
        shader: Option<Shader>,
        blur_sigma: Option<f32>,
        dash: Option<PathEffect>,
    ) -> &SkPaint {
        if antialias != self.antialias {
            self.sk.set_anti_alias(antialias);
            self.antialias = antialias;
        }
        if color != self.color {
            self.sk.set_color(Color::new(color));
            self.color = color;
        }
        if stroke != self.stroke {
            self.sk.set_style(if stroke {
                PaintStyle::Stroke
            } else {
                PaintStyle::Fill
            });
            self.stroke = stroke;
        }
        if stroke && stroke_width.to_bits() != self.stroke_width.to_bits() {
            self.sk.set_stroke_width(stroke_width);
            self.stroke_width = stroke_width;
        }
        if blend_mode != self.blend_mode {
            self.sk.set_blend_mode(to_sk_blend_mode(blend_mode));
            self.blend_mode = blend_mode;
        }
        match shader {
            Some(s) => {
                self.sk.set_shader(s);
                self.has_shader = true;
            }
            None if self.has_shader => {
                self.sk.set_shader(None);
                self.has_shader = false;
            }
            None => {}
        }
        match blur_sigma.filter(|&s| s > 0.0) {
            Some(sigma) => {
                if let Some(mf) = MaskFilter::blur(BlurStyle::Normal, sigma, true) {
                    self.sk.set_mask_filter(mf);
                    self.has_blur = true;
                } else if self.has_blur {
                    self.sk.set_mask_filter(None);
                    self.has_blur = false;
                }
            }
            None if self.has_blur => {
                self.sk.set_mask_filter(None);
                self.has_blur = false;
            }
            None => {}
        }
        match dash {
            Some(pe) => {
                self.sk.set_path_effect(pe);
                self.has_dash = true;
            }
            None if self.has_dash => {
                self.sk.set_path_effect(None);
                self.has_dash = false;
            }
            None => {}
        }
        &self.sk
    }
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
    pub last_compile_ms: f32,
    pub tile_cache_hits: u64,
    pub tile_cache_misses: u64,
    pub tile_cache_bytes: usize,
}

/// Cached glyph+advance lookup table (`0x20..=0x7e` flat array + lazy cache for common
/// non-combining symbols/punctuation like `•`, `—`, `…`, `→`) so `DrawText` avoids calling
/// CoreText per string inside `SkCanvas::draw_str`.
struct CachedFontEntry {
    font: Font,
    ascii_glyphs: [u16; 128],
    ascii_advances: [f32; 128],
    extra_glyphs: HashMap<char, Option<(u16, f32)>>,
    ascii_ready: bool,
}

#[inline(always)]
fn is_simple_cacheable_char(ch: char) -> bool {
    let cp = ch as u32;
    // Basic Latin printable (handled by fast ASCII path), Latin-1 Supplement (non-control),
    // General Punctuation (`•`, `—`, `–`, `…`, curly quotes), Currency, Arrows, Math, Box, Misc Symbols.
    (0x00A0..=0x00FF).contains(&cp) || (0x2000..=0x27BF).contains(&cp)
}

impl CachedFontEntry {
    fn new(font: Font) -> Self {
        let mut ascii_glyphs = [0u16; 128];
        let mut ascii_advances = [0.0f32; 128];
        let mut ascii_ready = true;
        let mut chars = [0u8; 95];
        for i in 0..95 {
            chars[i] = (0x20 + i) as u8;
        }
        if let Ok(s) = std::str::from_utf8(&chars) {
            let glyphs = font.str_to_glyphs_vec(s);
            if glyphs.len() == 95 {
                let mut widths = [0.0f32; 95];
                font.get_widths(&glyphs, &mut widths);
                for i in 0..95 {
                    let ch = 0x20 + i;
                    ascii_glyphs[ch] = glyphs[i];
                    ascii_advances[ch] = widths[i];
                    if glyphs[i] == 0 && ch != 0x20 {
                        ascii_ready = false;
                    }
                }
            } else {
                ascii_ready = false;
            }
        } else {
            ascii_ready = false;
        }
        Self {
            font,
            ascii_glyphs,
            ascii_advances,
            extra_glyphs: HashMap::new(),
            ascii_ready,
        }
    }

    #[inline(always)]
    fn lookup_extra(&mut self, ch: char) -> Option<(u16, f32)> {
        if let Some(&cached) = self.extra_glyphs.get(&ch) {
            return cached;
        }
        if !is_simple_cacheable_char(ch) {
            return None;
        }
        let gid = self.font.unichar_to_glyph(ch as i32);
        let res = if gid != 0 {
            let mut w = [0.0f32; 1];
            self.font.get_widths(&[gid], &mut w);
            Some((gid, w[0]))
        } else {
            None
        };
        self.extra_glyphs.insert(ch, res);
        res
    }
}

pub struct BvsRenderer {
    font_mgr: FontMgr,
    fallback_typeface: Option<Typeface>,
    typefaces: HashMap<u64, Typeface>,
    font_cache: HashMap<(u64, u32), CachedFontEntry>,
    last_font_key: (u64, u32),
    last_font: Option<*mut CachedFontEntry>,
    reusable_paint: ReusableSkPaint,
    scratch_glyphs: Vec<u16>,
    scratch_points: Vec<Point>,
    scratch_f32: Vec<f32>,
    images: HashMap<u64, Image>,
    image_declared_dims: HashMap<u64, (u32, u32)>,
    external_textures: HashMap<u64, Image>,
    external_video: ExternalVideoManager,
    pictures: HashMap<u64, Picture>,
    picture_meta: HashMap<u64, PictureMeta>,
    tile_cache: GpuTileCache,
    layer_stability: LayerStabilityTracker,
    dl_generation: HashMap<u64, u64>,
    next_dl_gen: u64,
    pending_image_deps: HashMap<u64, Vec<PendingDl>>,
    picture_deps: HashMap<u64, Vec<PendingDl>>,
    budgeted_compilation: bool,
    queued_dl_compiles: HashMap<u64, PendingDl>,
    queued_dl_rebuilds: HashMap<u64, PendingDl>,
    frame_rasterized_tiles: u32,
    has_pending_tile_work: bool,
    last_scroll_y: f32,
    last_scroll_dir_y: f32,
    prewarm_candidate: Option<PrewarmCandidate>,

    pub latest_scene: Option<CachedScene>,
    pub scroll: ScrollPredictor,
    pub zoom: ViewZoom,
    pub cursor_regions: Option<(f32, f32, Vec<CursorRegion>)>,
    pub last_server_cursor: CursorKind,
    pub dirty: bool,
    pub wire_bytes_total: u64,
    pub last_composite_ms: f32,
    pub last_compile_ms: f32,
}

impl Default for BvsRenderer {
    fn default() -> Self {
        Self::new()
    }
}

impl BvsRenderer {
    pub fn new() -> Self {
        Self::with_tile_cache_budget(DEFAULT_GPU_TILE_CACHE_BUDGET_BYTES)
    }

    pub fn with_tile_cache_budget(tile_cache_budget_bytes: usize) -> Self {
        let font_mgr = FontMgr::new();
        let fallback_typeface = font_mgr
            .match_family_style("Helvetica Neue", skia_safe::FontStyle::normal())
            .or_else(|| font_mgr.match_family_style("Helvetica", skia_safe::FontStyle::normal()))
            .or_else(|| font_mgr.legacy_make_typeface(None, skia_safe::FontStyle::normal()));
        Self {
            font_mgr,
            fallback_typeface,
            typefaces: HashMap::new(),
            font_cache: HashMap::new(),
            last_font_key: (u64::MAX, 0),
            last_font: None,
            reusable_paint: ReusableSkPaint::new(),
            scratch_glyphs: Vec::new(),
            scratch_points: Vec::new(),
            scratch_f32: Vec::new(),
            images: HashMap::new(),
            image_declared_dims: HashMap::new(),
            external_textures: HashMap::new(),
            external_video: ExternalVideoManager::new(),
            pictures: HashMap::new(),
            picture_meta: HashMap::new(),
            tile_cache: GpuTileCache::with_budget(tile_cache_budget_bytes),
            layer_stability: LayerStabilityTracker::default(),
            dl_generation: HashMap::new(),
            next_dl_gen: 1,
            pending_image_deps: HashMap::new(),
            picture_deps: HashMap::new(),
            budgeted_compilation: false,
            queued_dl_compiles: HashMap::new(),
            queued_dl_rebuilds: HashMap::new(),
            frame_rasterized_tiles: 0,
            has_pending_tile_work: false,
            last_scroll_y: 0.0,
            last_scroll_dir_y: 1.0,
            prewarm_candidate: None,
            latest_scene: None,
            scroll: ScrollPredictor::default(),
            zoom: ViewZoom::default(),
            cursor_regions: None,
            last_server_cursor: CursorKind::Default,
            dirty: false,
            wire_bytes_total: 0,
            last_composite_ms: 0.0,
            last_compile_ms: 0.0,
        }
    }

    /// Enables time-budgeted DisplayList compilation and coalesced image-dependency rebuilds
    /// for interactive 120Hz sessions (headless/fidelity tests keep immediate synchronous compile).
    pub fn set_budgeted_compilation(&mut self, enabled: bool) {
        self.budgeted_compilation = enabled;
    }

    /// True if there are uncompiled DisplayLists, coalesced image-dep rebuilds, or uncached
    /// visible tiles waiting for the next VSync budget slice.
    pub fn has_pending_work(&self) -> bool {
        self.has_pending_tile_work
            || !self.queued_dl_compiles.is_empty()
            || !self.queued_dl_rebuilds.is_empty()
    }

    /// Compiles queued DisplayLists and coalesced image-dependency rebuilds within `budget`,
    /// prioritizing DisplayLists referenced by the current scene (especially ones not yet drawn).
    pub fn process_pending_work(&mut self, budget: Duration) -> bool {
        if self.queued_dl_compiles.is_empty() && self.queued_dl_rebuilds.is_empty() {
            return false;
        }
        let t0 = Instant::now();
        let mut did_work = false;

        let scene_dls: HashSet<u64> = self
            .latest_scene
            .as_ref()
            .map(|s| {
                s.layers
                    .iter()
                    .filter_map(|l| match l.kind {
                        LayerQuadKind::DisplayList { display_list_id } => Some(display_list_id),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();

        // Phase 1: new/updated DisplayLists — prioritize scene-visible missing pictures first.
        while !self.queued_dl_compiles.is_empty() {
            if did_work && t0.elapsed() >= budget {
                break;
            }
            let next_id = self
                .queued_dl_compiles
                .keys()
                .copied()
                .find(|id| scene_dls.contains(id) && !self.pictures.contains_key(id))
                .or_else(|| {
                    self.queued_dl_compiles
                        .keys()
                        .copied()
                        .find(|id| scene_dls.contains(id))
                })
                .or_else(|| self.queued_dl_compiles.keys().copied().next());
            let Some(id) = next_id else {
                break;
            };
            let Some(pending) = self.queued_dl_compiles.remove(&id) else {
                break;
            };
            if self.dl_generation.get(&id).copied() != Some(pending.generation) {
                continue;
            }
            if let Some((pic, has_non_src_over, op_count)) = self.compile_pending_dl(&pending) {
                self.store_picture(pending.id, pic, has_non_src_over, op_count);
                self.dirty = true;
                did_work = true;
            }
        }

        // Phase 2: coalesced image-dependency DisplayList rebuilds (also prioritized by scene).
        while !self.queued_dl_rebuilds.is_empty() {
            if did_work && t0.elapsed() >= budget {
                break;
            }
            let next_id = self
                .queued_dl_rebuilds
                .keys()
                .copied()
                .find(|id| scene_dls.contains(id))
                .or_else(|| self.queued_dl_rebuilds.keys().copied().next());
            let Some(id) = next_id else {
                break;
            };
            let Some(dep) = self.queued_dl_rebuilds.remove(&id) else {
                break;
            };
            if self.rebuild_dl_and_parents(&dep) {
                self.dirty = true;
                did_work = true;
            }
        }

        if did_work {
            self.last_compile_ms = t0.elapsed().as_secs_f32() * 1000.0;
        }
        did_work
    }

    /// Drops transient GPU tile caches under OS memory pressure (e.g. iOS memory warning).
    pub fn trim_memory(&mut self) {
        self.tile_cache.clear();
        self.external_video.trim_memory();
        self.dirty = true;
    }

    pub fn take_video_keyframe_requests(&mut self) -> Vec<u64> {
        self.external_video.take_keyframe_requests()
    }

    pub fn reset_for_reconnect(&mut self) {
        self.scroll.reset();
        self.zoom.reset();
        self.cursor_regions = None;
        self.latest_scene = None;
        self.tile_cache.clear();
        self.layer_stability.clear();
        self.queued_dl_compiles.clear();
        self.queued_dl_rebuilds.clear();
        self.has_pending_tile_work = false;
        self.prewarm_candidate = None;
        self.external_video.clear();
        self.dirty = true;
    }

    /// True if any currently-visible layer in the scene uses a backdrop filter requiring framebuffer readback.
    pub fn needs_framebuffer_readback(&self) -> bool {
        let Some(scene) = self.latest_scene.as_ref() else {
            return false;
        };
        let vw = scene.viewport_w.max(1.0);
        let vh = scene.viewport_h.max(1.0);
        scene.layers.iter().any(|l| {
            if l.backdrop_blur_sigma <= 0.0 {
                return false;
            }
            let [sx, kx, tx, ky, sy, ty] = l.transform;
            if kx != 0.0 || ky != 0.0 || sx <= 0.0 || sy <= 0.0 || self.zoom.is_zoomed() {
                return true;
            }
            let (mut off_x, mut off_y) = if l.scroll_id != 0 {
                self.scroll.get_cumulative_offset(l.scroll_id)
            } else {
                (0.0, 0.0)
            };
            if let Some(st) = l.sticky {
                let (st_x, st_y) = self.scroll.sticky_offset(st);
                off_x -= st_x;
                off_y -= st_y;
            }
            let local_rect = match l.kind {
                LayerQuadKind::SolidColor { rect, .. } => Some(rect),
                LayerQuadKind::ExternalTexture { dst_rect, .. } => Some(dst_rect),
                LayerQuadKind::DisplayList { display_list_id } => {
                    self.picture_meta.get(&display_list_id).map(|m| m.cull_rect)
                }
            };
            let Some(cr) = local_rect else {
                return true;
            };
            let left = cr.left * sx + tx - off_x;
            let top = cr.top * sy + ty - off_y;
            let right = cr.right * sx + tx - off_x;
            let bottom = cr.bottom * sy + ty - off_y;
            !(right < 0.0 || bottom < 0.0 || left > vw || top > vh)
        })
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
            last_compile_ms: self.last_compile_ms,
            tile_cache_hits: self.tile_cache.hits,
            tile_cache_misses: self.tile_cache.misses,
            tile_cache_bytes: self.tile_cache.total_bytes,
        }
    }

    /// Zero-copy wire ingest: decodes and compiles `MSG_DEFINE_DISPLAY_LIST` directly from the
    /// decompressed byte stream without allocating intermediate `Vec<PaintOp>` or `String`s.
    pub fn ingest_wire_frame(&mut self, frame: &[u8]) -> Result<Option<ServerMessage>, DecodeError> {
        let (msg_type, payload) = decode_server_envelope(frame)?;
        if msg_type == MSG_DEFINE_DISPLAY_LIST {
            self.wire_bytes_total = self.wire_bytes_total.saturating_add(frame.len() as u64);
            self.define_display_list_from_payload(&payload)?;
            return Ok(None);
        }
        let msg = decode_server_message(frame)?;
        self.handle_message_ref(&msg, frame.len());
        Ok(Some(msg))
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
                self.define_display_list_owned(display_list_id, bounds, ops);
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                self.evict_resources(&fonts, &images, &display_lists);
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
                // Only the web client types ahead so far.
                text_caret: _,
            } => {
                let now = Instant::now();
                self.scroll
                    .sync_from_server(&scroll_nodes, ack_input_seq, now);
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
            ServerMessage::ConfigureExternalVideo {
                surface_id,
                config_seq,
                codec,
                coded_width,
                coded_height,
                visible_width,
                visible_height,
                codec_string,
                description,
            } => {
                self.external_video.configure(
                    surface_id,
                    config_seq,
                    codec,
                    coded_width,
                    coded_height,
                    visible_width,
                    visible_height,
                    &codec_string,
                    &description,
                );
            }
            ServerMessage::UpdateExternalTexture {
                surface_id,
                codec,
                width,
                height,
                timestamp_us,
                is_keyframe,
                data,
            } => {
                self.update_external_texture(
                    surface_id,
                    codec,
                    width,
                    height,
                    timestamp_us,
                    is_keyframe,
                    &data,
                );
            }
            ServerMessage::PresentExternalTexture {
                surface_id,
                config_seq,
                timestamp_us,
                ..
            } => {
                if self.external_video.present(surface_id, config_seq, timestamp_us) {
                    self.dirty = true;
                }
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

    pub fn handle_message_ref(&mut self, msg: &ServerMessage, wire_bytes: usize) {
        self.wire_bytes_total = self.wire_bytes_total.saturating_add(wire_bytes as u64);
        match msg {
            ServerMessage::DefineFont {
                font_id,
                ttc_index,
                axes,
                data,
                ..
            } => {
                self.define_font(*font_id, *ttc_index, axes, data);
            }
            ServerMessage::DefineImage {
                image_id,
                encoding,
                width,
                height,
                data,
            } => {
                self.define_image(*image_id, *encoding, *width, *height, data);
            }
            ServerMessage::DefineDisplayList {
                display_list_id,
                bounds,
                ops,
            } => {
                self.define_display_list(*display_list_id, *bounds, ops);
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                self.evict_resources(fonts, images, display_lists);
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
                // Only the web client types ahead so far.
                text_caret: _,
            } => {
                let now = Instant::now();
                self.scroll
                    .sync_from_server(scroll_nodes, *ack_input_seq, now);
                self.latest_scene = Some(CachedScene {
                    frame_seq: *frame_seq,
                    ack_input_seq: *ack_input_seq,
                    viewport_w: *viewport_w,
                    viewport_h: *viewport_h,
                    dpr: *dpr,
                    clear_color: *clear_color,
                    scroll_nodes: scroll_nodes.clone(),
                    layers: layers.clone(),
                });
                self.dirty = true;
            }
            ServerMessage::ConfigureExternalVideo {
                surface_id,
                config_seq,
                codec,
                coded_width,
                coded_height,
                visible_width,
                visible_height,
                codec_string,
                description,
            } => {
                self.external_video.configure(
                    *surface_id,
                    *config_seq,
                    *codec,
                    *coded_width,
                    *coded_height,
                    *visible_width,
                    *visible_height,
                    codec_string,
                    description,
                );
            }
            ServerMessage::UpdateExternalTexture {
                surface_id,
                codec,
                width,
                height,
                timestamp_us,
                is_keyframe,
                data,
            } => {
                self.update_external_texture(
                    *surface_id,
                    *codec,
                    *width,
                    *height,
                    *timestamp_us,
                    *is_keyframe,
                    data,
                );
            }
            ServerMessage::PresentExternalTexture {
                surface_id,
                config_seq,
                timestamp_us,
                ..
            } => {
                if self.external_video.present(*surface_id, *config_seq, *timestamp_us) {
                    self.dirty = true;
                }
            }
            ServerMessage::CursorRegions {
                scroll_x,
                scroll_y,
                regions,
            } => {
                self.cursor_regions = Some((*scroll_x, *scroll_y, regions.clone()));
            }
            ServerMessage::PageMeta { cursor, .. } => {
                self.last_server_cursor = *cursor;
            }
            _ => {}
        }
    }

    fn evict_resources(&mut self, fonts: &[u64], images: &[u64], display_lists: &[u64]) {
        for &id in fonts {
            self.typefaces.remove(&id);
            self.font_cache.retain(|(fid, _), _| *fid != id);
            if self.last_font_key.0 == id {
                self.last_font = None;
                self.last_font_key = (u64::MAX, 0);
            }
        }
        for &id in images {
            self.images.remove(&id);
            self.image_declared_dims.remove(&id);
            self.pending_image_deps.remove(&id);
        }
        for &id in display_lists {
            self.pictures.remove(&id);
            self.picture_meta.remove(&id);
            self.tile_cache.invalidate_dl(id);
            self.layer_stability.remove(id);
            self.dl_generation.remove(&id);
            self.picture_deps.remove(&id);
            self.queued_dl_compiles.remove(&id);
            self.queued_dl_rebuilds.remove(&id);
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

    pub fn current_scene_fit(&self, _view_w: f32, _view_h: f32) -> SceneFit {
        // Desktop viewport renders 1:1 CSS pixels anchored top-left; never shrink-letterbox
        // into a black border while resizing or sliding the sidebar.
        SceneFit {
            scale: 1.0,
            offset_x: 0.0,
            offset_y: 0.0,
            letterboxed: false,
        }
    }

    /// Renders the current scene into an offscreen raster PNG (compiling any pending
    /// DisplayLists first so the report screenshot matches what the viewer saw).
    pub fn capture_png(&mut self, view_w: f32, view_h: f32, dpr: f32) -> Option<Vec<u8>> {
        self.latest_scene.as_ref()?;
        self.process_pending_work(Duration::from_secs(2));
        let scale = dpr.clamp(1.0, 3.0);
        let px_w = ((view_w * scale).round() as i32).clamp(1, 2560);
        let px_h = ((view_h * scale).round() as i32).clamp(1, 4096);
        let eff_scale = (px_w as f32 / view_w.max(1.0)).min(px_h as f32 / view_h.max(1.0));
        let mut surface = skia_safe::surfaces::raster_n32_premul((px_w, px_h))?;
        self.composite(surface.canvas(), view_w, view_h, eff_scale);
        let img = surface.image_snapshot();
        let data = img.encode(None, skia_safe::EncodedImageFormat::PNG, None)?;
        Some(data.as_bytes().to_vec())
    }

    /// Renders a small RGBA8888 unpremul thumbnail of the current scene (for mismatch watch).
    pub fn capture_thumb(
        &mut self,
        view_w: f32,
        view_h: f32,
        max_width: u32,
    ) -> Option<(u32, u32, u64, Vec<u8>)> {
        let frame_seq = self.latest_scene.as_ref()?.frame_seq;
        if view_w < 1.0 || view_h < 1.0 {
            return None;
        }
        let target_w = max_width.clamp(16, 512) as f32;
        let scale = (target_w / view_w).min(1.0);
        let px_w = (view_w * scale).round().max(1.0) as i32;
        let px_h = (view_h * scale).round().max(1.0) as i32;
        let mut surface = skia_safe::surfaces::raster_n32_premul((px_w, px_h))?;
        self.composite(surface.canvas(), view_w, view_h, scale);
        let img = surface.image_snapshot();
        let info = ImageInfo::new(
            (px_w, px_h),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            Some(ColorSpace::new_srgb()),
        );
        let row_bytes = (px_w as usize) * 4;
        let mut rgba = vec![0u8; row_bytes * (px_h as usize)];
        if !img.read_pixels(
            &info,
            &mut rgba,
            row_bytes,
            (0, 0),
            skia_safe::image::CachingHint::Disallow,
        ) {
            return None;
        }
        Some((px_w as u32, px_h as u32, frame_seq, rgba))
    }

    pub fn composite(&mut self, canvas: &Canvas, view_w: f32, view_h: f32, dpr: f32) {
        let t0 = Instant::now();
        let Some(scene) = self.latest_scene.take() else {
            canvas.clear(Color::from_argb(0xff, 0x12, 0x14, 0x1a));
            return;
        };

        let fit = self.current_scene_fit(view_w, view_h);
        let zoom = self.zoom;
        let is_gpu_canvas = canvas.recording_context().is_some();
        let root_scale = dpr * zoom.scale * fit.scale;

        canvas.save();
        if zoom.scale < 1.0 {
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

        if zoom.scale < 1.0 && scene.viewport_w > 0.0 && scene.viewport_h > 0.0 {
            let vp_rect = SkRect::from_ltrb(0.0, 0.0, scene.viewport_w, scene.viewport_h);
            canvas.clip_rect(vp_rect, ClipOp::Intersect, false);
            let mut bg = SkPaint::default();
            bg.set_color(argb_to_color(scene.clear_color));
            canvas.draw_rect(vp_rect, &bg);
        }

        let vis_css_w = view_w.max(scene.viewport_w);
        let vis_css_h = view_h.max(scene.viewport_h);
        self.frame_rasterized_tiles = 0;
        self.has_pending_tile_work = false;
        self.prewarm_candidate = None;
        let (_, cur_scroll_y) = self.scroll.document_scroll_offsets();
        let scroll_dy = cur_scroll_y - self.last_scroll_y;
        if scroll_dy.abs() > 0.5 {
            self.last_scroll_dir_y = if scroll_dy >= 0.0 { 1.0 } else { -1.0 };
        }
        self.last_scroll_y = cur_scroll_y;
        self.external_video.begin_frame();

        for layer in &scene.layers {
            // Never apply destructive Porter-Duff mask blend modes directly onto flattened root.
            if matches!(
                layer.blend_mode,
                BlendMode::Clear | BlendMode::DstIn | BlendMode::DstOut
            ) {
                continue;
            }

            let [sx, kx, tx, ky, sy, ty] = layer.transform;
            let (mut off_x, mut off_y) = if layer.scroll_id != 0 {
                self.scroll.get_cumulative_offset(layer.scroll_id)
            } else {
                (0.0, 0.0)
            };
            if let Some(st) = layer.sticky {
                let (st_x, st_y) = self.scroll.sticky_offset(st);
                off_x -= st_x;
                off_y -= st_y;
            }

            let axis_aligned = kx == 0.0 && ky == 0.0 && sx > 0.0 && sy > 0.0;

            // Offscreen culling for unrotated DisplayList layers at 1x zoom.
            if let LayerQuadKind::DisplayList { display_list_id } = layer.kind {
                if !zoom.is_zoomed()
                    && axis_aligned
                    && layer.filter_blur_sigma == 0.0
                    && layer.backdrop_blur_sigma == 0.0
                {
                    if let Some(meta) = self.picture_meta.get(&display_list_id) {
                        let cr = meta.cull_rect;
                        let l = cr.left * sx + tx - off_x;
                        let t = cr.top * sy + ty - off_y;
                        let r = cr.right * sx + tx - off_x;
                        let b = cr.bottom * sy + ty - off_y;
                        if r < 0.0 || b < 0.0 || l > vis_css_w || t > vis_css_h {
                            continue;
                        }
                    }
                }
            }

            canvas.save();

            // Clip by every ancestor ScrollNode's dynamically-positioned container rect.
            if layer.scroll_id != 0 {
                let mut cur = layer.scroll_id;
                let mut depth = 0usize;
                while cur != 0 && depth < 16 {
                    depth += 1;
                    if let Some(vp) = self.scroll.get_screen_viewport_rect(cur) {
                        canvas.clip_rect(to_sk_rect(vp), ClipOp::Intersect, false);
                    }
                    let parent = self
                        .scroll
                        .get_node(cur)
                        .map_or(0, |n| n.parent_scroll_id);
                    if parent == cur {
                        break;
                    }
                    cur = parent;
                }
            } else if layer.clip_scroll_id != 0 && layer.clip_rect.is_none() {
                if let Some(vp) = self.scroll.get_screen_viewport_rect(layer.clip_scroll_id) {
                    canvas.clip_rect(to_sk_rect(vp), ClipOp::Intersect, false);
                }
            }
            if let Some(clip) = layer.clip_rect {
                let (cx, cy) = if layer.clip_scroll_id != 0 {
                    self.scroll.get_cumulative_offset(layer.clip_scroll_id)
                } else {
                    (0.0, 0.0)
                };
                let shifted = Rect::new(
                    clip.left - cx,
                    clip.top - cy,
                    clip.right - cx,
                    clip.bottom - cy,
                );
                canvas.clip_rect(to_sk_rect(shifted), ClipOp::Intersect, true);
            }

            if off_x != 0.0 || off_y != 0.0 {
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
                    // Strictly clip backdrop-filtered layers to their local bounds so
                    // Skia never bleeds blurred pixels outside the element (including
                    // while scrolling optimistically).
                    if layer.backdrop_blur_sigma > 0.0 {
                        canvas.clip_rect(*b, ClipOp::Intersect, true);
                    }
                    rec = rec.bounds(b);
                }
                if let Some(ref bf) = backdrop {
                    rec = rec.backdrop(bf);
                }
                canvas.save_layer(&rec);
            }

            match layer.kind {
                LayerQuadKind::DisplayList { display_list_id } => {
                    let eff_sx = sx * root_scale;
                    let eff_sy = sy * root_scale;
                    let can_tile = is_gpu_canvas
                        && axis_aligned
                        && layer.filter_blur_sigma == 0.0
                        && layer.backdrop_blur_sigma == 0.0
                        && eff_sx >= 0.25
                        && eff_sx <= 8.0
                        && eff_sy >= 0.25
                        && eff_sy <= 8.0
                        && self.picture_meta.get(&display_list_id).is_some_and(|m| {
                            !m.has_non_src_over && m.op_count >= 12
                        });

                    if can_tile {
                        // Compute visible bounds in layer-local coordinates.
                        let css_l = (-zoom.pan_x / zoom.scale) - fit.offset_x;
                        let css_t = (-zoom.pan_y / zoom.scale) - fit.offset_y;
                        let css_r = css_l + vis_css_w / zoom.scale;
                        let css_b = css_t + vis_css_h / zoom.scale;
                        let vis_local = Rect::new(
                            (css_l + off_x - tx) / sx,
                            (css_t + off_y - ty) / sy,
                            (css_r + off_x - tx) / sx,
                            (css_b + off_y - ty) / sy,
                        );
                        let pixel_aligned = !zoom.is_zoomed()
                            && ((off_x - tx) * eff_sx).fract().abs() < 1e-3
                            && ((off_y - ty) * eff_sy).fract().abs() < 1e-3;
                        if !self.draw_tiled_picture(
                            canvas,
                            display_list_id,
                            vis_local,
                            eff_sx,
                            eff_sy,
                            pixel_aligned,
                        ) {
                            if let Some(pic) = self.pictures.get(&display_list_id) {
                                canvas.draw_picture(pic, None, None);
                            }
                        }
                    } else if let Some(pic) = self.pictures.get(&display_list_id) {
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
                    let mut p = SkPaint::default();
                    p.set_anti_alias(true);
                    let sk_dst = to_sk_rect(dst_rect);
                    if !self
                        .external_video
                        .draw_surface(surface_id, canvas, sk_dst, &p)
                    {
                        if let Some(tex) = self.external_textures.get(&surface_id) {
                            let src = SkRect::from_wh(tex.width() as f32, tex.height() as f32);
                            canvas.draw_image_rect_with_sampling_options(
                                tex,
                                Some((&src, SrcRectConstraint::Fast)),
                                sk_dst,
                                SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
                                &p,
                            );
                        }
                    }
                }
            }

            if needs_layer {
                canvas.restore();
            }
            canvas.restore();
        }

        canvas.restore();

        // When every visible strip hit the Metal cache and we have frame-time headroom,
        // rasterize 1 off-screen strip immediately ahead of the scroll direction so the next
        // scroll band hits a warm GPU texture with zero stall.
        if is_gpu_canvas
            && self.frame_rasterized_tiles == 0
            && t0.elapsed().as_secs_f32() * 1000.0 < PREWARM_COMPOSITE_HEADROOM_MS
        {
            if let Some(cand) = self.prewarm_candidate.take() {
                self.rasterize_and_cache_tile(
                    canvas,
                    cand.dl_id,
                    cand.key,
                    cand.tile_px_l,
                    cand.tile_px_t,
                    cand.tile_px_r,
                    cand.tile_px_b,
                    cand.eff_sx,
                    cand.eff_sy,
                );
            }
        }

        self.latest_scene = Some(scene);
        self.dirty = self.has_pending_tile_work;
        self.last_composite_ms = t0.elapsed().as_secs_f32() * 1000.0;
    }

    #[allow(clippy::too_many_arguments)]
    fn rasterize_and_cache_tile(
        &mut self,
        canvas: &Canvas,
        dl_id: u64,
        key: TileKey,
        tile_px_l: i32,
        tile_px_t: i32,
        tile_px_r: i32,
        tile_px_b: i32,
        eff_sx: f32,
        eff_sy: f32,
    ) -> Option<(Image, SkRect)> {
        let tw = tile_px_r - tile_px_l;
        let th = tile_px_b - tile_px_t;
        if tw <= 0 || th <= 0 {
            return None;
        }
        let info = ImageInfo::new(
            (tw, th),
            ColorType::BGRA8888,
            AlphaType::Premul,
            Some(ColorSpace::new_srgb()),
        );
        let mut tile_surf = canvas.new_surface(&info, None)?;
        let pic = self.pictures.get(&dl_id)?;
        let tile_left_local = tile_px_l as f32 / eff_sx;
        let tile_top_local = tile_px_t as f32 / eff_sy;
        let tile_right_local = tile_px_r as f32 / eff_sx;
        let tile_bottom_local = tile_px_b as f32 / eff_sy;
        let dst_rect = SkRect::from_ltrb(
            tile_left_local,
            tile_top_local,
            tile_right_local,
            tile_bottom_local,
        );
        {
            let tc = tile_surf.canvas();
            tc.clear(Color::TRANSPARENT);
            tc.scale((eff_sx, eff_sy));
            tc.translate((-tile_left_local, -tile_top_local));
            tc.draw_picture(pic, None, None);
        }
        let img = tile_surf.image_snapshot();
        let bytes = (tw as usize) * (th as usize) * 4;
        self.tile_cache.insert(key, img.clone(), dst_rect, bytes);
        Some((img, dst_rect))
    }

    fn draw_tiled_picture(
        &mut self,
        canvas: &Canvas,
        dl_id: u64,
        vis_local: Rect,
        eff_sx: f32,
        eff_sy: f32,
        pixel_aligned: bool,
    ) -> bool {
        let now = Instant::now();
        if self.layer_stability.is_volatile(dl_id, now) {
            return false;
        }
        let Some(meta) = self.picture_meta.get(&dl_id).copied() else {
            return false;
        };
        let cr = meta.cull_rect;
        if cr.right <= cr.left || cr.bottom <= cr.top {
            return true;
        }

        // Physical-pixel bounds of the picture and visible intersection.
        let pic_px_l = (cr.left * eff_sx).floor() as i32;
        let pic_px_t = (cr.top * eff_sy).floor() as i32;
        let pic_px_r = (cr.right * eff_sx).ceil() as i32;
        let pic_px_b = (cr.bottom * eff_sy).ceil() as i32;

        let pic_area = (pic_px_r - pic_px_l) as i64 * (pic_px_b - pic_px_t) as i64;
        if pic_area < MIN_TILED_AREA_PX {
            return false;
        }

        let vis_px_l = ((vis_local.left * eff_sx).floor() as i32).max(pic_px_l);
        let vis_px_t = ((vis_local.top * eff_sy).floor() as i32).max(pic_px_t);
        let vis_px_r = ((vis_local.right * eff_sx).ceil() as i32).min(pic_px_r);
        let vis_px_b = ((vis_local.bottom * eff_sy).ceil() as i32).min(pic_px_b);

        if vis_px_r <= vis_px_l || vis_px_b <= vis_px_t {
            return true;
        }

        let tx0 = vis_px_l.div_euclid(GPU_TILE_W);
        let tx1 = (vis_px_r - 1).div_euclid(GPU_TILE_W);
        let ty0 = vis_px_t.div_euclid(GPU_TILE_H);
        let ty1 = (vis_px_b - 1).div_euclid(GPU_TILE_H);

        // Guard against pathological zoom/scroll producing excessive tiles.
        if (tx1 - tx0 + 1) * (ty1 - ty0 + 1) > MAX_VISIBLE_TILES_PER_DRAW {
            return false;
        }

        let scale_x_q = (eff_sx * 256.0).round() as u32;
        let scale_y_q = (eff_sy * 256.0).round() as u32;
        let sampling = SamplingOptions::new(
            if pixel_aligned {
                FilterMode::Nearest
            } else {
                FilterMode::Linear
            },
            MipmapMode::None,
        );
        let paint = SkPaint::default();
        let tile_t0 = Instant::now();
        let mut rasterized_here: u32 = 0;

        // Contiguous band of completely-uncached rows collapsed into one clipped draw_picture
        // once the per-frame tile budget is spent — zero blank frames and zero main-thread stalls.
        let mut tail_band: Option<SkRect> = None;
        let flush_tail_band = |canvas: &Canvas, band: &mut Option<SkRect>, pic: Option<&Picture>| {
            if let Some(rect) = band.take() {
                if let Some(pic) = pic {
                    canvas.save();
                    canvas.clip_rect(rect, ClipOp::Intersect, false);
                    canvas.draw_picture(pic, None, None);
                    canvas.restore();
                }
            }
        };

        for ty in ty0..=ty1 {
            let over_budget = self.frame_rasterized_tiles >= MAX_NEW_TILES_PER_FRAME
                || (rasterized_here > 0
                    && tile_t0.elapsed().as_secs_f32() * 1000.0 >= NEW_TILE_BUDGET_MS);
            if over_budget {
                let mut row_has_cached = false;
                for tx in tx0..=tx1 {
                    let key = TileKey {
                        dl_id,
                        scale_x_q,
                        scale_y_q,
                        tx,
                        ty,
                    };
                    if self.tile_cache.contains(&key) {
                        row_has_cached = true;
                        break;
                    }
                }
                if !row_has_cached {
                    let row_px_l = (tx0 * GPU_TILE_W).max(pic_px_l);
                    let row_px_t = (ty * GPU_TILE_H).max(pic_px_t);
                    let row_px_r = ((tx1 + 1) * GPU_TILE_W).min(pic_px_r);
                    let row_px_b = ((ty + 1) * GPU_TILE_H).min(pic_px_b);
                    if row_px_r > row_px_l && row_px_b > row_px_t {
                        let r = SkRect::from_ltrb(
                            row_px_l as f32 / eff_sx,
                            row_px_t as f32 / eff_sy,
                            row_px_r as f32 / eff_sx,
                            row_px_b as f32 / eff_sy,
                        );
                        tail_band = Some(match tail_band {
                            Some(prev) => SkRect::from_ltrb(
                                prev.left.min(r.left),
                                prev.top.min(r.top),
                                prev.right.max(r.right),
                                prev.bottom.max(r.bottom),
                            ),
                            None => r,
                        });
                        self.has_pending_tile_work = true;
                    }
                    continue;
                }
            }

            flush_tail_band(canvas, &mut tail_band, self.pictures.get(&dl_id));

            for tx in tx0..=tx1 {
                let key = TileKey {
                    dl_id,
                    scale_x_q,
                    scale_y_q,
                    tx,
                    ty,
                };
                if let Some((img, dst_rect)) = self.tile_cache.get(&key) {
                    canvas.draw_image_rect_with_sampling_options(
                        img,
                        None,
                        dst_rect,
                        sampling,
                        &paint,
                    );
                    continue;
                }

                let tile_px_l = (tx * GPU_TILE_W).max(pic_px_l);
                let tile_px_t = (ty * GPU_TILE_H).max(pic_px_t);
                let tile_px_r = ((tx + 1) * GPU_TILE_W).min(pic_px_r);
                let tile_px_b = ((ty + 1) * GPU_TILE_H).min(pic_px_b);
                if tile_px_r <= tile_px_l || tile_px_b <= tile_px_t {
                    continue;
                }

                let allow_raster = self.frame_rasterized_tiles < MAX_NEW_TILES_PER_FRAME
                    && (rasterized_here == 0
                        || tile_t0.elapsed().as_secs_f32() * 1000.0 < NEW_TILE_BUDGET_MS);
                if allow_raster {
                    self.tile_cache.misses += 1;
                    if let Some((img, dst_rect)) = self.rasterize_and_cache_tile(
                        canvas, dl_id, key, tile_px_l, tile_px_t, tile_px_r, tile_px_b, eff_sx,
                        eff_sy,
                    ) {
                        rasterized_here += 1;
                        self.frame_rasterized_tiles += 1;
                        canvas.draw_image_rect_with_sampling_options(
                            &img,
                            None,
                            dst_rect,
                            sampling,
                            &paint,
                        );
                        continue;
                    }
                    return false;
                }

                // Over per-frame tile budget on a partially-cached row: draw just this tile
                // directly so there is no blank frame, and warm it on the next VSync.
                self.has_pending_tile_work = true;
                let dst_rect = SkRect::from_ltrb(
                    tile_px_l as f32 / eff_sx,
                    tile_px_t as f32 / eff_sy,
                    tile_px_r as f32 / eff_sx,
                    tile_px_b as f32 / eff_sy,
                );
                if let Some(pic) = self.pictures.get(&dl_id) {
                    canvas.save();
                    canvas.clip_rect(dst_rect, ClipOp::Intersect, false);
                    canvas.draw_picture(pic, None, None);
                    canvas.restore();
                }
            }
        }

        flush_tail_band(canvas, &mut tail_band, self.pictures.get(&dl_id));

        // Capture 1 off-screen strip ahead of the scroll direction for post-composite pre-warm.
        if self.prewarm_candidate.is_none() && self.frame_rasterized_tiles == 0 {
            let next_ty = if self.last_scroll_dir_y >= 0.0 {
                ty1 + 1
            } else {
                ty0 - 1
            };
            let next_px_t = (next_ty * GPU_TILE_H).max(pic_px_t);
            let next_px_b = ((next_ty + 1) * GPU_TILE_H).min(pic_px_b);
            if next_px_b > next_px_t {
                for tx in tx0..=tx1 {
                    let key = TileKey {
                        dl_id,
                        scale_x_q,
                        scale_y_q,
                        tx,
                        ty: next_ty,
                    };
                    if !self.tile_cache.contains(&key) {
                        let next_px_l = (tx * GPU_TILE_W).max(pic_px_l);
                        let next_px_r = ((tx + 1) * GPU_TILE_W).min(pic_px_r);
                        if next_px_r > next_px_l {
                            self.prewarm_candidate = Some(PrewarmCandidate {
                                dl_id,
                                key,
                                tile_px_l: next_px_l,
                                tile_px_t: next_px_t,
                                tile_px_r: next_px_r,
                                tile_px_b: next_px_b,
                                eff_sx,
                                eff_sy,
                            });
                            break;
                        }
                    }
                }
            }
        }
        true
    }

    fn define_font(&mut self, font_id: u64, ttc_index: u32, axes: &[FontAxis], data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let Some(base) = self
            .font_mgr
            .new_from_data(Data::new_copy(data), Some(ttc_index))
        else {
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
        self.font_cache.retain(|(fid, _), _| *fid != font_id);
        if self.last_font_key.0 == font_id {
            self.last_font = None;
            self.last_font_key = (u64::MAX, 0);
        }
        self.dirty = true;
    }

    /// Commits a PNG/JPEG/WebP image that was already decoded off the UI thread into
    /// Metal-native `BGRA8888` premultiplied pixels.
    #[allow(clippy::too_many_arguments)]
    pub fn define_predecoded_image(
        &mut self,
        image_id: u64,
        width: u32,
        height: u32,
        declared_w: u32,
        declared_h: u32,
        bgra_premul: &[u8],
        wire_bytes: usize,
    ) {
        self.wire_bytes_total = self.wire_bytes_total.saturating_add(wire_bytes as u64);
        if declared_w > 0 && declared_h > 0 {
            self.image_declared_dims
                .insert(image_id, (declared_w, declared_h));
        } else if width > 0 && height > 0 {
            self.image_declared_dims.insert(image_id, (width, height));
        }
        let info = ImageInfo::new(
            (width as i32, height as i32),
            ColorType::BGRA8888,
            AlphaType::Premul,
            Some(ColorSpace::new_srgb()),
        );
        if let Some(img) = images::raster_from_data(
            &info,
            Data::new_copy(bgra_premul),
            (width as usize) * 4,
        ) {
            self.commit_decoded_image(image_id, img);
        }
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

    #[allow(clippy::too_many_arguments)]
    fn update_external_texture(
        &mut self,
        surface_id: u64,
        codec: TextureCodec,
        width: u32,
        height: u32,
        timestamp_us: u64,
        is_keyframe: bool,
        data: &[u8],
    ) {
        if matches!(
            codec,
            TextureCodec::H264 | TextureCodec::Vp9 | TextureCodec::Av1
        ) {
            if self.external_video.decode_chunk(
                surface_id,
                codec,
                width,
                height,
                timestamp_us,
                is_keyframe,
                data,
            ) {
                self.external_textures.remove(&surface_id);
                self.dirty = true;
            }
            return;
        }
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
            TextureCodec::H264 | TextureCodec::Vp8 | TextureCodec::Vp9 | TextureCodec::Av1 => None,
        };
        if let Some(img) = img {
            self.external_textures.insert(surface_id, img);
            self.dirty = true;
        }
    }

    fn commit_decoded_image(&mut self, image_id: u64, img: Image) {
        self.images.insert(image_id, img);
        if let Some(deps) = self.pending_image_deps.remove(&image_id) {
            if self.budgeted_compilation {
                // Coalesce multiple image arrivals targeting the same DisplayList so 20 images
                // arriving in a burst trigger at most 1 rebuild within the frame time budget.
                for dep in deps {
                    if self.dl_generation.get(&dep.id).copied() == Some(dep.generation)
                        && !self.queued_dl_compiles.contains_key(&dep.id)
                    {
                        self.queued_dl_rebuilds.insert(dep.id, dep);
                    }
                }
            } else {
                for dep in deps {
                    self.rebuild_dl_and_parents(&dep);
                }
            }
        }
        self.dirty = true;
    }

    fn rebuild_dl_and_parents(&mut self, dep: &PendingDl) -> bool {
        let mut rebuilt = Vec::new();
        if self.rebuild_dl_if_current(dep) {
            rebuilt.push(dep.id);
        } else {
            return false;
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
        true
    }

    fn rebuild_dl_if_current(&mut self, dep: &PendingDl) -> bool {
        if self.dl_generation.get(&dep.id).copied() != Some(dep.generation)
            || !self.pictures.contains_key(&dep.id)
        {
            return false;
        }
        if let Some((pic, has_non_src_over, op_count)) = self.compile_pending_dl(dep) {
            self.store_picture(dep.id, pic, has_non_src_over, op_count);
            return true;
        }
        false
    }

    fn compile_pending_dl(&mut self, pending: &PendingDl) -> Option<(Picture, bool, usize)> {
        match &pending.source {
            PendingDlSource::Raw(payload) => {
                self.compile_raw_display_list(pending.id, pending.generation, payload)
                    .ok()
                    .flatten()
            }
            PendingDlSource::Ops { bounds, ops } => self
                .compile_display_list(pending.id, pending.generation, *bounds, ops)
                .map(|(pic, non_src_over)| (pic, non_src_over, ops.len())),
        }
    }

    /// Zero-copy ingest for a Zstd-decompressed `MSG_DEFINE_DISPLAY_LIST` payload.
    /// In budgeted mode, queueing is an O(1) `Arc` move with zero `PaintOp` allocation.
    pub fn define_display_list_raw(
        &mut self,
        id: u64,
        payload: Arc<[u8]>,
        wire_bytes: usize,
    ) {
        self.wire_bytes_total = self.wire_bytes_total.saturating_add(wire_bytes as u64);
        let generation = self.next_dl_gen;
        self.next_dl_gen += 1;
        self.dl_generation.insert(id, generation);
        if self.budgeted_compilation {
            self.queued_dl_rebuilds.remove(&id);
            self.queued_dl_compiles.insert(
                id,
                PendingDl {
                    id,
                    generation,
                    source: PendingDlSource::Raw(payload),
                },
            );
            self.dirty = true;
            return;
        }
        let t0 = Instant::now();
        if let Ok(Some((pic, has_non_src_over, op_count))) =
            self.compile_raw_display_list(id, generation, &payload)
        {
            self.store_picture(id, pic, has_non_src_over, op_count);
            self.last_compile_ms = t0.elapsed().as_secs_f32() * 1000.0;
        }
        self.dirty = true;
    }

    fn compile_raw_display_list(
        &mut self,
        expected_id: u64,
        generation: u64,
        payload: &Arc<[u8]>,
    ) -> Result<Option<(Picture, bool, usize)>, DecodeError> {
        let mut recorder = PictureRecorder::new();
        let canvas_ptr = std::cell::Cell::new(std::ptr::null::<Canvas>());
        let mut missing_images = Vec::new();
        let mut picture_refs = Vec::new();
        let mut has_non_src_over = false;

        let (id, _bounds, _ops_slice, op_count) = visit_display_list_payload(
            payload,
            |_id, bounds, op_count| {
                let use_bbh = op_count > 128;
                let c = recorder.begin_recording(to_sk_rect(bounds), use_bbh);
                canvas_ptr.set(c as *const Canvas);
            },
            |op| {
                // SAFETY: `recorder` lives for the entire `visit_display_list_payload` call and
                // its recording canvas remains valid until `finish_recording_as_picture` below.
                let canvas = unsafe { &*canvas_ptr.get() };
                self.replay_borrowed_op(
                    canvas,
                    op,
                    &mut missing_images,
                    &mut picture_refs,
                    &mut has_non_src_over,
                );
            },
        )?;

        if !missing_images.is_empty() || !picture_refs.is_empty() {
            let entry = PendingDl {
                id: if id != 0 { id } else { expected_id },
                generation,
                source: PendingDlSource::Raw(Arc::clone(payload)),
            };
            self.register_pending_deps_entry(entry, &missing_images, &picture_refs);
        }

        Ok(recorder
            .finish_recording_as_picture(None)
            .map(|pic| (pic, has_non_src_over, op_count)))
    }

    fn define_display_list_owned(&mut self, id: u64, bounds: Rect, ops: Vec<PaintOp>) {
        if self.budgeted_compilation {
            let generation = self.next_dl_gen;
            self.next_dl_gen += 1;
            self.dl_generation.insert(id, generation);
            self.queued_dl_rebuilds.remove(&id);
            self.queued_dl_compiles.insert(
                id,
                PendingDl {
                    id,
                    generation,
                    source: PendingDlSource::Ops { bounds, ops },
                },
            );
            self.dirty = true;
            return;
        }
        self.define_display_list(id, bounds, &ops);
    }

    fn define_display_list(&mut self, id: u64, bounds: Rect, ops: &[PaintOp]) {
        let generation = self.next_dl_gen;
        self.next_dl_gen += 1;
        self.dl_generation.insert(id, generation);
        if self.budgeted_compilation {
            // Supersede any stale queued rebuild for this DL and let `process_pending_work`
            // compile it within the frame time budget (prioritizing scene-visible layers).
            self.queued_dl_rebuilds.remove(&id);
            self.queued_dl_compiles.insert(
                id,
                PendingDl {
                    id,
                    generation,
                    source: PendingDlSource::Ops {
                        bounds,
                        ops: ops.to_vec(),
                    },
                },
            );
            self.dirty = true;
            return;
        }
        let t0 = Instant::now();
        if let Some((pic, has_non_src_over)) = self.compile_display_list(id, generation, bounds, ops)
        {
            self.store_picture(id, pic, has_non_src_over, ops.len());
            self.last_compile_ms = t0.elapsed().as_secs_f32() * 1000.0;
        }
        self.dirty = true;
    }

    fn define_display_list_from_payload(&mut self, payload: &[u8]) -> Result<(), DecodeError> {
        let arc_payload: Arc<[u8]> = Arc::from(payload);
        if payload.len() >= 8 {
            let id = u64::from_le_bytes([
                payload[0], payload[1], payload[2], payload[3],
                payload[4], payload[5], payload[6], payload[7],
            ]);
            let generation = self.next_dl_gen;
            self.next_dl_gen += 1;
            self.dl_generation.insert(id, generation);
            if let Some((pic, has_non_src_over, op_count)) =
                self.compile_raw_display_list(id, generation, &arc_payload)?
            {
                self.store_picture(id, pic, has_non_src_over, op_count);
            }
            self.dirty = true;
            return Ok(());
        }
        Err(DecodeError::UnexpectedEof)
    }

    fn store_picture(&mut self, id: u64, pic: Picture, has_non_src_over: bool, op_count: usize) {
        if self.pictures.contains_key(&id) {
            self.layer_stability.record_mutation(id, Instant::now());
        }
        let cr = pic.cull_rect();
        self.picture_meta.insert(
            id,
            PictureMeta {
                cull_rect: Rect::new(cr.left, cr.top, cr.right, cr.bottom),
                has_non_src_over,
                op_count,
            },
        );
        self.tile_cache.invalidate_dl(id);
        self.pictures.insert(id, pic);
    }

    fn register_pending_deps_entry(
        &mut self,
        entry: PendingDl,
        missing_images: &[u64],
        picture_refs: &[u64],
    ) {
        let id = entry.id;
        if !missing_images.is_empty() {
            for &img_id in missing_images {
                let list = self.pending_image_deps.entry(img_id).or_default();
                if let Some(slot) = list.iter_mut().find(|d| d.id == id) {
                    *slot = entry.clone();
                } else {
                    list.push(entry.clone());
                }
            }
        }
        if !picture_refs.is_empty() {
            for &child_id in picture_refs {
                let list = self.picture_deps.entry(child_id).or_default();
                if let Some(slot) = list.iter_mut().find(|d| d.id == id) {
                    *slot = entry.clone();
                } else {
                    list.push(entry.clone());
                }
            }
        }
    }

    fn register_pending_deps(
        &mut self,
        id: u64,
        generation: u64,
        bounds: Rect,
        ops: &[PaintOp],
        missing_images: &[u64],
        picture_refs: &[u64],
    ) {
        let entry = PendingDl {
            id,
            generation,
            source: PendingDlSource::Ops {
                bounds,
                ops: ops.to_vec(),
            },
        };
        self.register_pending_deps_entry(entry, missing_images, picture_refs);
    }

    fn compile_display_list(
        &mut self,
        id: u64,
        generation: u64,
        bounds: Rect,
        ops: &[PaintOp],
    ) -> Option<(Picture, bool)> {
        let mut missing_images = Vec::new();
        let mut picture_refs = Vec::new();
        let mut has_non_src_over = false;

        let mut recorder = PictureRecorder::new();
        let use_bbh = ops.len() > 128;
        let canvas = recorder.begin_recording(to_sk_rect(bounds), use_bbh);
        for op in ops {
            self.replay_op(
                canvas,
                op,
                &mut missing_images,
                &mut picture_refs,
                &mut has_non_src_over,
            );
        }
        let pic = recorder.finish_recording_as_picture(None)?;

        if !missing_images.is_empty() || !picture_refs.is_empty() {
            self.register_pending_deps(id, generation, bounds, ops, &missing_images, &picture_refs);
        }

        Some((pic, has_non_src_over))
    }

    #[inline(always)]
    fn ensure_font_entry_ptr(&mut self, font_id: u64, size: f32) -> *mut CachedFontEntry {
        let key = (font_id, size.to_bits());
        if self.last_font_key == key {
            if let Some(ptr) = self.last_font {
                return ptr;
            }
        }
        if !self.font_cache.contains_key(&key) {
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
            // HashMap insertion may rehash, invalidating any cached raw pointer.
            self.last_font = None;
            self.last_font_key = (u64::MAX, 0);
            self.font_cache.insert(key, CachedFontEntry::new(font));
        }
        let ptr: *mut CachedFontEntry = self.font_cache.get_mut(&key).unwrap();
        self.last_font_key = key;
        self.last_font = Some(ptr);
        ptr
    }

    #[inline(always)]
    fn draw_text_fast(
        &mut self,
        canvas: &Canvas,
        font_id: u64,
        size: f32,
        x: f32,
        y: f32,
        text: &str,
        sk_paint_ready: impl FnOnce(&mut Self) -> *const SkPaint,
    ) {
        if text.is_empty() {
            return;
        }
        let entry_ptr = self.ensure_font_entry_ptr(font_id, size);
        // SAFETY: `entry_ptr` points into `self.font_cache`, which is never mutated by
        // `sk_paint_ready` or `scratch_*`.
        let entry = unsafe { &mut *entry_ptr };
        if entry.ascii_ready {
            self.scratch_glyphs.clear();
            self.scratch_points.clear();
            let bytes = text.as_bytes();
            self.scratch_glyphs.reserve(bytes.len());
            self.scratch_points.reserve(bytes.len());
            let mut pen_x = 0.0f32;
            let mut all_mapped = true;

            if text.is_ascii() {
                for &b in bytes {
                    if (0x20..=0x7e).contains(&b) {
                        let idx = b as usize;
                        self.scratch_glyphs.push(entry.ascii_glyphs[idx]);
                        self.scratch_points.push(Point::new(pen_x, 0.0));
                        pen_x += entry.ascii_advances[idx];
                    } else {
                        all_mapped = false;
                        break;
                    }
                }
            } else {
                for ch in text.chars() {
                    let cp = ch as u32;
                    if (0x20..=0x7e).contains(&cp) {
                        let idx = cp as usize;
                        self.scratch_glyphs.push(entry.ascii_glyphs[idx]);
                        self.scratch_points.push(Point::new(pen_x, 0.0));
                        pen_x += entry.ascii_advances[idx];
                    } else if let Some((gid, adv)) = entry.lookup_extra(ch) {
                        self.scratch_glyphs.push(gid);
                        self.scratch_points.push(Point::new(pen_x, 0.0));
                        pen_x += adv;
                    } else {
                        all_mapped = false;
                        break;
                    }
                }
            }

            if all_mapped {
                let g_ptr = self.scratch_glyphs.as_ptr();
                let g_len = self.scratch_glyphs.len();
                let p_ptr = self.scratch_points.as_ptr();
                let p_len = self.scratch_points.len();
                let font_ptr: *const Font = &entry.font;
                let paint_ptr = sk_paint_ready(self);
                unsafe {
                    let glyphs = std::slice::from_raw_parts(g_ptr, g_len);
                    let pts = std::slice::from_raw_parts(p_ptr, p_len);
                    canvas.draw_glyphs_at(glyphs, pts, Point::new(x, y), &*font_ptr, &*paint_ptr);
                }
                return;
            }
        }
        let font_ptr: *const Font = &entry.font;
        let paint_ptr = sk_paint_ready(self);
        unsafe {
            canvas.draw_str(text, (x, y), &*font_ptr, &*paint_ptr);
        }
    }

    #[inline(always)]
    fn prepare_paint(
        &mut self,
        paint: &Paint,
        missing_images: &mut Vec<u64>,
        picture_refs: &mut Vec<u64>,
        has_non_src_over: &mut bool,
    ) -> &SkPaint {
        if paint.blend_mode != BlendMode::SrcOver {
            *has_non_src_over = true;
        }
        let shader = match &paint.shader {
            Some(s) => {
                match s {
                    PaintShader::Image { image_id, .. } => {
                        if !self.images.contains_key(image_id) {
                            missing_images.push(*image_id);
                        }
                    }
                    PaintShader::Picture {
                        display_list_id, ..
                    } => {
                        picture_refs.push(*display_list_id);
                    }
                    _ => {}
                }
                self.build_shader(s)
            }
            None => None,
        };
        let dash = paint.dash.as_ref().and_then(|d| {
            if d.intervals.len() >= 2 {
                PathEffect::dash(&d.intervals, d.phase)
            } else {
                None
            }
        });
        self.reusable_paint.apply_common(
            paint.color,
            paint.antialias,
            paint.stroke,
            paint.stroke_width,
            paint.blend_mode,
            shader,
            paint.blur_sigma,
            dash,
        )
    }

    #[inline(always)]
    fn prepare_borrowed_paint(
        &mut self,
        paint: &BorrowedPaint<'_>,
        missing_images: &mut Vec<u64>,
        picture_refs: &mut Vec<u64>,
        has_non_src_over: &mut bool,
    ) -> &SkPaint {
        if paint.blend_mode != BlendMode::SrcOver {
            *has_non_src_over = true;
        }
        let shader = match &paint.shader {
            Some(s) => {
                match s {
                    PaintShader::Image { image_id, .. } => {
                        if !self.images.contains_key(image_id) {
                            missing_images.push(*image_id);
                        }
                    }
                    PaintShader::Picture {
                        display_list_id, ..
                    } => {
                        picture_refs.push(*display_list_id);
                    }
                    _ => {}
                }
                self.build_shader(s)
            }
            None => None,
        };
        let dash = paint.dash.and_then(|(phase, bytes)| {
            let n = bytes.len() / 4;
            if n < 2 {
                return None;
            }
            self.scratch_f32.clear();
            self.scratch_f32.reserve(n);
            for c in bytes.chunks_exact(4) {
                self.scratch_f32
                    .push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
            }
            PathEffect::dash(&self.scratch_f32, phase)
        });
        self.reusable_paint.apply_common(
            paint.color,
            paint.antialias,
            paint.stroke,
            paint.stroke_width,
            paint.blend_mode,
            shader,
            paint.blur_sigma,
            dash,
        )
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

    #[inline(always)]
    fn replay_op(
        &mut self,
        canvas: &Canvas,
        op: &PaintOp,
        missing_images: &mut Vec<u64>,
        picture_refs: &mut Vec<u64>,
        has_non_src_over: &mut bool,
    ) {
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
                if *blend_mode != BlendMode::SrcOver {
                    *has_non_src_over = true;
                }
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
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_rect(to_sk_rect(*rect), sk_paint);
            }
            PaintOp::DrawRRect {
                rect,
                rx,
                ry,
                paint,
            } => {
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_rrect(RRect::new_rect_xy(to_sk_rect(*rect), *rx, *ry), sk_paint);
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
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_drrect(
                    RRect::new_rect_xy(to_sk_rect(*outer), *outer_rx, *outer_ry),
                    RRect::new_rect_xy(to_sk_rect(*inner), *inner_rx, *inner_ry),
                    sk_paint,
                );
            }
            PaintOp::DrawOval { rect, paint } => {
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_oval(to_sk_rect(*rect), sk_paint);
            }
            PaintOp::DrawCircle {
                cx,
                cy,
                radius,
                paint,
            } => {
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_circle((*cx, *cy), *radius, sk_paint);
            }
            PaintOp::DrawLine {
                x0,
                y0,
                x1,
                y1,
                paint,
            } => {
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                canvas.draw_line((*x0, *y0), (*x1, *y1), sk_paint);
            }
            PaintOp::DrawPath {
                verbs,
                points,
                even_odd,
                inverse,
                paint,
            } => {
                let path = build_path(verbs, points, *even_odd);
                let aa = paint.antialias;
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                if *inverse {
                    canvas.save();
                    canvas.clip_path(&path, ClipOp::Difference, aa);
                    canvas.draw_paint(sk_paint);
                    canvas.restore();
                } else {
                    canvas.draw_path(&path, sk_paint);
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
                    missing_images.push(*image_id);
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
                let entry_ptr = self.ensure_font_entry_ptr(*font_id, *size);
                self.scratch_points.clear();
                self.scratch_points.reserve(glyphs.len());
                for c in positions.chunks_exact(2).take(glyphs.len()) {
                    self.scratch_points.push(Point::new(c[0], c[1]));
                }
                let pts_ptr = self.scratch_points.as_ptr();
                let pts_len = self.scratch_points.len();
                let sk_paint =
                    self.prepare_paint(paint, missing_images, picture_refs, has_non_src_over);
                // SAFETY: `prepare_paint` never mutates `font_cache` or `scratch_points`.
                let pts = unsafe { std::slice::from_raw_parts(pts_ptr, pts_len) };
                let font = unsafe { &(*entry_ptr).font };
                canvas.draw_glyphs_at(
                    glyphs,
                    pts,
                    Point::new(*origin_x, *origin_y),
                    font,
                    sk_paint,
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
                self.draw_text_fast(canvas, *font_id, *size, *x, *y, text, |this| {
                    this.prepare_paint(paint, missing_images, picture_refs, has_non_src_over)
                        as *const SkPaint
                });
            }
        }
    }

    #[inline(always)]
    fn replay_borrowed_op(
        &mut self,
        canvas: &Canvas,
        op: BorrowedPaintOp<'_>,
        missing_images: &mut Vec<u64>,
        picture_refs: &mut Vec<u64>,
        has_non_src_over: &mut bool,
    ) {
        match op {
            BorrowedPaintOp::Save => {
                canvas.save();
            }
            BorrowedPaintOp::Restore => {
                canvas.restore();
            }
            BorrowedPaintOp::SaveLayer {
                bounds,
                alpha,
                blend_mode,
                blur_sigma,
            } => {
                if blend_mode != BlendMode::SrcOver {
                    *has_non_src_over = true;
                }
                let mut p = SkPaint::default();
                p.set_alpha(alpha);
                p.set_blend_mode(to_sk_blend_mode(blend_mode));
                if blur_sigma > 0.0 {
                    if let Some(blur) = image_filters::blur(
                        (blur_sigma, blur_sigma),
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
            BorrowedPaintOp::Translate { dx, dy } => {
                canvas.translate((dx, dy));
            }
            BorrowedPaintOp::Scale { sx, sy } => {
                canvas.scale((sx, sy));
            }
            BorrowedPaintOp::ConcatMatrix { matrix } => {
                canvas.concat(&to_sk_matrix(matrix));
            }
            BorrowedPaintOp::ClipRect {
                rect,
                antialias,
                difference,
            } => {
                canvas.clip_rect(
                    to_sk_rect(rect),
                    if difference {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    antialias,
                );
            }
            BorrowedPaintOp::ClipRRect {
                rect,
                rx,
                ry,
                antialias,
                difference,
            } => {
                canvas.clip_rrect(
                    RRect::new_rect_xy(to_sk_rect(rect), rx, ry),
                    if difference {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    antialias,
                );
            }
            BorrowedPaintOp::ClipPath {
                verbs,
                points_le,
                antialias,
                difference,
                even_odd,
                inverse,
            } => {
                let path = build_path_borrowed(verbs, points_le, even_odd);
                let is_diff = difference != inverse;
                canvas.clip_path(
                    &path,
                    if is_diff {
                        ClipOp::Difference
                    } else {
                        ClipOp::Intersect
                    },
                    antialias,
                );
            }
            BorrowedPaintOp::DrawRect { rect, paint } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_rect(to_sk_rect(rect), sk_paint);
            }
            BorrowedPaintOp::DrawRRect {
                rect,
                rx,
                ry,
                paint,
            } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_rrect(RRect::new_rect_xy(to_sk_rect(rect), rx, ry), sk_paint);
            }
            BorrowedPaintOp::DrawDRRect {
                outer,
                outer_rx,
                outer_ry,
                inner,
                inner_rx,
                inner_ry,
                paint,
            } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_drrect(
                    RRect::new_rect_xy(to_sk_rect(outer), outer_rx, outer_ry),
                    RRect::new_rect_xy(to_sk_rect(inner), inner_rx, inner_ry),
                    sk_paint,
                );
            }
            BorrowedPaintOp::DrawOval { rect, paint } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_oval(to_sk_rect(rect), sk_paint);
            }
            BorrowedPaintOp::DrawCircle {
                cx,
                cy,
                radius,
                paint,
            } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_circle((cx, cy), radius, sk_paint);
            }
            BorrowedPaintOp::DrawLine {
                x0,
                y0,
                x1,
                y1,
                paint,
            } => {
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                canvas.draw_line((x0, y0), (x1, y1), sk_paint);
            }
            BorrowedPaintOp::DrawPath {
                verbs,
                points_le,
                even_odd,
                inverse,
                paint,
            } => {
                let path = build_path_borrowed(verbs, points_le, even_odd);
                let aa = paint.antialias;
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                if inverse {
                    canvas.save();
                    canvas.clip_path(&path, ClipOp::Difference, aa);
                    canvas.draw_paint(sk_paint);
                    canvas.restore();
                } else {
                    canvas.draw_path(&path, sk_paint);
                }
            }
            BorrowedPaintOp::DrawImageRect {
                image_id,
                src,
                dst,
                sampling,
                alpha,
            } => {
                let Some(img) = self.images.get(&image_id) else {
                    missing_images.push(image_id);
                    return;
                };
                let adj_src = image_source_rect(
                    src,
                    self.image_declared_dims.get(&image_id).copied(),
                    img.width() as u32,
                    img.height() as u32,
                );
                let sk_src = to_sk_rect(adj_src);
                let mut p = SkPaint::default();
                p.set_alpha(alpha);
                let filter = if sampling == 0 {
                    FilterMode::Nearest
                } else {
                    FilterMode::Linear
                };
                canvas.draw_image_rect_with_sampling_options(
                    img,
                    Some((&sk_src, SrcRectConstraint::Fast)),
                    to_sk_rect(dst),
                    SamplingOptions::new(filter, MipmapMode::None),
                    &p,
                );
            }
            BorrowedPaintOp::DrawGlyphs {
                font_id,
                size,
                origin_x,
                origin_y,
                paint,
                glyphs_le,
                positions_le,
                count,
            } => {
                if count == 0 {
                    return;
                }
                let entry_ptr = self.ensure_font_entry_ptr(font_id, size);
                self.scratch_glyphs.clear();
                self.scratch_glyphs.reserve(count);
                #[cfg(target_endian = "little")]
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        glyphs_le.as_ptr(),
                        self.scratch_glyphs.as_mut_ptr() as *mut u8,
                        count * 2,
                    );
                    self.scratch_glyphs.set_len(count);
                }
                #[cfg(not(target_endian = "little"))]
                for c in glyphs_le.chunks_exact(2) {
                    self.scratch_glyphs.push(u16::from_le_bytes([c[0], c[1]]));
                }

                self.scratch_points.clear();
                self.scratch_points.reserve(count);
                for c in positions_le.chunks_exact(8) {
                    let x = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                    let y = f32::from_le_bytes([c[4], c[5], c[6], c[7]]);
                    self.scratch_points.push(Point::new(x, y));
                }

                let glyphs_ptr = self.scratch_glyphs.as_ptr();
                let glyphs_len = self.scratch_glyphs.len();
                let pts_ptr = self.scratch_points.as_ptr();
                let pts_len = self.scratch_points.len();
                let sk_paint = self.prepare_borrowed_paint(
                    &paint,
                    missing_images,
                    picture_refs,
                    has_non_src_over,
                );
                // SAFETY: `prepare_borrowed_paint` only touches `scratch_f32`, never `font_cache`/`scratch_glyphs`/`scratch_points`.
                let glyphs_slice = unsafe { std::slice::from_raw_parts(glyphs_ptr, glyphs_len) };
                let pts_slice = unsafe { std::slice::from_raw_parts(pts_ptr, pts_len) };
                let font = unsafe { &(*entry_ptr).font };
                canvas.draw_glyphs_at(
                    glyphs_slice,
                    pts_slice,
                    Point::new(origin_x, origin_y),
                    font,
                    sk_paint,
                );
            }
            BorrowedPaintOp::DrawText {
                font_id,
                size,
                x,
                y,
                paint,
                text,
            } => {
                self.draw_text_fast(canvas, font_id, size, x, y, text, |this| {
                    this.prepare_borrowed_paint(
                        &paint,
                        missing_images,
                        picture_refs,
                        has_non_src_over,
                    ) as *const SkPaint
                });
            }
        }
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

fn build_path_borrowed(verbs: &[u8], points_le: &[u8], even_odd: bool) -> Path {
    let mut pb = PathBuilder::new_with_fill_type(if even_odd {
        PathFillType::EvenOdd
    } else {
        PathFillType::Winding
    });
    let f32_at = |idx: usize| -> f32 {
        let o = idx * 4;
        f32::from_le_bytes([
            points_le[o],
            points_le[o + 1],
            points_le[o + 2],
            points_le[o + 3],
        ])
    };
    let n_pts = points_le.len() / 4;
    let mut pi = 0usize;
    for &raw in verbs {
        match PathVerb::from_u8(raw) {
            Some(PathVerb::Move) => {
                if pi + 1 < n_pts {
                    pb.move_to((f32_at(pi), f32_at(pi + 1)));
                }
                pi += 2;
            }
            Some(PathVerb::Line) => {
                if pi + 1 < n_pts {
                    pb.line_to((f32_at(pi), f32_at(pi + 1)));
                }
                pi += 2;
            }
            Some(PathVerb::Quad) => {
                if pi + 3 < n_pts {
                    pb.quad_to(
                        (f32_at(pi), f32_at(pi + 1)),
                        (f32_at(pi + 2), f32_at(pi + 3)),
                    );
                }
                pi += 4;
            }
            Some(PathVerb::Cubic) => {
                if pi + 5 < n_pts {
                    pb.cubic_to(
                        (f32_at(pi), f32_at(pi + 1)),
                        (f32_at(pi + 2), f32_at(pi + 3)),
                        (f32_at(pi + 4), f32_at(pi + 5)),
                    );
                }
                pi += 6;
            }
            Some(PathVerb::Close) => {
                pb.close();
            }
            None => {}
        }
    }
    pb.detach()
}

#[inline(always)]
fn argb_to_color(argb: u32) -> Color {
    Color::new(argb)
}

#[inline(always)]
fn argb_to_color4f(argb: u32) -> Color4f {
    Color4f::new(
        ((argb >> 16) & 0xff) as f32 * (1.0 / 255.0),
        ((argb >> 8) & 0xff) as f32 * (1.0 / 255.0),
        (argb & 0xff) as f32 * (1.0 / 255.0),
        ((argb >> 24) & 0xff) as f32 * (1.0 / 255.0),
    )
}

#[inline(always)]
fn to_sk_rect(r: Rect) -> SkRect {
    SkRect::from_ltrb(r.left, r.top, r.right, r.bottom)
}

#[inline(always)]
fn is_identity_matrix(m: Matrix2d) -> bool {
    m[0] == 1.0 && m[1] == 0.0 && m[2] == 0.0 && m[3] == 0.0 && m[4] == 1.0 && m[5] == 0.0
}

#[inline(always)]
fn to_sk_matrix(m: Matrix2d) -> Matrix {
    Matrix::new_all(m[0], m[1], m[2], m[3], m[4], m[5], 0.0, 0.0, 1.0)
}

#[inline(always)]
fn to_sk_tile_mode(m: TileMode) -> SkTileMode {
    match m {
        TileMode::Clamp => SkTileMode::Clamp,
        TileMode::Repeat => SkTileMode::Repeat,
        TileMode::Mirror => SkTileMode::Mirror,
        TileMode::Decal => SkTileMode::Decal,
    }
}

#[inline(always)]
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

/// Cross-platform headless render surface (Metal GPU on macOS, Skia CPU raster elsewhere)
/// used by `browsish-fidelity` to run all pixel-perfect fidelity tests on the native backend.
pub struct HeadlessRenderTarget {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    metal: crate::metal::HeadlessMetalSurface,
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    raster: skia_safe::Surface,
    width: u32,
    height: u32,
}

impl HeadlessRenderTarget {
    pub fn new(width: u32, height: u32) -> Result<Self, String> {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let metal = crate::metal::HeadlessMetalSurface::new(width as i32, height as i32)?;
            Ok(Self {
                metal,
                width,
                height,
            })
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            let raster = skia_safe::surfaces::raster_n32_premul((width as i32, height as i32))
                .ok_or_else(|| "failed to create Skia raster surface".to_owned())?;
            Ok(Self {
                raster,
                width,
                height,
            })
        }
    }

    pub fn render_png(&mut self, renderer: &mut BvsRenderer, dpr: f32) -> Result<Vec<u8>, String> {
        let w = self.width as f32 / dpr.max(1.0);
        let h = self.height as f32 / dpr.max(1.0);
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            self.metal
                .render_and_encode_png(|canvas| renderer.composite(canvas, w, h, dpr))
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            renderer.composite(self.raster.canvas(), w, h, dpr);
            let img = self.raster.image_snapshot();
            let data = img
                .encode(None, skia_safe::EncodedImageFormat::PNG, Some(100))
                .ok_or_else(|| "failed to encode raster surface to PNG".to_owned())?;
            Ok(data.as_bytes().to_vec())
        }
    }

    pub fn render_rgba(&mut self, renderer: &mut BvsRenderer, dpr: f32) -> Result<Vec<u8>, String> {
        let w = self.width as f32 / dpr.max(1.0);
        let h = self.height as f32 / dpr.max(1.0);
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            self.metal
                .render_and_read_rgba(|canvas| renderer.composite(canvas, w, h, dpr))
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            renderer.composite(self.raster.canvas(), w, h, dpr);
            let info = ImageInfo::new(
                (self.width as i32, self.height as i32),
                ColorType::RGBA8888,
                AlphaType::Unpremul,
                Some(ColorSpace::new_srgb()),
            );
            let row_bytes = (self.width as usize) * 4;
            let mut rgba = vec![0u8; row_bytes * (self.height as usize)];
            if !self
                .raster
                .read_pixels(&info, &mut rgba, row_bytes, (0, 0))
            {
                return Err("failed to read RGBA pixels from raster surface".to_owned());
            }
            Ok(rgba)
        }
    }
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

    #[test]
    fn backdrop_blur_clips_strictly_to_local_bounds_without_bleeding() {
        assert_backdrop_blur_confined_to_header(1.0);
    }

    /// Retina: the desktop window composites at its backing scale factor, so the backdrop
    /// layer bounds go through a scaled CTM.
    #[test]
    fn backdrop_blur_clips_strictly_to_local_bounds_at_hidpi() {
        assert_backdrop_blur_confined_to_header(2.0);
    }

    fn assert_backdrop_blur_confined_to_header(dpr: f32) {
        let mut renderer = BvsRenderer::new();
        renderer.handle_message(
            ServerMessage::SceneFrame {
                frame_seq: 1,
                ack_input_seq: 0,
                viewport_w: 200.0,
                viewport_h: 200.0,
                dpr: 1.0,
                clear_color: 0xffff_ffff,
                scroll_nodes: vec![],
                layers: vec![
                    // Left half pure red, right half pure white.
                    LayerQuad {
                        layer_id: 1,
                        kind: LayerQuadKind::SolidColor {
                            rect: Rect::new(0.0, 0.0, 50.0, 200.0),
                            color: 0xffff_0000,
                        },
                        transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                        scroll_id: 0,
                        clip_scroll_id: 0,
                        clip_rect: None,
                        opacity: 1.0,
                        blend_mode: BlendMode::SrcOver,
                        filter_blur_sigma: 0.0,
                        backdrop_blur_sigma: 0.0,
                        sticky: None,
                    },
                    // Dedicated transparent backdrop-blur quad for a 60px sticky header (no clip_rect!).
                    LayerQuad {
                        layer_id: 0x8000_0001,
                        kind: LayerQuadKind::SolidColor {
                            rect: Rect::new(0.0, 0.0, 200.0, 60.0),
                            color: 0x0000_0000,
                        },
                        transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                        scroll_id: 0,
                        clip_scroll_id: 0,
                        clip_rect: None,
                        opacity: 1.0,
                        blend_mode: BlendMode::SrcOver,
                        filter_blur_sigma: 0.0,
                        backdrop_blur_sigma: 10.0,
                        sticky: None,
                    },
                    // Crisp black badge inside the header drawn after the backdrop-blur quad.
                    LayerQuad {
                        layer_id: 2,
                        kind: LayerQuadKind::SolidColor {
                            rect: Rect::new(120.0, 15.0, 160.0, 45.0),
                            color: 0xff00_0000,
                        },
                        transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                        scroll_id: 0,
                        clip_scroll_id: 0,
                        clip_rect: None,
                        opacity: 1.0,
                        blend_mode: BlendMode::SrcOver,
                        filter_blur_sigma: 0.0,
                        backdrop_blur_sigma: 0.0,
                        sticky: None,
                    },
                ],
                text_caret: None,
            },
            0,
        );

        let side = (200.0 * dpr).round() as i32;
        let mut surface = skia_safe::surfaces::raster_n32_premul((side, side)).unwrap();
        renderer.composite(surface.canvas(), 200.0, 200.0, dpr);
        let img = surface.image_snapshot();
        let info = ImageInfo::new(
            (side, side),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            Some(ColorSpace::new_srgb()),
        );
        let row = side as usize * 4;
        let mut pixels = vec![0u8; row * side as usize];
        assert!(img.read_pixels(&info, &mut pixels, row, (0, 0), skia_safe::image::CachingHint::Disallow));
        // Samples the device pixel under CSS point (x, y).
        let px = |x: f32, y: f32| -> (u8, u8, u8) {
            let (dx, dy) = ((x * dpr) as usize, (y * dpr) as usize);
            let i = dy * row + dx * 4;
            (pixels[i], pixels[i + 1], pixels[i + 2])
        };

        // Inside the 60px header near the x=50 seam, red and white must blur together.
        let inside = px(53.0, 30.0);
        assert!(
            inside.1 > 40 && inside.1 < 230,
            "expected blurred pixel inside header near x=50 seam, got {inside:?}"
        );

        // Just below the 60px header (y=62), there must be ZERO blur bleed on either side of x=50.
        assert_eq!(px(48.0, 62.0), (255, 0, 0), "blur bled below header onto red side");
        assert_eq!(px(52.0, 62.0), (255, 255, 255), "blur bled below header onto white side");
        // Far below the header too: the whole page must not be blurred.
        assert_eq!(px(49.5, 180.0), (255, 0, 0), "blur bled far below header onto red side");
        assert_eq!(px(50.5, 180.0), (255, 255, 255), "blur bled far below header onto white side");

        // Badge drawn on top of the header remains completely crisp black.
        assert_eq!(px(140.0, 30.0), (0, 0, 0), "header child badge should remain crisp");
    }

    #[test]
    fn nested_table_and_sticky_header_move_in_lockstep_during_optimistic_scroll() {
        let mut renderer = BvsRenderer::new();
        let root_scroll = ScrollNode {
            scroll_id: 3,
            parent_scroll_id: 0,
            viewport_rect: Rect::new(0.0, 0.0, 200.0, 200.0),
            content_w: 200.0,
            content_h: 1000.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        let table_scroll = ScrollNode {
            scroll_id: 6,
            parent_scroll_id: 3,
            // Document-space container rect y = 120..160
            viewport_rect: Rect::new(20.0, 120.0, 180.0, 160.0),
            content_w: 360.0,
            content_h: 40.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input: None,
        };
        renderer.handle_message(
            ServerMessage::SceneFrame {
                frame_seq: 1,
                ack_input_seq: 0,
                viewport_w: 200.0,
                viewport_h: 200.0,
                dpr: 1.0,
                clear_color: 0xffff_ffff,
                scroll_nodes: vec![root_scroll, table_scroll],
                layers: vec![
                    // Nested horizontally-scrollable blue table at doc y = 120..160
                    LayerQuad {
                        layer_id: 10,
                        scroll_id: 6,
                        clip_scroll_id: 0,
                        opacity: 1.0,
                        transform: [1.0, 0.0, 20.0, 0.0, 1.0, 120.0],
                        clip_rect: None,
                        kind: LayerQuadKind::SolidColor {
                            rect: Rect::new(0.0, 0.0, 360.0, 40.0),
                            color: 0xff00_00ff,
                        },
                        blend_mode: BlendMode::SrcOver,
                        filter_blur_sigma: 0.0,
                        backdrop_blur_sigma: 0.0,
                        sticky: None,
                    },
                    // Red sticky header starting at doc y = 40, sticks to top at scrollY >= 40
                    LayerQuad {
                        layer_id: 11,
                        scroll_id: 3,
                        clip_scroll_id: 0,
                        opacity: 1.0,
                        transform: [1.0, 0.0, 0.0, 0.0, 1.0, 40.0],
                        clip_rect: None,
                        kind: LayerQuadKind::SolidColor {
                            rect: Rect::new(0.0, 0.0, 200.0, 20.0),
                            color: 0xffff_0000,
                        },
                        blend_mode: BlendMode::SrcOver,
                        filter_blur_sigma: 0.0,
                        backdrop_blur_sigma: 0.0,
                        sticky: Some(bvs_proto::StickyConstraint {
                            scroll_id: 3,
                            start_x: 0.0,
                            end_x: 0.0,
                            start_y: 40.0,
                            end_y: 500.0,
                        }),
                    },
                ],
                text_caret: None,
            },
            0,
        );

        // Optimistically scroll page down by 70px without any server SceneFrame update!
        let latched = renderer.scroll.latch_for(6, 0.0, 70.0, None).unwrap();
        renderer
            .scroll
            .scroll_by(latched, 0.0, 70.0, 1, Instant::now());

        let mut surface = skia_safe::surfaces::raster_n32_premul((200, 200)).unwrap();
        renderer.composite(surface.canvas(), 200.0, 200.0, 1.0);
        let img = surface.image_snapshot();
        let info = ImageInfo::new(
            (200, 200),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            Some(ColorSpace::new_srgb()),
        );
        let mut pixels = vec![0u8; 200 * 200 * 4];
        assert!(img.read_pixels(
            &info,
            &mut pixels,
            200 * 4,
            (0, 0),
            skia_safe::image::CachingHint::Disallow
        ));
        let px = |x: usize, y: usize| -> (u8, u8, u8) {
            let i = (y * 200 + x) * 4;
            (pixels[i], pixels[i + 1], pixels[i + 2])
        };

        // Sticky header must have engaged at y = 0..20!
        assert_eq!(px(100, 10), (255, 0, 0), "sticky header should stick at top y=0..20");
        // Blue table must have moved up by 70px to y = 50..90 (NOT frozen at y = 120..160!),
        // and stayed clipped horizontally to x = 20..180.
        assert_eq!(px(100, 70), (0, 0, 255), "nested table should scroll up with parent to y=50..90");
        assert_eq!(px(190, 70), (255, 255, 255), "nested table must stay clipped to x<=180");
        assert_eq!(px(100, 140), (255, 255, 255), "no ghost table left behind at old y=140");
    }

    #[test]
    fn layer_stability_tracker_marks_rapidly_mutating_layers_volatile() {
        let mut tracker = LayerStabilityTracker::default();
        let t0 = Instant::now();
        assert!(!tracker.is_volatile(42, t0));
        tracker.record_mutation(42, t0);
        tracker.record_mutation(42, t0 + Duration::from_millis(100));
        assert!(!tracker.is_volatile(42, t0 + Duration::from_millis(100)));
        tracker.record_mutation(42, t0 + Duration::from_millis(200));
        assert!(tracker.is_volatile(42, t0 + Duration::from_millis(250)));
        assert!(!tracker.is_volatile(42, t0 + Duration::from_millis(2000)));
    }

    #[test]
    fn budgeted_compilation_coalesces_image_rebuilds_and_renders_predecoded_bgra() {
        let mut renderer = BvsRenderer::new();
        renderer.set_budgeted_compilation(true);

        // DisplayList references two images that have not arrived yet.
        renderer.handle_message(
            ServerMessage::DefineDisplayList {
                display_list_id: 77,
                bounds: Rect::xywh(0.0, 0.0, 40.0, 20.0),
                ops: vec![
                    PaintOp::DrawImageRect {
                        image_id: 1,
                        src: Rect::xywh(0.0, 0.0, 2.0, 2.0),
                        dst: Rect::xywh(0.0, 0.0, 20.0, 20.0),
                        alpha: 255,
                        sampling: 0,
                    },
                    PaintOp::DrawImageRect {
                        image_id: 2,
                        src: Rect::xywh(0.0, 0.0, 2.0, 2.0),
                        dst: Rect::xywh(20.0, 0.0, 20.0, 20.0),
                        alpha: 255,
                        sampling: 0,
                    },
                ],
            },
            0,
        );
        renderer.handle_message(
            ServerMessage::SceneFrame {
                frame_seq: 1,
                ack_input_seq: 0,
                viewport_w: 40.0,
                viewport_h: 20.0,
                dpr: 1.0,
                clear_color: 0xff00_0000,
                scroll_nodes: vec![],
                layers: vec![LayerQuad {
                    layer_id: 1,
                    kind: LayerQuadKind::DisplayList { display_list_id: 77 },
                    transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    clip_rect: None,
                    opacity: 1.0,
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                }],
                text_caret: None,
            },
            0,
        );

        assert!(renderer.has_pending_work());
        assert!(renderer.process_pending_work(Duration::from_millis(10)));
        assert!(!renderer.has_pending_work());

        // Both pre-decoded BGRA8888 Premul images arrive in the same burst (red left, green right).
        let red_bgra = [0u8, 0, 255, 255].repeat(4);
        let green_bgra = [0u8, 255, 0, 255].repeat(4);
        renderer.define_predecoded_image(1, 2, 2, 2, 2, &red_bgra, 16);
        renderer.define_predecoded_image(2, 2, 2, 2, 2, &green_bgra, 16);
        // Coalesced into a single pending rebuild for DL 77.
        assert_eq!(renderer.queued_dl_rebuilds.len(), 1);
        assert!(renderer.process_pending_work(Duration::from_millis(10)));
        assert!(!renderer.has_pending_work());

        let mut surface = skia_safe::surfaces::raster_n32_premul((40, 20)).unwrap();
        renderer.composite(surface.canvas(), 40.0, 20.0, 1.0);
        let img = surface.image_snapshot();
        let info = ImageInfo::new(
            (40, 20),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            Some(ColorSpace::new_srgb()),
        );
        let mut pixels = vec![0u8; 40 * 20 * 4];
        assert!(img.read_pixels(
            &info,
            &mut pixels,
            40 * 4,
            (0, 0),
            skia_safe::image::CachingHint::Disallow
        ));
        let px = |x: usize, y: usize| -> (u8, u8, u8) {
            let i = (y * 40 + x) * 4;
            (pixels[i], pixels[i + 1], pixels[i + 2])
        };
        assert_eq!(px(10, 10), (255, 0, 0));
        assert_eq!(px(30, 10), (0, 255, 0));
    }
}
