// The geometry of drawing operations, for finding what painted a region of the screen (the
// engine's `paintersIn`, used by replays of problem reports): where an operation could paint,
// and a line saying what it is.

import type { PaintOp, Rect } from "../bvs/types";

/** What painted part of a region: a scene layer, and the operations in it that did. */
export interface LayerPainters {
  /** Index of the layer in the scene. */
  layer: number;
  payload: "DisplayList" | "SolidColor" | "ExternalTexture";
  /** The display list's or surface's id. */
  id: string;
  /** The operations that changed pixels in the region, in paint order; null when unknown. */
  ops: OpPainter[] | null;
  /** Operations not tested because there were too many. */
  untested: number;
}

export interface OpPainter {
  /** Index of the operation in its display list. */
  index: number;
  kind: PaintOp["kind"];
  /** Where it could paint, in the view's CSS px; null when not known (text). */
  bounds: Rect | null;
  /** What it draws, in a line. */
  what: string;
}

/** A 3×3 row-major matrix, as CanvasKit's `getTotalMatrix()` gives it. */
export type Matrix3 = ArrayLike<number>;

/**
 * The area op `op` could paint, in its own coordinates (before the canvas's transform): its
 * geometry, widened by strokes and blur. Null when it cannot say (text), or when the op does
 * not paint (state changes, clips).
 */
export function opLocalBounds(op: PaintOp): Rect | null {
  const pad = (r: Rect, paint: { stroke: boolean; strokeWidth: number; blurSigma: number | null }): Rect => {
    const p = (paint.stroke ? paint.strokeWidth / 2 : 0) + (paint.blurSigma ? paint.blurSigma * 3 : 0) + 1;
    return [Math.min(r[0], r[2]) - p, Math.min(r[1], r[3]) - p, Math.max(r[0], r[2]) + p, Math.max(r[1], r[3]) + p];
  };
  switch (op.kind) {
    case "DrawRect":
    case "DrawRRect":
    case "DrawOval":
      return pad(op.rect, op.paint);
    case "DrawDRRect":
      return pad(op.outer, op.paint);
    case "DrawCircle":
      return pad([op.cx - op.radius, op.cy - op.radius, op.cx + op.radius, op.cy + op.radius], op.paint);
    case "DrawLine":
      return pad([op.x0, op.y0, op.x1, op.y1], { ...op.paint, stroke: true });
    case "DrawPath": {
      if (op.inverse || op.points.length < 2) return null;
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (let i = 0; i + 1 < op.points.length; i += 2) {
        l = Math.min(l, op.points[i]);
        r = Math.max(r, op.points[i]);
        t = Math.min(t, op.points[i + 1]);
        b = Math.max(b, op.points[i + 1]);
      }
      return pad([l, t, r, b], op.paint);
    }
    case "DrawImageRect":
      return pad(op.dst, { stroke: false, strokeWidth: 0, blurSigma: null });
    case "DrawGlyphs": {
      if (op.positions.length < 2) return null;
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (let i = 0; i + 1 < op.positions.length; i += 2) {
        l = Math.min(l, op.positions[i]);
        r = Math.max(r, op.positions[i]);
        t = Math.min(t, op.positions[i + 1]);
        b = Math.max(b, op.positions[i + 1]);
      }
      // Positions are baselines: a glyph reaches about one size up, and a third of it down
      // and past its origin.
      const s = op.size;
      return pad(
        [op.originX + l - s * 0.2, op.originY + t - s * 1.1, op.originX + r + s * 1.1, op.originY + b + s * 0.4],
        op.paint,
      );
    }
    default:
      return null;
  }
}

/** Whether `op` draws (as opposed to changing state or clipping). */
export function opDraws(op: PaintOp): boolean {
  return op.kind.startsWith("Draw");
}

/** `r` through matrix `m`: the bounding box of its corners. */
export function mapRect(m: Matrix3, r: Rect): Rect {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [r[0], r[1]],
    [r[2], r[1]],
    [r[0], r[3]],
    [r[2], r[3]],
  ]) {
    const w = m[6] * x + m[7] * y + m[8] || 1;
    xs.push((m[0] * x + m[1] * y + m[2]) / w);
    ys.push((m[3] * x + m[4] * y + m[5]) / w);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function hex(argb: number): string {
  const rgb = (argb & 0xffffff).toString(16).padStart(6, "0");
  const a = ((argb >>> 24) & 0xff).toString(16).padStart(2, "0");
  return `#${rgb}${a === "ff" ? "" : a}`;
}

function fill(paint: { color: number; stroke: boolean; strokeWidth: number; shader: { kind: string } | null }): string {
  const how = paint.stroke ? `stroke ${paint.strokeWidth}px` : "fill";
  return paint.shader ? `${how} with a ${paint.shader.kind} shader` : `${how} ${hex(paint.color)}`;
}

/** What `op` draws, in a line. */
export function describeOp(op: PaintOp): string {
  switch (op.kind) {
    case "DrawRect":
    case "DrawOval":
      return `${op.kind === "DrawRect" ? "rect" : "oval"}, ${fill(op.paint)}`;
    case "DrawRRect":
      return `rounded rect (r ${op.rx}), ${fill(op.paint)}`;
    case "DrawDRRect":
      return `ring between two rounded rects, ${fill(op.paint)}`;
    case "DrawCircle":
      return `circle r ${op.radius}, ${fill(op.paint)}`;
    case "DrawLine":
      return `line, ${fill({ ...op.paint, stroke: true })}`;
    case "DrawPath":
      return `path (${op.verbs.length} verbs${op.inverse ? ", inverse" : ""}), ${fill(op.paint)}`;
    case "DrawImageRect":
      return `image ${op.imageId} into [${op.dst.map((n) => Math.round(n)).join(", ")}]${op.alpha < 255 ? `, alpha ${op.alpha}` : ""}`;
    case "DrawGlyphs":
      return `${op.glyphs.length} glyphs of font ${op.fontId} at ${op.size}px, ${fill(op.paint)}`;
    case "DrawText":
      return `text ${JSON.stringify(op.text.slice(0, 60))} in font ${op.fontId} at ${op.size}px, ${fill(op.paint)}`;
    default:
      return op.kind;
  }
}
