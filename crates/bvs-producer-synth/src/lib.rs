use std::f32::consts::TAU;
use std::path::Path;

use bvs_proto::{
    CursorKind, FontAxis, IDENTITY_MATRIX, ImageEncoding, KeyKind, LayerQuad, LayerQuadKind,
    LinearGradient, NavActionKind, Paint, PaintOp, PathVerb, PointerKind, Rect, ScrollNode,
    ServerMessage, content_id,
};

const HEADER_HEIGHT: f32 = 58.0;
const SCROLL_MAIN_ID: u32 = 1;

const LAYER_FEED: u32 = 10;
const LAYER_HEADER: u32 = 20;
const LAYER_PULSE: u32 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    Demo,
    Stress,
}

impl Route {
    fn from_url(url: &str) -> Self {
        if url.contains("stress") {
            Self::Stress
        } else {
            Self::Demo
        }
    }

    fn url(self) -> &'static str {
        match self {
            Self::Demo => "browsish://demo",
            Self::Stress => "browsish://stress",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Demo => "browsish — Vector Stream Demo",
            Self::Stress => "browsish — 2,000 Vector Cards Stress Test",
        }
    }
}

pub struct SyntheticProducer {
    viewport_w: f32,
    viewport_h: f32,
    dpr: f32,
    route: Route,
    history: Vec<Route>,
    history_idx: usize,

    frame_seq: u64,
    last_ack_seq: u64,
    scroll_y: f32,
    tick: u64,

    // Interactive remote state
    hover_card: Option<usize>,
    click_counts: Vec<u32>,
    typed_note: String,
    cursor: CursorKind,

    // Loaded static resources
    font_sans_id: u64,
    font_sans_bytes: Option<(String, Vec<u8>)>,
    font_mono_id: u64,
    font_mono_bytes: Option<(String, Vec<u8>)>,
    badge_image_id: u64,
    badge_image_rgba: (u32, u32, Vec<u8>),

    // Cached display list IDs so unchanged layers are never re-sent
    feed_dl_id: u64,
    header_dl_id: u64,
    pulse_dl_id: u64,
    feed_dirty: bool,
    header_dirty: bool,
    meta_dirty: bool,
    resources_pending: bool,
}

impl SyntheticProducer {
    pub fn new(viewport_w: f32, viewport_h: f32, dpr: f32) -> Self {
        let font_sans = load_first_font(&[
            // Linux (Debian / Ubuntu)
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
            // macOS
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/Supplemental/Verdana.ttf",
            "/System/Library/Fonts/Geneva.ttf",
        ]);
        let font_mono = load_first_font(&[
            // Linux
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
            // macOS
            "/System/Library/Fonts/Supplemental/Courier New.ttf",
            "/System/Library/Fonts/Menlo.ttc",
        ]);

        let font_sans_id = font_sans
            .as_ref()
            .map(|(_, b)| content_id(b))
            .unwrap_or(0);
        let font_mono_id = font_mono
            .as_ref()
            .map(|(_, b)| content_id(b))
            .unwrap_or(font_sans_id);

        let badge = make_procedural_rgba_badge(96, 96);
        let badge_image_id = content_id(&badge.2);

        Self {
            viewport_w: viewport_w.max(320.0),
            viewport_h: viewport_h.max(240.0),
            dpr: dpr.clamp(1.0, 4.0),
            route: Route::Demo,
            history: vec![Route::Demo],
            history_idx: 0,
            frame_seq: 0,
            last_ack_seq: 0,
            scroll_y: 0.0,
            tick: 0,
            hover_card: None,
            click_counts: vec![0; 64],
            typed_note: "Type anywhere to stream remote KeyEvents...".into(),
            cursor: CursorKind::Default,
            font_sans_id,
            font_sans_bytes: font_sans,
            font_mono_id,
            font_mono_bytes: font_mono,
            badge_image_id,
            badge_image_rgba: badge,
            feed_dl_id: 0,
            header_dl_id: 0,
            pulse_dl_id: 0,
            feed_dirty: true,
            header_dirty: true,
            meta_dirty: true,
            resources_pending: true,
        }
    }

