use std::collections::HashMap;
use std::fmt::Write as _;

use bvs_proto::{
    AxNode, IDENTITY_MATRIX, ImageEncoding, LayerQuad, LayerQuadKind, Matrix2d, Paint, PaintOp,
    PaintShader, PathVerb, Rect, ScrollNode, ServerMessage, TabInfo, TextureCodec,
};
use unicode_width::UnicodeWidthChar;

use crate::font_cmap::FontCmap;

const ASCII_RAMP: &[u8] = b" .:-=+*#%@";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderMode {
    /// Browsh-style 24-bit truecolor upper half-blocks (`▀`) + crisp vector text overlay.
    Hybrid,
    /// Classic ASCII luminance shading (` .:-=+*#%@`) + crisp vector text overlay.
    Ascii,
    /// High-resolution 2×4 Unicode Braille (`⠀`..`⣿`) graphics + crisp vector text overlay.
    Braille,
}

impl RenderMode {
    pub fn next(self) -> Self {
        match self {
            Self::Hybrid => Self::Ascii,
            Self::Ascii => Self::Braille,
            Self::Braille => Self::Hybrid,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Hybrid => "HALF",
            Self::Ascii => "ASCII",
            Self::Braille => "BRAIL",
        }
    }

    fn sub_x(self) -> usize {
        match self {
            Self::Hybrid | Self::Ascii => 1,
            Self::Braille => 2,
        }
    }

