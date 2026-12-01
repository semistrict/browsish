import CanvasKitInit, {
  type Canvas,
  type CanvasKit,
  type Image as SkImage,
  type Paint as SkPaint,
  type SkPicture,
  type Surface,
  type Typeface,
} from "canvaskit-wasm";
import wasmUrl from "canvaskit-wasm/bin/canvaskit.wasm?url";

import type { Paint, PaintOp, Rect, ServerMessage } from "../bvs/types";
import { ScrollPredictor } from "./scroll";

export interface RenderStats {
  backend: "WebGL2" | "Software";
  fps: number;
  lastCompositeMs: number;
  lastCompileMs: number;
  fontsCached: number;
  imagesCached: number;
  picturesCached: number;
  lastSceneLayers: number;
  wireBytesTotal: number;
  wireBytesPerSec: number;
  frameSeq: bigint;
}

type SceneFrameMsg = Extract<ServerMessage, { kind: "SceneFrame" }>;

function argbToColor4f(ck: CanvasKit, argb: number): Float32Array {
  const a = ((argb >>> 24) & 0xff) / 255;
  const r = ((argb >>> 16) & 0xff) / 255;
  const g = ((argb >>> 8) & 0xff) / 255;
  const b = (argb & 0xff) / 255;
  return ck.Color4f(r, g, b, a);
}

function toBlendMode(ck: CanvasKit, mode: number) {
  switch (mode) {
    case 1:
      return ck.BlendMode.Multiply;
    case 2:
      return ck.BlendMode.Screen;
    case 3:
      return ck.BlendMode.Overlay;
    case 4:
      return ck.BlendMode.Src;
    case 5:
      return ck.BlendMode.Clear;
    default:
      return ck.BlendMode.SrcOver;
  }
}

export class BrowsishRenderer {
  private ck: CanvasKit;
  private canvasEl: HTMLCanvasElement;
  private surface: Surface;
  private backend: "WebGL2" | "Software";

  private typefaces = new Map<bigint, Typeface>();
  private fallbackTypeface: Typeface | null = null;
  private images = new Map<bigint, SkImage>();
  private pictures = new Map<bigint, SkPicture>();
  private latestScene: SceneFrameMsg | null = null;
  private dirty = false;

  readonly scroll = new ScrollPredictor();

  // Perf counters
  private wireBytesTotal = 0;
  private wireBytesWindow = 0;
  private wireBytesPerSec = 0;
  private framesInWindow = 0;
  private fps = 0;
  private lastWindowTime = performance.now();
  private lastCompositeMs = 0;
  private lastCompileMs = 0;
  private rafId = 0;

  private constructor(
    ck: CanvasKit,
    canvasEl: HTMLCanvasElement,
    surface: Surface,
    backend: "WebGL2" | "Software",
  ) {
    this.ck = ck;
    this.canvasEl = canvasEl;
    this.surface = surface;
    this.backend = backend;
    this.startLoop();
  }

  static async create(canvasEl: HTMLCanvasElement): Promise<BrowsishRenderer> {
    const ck = await CanvasKitInit({
      locateFile: () => wasmUrl,
    });
    const { surface, backend } = BrowsishRenderer.makeSurface(ck, canvasEl);
    return new BrowsishRenderer(ck, canvasEl, surface, backend);
  }