    pub fn resize(&mut self, w: f32, h: f32, dpr: f32) -> Vec<ServerMessage> {
        self.viewport_w = w.max(320.0);
        self.viewport_h = h.max(240.0);
        self.dpr = dpr.clamp(1.0, 4.0);
        self.scroll_y = self.clamp_scroll(self.scroll_y);
        self.feed_dirty = true;
        self.header_dirty = true;
        self.produce_frame()
    }

    pub fn navigate(&mut self, url: &str) -> Vec<ServerMessage> {
        let next = Route::from_url(url);
        if next != self.route {
            self.history.truncate(self.history_idx + 1);
            self.history.push(next);
            self.history_idx = self.history.len() - 1;
            self.route = next;
            self.scroll_y = 0.0;
            self.hover_card = None;
            self.feed_dirty = true;
            self.header_dirty = true;
            self.meta_dirty = true;
        }
        self.produce_frame()
    }

    pub fn nav_action(&mut self, action: NavActionKind) -> Vec<ServerMessage> {
        match action {
            NavActionKind::Back if self.history_idx > 0 => {
                self.history_idx -= 1;
                self.route = self.history[self.history_idx];
                self.scroll_y = 0.0;
                self.feed_dirty = true;
                self.header_dirty = true;
                self.meta_dirty = true;
            }
            NavActionKind::Forward if self.history_idx + 1 < self.history.len() => {
                self.history_idx += 1;
                self.route = self.history[self.history_idx];
                self.scroll_y = 0.0;
                self.feed_dirty = true;
                self.header_dirty = true;
                self.meta_dirty = true;
            }
            NavActionKind::Reload => {
                self.feed_dirty = true;
                self.header_dirty = true;
                self.meta_dirty = true;
            }
            _ => {}
        }
        self.produce_frame()
    }

    pub fn handle_scroll(
        &mut self,
        seq: u64,
        _scroll_id: u32,
        delta_y: f32,
        predicted_y: f32,
    ) -> Vec<ServerMessage> {
        self.last_ack_seq = self.last_ack_seq.max(seq);
        let next = if predicted_y.is_finite() {
            predicted_y
        } else {
            self.scroll_y + delta_y
        };
        self.scroll_y = self.clamp_scroll(next);
        // Notice: feed_dirty stays FALSE! Scrolling does not re-encode or re-send DisplayLists!
        self.produce_frame()
    }

    pub fn handle_pointer(
        &mut self,
        seq: u64,
        kind: PointerKind,
        _button: u8,
        x: f32,
        y: f32,
    ) -> Vec<ServerMessage> {
        self.last_ack_seq = self.last_ack_seq.max(seq);

        // Header route pills
        let pill_demo = Rect::xywh(self.viewport_w - 230.0, 13.0, 96.0, 32.0);
        let pill_stress = Rect::xywh(self.viewport_w - 124.0, 13.0, 108.0, 32.0);
        if y <= HEADER_HEIGHT {
            let over_pill = pill_demo.contains(x, y) || pill_stress.contains(x, y);
            let next_cursor = if over_pill {
                CursorKind::Pointer
            } else {
                CursorKind::Default
            };
            if next_cursor != self.cursor {
                self.cursor = next_cursor;
                self.meta_dirty = true;
            }
            if kind == PointerKind::Down {
                if pill_demo.contains(x, y) {
                    return self.navigate("browsish://demo");
                }
                if pill_stress.contains(x, y) {
                    return self.navigate("browsish://stress");
                }
            }
            return if self.meta_dirty {
                self.produce_frame()
            } else {
                Vec::new()
            };
        }

        // Hit-test cards in scrolled content coordinates
        let content_y = (y - HEADER_HEIGHT) + self.scroll_y;
        let hit = self.hit_test_card(x, content_y);
        let next_cursor = if hit.is_some() {
            CursorKind::Pointer
        } else {
            CursorKind::Default
        };

        let mut changed = false;
        if next_cursor != self.cursor {
            self.cursor = next_cursor;
            self.meta_dirty = true;
            changed = true;
        }
        if hit != self.hover_card {
            self.hover_card = hit;
            self.feed_dirty = true;
            changed = true;
        }
        if kind == PointerKind::Down
            && let Some(idx) = hit
            && idx < self.click_counts.len()
        {
            self.click_counts[idx] += 1;
            self.feed_dirty = true;
            changed = true;
        }

        if changed {
            self.produce_frame()
        } else {
            Vec::new()
        }
    }

