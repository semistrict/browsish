import type { Matrix2d, Paint, PaintOp, Rect } from "../bvs/types";

/**
 * Vertical band height in DisplayList local (CSS) pixels for per-band content hashing.
 * 128 CSS px maps 1:1 to one 384 px GPU strip tile at 3x iPhone Retina DPR.
 */
export const DL_BAND_HEIGHT = 128;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const MAX_OP_BANDS = 1024;

const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

function mixU32(h: number, v: number): number {
  return Math.imul((h ^ (v >>> 0)) >>> 0, FNV_PRIME) >>> 0;
}

function mixF32(h: number, v: number): number {
  // Quantize -0 to +0 and canonicalize NaN so equivalent floats hash identically.
  f32View[0] = v === 0 ? 0 : v;
  return mixU32(h, u32View[0]);
}

function mixBigInt(h: number, v: bigint): number {
  const lo = Number(v & 0xffffffffn) >>> 0;
  const hi = Number((v >> 32n) & 0xffffffffn) >>> 0;
  return mixU32(mixU32(h, lo), hi);
}

function mixStr(h: number, s: string): number {
  let out = mixU32(h, s.length);
  for (let i = 0; i < s.length; i++) {
    out = mixU32(out, s.charCodeAt(i));
  }
  return out;
}

function mixRect(h: number, r: Rect): number {
  let out = mixF32(h, r[0]);
  out = mixF32(out, r[1]);
  out = mixF32(out, r[2]);
  return mixF32(out, r[3]);
}

function mixMat(h: number, m: Matrix2d): number {
  let out = mixF32(h, m[0]);
  out = mixF32(out, m[1]);
  out = mixF32(out, m[2]);
  out = mixF32(out, m[3]);
  out = mixF32(out, m[4]);
  return mixF32(out, m[5]);
}

export interface BandHashContext {
  hasImage: (imageId: bigint) => boolean;
  fontVersion: (fontId: bigint) => number;
  pictureVersion: (dlId: bigint) => number;
}

export interface BandHashSnapshot {
  readonly globalHash: number;
  readonly bands: ReadonlyMap<number, number>;
  readonly hasNonSrcOver: boolean;
}

interface SavedState {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  clipHash: number;
  layerHash: number;
  layerBlurPad: number;
  isSaveLayer: boolean;
}

/**
 * Computes per-Y-band content hashes and true top-level non-SrcOver blend status
 * in a single pass as DisplayList ops are replayed into an SkPicture.
 *
 * When Blink shifts its ~4000px interest rect during scroll and re-emits the root
 * DisplayList, bands overlapping the visible viewport keep identical hashes so
 * their cached GPU strip tiles survive without eviction or volatility penalties.
 */
export class BandHashTracker {
  // Current 2x3 affine matrix: x' = a*x + b*y + c, y' = d*x + e*y + f
  private a = 1;
  private b = 0;
  private c = 0;
  private d = 0;
  private e = 1;
  private f = 0;
  private clipHash = FNV_OFFSET;
  private layerHash = FNV_OFFSET;
  private layerBlurPad = 0;
  private saveLayerDepth = 0;
  private readonly stack: SavedState[] = [];

  private globalHash = FNV_OFFSET;
  private readonly bands = new Map<number, number>();
  private hasNonSrcOverFlag = false;

