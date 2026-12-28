use std::cell::RefCell;

use thiserror::Error;

use crate::types::*;

thread_local! {
    static ZSTD_DCTX: RefCell<zstd::zstd_safe::DCtx<'static>> =
        RefCell::new(zstd::zstd_safe::DCtx::create());
}

pub const MSG_HELLO_ACK: u8 = 0x01;
pub const MSG_DEFINE_FONT: u8 = 0x02;
pub const MSG_DEFINE_IMAGE: u8 = 0x03;
pub const MSG_DEFINE_DISPLAY_LIST: u8 = 0x04;
pub const MSG_EVICT_RESOURCES: u8 = 0x05;
pub const MSG_SCENE_FRAME: u8 = 0x06;
pub const MSG_PAGE_META: u8 = 0x07;
pub const MSG_CLIPBOARD_COPY: u8 = 0x08;
pub const MSG_TAB_LIST: u8 = 0x09;
pub const MSG_ACCESSIBILITY_TREE: u8 = 0x0A;
pub const MSG_UPDATE_EXTERNAL_TEXTURE: u8 = 0x0B;
pub const MSG_AUDIO_CHUNK: u8 = 0x0C;
pub const MSG_FIND_RESULT: u8 = 0x0E;
pub const MSG_SELECT_POPUP: u8 = 0x0F;
pub const MSG_FILE_CHOOSER_OPENED: u8 = 0x10;
pub const MSG_DOWNLOAD_READY: u8 = 0x11;
pub const MSG_CURSOR_REGIONS: u8 = 0x12;
pub const MSG_CONTEXT_MENU: u8 = 0x13;
pub const MSG_CONFIGURE_EXTERNAL_VIDEO: u8 = 0x14;
pub const MSG_PRESENT_EXTERNAL_TEXTURE: u8 = 0x15;
pub const MSG_MULTIPLAYER_STATE: u8 = 0x16;
pub const MSG_PAGE_WITHHELD: u8 = 0x17;
pub const MSG_COLLAB_STATE: u8 = 0x18;
pub const MSG_DEFINE_ALPHABET: u8 = 0x19;

pub const fn is_media_message(msg_type: u8) -> bool {
    matches!(
        msg_type,
        MSG_UPDATE_EXTERNAL_TEXTURE
            | MSG_AUDIO_CHUNK
            | MSG_CONFIGURE_EXTERNAL_VIDEO
            | MSG_PRESENT_EXTERNAL_TEXTURE
    )
}

const MSG_CLIENT_HELLO: u8 = 0x80;
const MSG_VIEWPORT_RESIZE: u8 = 0x81;
const MSG_NAVIGATE: u8 = 0x82;
const MSG_POINTER_EVENT: u8 = 0x83;
const MSG_SCROLL_EVENT: u8 = 0x84;
const MSG_KEY_EVENT: u8 = 0x85;
const MSG_NAV_ACTION: u8 = 0x86;
const MSG_CLIPBOARD_PASTE: u8 = 0x87;
const MSG_TAB_CREATE: u8 = 0x88;
const MSG_TAB_SELECT: u8 = 0x89;
const MSG_TAB_CLOSE: u8 = 0x8A;
const MSG_A11Y_ACTION: u8 = 0x8B;
const MSG_FIND_IN_PAGE: u8 = 0x8C;
const MSG_SELECT_OPTION: u8 = 0x8D;
const MSG_CONTEXT_MENU_REQ: u8 = 0x8E;
const MSG_MEDIA_FEEDBACK: u8 = 0x8F;
const MSG_PRESENCE_UPDATE: u8 = 0x90;
const MSG_MULTIPLAYER_SCROLL: u8 = 0x91;
const MSG_COLLAB_ACTION: u8 = 0x92;

/// Size of an encoded `TextCaret`.
const TEXT_CARET_BYTES: usize = 76;
const MAX_COLLAB_STATE_BYTES: usize = 2 * 1024 * 1024;
const MAX_COLLAB_ACTION_BYTES: usize = 64 * 1024;

const OP_SAVE: u8 = 0x01;
const OP_RESTORE: u8 = 0x02;
const OP_SAVE_LAYER: u8 = 0x03;
const OP_TRANSLATE: u8 = 0x04;
const OP_SCALE: u8 = 0x05;
const OP_CONCAT_MATRIX: u8 = 0x06;
const OP_CLIP_RECT: u8 = 0x07;
const OP_CLIP_RRECT: u8 = 0x08;
const OP_CLIP_PATH: u8 = 0x09;
const OP_DRAW_RECT: u8 = 0x10;
const OP_DRAW_RRECT: u8 = 0x11;
const OP_DRAW_CIRCLE: u8 = 0x12;
const OP_DRAW_LINE: u8 = 0x13;
const OP_DRAW_PATH: u8 = 0x14;
const OP_DRAW_IMAGE_RECT: u8 = 0x15;
const OP_DRAW_GLYPHS: u8 = 0x16;
const OP_DRAW_TEXT: u8 = 0x17;
const OP_DRAW_DRRECT: u8 = 0x18;
const OP_DRAW_OVAL: u8 = 0x19;

const PAINT_FLAG_STROKE: u8 = 1 << 0;
const PAINT_FLAG_ANTIALIAS: u8 = 1 << 1;
const PAINT_FLAG_SHADER: u8 = 1 << 2;
const PAINT_FLAG_BLUR: u8 = 1 << 3;
const PAINT_FLAG_DASH: u8 = 1 << 4;

const SHADER_LINEAR: u8 = 0;
const SHADER_RADIAL: u8 = 1;
const SHADER_CONICAL: u8 = 2;
const SHADER_SWEEP: u8 = 3;
const SHADER_IMAGE: u8 = 4;
const SHADER_PICTURE: u8 = 5;