    pub fn handle_key(
        &mut self,
        seq: u64,
        kind: KeyKind,
        key: &str,
        text: &str,
    ) -> Vec<ServerMessage> {
        self.last_ack_seq = self.last_ack_seq.max(seq);
        if kind != KeyKind::Down {
            return Vec::new();
        }
        if self.typed_note == "Type anywhere to stream remote KeyEvents..." {
            self.typed_note.clear();
        }
        match key {
            "Backspace" => {
                self.typed_note.pop();
            }
            "Enter" => {
                self.typed_note.clear();
            }
            _ if !text.is_empty() && !text.chars().any(|c| c.is_control()) => {
                if self.typed_note.len() < 96 {
                    self.typed_note.push_str(text);
                }
            }
            _ => return Vec::new(),
        }
        self.feed_dirty = true;
        self.produce_frame()
    }

    /// Periodic animation tick (updates only the tiny pulse badge display list!).
    pub fn tick(&mut self) -> Vec<ServerMessage> {
        self.tick += 1;
        self.produce_frame()
    }

    pub fn initial_sync(&mut self) -> Vec<ServerMessage> {
        self.resources_pending = true;
        self.feed_dirty = true;
        self.header_dirty = true;
        self.meta_dirty = true;
        self.produce_frame()
    }

    fn content_height(&self) -> f32 {
        match self.route {
            Route::Demo => 3200.0,
            Route::Stress => 2000.0 * 74.0 + 120.0,
        }
    }

    fn clamp_scroll(&self, y: f32) -> f32 {
        let visible_h = (self.viewport_h - HEADER_HEIGHT).max(1.0);
        let max_scroll = (self.content_height() - visible_h).max(0.0);
        y.clamp(0.0, max_scroll)
    }

    fn card_rect(&self, idx: usize) -> Rect {
        let pad_x = ((self.viewport_w - 860.0) * 0.5).max(24.0);
        let col_w = (self.viewport_w - pad_x * 2.0).min(860.0);
        match self.route {
            Route::Demo => {
                let top = 340.0 + (idx as f32) * 168.0;
                Rect::xywh(pad_x, top, col_w, 148.0)
            }
            Route::Stress => {
                let top = 80.0 + (idx as f32) * 74.0;
                Rect::xywh(pad_x, top, col_w, 60.0)
            }
        }
    }

    fn hit_test_card(&self, x: f32, content_y: f32) -> Option<usize> {
        let count = match self.route {
            Route::Demo => 16,
            Route::Stress => 64,
        };
        (0..count).find(|&i| self.card_rect(i).contains(x, content_y))
    }