  pushOp(op: PaintOp, ctx: BandHashContext): void {
    switch (op.kind) {
      case "Save":
        this.stack.push({
          a: this.a,
          b: this.b,
          c: this.c,
          d: this.d,
          e: this.e,
          f: this.f,
          clipHash: this.clipHash,
          layerHash: this.layerHash,
          layerBlurPad: this.layerBlurPad,
          isSaveLayer: false,
        });
        return;

      case "SaveLayer": {
        if (this.saveLayerDepth === 0 && op.blendMode !== 0) {
          this.hasNonSrcOverFlag = true;
        }
        this.stack.push({
          a: this.a,
          b: this.b,
          c: this.c,
          d: this.d,
          e: this.e,
          f: this.f,
          clipHash: this.clipHash,
          layerHash: this.layerHash,
          layerBlurPad: this.layerBlurPad,
          isSaveLayer: true,
        });
        this.saveLayerDepth += 1;
        let lh = mixU32(this.layerHash, 101);
        lh = mixU32(lh, op.alpha);
        lh = mixU32(lh, op.blendMode);
        lh = mixF32(lh, op.blurSigma);
        if (op.bounds) {
          lh = mixRect(lh, op.bounds);
        }
        this.layerHash = lh;
        if (op.blurSigma > 0) {
          this.layerBlurPad += op.blurSigma * 3;
        }
        return;
      }

      case "Restore": {
        const prev = this.stack.pop();
        if (prev) {
          this.a = prev.a;
          this.b = prev.b;
          this.c = prev.c;
          this.d = prev.d;
          this.e = prev.e;
          this.f = prev.f;
          this.clipHash = prev.clipHash;
          this.layerHash = prev.layerHash;
          this.layerBlurPad = prev.layerBlurPad;
          if (prev.isSaveLayer && this.saveLayerDepth > 0) {
            this.saveLayerDepth -= 1;
          }
        }
        return;
      }

      case "Translate":
        this.c += this.a * op.dx + this.b * op.dy;
        this.f += this.d * op.dx + this.e * op.dy;
        return;

      case "Scale":
        this.a *= op.sx;
        this.d *= op.sx;
        this.b *= op.sy;
        this.e *= op.sy;
        return;

      case "ConcatMatrix": {
        const [m0, m1, m2, m3, m4, m5] = op.matrix;
        const na = this.a * m0 + this.b * m3;
        const nb = this.a * m1 + this.b * m4;
        const nc = this.a * m2 + this.b * m5 + this.c;
        const nd = this.d * m0 + this.e * m3;
        const ne = this.d * m1 + this.e * m4;
        const nf = this.d * m2 + this.e * m5 + this.f;
        this.a = na;
        this.b = nb;
        this.c = nc;
        this.d = nd;
        this.e = ne;
        this.f = nf;
        return;
      }

      case "ClipRect": {
        let ch = this.mixState(this.clipHash, 201);
        ch = mixRect(ch, op.rect);
        ch = mixU32(ch, (op.difference ? 2 : 0) | (op.antialias ? 1 : 0));
        this.clipHash = ch;
        return;
      }

      case "ClipRRect": {
        let ch = this.mixState(this.clipHash, 202);
        ch = mixRect(ch, op.rect);
        ch = mixF32(mixF32(ch, op.rx), op.ry);
        ch = mixU32(ch, (op.difference ? 2 : 0) | (op.antialias ? 1 : 0));
        this.clipHash = ch;
        return;
      }

      case "ClipPath": {
        let ch = this.mixState(this.clipHash, 203);
        ch = mixU32(ch, (op.difference ? 4 : 0) | (op.inverse ? 2 : 0) | (op.evenOdd ? 1 : 0));
        ch = mixU32(ch, op.antialias ? 1 : 0);
        ch = this.mixPathData(ch, op.verbs, op.points);
        this.clipHash = ch;
        return;
      }

      case "DrawRect": {
        this.checkPaintBlend(op.paint);
        const pad = this.paintPad(op.paint);
        const [y0, y1] = this.mapRectY(op.rect, pad);
        const axisAligned = this.b === 0 && this.d === 0;
        const spanBands =
          Number.isFinite(y0) && Number.isFinite(y1)
            ? Math.floor(y1 / DL_BAND_HEIGHT) - Math.floor(y0 / DL_BAND_HEIGHT) + 1
            : Infinity;
        if (axisAligned && spanBands > 4 && spanBands <= MAX_OP_BANDS) {
          // Large axis-aligned background fill (e.g. full-document white rect): hash the
          // band-clamped Y span into each band so growing the page height below the fold
          // never invalidates tiles above it.
          let base = this.mixDrawHeader(301);
          base = mixF32(mixF32(base, op.rect[0]), op.rect[2]);
          base = this.mixPaint(base, op.paint, ctx);
          const b0 = Math.floor(y0 / DL_BAND_HEIGHT);
          const b1 = Math.floor((y1 - 1e-4) / DL_BAND_HEIGHT);
          for (let bi = b0; bi <= b1; bi++) {
            const bandTop = bi * DL_BAND_HEIGHT;
            const bandBot = bandTop + DL_BAND_HEIGHT;
            const cy0 = Math.max(y0, bandTop);
            const cy1 = Math.min(y1, bandBot);
            const h = mixF32(mixF32(base, cy0), cy1);
            this.mixIntoBand(bi, h);
          }
          return;
        }
        let h = this.mixDrawHeader(301);
        h = mixRect(h, op.rect);
        h = this.mixPaint(h, op.paint, ctx);
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawRRect": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(302);
        h = mixRect(h, op.rect);
        h = mixF32(mixF32(h, op.rx), op.ry);
        h = this.mixPaint(h, op.paint, ctx);
        const [y0, y1] = this.mapRectY(op.rect, this.paintPad(op.paint));
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawDRRect": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(303);
        h = mixRect(h, op.outer);
        h = mixF32(mixF32(h, op.outerRx), op.outerRy);
        h = mixRect(h, op.inner);
        h = mixF32(mixF32(h, op.innerRx), op.innerRy);
        h = this.mixPaint(h, op.paint, ctx);
        const [y0, y1] = this.mapRectY(op.outer, this.paintPad(op.paint));
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawOval": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(304);
        h = mixRect(h, op.rect);
        h = this.mixPaint(h, op.paint, ctx);
        const [y0, y1] = this.mapRectY(op.rect, this.paintPad(op.paint));
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawCircle": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(305);
        h = mixF32(mixF32(mixF32(h, op.cx), op.cy), op.radius);
        h = this.mixPaint(h, op.paint, ctx);
        const r = Math.abs(op.radius);
        const [y0, y1] = this.mapBoundsY(
          op.cx - r,
          op.cy - r,
          op.cx + r,
          op.cy + r,
          this.paintPad(op.paint),
        );
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawLine": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(306);
        h = mixF32(mixF32(mixF32(mixF32(h, op.x0), op.y0), op.x1), op.y1);
        h = this.mixPaint(h, op.paint, ctx);
        const [y0, y1] = this.mapBoundsY(
          Math.min(op.x0, op.x1),
          Math.min(op.y0, op.y1),
          Math.max(op.x0, op.x1),
          Math.max(op.y0, op.y1),
          this.paintPad(op.paint) + 1,
        );
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawPath": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(307);
        h = mixU32(h, (op.inverse ? 2 : 0) | (op.evenOdd ? 1 : 0));
        h = this.mixPathData(h, op.verbs, op.points);
        h = this.mixPaint(h, op.paint, ctx);
        if (op.inverse || op.points.length < 2) {
          this.globalHash = mixU32(this.globalHash, h);
          return;
        }
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i + 1 < op.points.length; i += 2) {
          const px = op.points[i];
          const py = op.points[i + 1];
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        const [y0, y1] = this.mapBoundsY(minX, minY, maxX, maxY, this.paintPad(op.paint));
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawImageRect": {
        let h = this.mixDrawHeader(308);
        h = mixBigInt(h, op.imageId);
        h = mixU32(h, ctx.hasImage(op.imageId) ? 1 : 0);
        h = mixRect(h, op.src);
        h = mixRect(h, op.dst);
        h = mixU32(h, op.alpha);
        const [y0, y1] = this.mapRectY(op.dst, this.layerBlurPad + 1);
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawGlyphs": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(309);
        h = mixBigInt(h, op.fontId);
        h = mixU32(h, ctx.fontVersion(op.fontId));
        h = mixF32(h, op.size);
        h = mixF32(mixF32(h, op.originX), op.originY);
        h = mixU32(h, op.glyphs.length);
        for (let i = 0; i < op.glyphs.length; i++) {
          h = mixU32(h, op.glyphs[i]);
        }
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i + 1 < op.positions.length; i += 2) {
          const px = op.positions[i] + op.originX;
          const py = op.positions[i + 1] + op.originY;
          h = mixF32(mixF32(h, px), py);
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        h = this.mixPaint(h, op.paint, ctx);
        if (!Number.isFinite(minY)) return;
        const sizePad = Math.max(4, Math.abs(op.size) * 1.6);
        const pad = this.paintPad(op.paint);
        const [y0, y1] = this.mapBoundsY(
          minX - sizePad,
          minY - sizePad,
          maxX + sizePad,
          maxY + sizePad * 0.6,
          pad,
        );
        this.emitYRange(y0, y1, h);
        return;
      }

      case "DrawText": {
        this.checkPaintBlend(op.paint);
        let h = this.mixDrawHeader(310);
        h = mixBigInt(h, op.fontId);
        h = mixU32(h, ctx.fontVersion(op.fontId));
        h = mixF32(h, op.size);
        h = mixF32(mixF32(h, op.x), op.y);
        h = mixStr(h, op.text);
        h = this.mixPaint(h, op.paint, ctx);
        const sizePad = Math.max(4, Math.abs(op.size) * 1.6);
        const approxW = Math.max(sizePad, op.text.length * Math.abs(op.size));
        const [y0, y1] = this.mapBoundsY(
          op.x - sizePad,
          op.y - sizePad,
          op.x + approxW,
          op.y + sizePad * 0.6,
          this.paintPad(op.paint),
        );
        this.emitYRange(y0, y1, h);
        return;
      }
    }
  }