const FLAG_ZSTD: u8 = 1 << 0;
/// The payload is a patch against one sent before (see [`crate::patch`]).
pub(crate) const FLAG_PATCH: u8 = 1 << 1;
const ZSTD_THRESHOLD: usize = 256;
pub(crate) const MAX_SERVER_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const MAX_CLIENT_DECOMPRESSED_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum DecodeError {
    #[error("unexpected end of buffer")]
    UnexpectedEof,
    #[error("invalid magic: 0x{0:04x}")]
    InvalidMagic(u16),
    #[error("unsupported version: {0}")]
    UnsupportedVersion(u8),
    #[error("payload length mismatch: header={expected}, actual={actual}")]
    LengthMismatch { expected: usize, actual: usize },
    #[error("payload exceeds maximum allowed size ({max} bytes)")]
    PayloadTooLarge { max: usize },
    #[error("unknown message type: 0x{0:02x}")]
    UnknownMessageType(u8),
    #[error("unknown opcode: 0x{0:02x}")]
    UnknownOpcode(u8),
    #[error("invalid enum discriminant for {0}: {1}")]
    InvalidEnum(&'static str, u8),
    #[error("invalid utf-8 string: {0}")]
    InvalidUtf8(#[from] std::str::Utf8Error),
    #[error("zstd decompression failed: {0}")]
    DecompressFailed(#[from] std::io::Error),
    #[error("patch for display list 0x{0:x}, whose previous version is not held")]
    PatchWithoutBase(u64),
}

struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn new(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn f32(&mut self, v: f32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn bytes(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    fn str(&mut self, s: &str) {
        let len = u16::try_from(s.len()).expect("string exceeds u16::MAX bytes");
        self.u16(len);
        self.bytes(s.as_bytes());
    }

    fn rect(&mut self, r: Rect) {
        self.f32(r.left);
        self.f32(r.top);
        self.f32(r.right);
        self.f32(r.bottom);
    }

    fn opt_rect(&mut self, r: Option<Rect>) {
        match r {
            Some(r) => self.rect(r),
            None => {
                self.f32(f32::NAN);
                self.f32(0.0);
                self.f32(0.0);
                self.f32(0.0);
            }
        }
    }

    fn matrix(&mut self, m: Matrix2d) {
        for v in m {
            self.f32(v);
        }
    }

    fn gradient_stops(&mut self, tile_mode: TileMode, matrix: Matrix2d, colors: &[u32], positions: &[f32]) {
        self.u8(tile_mode as u8);
        self.matrix(matrix);
        let n = u8::try_from(colors.len()).expect("gradient stops exceed u8::MAX");
        debug_assert_eq!(colors.len(), positions.len());
        self.u8(n);
        for &c in colors {
            self.u32(c);
        }
        for &pos in positions {
            self.f32(pos);
        }
    }

    fn paint(&mut self, p: &Paint) {
        let mut flags = 0u8;
        if p.stroke {
            flags |= PAINT_FLAG_STROKE;
        }
        if p.antialias {
            flags |= PAINT_FLAG_ANTIALIAS;
        }
        if p.shader.is_some() {
            flags |= PAINT_FLAG_SHADER;
        }
        if p.blur_sigma.is_some() {
            flags |= PAINT_FLAG_BLUR;
        }
        if p.dash.is_some() {
            flags |= PAINT_FLAG_DASH;
        }
        self.u8(flags);
        self.u32(p.color);
        if p.stroke {
            self.f32(p.stroke_width);
        }
        self.u8(p.blend_mode as u8);
        if let Some(shader) = &p.shader {
            match shader {
                PaintShader::Linear(g) => {
                    self.u8(SHADER_LINEAR);
                    self.f32(g.x0);
                    self.f32(g.y0);
                    self.f32(g.x1);
                    self.f32(g.y1);
                    self.gradient_stops(g.tile_mode, g.matrix, &g.colors, &g.positions);
                }
                PaintShader::Radial(g) => {
                    self.u8(SHADER_RADIAL);
                    self.f32(g.cx);
                    self.f32(g.cy);
                    self.f32(g.radius);
                    self.gradient_stops(g.tile_mode, g.matrix, &g.colors, &g.positions);
                }
                PaintShader::Conical(g) => {
                    self.u8(SHADER_CONICAL);
                    self.f32(g.start_x);
                    self.f32(g.start_y);
                    self.f32(g.start_r);
                    self.f32(g.end_x);
                    self.f32(g.end_y);
                    self.f32(g.end_r);
                    self.gradient_stops(g.tile_mode, g.matrix, &g.colors, &g.positions);
                }
                PaintShader::Sweep(g) => {
                    self.u8(SHADER_SWEEP);
                    self.f32(g.cx);
                    self.f32(g.cy);
                    self.f32(g.start_angle);
                    self.f32(g.end_angle);
                    self.gradient_stops(g.tile_mode, g.matrix, &g.colors, &g.positions);
                }
                PaintShader::Image {
                    image_id,
                    tmx,
                    tmy,
                    matrix,
                } => {
                    self.u8(SHADER_IMAGE);
                    self.u64(*image_id);
                    self.u8(*tmx as u8);
                    self.u8(*tmy as u8);
                    self.matrix(*matrix);
                }
                PaintShader::Picture {
                    display_list_id,
                    tile,
                    tmx,
                    tmy,
                    matrix,
                } => {
                    self.u8(SHADER_PICTURE);
                    self.u64(*display_list_id);
                    self.rect(*tile);
                    self.u8(*tmx as u8);
                    self.u8(*tmy as u8);
                    self.matrix(*matrix);
                }
            }
        }
        if let Some(sigma) = p.blur_sigma {
            self.f32(sigma);
        }
        if let Some(dash) = &p.dash {
            self.f32(dash.phase);
            let n = u8::try_from(dash.intervals.len()).expect("dash intervals exceed u8::MAX");
            self.u8(n);
            for &v in &dash.intervals {
                self.f32(v);
            }
        }
    }

    fn paint_op(&mut self, op: &PaintOp) {
        match op {
            PaintOp::Save => self.u8(OP_SAVE),
            PaintOp::Restore => self.u8(OP_RESTORE),
            PaintOp::SaveLayer {
                bounds,
                alpha,
                blend_mode,
                blur_sigma,
            } => {
                self.u8(OP_SAVE_LAYER);
                self.opt_rect(*bounds);
                self.u8(*alpha);
                self.u8(*blend_mode as u8);
                self.f32(*blur_sigma);
            }
            PaintOp::Translate { dx, dy } => {
                self.u8(OP_TRANSLATE);
                self.f32(*dx);
                self.f32(*dy);
            }
            PaintOp::Scale { sx, sy } => {
                self.u8(OP_SCALE);
                self.f32(*sx);
                self.f32(*sy);
            }
            PaintOp::ConcatMatrix { matrix } => {
                self.u8(OP_CONCAT_MATRIX);
                self.matrix(*matrix);
            }
            PaintOp::ClipRect {
                rect,
                antialias,
                difference,
            } => {
                self.u8(OP_CLIP_RECT);
                self.rect(*rect);
                self.u8(u8::from(*antialias) | (u8::from(*difference) << 1));
            }
            PaintOp::ClipRRect {
                rect,
                rx,
                ry,
                antialias,
                difference,
            } => {
                self.u8(OP_CLIP_RRECT);
                self.rect(*rect);
                self.f32(*rx);
                self.f32(*ry);
                self.u8(u8::from(*antialias) | (u8::from(*difference) << 1));
            }
            PaintOp::ClipPath {
                verbs,
                points,
                antialias,
                difference,
                even_odd,
                inverse,
            } => {
                self.u8(OP_CLIP_PATH);
                self.u32(verbs.len() as u32);
                for &v in verbs {
                    self.u8(v as u8);
                }
                self.u32(points.len() as u32);
                for &pt in points {
                    self.f32(pt);
                }
                self.u8(
                    u8::from(*antialias)
                        | (u8::from(*difference) << 1)
                        | (u8::from(*even_odd) << 2)
                        | (u8::from(*inverse) << 3),
                );
            }
            PaintOp::DrawRect { rect, paint } => {
                self.u8(OP_DRAW_RECT);
                self.rect(*rect);
                self.paint(paint);
            }
            PaintOp::DrawRRect {
                rect,
                rx,
                ry,
                paint,
            } => {
                self.u8(OP_DRAW_RRECT);
                self.rect(*rect);
                self.f32(*rx);
                self.f32(*ry);
                self.paint(paint);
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
                self.u8(OP_DRAW_DRRECT);
                self.rect(*outer);
                self.f32(*outer_rx);
                self.f32(*outer_ry);
                self.rect(*inner);
                self.f32(*inner_rx);
                self.f32(*inner_ry);
                self.paint(paint);
            }
            PaintOp::DrawOval { rect, paint } => {
                self.u8(OP_DRAW_OVAL);
                self.rect(*rect);
                self.paint(paint);
            }
            PaintOp::DrawCircle {
                cx,
                cy,
                radius,
                paint,
            } => {
                self.u8(OP_DRAW_CIRCLE);
                self.f32(*cx);
                self.f32(*cy);
                self.f32(*radius);
                self.paint(paint);
            }
            PaintOp::DrawLine {
                x0,
                y0,
                x1,
                y1,
                paint,
            } => {
                self.u8(OP_DRAW_LINE);
                self.f32(*x0);
                self.f32(*y0);
                self.f32(*x1);
                self.f32(*y1);
                self.paint(paint);
            }
            PaintOp::DrawPath {
                verbs,
                points,
                even_odd,
                inverse,
                paint,
            } => {
                self.u8(OP_DRAW_PATH);
                self.u32(verbs.len() as u32);
                for &v in verbs {
                    self.u8(v as u8);
                }
                self.u32(points.len() as u32);
                for &pt in points {
                    self.f32(pt);
                }
                self.u8(u8::from(*even_odd) | (u8::from(*inverse) << 1));
                self.paint(paint);
            }
            PaintOp::DrawImageRect {
                image_id,
                src,
                dst,
                sampling,
                alpha,
            } => {
                self.u8(OP_DRAW_IMAGE_RECT);
                self.u64(*image_id);
                self.rect(*src);
                self.rect(*dst);
                self.u8(*sampling);
                self.u8(*alpha);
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
                self.u8(OP_DRAW_GLYPHS);
                self.u64(*font_id);
                self.f32(*size);
                self.f32(*origin_x);
                self.f32(*origin_y);
                self.paint(paint);
                let count = u16::try_from(glyphs.len()).expect("glyph run exceeds u16::MAX");
                debug_assert_eq!(positions.len(), glyphs.len() * 2);
                self.u16(count);
                for &g in glyphs {
                    self.u16(g);
                }
                for &p in positions {
                    self.f32(p);
                }
            }
            PaintOp::DrawText {
                font_id,
                size,
                x,
                y,
                paint,
                text,
            } => {
                self.u8(OP_DRAW_TEXT);
                self.u64(*font_id);
                self.f32(*size);
                self.f32(*x);
                self.f32(*y);
                self.paint(paint);
                self.str(text);
            }
        }
    }

    fn wrap_envelope(msg_type: u8, payload: &[u8]) -> Vec<u8> {
        Self::wrap_envelope_with_meta(msg_type, 0, payload)
    }

    fn wrap_envelope_with_meta(msg_type: u8, meta: u8, payload: &[u8]) -> Vec<u8> {
        let (flags, body): (u8, std::borrow::Cow<'_, [u8]>) = if payload.len() >= ZSTD_THRESHOLD {
            match zstd::bulk::compress(payload, 3) {
                Ok(compressed) if compressed.len() < payload.len() => {
                    (FLAG_ZSTD, std::borrow::Cow::Owned(compressed))
                }
                _ => (0, std::borrow::Cow::Borrowed(payload)),
            }
        } else {
            (0, std::borrow::Cow::Borrowed(payload))
        };

        write_envelope(msg_type, flags, meta, &body)
    }
}

/// `body` behind the header that announces it.
pub(crate) fn write_envelope(msg_type: u8, flags: u8, meta: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(10 + body.len());
    out.extend_from_slice(&BVS_MAGIC.to_le_bytes());
    out.push(BVS_VERSION);
    out.push(msg_type);
    out.push(flags);
    out.push(meta);
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    out
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    #[inline(always)]
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    #[inline(always)]
    fn take(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        let end = self.pos.checked_add(n).ok_or(DecodeError::UnexpectedEof)?;
        if end > self.buf.len() {
            return Err(DecodeError::UnexpectedEof);
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    #[inline(always)]
    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    /// Validates that `count` elements of at least `min_elem_bytes` each can fit in
    /// the remaining buffer before pre-allocating a `Vec` with `Vec::with_capacity`.
    #[inline(always)]
    fn checked_cap(&self, count: usize, min_elem_bytes: usize) -> Result<usize, DecodeError> {
        let min_bytes = count
            .checked_mul(min_elem_bytes)
            .ok_or(DecodeError::UnexpectedEof)?;
        if min_bytes > self.remaining() {
            return Err(DecodeError::UnexpectedEof);
        }
        Ok(count)
    }

    #[inline(always)]
    fn u8(&mut self) -> Result<u8, DecodeError> {
        if self.pos >= self.buf.len() {
            return Err(DecodeError::UnexpectedEof);
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    #[inline(always)]
    fn u16(&mut self) -> Result<u16, DecodeError> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    #[inline(always)]
    fn u32(&mut self) -> Result<u32, DecodeError> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline(always)]
    fn u64(&mut self) -> Result<u64, DecodeError> {
        let b = self.take(8)?;
        Ok(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    #[inline(always)]
    fn f32(&mut self) -> Result<f32, DecodeError> {
        Ok(f32::from_bits(self.u32()?))
    }

    #[inline(always)]
    fn str_ref(&mut self) -> Result<&'a str, DecodeError> {
        let len = self.u16()? as usize;
        let b = self.take(len)?;
        Ok(std::str::from_utf8(b)?)
    }

    #[inline(always)]
    fn str(&mut self) -> Result<String, DecodeError> {
        Ok(self.str_ref()?.to_owned())
    }

    #[inline(always)]
    fn u16_vec(&mut self, count: usize) -> Result<Vec<u16>, DecodeError> {
        let byte_len = count.checked_mul(2).ok_or(DecodeError::UnexpectedEof)?;
        let bytes = self.take(byte_len)?;
        #[cfg(target_endian = "little")]
        {
            let mut out = Vec::<u16>::with_capacity(count);
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.as_mut_ptr() as *mut u8, byte_len);
                out.set_len(count);
            }
            Ok(out)
        }
        #[cfg(not(target_endian = "little"))]
        {
            let mut out = Vec::with_capacity(count);
            for c in bytes.chunks_exact(2) {
                out.push(u16::from_le_bytes([c[0], c[1]]));
            }
            Ok(out)
        }
    }

    #[inline(always)]
    fn u32_vec(&mut self, count: usize) -> Result<Vec<u32>, DecodeError> {
        let byte_len = count.checked_mul(4).ok_or(DecodeError::UnexpectedEof)?;
        let bytes = self.take(byte_len)?;
        #[cfg(target_endian = "little")]
        {
            let mut out = Vec::<u32>::with_capacity(count);
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.as_mut_ptr() as *mut u8, byte_len);
                out.set_len(count);
            }
            Ok(out)
        }
        #[cfg(not(target_endian = "little"))]
        {
            let mut out = Vec::with_capacity(count);
            for c in bytes.chunks_exact(4) {
                out.push(u32::from_le_bytes([c[0], c[1], c[2], c[3]]));
            }
            Ok(out)
        }
    }

    #[inline(always)]
    fn f32_vec(&mut self, count: usize) -> Result<Vec<f32>, DecodeError> {
        let byte_len = count.checked_mul(4).ok_or(DecodeError::UnexpectedEof)?;
        let bytes = self.take(byte_len)?;
        #[cfg(target_endian = "little")]
        {
            let mut out = Vec::<f32>::with_capacity(count);
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.as_mut_ptr() as *mut u8, byte_len);
                out.set_len(count);
            }
            Ok(out)
        }
        #[cfg(not(target_endian = "little"))]
        {
            let mut out = Vec::with_capacity(count);
            for c in bytes.chunks_exact(4) {
                out.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
            }
            Ok(out)
        }
    }

    #[inline(always)]
    fn rect(&mut self) -> Result<Rect, DecodeError> {
        Ok(Rect {
            left: self.f32()?,
            top: self.f32()?,
            right: self.f32()?,
            bottom: self.f32()?,
        })
    }

    #[inline(always)]
    fn opt_rect(&mut self) -> Result<Option<Rect>, DecodeError> {
        let r = self.rect()?;
        if r.left.is_nan() {
            Ok(None)
        } else {
            Ok(Some(r))
        }
    }

    #[inline(always)]
    fn matrix(&mut self) -> Result<Matrix2d, DecodeError> {
        Ok([
            self.f32()?,
            self.f32()?,
            self.f32()?,
            self.f32()?,
            self.f32()?,
            self.f32()?,
        ])
    }

    fn read_gradient_stops(&mut self) -> Result<(TileMode, Matrix2d, Vec<u32>, Vec<f32>), DecodeError> {
        let tm_raw = self.u8()?;
        let tile_mode =
            TileMode::from_u8(tm_raw).ok_or(DecodeError::InvalidEnum("TileMode", tm_raw))?;
        let matrix = self.matrix()?;
        let n = self.u8()? as usize;
        let colors = self.u32_vec(n)?;
        let positions = self.f32_vec(n)?;
        Ok((tile_mode, matrix, colors, positions))
    }

    fn paint(&mut self) -> Result<Paint, DecodeError> {
        let flags = self.u8()?;
        let color = self.u32()?;
        let stroke = (flags & PAINT_FLAG_STROKE) != 0;
        let antialias = (flags & PAINT_FLAG_ANTIALIAS) != 0;
        let stroke_width = if stroke { self.f32()? } else { 0.0 };
        let bm_raw = self.u8()?;
        let blend_mode =
            BlendMode::from_u8(bm_raw).ok_or(DecodeError::InvalidEnum("BlendMode", bm_raw))?;
        let shader = if (flags & PAINT_FLAG_SHADER) != 0 {
            let kind = self.u8()?;
            match kind {
                SHADER_LINEAR => {
                    let x0 = self.f32()?;
                    let y0 = self.f32()?;
                    let x1 = self.f32()?;
                    let y1 = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Linear(LinearGradient {
                        x0,
                        y0,
                        x1,
                        y1,
                        tile_mode,
                        matrix,
                        colors,
                        positions,
                    }))
                }
                SHADER_RADIAL => {
                    let cx = self.f32()?;
                    let cy = self.f32()?;
                    let radius = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Radial(RadialGradient {
                        cx,
                        cy,
                        radius,
                        tile_mode,
                        matrix,
                        colors,
                        positions,
                    }))
                }
                SHADER_CONICAL => {
                    let start_x = self.f32()?;
                    let start_y = self.f32()?;
                    let start_r = self.f32()?;
                    let end_x = self.f32()?;
                    let end_y = self.f32()?;
                    let end_r = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Conical(ConicalGradient {
                        start_x,
                        start_y,
                        start_r,
                        end_x,
                        end_y,
                        end_r,
                        tile_mode,
                        matrix,
                        colors,
                        positions,
                    }))
                }
                SHADER_SWEEP => {
                    let cx = self.f32()?;
                    let cy = self.f32()?;
                    let start_angle = self.f32()?;
                    let end_angle = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Sweep(SweepGradient {
                        cx,
                        cy,
                        start_angle,
                        end_angle,
                        tile_mode,
                        matrix,
                        colors,
                        positions,
                    }))
                }
                SHADER_IMAGE => {
                    let image_id = self.u64()?;
                    let tmx_raw = self.u8()?;
                    let tmy_raw = self.u8()?;
                    let tmx = TileMode::from_u8(tmx_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmx_raw))?;
                    let tmy = TileMode::from_u8(tmy_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmy_raw))?;
                    let matrix = self.matrix()?;
                    Some(PaintShader::Image {
                        image_id,
                        tmx,
                        tmy,
                        matrix,
                    })
                }
                SHADER_PICTURE => {
                    let display_list_id = self.u64()?;
                    let tile = self.rect()?;
                    let tmx_raw = self.u8()?;
                    let tmy_raw = self.u8()?;
                    let tmx = TileMode::from_u8(tmx_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmx_raw))?;
                    let tmy = TileMode::from_u8(tmy_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmy_raw))?;
                    let matrix = self.matrix()?;
                    Some(PaintShader::Picture {
                        display_list_id,
                        tile,
                        tmx,
                        tmy,
                        matrix,
                    })
                }
                other => return Err(DecodeError::InvalidEnum("PaintShader", other)),
            }
        } else {
            None
        };
        let blur_sigma = if (flags & PAINT_FLAG_BLUR) != 0 {
            Some(self.f32()?)
        } else {
            None
        };
        let dash = if (flags & PAINT_FLAG_DASH) != 0 {
            let phase = self.f32()?;
            let n = self.u8()? as usize;
            let mut intervals = Vec::with_capacity(n);
            for _ in 0..n {
                intervals.push(self.f32()?);
            }
            Some(DashEffect { phase, intervals })
        } else {
            None
        };
        Ok(Paint {
            color,
            stroke,
            stroke_width,
            antialias,
            blend_mode,
            shader,
            blur_sigma,
            dash,
        })
    }

    fn paint_op(&mut self) -> Result<PaintOp, DecodeError> {
        let op = self.u8()?;
        match op {
            OP_SAVE => Ok(PaintOp::Save),
            OP_RESTORE => Ok(PaintOp::Restore),
            OP_SAVE_LAYER => {
                let bounds = self.opt_rect()?;
                let alpha = self.u8()?;
                let bm_raw = self.u8()?;
                let blend_mode = BlendMode::from_u8(bm_raw)
                    .ok_or(DecodeError::InvalidEnum("BlendMode", bm_raw))?;
                let blur_sigma = self.f32()?;
                Ok(PaintOp::SaveLayer {
                    bounds,
                    alpha,
                    blend_mode,
                    blur_sigma,
                })
            }
            OP_TRANSLATE => Ok(PaintOp::Translate {
                dx: self.f32()?,
                dy: self.f32()?,
            }),
            OP_SCALE => Ok(PaintOp::Scale {
                sx: self.f32()?,
                sy: self.f32()?,
            }),
            OP_CONCAT_MATRIX => Ok(PaintOp::ConcatMatrix {
                matrix: self.matrix()?,
            }),
            OP_CLIP_RECT => {
                let rect = self.rect()?;
                let flags = self.u8()?;
                Ok(PaintOp::ClipRect {
                    rect,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                })
            }
            OP_CLIP_RRECT => {
                let rect = self.rect()?;
                let rx = self.f32()?;
                let ry = self.f32()?;
                let flags = self.u8()?;
                Ok(PaintOp::ClipRRect {
                    rect,
                    rx,
                    ry,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                })
            }
            OP_CLIP_PATH => {
                let v_len = self.u32()? as usize;
                let mut verbs = Vec::with_capacity(self.checked_cap(v_len, 1)?);
                for &raw in self.take(v_len)? {
                    verbs.push(
                        PathVerb::from_u8(raw).ok_or(DecodeError::InvalidEnum("PathVerb", raw))?,
                    );
                }
                let p_len = self.u32()? as usize;
                let points = self.f32_vec(p_len)?;
                let flags = self.u8()?;
                Ok(PaintOp::ClipPath {
                    verbs,
                    points,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                    even_odd: (flags & 4) != 0,
                    inverse: (flags & 8) != 0,
                })
            }
            OP_DRAW_RECT => Ok(PaintOp::DrawRect {
                rect: self.rect()?,
                paint: self.paint()?,
            }),
            OP_DRAW_RRECT => Ok(PaintOp::DrawRRect {
                rect: self.rect()?,
                rx: self.f32()?,
                ry: self.f32()?,
                paint: self.paint()?,
            }),
            OP_DRAW_DRRECT => Ok(PaintOp::DrawDRRect {
                outer: self.rect()?,
                outer_rx: self.f32()?,
                outer_ry: self.f32()?,
                inner: self.rect()?,
                inner_rx: self.f32()?,
                inner_ry: self.f32()?,
                paint: self.paint()?,
            }),
            OP_DRAW_OVAL => Ok(PaintOp::DrawOval {
                rect: self.rect()?,
                paint: self.paint()?,
            }),
            OP_DRAW_CIRCLE => Ok(PaintOp::DrawCircle {
                cx: self.f32()?,
                cy: self.f32()?,
                radius: self.f32()?,
                paint: self.paint()?,
            }),
            OP_DRAW_LINE => Ok(PaintOp::DrawLine {
                x0: self.f32()?,
                y0: self.f32()?,
                x1: self.f32()?,
                y1: self.f32()?,
                paint: self.paint()?,
            }),
            OP_DRAW_PATH => {
                let v_len = self.u32()? as usize;
                let mut verbs = Vec::with_capacity(self.checked_cap(v_len, 1)?);
                for &raw in self.take(v_len)? {
                    verbs.push(
                        PathVerb::from_u8(raw).ok_or(DecodeError::InvalidEnum("PathVerb", raw))?,
                    );
                }
                let p_len = self.u32()? as usize;
                let points = self.f32_vec(p_len)?;
                let path_flags = self.u8()?;
                let paint = self.paint()?;
                Ok(PaintOp::DrawPath {
                    verbs,
                    points,
                    even_odd: (path_flags & 1) != 0,
                    inverse: (path_flags & 2) != 0,
                    paint,
                })
            }
            OP_DRAW_IMAGE_RECT => Ok(PaintOp::DrawImageRect {
                image_id: self.u64()?,
                src: self.rect()?,
                dst: self.rect()?,
                sampling: self.u8()?,
                alpha: self.u8()?,
            }),
            OP_DRAW_GLYPHS => {
                let font_id = self.u64()?;
                let size = self.f32()?;
                let origin_x = self.f32()?;
                let origin_y = self.f32()?;
                let paint = self.paint()?;
                let count = self.u16()? as usize;
                let glyphs = self.u16_vec(count)?;
                let positions = self.f32_vec(count * 2)?;
                Ok(PaintOp::DrawGlyphs {
                    font_id,
                    size,
                    origin_x,
                    origin_y,
                    paint,
                    glyphs,
                    positions,
                })
            }
            OP_DRAW_TEXT => Ok(PaintOp::DrawText {
                font_id: self.u64()?,
                size: self.f32()?,
                x: self.f32()?,
                y: self.f32()?,
                paint: self.paint()?,
                text: self.str()?,
            }),
            other => Err(DecodeError::UnknownOpcode(other)),
        }
    }
}

