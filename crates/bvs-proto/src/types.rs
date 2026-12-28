/// Wire frame magic bytes (`"BV"` in little-endian).
pub const BVS_MAGIC: u16 = 0x4256;
pub const BVS_VERSION: u8 = 1;

/// Axis-aligned rectangle `[left, top, right, bottom]` in logical CSS pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

impl Rect {
    pub const fn new(left: f32, top: f32, right: f32, bottom: f32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    pub const fn xywh(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        }
    }

    pub fn width(self) -> f32 {
        self.right - self.left
    }

    pub fn height(self) -> f32 {
        self.bottom - self.top
    }

    pub fn contains(self, x: f32, y: f32) -> bool {
        x >= self.left && x <= self.right && y >= self.top && y <= self.bottom
    }
}

/// 2D affine transform `[scale_x, skew_x, trans_x, skew_y, scale_y, trans_y]`.
pub type Matrix2d = [f32; 6];

pub const IDENTITY_MATRIX: Matrix2d = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BlendMode {
    SrcOver = 0,
    Multiply = 1,
    Screen = 2,
    Overlay = 3,
    Src = 4,
    Clear = 5,
    Dst = 6,
    SrcIn = 7,
    DstIn = 8,
    SrcOut = 9,
    DstOut = 10,
    SrcATop = 11,
    DstATop = 12,
    Xor = 13,
    Plus = 14,
    Modulate = 15,
    Darken = 16,
    Lighten = 17,
    ColorDodge = 18,
    ColorBurn = 19,
    HardLight = 20,
    SoftLight = 21,
    Difference = 22,
    Exclusion = 23,
    Hue = 24,
    Saturation = 25,
    Color = 26,
    Luminosity = 27,
}

impl BlendMode {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::SrcOver),
            1 => Some(Self::Multiply),
            2 => Some(Self::Screen),
            3 => Some(Self::Overlay),
            4 => Some(Self::Src),
            5 => Some(Self::Clear),
            6 => Some(Self::Dst),
            7 => Some(Self::SrcIn),
            8 => Some(Self::DstIn),
            9 => Some(Self::SrcOut),
            10 => Some(Self::DstOut),
            11 => Some(Self::SrcATop),
            12 => Some(Self::DstATop),
            13 => Some(Self::Xor),
            14 => Some(Self::Plus),
            15 => Some(Self::Modulate),
            16 => Some(Self::Darken),
            17 => Some(Self::Lighten),
            18 => Some(Self::ColorDodge),
            19 => Some(Self::ColorBurn),
            20 => Some(Self::HardLight),
            21 => Some(Self::SoftLight),
            22 => Some(Self::Difference),
            23 => Some(Self::Exclusion),
            24 => Some(Self::Hue),
            25 => Some(Self::Saturation),
            26 => Some(Self::Color),
            27 => Some(Self::Luminosity),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TileMode {
    Clamp = 0,
    Repeat = 1,
    Mirror = 2,
    Decal = 3,
}