  finish(): BandHashSnapshot {
    return {
      globalHash: this.globalHash,
      bands: this.bands,
      hasNonSrcOver: this.hasNonSrcOverFlag,
    };
  }

  private checkPaintBlend(paint: Paint): void {
    if (this.hasNonSrcOverFlag || this.saveLayerDepth > 0 || paint.blendMode === 0) {
      return;
    }
    // Opaque solid kSrc (blendMode=4) with no shader or blur produces identical pixels on a
    // transparent tile composited with SrcOver as drawing directly onto the root canvas.
    if (
      paint.blendMode === 4 &&
      ((paint.color >>> 24) & 0xff) === 0xff &&
      !paint.shader &&
      (paint.blurSigma === null || paint.blurSigma <= 0)
    ) {
      return;
    }
    this.hasNonSrcOverFlag = true;
  }

  private paintPad(paint: Paint): number {
    let pad = this.layerBlurPad + 1;
    if (paint.stroke) pad += paint.strokeWidth * 0.5 + 1;
    if (paint.blurSigma !== null && paint.blurSigma > 0) pad += paint.blurSigma * 3;
    return pad;
  }

  private mixState(h: number, tag: number): number {
    let out = mixU32(h, tag);
    out = mixF32(out, this.a);
    out = mixF32(out, this.b);
    out = mixF32(out, this.c);
    out = mixF32(out, this.d);
    out = mixF32(out, this.e);
    return mixF32(out, this.f);
  }