    fn produce_frame(&mut self) -> Vec<ServerMessage> {
        let mut out = Vec::new();

        if self.resources_pending {
            self.resources_pending = false;
            if let Some((hint, bytes)) = &self.font_sans_bytes {
                out.push(ServerMessage::DefineFont {
                    font_id: self.font_sans_id,
                    ttc_index: 0,
                    family_hint: hint.clone(),
                    axes: Vec::<FontAxis>::new(),
                    data: bytes.clone(),
                });
            }
            if let Some((hint, bytes)) = &self.font_mono_bytes
                && self.font_mono_id != self.font_sans_id
            {
                out.push(ServerMessage::DefineFont {
                    font_id: self.font_mono_id,
                    ttc_index: 0,
                    family_hint: hint.clone(),
                    axes: Vec::<FontAxis>::new(),
                    data: bytes.clone(),
                });
            }
            out.push(ServerMessage::DefineImage {
                image_id: self.badge_image_id,
                encoding: ImageEncoding::Rgba8888,
                width: self.badge_image_rgba.0,
                height: self.badge_image_rgba.1,
                data: self.badge_image_rgba.2.clone(),
            });
        }

        if self.feed_dirty {
            self.feed_dirty = false;
            let (dl_id, bounds, ops) = self.build_feed_display_list();
            self.feed_dl_id = dl_id;
            out.push(ServerMessage::DefineDisplayList {
                display_list_id: dl_id,
                bounds,
                ops,
            });
        }

        if self.header_dirty {
            self.header_dirty = false;
            let (dl_id, bounds, ops) = self.build_header_display_list();
            self.header_dl_id = dl_id;
            out.push(ServerMessage::DefineDisplayList {
                display_list_id: dl_id,
                bounds,
                ops,
            });
        }

        // Tiny dirty pulse layer (demonstrates per-layer incremental updates)
        let (pulse_id, pulse_bounds, pulse_ops) = self.build_pulse_display_list();
        self.pulse_dl_id = pulse_id;
        out.push(ServerMessage::DefineDisplayList {
            display_list_id: pulse_id,
            bounds: pulse_bounds,
            ops: pulse_ops,
        });

        self.frame_seq += 1;
        out.push(ServerMessage::SceneFrame {
            frame_seq: self.frame_seq,
            ack_input_seq: self.last_ack_seq,
            viewport_w: self.viewport_w,
            viewport_h: self.viewport_h,
            dpr: self.dpr,
            clear_color: 0xFF09_0D16,
            scroll_nodes: vec![ScrollNode {
                scroll_id: SCROLL_MAIN_ID,
                parent_scroll_id: 0,
                viewport_rect: Rect::xywh(
                    0.0,
                    HEADER_HEIGHT,
                    self.viewport_w,
                    (self.viewport_h - HEADER_HEIGHT).max(1.0),
                ),
                content_w: self.viewport_w,
                content_h: self.content_height(),
                scroll_x: 0.0,
                scroll_y: self.scroll_y,
            }],
            layers: vec![
                LayerQuad {
                    layer_id: LAYER_FEED,
                    scroll_id: SCROLL_MAIN_ID,
                    clip_scroll_id: SCROLL_MAIN_ID,
                    opacity: 1.0,
                    transform: [1.0, 0.0, 0.0, 0.0, 1.0, HEADER_HEIGHT],
                    clip_rect: None,
                    kind: LayerQuadKind::DisplayList {
                        display_list_id: self.feed_dl_id,
                    },
                },
                LayerQuad {
                    layer_id: LAYER_HEADER,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: IDENTITY_MATRIX,
                    clip_rect: None,
                    kind: LayerQuadKind::DisplayList {
                        display_list_id: self.header_dl_id,
                    },
                },
                LayerQuad {
                    layer_id: LAYER_PULSE,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    opacity: 1.0,
                    transform: IDENTITY_MATRIX,
                    clip_rect: None,
                    kind: LayerQuadKind::DisplayList {
                        display_list_id: self.pulse_dl_id,
                    },
                },
            ],
        });

        if self.meta_dirty {
            self.meta_dirty = false;
            out.push(ServerMessage::PageMeta {
                url: self.route.url().into(),
                title: self.route.title().into(),
                cursor: self.cursor,
                can_go_back: self.history_idx > 0,
                can_go_forward: self.history_idx + 1 < self.history.len(),
                is_loading: false,
            });
        }

        out
    }