impl TileMode {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Clamp),
            1 => Some(Self::Repeat),
            2 => Some(Self::Mirror),
            3 => Some(Self::Decal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LinearGradient {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
    pub tile_mode: TileMode,
    pub matrix: Matrix2d,
    pub colors: Vec<u32>,
    pub positions: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RadialGradient {
    pub cx: f32,
    pub cy: f32,
    pub radius: f32,
    pub tile_mode: TileMode,
    pub matrix: Matrix2d,
    pub colors: Vec<u32>,
    pub positions: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ConicalGradient {
    pub start_x: f32,
    pub start_y: f32,
    pub start_r: f32,
    pub end_x: f32,
    pub end_y: f32,
    pub end_r: f32,
    pub tile_mode: TileMode,
    pub matrix: Matrix2d,
    pub colors: Vec<u32>,
    pub positions: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SweepGradient {
    pub cx: f32,
    pub cy: f32,
    pub start_angle: f32,
    pub end_angle: f32,
    pub tile_mode: TileMode,
    pub matrix: Matrix2d,
    pub colors: Vec<u32>,
    pub positions: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PaintShader {
    Linear(LinearGradient),
    Radial(RadialGradient),
    Conical(ConicalGradient),
    Sweep(SweepGradient),
    Image {
        image_id: u64,
        tmx: TileMode,
        tmy: TileMode,
        matrix: Matrix2d,
    },
    Picture {
        display_list_id: u64,
        tile: Rect,
        tmx: TileMode,
        tmy: TileMode,
        matrix: Matrix2d,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct DashEffect {
    pub phase: f32,
    pub intervals: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Paint {
    /// ARGB8888 color.
    pub color: u32,
    pub stroke: bool,
    pub stroke_width: f32,
    pub antialias: bool,
    pub blend_mode: BlendMode,
    pub shader: Option<PaintShader>,
    pub blur_sigma: Option<f32>,
    pub dash: Option<DashEffect>,
}

impl Paint {
    pub fn fill(color: u32) -> Self {
        Self {
            color,
            stroke: false,
            stroke_width: 0.0,
            antialias: true,
            blend_mode: BlendMode::SrcOver,
            shader: None,
            blur_sigma: None,
            dash: None,
        }
    }

    pub fn stroke(color: u32, width: f32) -> Self {
        Self {
            color,
            stroke: true,
            stroke_width: width,
            antialias: true,
            blend_mode: BlendMode::SrcOver,
            shader: None,
            blur_sigma: None,
            dash: None,
        }
    }

    pub fn with_linear_gradient(mut self, grad: LinearGradient) -> Self {
        self.shader = Some(PaintShader::Linear(grad));
        self
    }

    pub fn with_radial_gradient(mut self, grad: RadialGradient) -> Self {
        self.shader = Some(PaintShader::Radial(grad));
        self
    }

    pub fn with_shader(mut self, shader: PaintShader) -> Self {
        self.shader = Some(shader);
        self
    }

    pub fn with_blur(mut self, sigma: f32) -> Self {
        self.blur_sigma = Some(sigma);
        self
    }

    pub fn with_dash(mut self, dash: DashEffect) -> Self {
        self.dash = Some(dash);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PathVerb {
    Move = 0,
    Line = 1,
    Quad = 2,
    Cubic = 3,
    Close = 4,
}

impl PathVerb {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Move),
            1 => Some(Self::Line),
            2 => Some(Self::Quad),
            3 => Some(Self::Cubic),
            4 => Some(Self::Close),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PaintOp {
    Save,
    Restore,
    SaveLayer {
        bounds: Option<Rect>,
        alpha: u8,
        blend_mode: BlendMode,
        blur_sigma: f32,
    },
    Translate {
        dx: f32,
        dy: f32,
    },
    Scale {
        sx: f32,
        sy: f32,
    },
    ConcatMatrix {
        matrix: Matrix2d,
    },
    ClipRect {
        rect: Rect,
        antialias: bool,
        difference: bool,
    },
    ClipRRect {
        rect: Rect,
        rx: f32,
        ry: f32,
        antialias: bool,
        difference: bool,
    },
    ClipPath {
        verbs: Vec<PathVerb>,
        points: Vec<f32>,
        antialias: bool,
        difference: bool,
        even_odd: bool,
        inverse: bool,
    },
    DrawRect {
        rect: Rect,
        paint: Paint,
    },
    DrawRRect {
        rect: Rect,
        rx: f32,
        ry: f32,
        paint: Paint,
    },
    DrawDRRect {
        outer: Rect,
        outer_rx: f32,
        outer_ry: f32,
        inner: Rect,
        inner_rx: f32,
        inner_ry: f32,
        paint: Paint,
    },
    DrawOval {
        rect: Rect,
        paint: Paint,
    },
    DrawCircle {
        cx: f32,
        cy: f32,
        radius: f32,
        paint: Paint,
    },
    DrawLine {
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        paint: Paint,
    },
    DrawPath {
        verbs: Vec<PathVerb>,
        points: Vec<f32>,
        even_odd: bool,
        inverse: bool,
        paint: Paint,
    },
    DrawImageRect {
        image_id: u64,
        src: Rect,
        dst: Rect,
        sampling: u8,
        alpha: u8,
    },
    DrawGlyphs {
        font_id: u64,
        size: f32,
        origin_x: f32,
        origin_y: f32,
        paint: Paint,
        glyphs: Vec<u16>,
        /// Interleaved `[x0, y0, x1, y1, ...]` relative to `(origin_x, origin_y)`.
        positions: Vec<f32>,
    },
    DrawText {
        font_id: u64,
        size: f32,
        x: f32,
        y: f32,
        paint: Paint,
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FontAxis {
    pub tag: u32,
    pub value: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ImageEncoding {
    Png = 0,
    Jpeg = 1,
    Webp = 2,
    Avif = 3,
    Rgba8888 = 4,
}

impl ImageEncoding {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Png),
            1 => Some(Self::Jpeg),
            2 => Some(Self::Webp),
            3 => Some(Self::Avif),
            4 => Some(Self::Rgba8888),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScrollNode {
    pub scroll_id: u32,
    pub parent_scroll_id: u32,
    pub viewport_rect: Rect,
    pub content_w: f32,
    pub content_h: f32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    /// How the scroller takes wheel input; None when the browser did not say (older builds).
    pub input: Option<ScrollInput>,
}

/// What a scroller does with wheel input, as Chromium decides it (its cc `ScrollNode`): which
/// axes the user may scroll, whether it is the viewport, and its `overscroll-behavior`. Viewers
/// need it to move the scroller Chromium moves with each wheel event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrollInput {
    pub user_scrollable_x: bool,
    pub user_scrollable_y: bool,
    /// The visual viewport, which scrolls when pinch-zoomed.
    pub inner_viewport: bool,
    /// The layout viewport: the document's own scroller.
    pub outer_viewport: bool,
    pub overscroll_x: OverscrollBehavior,
    pub overscroll_y: OverscrollBehavior,
}

/// CSS `overscroll-behavior` on one axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OverscrollBehavior {
    #[default]
    Auto,
    Contain,
    None,
}

impl ScrollInput {
    /// Packed in one byte: bit 0 user-scrollable x, bit 1 y, bit 2 inner viewport, bit 3 outer
    /// viewport, bits 4-5 overscroll-behavior x, bits 6-7 y (0 auto, 1 contain, 2 none).
    pub fn to_bits(self) -> u8 {
        let osb = |b: OverscrollBehavior| match b {
            OverscrollBehavior::Auto => 0u8,
            OverscrollBehavior::Contain => 1,
            OverscrollBehavior::None => 2,
        };
        u8::from(self.user_scrollable_x)
            | (u8::from(self.user_scrollable_y) << 1)
            | (u8::from(self.inner_viewport) << 2)
            | (u8::from(self.outer_viewport) << 3)
            | (osb(self.overscroll_x) << 4)
            | (osb(self.overscroll_y) << 6)
    }

    pub fn from_bits(bits: u8) -> Self {
        let osb = |v: u8| match v & 3 {
            1 => OverscrollBehavior::Contain,
            2 => OverscrollBehavior::None,
            _ => OverscrollBehavior::Auto,
        };
        Self {
            user_scrollable_x: bits & 1 != 0,
            user_scrollable_y: bits & 2 != 0,
            inner_viewport: bits & 4 != 0,
            outer_viewport: bits & 8 != 0,
            overscroll_x: osb(bits >> 4),
            overscroll_y: osb(bits >> 6),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum LayerQuadKind {
    DisplayList { display_list_id: u64 },
    SolidColor { rect: Rect, color: u32 },
    ExternalTexture { surface_id: u64, dst_rect: Rect },
}

/// Client-side piecewise-linear sticky clamp range for `position: sticky` layers.
///
/// For any axis with `end > start`, the client evaluates
/// `sticky_offset(p) = (p - start).clamp(0.0, end - start)` against `scroll_id`'s
/// local predicted scroll offset `p`. The server subtracts `sticky_offset(srv_p)`
/// when decomposing `LayerQuad::transform`, so top/bottom/left/right sticky
/// clamping all share one exact formula with zero snap when crossing thresholds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StickyConstraint {
    pub scroll_id: u32,
    pub start_x: f32,
    pub end_x: f32,
    pub start_y: f32,
    pub end_y: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayerQuad {
    pub layer_id: u32,
    pub scroll_id: u32,
    pub clip_scroll_id: u32,
    pub opacity: f32,
    pub transform: Matrix2d,
    pub clip_rect: Option<Rect>,
    pub kind: LayerQuadKind,
    pub blend_mode: BlendMode,
    pub filter_blur_sigma: f32,
    pub backdrop_blur_sigma: f32,
    pub sticky: Option<StickyConstraint>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CursorKind {
    Default = 0,
    Pointer = 1,
    Text = 2,
    Grab = 3,
    Grabbing = 4,
    NotAllowed = 5,
    EwResize = 6,
    NsResize = 7,
    NeswResize = 8,
    NwseResize = 9,
    Move = 10,
    Crosshair = 11,
    Wait = 12,
    Progress = 13,
    Help = 14,
    ZoomIn = 15,
    ZoomOut = 16,
    Copy = 17,
    Alias = 18,
    Cell = 19,
    VerticalText = 20,
    ContextMenu = 21,
    None = 22,
}

impl CursorKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Default),
            1 => Some(Self::Pointer),
            2 => Some(Self::Text),
            3 => Some(Self::Grab),
            4 => Some(Self::Grabbing),
            5 => Some(Self::NotAllowed),
            6 => Some(Self::EwResize),
            7 => Some(Self::NsResize),
            8 => Some(Self::NeswResize),
            9 => Some(Self::NwseResize),
            10 => Some(Self::Move),
            11 => Some(Self::Crosshair),
            12 => Some(Self::Wait),
            13 => Some(Self::Progress),
            14 => Some(Self::Help),
            15 => Some(Self::ZoomIn),
            16 => Some(Self::ZoomOut),
            17 => Some(Self::Copy),
            18 => Some(Self::Alias),
            19 => Some(Self::Cell),
            20 => Some(Self::VerticalText),
            21 => Some(Self::ContextMenu),
            22 => Some(Self::None),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectOptionItem {
    pub index: u32,
    pub label: String,
    pub disabled: bool,
    pub group: String,
}

/// What kind of browser surface a tab-list entry is. Extension popups, side
/// panels and offscreen documents are streamed and automated like tabs, but
/// clients present them outside the tab strip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
#[repr(u8)]
pub enum TabKind {
    #[default]
    Tab = 0,
    ExtensionPopup = 1,
    ExtensionSidePanel = 2,
    OffscreenDocument = 3,
}

impl TabKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Tab),
            1 => Some(Self::ExtensionPopup),
            2 => Some(Self::ExtensionSidePanel),
            3 => Some(Self::OffscreenDocument),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::ExtensionPopup => "extension_popup",
            Self::ExtensionSidePanel => "extension_side_panel",
            Self::OffscreenDocument => "offscreen_document",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "tab" => Some(Self::Tab),
            "extension_popup" => Some(Self::ExtensionPopup),
            "extension_side_panel" => Some(Self::ExtensionSidePanel),
            "offscreen_document" => Some(Self::OffscreenDocument),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TabInfo {
    pub tab_id: u32,
    pub kind: TabKind,
    pub title: String,
    pub url: String,
    pub is_loading: bool,
    pub favicon_url: String,
    /// The extension that owns a popup, side panel or offscreen document; empty for tabs.
    pub extension_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ServerMessage {
    HelloAck {
        session_id: String,
        server_time_us: u64,
        capabilities: u32,
    },
    DefineFont {
        font_id: u64,
        ttc_index: u32,
        family_hint: String,
        axes: Vec<FontAxis>,
        data: Vec<u8>,
    },
    DefineImage {
        image_id: u64,
        encoding: ImageEncoding,
        width: u32,
        height: u32,
        data: Vec<u8>,
    },
    DefineDisplayList {
        display_list_id: u64,
        bounds: Rect,
        ops: Vec<PaintOp>,
    },
    EvictResources {
        fonts: Vec<u64>,
        images: Vec<u64>,
        display_lists: Vec<u64>,
    },
    SceneFrame {
        frame_seq: u64,
        ack_input_seq: u64,
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        clear_color: u32,
        scroll_nodes: Vec<ScrollNode>,
        layers: Vec<LayerQuad>,
        /// Where typing goes on, when a viewer can tell what the next letter will look like.
        text_caret: Option<TextCaret>,
    },
    PageMeta {
        url: String,
        title: String,
        cursor: CursorKind,
        can_go_back: bool,
        can_go_forward: bool,
        is_loading: bool,
    },
    ClipboardCopy {
        text: String,
    },
    TabList {
        active_tab_id: u32,
        tabs: Vec<TabInfo>,
    },
    AccessibilityTree {
        tree_seq: u64,
        focused_node_id: u32,
        nodes: Vec<AxNode>,
    },
    UpdateExternalTexture {
        surface_id: u64,
        codec: TextureCodec,
        width: u32,
        height: u32,
        timestamp_us: u64,
        is_keyframe: bool,
        data: Vec<u8>,
    },
    AudioChunk {
        stream_id: u32,
        codec: AudioCodec,
        sample_rate: u32,
        channels: u8,
        timestamp_us: u64,
        data: Vec<u8>,
        /// Monotonic server clock in microseconds when emitted live (`0` if unstamped).
        server_time_us: u64,
    },
    FindResult {
        active_match: u32,
        total_matches: u32,
    },
    SelectPopup {
        rect: Rect,
        selected_index: i32,
        options: Vec<SelectOptionItem>,
    },
    FileChooserOpened {
        backend_dom_node_id: u32,
        multiple: bool,
    },
    DownloadReady {
        download_id: String,
        filename: String,
        size_bytes: u64,
    },
    CursorRegions {
        scroll_x: f32,
        scroll_y: f32,
        regions: Vec<CursorRegion>,
    },
    ContextMenu {
        x: f32,
        y: f32,
        link_url: String,
        selection_text: String,
        is_editable: bool,
        can_go_back: bool,
        can_go_forward: bool,
    },
    ConfigureExternalVideo {
        surface_id: u64,
        config_seq: u32,
        codec: TextureCodec,
        coded_width: u32,
        coded_height: u32,
        visible_width: u32,
        visible_height: u32,
        codec_string: String,
        description: Vec<u8>,
    },
    PresentExternalTexture {
        surface_id: u64,
        config_seq: u32,
        timestamp_us: u64,
        /// Monotonic server clock in microseconds when emitted live (`0` for snapshot/unstamped).
        server_time_us: u64,
    },
    MultiplayerState {
        self_peer_id: u32,
        max_seats: u8,
        shared_viewport_w: f32,
        shared_viewport_h: f32,
        peers: Vec<MultiplayerPeer>,
    },
    /// The viewer may not see the page its tab shows (a tab link locked to another site): until
    /// a `PageWithheld { withheld: false }`, it gets nothing of the page.
    PageWithheld {
        withheld: bool,
    },
    /// The glyphs of the characters a viewer may draw ahead of the page (see [`TextCaret`]), in
    /// `font_id` at `size` CSS px. Sent only to viewers that ask for it (`typing=1`).
    DefineAlphabet {
        alphabet_id: u64,
        font_id: u64,
        size: f32,
        glyphs: Vec<AlphabetGlyph>,
    },
    /// Authoritative per-tab Figma-style page markup + tab chat snapshot (UTF-8 JSON payload).
    CollabState {
        tab_id: u32,
        payload_json: String,
    },
}

pub const MAX_MULTIPLAYER_SEATS: u8 = 4;
pub const SEAT_SPECTATOR: u8 = 0xFF;

pub const PEER_FLAG_READ_ONLY: u8 = 1 << 0;
pub const PEER_FLAG_CURSOR_VISIBLE: u8 = 1 << 1;
pub const PEER_FLAG_TYPING: u8 = 1 << 2;
/// Peer is connected via a single-tab share link rather than a whole-browser link.
pub const PEER_FLAG_TAB_LINK: u8 = 1 << 3;

#[derive(Debug, Clone, PartialEq)]
pub struct MultiplayerPeer {
    pub peer_id: u32,
    pub seat: u8,
    pub color: u32,
    pub name: String,
    pub tab_id: u32,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub scroll_y: f32,
    pub cursor_x: f32,
    pub cursor_y: f32,
    pub cursor_kind: CursorKind,
    pub buttons: u8,
    pub flags: u8,
    pub click_seq: u32,
}

pub const MEDIA_FLAG_TEMPORAL_MASK: u8 = 0x03;
pub const MEDIA_FLAG_KEYFRAME: u8 = 1 << 2;
pub const MEDIA_FLAG_PASSTHROUGH: u8 = 1 << 3;
pub const MEDIA_FLAG_DISCARDABLE: u8 = 1 << 4;

pub const MEDIA_CODEC_BIT_H264: u8 = 1 << 0;
pub const MEDIA_CODEC_BIT_VP8: u8 = 1 << 1;
pub const MEDIA_CODEC_BIT_VP9: u8 = 1 << 2;
pub const MEDIA_CODEC_BIT_AV1: u8 = 1 << 3;
pub const MEDIA_CODEC_BITS_ALL: u8 =
    MEDIA_CODEC_BIT_H264 | MEDIA_CODEC_BIT_VP8 | MEDIA_CODEC_BIT_VP9 | MEDIA_CODEC_BIT_AV1;

pub const CURSOR_REGION_FIXED: u8 = 1 << 0;
pub const CURSOR_REGION_PASS_THROUGH: u8 = 1 << 1;
pub const CURSOR_REGION_EDITABLE: u8 = 1 << 2;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CursorRegion {
    pub rect: Rect,
    pub cursor: CursorKind,
    pub flags: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TextureCodec {
    Rgba8888 = 0,
    Jpeg = 1,
    Webp = 2,
    Png = 3,
    H264 = 4,
    Vp8 = 5,
    Vp9 = 6,
    Av1 = 7,
}

impl TextureCodec {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Rgba8888),
            1 => Some(Self::Jpeg),
            2 => Some(Self::Webp),
            3 => Some(Self::Png),
            4 => Some(Self::H264),
            5 => Some(Self::Vp8),
            6 => Some(Self::Vp9),
            7 => Some(Self::Av1),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AudioCodec {
    PcmF32 = 0,
    Opus = 1,
}

impl AudioCodec {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::PcmF32),
            1 => Some(Self::Opus),
            _ => None,
        }
    }
}

pub const AX_FLAG_FOCUSABLE: u16 = 1 << 0;
pub const AX_FLAG_FOCUSED: u16 = 1 << 1;
pub const AX_FLAG_DISABLED: u16 = 1 << 2;
pub const AX_FLAG_CHECKED: u16 = 1 << 3;
pub const AX_FLAG_CHECKED_MIXED: u16 = 1 << 4;
pub const AX_FLAG_EXPANDED: u16 = 1 << 5;
pub const AX_FLAG_HAS_EXPANDED: u16 = 1 << 6;
pub const AX_FLAG_SELECTED: u16 = 1 << 7;
pub const AX_FLAG_REQUIRED: u16 = 1 << 8;
pub const AX_FLAG_READONLY: u16 = 1 << 9;
pub const AX_FLAG_MULTILINE: u16 = 1 << 10;
pub const AX_FLAG_PRESSED: u16 = 1 << 11;
pub const AX_FLAG_MODAL: u16 = 1 << 12;

#[derive(Debug, Clone, PartialEq)]
pub struct AxNode {
    pub node_id: u32,
    pub parent_id: u32,
    pub backend_dom_node_id: u32,
    pub role: String,
    pub name: String,
    pub description: String,
    pub value: String,
    pub bounds: Option<Rect>,
    pub flags: u16,
    pub heading_level: u8,
    /// 0 = none, 1 = polite, 2 = assertive
    pub live: u8,
    pub href: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum A11yActionKind {
    Focus = 0,
    Click = 1,
    SetValue = 2,
}

impl A11yActionKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Focus),
            1 => Some(Self::Click),
            2 => Some(Self::SetValue),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PointerKind {
    Move = 0,
    Down = 1,
    Up = 2,
}

impl PointerKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Move),
            1 => Some(Self::Down),
            2 => Some(Self::Up),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum KeyKind {
    Down = 0,
    Up = 1,
}

impl KeyKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Down),
            1 => Some(Self::Up),
            _ => None,
        }
    }
}

/// The caret at the end of the plain text field that has the focus: all a viewer needs
/// to draw the next letters before the page does (docs/PROTOCOL.md, "Typing ahead"). It says how
/// long the text is, never what it is. Lengths are CSS px of the viewport.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TextCaret {
    /// Changes when another field gets the focus.
    pub field_id: u32,
    /// Length of the text, in UTF-16 units.
    pub length: u32,
    /// How many more the field takes, `u32::MAX` if any number.
    pub room: u32,
    /// Where the text's box starts. Chromium puts the caret on a whole pixel of it, and then on one
    /// of the page.
    pub left: f32,
    /// Where the text ends, and the next letter starts.
    pub x: f32,
    /// The line the next letter goes on, on which the caret is from `top` to `bottom`.
    pub baseline: f32,
    pub top: f32,
    pub bottom: f32,
    /// The box the text shows in: the field scrolls when it would pass the right edge.
    pub clip: Rect,
    pub color: u32,
    /// Pages hide the caret by making it transparent.
    pub caret_color: u32,
    pub letter_spacing: f32,
    /// The `DefineAlphabet` the letters come from.
    pub alphabet_id: u64,
    /// The viewer's last key press or click that the page had handled: its `seq`, 0 if none is
    /// known. Chromium says when it was made (µs since the Unix epoch), and the server puts there
    /// which it was of the viewer it sends the scene to.
    pub last_press: u64,
}

/// How one character looks in a font at a size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AlphabetGlyph {
    /// A UTF-16 unit.
    pub character: u16,
    pub glyph: u16,
    pub advance: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum NavActionKind {
    Back = 0,
    Forward = 1,
    Reload = 2,
}

impl NavActionKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Back),
            1 => Some(Self::Forward),
            2 => Some(Self::Reload),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientMessage {
    ClientHello {
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
        client_name: String,
    },
    ViewportResize {
        viewport_w: f32,
        viewport_h: f32,
        dpr: f32,
    },
    Navigate {
        url: String,
    },
    PointerEvent {
        seq: u64,
        kind: PointerKind,
        button: u8,
        x: f32,
        y: f32,
        modifiers: u8,
    },
    ScrollEvent {
        seq: u64,
        scroll_id: u32,
        x: f32,
        y: f32,
        delta_x: f32,
        delta_y: f32,
        predicted_x: f32,
        predicted_y: f32,
    },
    KeyEvent {
        seq: u64,
        kind: KeyKind,
        modifiers: u8,
        code: String,
        key: String,
        text: String,
    },
    NavAction {
        action: NavActionKind,
    },
    ClipboardPaste {
        text: String,
    },
    TabCreate {
        url: String,
    },
    TabSelect {
        tab_id: u32,
    },
    TabClose {
        tab_id: u32,
    },
    A11yAction {
        backend_dom_node_id: u32,
        action: A11yActionKind,
        value: String,
    },
    FindInPage {
        query: String,
        forward: bool,
        next: bool,
    },
    SelectOption {
        index: i32,
    },
    ContextMenuRequest {
        x: f32,
        y: f32,
    },
    MediaFeedback {
        last_mile_kbps: u32,
        supported_codecs: u8,
        request_keyframe_surface_id: u64,
    },
    /// Updates optional display name (empty = unchanged) and cursor visibility
    /// (0 = hidden, 1 = visible, 2 = unchanged).
    PresenceUpdate {
        name: String,
        cursor_visible: u8,
    },
    /// Updates this viewer's independent vertical scroll offset in multiplayer mode so the
    /// server can extend the shared virtual Chrome viewport height to cover every viewer.
    MultiplayerScroll {
        scroll_y: f32,
    },
    /// Per-tab collaboration mutation (page markup, comment pins/replies, tab chat; UTF-8 JSON).
    CollabAction {
        payload_json: String,
    },
}

impl ClientMessage {
    /// Whether this message is something a person (or agent) did to the browser, as opposed to
    /// what a connected viewer sends on its own: its hello, its window size, its media feedback.
    /// A viewer left open sends only the latter, so only the former shows the browser is in use.
    pub fn is_user_input(&self) -> bool {
        !matches!(
            self,
            Self::ClientHello { .. }
                | Self::ViewportResize { .. }
                | Self::MediaFeedback { .. }
                | Self::PresenceUpdate { .. }
        )
    }
}

#[cfg(test)]
mod client_message_tests {
    use super::*;

    #[test]
    fn only_deliberate_messages_are_user_input() {
        let passive = [
            ClientMessage::ClientHello {
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 2.0,
                client_name: "test".into(),
            },
            ClientMessage::ViewportResize { viewport_w: 800.0, viewport_h: 600.0, dpr: 2.0 },
            ClientMessage::MediaFeedback {
                last_mile_kbps: 0,
                supported_codecs: 0,
                request_keyframe_surface_id: 0,
            },
        ];
        for msg in &passive {
            assert!(!msg.is_user_input(), "{msg:?} is sent by an idle viewer");
        }
        let deliberate = [
            ClientMessage::Navigate { url: "https://example.com".into() },
            ClientMessage::KeyEvent {
                seq: 1,
                kind: KeyKind::Down,
                modifiers: 0,
                code: "KeyA".into(),
                key: "a".into(),
                text: "a".into(),
            },
            ClientMessage::ScrollEvent {
                seq: 1,
                scroll_id: 0,
                x: 0.0,
                y: 0.0,
                delta_x: 0.0,
                delta_y: 10.0,
                predicted_x: 0.0,
                predicted_y: 0.0,
            },
            ClientMessage::TabSelect { tab_id: 2 },
            ClientMessage::MultiplayerScroll { scroll_y: 1200.0 },
        ];
        for msg in &deliberate {
            assert!(msg.is_user_input(), "{msg:?} is user input");
        }
    }
}