  private mixDrawHeader(tag: number): number {
    let h = this.mixState(FNV_OFFSET, tag);
    h = mixU32(h, this.clipHash);
    return mixU32(h, this.layerHash);
  }

  private mixPathData(h: number, verbs: Uint8Array, points: Float32Array): number {
    let out = mixU32(mixU32(h, verbs.length), points.length);
    for (let i = 0; i < verbs.length; i++) {
      out = mixU32(out, verbs[i]);
    }
    for (let i = 0; i < points.length; i++) {
      out = mixF32(out, points[i]);
    }
    return out;
  }

  private mixPaint(h: number, paint: Paint, ctx: BandHashContext): number {
    let out = mixU32(h, paint.color);
    out = mixU32(
      out,
      (paint.blendMode << 2) | (paint.stroke ? 2 : 0) | (paint.antialias ? 1 : 0),
    );
    if (paint.stroke) out = mixF32(out, paint.strokeWidth);
    if (paint.blurSigma !== null && paint.blurSigma > 0) {
      out = mixF32(out, paint.blurSigma);
    }
    if (paint.dash) {
      out = mixF32(mixU32(out, paint.dash.intervals.length), paint.dash.phase);
      for (let i = 0; i < paint.dash.intervals.length; i++) {
        out = mixF32(out, paint.dash.intervals[i]);
      }
    }
    if (paint.shader) {
      const s = paint.shader;
      out = mixStr(out, s.kind);
      switch (s.kind) {
        case "Linear":
          out = mixF32(mixF32(mixF32(mixF32(out, s.x0), s.y0), s.x1), s.y1);
          out = mixU32(out, s.tileMode);
          out = mixMat(out, s.matrix);
          for (let i = 0; i < s.colors.length; i++) out = mixU32(out, s.colors[i]);
          for (let i = 0; i < s.positions.length; i++) out = mixF32(out, s.positions[i]);
          break;
        case "Radial":
          out = mixF32(mixF32(mixF32(out, s.cx), s.cy), s.radius);
          out = mixU32(out, s.tileMode);
          out = mixMat(out, s.matrix);
          for (let i = 0; i < s.colors.length; i++) out = mixU32(out, s.colors[i]);
          for (let i = 0; i < s.positions.length; i++) out = mixF32(out, s.positions[i]);
          break;
        case "Conical":
          out = mixF32(mixF32(mixF32(out, s.startX), s.startY), s.startR);
          out = mixF32(mixF32(mixF32(out, s.endX), s.endY), s.endR);
          out = mixU32(out, s.tileMode);
          out = mixMat(out, s.matrix);
          for (let i = 0; i < s.colors.length; i++) out = mixU32(out, s.colors[i]);
          for (let i = 0; i < s.positions.length; i++) out = mixF32(out, s.positions[i]);
          break;
        case "Sweep":
          out = mixF32(mixF32(mixF32(mixF32(out, s.cx), s.cy), s.startAngle), s.endAngle);
          out = mixU32(out, s.tileMode);
          out = mixMat(out, s.matrix);
          for (let i = 0; i < s.colors.length; i++) out = mixU32(out, s.colors[i]);
          for (let i = 0; i < s.positions.length; i++) out = mixF32(out, s.positions[i]);
          break;
        case "Image":
          out = mixBigInt(out, s.imageId);
          out = mixU32(out, ctx.hasImage(s.imageId) ? 1 : 0);
          out = mixU32(mixU32(out, s.tmx), s.tmy);
          out = mixMat(out, s.matrix);
          break;
        case "Picture":
          out = mixBigInt(out, s.displayListId);
          out = mixU32(out, ctx.pictureVersion(s.displayListId));
          out = mixRect(out, s.tile);
          out = mixU32(mixU32(out, s.tmx), s.tmy);
          out = mixMat(out, s.matrix);
          break;
      }
    }
    return out;
  }