fn unwrap_envelope(
    frame: &[u8],
    max_decompressed_bytes: usize,
) -> Result<(u8, std::borrow::Cow<'_, [u8]>), DecodeError> {
    let mut r = Reader::new(frame);
    let magic = r.u16()?;
    if magic != BVS_MAGIC {
        return Err(DecodeError::InvalidMagic(magic));
    }
    let version = r.u8()?;
    if version != BVS_VERSION {
        return Err(DecodeError::UnsupportedVersion(version));
    }
    let msg_type = r.u8()?;
    let flags = r.u8()?;
    let _reserved = r.u8()?;
    let payload_len = r.u32()? as usize;
    let remaining = &frame[r.pos..];
    if remaining.len() != payload_len {
        return Err(DecodeError::LengthMismatch {
            expected: payload_len,
            actual: remaining.len(),
        });
    }
    if (flags & FLAG_PATCH) != 0 {
        let id = remaining.get(..8).ok_or(DecodeError::UnexpectedEof)?;
        return Err(DecodeError::PatchWithoutBase(u64::from_le_bytes(id.try_into().unwrap())));
    }
    if (flags & FLAG_ZSTD) != 0 {
        if let Ok(Some(content_size)) = zstd::zstd_safe::get_frame_content_size(remaining) {
            let content_size = content_size as usize;
            if content_size > max_decompressed_bytes {
                return Err(DecodeError::PayloadTooLarge {
                    max: max_decompressed_bytes,
                });
            }
            let mut decompressed = Vec::<u8>::with_capacity(content_size);
            let written = ZSTD_DCTX
                .with(|cell| {
                    let mut dctx = cell.borrow_mut();
                    dctx.decompress(&mut decompressed, remaining)
                })
                .map_err(|code| {
                    DecodeError::DecompressFailed(std::io::Error::other(
                        zstd::zstd_safe::get_error_name(code),
                    ))
                })?;
            debug_assert_eq!(written, decompressed.len());
            if decompressed.len() > max_decompressed_bytes {
                return Err(DecodeError::PayloadTooLarge {
                    max: max_decompressed_bytes,
                });
            }
            return Ok((msg_type, std::borrow::Cow::Owned(decompressed)));
        }
        use std::io::Read;
        let decoder = zstd::stream::read::Decoder::new(remaining)?;
        let mut limited = decoder.take((max_decompressed_bytes as u64).saturating_add(1));
        let mut decompressed = Vec::new();
        limited.read_to_end(&mut decompressed)?;
        if decompressed.len() > max_decompressed_bytes {
            return Err(DecodeError::PayloadTooLarge {
                max: max_decompressed_bytes,
            });
        }
        Ok((msg_type, std::borrow::Cow::Owned(decompressed)))
    } else {
        if remaining.len() > max_decompressed_bytes {
            return Err(DecodeError::PayloadTooLarge {
                max: max_decompressed_bytes,
            });
        }
        Ok((msg_type, std::borrow::Cow::Borrowed(remaining)))
    }
}

pub fn encode_server_message(msg: &ServerMessage) -> Vec<u8> {
    let mut w = Writer::new(256);
    let msg_type = match msg {
        ServerMessage::HelloAck {
            session_id,
            server_time_us,
            capabilities,
        } => {
            w.str(session_id);
            w.u64(*server_time_us);
            w.u32(*capabilities);
            MSG_HELLO_ACK
        }
        ServerMessage::DefineFont {
            font_id,
            ttc_index,
            family_hint,
            axes,
            data,
        } => {
            w.u64(*font_id);
            w.u32(*ttc_index);
            w.str(family_hint);
            w.u16(axes.len() as u16);
            for a in axes {
                w.u32(a.tag);
                w.f32(a.value);
            }
            w.u32(data.len() as u32);
            w.bytes(data);
            MSG_DEFINE_FONT
        }
        ServerMessage::DefineImage {
            image_id,
            encoding,
            width,
            height,
            data,
        } => {
            w.u64(*image_id);
            w.u8(*encoding as u8);
            w.u32(*width);
            w.u32(*height);
            w.u32(data.len() as u32);
            w.bytes(data);
            MSG_DEFINE_IMAGE
        }
        ServerMessage::DefineDisplayList {
            display_list_id,
            bounds,
            ops,
        } => {
            w.u64(*display_list_id);
            w.rect(*bounds);
            w.u32(ops.len() as u32);
            let mut ops_w = Writer::new(ops.len() * 24);
            for op in ops {
                ops_w.paint_op(op);
            }
            w.u32(ops_w.buf.len() as u32);
            w.bytes(&ops_w.buf);
            MSG_DEFINE_DISPLAY_LIST
        }
        ServerMessage::EvictResources {
            fonts,
            images,
            display_lists,
        } => {
            w.u16(fonts.len() as u16);
            for &id in fonts {
                w.u64(id);
            }
            w.u16(images.len() as u16);
            for &id in images {
                w.u64(id);
            }
            w.u16(display_lists.len() as u16);
            for &id in display_lists {
                w.u64(id);
            }
            MSG_EVICT_RESOURCES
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
            text_caret,
        } => {
            w.u64(*frame_seq);
            w.u64(*ack_input_seq);
            w.f32(*viewport_w);
            w.f32(*viewport_h);
            w.f32(*dpr);
            w.u32(*clear_color);
            w.u16(scroll_nodes.len() as u16);
            for s in scroll_nodes {
                w.u32(s.scroll_id);
                w.u32(s.parent_scroll_id);
                w.rect(s.viewport_rect);
                w.f32(s.content_w);
                w.f32(s.content_h);
                w.f32(s.scroll_x);
                w.f32(s.scroll_y);
            }
            w.u16(layers.len() as u16);
            for l in layers {
                w.u32(l.layer_id);
                w.u32(l.scroll_id);
                w.u32(l.clip_scroll_id);
                let kind_tag = match l.kind {
                    LayerQuadKind::DisplayList { .. } => 0u8,
                    LayerQuadKind::SolidColor { .. } => 1u8,
                    LayerQuadKind::ExternalTexture { .. } => 2u8,
                };
                w.u8(kind_tag);
                w.f32(l.opacity);
                w.matrix(l.transform);
                w.opt_rect(l.clip_rect);
                match l.kind {
                    LayerQuadKind::DisplayList { display_list_id } => {
                        w.u64(display_list_id);
                    }
                    LayerQuadKind::SolidColor { rect, color } => {
                        w.rect(rect);
                        w.u32(color);
                    }
                    LayerQuadKind::ExternalTexture {
                        surface_id,
                        dst_rect,
                    } => {
                        w.u64(surface_id);
                        w.rect(dst_rect);
                    }
                }
                w.u8(l.blend_mode as u8);
                w.f32(l.filter_blur_sigma);
                w.f32(l.backdrop_blur_sigma);
            }
            // Optional backward-compatible trailing tables, each read only by decoders that know
            // it: sticky constraints, how each scroll node takes wheel input, then the text
            // caret. A decoder stops at the tables it does not know, so the ones before the last
            // one there is are all written (empty, if need be).
            let sticky_count = layers.iter().filter(|l| l.sticky.is_some()).count();
            let scroll_inputs: Option<Vec<u8>> = scroll_nodes
                .iter()
                .map(|s| s.input.map(ScrollInput::to_bits))
                .collect();
            let scroll_inputs = scroll_inputs.filter(|bits| !bits.is_empty());
            if sticky_count > 0 || scroll_inputs.is_some() || text_caret.is_some() {
                w.u16(sticky_count as u16);
                for (idx, l) in layers.iter().enumerate() {
                    if let Some(st) = l.sticky {
                        w.u16(idx as u16);
                        w.u32(st.scroll_id);
                        w.f32(st.start_x);
                        w.f32(st.end_x);
                        w.f32(st.start_y);
                        w.f32(st.end_y);
                    }
                }
            }
            if scroll_inputs.is_some() || text_caret.is_some() {
                let bits = scroll_inputs.unwrap_or_default();
                w.u16(bits.len() as u16);
                for b in bits {
                    w.u8(b);
                }
            }
            if let Some(caret) = text_caret {
                w.u32(caret.field_id);
                w.u32(caret.length);
                w.u32(caret.room);
                w.f32(caret.left);
                w.f32(caret.x);
                w.f32(caret.baseline);
                w.f32(caret.top);
                w.f32(caret.bottom);
                w.rect(caret.clip);
                w.u32(caret.color);
                w.u32(caret.caret_color);
                w.f32(caret.letter_spacing);
                w.u64(caret.alphabet_id);
                w.u64(caret.last_press);
            }
            MSG_SCENE_FRAME
        }
        ServerMessage::PageMeta {
            url,
            title,
            cursor,
            can_go_back,
            can_go_forward,
            is_loading,
        } => {
            w.str(url);
            w.str(title);
            w.u8(*cursor as u8);
            w.u8(u8::from(*can_go_back));
            w.u8(u8::from(*can_go_forward));
            w.u8(u8::from(*is_loading));
            MSG_PAGE_META
        }
        ServerMessage::ClipboardCopy { text } => {
            w.str(text);
            MSG_CLIPBOARD_COPY
        }
        ServerMessage::TabList {
            active_tab_id,
            tabs,
        } => {
            w.u32(*active_tab_id);
            w.u16(tabs.len() as u16);
            for t in tabs {
                w.u32(t.tab_id);
                w.u8(t.kind as u8);
                w.str(&t.title);
                w.str(&t.url);
                w.u8(u8::from(t.is_loading));
                w.str(&t.favicon_url);
                w.str(&t.extension_id);
            }
            MSG_TAB_LIST
        }
        ServerMessage::AccessibilityTree {
            tree_seq,
            focused_node_id,
            nodes,
        } => {
            w.u64(*tree_seq);
            w.u32(*focused_node_id);
            w.u32(nodes.len() as u32);
            for n in nodes {
                w.u32(n.node_id);
                w.u32(n.parent_id);
                w.u32(n.backend_dom_node_id);
                w.str(&n.role);
                w.str(&n.name);
                w.str(&n.description);
                w.str(&n.value);
                w.opt_rect(n.bounds);
                w.u16(n.flags);
                w.u8(n.heading_level);
                w.u8(n.live);
                w.str(&n.href);
            }
            MSG_ACCESSIBILITY_TREE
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
            w.u64(*surface_id);
            w.u8(*codec as u8);
            w.u32(*width);
            w.u32(*height);
            w.u64(*timestamp_us);
            w.u8(u8::from(*is_keyframe));
            w.u32(data.len() as u32);
            w.bytes(data);
            MSG_UPDATE_EXTERNAL_TEXTURE
        }
        ServerMessage::AudioChunk {
            stream_id,
            codec,
            sample_rate,
            channels,
            timestamp_us,
            data,
            server_time_us,
        } => {
            w.u32(*stream_id);
            w.u8(*codec as u8);
            w.u32(*sample_rate);
            w.u8(*channels);
            w.u64(*timestamp_us);
            w.u32(data.len() as u32);
            w.bytes(data);
            if *server_time_us != 0 {
                w.u64(*server_time_us);
            }
            MSG_AUDIO_CHUNK
        }
        ServerMessage::FindResult {
            active_match,
            total_matches,
        } => {
            w.u32(*active_match);
            w.u32(*total_matches);
            MSG_FIND_RESULT
        }
        ServerMessage::SelectPopup {
            rect,
            selected_index,
            options,
        } => {
            w.rect(*rect);
            w.u32(*selected_index as u32);
            w.u16(options.len() as u16);
            for opt in options {
                w.u32(opt.index);
                w.str(&opt.label);
                w.u8(u8::from(opt.disabled));
                w.str(&opt.group);
            }
            MSG_SELECT_POPUP
        }
        ServerMessage::FileChooserOpened {
            backend_dom_node_id,
            multiple,
        } => {
            w.u32(*backend_dom_node_id);
            w.u8(u8::from(*multiple));
            MSG_FILE_CHOOSER_OPENED
        }
        ServerMessage::DownloadReady {
            download_id,
            filename,
            size_bytes,
        } => {
            w.str(download_id);
            w.str(filename);
            w.u64(*size_bytes);
            MSG_DOWNLOAD_READY
        }
        ServerMessage::CursorRegions {
            scroll_x,
            scroll_y,
            regions,
        } => {
            w.f32(*scroll_x);
            w.f32(*scroll_y);
            let n = u16::try_from(regions.len()).unwrap_or(u16::MAX);
            w.u16(n);
            for reg in regions.iter().take(n as usize) {
                w.rect(reg.rect);
                w.u8(reg.cursor as u8);
                w.u8(reg.flags);
            }
            MSG_CURSOR_REGIONS
        }
        ServerMessage::ContextMenu {
            x,
            y,
            link_url,
            selection_text,
            is_editable,
            can_go_back,
            can_go_forward,
        } => {
            w.f32(*x);
            w.f32(*y);
            w.str(link_url);
            w.str(selection_text);
            w.u8(u8::from(*is_editable));
            w.u8(u8::from(*can_go_back));
            w.u8(u8::from(*can_go_forward));
            MSG_CONTEXT_MENU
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
            w.u64(*surface_id);
            w.u32(*config_seq);
            w.u8(*codec as u8);
            w.u32(*coded_width);
            w.u32(*coded_height);
            w.u32(*visible_width);
            w.u32(*visible_height);
            w.str(codec_string);
            w.u32(description.len() as u32);
            w.bytes(description);
            MSG_CONFIGURE_EXTERNAL_VIDEO
        }
        ServerMessage::PresentExternalTexture {
            surface_id,
            config_seq,
            timestamp_us,
            server_time_us,
        } => {
            w.u64(*surface_id);
            w.u32(*config_seq);
            w.u64(*timestamp_us);
            if *server_time_us != 0 {
                w.u64(*server_time_us);
            }
            MSG_PRESENT_EXTERNAL_TEXTURE
        }
        ServerMessage::MultiplayerState {
            self_peer_id,
            max_seats,
            shared_viewport_w,
            shared_viewport_h,
            peers,
        } => {
            w.u32(*self_peer_id);
            w.u8(*max_seats);
            w.f32(*shared_viewport_w);
            w.f32(*shared_viewport_h);
            let count = peers.len().min(u16::MAX as usize);
            w.u16(count as u16);
            for p in &peers[..count] {
                w.u32(p.peer_id);
                w.u8(p.seat);
                w.u32(p.color);
                w.str(&p.name);
                w.u32(p.tab_id);
                w.f32(p.viewport_w);
                w.f32(p.viewport_h);
                w.f32(p.scroll_y);
                w.f32(p.cursor_x);
                w.f32(p.cursor_y);
                w.u8(p.cursor_kind as u8);
                w.u8(p.buttons);
                w.u8(p.flags);
                w.u32(p.click_seq);
            }
            MSG_MULTIPLAYER_STATE
        }
        ServerMessage::DefineAlphabet { alphabet_id, font_id, size, glyphs } => {
            w.u64(*alphabet_id);
            w.u64(*font_id);
            w.f32(*size);
            w.u16(glyphs.len() as u16);
            for g in glyphs {
                w.u16(g.character);
                w.u16(g.glyph);
                w.f32(g.advance);
            }
            MSG_DEFINE_ALPHABET
        }
        ServerMessage::PageWithheld { withheld } => {
            w.u8(u8::from(*withheld));
            MSG_PAGE_WITHHELD
        }
        ServerMessage::CollabState {
            tab_id,
            payload_json,
        } => {
            w.u32(*tab_id);
            let bytes = payload_json.as_bytes();
            let len = u32::try_from(bytes.len()).expect("CollabState exceeds u32::MAX bytes");
            w.u32(len);
            w.bytes(bytes);
            MSG_COLLAB_STATE
        }
    };
    let meta = match msg {
        ServerMessage::UpdateExternalTexture { is_keyframe: true, .. } => MEDIA_FLAG_KEYFRAME,
        _ => 0,
    };
    Writer::wrap_envelope_with_meta(msg_type, meta, &w.buf)
}