    fn sub_y(self) -> usize {
        match self {
            Self::Hybrid | Self::Ascii => 2,
            Self::Braille => 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    pub const BLACK: Self = Self { r: 0, g: 0, b: 0 };
    pub const WHITE: Self = Self {
        r: 255,
        g: 255,
        b: 255,
    };

    #[inline]
    pub fn from_argb(argb: u32) -> (Self, u8) {
        let a = ((argb >> 24) & 0xFF) as u8;
        let r = ((argb >> 16) & 0xFF) as u8;
        let g = ((argb >> 8) & 0xFF) as u8;
        let b = (argb & 0xFF) as u8;
        (Self { r, g, b }, a)
    }

    #[inline]
    pub fn blend(self, fg: Self, alpha: u8) -> Self {
        if alpha == 255 {
            return fg;
        }
        if alpha == 0 {
            return self;
        }
        let a = alpha as u16;
        let inv = 255 - a;
        Self {
            r: ((fg.r as u16 * a + self.r as u16 * inv + 127) / 255) as u8,
            g: ((fg.g as u16 * a + self.g as u16 * inv + 127) / 255) as u8,
            b: ((fg.b as u16 * a + self.b as u16 * inv + 127) / 255) as u8,
        }
    }

    #[inline]
    pub fn luma(self) -> u8 {
        ((77u16 * self.r as u16 + 150u16 * self.g as u16 + 29u16 * self.b as u16) >> 8) as u8
    }

    #[inline]
    pub fn avg(a: Self, b: Self) -> Self {
        Self {
            r: ((a.r as u16 + b.r as u16) / 2) as u8,
            g: ((a.g as u16 + b.g as u16) / 2) as u8,
            b: ((a.b as u16 + b.b as u16) / 2) as u8,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TermCell {
    ch: char,
    fg: Rgb,
    bg: Rgb,
    bold: bool,
    italic: bool,
    underline: bool,
}

impl Default for TermCell {
    fn default() -> Self {
        Self {
            ch: ' ',
            fg: Rgb::WHITE,
            bg: Rgb::BLACK,
            bold: false,
            italic: false,
            underline: false,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct TextOverlay {
    ch: char,
    fg: Rgb,
    bold: bool,
    italic: bool,
}

#[derive(Debug, Clone)]
struct DecodedImage {
    width: u32,
    height: u32,
    /// Tightly packed RGBA8888.
    rgba: Vec<u8>,
}

impl DecodedImage {
    fn decode(encoding: ImageEncoding, width: u32, height: u32, data: &[u8]) -> Option<Self> {
        match encoding {
            ImageEncoding::Rgba8888 => {
                let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
                if data.len() < expected || width == 0 || height == 0 {
                    return None;
                }
                Some(Self {
                    width,
                    height,
                    rgba: data[..expected].to_vec(),
                })
            }
            ImageEncoding::Png | ImageEncoding::Jpeg | ImageEncoding::Webp => {
                let img = image::load_from_memory(data).ok()?.to_rgba8();
                let (w, h) = img.dimensions();
                if w == 0 || h == 0 {
                    return None;
                }
                Some(Self {
                    width: w,
                    height: h,
                    rgba: img.into_raw(),
                })
            }
            ImageEncoding::Avif => None,
        }
    }

    #[inline]
    fn sample(&self, u: f32, v: f32) -> (Rgb, u8) {
        let x = ((u.clamp(0.0, 0.9999) * self.width as f32) as u32).min(self.width - 1);
        let y = ((v.clamp(0.0, 0.9999) * self.height as f32) as u32).min(self.height - 1);
        let idx = ((y * self.width + x) * 4) as usize;
        (
            Rgb {
                r: self.rgba[idx],
                g: self.rgba[idx + 1],
                b: self.rgba[idx + 2],
            },
            self.rgba[idx + 3],
        )
    }
}

#[derive(Debug, Clone)]
struct DisplayList {
    ops: Vec<PaintOp>,
}

#[derive(Debug, Clone)]
struct SavedScene {
    viewport_w: f32,
    viewport_h: f32,
    clear_color: u32,
    scroll_nodes: Vec<ScrollNode>,
    layers: Vec<LayerQuad>,
}

#[derive(Debug, Clone)]
struct CanvasState {
    matrix: Matrix2d,
    clip: Option<Rect>,
    alpha: f32,
}

/// Interactive browser chrome state rendered in row 0 (and optional help modal).
#[derive(Debug, Clone)]
pub struct ChromeState {
    pub url: String,
    pub title: String,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub is_loading: bool,
    pub tabs: Vec<TabInfo>,
    pub active_tab_id: u32,
    pub url_bar_focused: bool,
    pub url_input: String,
    pub show_help: bool,
    pub status_banner: Option<String>,
}

impl Default for ChromeState {
    fn default() -> Self {
        Self {
            url: String::new(),
            title: "browsish".to_owned(),
            can_go_back: false,
            can_go_forward: false,
            is_loading: false,
            tabs: Vec::new(),
            active_tab_id: 0,
            url_bar_focused: false,
            url_input: String::new(),
            show_help: false,
            status_banner: Some("Connecting to browser...".to_owned()),
        }
    }
}

/// Clickable chrome button regions on row 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChromeHit {
    Back,
    Forward,
    Reload,
    UrlBar,
    NextTab,
    CycleMode,
    Help,
}

/// Stateful BVS-to-terminal compositor and synchronized diffing ANSI emitter.
pub struct TerminalRenderer {
    pub cols: u16,
    pub rows: u16,
    pub mode: RenderMode,
    /// CSS pixels per terminal cell width (height is 2× width).
    pub cell_w: f32,
    pub chrome: ChromeState,
    fonts: HashMap<u64, FontCmap>,
    images: HashMap<u64, DecodedImage>,
    textures: HashMap<u64, DecodedImage>,
    display_lists: HashMap<u64, DisplayList>,
    ax_nodes: Vec<AxNode>,
    last_scene: Option<SavedScene>,
    prev_cells: Vec<TermCell>,
    dirty: bool,
    force_full_redraw: bool,
}

impl TerminalRenderer {
    pub fn new(cols: u16, rows: u16) -> Self {
        let cols = cols.max(20);
        let rows = rows.max(6);
        Self {
            cols,
            rows,
            mode: RenderMode::Hybrid,
            cell_w: 7.0,
            chrome: ChromeState::default(),
            fonts: HashMap::new(),
            images: HashMap::new(),
            textures: HashMap::new(),
            display_lists: HashMap::new(),
            ax_nodes: Vec::new(),
            last_scene: None,
            prev_cells: Vec::new(),
            dirty: true,
            force_full_redraw: true,
        }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        let cols = cols.max(20);
        let rows = rows.max(6);
        if self.cols != cols || self.rows != rows {
            self.cols = cols;
            self.rows = rows;
            self.prev_cells.clear();
            self.dirty = true;
            self.force_full_redraw = true;
        }
    }

    pub fn cell_h(&self) -> f32 {
        self.cell_w * 2.0
    }

    pub fn viewport_rows(&self) -> u16 {
        self.rows.saturating_sub(1).max(1)
    }

    /// Logical CSS viewport size requested from Chromium for the current terminal grid.
    pub fn css_viewport(&self) -> (f32, f32) {
        let w = (self.cols as f32 * self.cell_w).clamp(320.0, 2560.0);
        let h = (self.viewport_rows() as f32 * self.cell_h()).clamp(240.0, 1800.0);
        (w, h)
    }

    /// Maps a 0-based terminal `(col, row)` in the viewport (`row >= 1`) to CSS `(x, y)`.
    pub fn term_to_css(&self, col: u16, row: u16) -> (f32, f32) {
        let vp_row = row.saturating_sub(1);
        let (vp_w, vp_h) = self.active_viewport_size();
        let x = ((col as f32 + 0.5) / self.cols.max(1) as f32) * vp_w;
        let y = ((vp_row as f32 + 0.5) / self.viewport_rows().max(1) as f32) * vp_h;
        (x, y)
    }

    fn active_viewport_size(&self) -> (f32, f32) {
        if let Some(scene) = &self.last_scene {
            if scene.viewport_w > 1.0 && scene.viewport_h > 1.0 {
                return (scene.viewport_w, scene.viewport_h);
            }
        }
        self.css_viewport()
    }

    pub fn zoom_in(&mut self) {
        self.cell_w = (self.cell_w - 1.0).clamp(5.0, 16.0);
        self.mark_dirty();
    }

    pub fn zoom_out(&mut self) {
        self.cell_w = (self.cell_w + 1.0).clamp(5.0, 16.0);
        self.mark_dirty();
    }

    pub fn cycle_mode(&mut self) {
        self.mode = self.mode.next();
        self.mark_dirty();
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn mark_full_redraw(&mut self) {
        self.prev_cells.clear();
        self.force_full_redraw = true;
        self.dirty = true;
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn hit_test_chrome(&self, col: u16) -> Option<ChromeHit> {
        let c = col as usize;
        let cols = self.cols as usize;
        if c <= 2 {
            return Some(ChromeHit::Back);
        }
        if c <= 5 {
            return Some(ChromeHit::Forward);
        }
        if c <= 8 {
            return Some(ChromeHit::Reload);
        }
        if c + 3 >= cols {
            return Some(ChromeHit::Help);
        }
        if c + 11 >= cols {
            return Some(ChromeHit::CycleMode);
        }
        if c + 19 >= cols {
            return Some(ChromeHit::NextTab);
        }
        Some(ChromeHit::UrlBar)
    }

    /// Ingests an incoming BVS `ServerMessage` and updates caches/scene state.
    pub fn apply_server_message(&mut self, msg: ServerMessage) {
        match msg {
            ServerMessage::DefineFont {
                font_id,
                ttc_index,
                family_hint,
                data,
                ..
            } => {
                let cmap = FontCmap::from_sfnt(&data, ttc_index, family_hint);
                self.fonts.insert(font_id, cmap);
                self.dirty = true;
            }
            ServerMessage::DefineImage {
                image_id,
                encoding,
                width,
                height,
                data,
            } => {
                if let Some(decoded) = DecodedImage::decode(encoding, width, height, &data) {
                    self.images.insert(image_id, decoded);
                    self.dirty = true;
                }
            }
            ServerMessage::DefineDisplayList {
                display_list_id,
                ops,
                ..
            } => {
                self.display_lists.insert(display_list_id, DisplayList { ops });
                self.dirty = true;
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for id in fonts {
                    self.fonts.remove(&id);
                }
                for id in images {
                    self.images.remove(&id);
                }
                for id in display_lists {
                    self.display_lists.remove(&id);
                }
            }
            ServerMessage::SceneFrame {
                viewport_w,
                viewport_h,
                clear_color,
                scroll_nodes,
                layers,
                ..
            } => {
                self.chrome.status_banner = None;
                self.last_scene = Some(SavedScene {
                    viewport_w,
                    viewport_h,
                    clear_color,
                    scroll_nodes,
                    layers,
                });
                self.dirty = true;
            }
            ServerMessage::PageMeta {
                url,
                title,
                can_go_back,
                can_go_forward,
                is_loading,
                ..
            } => {
                self.chrome.url = url;
                self.chrome.title = title;
                self.chrome.can_go_back = can_go_back;
                self.chrome.can_go_forward = can_go_forward;
                self.chrome.is_loading = is_loading;
                self.dirty = true;
            }
            ServerMessage::TabList {
                active_tab_id,
                tabs,
            } => {
                self.chrome.active_tab_id = active_tab_id;
                self.chrome.tabs = tabs;
                self.dirty = true;
            }
            ServerMessage::AccessibilityTree { nodes, .. } => {
                self.ax_nodes = nodes;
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
                let enc = match codec {
                    TextureCodec::Rgba8888 => Some(ImageEncoding::Rgba8888),
                    TextureCodec::Png => Some(ImageEncoding::Png),
                    TextureCodec::Jpeg => Some(ImageEncoding::Jpeg),
                    TextureCodec::Webp => Some(ImageEncoding::Webp),
                    _ => None,
                };
                if let Some(enc) = enc {
                    if let Some(img) = DecodedImage::decode(enc, width, height, &data) {
                        self.textures.insert(surface_id, img);
                        self.dirty = true;
                    }
                }
            }
            ServerMessage::PageWithheld { withheld } => {
                if withheld {
                    self.chrome.status_banner = Some("Page withheld by site lock".to_owned());
                    self.dirty = true;
                }
            }
            _ => {}
        }
    }

    /// Renders the current frame and returns a minimal synchronized ANSI escape sequence diff.
    pub fn render_ansi_diff(&mut self) -> Option<String> {
        if !self.dirty {
            return None;
        }
        self.dirty = false;

        let cols = self.cols as usize;
        let rows = self.rows as usize;
        let mut cells = vec![TermCell::default(); cols * rows];

        // Row 0: Chrome bar.
        let url_cursor_col = self.render_chrome_row(&mut cells[..cols]);

        // Rows 1..rows: BVS scene viewport.
        let vp_rows = self.viewport_rows() as usize;
        if let Some(scene) = self.last_scene.clone() {
            self.rasterize_scene(&scene, &mut cells[cols..], cols, vp_rows);
        } else {
            self.render_splash(&mut cells[cols..], cols, vp_rows);
        }

        if self.chrome.show_help {
            self.render_help_overlay(&mut cells[cols..], cols, vp_rows);
        }

        // Diff against previous frame.
        let full = self.force_full_redraw || self.prev_cells.len() != cells.len();
        self.force_full_redraw = false;

        let mut out = String::with_capacity(cols * rows * 6);
        out.push_str("\x1b[?2026h"); // Begin synchronized update
        if !self.chrome.url_bar_focused {
            out.push_str("\x1b[?25l");
        }
        if full {
            out.push_str("\x1b[0m\x1b[H");
        }

        let mut cur_fg: Option<Rgb> = None;
        let mut cur_bg: Option<Rgb> = None;
        let mut cur_bold = false;
        let mut cur_italic = false;
        let mut cur_underline = false;
        let mut cursor_pos: Option<(usize, usize)> = if full { Some((0, 0)) } else { None };

        for r in 0..rows {
            for c in 0..cols {
                let idx = r * cols + c;
                let cell = cells[idx];
                if !full && self.prev_cells[idx] == cell {
                    continue;
                }
                if cursor_pos != Some((r, c)) {
                    let _ = write!(out, "\x1b[{};{}H", r + 1, c + 1);
                }

                if cell.bold != cur_bold || cell.italic != cur_italic || cell.underline != cur_underline
                {
                    out.push_str("\x1b[0m");
                    cur_fg = None;
                    cur_bg = None;
                    if cell.bold {
                        out.push_str("\x1b[1m");
                    }
                    if cell.italic {
                        out.push_str("\x1b[3m");
                    }
                    if cell.underline {
                        out.push_str("\x1b[4m");
                    }
                    cur_bold = cell.bold;
                    cur_italic = cell.italic;
                    cur_underline = cell.underline;
                }

                if cell.ch != ' ' && cur_fg != Some(cell.fg) {
                    let _ = write!(out, "\x1b[38;2;{};{};{}m", cell.fg.r, cell.fg.g, cell.fg.b);
                    cur_fg = Some(cell.fg);
                }
                if cur_bg != Some(cell.bg) {
                    let _ = write!(out, "\x1b[48;2;{};{};{}m", cell.bg.r, cell.bg.g, cell.bg.b);
                    cur_bg = Some(cell.bg);
                }

                out.push(cell.ch);
                cursor_pos = Some((r, c + 1));
            }
        }

        out.push_str("\x1b[0m");
        if self.chrome.url_bar_focused {
            let _ = write!(out, "\x1b[1;{}H\x1b[?25h", url_cursor_col + 1);
        }
        out.push_str("\x1b[?2026l"); // End synchronized update

        self.prev_cells = cells;
        Some(out)
    }

    fn render_chrome_row(&self, row: &mut [TermCell]) -> usize {
        let cols = row.len();
        let bar_bg = Rgb { r: 22, g: 26, b: 34 };
        let bar_fg = Rgb { r: 214, g: 222, b: 235 };
        let muted = Rgb { r: 100, g: 112, b: 132 };
        let accent = Rgb { r: 96, g: 165, b: 250 };
        let url_bg = if self.chrome.url_bar_focused {
            Rgb { r: 35, g: 47, b: 68 }
        } else {
            Rgb { r: 30, g: 36, b: 48 }
        };

        for cell in row.iter_mut() {
            cell.ch = ' ';
            cell.fg = bar_fg;
            cell.bg = bar_bg;
        }

        let put_str = |row: &mut [TermCell], start: usize, text: &str, fg: Rgb, bg: Rgb, bold: bool| {
            let mut col = start;
            for ch in text.chars() {
                if col >= row.len() {
                    break;
                }
                row[col] = TermCell {
                    ch,
                    fg,
                    bg,
                    bold,
                    italic: false,
                    underline: false,
                };
                col += 1;
            }
        };

        put_str(
            row,
            0,
            " ← ",
            if self.chrome.can_go_back { bar_fg } else { muted },
            bar_bg,
            true,
        );
        put_str(
            row,
            3,
            " → ",
            if self.chrome.can_go_forward { bar_fg } else { muted },
            bar_bg,
            true,
        );
        put_str(
            row,
            6,
            if self.chrome.is_loading { " ◌ " } else { " ↻ " },
            if self.chrome.is_loading { accent } else { bar_fg },
            bar_bg,
            true,
        );

        let right_reserve = 20usize.min(cols.saturating_sub(12));
        let url_start = 10usize.min(cols);
        let url_end = cols.saturating_sub(right_reserve);
        for c in url_start..url_end {
            row[c].bg = url_bg;
            row[c].fg = bar_fg;
        }

        let display_url = if self.chrome.url_bar_focused {
            self.chrome.url_input.as_str()
        } else if !self.chrome.url.is_empty() {
            self.chrome.url.as_str()
        } else {
            "Ctrl+L to enter URL"
        };

        let url_width = url_end.saturating_sub(url_start + 2);
        let url_chars: Vec<char> = display_url.chars().collect();
        let skip = if self.chrome.url_bar_focused && url_chars.len() > url_width {
            url_chars.len() - url_width
        } else {
            0
        };
        let visible_url: String = url_chars.iter().skip(skip).take(url_width).collect();
        let url_fg = if self.chrome.url_bar_focused {
            Rgb::WHITE
        } else if self.chrome.url.is_empty() {
            muted
        } else {
            bar_fg
        };
        put_str(row, url_start + 1, &visible_url, url_fg, url_bg, false);
        let cursor_col = (url_start + 1 + visible_url.chars().count()).min(url_end.saturating_sub(1));

        if cols >= 30 {
            let tab_count = self.chrome.tabs.len().max(1);
            let active_idx = self
                .chrome
                .tabs
                .iter()
                .position(|t| t.tab_id == self.chrome.active_tab_id)
                .map(|i| i + 1)
                .unwrap_or(1);
            let tab_badge = format!(" [{active_idx}/{tab_count}] ");
            let mode_badge = format!(" {} ", self.mode.label());
            let help_badge = " ? ";

            let help_start = cols.saturating_sub(help_badge.len());
            let mode_start = help_start.saturating_sub(mode_badge.len() + 1);
            let tab_start = mode_start.saturating_sub(tab_badge.len());

            put_str(row, tab_start, &tab_badge, bar_fg, bar_bg, false);
            put_str(
                row,
                mode_start,
                &mode_badge,
                Rgb { r: 15, g: 23, b: 42 },
                accent,
                true,
            );
            put_str(row, help_start, help_badge, accent, bar_bg, true);
        }

        cursor_col
    }

    fn render_splash(&self, grid: &mut [TermCell], cols: usize, vp_rows: usize) {
        let bg = Rgb { r: 15, g: 18, b: 24 };
        let fg = Rgb { r: 214, g: 222, b: 235 };
        let muted = Rgb { r: 120, g: 134, b: 156 };
        let accent = Rgb { r: 96, g: 165, b: 250 };

        for cell in grid.iter_mut() {
            cell.ch = ' ';
            cell.bg = bg;
            cell.fg = fg;
        }

        let msg = self
            .chrome
            .status_banner
            .as_deref()
            .unwrap_or("Waiting for first Chromium vector frame...");
        let lines: [(&str, Rgb, bool); 4] = [
            ("browsish · SSH Terminal Browser", accent, true),
            (msg, fg, false),
            ("Ctrl+L URL · Alt+M Half-block/ASCII/Braille · Ctrl+C / Ctrl+Q Quit", muted, false),
            ("Mouse click, drag, and scroll wheel work directly in the terminal", muted, false),
        ];
        let start_row = vp_rows.saturating_sub(lines.len()) / 2;
        for (i, (text, color, bold)) in lines.iter().enumerate() {
            let r = start_row + i;
            if r >= vp_rows {
                break;
            }
            let len = text.chars().count();
            let start_col = cols.saturating_sub(len) / 2;
            for (j, ch) in text.chars().enumerate() {
                if start_col + j < cols {
                    grid[r * cols + start_col + j] = TermCell {
                        ch,
                        fg: *color,
                        bg,
                        bold: *bold,
                        italic: false,
                        underline: false,
                    };
                }
            }
        }
    }

    fn render_help_overlay(&self, grid: &mut [TermCell], cols: usize, vp_rows: usize) {
        let lines = [
            "╭─────────────── browsish SSH Controls ───────────────╮",
            "│  Mouse Click / Drag   Interact with the live page   │",
            "│  Mouse Wheel          Scroll page                   │",
            "│  Ctrl+L               Focus URL bar (Enter to go)   │",
            "│  Alt+M                Toggle Half-Block/ASCII/Brail │",
            "│  Alt+← / Alt+→        Back / Forward                │",
            "│  Ctrl+R               Reload page                   │",
            "│  Ctrl+T / Ctrl+W      New tab / Close tab           │",
            "│  Alt+N                Next tab                      │",
            "│  Alt+= / Alt+-        Zoom in / Zoom out            │",
            "│  Alt+? / Esc          Toggle / close this help      │",
            "│  Ctrl+C / Ctrl+Q      Disconnect                    │",
            "╰─────────────────────────────────────────────────────╯",
        ];
        let box_w = lines[0].chars().count();
        let box_h = lines.len();
        let r0 = vp_rows.saturating_sub(box_h) / 2;
        let c0 = cols.saturating_sub(box_w) / 2;
        let bg = Rgb { r: 20, g: 24, b: 33 };
        let fg = Rgb { r: 226, g: 232, b: 240 };
        let border = Rgb { r: 96, g: 165, b: 250 };

        for (i, line) in lines.iter().enumerate() {
            let r = r0 + i;
            if r >= vp_rows {
                break;
            }
            for (j, ch) in line.chars().enumerate() {
                let c = c0 + j;
                if c >= cols {
                    break;
                }
                let is_border = i == 0 || i + 1 == box_h || j == 0 || j + 1 == box_w;
                grid[r * cols + c] = TermCell {
                    ch,
                    fg: if is_border { border } else { fg },
                    bg,
                    bold: i == 0,
                    italic: false,
                    underline: false,
                };
            }
        }
    }

    /// Rasterizes a BVS `SceneFrame` in exact compositor z-order onto the terminal grid.
    fn rasterize_scene(
        &self,
        scene: &SavedScene,
        out_cells: &mut [TermCell],
        cols: usize,
        vp_rows: usize,
    ) {
        let vp_w = scene.viewport_w.max(1.0);
        let vp_h = scene.viewport_h.max(1.0);
        let sx_per_css = (cols * self.mode.sub_x()) as f32 / vp_w;
        let sy_per_css = (vp_rows * self.mode.sub_y()) as f32 / vp_h;
        let cell_x_per_css = cols as f32 / vp_w;
        let cell_y_per_css = vp_rows as f32 / vp_h;

        let sub_w = cols * self.mode.sub_x();
        let sub_h = vp_rows * self.mode.sub_y();
        let (clear_rgb, _) = Rgb::from_argb(scene.clear_color);

        let mut fb = SubpixelCanvas {
            sub_w,
            sub_h,
            cols,
            vp_rows,
            sx_per_css,
            sy_per_css,
            cell_x_per_css,
            cell_y_per_css,
            pixels: vec![clear_rgb; sub_w * sub_h],
            text: vec![None; cols * vp_rows],
            unmapped_glyph_runs: 0,
            fonts: &self.fonts,
            images: &self.images,
            textures: &self.textures,
        };

        let mut scroll_map: HashMap<u32, &ScrollNode> = HashMap::new();
        for sn in &scene.scroll_nodes {
            scroll_map.insert(sn.scroll_id, sn);
        }

        let vp_rect = Rect::new(0.0, 0.0, vp_w, vp_h);

        for layer in &scene.layers {
            if layer.opacity <= 0.01 {
                continue;
            }
            let (scroll_x, scroll_y) = scroll_offset_for(&scroll_map, layer.scroll_id);
            let mut layer_matrix = layer.transform;
            // Apply sticky offset matching the BVS client contract.
            let mut sticky_dx = 0.0f32;
            let mut sticky_dy = 0.0f32;
            if let Some(st) = layer.sticky {
                let (sx, sy) = scroll_offset_for(&scroll_map, st.scroll_id);
                if st.end_x > st.start_x {
                    sticky_dx = (sx - st.start_x).clamp(0.0, st.end_x - st.start_x);
                }
                if st.end_y > st.start_y {
                    sticky_dy = (sy - st.start_y).clamp(0.0, st.end_y - st.start_y);
                }
            }
            layer_matrix[2] += sticky_dx - scroll_x;
            layer_matrix[5] += sticky_dy - scroll_y;

            let mut clip = vp_rect;
            if let Some(mut cr) = layer.clip_rect {
                let (cx, cy) = scroll_offset_for(&scroll_map, layer.clip_scroll_id);
                cr.left -= cx;
                cr.right -= cx;
                cr.top -= cy;
                cr.bottom -= cy;
                let Some(inter) = intersect_rect(clip, cr) else {
                    continue;
                };
                clip = inter;
            }

            let base_state = CanvasState {
                matrix: layer_matrix,
                clip: Some(clip),
                alpha: layer.opacity.clamp(0.0, 1.0),
            };

            match layer.kind {
                LayerQuadKind::SolidColor { rect, color } => {
                    let paint = Paint::fill(color);
                    fb.draw_rect(rect, &paint, &base_state);
                }
                LayerQuadKind::ExternalTexture {
                    surface_id,
                    dst_rect,
                } => {
                    fb.draw_external_texture(surface_id, dst_rect, &base_state);
                }
                LayerQuadKind::DisplayList { display_list_id } => {
                    if let Some(dl) = self.display_lists.get(&display_list_id) {
                        fb.replay_ops(&dl.ops, base_state);
                    }
                }
            }
        }

        // Tier 3 fallback: if a webfont stripped both `cmap` and `post` glyph names (e.g. post v3.0
        // WOFF2 webfonts), fill unpopulated text regions from Chromium's AccessibilityTree bounds.
        if !self.ax_nodes.is_empty() && fb.unmapped_glyph_runs > 0 {
            let (root_sx, root_sy) = scene
                .scroll_nodes
                .first()
                .map(|s| (s.scroll_x, s.scroll_y))
                .unwrap_or((0.0, 0.0));
            for node in &self.ax_nodes {
                let Some(mut b) = node.bounds else { continue };
                if b.width() < 2.0 || b.height() < 4.0 {
                    continue;
                }
                let text = if !node.value.is_empty() && matches!(node.role.as_str(), "textField" | "searchBox" | "comboBox") {
                    node.value.as_str()
                } else if matches!(
                    node.role.as_str(),
                    "staticText" | "inlineTextBox" | "link" | "button" | "heading" | "tab" | "menuItem"
                ) && !node.name.is_empty()
                {
                    node.name.as_str()
                } else {
                    continue;
                };
                b.left -= root_sx;
                b.right -= root_sx;
                b.top -= root_sy;
                b.bottom -= root_sy;
                if b.bottom < 0.0 || b.top > vp_h || b.right < 0.0 || b.left > vp_w {
                    continue;
                }
                let row = (((b.top + b.bottom) * 0.5) * cell_y_per_css).floor() as isize;
                if row < 0 || row as usize >= vp_rows {
                    continue;
                }
                let start_col = (b.left * cell_x_per_css).floor().max(0.0) as usize;
                let max_col = (b.right * cell_x_per_css).ceil().min(cols as f32) as usize;
                // Only write into cells that weren't already rendered by exact glyph runs.
                let r = row as usize;
                let already_has_text = (start_col..max_col.min(cols))
                    .any(|c| fb.text[r * cols + c].is_some());
                if already_has_text {
                    continue;
                }
                let bold = node.heading_level > 0 || node.role == "button";
                let mut col = start_col;
                for ch in text.chars() {
                    if ch.is_control() || col >= cols || col >= max_col.max(start_col + 1) {
                        break;
                    }
                    let bg_px = fb.pixels[(r * self.mode.sub_y()).min(sub_h - 1) * sub_w
                        + (col * self.mode.sub_x()).min(sub_w - 1)];
                    let fg = if bg_px.luma() >= 128 {
                        Rgb { r: 20, g: 24, b: 32 }
                    } else {
                        Rgb { r: 238, g: 242, b: 248 }
                    };
                    fb.put_text_char(r, col, ch, fg, bold, false);
                    col += ch.width().unwrap_or(1).max(1);
                }
            }
        }

        // Convert subpixel RGB framebuffer + z-ordered text overlay into terminal cells.
        for r in 0..vp_rows {
            for c in 0..cols {
                let cell_idx = r * cols + c;
                let overlay = fb.text[cell_idx];

                let cell = match self.mode {
                    RenderMode::Hybrid => {
                        let top = fb.pixels[(r * 2) * sub_w + c];
                        let bot = fb.pixels[(r * 2 + 1) * sub_w + c];
                        if let Some(txt) = overlay {
                            let bg = Rgb::avg(top, bot);
                            TermCell {
                                ch: txt.ch,
                                fg: ensure_readable_contrast(txt.fg, bg),
                                bg,
                                bold: txt.bold,
                                italic: txt.italic,
                                underline: false,
                            }
                        } else if top == bot {
                            TermCell {
                                ch: ' ',
                                fg: top,
                                bg: top,
                                bold: false,
                                italic: false,
                                underline: false,
                            }
                        } else {
                            TermCell {
                                ch: '▀',
                                fg: top,
                                bg: bot,
                                bold: false,
                                italic: false,
                                underline: false,
                            }
                        }
                    }
                    RenderMode::Ascii => {
                        let top = fb.pixels[(r * 2) * sub_w + c];
                        let bot = fb.pixels[(r * 2 + 1) * sub_w + c];
                        let avg = Rgb::avg(top, bot);
                        if let Some(txt) = overlay {
                            let bg = Rgb {
                                r: avg.r / 4,
                                g: avg.g / 4,
                                b: avg.b / 4,
                            };
                            TermCell {
                                ch: txt.ch,
                                fg: ensure_readable_contrast(txt.fg, bg),
                                bg,
                                bold: txt.bold,
                                italic: txt.italic,
                                underline: false,
                            }
                        } else {
                            let lum = avg.luma() as usize;
                            let ramp_idx = (lum * (ASCII_RAMP.len() - 1)) / 255;
                            let ch = ASCII_RAMP[ramp_idx] as char;
                            TermCell {
                                ch,
                                fg: avg,
                                bg: Rgb { r: 10, g: 12, b: 16 },
                                bold: false,
                                italic: false,
                                underline: false,
                            }
                        }
                    }
                    RenderMode::Braille => {
                        let mut avg_r = 0u32;
                        let mut avg_g = 0u32;
                        let mut avg_b = 0u32;
                        let mut lumas = [0u8; 8];
                        let mut sample_colors = [Rgb::BLACK; 8];
                        for dy in 0..4 {
                            for dx in 0..2 {
                                let p = fb.pixels[(r * 4 + dy) * sub_w + (c * 2 + dx)];
                                let k = dy * 2 + dx;
                                sample_colors[k] = p;
                                lumas[k] = p.luma();
                                avg_r += p.r as u32;
                                avg_g += p.g as u32;
                                avg_b += p.b as u32;
                            }
                        }
                        let avg = Rgb {
                            r: (avg_r / 8) as u8,
                            g: (avg_g / 8) as u8,
                            b: (avg_b / 8) as u8,
                        };
                        if let Some(txt) = overlay {
                            TermCell {
                                ch: txt.ch,
                                fg: ensure_readable_contrast(txt.fg, avg),
                                bg: avg,
                                bold: txt.bold,
                                italic: txt.italic,
                                underline: false,
                            }
                        } else {
                            let min_l = *lumas.iter().min().unwrap_or(&0);
                            let max_l = *lumas.iter().max().unwrap_or(&0);
                            if max_l.saturating_sub(min_l) < 16 {
                                TermCell {
                                    ch: ' ',
                                    fg: avg,
                                    bg: avg,
                                    bold: false,
                                    italic: false,
                                    underline: false,
                                }
                            } else {
                                let thresh = ((min_l as u16 + max_l as u16) / 2) as u8;
                                // Braille bit layout:
                                // (0,0)=0x01 (0,1)=0x02 (0,2)=0x04 (0,3)=0x40
                                // (1,0)=0x08 (1,1)=0x10 (1,2)=0x20 (1,3)=0x80
                                const BITS: [u8; 8] = [0x01, 0x08, 0x02, 0x10, 0x04, 0x20, 0x40, 0x80];
                                let mut mask = 0u8;
                                let (mut hi_r, mut hi_g, mut hi_b, mut hi_n) = (0u32, 0u32, 0u32, 0u32);
                                let (mut lo_r, mut lo_g, mut lo_b, mut lo_n) = (0u32, 0u32, 0u32, 0u32);
                                for k in 0..8 {
                                    if lumas[k] >= thresh {
                                        mask |= BITS[k];
                                        hi_r += sample_colors[k].r as u32;
                                        hi_g += sample_colors[k].g as u32;
                                        hi_b += sample_colors[k].b as u32;
                                        hi_n += 1;
                                    } else {
                                        lo_r += sample_colors[k].r as u32;
                                        lo_g += sample_colors[k].g as u32;
                                        lo_b += sample_colors[k].b as u32;
                                        lo_n += 1;
                                    }
                                }
                                let fg = if hi_n > 0 {
                                    Rgb {
                                        r: (hi_r / hi_n) as u8,
                                        g: (hi_g / hi_n) as u8,
                                        b: (hi_b / hi_n) as u8,
                                    }
                                } else {
                                    avg
                                };
                                let bg = if lo_n > 0 {
                                    Rgb {
                                        r: (lo_r / lo_n) as u8,
                                        g: (lo_g / lo_n) as u8,
                                        b: (lo_b / lo_n) as u8,
                                    }
                                } else {
                                    avg
                                };
                                let ch = char::from_u32(0x2800 + mask as u32).unwrap_or(' ');
                                TermCell {
                                    ch,
                                    fg,
                                    bg,
                                    bold: false,
                                    italic: false,
                                    underline: false,
                                }
                            }
                        }
                    }
                };

                out_cells[cell_idx] = cell;
            }
        }
    }
}

struct SubpixelCanvas<'a> {
    sub_w: usize,
    sub_h: usize,
    cols: usize,
    vp_rows: usize,
    sx_per_css: f32,
    sy_per_css: f32,
    cell_x_per_css: f32,
    cell_y_per_css: f32,
    pixels: Vec<Rgb>,
    text: Vec<Option<TextOverlay>>,
    unmapped_glyph_runs: usize,
    fonts: &'a HashMap<u64, FontCmap>,
    images: &'a HashMap<u64, DecodedImage>,
    textures: &'a HashMap<u64, DecodedImage>,
}

impl<'a> SubpixelCanvas<'a> {
    fn replay_ops(&mut self, ops: &[PaintOp], initial: CanvasState) {
        let mut stack: Vec<CanvasState> = Vec::with_capacity(16);
        let mut cur = initial;

        for op in ops {
            match op {
                PaintOp::Save => stack.push(cur.clone()),
                PaintOp::Restore => {
                    if let Some(prev) = stack.pop() {
                        cur = prev;
                    }
                }
                PaintOp::SaveLayer {
                    bounds, alpha, ..
                } => {
                    stack.push(cur.clone());
                    cur.alpha *= (*alpha as f32) / 255.0;
                    if let Some(b) = bounds {
                        let mapped = map_rect(&cur.matrix, *b);
                        cur.clip = cur.clip.and_then(|c| intersect_rect(c, mapped));
                    }
                }
                PaintOp::Translate { dx, dy } => {
                    cur.matrix = concat_matrix(&cur.matrix, &[1.0, 0.0, *dx, 0.0, 1.0, *dy]);
                }
                PaintOp::Scale { sx, sy } => {
                    cur.matrix = concat_matrix(&cur.matrix, &[*sx, 0.0, 0.0, 0.0, *sy, 0.0]);
                }
                PaintOp::ConcatMatrix { matrix } => {
                    cur.matrix = concat_matrix(&cur.matrix, matrix);
                }
                PaintOp::ClipRect {
                    rect, difference, ..
                } => {
                    if !*difference {
                        let mapped = map_rect(&cur.matrix, *rect);
                        cur.clip = cur.clip.and_then(|c| intersect_rect(c, mapped));
                    }
                }
                PaintOp::ClipRRect {
                    rect, difference, ..
                } => {
                    if !*difference {
                        let mapped = map_rect(&cur.matrix, *rect);
                        cur.clip = cur.clip.and_then(|c| intersect_rect(c, mapped));
                    }
                }
                PaintOp::ClipPath {
                    points, difference, ..
                } => {
                    if !*difference {
                        if let Some(bounds) = points_bounds(points) {
                            let mapped = map_rect(&cur.matrix, bounds);
                            cur.clip = cur.clip.and_then(|c| intersect_rect(c, mapped));
                        }
                    }
                }
                PaintOp::DrawRect { rect, paint } => self.draw_rect(*rect, paint, &cur),
                PaintOp::DrawRRect { rect, paint, .. } => self.draw_rect(*rect, paint, &cur),
                PaintOp::DrawDRRect { outer, paint, .. } => self.draw_rect(*outer, paint, &cur),
                PaintOp::DrawOval { rect, paint } => self.draw_oval(*rect, paint, &cur),
                PaintOp::DrawCircle {
                    cx,
                    cy,
                    radius,
                    paint,
                } => {
                    let rect = Rect::new(cx - radius, cy - radius, cx + radius, cy + radius);
                    self.draw_oval(rect, paint, &cur);
                }
                PaintOp::DrawLine {
                    x0,
                    y0,
                    x1,
                    y1,
                    paint,
                } => self.draw_line(*x0, *y0, *x1, *y1, paint, &cur),
                PaintOp::DrawPath {
                    verbs,
                    points,
                    paint,
                    ..
                } => self.draw_path(verbs, points, paint, &cur),
                PaintOp::DrawImageRect {
                    image_id,
                    src,
                    dst,
                    alpha,
                    ..
                } => self.draw_image(*image_id, *src, *dst, *alpha, &cur),
                PaintOp::DrawGlyphs {
                    font_id,
                    size,
                    origin_x,
                    origin_y,
                    paint,
                    glyphs,
                    positions,
                } => self.draw_glyphs(
                    *font_id, *size, *origin_x, *origin_y, paint, glyphs, positions, &cur,
                ),
                PaintOp::DrawText {
                    font_id,
                    size,
                    x,
                    y,
                    paint,
                    text,
                } => self.draw_text(*font_id, *size, *x, *y, paint, text, &cur),
            }
        }
    }

    fn effective_paint_color(&self, paint: &Paint, state: &CanvasState) -> (Rgb, u8) {
        let (mut rgb, mut a) = Rgb::from_argb(paint.color);
        if let Some(shader) = &paint.shader {
            match shader {
                PaintShader::Linear(g) if !g.colors.is_empty() => {
                    let (gr, ga) = Rgb::from_argb(g.colors[g.colors.len() / 2]);
                    rgb = gr;
                    a = ((a as u16 * ga as u16) / 255) as u8;
                }
                PaintShader::Radial(g) if !g.colors.is_empty() => {
                    let (gr, ga) = Rgb::from_argb(g.colors[0]);
                    rgb = gr;
                    a = ((a as u16 * ga as u16) / 255) as u8;
                }
                PaintShader::Conical(g) if !g.colors.is_empty() => {
                    let (gr, ga) = Rgb::from_argb(g.colors[0]);
                    rgb = gr;
                    a = ((a as u16 * ga as u16) / 255) as u8;
                }
                PaintShader::Sweep(g) if !g.colors.is_empty() => {
                    let (gr, ga) = Rgb::from_argb(g.colors[0]);
                    rgb = gr;
                    a = ((a as u16 * ga as u16) / 255) as u8;
                }
                _ => {}
            }
        }
        let final_a = ((a as f32) * state.alpha).round().clamp(0.0, 255.0) as u8;
        (rgb, final_a)
    }

    fn draw_rect(&mut self, rect: Rect, paint: &Paint, state: &CanvasState) {
        let Some(clip) = state.clip else { return };
        let mapped = map_rect(&state.matrix, rect);
        let Some(visible) = intersect_rect(mapped, clip) else {
            return;
        };

        // Image shader fills (e.g., CSS background-image).
        if let Some(PaintShader::Image { image_id, .. }) = &paint.shader {
            let alpha = ((((paint.color >> 24) & 0xFF) as f32) * state.alpha)
                .round()
                .clamp(0.0, 255.0) as u8;
            self.draw_image(*image_id, Rect::new(0.0, 0.0, 0.0, 0.0), rect, alpha, state);
            return;
        }

        let (rgb, alpha) = self.effective_paint_color(paint, state);
        if alpha < 4 {
            return;
        }

        let x0 = (visible.left * self.sx_per_css).floor().max(0.0) as usize;
        let x1 = (visible.right * self.sx_per_css).ceil().min(self.sub_w as f32) as usize;
        let y0 = (visible.top * self.sy_per_css).floor().max(0.0) as usize;
        let y1 = (visible.bottom * self.sy_per_css).ceil().min(self.sub_h as f32) as usize;
        if x0 >= x1 || y0 >= y1 {
            return;
        }

        if paint.stroke {
            for x in x0..x1 {
                self.blend_pixel(x, y0, rgb, alpha);
                self.blend_pixel(x, y1 - 1, rgb, alpha);
            }
            for y in y0..y1 {
                self.blend_pixel(x0, y, rgb, alpha);
                self.blend_pixel(x1 - 1, y, rgb, alpha);
            }
            return;
        }

        // Linear gradient interpolation along rect if present.
        if let Some(PaintShader::Linear(g)) = &paint.shader {
            if g.colors.len() >= 2 {
                let (c0, a0) = Rgb::from_argb(g.colors[0]);
                let (c1, a1) = Rgb::from_argb(*g.colors.last().unwrap());
                let vertical = (g.y1 - g.y0).abs() >= (g.x1 - g.x0).abs();
                let span = if vertical { (y1 - y0).max(1) } else { (x1 - x0).max(1) } as f32;
                for y in y0..y1 {
                    for x in x0..x1 {
                        let t = if vertical {
                            (y - y0) as f32 / span
                        } else {
                            (x - x0) as f32 / span
                        };
                        let col = Rgb {
                            r: (c0.r as f32 + (c1.r as f32 - c0.r as f32) * t) as u8,
                            g: (c0.g as f32 + (c1.g as f32 - c0.g as f32) * t) as u8,
                            b: (c0.b as f32 + (c1.b as f32 - c0.b as f32) * t) as u8,
                        };
                        let ga = ((a0 as f32 + (a1 as f32 - a0 as f32) * t) * state.alpha)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        self.blend_pixel(x, y, col, ga);
                    }
                }
                if alpha >= 140 {
                    self.clear_text_in_rect(visible);
                }
                return;
            }
        }

        for y in y0..y1 {
            let row_off = y * self.sub_w;
            for x in x0..x1 {
                self.pixels[row_off + x] = self.pixels[row_off + x].blend(rgb, alpha);
            }
        }
        // Opaque fills drawn after earlier text cleanly occlude that text (modals, sticky headers).
        if alpha >= 140 {
            self.clear_text_in_rect(visible);
        }
    }

    fn draw_oval(&mut self, rect: Rect, paint: &Paint, state: &CanvasState) {
        let Some(clip) = state.clip else { return };
        let mapped = map_rect(&state.matrix, rect);
        let Some(visible) = intersect_rect(mapped, clip) else {
            return;
        };
        let (rgb, alpha) = self.effective_paint_color(paint, state);
        if alpha < 4 {
            return;
        }

        let cx = (mapped.left + mapped.right) * 0.5;
        let cy = (mapped.top + mapped.bottom) * 0.5;
        let rx = (mapped.width() * 0.5).max(0.5);
        let ry = (mapped.height() * 0.5).max(0.5);

        let x0 = (visible.left * self.sx_per_css).floor().max(0.0) as usize;
        let x1 = (visible.right * self.sx_per_css).ceil().min(self.sub_w as f32) as usize;
        let y0 = (visible.top * self.sy_per_css).floor().max(0.0) as usize;
        let y1 = (visible.bottom * self.sy_per_css).ceil().min(self.sub_h as f32) as usize;

        for y in y0..y1 {
            let py = (y as f32 + 0.5) / self.sy_per_css;
            let dy = (py - cy) / ry;
            let dy2 = dy * dy;
            if dy2 > 1.0 {
                continue;
            }
            for x in x0..x1 {
                let px = (x as f32 + 0.5) / self.sx_per_css;
                let dx = (px - cx) / rx;
                let d2 = dx * dx + dy2;
                let hit = if paint.stroke {
                    (0.55..=1.0).contains(&d2)
                } else {
                    d2 <= 1.0
                };
                if hit {
                    self.blend_pixel(x, y, rgb, alpha);
                }
            }
        }
        if !paint.stroke && alpha >= 140 {
            self.clear_text_in_rect(visible);
        }
    }

    fn draw_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, paint: &Paint, state: &CanvasState) {
        let Some(clip) = state.clip else { return };
        let (rgb, alpha) = self.effective_paint_color(paint, state);
        if alpha < 4 {
            return;
        }
        let (ax, ay) = map_point(&state.matrix, x0, y0);
        let (bx, by) = map_point(&state.matrix, x1, y1);
        let sx0 = ax * self.sx_per_css;
        let sy0 = ay * self.sy_per_css;
        let sx1 = bx * self.sx_per_css;
        let sy1 = by * self.sy_per_css;
        let steps = (sx1 - sx0).abs().max((sy1 - sy0).abs()).ceil().max(1.0) as usize;
        for i in 0..=steps {
            let t = i as f32 / steps as f32;
            let px = ax + (bx - ax) * t;
            let py = ay + (by - ay) * t;
            if !clip.contains(px, py) {
                continue;
            }
            let x = (px * self.sx_per_css).floor() as isize;
            let y = (py * self.sy_per_css).floor() as isize;
            if x >= 0 && y >= 0 && (x as usize) < self.sub_w && (y as usize) < self.sub_h {
                self.blend_pixel(x as usize, y as usize, rgb, alpha);
            }
        }
    }

    fn draw_path(&mut self, verbs: &[PathVerb], points: &[f32], paint: &Paint, state: &CanvasState) {
        // Approximate arbitrary paths cleanly: stroke segments directly, or fill bounding box
        // for small/medium vector shapes (icons, badges, SVG rects) without heavy scanline cost.
        if paint.stroke {
            let mut pi = 0usize;
            let mut cur = (0.0f32, 0.0f32);
            let mut start = cur;
            for verb in verbs {
                match verb {
                    PathVerb::Move if pi + 1 < points.len() => {
                        cur = (points[pi], points[pi + 1]);
                        start = cur;
                        pi += 2;
                    }
                    PathVerb::Line if pi + 1 < points.len() => {
                        let next = (points[pi], points[pi + 1]);
                        self.draw_line(cur.0, cur.1, next.0, next.1, paint, state);
                        cur = next;
                        pi += 2;
                    }
                    PathVerb::Quad if pi + 3 < points.len() => {
                        let next = (points[pi + 2], points[pi + 3]);
                        self.draw_line(cur.0, cur.1, next.0, next.1, paint, state);
                        cur = next;
                        pi += 4;
                    }
                    PathVerb::Cubic if pi + 5 < points.len() => {
                        let next = (points[pi + 4], points[pi + 5]);
                        self.draw_line(cur.0, cur.1, next.0, next.1, paint, state);
                        cur = next;
                        pi += 6;
                    }
                    PathVerb::Close => {
                        self.draw_line(cur.0, cur.1, start.0, start.1, paint, state);
                        cur = start;
                    }
                    _ => break,
                }
            }
        } else if let Some(bounds) = points_bounds(points) {
            self.draw_rect(bounds, paint, state);
        }
    }

    fn draw_image(
        &mut self,
        image_id: u64,
        src: Rect,
        dst: Rect,
        alpha: u8,
        state: &CanvasState,
    ) {
        let Some(img) = self.images.get(&image_id) else {
            return;
        };
        self.blit_decoded_image(img, src, dst, alpha, state);
    }

    fn draw_external_texture(&mut self, surface_id: u64, dst: Rect, state: &CanvasState) {
        if let Some(img) = self.textures.get(&surface_id) {
            self.blit_decoded_image(img, Rect::new(0.0, 0.0, 0.0, 0.0), dst, 255, state);
        } else {
            // Render subtle video frame placeholder when video codec is VP8/H264 passthrough.
            let paint = Paint::fill(0xFF1E2430);
            self.draw_rect(dst, &paint, state);
        }
    }

    fn blit_decoded_image(
        &mut self,
        img: &DecodedImage,
        src: Rect,
        dst: Rect,
        alpha: u8,
        state: &CanvasState,
    ) {
        let Some(clip) = state.clip else { return };
        let mapped = map_rect(&state.matrix, dst);
        let Some(visible) = intersect_rect(mapped, clip) else {
            return;
        };
        let eff_alpha = ((alpha as f32) * state.alpha).round().clamp(0.0, 255.0) as u8;
        if eff_alpha < 4 {
            return;
        }

        let x0 = (visible.left * self.sx_per_css).floor().max(0.0) as usize;
        let x1 = (visible.right * self.sx_per_css).ceil().min(self.sub_w as f32) as usize;
        let y0 = (visible.top * self.sy_per_css).floor().max(0.0) as usize;
        let y1 = (visible.bottom * self.sy_per_css).ceil().min(self.sub_h as f32) as usize;
        if x0 >= x1 || y0 >= y1 {
            return;
        }

        let dst_w = mapped.width().max(1.0);
        let dst_h = mapped.height().max(1.0);
        let use_src = src.width() > 0.5 && src.height() > 0.5;
        let (su0, sv0, su_span, sv_span) = if use_src {
            (
                src.left / img.width as f32,
                src.top / img.height as f32,
                src.width() / img.width as f32,
                src.height() / img.height as f32,
            )
        } else {
            (0.0, 0.0, 1.0, 1.0)
        };

        for y in y0..y1 {
            let py = (y as f32 + 0.5) / self.sy_per_css;
            let v = sv0 + ((py - mapped.top) / dst_h).clamp(0.0, 1.0) * sv_span;
            let row_off = y * self.sub_w;
            for x in x0..x1 {
                let px = (x as f32 + 0.5) / self.sx_per_css;
                let u = su0 + ((px - mapped.left) / dst_w).clamp(0.0, 1.0) * su_span;
                let (rgb, pa) = img.sample(u, v);
                let a = ((pa as u16 * eff_alpha as u16) / 255) as u8;
                if a >= 4 {
                    self.pixels[row_off + x] = self.pixels[row_off + x].blend(rgb, a);
                }
            }
        }
        if eff_alpha >= 140 && (visible.width() >= 24.0 || visible.height() >= 24.0) {
            self.clear_text_in_rect(visible);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_glyphs(
        &mut self,
        font_id: u64,
        size: f32,
        origin_x: f32,
        origin_y: f32,
        paint: &Paint,
        glyphs: &[u16],
        positions: &[f32],
        state: &CanvasState,
    ) {
        let Some(clip) = state.clip else { return };
        let Some(cmap) = self.fonts.get(&font_id) else {
            self.unmapped_glyph_runs += 1;
            return;
        };
        if !cmap.has_mappings() {
            self.unmapped_glyph_runs += 1;
            return;
        }
        let (fg, alpha) = self.effective_paint_color(paint, state);
        if alpha < 16 {
            return;
        }
        let bold = cmap.is_bold || size >= 18.0;
        let italic = cmap.is_italic;

        // Track last placed terminal position within this run so tightly kerned proportional
        // glyphs stay readable instead of collapsing onto one terminal column.
        let mut last_row: Option<isize> = None;
        let mut last_col: isize = -100;
        let mut last_sx: f32 = f32::NEG_INFINITY;

        for (i, &gid) in glyphs.iter().enumerate() {
            let Some(ch) = cmap.glyph_char(gid) else {
                continue;
            };
            if ch.is_control() {
                continue;
            }
            let gx = positions.get(i * 2).copied().unwrap_or(0.0);
            let gy = positions.get(i * 2 + 1).copied().unwrap_or(0.0);
            // Skia glyph positions sit on the baseline; shift upward by ~0.45*size to hit
            // the visual center of the glyph box when quantizing to terminal rows.
            let (sx, sy) = map_point(&state.matrix, origin_x + gx, origin_y + gy - size * 0.45);
            if !clip.contains(sx, sy) {
                continue;
            }
            let row = (sy * self.cell_y_per_css).floor() as isize;
            if row < 0 || row as usize >= self.vp_rows {
                continue;
            }
            let mut col = (sx * self.cell_x_per_css).floor() as isize;
            if last_row == Some(row) && sx > last_sx + 0.25 && col <= last_col {
                col = last_col + 1;
            }
            if col >= 0 && (col as usize) < self.cols {
                if ch != ' ' || self.text[row as usize * self.cols + col as usize].is_none() {
                    self.put_text_char(row as usize, col as usize, ch, fg, bold, italic);
                }
                let w = ch.width().unwrap_or(1).max(1) as isize;
                last_row = Some(row);
                last_col = col + w - 1;
                last_sx = sx;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_text(
        &mut self,
        font_id: u64,
        size: f32,
        x: f32,
        y: f32,
        paint: &Paint,
        text: &str,
        state: &CanvasState,
    ) {
        let Some(clip) = state.clip else { return };
        let (fg, alpha) = self.effective_paint_color(paint, state);
        if alpha < 16 {
            return;
        }
        let (bold, italic) = self
            .fonts
            .get(&font_id)
            .map(|f| (f.is_bold || size >= 18.0, f.is_italic))
            .unwrap_or((size >= 18.0, false));

        let (sx, sy) = map_point(&state.matrix, x, y - size * 0.45);
        if !clip.contains(sx, sy) {
            return;
        }
        let row = (sy * self.cell_y_per_css).floor() as isize;
        if row < 0 || row as usize >= self.vp_rows {
            return;
        }
        let mut col = (sx * self.cell_x_per_css).floor() as isize;
        let max_col = ((clip.right * self.cell_x_per_css).ceil() as isize).min(self.cols as isize);

        for ch in text.chars() {
            if ch.is_control() {
                continue;
            }
            if col >= max_col {
                break;
            }
            if col >= 0 {
                self.put_text_char(row as usize, col as usize, ch, fg, bold, italic);
            }
            col += ch.width().unwrap_or(1).max(1) as isize;
        }
    }

    fn put_text_char(
        &mut self,
        row: usize,
        col: usize,
        ch: char,
        fg: Rgb,
        bold: bool,
        italic: bool,
    ) {
        let idx = row * self.cols + col;
        self.text[idx] = Some(TextOverlay {
            ch,
            fg,
            bold,
            italic,
        });
    }

    fn clear_text_in_rect(&mut self, rect: Rect) {
        if rect.width() < 18.0 && rect.height() < 18.0 {
            return;
        }
        // Clear only cells whose center lies inside `rect` so adjacent 1px borders or small
        // icons never eat the first letter of neighboring text.
        let c0 = (rect.left * self.cell_x_per_css + 0.5).floor().max(0.0) as usize;
        let c1 = (rect.right * self.cell_x_per_css - 0.5).ceil().max(0.0).min(self.cols as f32) as usize;
        let r0 = (rect.top * self.cell_y_per_css + 0.5).floor().max(0.0) as usize;
        let r1 = (rect.bottom * self.cell_y_per_css - 0.5).ceil().max(0.0).min(self.vp_rows as f32) as usize;
        for r in r0..r1 {
            let off = r * self.cols;
            for c in c0..c1 {
                self.text[off + c] = None;
            }
        }
    }

    #[inline]
    fn blend_pixel(&mut self, x: usize, y: usize, rgb: Rgb, alpha: u8) {
        let idx = y * self.sub_w + x;
        self.pixels[idx] = self.pixels[idx].blend(rgb, alpha);
    }
}

fn scroll_offset_for(scroll_map: &HashMap<u32, &ScrollNode>, scroll_id: u32) -> (f32, f32) {
    let mut sx = 0.0f32;
    let mut sy = 0.0f32;
    let mut cur = scroll_id;
    let mut hops = 0;
    while cur != 0 && hops < 16 {
        let Some(node) = scroll_map.get(&cur) else {
            break;
        };
        sx += node.scroll_x;
        sy += node.scroll_y;
        if node.parent_scroll_id == cur {
            break;
        }
        cur = node.parent_scroll_id;
        hops += 1;
    }
    (sx, sy)
}

#[inline]
fn map_point(m: &Matrix2d, x: f32, y: f32) -> (f32, f32) {
    (m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5])
}

fn map_rect(m: &Matrix2d, r: Rect) -> Rect {
    if *m == IDENTITY_MATRIX {
        return r;
    }
    let p0 = map_point(m, r.left, r.top);
    let p1 = map_point(m, r.right, r.top);
    let p2 = map_point(m, r.left, r.bottom);
    let p3 = map_point(m, r.right, r.bottom);
    Rect::new(
        p0.0.min(p1.0).min(p2.0).min(p3.0),
        p0.1.min(p1.1).min(p2.1).min(p3.1),
        p0.0.max(p1.0).max(p2.0).max(p3.0),
        p0.1.max(p1.1).max(p2.1).max(p3.1),
    )
}

fn concat_matrix(a: &Matrix2d, b: &Matrix2d) -> Matrix2d {
    [
        a[0] * b[0] + a[1] * b[3],
        a[0] * b[1] + a[1] * b[4],
        a[0] * b[2] + a[1] * b[5] + a[2],
        a[3] * b[0] + a[4] * b[3],
        a[3] * b[1] + a[4] * b[4],
        a[3] * b[2] + a[4] * b[5] + a[5],
    ]
}

fn intersect_rect(a: Rect, b: Rect) -> Option<Rect> {
    let left = a.left.max(b.left);
    let top = a.top.max(b.top);
    let right = a.right.min(b.right);
    let bottom = a.bottom.min(b.bottom);
    if right > left && bottom > top {
        Some(Rect::new(left, top, right, bottom))
    } else {
        None
    }
}

fn points_bounds(points: &[f32]) -> Option<Rect> {
    if points.len() < 2 {
        return None;
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for chunk in points.chunks_exact(2) {
        min_x = min_x.min(chunk[0]);
        min_y = min_y.min(chunk[1]);
        max_x = max_x.max(chunk[0]);
        max_y = max_y.max(chunk[1]);
    }
    if min_x.is_finite() && max_x >= min_x && max_y >= min_y {
        Some(Rect::new(min_x, min_y, max_x.max(min_x + 1.0), max_y.max(min_y + 1.0)))
    } else {
        None
    }
}

/// Nudges foreground text brightness slightly if it sits on a nearly identical averaged
/// cell background so text never disappears against half-block boundaries.
fn ensure_readable_contrast(fg: Rgb, bg: Rgb) -> Rgb {
    let diff = (fg.luma() as i16 - bg.luma() as i16).abs();
    if diff >= 28 {
        return fg;
    }
    if bg.luma() >= 128 {
        Rgb { r: 24, g: 24, b: 30 }
    } else {
        Rgb {
            r: 238,
            g: 242,
            b: 248,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::BlendMode;

    fn sample_scene(dl_id: u64) -> ServerMessage {
        ServerMessage::SceneFrame {
            frame_seq: 1,
            ack_input_seq: 0,
            viewport_w: 640.0,
            viewport_h: 320.0,
            dpr: 1.0,
            clear_color: 0xFFFFFFFF,
            scroll_nodes: vec![],
            layers: vec![LayerQuad {
                layer_id: 1,
                scroll_id: 0,
                clip_scroll_id: 0,
                opacity: 1.0,
                transform: IDENTITY_MATRIX,
                clip_rect: None,
                kind: LayerQuadKind::DisplayList {
                    display_list_id: dl_id,
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: None,
            }],
        }
    }

    #[test]
    fn renders_text_and_occludes_under_modal_rect() {
        let mut r = TerminalRenderer::new(80, 21);
        r.apply_server_message(ServerMessage::DefineDisplayList {
            display_list_id: 10,
            bounds: Rect::xywh(0.0, 0.0, 640.0, 320.0),
            ops: vec![
                PaintOp::DrawText {
                    font_id: 1,
                    size: 16.0,
                    x: 16.0,
                    y: 32.0,
                    paint: Paint::fill(0xFF111111),
                    text: "HiddenBehindModal".to_owned(),
                },
                // Opaque modal covering the top-left area drawn AFTER the text.
                PaintOp::DrawRect {
                    rect: Rect::xywh(0.0, 0.0, 300.0, 100.0),
                    paint: Paint::fill(0xFF203040),
                },
                PaintOp::DrawText {
                    font_id: 1,
                    size: 16.0,
                    x: 16.0,
                    y: 32.0,
                    paint: Paint::fill(0xFFFFFFFF),
                    text: "ModalTitle".to_owned(),
                },
            ],
        });
        r.apply_server_message(sample_scene(10));

        let ansi = r.render_ansi_diff().expect("first frame should render");
        assert!(ansi.contains("ModalTitle"));
        assert!(!ansi.contains("HiddenBehindModal"));
        // Subsequent render with no changes produces None (zero redundant bytes).
        assert!(r.render_ansi_diff().is_none());
    }

    #[test]
    fn cycles_all_three_render_modes() {
        let mut r = TerminalRenderer::new(60, 16);
        r.apply_server_message(ServerMessage::DefineDisplayList {
            display_list_id: 1,
            bounds: Rect::xywh(0.0, 0.0, 640.0, 320.0),
            ops: vec![
                PaintOp::DrawRect {
                    rect: Rect::xywh(0.0, 0.0, 640.0, 160.0),
                    paint: Paint::fill(0xFF102030),
                },
                PaintOp::DrawRect {
                    rect: Rect::xywh(0.0, 160.0, 640.0, 160.0),
                    paint: Paint::fill(0xFFE0D0C0),
                },
            ],
        });
        r.apply_server_message(sample_scene(1));

        let hybrid = r.render_ansi_diff().unwrap();
        assert!(hybrid.contains("HALF"));

        r.cycle_mode();
        assert_eq!(r.mode, RenderMode::Ascii);
        let ascii = r.render_ansi_diff().unwrap();
        assert!(ascii.contains("ASCII"));

        r.cycle_mode();
        assert_eq!(r.mode, RenderMode::Braille);
        // Diff-only emit skips unchanged characters (like 'I' shared between ASCII and BRAIL).
        let braille_diff = r.render_ansi_diff().unwrap();
        assert!(braille_diff.contains("BRA"));
        r.mark_full_redraw();
        let braille_full = r.render_ansi_diff().unwrap();
        assert!(braille_full.contains("BRAIL"));
    }
}