    fn build_header_display_list(&self) -> (u64, Rect, Vec<PaintOp>) {
        let w = self.viewport_w;
        let bounds = Rect::xywh(0.0, 0.0, w, HEADER_HEIGHT);
        let mut ops = Vec::with_capacity(24);

        ops.push(PaintOp::DrawRect {
            rect: bounds,
            paint: Paint::fill(0xF00F_172A),
        });
        ops.push(PaintOp::DrawLine {
            x0: 0.0,
            y0: HEADER_HEIGHT - 0.5,
            x1: w,
            y1: HEADER_HEIGHT - 0.5,
            paint: Paint::stroke(0xFF1E_293B, 1.0),
        });

        // Procedural RGBA badge image
        ops.push(PaintOp::DrawImageRect {
            image_id: self.badge_image_id,
            src: Rect::xywh(0.0, 0.0, 96.0, 96.0),
            dst: Rect::xywh(20.0, 13.0, 32.0, 32.0),
            sampling: 1,
            alpha: 255,
        });

        ops.push(PaintOp::DrawText {
            font_id: self.font_sans_id,
            size: 18.0,
            x: 62.0,
            y: 35.0,
            paint: Paint::fill(0xFFF8_FAFC),
            text: "browsish".into(),
        });
        ops.push(PaintOp::DrawText {
            font_id: self.font_mono_id,
            size: 12.0,
            x: 152.0,
            y: 34.0,
            paint: Paint::fill(0xFF64_748B),
            text: "BVS v1 • Skia Vector Stream".into(),
        });

        // Route toggle pills
        let pills = [
            (
                Route::Demo,
                Rect::xywh(w - 230.0, 13.0, 96.0, 32.0),
                "Demo",
            ),
            (
                Route::Stress,
                Rect::xywh(w - 124.0, 13.0, 108.0, 32.0),
                "Stress 2k",
            ),
        ];
        for (route, rect, label) in pills {
            let active = self.route == route;
            ops.push(PaintOp::DrawRRect {
                rect,
                rx: 8.0,
                ry: 8.0,
                paint: Paint::fill(if active { 0xFF25_63EB } else { 0xFF1E_293B }),
            });
            ops.push(PaintOp::DrawText {
                font_id: self.font_sans_id,
                size: 13.0,
                x: rect.left + 16.0,
                y: rect.top + 21.0,
                paint: Paint::fill(if active { 0xFFFF_FFFF } else { 0xFF94_A3B8 }),
                text: label.into(),
            });
        }

        let id = 0x1000_0000_0000_0000 | (self.frame_seq + 1);
        (id, bounds, ops)
    }

    fn build_pulse_display_list(&self) -> (u64, Rect, Vec<PaintOp>) {
        let phase = (self.tick as f32 * 0.14) % TAU;
        let pulse = 0.5 + 0.5 * phase.sin();
        let x = 352.0;
        let y = 29.0;
        let bounds = Rect::xywh(x - 16.0, y - 16.0, 32.0, 32.0);
        let ring_alpha = ((1.0 - pulse) * 140.0) as u32;
        let ring_color = (ring_alpha << 24) | 0x0022_C55E;

        let ops = vec![
            PaintOp::DrawCircle {
                cx: x,
                cy: y,
                radius: 4.5 + pulse * 6.5,
                paint: Paint::fill(ring_color),
            },
            PaintOp::DrawCircle {
                cx: x,
                cy: y,
                radius: 4.0,
                paint: Paint::fill(0xFF22_C55E),
            },
        ];

        // Fixed ID for the live pulse layer so the client replaces its SkPicture in-place
        let id = 0x3000_0000_0000_0001;
        (id, bounds, ops)
    }