/// Encodes `ServerMessage::MultiplayerState` without zstd compression so callers
/// broadcasting to hundreds of viewers can encode the peer list once per scope and
/// patch the 4-byte little-endian `self_peer_id` at bytes `10..14` per recipient.
pub fn encode_multiplayer_state_uncompressed(
    self_peer_id: u32,
    max_seats: u8,
    shared_viewport_w: f32,
    shared_viewport_h: f32,
    peers: &[MultiplayerPeer],
) -> Vec<u8> {
    let mut w = Writer::new(16 + peers.len() * 44);
    w.u32(self_peer_id);
    w.u8(max_seats);
    w.f32(shared_viewport_w);
    w.f32(shared_viewport_h);
    let count = peers.len().min(u16::MAX as usize);
    w.u16(count as u16);
    for p in &peers[..count] {
        w.u32(p.peer_id);
        w.u8(p.seat);
        w.u32(p.color);
        w.str(&p.name);
        w.u32(p.tab_id);
        w.f32(p.viewport_w);
        w.f32(p.viewport_h);
        w.f32(p.scroll_y);
        w.f32(p.cursor_x);
        w.f32(p.cursor_y);
        w.u8(p.cursor_kind as u8);
        w.u8(p.buttons);
        w.u8(p.flags);
        w.u32(p.click_seq);
    }
    write_envelope(MSG_MULTIPLAYER_STATE, 0, 0, &w.buf)
}

fn take_tail_bytes(
    payload: std::borrow::Cow<'_, [u8]>,
    offset: usize,
    len: usize,
) -> Result<Vec<u8>, DecodeError> {
    let end = offset.checked_add(len).ok_or(DecodeError::UnexpectedEof)?;
    if end > payload.len() {
        return Err(DecodeError::UnexpectedEof);
    }
    match payload {
        std::borrow::Cow::Owned(mut v) => {
            if offset > 0 {
                v.copy_within(offset..end, 0);
            }
            v.truncate(len);
            Ok(v)
        }
        std::borrow::Cow::Borrowed(s) => Ok(s[offset..end].to_vec()),
    }
}

pub fn decode_server_message(frame: &[u8]) -> Result<ServerMessage, DecodeError> {
    let (msg_type, payload) = unwrap_envelope(frame, MAX_SERVER_DECOMPRESSED_BYTES)?;
    match msg_type {
        MSG_DEFINE_FONT => {
            let mut r = Reader::new(&payload);
            let font_id = r.u64()?;
            let ttc_index = r.u32()?;
            let family_hint = r.str()?;
            let axis_count = r.u16()? as usize;
            let mut axes = Vec::with_capacity(axis_count);
            for _ in 0..axis_count {
                axes.push(FontAxis {
                    tag: r.u32()?,
                    value: r.f32()?,
                });
            }
            let data_len = r.u32()? as usize;
            let data_offset = r.pos;
            let data = take_tail_bytes(payload, data_offset, data_len)?;
            return Ok(ServerMessage::DefineFont {
                font_id,
                ttc_index,
                family_hint,
                axes,
                data,
            });
        }
        MSG_DEFINE_IMAGE => {
            let mut r = Reader::new(&payload);
            let image_id = r.u64()?;
            let enc_raw = r.u8()?;
            let encoding = ImageEncoding::from_u8(enc_raw)
                .ok_or(DecodeError::InvalidEnum("ImageEncoding", enc_raw))?;
            let width = r.u32()?;
            let height = r.u32()?;
            let data_len = r.u32()? as usize;
            let data_offset = r.pos;
            let data = take_tail_bytes(payload, data_offset, data_len)?;
            return Ok(ServerMessage::DefineImage {
                image_id,
                encoding,
                width,
                height,
                data,
            });
        }
        MSG_UPDATE_EXTERNAL_TEXTURE => {
            let mut r = Reader::new(&payload);
            let surface_id = r.u64()?;
            let codec_raw = r.u8()?;
            let codec = TextureCodec::from_u8(codec_raw)
                .ok_or(DecodeError::InvalidEnum("TextureCodec", codec_raw))?;
            let width = r.u32()?;
            let height = r.u32()?;
            let timestamp_us = r.u64()?;
            let is_keyframe = r.u8()? != 0;
            let len = r.u32()? as usize;
            let data_offset = r.pos;
            let data = take_tail_bytes(payload, data_offset, len)?;
            return Ok(ServerMessage::UpdateExternalTexture {
                surface_id,
                codec,
                width,
                height,
                timestamp_us,
                is_keyframe,
                data,
            });
        }
        _ => {}
    }
    let mut r = Reader::new(&payload);
    match msg_type {
        MSG_HELLO_ACK => Ok(ServerMessage::HelloAck {
            session_id: r.str()?,
            server_time_us: r.u64()?,
            capabilities: r.u32()?,
        }),
        MSG_DEFINE_FONT | MSG_DEFINE_IMAGE | MSG_UPDATE_EXTERNAL_TEXTURE => unreachable!(),
        MSG_DEFINE_DISPLAY_LIST => {
            let display_list_id = r.u64()?;
            let bounds = r.rect()?;
            let op_count = r.u32()? as usize;
            let ops_len = r.u32()? as usize;
            let ops_slice = r.take(ops_len)?;
            let mut ops_r = Reader::new(ops_slice);
            let mut ops = Vec::with_capacity(ops_r.checked_cap(op_count, 1)?);
            for _ in 0..op_count {
                ops.push(ops_r.paint_op()?);
            }
            Ok(ServerMessage::DefineDisplayList {
                display_list_id,
                bounds,
                ops,
            })
        }
        MSG_EVICT_RESOURCES => {
            let fc = r.u16()? as usize;
            let mut fonts = Vec::with_capacity(r.checked_cap(fc, 8)?);
            for _ in 0..fc {
                fonts.push(r.u64()?);
            }
            let ic = r.u16()? as usize;
            let mut images = Vec::with_capacity(r.checked_cap(ic, 8)?);
            for _ in 0..ic {
                images.push(r.u64()?);
            }
            let dc = r.u16()? as usize;
            let mut display_lists = Vec::with_capacity(r.checked_cap(dc, 8)?);
            for _ in 0..dc {
                display_lists.push(r.u64()?);
            }
            Ok(ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            })
        }
        MSG_SCENE_FRAME => {
            let frame_seq = r.u64()?;
            let ack_input_seq = r.u64()?;
            let viewport_w = r.f32()?;
            let viewport_h = r.f32()?;
            let dpr = r.f32()?;
            let clear_color = r.u32()?;
            let sn_count = r.u16()? as usize;
            let mut scroll_nodes = Vec::with_capacity(r.checked_cap(sn_count, 40)?);
            for _ in 0..sn_count {
                scroll_nodes.push(ScrollNode {
                    scroll_id: r.u32()?,
                    parent_scroll_id: r.u32()?,
                    viewport_rect: r.rect()?,
                    content_w: r.f32()?,
                    content_h: r.f32()?,
                    scroll_x: r.f32()?,
                    scroll_y: r.f32()?,
                    input: None,
                });
            }
            let l_count = r.u16()? as usize;
            let mut layers = Vec::with_capacity(r.checked_cap(l_count, 60)?);
            for _ in 0..l_count {
                let layer_id = r.u32()?;
                let scroll_id = r.u32()?;
                let clip_scroll_id = r.u32()?;
                let kind_tag = r.u8()?;
                let opacity = r.f32()?;
                let transform = r.matrix()?;
                let clip_rect = r.opt_rect()?;
                let kind = match kind_tag {
                    0 => LayerQuadKind::DisplayList {
                        display_list_id: r.u64()?,
                    },
                    1 => LayerQuadKind::SolidColor {
                        rect: r.rect()?,
                        color: r.u32()?,
                    },
                    2 => LayerQuadKind::ExternalTexture {
                        surface_id: r.u64()?,
                        dst_rect: r.rect()?,
                    },
                    other => return Err(DecodeError::InvalidEnum("LayerQuadKind", other)),
                };
                let bm_raw = r.u8()?;
                let blend_mode = BlendMode::from_u8(bm_raw)
                    .ok_or(DecodeError::InvalidEnum("BlendMode", bm_raw))?;
                let filter_blur_sigma = r.f32()?;
                let backdrop_blur_sigma = r.f32()?;
                layers.push(LayerQuad {
                    layer_id,
                    scroll_id,
                    clip_scroll_id,
                    opacity,
                    transform,
                    clip_rect,
                    kind,
                    blend_mode,
                    filter_blur_sigma,
                    backdrop_blur_sigma,
                    sticky: None,
                });
            }
            if r.remaining() >= 2 {
                let sticky_count = r.u16()? as usize;
                let _ = r.checked_cap(sticky_count, 22)?;
                for _ in 0..sticky_count {
                    let layer_idx = r.u16()? as usize;
                    let st = StickyConstraint {
                        scroll_id: r.u32()?,
                        start_x: r.f32()?,
                        end_x: r.f32()?,
                        start_y: r.f32()?,
                        end_y: r.f32()?,
                    };
                    if let Some(layer) = layers.get_mut(layer_idx) {
                        layer.sticky = Some(st);
                    }
                }
            }
            if r.remaining() >= 2 {
                let count = r.u16()? as usize;
                let _ = r.checked_cap(count, 1)?;
                for i in 0..count {
                    let bits = r.u8()?;
                    if let Some(node) = scroll_nodes.get_mut(i) {
                        node.input = Some(ScrollInput::from_bits(bits));
                    }
                }
            }
            let text_caret = if r.remaining() >= TEXT_CARET_BYTES {
                Some(TextCaret {
                    field_id: r.u32()?,
                    length: r.u32()?,
                    room: r.u32()?,
                    left: r.f32()?,
                    x: r.f32()?,
                    baseline: r.f32()?,
                    top: r.f32()?,
                    bottom: r.f32()?,
                    clip: r.rect()?,
                    color: r.u32()?,
                    caret_color: r.u32()?,
                    letter_spacing: r.f32()?,
                    alphabet_id: r.u64()?,
                    last_press: r.u64()?,
                })
            } else {
                None
            };
            Ok(ServerMessage::SceneFrame {
                frame_seq,
                ack_input_seq,
                viewport_w,
                viewport_h,
                dpr,
                clear_color,
                scroll_nodes,
                layers,
                text_caret,
            })
        }
        MSG_PAGE_META => {
            let url = r.str()?;
            let title = r.str()?;
            let cursor_raw = r.u8()?;
            let cursor = CursorKind::from_u8(cursor_raw)
                .ok_or(DecodeError::InvalidEnum("CursorKind", cursor_raw))?;
            let can_go_back = r.u8()? != 0;
            let can_go_forward = r.u8()? != 0;
            let is_loading = r.u8()? != 0;
            Ok(ServerMessage::PageMeta {
                url,
                title,
                cursor,
                can_go_back,
                can_go_forward,
                is_loading,
            })
        }
        MSG_CLIPBOARD_COPY => Ok(ServerMessage::ClipboardCopy { text: r.str()? }),
        MSG_TAB_LIST => {
            let active_tab_id = r.u32()?;
            let count = r.u16()? as usize;
            let mut tabs = Vec::with_capacity(count);
            for _ in 0..count {
                let tab_id = r.u32()?;
                let kind_raw = r.u8()?;
                tabs.push(TabInfo {
                    tab_id,
                    kind: TabKind::from_u8(kind_raw)
                        .ok_or(DecodeError::InvalidEnum("TabKind", kind_raw))?,
                    title: r.str()?,
                    url: r.str()?,
                    is_loading: r.u8()? != 0,
                    favicon_url: r.str()?,
                    extension_id: r.str()?,
                });
            }
            Ok(ServerMessage::TabList {
                active_tab_id,
                tabs,
            })
        }
        MSG_ACCESSIBILITY_TREE => {
            let tree_seq = r.u64()?;
            let focused_node_id = r.u32()?;
            let count = r.u32()? as usize;
            let mut nodes = Vec::with_capacity(count.min(16_384));
            for _ in 0..count {
                nodes.push(AxNode {
                    node_id: r.u32()?,
                    parent_id: r.u32()?,
                    backend_dom_node_id: r.u32()?,
                    role: r.str()?,
                    name: r.str()?,
                    description: r.str()?,
                    value: r.str()?,
                    bounds: r.opt_rect()?,
                    flags: r.u16()?,
                    heading_level: r.u8()?,
                    live: r.u8()?,
                    href: r.str()?,
                });
            }
            Ok(ServerMessage::AccessibilityTree {
                tree_seq,
                focused_node_id,
                nodes,
            })
        }
        MSG_AUDIO_CHUNK => {
            let stream_id = r.u32()?;
            let codec_raw = r.u8()?;
            let codec = AudioCodec::from_u8(codec_raw)
                .ok_or(DecodeError::InvalidEnum("AudioCodec", codec_raw))?;
            let sample_rate = r.u32()?;
            let channels = r.u8()?;
            let timestamp_us = r.u64()?;
            let len = r.u32()? as usize;
            let data = r.take(len)?.to_vec();
            let server_time_us = if r.remaining() >= 8 { r.u64()? } else { 0 };
            Ok(ServerMessage::AudioChunk {
                stream_id,
                codec,
                sample_rate,
                channels,
                timestamp_us,
                data,
                server_time_us,
            })
        }
        MSG_FIND_RESULT => Ok(ServerMessage::FindResult {
            active_match: r.u32()?,
            total_matches: r.u32()?,
        }),
        MSG_SELECT_POPUP => {
            let rect = r.rect()?;
            let selected_index = r.u32()? as i32;
            let count = r.u16()? as usize;
            let mut options = Vec::with_capacity(count);
            for _ in 0..count {
                options.push(SelectOptionItem {
                    index: r.u32()?,
                    label: r.str()?,
                    disabled: r.u8()? != 0,
                    group: r.str()?,
                });
            }
            Ok(ServerMessage::SelectPopup {
                rect,
                selected_index,
                options,
            })
        }
        MSG_FILE_CHOOSER_OPENED => Ok(ServerMessage::FileChooserOpened {
            backend_dom_node_id: r.u32()?,
            multiple: r.u8()? != 0,
        }),
        MSG_DOWNLOAD_READY => Ok(ServerMessage::DownloadReady {
            download_id: r.str()?,
            filename: r.str()?,
            size_bytes: r.u64()?,
        }),
        MSG_CURSOR_REGIONS => {
            let scroll_x = r.f32()?;
            let scroll_y = r.f32()?;
            let count = r.u16()? as usize;
            let mut regions = Vec::with_capacity(count.min(4096));
            for _ in 0..count {
                let rect = r.rect()?;
                let cursor_raw = r.u8()?;
                let cursor = CursorKind::from_u8(cursor_raw)
                    .ok_or(DecodeError::InvalidEnum("CursorKind", cursor_raw))?;
                let flags = r.u8()?;
                regions.push(CursorRegion {
                    rect,
                    cursor,
                    flags,
                });
            }
            Ok(ServerMessage::CursorRegions {
                scroll_x,
                scroll_y,
                regions,
            })
        }
        MSG_CONTEXT_MENU => Ok(ServerMessage::ContextMenu {
            x: r.f32()?,
            y: r.f32()?,
            link_url: r.str()?,
            selection_text: r.str()?,
            is_editable: r.u8()? != 0,
            can_go_back: r.u8()? != 0,
            can_go_forward: r.u8()? != 0,
        }),
        MSG_CONFIGURE_EXTERNAL_VIDEO => {
            let surface_id = r.u64()?;
            let config_seq = r.u32()?;
            let codec_raw = r.u8()?;
            let codec = TextureCodec::from_u8(codec_raw)
                .ok_or(DecodeError::InvalidEnum("TextureCodec", codec_raw))?;
            let coded_width = r.u32()?;
            let coded_height = r.u32()?;
            let visible_width = r.u32()?;
            let visible_height = r.u32()?;
            let codec_string = r.str()?;
            let desc_len = r.u32()? as usize;
            let description = r.take(desc_len)?.to_vec();
            Ok(ServerMessage::ConfigureExternalVideo {
                surface_id,
                config_seq,
                codec,
                coded_width,
                coded_height,
                visible_width,
                visible_height,
                codec_string,
                description,
            })
        }
        MSG_PRESENT_EXTERNAL_TEXTURE => {
            let surface_id = r.u64()?;
            let config_seq = r.u32()?;
            let timestamp_us = r.u64()?;
            let server_time_us = if r.remaining() >= 8 { r.u64()? } else { 0 };
            Ok(ServerMessage::PresentExternalTexture {
                surface_id,
                config_seq,
                timestamp_us,
                server_time_us,
            })
        }
        MSG_MULTIPLAYER_STATE => {
            let self_peer_id = r.u32()?;
            let max_seats = r.u8()?;
            let shared_viewport_w = r.f32()?;
            let shared_viewport_h = r.f32()?;
            let count = r.u16()? as usize;
            let mut peers = Vec::with_capacity(count.min(64));
            for _ in 0..count {
                let peer_id = r.u32()?;
                let seat = r.u8()?;
                let color = r.u32()?;
                let name = r.str()?;
                let tab_id = r.u32()?;
                let viewport_w = r.f32()?;
                let viewport_h = r.f32()?;
                let scroll_y = r.f32()?;
                let cursor_x = r.f32()?;
                let cursor_y = r.f32()?;
                let cursor_raw = r.u8()?;
                let cursor_kind = CursorKind::from_u8(cursor_raw).unwrap_or(CursorKind::Default);
                let buttons = r.u8()?;
                let flags = r.u8()?;
                let click_seq = r.u32()?;
                peers.push(MultiplayerPeer {
                    peer_id,
                    seat,
                    color,
                    name,
                    tab_id,
                    viewport_w,
                    viewport_h,
                    scroll_y,
                    cursor_x,
                    cursor_y,
                    cursor_kind,
                    buttons,
                    flags,
                    click_seq,
                });
            }
            Ok(ServerMessage::MultiplayerState {
                self_peer_id,
                max_seats,
                shared_viewport_w,
                shared_viewport_h,
                peers,
            })
        }
        MSG_DEFINE_ALPHABET => {
            let alphabet_id = r.u64()?;
            let font_id = r.u64()?;
            let size = r.f32()?;
            let count = r.u16()? as usize;
            let mut glyphs = Vec::with_capacity(r.checked_cap(count, 8)?);
            for _ in 0..count {
                glyphs.push(AlphabetGlyph {
                    character: r.u16()?,
                    glyph: r.u16()?,
                    advance: r.f32()?,
                });
            }
            Ok(ServerMessage::DefineAlphabet { alphabet_id, font_id, size, glyphs })
        }
        MSG_PAGE_WITHHELD => Ok(ServerMessage::PageWithheld {
            withheld: r.u8()? != 0,
        }),
        MSG_COLLAB_STATE => {
            let tab_id = r.u32()?;
            let len = r.u32()? as usize;
            if len > MAX_COLLAB_STATE_BYTES {
                return Err(DecodeError::InvalidEnum("CollabState", 0));
            }
            let bytes = r.take(len)?;
            let payload_json = std::str::from_utf8(bytes)?.to_owned();
            Ok(ServerMessage::CollabState {
                tab_id,
                payload_json,
            })
        }
        other => Err(DecodeError::UnknownMessageType(other)),
    }
}