  private mapRectY(rect: Rect, pad: number): [number, number] {
    return this.mapBoundsY(rect[0], rect[1], rect[2], rect[3], pad);
  }

  private mapBoundsY(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    pad: number,
  ): [number, number] {
    const px0 = x0 - pad;
    const py0 = y0 - pad;
    const px1 = x1 + pad;
    const py1 = y1 + pad;
    if (this.d === 0) {
      const ya = this.e * py0 + this.f;
      const yb = this.e * py1 + this.f;
      return ya <= yb ? [ya, yb] : [yb, ya];
    }
    const ya = this.d * px0 + this.e * py0 + this.f;
    const yb = this.d * px1 + this.e * py0 + this.f;
    const yc = this.d * px0 + this.e * py1 + this.f;
    const yd = this.d * px1 + this.e * py1 + this.f;
    return [Math.min(ya, yb, yc, yd), Math.max(ya, yb, yc, yd)];
  }

  private mixIntoBand(bandIdx: number, opHash: number): void {
    const prev = this.bands.get(bandIdx) ?? FNV_OFFSET;
    this.bands.set(bandIdx, mixU32(prev, opHash));
  }

  private emitYRange(y0: number, y1: number, opHash: number): void {
    if (!Number.isFinite(y0) || !Number.isFinite(y1) || y1 <= y0) {
      if (!Number.isFinite(y0) || !Number.isFinite(y1)) {
        this.globalHash = mixU32(this.globalHash, opHash);
      }
      return;
    }
    const b0 = Math.floor(y0 / DL_BAND_HEIGHT);
    const b1 = Math.floor((y1 - 1e-4) / DL_BAND_HEIGHT);
    if (b1 - b0 + 1 > MAX_OP_BANDS) {
      this.globalHash = mixU32(this.globalHash, opHash);
      return;
    }
    for (let bi = b0; bi <= b1; bi++) {
      this.mixIntoBand(bi, opHash);
    }
  }
}

/**
 * Returns true if any band overlapping `localRect` (or the DisplayList's global hash)
 * differs between two compiled snapshots of the same DisplayList.
 */
export function bandsDifferForRect(
  prev: BandHashSnapshot,
  next: BandHashSnapshot,
  localRect: Rect,
): boolean {
  if (prev.globalHash !== next.globalHash) return true;
  if (localRect[3] <= localRect[1]) return false;
  const b0 = Math.floor(localRect[1] / DL_BAND_HEIGHT);
  const b1 = Math.floor((localRect[3] - 1e-4) / DL_BAND_HEIGHT);
  for (let bi = b0; bi <= b1; bi++) {
    if ((prev.bands.get(bi) ?? FNV_OFFSET) !== (next.bands.get(bi) ?? FNV_OFFSET)) {
      return true;
    }
  }
  return false;
}