    fn build_feed_display_list(&self) -> (u64, Rect, Vec<PaintOp>) {
        let w = self.viewport_w;
        let h = self.content_height();
        let bounds = Rect::xywh(0.0, 0.0, w, h);
        let pad_x = ((w - 860.0) * 0.5).max(24.0);
        let col_w = (w - pad_x * 2.0).min(860.0);

        let mut ops = Vec::with_capacity(512);

        if self.route == Route::Stress {
            ops.push(PaintOp::DrawText {
                font_id: self.font_sans_id,
                size: 22.0,
                x: pad_x,
                y: 44.0,
                paint: Paint::fill(0xFFF8_FAFC),
                text: "2,000 Vector Cards — Cached Once as SkPicture, Scrolled Locally at 120fps"
                    .into(),
            });
            for i in 0..2000usize {
                let rect = self.card_rect(i);
                let hovered = self.hover_card == Some(i);
                ops.push(PaintOp::DrawRRect {
                    rect,
                    rx: 10.0,
                    ry: 10.0,
                    paint: Paint::fill(if hovered { 0xFF1E_293B } else { 0xFF11_1827 }),
                });
                ops.push(PaintOp::DrawRRect {
                    rect,
                    rx: 10.0,
                    ry: 10.0,
                    paint: Paint::stroke(if hovered { 0xFF38_BDF8 } else { 0xFF1F_2937 }, 1.0),
                });
                ops.push(PaintOp::DrawText {
                    font_id: self.font_mono_id,
                    size: 13.0,
                    x: rect.left + 16.0,
                    y: rect.top + 35.0,
                    paint: Paint::fill(0xFFE2_E8F0),
                    text: format!(
                        "#{:04}  Retained SkPicture vector row  •  y={:.0}px  •  clicks={}",
                        i + 1,
                        rect.top,
                        self.click_counts.get(i).copied().unwrap_or(0)
                    ),
                });
            }
            let id = 0x2000_0000_0000_0000 | (self.frame_seq + 1);
            return (id, bounds, ops);
        }

        // Hero gradient card
        let hero = Rect::xywh(pad_x, 28.0, col_w, 210.0);
        ops.push(PaintOp::DrawRRect {
            rect: hero,
            rx: 16.0,
            ry: 16.0,
            paint: Paint::fill(0xFF1D_4ED8).with_linear_gradient(LinearGradient {
                x0: hero.left,
                y0: hero.top,
                x1: hero.right,
                y1: hero.bottom,
                colors: vec![0xFF1E_1B4B, 0xFF1D_4ED8, 0xFF0E_7490],
                positions: vec![0.0, 0.55, 1.0],
            }),
        });
        ops.push(PaintOp::DrawRRect {
            rect: hero,
            rx: 16.0,
            ry: 16.0,
            paint: Paint::stroke(0x40FF_FFFF, 1.0),
        });
        ops.push(PaintOp::DrawText {
            font_id: self.font_sans_id,
            size: 30.0,
            x: hero.left + 28.0,
            y: hero.top + 64.0,
            paint: Paint::fill(0xFFFF_FFFF),
            text: "Remote Execution. Local Vector Rendering.".into(),
        });
        ops.push(PaintOp::DrawText {
            font_id: self.font_sans_id,
            size: 15.0,
            x: hero.left + 28.0,
            y: hero.top + 98.0,
            paint: Paint::fill(0xFFCB_D5E1),
            text: "Zero H.264 pixels. Streamed Skia draw ops replayed locally via CanvasKit WebGL2."
                .into(),
        });
        ops.push(PaintOp::DrawText {
            font_id: self.font_mono_id,
            size: 13.0,
            x: hero.left + 28.0,
            y: hero.top + 132.0,
            paint: Paint::fill(0xFF7D_D3FC),
            text: "Scroll smoothly -> cached SkPicture translates locally at 120fps with 0 display-list re-sends."
                .into(),
        });

        // Remote keyboard input preview box
        let input_box = Rect::xywh(hero.left + 28.0, hero.top + 150.0, col_w - 56.0, 40.0);
        ops.push(PaintOp::DrawRRect {
            rect: input_box,
            rx: 8.0,
            ry: 8.0,
            paint: Paint::fill(0xAA09_0D16),
        });
        ops.push(PaintOp::DrawRRect {
            rect: input_box,
            rx: 8.0,
            ry: 8.0,
            paint: Paint::stroke(0xFF38_BDF8, 1.0),
        });
        ops.push(PaintOp::DrawText {
            font_id: self.font_mono_id,
            size: 14.0,
            x: input_box.left + 14.0,
            y: input_box.top + 25.0,
            paint: Paint::fill(0xFFF8_FAFC),
            text: format!("> {}_", self.typed_note),
        });

        // Section heading
        ops.push(PaintOp::DrawText {
            font_id: self.font_sans_id,
            size: 14.0,
            x: pad_x,
            y: 288.0,
            paint: Paint::fill(0xFF94_A3B8),
            text: "INTERACTIVE REMOTE CARDS (HOVER & CLICK TO MUTATE REMOTE STATE)".into(),
        });
        ops.push(PaintOp::DrawLine {
            x0: pad_x,
            y0: 304.0,
            x1: pad_x + col_w,
            y1: 304.0,
            paint: Paint::stroke(0xFF1E_293B, 1.0),
        });

        let titles = [
            "cc::PaintOpBuffer → BVS DisplayList",
            "SkTypeface SFNT Streaming & HarfBuzz Glyphs",
            "Content-Addressed BLAKE3 Image Deduplication",
            "120fps Client-Side Scroll Prediction (APZ)",
            "viz::CompositorFrame & Cross-Origin OOPIFs",
            "WebCodecs Video / WebGL ExternalTexture Quads",
            "Persistent Multi-Device Remote Sessions",
            "WebTransport (HTTP/3 QUIC) + zstd Framing",
        ];

        for i in 0..16usize {
            let rect = self.card_rect(i);
            let hovered = self.hover_card == Some(i);
            let clicks = self.click_counts[i];
            let title = titles[i % titles.len()];

            ops.push(PaintOp::DrawRRect {
                rect,
                rx: 12.0,
                ry: 12.0,
                paint: Paint::fill(if hovered { 0xFF16_2033 } else { 0xFF0F_172A }),
            });
            ops.push(PaintOp::DrawRRect {
                rect,
                rx: 12.0,
                ry: 12.0,
                paint: Paint::stroke(if hovered { 0xFF38_BDF8 } else { 0xFF1E_293B }, 1.25),
            });

            // Accent pill
            ops.push(PaintOp::DrawRRect {
                rect: Rect::xywh(rect.left + 18.0, rect.top + 18.0, 56.0, 22.0),
                rx: 6.0,
                ry: 6.0,
                paint: Paint::fill(if clicks > 0 { 0xFF06_5F46 } else { 0xFF1E_293B }),
            });
            ops.push(PaintOp::DrawText {
                font_id: self.font_mono_id,
                size: 11.0,
                x: rect.left + 27.0,
                y: rect.top + 33.0,
                paint: Paint::fill(if clicks > 0 { 0xFF6E_E7B7 } else { 0xFF94_A3B8 }),
                text: format!("DL #{:02}", i + 1),
            });

            ops.push(PaintOp::DrawText {
                font_id: self.font_sans_id,
                size: 18.0,
                x: rect.left + 88.0,
                y: rect.top + 35.0,
                paint: Paint::fill(0xFFF1_F5F9),
                text: title.into(),
            });

            ops.push(PaintOp::DrawText {
                font_id: self.font_sans_id,
                size: 13.5,
                x: rect.left + 18.0,
                y: rect.top + 70.0,
                paint: Paint::fill(0xFF94_A3B8),
                text: format!(
                    "Remote click counter: {}   •   Hovering: {}   •   Crisp vector text at {:.0}x DPR",
                    clicks,
                    if hovered { "yes" } else { "no" },
                    self.dpr
                ),
            });

            // Crisp vector Bezier sparkline on every card
            let spark_x = rect.left + 18.0;
            let spark_y = rect.top + 116.0;
            let spark_w = col_w - 36.0;
            let steps = 20usize;
            let mut verbs = Vec::with_capacity(steps);
            let mut points = Vec::with_capacity(steps * 2);
            for s in 0..steps {
                let t = s as f32 / (steps - 1) as f32;
                let px = spark_x + t * spark_w;
                let wave = ((t * 4.5 + i as f32 * 0.7 + clicks as f32 * 0.4).sin() * 12.0)
                    + ((t * 9.0 + i as f32).cos() * 5.0);
                let py = spark_y + wave;
                verbs.push(if s == 0 {
                    PathVerb::Move
                } else {
                    PathVerb::Line
                });
                points.push(px);
                points.push(py);
            }
            ops.push(PaintOp::DrawPath {
                verbs,
                points,
                paint: Paint::stroke(if hovered { 0xFF38_BDF8 } else { 0xFF63_66F1 }, 2.0),
            });
        }

        let id = 0x2000_0000_0000_0000 | (self.frame_seq + 1);
        (id, bounds, ops)
    }
}