/// Appends a monotonic `server_time_us` trailer to an encoded `AudioChunk` or
/// `PresentExternalTexture` envelope so viewers can lock video presentation to
/// the audio master clock. Uncompressed frames are extended in O(1); zstd
/// frames fall back to decode + re-encode.
pub fn stamp_media_server_time(frame: &[u8], server_time_us: u64) -> Vec<u8> {
    if server_time_us == 0 || frame.len() < 10 {
        return frame.to_vec();
    }
    let msg_type = frame[3];
    if msg_type != MSG_AUDIO_CHUNK && msg_type != MSG_PRESENT_EXTERNAL_TEXTURE {
        return frame.to_vec();
    }
    let flags = frame[4];
    if (flags & FLAG_ZSTD) == 0 {
        let payload_len = u32::from_le_bytes(frame[6..10].try_into().unwrap()) as usize;
        if frame.len() == 10 + payload_len {
            let mut out = Vec::with_capacity(frame.len() + 8);
            out.extend_from_slice(frame);
            out.extend_from_slice(&server_time_us.to_le_bytes());
            let new_len = (payload_len + 8) as u32;
            out[6..10].copy_from_slice(&new_len.to_le_bytes());
            return out;
        }
    }
    if let Ok(mut msg) = decode_server_message(frame) {
        match &mut msg {
            ServerMessage::AudioChunk { server_time_us: ts, .. }
            | ServerMessage::PresentExternalTexture { server_time_us: ts, .. } => {
                *ts = server_time_us;
                return encode_server_message(&msg);
            }
            _ => {}
        }
    }
    frame.to_vec()
}

/// Unwrap and (if needed) zstd-decompress a server frame envelope using the
/// thread-local reusable zstd context.
pub fn decode_server_envelope(
    frame: &[u8],
) -> Result<(u8, std::borrow::Cow<'_, [u8]>), DecodeError> {
    unwrap_envelope(frame, MAX_SERVER_DECOMPRESSED_BYTES)
}

/// Decode a batch of wire frames in parallel across warm worker threads when the
/// batch contains multiple large/compressed frames, preserving exact input order.
pub fn decode_server_messages_batch<T: AsRef<[u8]> + Sync>(
    frames: &[T],
) -> Result<Vec<ServerMessage>, DecodeError> {
    let total_bytes: usize = frames.iter().map(|f| f.as_ref().len()).sum();
    if frames.len() < 2 || total_bytes < 48 * 1024 {
        let mut out = Vec::with_capacity(frames.len());
        for f in frames {
            out.push(decode_server_message(f.as_ref())?);
        }
        return Ok(out);
    }

    // Partition into parallel work items for heavy frames (>= 16 KiB wire) while
    // decoding tiny frames inline on the calling thread.
    let heavy_count = frames.iter().filter(|f| f.as_ref().len() >= 16 * 1024).count();
    if heavy_count < 2 {
        let mut out = Vec::with_capacity(frames.len());
        for f in frames {
            out.push(decode_server_message(f.as_ref())?);
        }
        return Ok(out);
    }

    let mut slots: Vec<Option<Result<ServerMessage, DecodeError>>> =
        (0..frames.len()).map(|_| None).collect();

    // Dispatch heavy frames across a persistent worker pool so each worker keeps a
    // hot thread-local ZSTD_DCtx with zero thread-spawn overhead.
    static POOL: std::sync::OnceLock<DecodePool> = std::sync::OnceLock::new();
    let pool = POOL.get_or_init(DecodePool::new);

    let (done_tx, done_rx) = std::sync::mpsc::channel::<(usize, Result<ServerMessage, DecodeError>)>();
    let mut in_flight = 0usize;
    let mut heavy_seen = 0usize;

    for (idx, frame) in frames.iter().enumerate() {
        let slice = frame.as_ref();
        if slice.len() >= 16 * 1024 {
            heavy_seen += 1;
            // Keep the first heavy frame on the caller thread so we don't sit idle
            // while workers decode the remaining heavy frames concurrently.
            if heavy_seen == 1 {
                continue;
            }
            let ptr = slice.as_ptr() as usize;
            let len = slice.len();
            let tx = done_tx.clone();
            pool.submit(Box::new(move || {
                // SAFETY: `frames` stays alive and immutable until we collect all `in_flight` replies below.
                let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) };
                let _ = tx.send((idx, decode_server_message(bytes)));
            }));
            in_flight += 1;
        }
    }
    drop(done_tx);

    // Decode the first heavy frame + all lightweight frames on the calling thread in parallel with workers.
    let mut first_heavy = true;
    for (idx, frame) in frames.iter().enumerate() {
        let slice = frame.as_ref();
        if slice.len() >= 16 * 1024 {
            if first_heavy {
                first_heavy = false;
                slots[idx] = Some(decode_server_message(slice));
            }
        } else {
            slots[idx] = Some(decode_server_message(slice));
        }
    }

    for _ in 0..in_flight {
        let (idx, res) = done_rx.recv().expect("decode pool worker disconnected");
        slots[idx] = Some(res);
    }

    let mut out = Vec::with_capacity(frames.len());
    for slot in slots {
        out.push(slot.expect("missing decoded frame")?);
    }
    Ok(out)
}

struct DecodePool {
    tx: std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>,
}

impl DecodePool {
    fn new() -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let rx = std::sync::Arc::new(std::sync::Mutex::new(rx));
        let workers = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 6))
            .unwrap_or(4);
        for i in 0..workers {
            let rx = std::sync::Arc::clone(&rx);
            let _ = std::thread::Builder::new()
                .name(format!("bvs-decode-{i}"))
                .spawn(move || {
                    loop {
                        let job = {
                            let guard = rx.lock().unwrap();
                            guard.recv()
                        };
                        match job {
                            Ok(f) => f(),
                            Err(_) => break,
                        }
                    }
                });
        }
        Self { tx }
    }

    fn submit(&self, job: Box<dyn FnOnce() + Send>) {
        let _ = self.tx.send(job);
    }
}

/// Borrowed paint metadata for zero-allocation DisplayList streaming.
#[derive(Debug)]
pub struct BorrowedPaint<'a> {
    pub color: u32,
    pub stroke: bool,
    pub stroke_width: f32,
    pub antialias: bool,
    pub blend_mode: BlendMode,
    pub shader: Option<PaintShader>,
    pub blur_sigma: Option<f32>,
    pub dash: Option<(f32, &'a [u8])>,
}