  private static makeSurface(
    ck: CanvasKit,
    canvasEl: HTMLCanvasElement,
  ): { surface: Surface; backend: "WebGL2" | "Software" } {
    const glSurface = ck.MakeWebGLCanvasSurface(canvasEl);
    if (glSurface) {
      return { surface: glSurface, backend: "WebGL2" };
    }
    const swSurface = ck.MakeSWCanvasSurface(canvasEl);
    if (!swSurface) {
      throw new Error("CanvasKit failed to create WebGL2 or Software canvas surface");
    }
    return { surface: swSurface, backend: "Software" };
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    const pxW = Math.max(1, Math.round(cssWidth * dpr));
    const pxH = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvasEl.width === pxW && this.canvasEl.height === pxH) return;
    this.canvasEl.width = pxW;
    this.canvasEl.height = pxH;
    this.surface.delete();
    const next = BrowsishRenderer.makeSurface(this.ck, this.canvasEl);
    this.surface = next.surface;
    this.backend = next.backend;
    this.dirty = true;
  }

  recordWireBytes(bytes: number): void {
    this.wireBytesTotal += bytes;
    this.wireBytesWindow += bytes;
  }

  markDirty(): void {
    this.dirty = true;
  }

  handleMessage(msg: ServerMessage): void {
    switch (msg.kind) {
      case "DefineFont": {
        const prev = this.typefaces.get(msg.fontId);
        if (prev) prev.delete();
        // Copy out of incoming subarray so CanvasKit owns a standalone ArrayBuffer
        const copy = new Uint8Array(msg.data).buffer;
        const tf = this.ck.Typeface.MakeTypefaceFromData(copy);
        if (tf) {
          this.typefaces.set(msg.fontId, tf);
          if (!this.fallbackTypeface) this.fallbackTypeface = tf;
        }
        break;
      }
      case "DefineImage": {
        const prev = this.images.get(msg.imageId);
        if (prev) prev.delete();
        let img: SkImage | null = null;
        if (msg.encoding === 4) {
          img = this.ck.MakeImage(
            {
              width: msg.width,
              height: msg.height,
              alphaType: this.ck.AlphaType.Unpremul,
              colorType: this.ck.ColorType.RGBA_8888,
              colorSpace: this.ck.ColorSpace.SRGB,
            },
            msg.data,
            msg.width * 4,
          );
        } else {
          img = this.ck.MakeImageFromEncoded(msg.data);
        }
        if (img) this.images.set(msg.imageId, img);
        break;
      }
      case "DefineDisplayList": {
        const t0 = performance.now();
        const prev = this.pictures.get(msg.displayListId);
        if (prev) prev.delete();
        const pic = this.compileDisplayList(msg.bounds, msg.ops);
        if (pic) this.pictures.set(msg.displayListId, pic);
        this.lastCompileMs = performance.now() - t0;
        this.dirty = true;
        break;
      }
      case "EvictResources": {
        for (const id of msg.fonts) {
          this.typefaces.get(id)?.delete();
          this.typefaces.delete(id);
        }
        for (const id of msg.images) {
          this.images.get(id)?.delete();
          this.images.delete(id);
        }
        for (const id of msg.displayLists) {
          this.pictures.get(id)?.delete();
          this.pictures.delete(id);
        }
        break;
      }
      case "SceneFrame": {
        this.latestScene = msg;
        this.scroll.syncFromServer(msg.scrollNodes, msg.ackInputSeq);
        // Evict stale rotating pulse pictures so Wasm heap stays bounded
        if (this.pictures.size > 128) {
          const activeIds = new Set<bigint>();
          for (const l of msg.layers) {
            if (l.payload.kind === "DisplayList") activeIds.add(l.payload.displayListId);
          }
          for (const [id, pic] of this.pictures.entries()) {
            if (!activeIds.has(id)) {
              pic.delete();
              this.pictures.delete(id);
            }
          }
        }
        this.dirty = true;
        break;
      }
      default:
        break;
    }
  }

  getStats(): RenderStats {
    return {
      backend: this.backend,
      fps: this.fps,
      lastCompositeMs: this.lastCompositeMs,
      lastCompileMs: this.lastCompileMs,
      fontsCached: this.typefaces.size,
      imagesCached: this.images.size,
      picturesCached: this.pictures.size,
      lastSceneLayers: this.latestScene?.layers.length ?? 0,
      wireBytesTotal: this.wireBytesTotal,
      wireBytesPerSec: this.wireBytesPerSec,
      frameSeq: this.latestScene?.frameSeq ?? 0n,
    };
  }

  destroy(): void {
    cancelAnimationFrame(this.rafId);
    for (const p of this.pictures.values()) p.delete();
    for (const i of this.images.values()) i.delete();
    for (const t of this.typefaces.values()) t.delete();
    this.surface.delete();
  }

  private startLoop(): void {
    const step = (now: number) => {
      if (now - this.lastWindowTime >= 1000) {
        const dt = (now - this.lastWindowTime) / 1000;
        this.fps = Math.round(this.framesInWindow / dt);
        this.wireBytesPerSec = Math.round(this.wireBytesWindow / dt);
        this.framesInWindow = 0;
        this.wireBytesWindow = 0;
        this.lastWindowTime = now;
      }
      if (this.dirty && this.latestScene) {
        this.dirty = false;
        this.composite(this.latestScene);
        this.framesInWindow += 1;
      }
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  private composite(scene: SceneFrameMsg): void {
    const t0 = performance.now();
    const ck = this.ck;
    const canvas = this.surface.getCanvas();
    const dpr = window.devicePixelRatio || scene.dpr || 1;

    canvas.save();
    canvas.clear(argbToColor4f(ck, scene.clearColor));
    canvas.scale(dpr, dpr);

    for (const layer of scene.layers) {
      canvas.save();

      if (layer.clipScrollId !== 0) {
        const sNode = this.scroll.getNode(layer.clipScrollId);
        if (sNode) {
          canvas.clipRect(sNode.viewportRect, ck.ClipOp.Intersect, false);
        }
      }
      if (layer.clipRect) {
        canvas.clipRect(layer.clipRect, ck.ClipOp.Intersect, true);
      }

      // 2D affine matrix [sx, kx, tx, ky, sy, ty] -> Skia 3x3
      const [sx, kx, tx, ky, sy, ty] = layer.transform;
      canvas.concat([sx, kx, tx, ky, sy, ty, 0, 0, 1]);

      if (layer.scrollId !== 0) {
        const off = this.scroll.getOffset(layer.scrollId);
        canvas.translate(-off.x, -off.y);
      }

      if (layer.opacity < 1.0) {
        const lp = new ck.Paint();
        lp.setAlphaf(layer.opacity);
        canvas.saveLayer(lp);
        lp.delete();
      }

      if (layer.payload.kind === "DisplayList") {
        const pic = this.pictures.get(layer.payload.displayListId);
        if (pic) {
          canvas.drawPicture(pic);
        }
      } else if (layer.payload.kind === "SolidColor") {
        const p = new ck.Paint();
        p.setColor(argbToColor4f(ck, layer.payload.color));
        canvas.drawRect(layer.payload.rect, p);
        p.delete();
      }

      if (layer.opacity < 1.0) {
        canvas.restore();
      }
      canvas.restore();
    }

    canvas.restore();
    this.surface.flush();
    this.lastCompositeMs = performance.now() - t0;
  }

  private compileDisplayList(bounds: Rect, ops: PaintOp[]): SkPicture | null {
    const ck = this.ck;
    const recorder = new ck.PictureRecorder();
    const canvas = recorder.beginRecording(bounds);
    for (const op of ops) {
      this.replayOp(canvas, op);
    }
    const pic = recorder.finishRecordingAsPicture();
    recorder.delete();
    return pic;
  }

  private buildSkPaint(paint: Paint): { skPaint: SkPaint; dispose: () => void } {
    const ck = this.ck;
    const skPaint = new ck.Paint();
    const disposables: Array<{ delete(): void }> = [skPaint];

    skPaint.setAntiAlias(paint.antialias);
    skPaint.setColor(argbToColor4f(ck, paint.color));
    skPaint.setStyle(paint.stroke ? ck.PaintStyle.Stroke : ck.PaintStyle.Fill);
    if (paint.stroke) {
      skPaint.setStrokeWidth(paint.strokeWidth);
    }
    if (paint.blendMode !== 0) {
      skPaint.setBlendMode(toBlendMode(ck, paint.blendMode));
    }
    if (paint.linearGradient) {
      const g = paint.linearGradient;
      const colors = Array.from(g.colors, (c) => argbToColor4f(ck, c));
      const shader = ck.Shader.MakeLinearGradient(
        [g.x0, g.y0],
        [g.x1, g.y1],
        colors,
        Array.from(g.positions),
        ck.TileMode.Clamp,
      );
      skPaint.setShader(shader);
      disposables.push(shader);
    }
    if (paint.blurSigma !== null && paint.blurSigma > 0) {
      const filter = ck.ImageFilter.MakeBlur(
        paint.blurSigma,
        paint.blurSigma,
        ck.TileMode.Clamp,
        null,
      );
      skPaint.setImageFilter(filter);
      disposables.push(filter);
    }

    return {
      skPaint,
      dispose: () => {
        for (let i = disposables.length - 1; i >= 0; i--) {
          disposables[i].delete();
        }
      },
    };
  }

  private replayOp(canvas: Canvas, op: PaintOp): void {
    const ck = this.ck;
    switch (op.kind) {
      case "Save":
        canvas.save();
        break;
      case "Restore":
        canvas.restore();
        break;
      case "SaveLayer": {
        const p = new ck.Paint();
        p.setAlphaf(op.alpha / 255);
        p.setBlendMode(toBlendMode(ck, op.blendMode));
        let filter = null;
        if (op.blurSigma > 0) {
          filter = ck.ImageFilter.MakeBlur(op.blurSigma, op.blurSigma, ck.TileMode.Clamp, null);
          p.setImageFilter(filter);
        }
        canvas.saveLayer(p, op.bounds ?? undefined);
        filter?.delete();
        p.delete();
        break;
      }
      case "Translate":
        canvas.translate(op.dx, op.dy);
        break;
      case "Scale":
        canvas.scale(op.sx, op.sy);
        break;
      case "ConcatMatrix": {
        const [sx, kx, tx, ky, sy, ty] = op.matrix;
        canvas.concat([sx, kx, tx, ky, sy, ty, 0, 0, 1]);
        break;
      }
      case "ClipRect":
        canvas.clipRect(op.rect, ck.ClipOp.Intersect, op.antialias);
        break;
      case "ClipRRect":
        canvas.clipRRect(ck.RRectXY(op.rect, op.rx, op.ry), ck.ClipOp.Intersect, op.antialias);
        break;
      case "DrawRect": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawRect(op.rect, skPaint);
        dispose();
        break;
      }
      case "DrawRRect": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawRRect(ck.RRectXY(op.rect, op.rx, op.ry), skPaint);
        dispose();
        break;
      }
      case "DrawCircle": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawCircle(op.cx, op.cy, op.radius, skPaint);
        dispose();
        break;
      }
      case "DrawLine": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawLine(op.x0, op.y0, op.x1, op.y1, skPaint);
        dispose();
        break;
      }
      case "DrawPath": {
        const path = new ck.Path();
        let pi = 0;
        for (let vi = 0; vi < op.verbs.length; vi++) {
          const verb = op.verbs[vi];
          if (verb === 0) {
            path.moveTo(op.points[pi], op.points[pi + 1]);
            pi += 2;
          } else if (verb === 1) {
            path.lineTo(op.points[pi], op.points[pi + 1]);
            pi += 2;
          } else if (verb === 2) {
            path.quadTo(
              op.points[pi],
              op.points[pi + 1],
              op.points[pi + 2],
              op.points[pi + 3],
            );
            pi += 4;
          } else if (verb === 3) {
            path.cubicTo(
              op.points[pi],
              op.points[pi + 1],
              op.points[pi + 2],
              op.points[pi + 3],
              op.points[pi + 4],
              op.points[pi + 5],
            );
            pi += 6;
          } else if (verb === 4) {
            path.close();
          }
        }
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawPath(path, skPaint);
        dispose();
        path.delete();
        break;
      }
      case "DrawImageRect": {
        const img = this.images.get(op.imageId);
        if (!img) break;
        const p = new ck.Paint();
        p.setAlphaf(op.alpha / 255);
        canvas.drawImageRect(img, op.src, op.dst, p);
        p.delete();
        break;
      }
      case "DrawGlyphs": {
        const tf = this.typefaces.get(op.fontId) ?? this.fallbackTypeface;
        const font = new ck.Font(tf, op.size);
        font.setSubpixel(true);
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawGlyphs(
          Array.from(op.glyphs),
          Array.from(op.positions),
          op.originX,
          op.originY,
          font,
          skPaint,
        );
        dispose();
        font.delete();
        break;
      }
      case "DrawText": {
        const tf = this.typefaces.get(op.fontId) ?? this.fallbackTypeface;
        const font = new ck.Font(tf, op.size);
        font.setSubpixel(true);
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawText(op.text, op.x, op.y, skPaint, font);
        dispose();
        font.delete();
        break;
      }
    }
  }
}