fn load_first_font(candidates: &[&str]) -> Option<(String, Vec<u8>)> {
    for path in candidates {
        if Path::new(path).exists()
            && let Ok(bytes) = std::fs::read(path)
        {
            tracing::info!(path, bytes = bytes.len(), "loaded system SFNT font for BVS stream");
            return Some(((*path).to_owned(), bytes));
        }
    }
    tracing::warn!("no system font found in candidate paths; client will use fallback typeface");
    None
}

fn make_procedural_rgba_badge(w: u32, h: u32) -> (u32, u32, Vec<u8>) {
    let mut data = vec![0u8; (w * h * 4) as usize];
    let cx = w as f32 * 0.5;
    let cy = h as f32 * 0.5;
    let r = w.min(h) as f32 * 0.46;
    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = ((y * w + x) * 4) as usize;
            if dist <= r {
                let u = x as f32 / w as f32;
                let v = y as f32 / h as f32;
                let ring = (dist - r * 0.62).abs() < 4.5;
                if ring {
                    data[idx] = 248;
                    data[idx + 1] = 250;
                    data[idx + 2] = 252;
                    data[idx + 3] = 255;
                } else {
                    data[idx] = (30.0 + u * 60.0) as u8;
                    data[idx + 1] = (90.0 + v * 120.0) as u8;
                    data[idx + 2] = (220.0 + u * 35.0) as u8;
                    data[idx + 3] = 255;
                }
            }
        }
    }
    (w, h, data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scroll_does_not_reemit_feed_display_list() {
        let mut p = SyntheticProducer::new(1280.0, 800.0, 2.0);
        let init = p.initial_sync();
        assert!(
            init.iter()
                .any(|m| matches!(m, ServerMessage::DefineDisplayList { .. }))
        );
        assert!(
            init.iter()
                .any(|m| matches!(m, ServerMessage::SceneFrame { .. }))
        );

        let after_scroll = p.handle_scroll(1, SCROLL_MAIN_ID, 120.0, 120.0);
        // Only the tiny pulse display list + SceneFrame should be emitted (not the big feed DL)
        let dl_count = after_scroll
            .iter()
            .filter(|m| matches!(m, ServerMessage::DefineDisplayList { .. }))
            .count();
        assert_eq!(dl_count, 1);
        let scene = after_scroll.iter().find_map(|m| match m {
            ServerMessage::SceneFrame {
                ack_input_seq,
                scroll_nodes,
                ..
            } => Some((*ack_input_seq, scroll_nodes[0].scroll_y)),
            _ => None,
        });
        assert_eq!(scene, Some((1, 120.0)));
    }
}