/// Borrowed PaintOp for zero-allocation direct wire-to-SkPicture compilation.
#[derive(Debug)]
pub enum BorrowedPaintOp<'a> {
    Save,
    Restore,
    SaveLayer {
        bounds: Option<Rect>,
        alpha: u8,
        blend_mode: BlendMode,
        blur_sigma: f32,
    },
    Translate { dx: f32, dy: f32 },
    Scale { sx: f32, sy: f32 },
    ConcatMatrix { matrix: Matrix2d },
    ClipRect { rect: Rect, antialias: bool, difference: bool },
    ClipRRect { rect: Rect, rx: f32, ry: f32, antialias: bool, difference: bool },
    ClipPath { verbs: &'a [u8], points_le: &'a [u8], antialias: bool, difference: bool, even_odd: bool, inverse: bool },
    DrawRect { rect: Rect, paint: BorrowedPaint<'a> },
    DrawRRect { rect: Rect, rx: f32, ry: f32, paint: BorrowedPaint<'a> },
    DrawDRRect {
        outer: Rect, outer_rx: f32, outer_ry: f32,
        inner: Rect, inner_rx: f32, inner_ry: f32,
        paint: BorrowedPaint<'a>,
    },
    DrawOval { rect: Rect, paint: BorrowedPaint<'a> },
    DrawCircle { cx: f32, cy: f32, radius: f32, paint: BorrowedPaint<'a> },
    DrawLine { x0: f32, y0: f32, x1: f32, y1: f32, paint: BorrowedPaint<'a> },
    DrawPath { verbs: &'a [u8], points_le: &'a [u8], even_odd: bool, inverse: bool, paint: BorrowedPaint<'a> },
    DrawImageRect { image_id: u64, src: Rect, dst: Rect, sampling: u8, alpha: u8 },
    DrawGlyphs {
        font_id: u64,
        size: f32,
        origin_x: f32,
        origin_y: f32,
        paint: BorrowedPaint<'a>,
        glyphs_le: &'a [u8],
        positions_le: &'a [u8],
        count: usize,
    },
    DrawText {
        font_id: u64,
        size: f32,
        x: f32,
        y: f32,
        paint: BorrowedPaint<'a>,
        text: &'a str,
    },
}

impl<'a> Reader<'a> {
    #[inline(always)]
    fn borrowed_paint(&mut self) -> Result<BorrowedPaint<'a>, DecodeError> {
        let flags = self.u8()?;
        let color = self.u32()?;
        let stroke = (flags & PAINT_FLAG_STROKE) != 0;
        let antialias = (flags & PAINT_FLAG_ANTIALIAS) != 0;
        let stroke_width = if stroke { self.f32()? } else { 0.0 };
        let bm_raw = self.u8()?;
        let blend_mode =
            BlendMode::from_u8(bm_raw).ok_or(DecodeError::InvalidEnum("BlendMode", bm_raw))?;
        let shader = if (flags & PAINT_FLAG_SHADER) != 0 {
            let kind = self.u8()?;
            match kind {
                SHADER_LINEAR => {
                    let x0 = self.f32()?;
                    let y0 = self.f32()?;
                    let x1 = self.f32()?;
                    let y1 = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Linear(LinearGradient {
                        x0, y0, x1, y1, tile_mode, matrix, colors, positions,
                    }))
                }
                SHADER_RADIAL => {
                    let cx = self.f32()?;
                    let cy = self.f32()?;
                    let radius = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Radial(RadialGradient {
                        cx, cy, radius, tile_mode, matrix, colors, positions,
                    }))
                }
                SHADER_CONICAL => {
                    let start_x = self.f32()?;
                    let start_y = self.f32()?;
                    let start_r = self.f32()?;
                    let end_x = self.f32()?;
                    let end_y = self.f32()?;
                    let end_r = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Conical(ConicalGradient {
                        start_x, start_y, start_r, end_x, end_y, end_r,
                        tile_mode, matrix, colors, positions,
                    }))
                }
                SHADER_SWEEP => {
                    let cx = self.f32()?;
                    let cy = self.f32()?;
                    let start_angle = self.f32()?;
                    let end_angle = self.f32()?;
                    let (tile_mode, matrix, colors, positions) = self.read_gradient_stops()?;
                    Some(PaintShader::Sweep(SweepGradient {
                        cx, cy, start_angle, end_angle, tile_mode, matrix, colors, positions,
                    }))
                }
                SHADER_IMAGE => {
                    let image_id = self.u64()?;
                    let tmx_raw = self.u8()?;
                    let tmy_raw = self.u8()?;
                    let tmx = TileMode::from_u8(tmx_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmx_raw))?;
                    let tmy = TileMode::from_u8(tmy_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmy_raw))?;
                    let matrix = self.matrix()?;
                    Some(PaintShader::Image { image_id, tmx, tmy, matrix })
                }
                SHADER_PICTURE => {
                    let display_list_id = self.u64()?;
                    let tile = self.rect()?;
                    let tmx_raw = self.u8()?;
                    let tmy_raw = self.u8()?;
                    let tmx = TileMode::from_u8(tmx_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmx_raw))?;
                    let tmy = TileMode::from_u8(tmy_raw)
                        .ok_or(DecodeError::InvalidEnum("TileMode", tmy_raw))?;
                    let matrix = self.matrix()?;
                    Some(PaintShader::Picture { display_list_id, tile, tmx, tmy, matrix })
                }
                other => return Err(DecodeError::InvalidEnum("PaintShader", other)),
            }
        } else {
            None
        };
        let blur_sigma = if (flags & PAINT_FLAG_BLUR) != 0 {
            Some(self.f32()?)
        } else {
            None
        };
        let dash = if (flags & PAINT_FLAG_DASH) != 0 {
            let phase = self.f32()?;
            let n = self.u8()? as usize;
            let bytes = self.take(n * 4)?;
            Some((phase, bytes))
        } else {
            None
        };
        Ok(BorrowedPaint {
            color,
            stroke,
            stroke_width,
            antialias,
            blend_mode,
            shader,
            blur_sigma,
            dash,
        })
    }

    #[inline(always)]
    fn borrowed_paint_op(&mut self) -> Result<BorrowedPaintOp<'a>, DecodeError> {
        let op = self.u8()?;
        match op {
            OP_SAVE => Ok(BorrowedPaintOp::Save),
            OP_RESTORE => Ok(BorrowedPaintOp::Restore),
            OP_SAVE_LAYER => {
                let bounds = self.opt_rect()?;
                let alpha = self.u8()?;
                let bm_raw = self.u8()?;
                let blend_mode = BlendMode::from_u8(bm_raw)
                    .ok_or(DecodeError::InvalidEnum("BlendMode", bm_raw))?;
                let blur_sigma = self.f32()?;
                Ok(BorrowedPaintOp::SaveLayer { bounds, alpha, blend_mode, blur_sigma })
            }
            OP_TRANSLATE => Ok(BorrowedPaintOp::Translate { dx: self.f32()?, dy: self.f32()? }),
            OP_SCALE => Ok(BorrowedPaintOp::Scale { sx: self.f32()?, sy: self.f32()? }),
            OP_CONCAT_MATRIX => Ok(BorrowedPaintOp::ConcatMatrix { matrix: self.matrix()? }),
            OP_CLIP_RECT => {
                let rect = self.rect()?;
                let flags = self.u8()?;
                Ok(BorrowedPaintOp::ClipRect {
                    rect,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                })
            }
            OP_CLIP_RRECT => {
                let rect = self.rect()?;
                let rx = self.f32()?;
                let ry = self.f32()?;
                let flags = self.u8()?;
                Ok(BorrowedPaintOp::ClipRRect {
                    rect,
                    rx,
                    ry,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                })
            }
            OP_CLIP_PATH => {
                let v_len = self.u32()? as usize;
                let verbs = self.take(v_len)?;
                let p_len = self.u32()? as usize;
                let points_le = self.take(p_len.checked_mul(4).ok_or(DecodeError::UnexpectedEof)?)?;
                let flags = self.u8()?;
                Ok(BorrowedPaintOp::ClipPath {
                    verbs,
                    points_le,
                    antialias: (flags & 1) != 0,
                    difference: (flags & 2) != 0,
                    even_odd: (flags & 4) != 0,
                    inverse: (flags & 8) != 0,
                })
            }
            OP_DRAW_RECT => Ok(BorrowedPaintOp::DrawRect {
                rect: self.rect()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_RRECT => Ok(BorrowedPaintOp::DrawRRect {
                rect: self.rect()?,
                rx: self.f32()?,
                ry: self.f32()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_DRRECT => Ok(BorrowedPaintOp::DrawDRRect {
                outer: self.rect()?,
                outer_rx: self.f32()?,
                outer_ry: self.f32()?,
                inner: self.rect()?,
                inner_rx: self.f32()?,
                inner_ry: self.f32()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_OVAL => Ok(BorrowedPaintOp::DrawOval {
                rect: self.rect()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_CIRCLE => Ok(BorrowedPaintOp::DrawCircle {
                cx: self.f32()?,
                cy: self.f32()?,
                radius: self.f32()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_LINE => Ok(BorrowedPaintOp::DrawLine {
                x0: self.f32()?,
                y0: self.f32()?,
                x1: self.f32()?,
                y1: self.f32()?,
                paint: self.borrowed_paint()?,
            }),
            OP_DRAW_PATH => {
                let v_len = self.u32()? as usize;
                let verbs = self.take(v_len)?;
                let p_len = self.u32()? as usize;
                let points_le = self.take(p_len.checked_mul(4).ok_or(DecodeError::UnexpectedEof)?)?;
                let path_flags = self.u8()?;
                let paint = self.borrowed_paint()?;
                Ok(BorrowedPaintOp::DrawPath {
                    verbs,
                    points_le,
                    even_odd: (path_flags & 1) != 0,
                    inverse: (path_flags & 2) != 0,
                    paint,
                })
            }
            OP_DRAW_IMAGE_RECT => Ok(BorrowedPaintOp::DrawImageRect {
                image_id: self.u64()?,
                src: self.rect()?,
                dst: self.rect()?,
                sampling: self.u8()?,
                alpha: self.u8()?,
            }),
            OP_DRAW_GLYPHS => {
                let font_id = self.u64()?;
                let size = self.f32()?;
                let origin_x = self.f32()?;
                let origin_y = self.f32()?;
                let paint = self.borrowed_paint()?;
                let count = self.u16()? as usize;
                let glyphs_le = self.take(count.checked_mul(2).ok_or(DecodeError::UnexpectedEof)?)?;
                let positions_le =
                    self.take(count.checked_mul(8).ok_or(DecodeError::UnexpectedEof)?)?;
                Ok(BorrowedPaintOp::DrawGlyphs {
                    font_id,
                    size,
                    origin_x,
                    origin_y,
                    paint,
                    glyphs_le,
                    positions_le,
                    count,
                })
            }
            OP_DRAW_TEXT => Ok(BorrowedPaintOp::DrawText {
                font_id: self.u64()?,
                size: self.f32()?,
                x: self.f32()?,
                y: self.f32()?,
                paint: self.borrowed_paint()?,
                text: self.str_ref()?,
            }),
            other => Err(DecodeError::UnknownOpcode(other)),
        }
    }
}

/// Stream a `MSG_DEFINE_DISPLAY_LIST` payload directly without allocating `Vec<PaintOp>` or `String`s.
/// Calls `on_header(display_list_id, bounds, op_count)` once, then `on_op(op)` for each op.
pub fn visit_display_list_payload<'a, FH, FO>(
    payload: &'a [u8],
    on_header: FH,
    mut on_op: FO,
) -> Result<(u64, Rect, &'a [u8], usize), DecodeError>
where
    FH: FnOnce(u64, Rect, usize),
    FO: FnMut(BorrowedPaintOp<'a>),
{
    let mut r = Reader::new(payload);
    let display_list_id = r.u64()?;
    let bounds = r.rect()?;
    let op_count = r.u32()? as usize;
    let ops_len = r.u32()? as usize;
    let ops_slice = r.take(ops_len)?;
    on_header(display_list_id, bounds, op_count);
    let mut ops_r = Reader::new(ops_slice);
    for _ in 0..op_count {
        let op = ops_r.borrowed_paint_op()?;
        on_op(op);
    }
    Ok((display_list_id, bounds, ops_slice, op_count))
}

/// Materialize owned `Vec<PaintOp>` from a previously validated `ops_slice` (only needed on missing-dep fallback).
pub fn decode_ops_slice(ops_slice: &[u8], op_count: usize) -> Result<Vec<PaintOp>, DecodeError> {
    let mut ops_r = Reader::new(ops_slice);
    let mut ops = Vec::with_capacity(ops_r.checked_cap(op_count, 1)?);
    for _ in 0..op_count {
        ops.push(ops_r.paint_op()?);
    }
    Ok(ops)
}

pub fn encode_client_message(msg: &ClientMessage) -> Vec<u8> {
    let mut w = Writer::new(64);
    let msg_type = match msg {
        ClientMessage::ClientHello {
            viewport_w,
            viewport_h,
            dpr,
            client_name,
        } => {
            w.f32(*viewport_w);
            w.f32(*viewport_h);
            w.f32(*dpr);
            w.str(client_name);
            MSG_CLIENT_HELLO
        }
        ClientMessage::ViewportResize {
            viewport_w,
            viewport_h,
            dpr,
        } => {
            w.f32(*viewport_w);
            w.f32(*viewport_h);
            w.f32(*dpr);
            MSG_VIEWPORT_RESIZE
        }
        ClientMessage::Navigate { url } => {
            w.str(url);
            MSG_NAVIGATE
        }
        ClientMessage::PointerEvent {
            seq,
            kind,
            button,
            x,
            y,
            modifiers,
        } => {
            w.u64(*seq);
            w.u8(*kind as u8);
            w.u8(*button);
            w.f32(*x);
            w.f32(*y);
            w.u8(*modifiers);
            MSG_POINTER_EVENT
        }
        ClientMessage::ScrollEvent {
            seq,
            scroll_id,
            x,
            y,
            delta_x,
            delta_y,
            predicted_x,
            predicted_y,
        } => {
            w.u64(*seq);
            w.u32(*scroll_id);
            w.f32(*x);
            w.f32(*y);
            w.f32(*delta_x);
            w.f32(*delta_y);
            w.f32(*predicted_x);
            w.f32(*predicted_y);
            MSG_SCROLL_EVENT
        }
        ClientMessage::KeyEvent {
            seq,
            kind,
            modifiers,
            code,
            key,
            text,
        } => {
            w.u64(*seq);
            w.u8(*kind as u8);
            w.u8(*modifiers);
            w.str(code);
            w.str(key);
            w.str(text);
            MSG_KEY_EVENT
        }
        ClientMessage::NavAction { action } => {
            w.u8(*action as u8);
            MSG_NAV_ACTION
        }
        ClientMessage::ClipboardPaste { text } => {
            w.str(text);
            MSG_CLIPBOARD_PASTE
        }
        ClientMessage::TabCreate { url } => {
            w.str(url);
            MSG_TAB_CREATE
        }
        ClientMessage::TabSelect { tab_id } => {
            w.u32(*tab_id);
            MSG_TAB_SELECT
        }
        ClientMessage::TabClose { tab_id } => {
            w.u32(*tab_id);
            MSG_TAB_CLOSE
        }
        ClientMessage::A11yAction {
            backend_dom_node_id,
            action,
            value,
        } => {
            w.u32(*backend_dom_node_id);
            w.u8(*action as u8);
            w.str(value);
            MSG_A11Y_ACTION
        }
        ClientMessage::FindInPage {
            query,
            forward,
            next,
        } => {
            w.str(query);
            w.u8(u8::from(*forward));
            w.u8(u8::from(*next));
            MSG_FIND_IN_PAGE
        }
        ClientMessage::SelectOption { index } => {
            w.u32(*index as u32);
            MSG_SELECT_OPTION
        }
        ClientMessage::ContextMenuRequest { x, y } => {
            w.f32(*x);
            w.f32(*y);
            MSG_CONTEXT_MENU_REQ
        }
        ClientMessage::MediaFeedback {
            last_mile_kbps,
            supported_codecs,
            request_keyframe_surface_id,
        } => {
            w.u32(*last_mile_kbps);
            w.u8(*supported_codecs);
            w.u64(*request_keyframe_surface_id);
            MSG_MEDIA_FEEDBACK
        }
        ClientMessage::PresenceUpdate {
            name,
            cursor_visible,
        } => {
            w.str(name);
            w.u8(*cursor_visible);
            MSG_PRESENCE_UPDATE
        }
        ClientMessage::MultiplayerScroll { scroll_y } => {
            w.f32(*scroll_y);
            MSG_MULTIPLAYER_SCROLL
        }
        ClientMessage::CollabAction { payload_json } => {
            let bytes = payload_json.as_bytes();
            let len = u32::try_from(bytes.len()).expect("CollabAction exceeds u32::MAX bytes");
            w.u32(len);
            w.bytes(bytes);
            MSG_COLLAB_ACTION
        }
    };
    Writer::wrap_envelope(msg_type, &w.buf)
}

pub fn decode_client_message(frame: &[u8]) -> Result<ClientMessage, DecodeError> {
    let (msg_type, payload) = unwrap_envelope(frame, MAX_CLIENT_DECOMPRESSED_BYTES)?;
    let mut r = Reader::new(&payload);
    match msg_type {
        MSG_CLIENT_HELLO => Ok(ClientMessage::ClientHello {
            viewport_w: r.f32()?,
            viewport_h: r.f32()?,
            dpr: r.f32()?,
            client_name: r.str()?,
        }),
        MSG_VIEWPORT_RESIZE => Ok(ClientMessage::ViewportResize {
            viewport_w: r.f32()?,
            viewport_h: r.f32()?,
            dpr: r.f32()?,
        }),
        MSG_NAVIGATE => Ok(ClientMessage::Navigate { url: r.str()? }),
        MSG_POINTER_EVENT => {
            let seq = r.u64()?;
            let kind_raw = r.u8()?;
            let kind = PointerKind::from_u8(kind_raw)
                .ok_or(DecodeError::InvalidEnum("PointerKind", kind_raw))?;
            Ok(ClientMessage::PointerEvent {
                seq,
                kind,
                button: r.u8()?,
                x: r.f32()?,
                y: r.f32()?,
                modifiers: r.u8()?,
            })
        }
        MSG_SCROLL_EVENT => Ok(ClientMessage::ScrollEvent {
            seq: r.u64()?,
            scroll_id: r.u32()?,
            x: r.f32()?,
            y: r.f32()?,
            delta_x: r.f32()?,
            delta_y: r.f32()?,
            predicted_x: r.f32()?,
            predicted_y: r.f32()?,
        }),
        MSG_KEY_EVENT => {
            let seq = r.u64()?;
            let kind_raw = r.u8()?;
            let kind =
                KeyKind::from_u8(kind_raw).ok_or(DecodeError::InvalidEnum("KeyKind", kind_raw))?;
            Ok(ClientMessage::KeyEvent {
                seq,
                kind,
                modifiers: r.u8()?,
                code: r.str()?,
                key: r.str()?,
                text: r.str()?,
            })
        }
        MSG_NAV_ACTION => {
            let raw = r.u8()?;
            let action = NavActionKind::from_u8(raw)
                .ok_or(DecodeError::InvalidEnum("NavActionKind", raw))?;
            Ok(ClientMessage::NavAction { action })
        }
        MSG_CLIPBOARD_PASTE => Ok(ClientMessage::ClipboardPaste { text: r.str()? }),
        MSG_TAB_CREATE => Ok(ClientMessage::TabCreate { url: r.str()? }),
        MSG_TAB_SELECT => Ok(ClientMessage::TabSelect { tab_id: r.u32()? }),
        MSG_TAB_CLOSE => Ok(ClientMessage::TabClose { tab_id: r.u32()? }),
        MSG_A11Y_ACTION => {
            let backend_dom_node_id = r.u32()?;
            let raw = r.u8()?;
            let action = A11yActionKind::from_u8(raw)
                .ok_or(DecodeError::InvalidEnum("A11yActionKind", raw))?;
            let value = r.str()?;
            Ok(ClientMessage::A11yAction {
                backend_dom_node_id,
                action,
                value,
            })
        }
        MSG_FIND_IN_PAGE => Ok(ClientMessage::FindInPage {
            query: r.str()?,
            forward: r.u8()? != 0,
            next: r.u8()? != 0,
        }),
        MSG_SELECT_OPTION => Ok(ClientMessage::SelectOption {
            index: r.u32()? as i32,
        }),
        MSG_CONTEXT_MENU_REQ => Ok(ClientMessage::ContextMenuRequest {
            x: r.f32()?,
            y: r.f32()?,
        }),
        MSG_MEDIA_FEEDBACK => Ok(ClientMessage::MediaFeedback {
            last_mile_kbps: r.u32()?,
            supported_codecs: r.u8()?,
            request_keyframe_surface_id: r.u64()?,
        }),
        MSG_PRESENCE_UPDATE => Ok(ClientMessage::PresenceUpdate {
            name: r.str()?,
            cursor_visible: r.u8()?,
        }),
        MSG_MULTIPLAYER_SCROLL => Ok(ClientMessage::MultiplayerScroll {
            scroll_y: r.f32()?,
        }),
        MSG_COLLAB_ACTION => {
            let len = r.u32()? as usize;
            if len > MAX_COLLAB_ACTION_BYTES {
                return Err(DecodeError::InvalidEnum("CollabAction", 0));
            }
            let bytes = r.take(len)?;
            let payload_json = std::str::from_utf8(bytes)?.to_owned();
            Ok(ClientMessage::CollabAction { payload_json })
        }
        other => Err(DecodeError::UnknownMessageType(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_display_list_and_scene() {
        let dl = ServerMessage::DefineDisplayList {
            display_list_id: 0xDEAD_BEEF,
            bounds: Rect::xywh(0.0, 0.0, 1280.0, 2400.0),
            ops: vec![
                PaintOp::Save,
                PaintOp::ClipRRect {
                    rect: Rect::xywh(16.0, 16.0, 400.0, 200.0),
                    rx: 12.0,
                    ry: 12.0,
                    antialias: true,
                    difference: false,
                },
                PaintOp::DrawRRect {
                    rect: Rect::xywh(16.0, 16.0, 400.0, 200.0),
                    rx: 12.0,
                    ry: 12.0,
                    paint: Paint::fill(0xFF1E_293B).with_linear_gradient(LinearGradient {
                        x0: 16.0,
                        y0: 16.0,
                        x1: 416.0,
                        y1: 216.0,
                        tile_mode: TileMode::Clamp,
                        matrix: IDENTITY_MATRIX,
                        colors: vec![0xFF0F_172A, 0xFF1D_4ED8],
                        positions: vec![0.0, 1.0],
                    }),
                },
                PaintOp::DrawPath {
                    verbs: vec![PathVerb::Move, PathVerb::Line, PathVerb::Cubic, PathVerb::Close],
                    points: vec![0.0, 0.0, 10.0, 20.0, 30.0, 40.0, 50.0, 60.0, 70.0, 80.0],
                    even_odd: true,
                    inverse: false,
                    paint: Paint::stroke(0xFF38_BDF8, 2.5),
                },
                PaintOp::DrawGlyphs {
                    font_id: 42,
                    size: 16.0,
                    origin_x: 32.0,
                    origin_y: 64.0,
                    paint: Paint::fill(0xFFFF_FFFF),
                    glyphs: vec![36, 72, 79],
                    positions: vec![0.0, 0.0, 10.5, 0.0, 21.0, 0.0],
                },
                PaintOp::DrawText {
                    font_id: 42,
                    size: 18.0,
                    x: 32.0,
                    y: 100.0,
                    paint: Paint::fill(0xFFE2_E8F0),
                    text: "hello browsish".into(),
                },
                PaintOp::Restore,
            ],
        };
        let encoded = encode_server_message(&dl);
        let decoded = decode_server_message(&encoded).unwrap();
        assert_eq!(dl, decoded);

        let scene = ServerMessage::SceneFrame {
            frame_seq: 7,
            ack_input_seq: 3,
            viewport_w: 1440.0,
            viewport_h: 900.0,
            dpr: 2.0,
            clear_color: 0xFF0B_1020,
            scroll_nodes: vec![ScrollNode {
                scroll_id: 1,
                parent_scroll_id: 0,
                viewport_rect: Rect::xywh(0.0, 64.0, 1440.0, 836.0),
                content_w: 1440.0,
                content_h: 4800.0,
                scroll_x: 0.0,
                scroll_y: 320.5,
                input: None,
            }],
            layers: vec![LayerQuad {
                layer_id: 10,
                scroll_id: 1,
                clip_scroll_id: 1,
                opacity: 1.0,
                transform: IDENTITY_MATRIX,
                clip_rect: None,
                kind: LayerQuadKind::DisplayList {
                    display_list_id: 0xDEAD_BEEF,
                },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: Some(StickyConstraint {
                    scroll_id: 1,
                    start_x: 0.0,
                    end_x: 0.0,
                    start_y: 120.0,
                    end_y: 2400.0,
                }),
            }],
            text_caret: None,
        };
        let encoded_scene = encode_server_message(&scene);
        let decoded_scene = decode_server_message(&encoded_scene).unwrap();
        assert_eq!(scene, decoded_scene);
    }

    /// A scene of two scroll nodes, the document and a carousel in it, with or without what the
    /// browser says of how they take wheel input, and with or without a sticky layer.
    fn scene_with_scrollers(input: bool, sticky: bool) -> ServerMessage {
        let page = ScrollInput {
            user_scrollable_x: false,
            user_scrollable_y: true,
            inner_viewport: false,
            outer_viewport: true,
            overscroll_x: OverscrollBehavior::Auto,
            overscroll_y: OverscrollBehavior::None,
        };
        let row = ScrollInput {
            user_scrollable_x: true,
            user_scrollable_y: false,
            inner_viewport: false,
            outer_viewport: false,
            overscroll_x: OverscrollBehavior::Contain,
            overscroll_y: OverscrollBehavior::Auto,
        };
        let node = |scroll_id, parent_scroll_id, input| ScrollNode {
            scroll_id,
            parent_scroll_id,
            viewport_rect: Rect::xywh(0.0, 0.0, 430.0, 775.0),
            content_w: 9000.0,
            content_h: 3964.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            input,
        };
        ServerMessage::SceneFrame {
            frame_seq: 1,
            ack_input_seq: 0,
            viewport_w: 430.0,
            viewport_h: 775.0,
            dpr: 3.0,
            clear_color: 0xFFFF_FFFF,
            scroll_nodes: vec![
                node(1, 0, input.then_some(page)),
                node(2, 1, input.then_some(row)),
            ],
            layers: vec![LayerQuad {
                layer_id: 1,
                scroll_id: 1,
                clip_scroll_id: 1,
                opacity: 1.0,
                transform: IDENTITY_MATRIX,
                clip_rect: None,
                kind: LayerQuadKind::DisplayList { display_list_id: 1 },
                blend_mode: BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: sticky.then_some(StickyConstraint {
                    scroll_id: 1,
                    start_x: 0.0,
                    end_x: 0.0,
                    start_y: 10.0,
                    end_y: 20.0,
                }),
            }],
            text_caret: None,
        }
    }

    #[test]
    fn scroll_input_rides_in_its_own_trailing_table() {
        for (input, sticky) in [(true, false), (true, true), (false, true), (false, false)] {
            let scene = scene_with_scrollers(input, sticky);
            let decoded = decode_server_message(&encode_server_message(&scene)).unwrap();
            assert_eq!(decoded, scene, "input {input}, sticky {sticky}");
        }
        for bits in 0..=u8::MAX {
            if (bits >> 4) & 3 != 3 && bits >> 6 != 3 {
                assert_eq!(ScrollInput::from_bits(bits).to_bits(), bits);
            }
        }
    }

    #[test]
    fn decoders_that_stop_at_the_sticky_table_still_read_a_scene_with_scroll_input() {
        // A decoder from before the scroll input table reads the sticky table (here empty) and
        // ignores what follows: cut the frame there and it must still decode, input unknown.
        let with = encode_server_message(&scene_with_scrollers(true, false));
        let table = 2 + 2; // the scroll input table: count, then one byte per node
        let mut cut = with[..with.len() - table].to_vec();
        let payload = (cut.len() - 10) as u32;
        cut[6..10].copy_from_slice(&payload.to_le_bytes());
        let ServerMessage::SceneFrame { scroll_nodes, .. } = decode_server_message(&cut).unwrap()
        else {
            panic!("expected a SceneFrame");
        };
        assert!(scroll_nodes.iter().all(|n| n.input.is_none()));
    }

    fn with_text_caret(scene: ServerMessage) -> ServerMessage {
        let ServerMessage::SceneFrame {
            frame_seq,
            ack_input_seq,
            viewport_w,
            viewport_h,
            dpr,
            clear_color,
            scroll_nodes,
            layers,
            text_caret: _,
        } = scene
        else {
            panic!("expected a SceneFrame");
        };
        ServerMessage::SceneFrame {
            frame_seq,
            ack_input_seq,
            viewport_w,
            viewport_h,
            dpr,
            clear_color,
            scroll_nodes,
            layers,
            text_caret: Some(TextCaret {
                field_id: 3,
                length: 12,
                room: 8,
                left: 20.5,
                x: 96.5,
                baseline: 41.0,
                top: 28.0,
                bottom: 44.0,
                clip: Rect::xywh(20.0, 24.0, 280.0, 24.0),
                color: 0xFF11_2233,
                caret_color: 0,
                letter_spacing: 0.25,
                alphabet_id: 0xF000_0001_0000_0002,
                last_press: 41,
            }),
        }
    }

    #[test]
    fn a_text_caret_follows_the_other_trailing_tables() {
        for (input, sticky) in [(true, false), (true, true), (false, true), (false, false)] {
            let scene = with_text_caret(scene_with_scrollers(input, sticky));
            let encoded = encode_server_message(&scene);
            assert_eq!(decode_server_message(&encoded).unwrap(), scene, "input {input}, sticky {sticky}");

            // One from before the caret stops at the tables it knows.
            let (msg_type, payload) = decode_server_envelope(&encoded).unwrap();
            let cut = &payload[..payload.len() - TEXT_CARET_BYTES];
            let cut = write_envelope(msg_type, 0, 0, cut);
            assert_eq!(decode_server_message(&cut).unwrap(), scene_with_scrollers(input, sticky));
        }
    }

    #[test]
    fn roundtrip_an_alphabet() {
        let alphabet = ServerMessage::DefineAlphabet {
            alphabet_id: 0xF000_0001_0000_0002,
            font_id: 9,
            size: 13.333,
            glyphs: vec![
                AlphabetGlyph { character: u16::from(b' '), glyph: 1, advance: 3.7 },
                AlphabetGlyph { character: u16::from(b'a'), glyph: 2, advance: 7.4 },
            ],
        };
        assert_eq!(decode_server_message(&encode_server_message(&alphabet)).unwrap(), alphabet);
    }

    #[test]
    fn roundtrip_client_messages() {
        let msgs = vec![
            ClientMessage::ClientHello {
                viewport_w: 1280.0,
                viewport_h: 800.0,
                dpr: 2.0,
                client_name: "browsish-web".into(),
            },
            ClientMessage::ScrollEvent {
                seq: 99,
                scroll_id: 1,
                x: 400.0,
                y: 300.0,
                delta_x: 0.0,
                delta_y: 42.5,
                predicted_x: 0.0,
                predicted_y: 142.5,
            },
            ClientMessage::KeyEvent {
                seq: 100,
                kind: KeyKind::Down,
                modifiers: 0b0100,
                code: "KeyK".into(),
                key: "k".into(),
                text: "k".into(),
            },
            ClientMessage::ClipboardPaste {
                text: "hello clipboard".into(),
            },
            ClientMessage::TabCreate {
                url: "https://example.com".into(),
            },
            ClientMessage::TabSelect { tab_id: 2 },
            ClientMessage::TabClose { tab_id: 2 },
            ClientMessage::A11yAction {
                backend_dom_node_id: 42,
                action: A11yActionKind::SetValue,
                value: "hello screen reader".into(),
            },
        ];
        for m in msgs {
            let bytes = encode_client_message(&m);
            let out = decode_client_message(&bytes).unwrap();
            assert_eq!(m, out);
        }
        let copy = ServerMessage::ClipboardCopy {
            text: "copied text".into(),
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&copy)).unwrap(),
            copy
        );
        let tab_list = ServerMessage::TabList {
            active_tab_id: 2,
            tabs: vec![
                TabInfo {
                    tab_id: 1,
                    kind: TabKind::Tab,
                    title: "One".into(),
                    url: "https://one.test".into(),
                    is_loading: false,
                    favicon_url: "data:image/png;base64,AA==".into(),
                    extension_id: String::new(),
                },
                TabInfo {
                    tab_id: 2,
                    kind: TabKind::ExtensionPopup,
                    title: "Two".into(),
                    url: "https://two.test".into(),
                    is_loading: true,
                    favicon_url: String::new(),
                    extension_id: "hmaofbgpjonamenppkpekefbacnbpmll".into(),
                },
            ],
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&tab_list)).unwrap(),
            tab_list
        );
        let ax_tree = ServerMessage::AccessibilityTree {
            tree_seq: 11,
            focused_node_id: 2,
            nodes: vec![
                AxNode {
                    node_id: 1,
                    parent_id: 0,
                    backend_dom_node_id: 10,
                    role: "RootWebArea".into(),
                    name: "Accessible Demo".into(),
                    description: String::new(),
                    value: String::new(),
                    bounds: Some(Rect::xywh(0.0, 0.0, 1280.0, 800.0)),
                    flags: 0,
                    heading_level: 0,
                    live: 0,
                    href: String::new(),
                },
                AxNode {
                    node_id: 2,
                    parent_id: 1,
                    backend_dom_node_id: 15,
                    role: "button".into(),
                    name: "Submit Form".into(),
                    description: "Saves changes".into(),
                    value: String::new(),
                    bounds: Some(Rect::xywh(24.0, 120.0, 140.0, 36.0)),
                    flags: AX_FLAG_FOCUSABLE | AX_FLAG_FOCUSED,
                    heading_level: 0,
                    live: 0,
                    href: String::new(),
                },
            ],
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&ax_tree)).unwrap(),
            ax_tree
        );
        let tex = ServerMessage::UpdateExternalTexture {
            surface_id: 0xE000_0000_0000_0005,
            codec: TextureCodec::H264,
            width: 320,
            height: 180,
            timestamp_us: 33_333,
            is_keyframe: true,
            data: vec![0, 0, 0, 1, 0x67, 0x42],
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&tex)).unwrap(),
            tex
        );
        let audio = ServerMessage::AudioChunk {
            stream_id: 1,
            codec: AudioCodec::Opus,
            sample_rate: 48_000,
            channels: 2,
            timestamp_us: 20_000,
            data: vec![0xFC, 0x01, 0x02, 0x03],
            server_time_us: 987_654,
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&audio)).unwrap(),
            audio
        );
        let unstamped_audio = encode_server_message(&ServerMessage::AudioChunk {
            stream_id: 1,
            codec: AudioCodec::Opus,
            sample_rate: 48_000,
            channels: 2,
            timestamp_us: 20_000,
            data: vec![0xFC, 0x01, 0x02, 0x03],
            server_time_us: 0,
        });
        assert_eq!(
            decode_server_message(&stamp_media_server_time(&unstamped_audio, 987_654)).unwrap(),
            audio
        );
        for withheld in [true, false] {
            let msg = ServerMessage::PageWithheld { withheld };
            assert_eq!(decode_server_message(&encode_server_message(&msg)).unwrap(), msg);
        }
        let find_res = ServerMessage::FindResult {
            active_match: 2,
            total_matches: 7,
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&find_res)).unwrap(),
            find_res
        );
        let sel_popup = ServerMessage::SelectPopup {
            rect: Rect::xywh(10.0, 20.0, 180.0, 32.0),
            selected_index: 1,
            options: vec![
                SelectOptionItem {
                    index: 0,
                    label: "Alpha".into(),
                    disabled: false,
                    group: "G1".into(),
                },
                SelectOptionItem {
                    index: 1,
                    label: "Beta".into(),
                    disabled: true,
                    group: "G1".into(),
                },
            ],
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&sel_popup)).unwrap(),
            sel_popup
        );
        let fc = ServerMessage::FileChooserOpened {
            backend_dom_node_id: 99,
            multiple: true,
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&fc)).unwrap(),
            fc
        );
        let dl_ready = ServerMessage::DownloadReady {
            download_id: "guid-123".into(),
            filename: "report.pdf".into(),
            size_bytes: 4096,
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&dl_ready)).unwrap(),
            dl_ready
        );
        let cursor_regions = ServerMessage::CursorRegions {
            scroll_x: 12.5,
            scroll_y: 340.0,
            regions: vec![
                CursorRegion {
                    rect: Rect::new(10.0, 20.0, 120.0, 44.0),
                    cursor: CursorKind::Pointer,
                    flags: 0,
                },
                CursorRegion {
                    rect: Rect::new(0.0, 0.0, 1280.0, 48.0),
                    cursor: CursorKind::Default,
                    flags: CURSOR_REGION_FIXED,
                },
                CursorRegion {
                    rect: Rect::new(50.0, 200.0, 450.0, 500.0),
                    cursor: CursorKind::Default,
                    flags: CURSOR_REGION_PASS_THROUGH,
                },
            ],
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&cursor_regions)).unwrap(),
            cursor_regions
        );
        let find_req = ClientMessage::FindInPage {
            query: "hello".into(),
            forward: false,
            next: true,
        };
        assert_eq!(
            decode_client_message(&encode_client_message(&find_req)).unwrap(),
            find_req
        );
        let sel_opt = ClientMessage::SelectOption { index: -1 };
        assert_eq!(
            decode_client_message(&encode_client_message(&sel_opt)).unwrap(),
            sel_opt
        );
        let ctx_req = ClientMessage::ContextMenuRequest {
            x: 245.5,
            y: 180.25,
        };
        assert_eq!(
            decode_client_message(&encode_client_message(&ctx_req)).unwrap(),
            ctx_req
        );
        let ctx_menu = ServerMessage::ContextMenu {
            x: 245.5,
            y: 180.25,
            link_url: "https://example.com/docs?q=1".into(),
            selection_text: "selected text".into(),
            is_editable: true,
            can_go_back: true,
            can_go_forward: false,
        };
        let encoded_ctx_menu = encode_server_message(&ctx_menu);
        assert_eq!(encoded_ctx_menu[3], MSG_CONTEXT_MENU);
        assert_eq!(decode_server_message(&encoded_ctx_menu).unwrap(), ctx_menu);
    }

    #[test]
    fn rejects_zstd_decompression_bomb() {
        // Compress 3 MiB of zeros (compresses to ~200 bytes) into a ClientMessage envelope;
        // must fail cleanly with PayloadTooLarge rather than allocating past the 2 MiB cap.
        let zeros = vec![0u8; 3 * 1024 * 1024];
        let compressed = zstd::bulk::compress(&zeros, 3).unwrap();
        let mut frame = Vec::with_capacity(10 + compressed.len());
        frame.extend_from_slice(&BVS_MAGIC.to_le_bytes());
        frame.push(BVS_VERSION);
        frame.push(MSG_NAVIGATE);
        frame.push(FLAG_ZSTD);
        frame.push(0); // reserved
        frame.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        frame.extend_from_slice(&compressed);

        let err = decode_client_message(&frame).unwrap_err();
        assert!(
            matches!(err, DecodeError::PayloadTooLarge { max } if max == MAX_CLIENT_DECOMPRESSED_BYTES),
            "expected PayloadTooLarge, got {err:?}"
        );
    }

    #[test]
    fn rejects_crafted_oom_count_header() {
        // Claim 0x7fff_ffff ops in a tiny DefineDisplayList frame; must return UnexpectedEof without OOM.
        let mut payload = Vec::new();
        payload.extend_from_slice(&1u64.to_le_bytes()); // display_list_id
        for _ in 0..4 {
            payload.extend_from_slice(&0.0f32.to_le_bytes()); // bounds
        }
        payload.extend_from_slice(&0x7fff_ffffu32.to_le_bytes()); // huge op count
        let mut frame = Vec::with_capacity(10 + payload.len());
        frame.extend_from_slice(&BVS_MAGIC.to_le_bytes());
        frame.push(BVS_VERSION);
        frame.push(MSG_DEFINE_DISPLAY_LIST);
        frame.push(0);
        frame.push(0); // reserved
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);

        let err = decode_server_message(&frame).unwrap_err();
        assert!(
            matches!(err, DecodeError::UnexpectedEof),
            "expected UnexpectedEof, got {err:?}"
        );
    }

    #[test]
    fn roundtrip_passthrough_video_and_media_feedback() {
        let cfg = ServerMessage::ConfigureExternalVideo {
            surface_id: 0xD000_0001_0000_0002,
            config_seq: 3,
            codec: TextureCodec::Av1,
            coded_width: 1920,
            coded_height: 1080,
            visible_width: 1920,
            visible_height: 1080,
            codec_string: "av01.0.08M.08".to_string(),
            description: vec![0x81, 0x08, 0x0c, 0x00],
        };
        let encoded_cfg = encode_server_message(&cfg);
        assert_eq!(encoded_cfg[3], MSG_CONFIGURE_EXTERNAL_VIDEO);
        assert!(is_media_message(encoded_cfg[3]));
        assert_eq!(decode_server_message(&encoded_cfg).unwrap(), cfg);

        let present = ServerMessage::PresentExternalTexture {
            surface_id: 0xD000_0001_0000_0002,
            config_seq: 3,
            timestamp_us: 1_234_567,
            server_time_us: 4_567_890,
        };
        let encoded_present = encode_server_message(&present);
        assert_eq!(encoded_present[3], MSG_PRESENT_EXTERNAL_TEXTURE);
        assert!(is_media_message(encoded_present[3]));
        assert_eq!(decode_server_message(&encoded_present).unwrap(), present);
        let unstamped_present = encode_server_message(&ServerMessage::PresentExternalTexture {
            surface_id: 0xD000_0001_0000_0002,
            config_seq: 3,
            timestamp_us: 1_234_567,
            server_time_us: 0,
        });
        assert_eq!(
            decode_server_message(&stamp_media_server_time(&unstamped_present, 4_567_890)).unwrap(),
            present
        );

        let fb = ClientMessage::MediaFeedback {
            last_mile_kbps: 2400,
            supported_codecs: MEDIA_CODEC_BIT_H264 | MEDIA_CODEC_BIT_VP9 | MEDIA_CODEC_BIT_AV1,
            request_keyframe_surface_id: 0xD000_0001_0000_0002,
        };
        let encoded_fb = encode_client_message(&fb);
        assert_eq!(decode_client_message(&encoded_fb).unwrap(), fb);
    }

    #[test]
    fn roundtrip_multiplayer_state_and_presence_update() {
        let state = ServerMessage::MultiplayerState {
            self_peer_id: 2,
            max_seats: MAX_MULTIPLAYER_SEATS,
            shared_viewport_w: 1920.0,
            shared_viewport_h: 1080.0,
            peers: vec![
                MultiplayerPeer {
                    peer_id: 1,
                    seat: 0,
                    color: 0xFF38_BDF8,
                    name: "Alice".to_string(),
                    tab_id: 1,
                    viewport_w: 1920.0,
                    viewport_h: 900.0,
                    scroll_y: 0.0,
                    cursor_x: 412.5,
                    cursor_y: 220.0,
                    cursor_kind: CursorKind::Pointer,
                    buttons: 1,
                    flags: PEER_FLAG_CURSOR_VISIBLE | PEER_FLAG_TYPING,
                    click_seq: 7,
                },
                MultiplayerPeer {
                    peer_id: 2,
                    seat: 1,
                    color: 0xFFFB_7185,
                    name: "Bob".to_string(),
                    tab_id: 1,
                    viewport_w: 1440.0,
                    viewport_h: 1080.0,
                    scroll_y: 1640.5,
                    cursor_x: 800.0,
                    cursor_y: 600.0,
                    cursor_kind: CursorKind::Text,
                    buttons: 0,
                    flags: PEER_FLAG_CURSOR_VISIBLE,
                    click_seq: 3,
                },
            ],
        };
        let encoded = encode_server_message(&state);
        assert_eq!(encoded[3], MSG_MULTIPLAYER_STATE);
        assert!(!is_media_message(encoded[3]));
        assert_eq!(decode_server_message(&encoded).unwrap(), state);

        let presence = ClientMessage::PresenceUpdate {
            name: "Alice".to_string(),
            cursor_visible: 0,
        };
        let encoded_presence = encode_client_message(&presence);
        assert_eq!(decode_client_message(&encoded_presence).unwrap(), presence);

        let mp_scroll = ClientMessage::MultiplayerScroll { scroll_y: 2450.25 };
        let encoded_scroll = encode_client_message(&mp_scroll);
        assert_eq!(decode_client_message(&encoded_scroll).unwrap(), mp_scroll);

        let collab_action = ClientMessage::CollabAction {
            payload_json: r#"{"type":"send_chat","tabId":1,"text":"hello"}"#.into(),
        };
        assert_eq!(
            decode_client_message(&encode_client_message(&collab_action)).unwrap(),
            collab_action
        );

        let collab_state = ServerMessage::CollabState {
            tab_id: 3,
            payload_json: r#"{"tabId":3,"marks":[],"chat":[],"typingPeers":[]}"#.into(),
        };
        assert_eq!(
            decode_server_message(&encode_server_message(&collab_state)).unwrap(),
            collab_state
        );
    }
}
