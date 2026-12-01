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

export type RenderMode = "MainThread" | "OffscreenWorker";
export type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;

export interface RenderStats {
  mode: RenderMode;
  backend: "WebGL2" | "Software";
  fps: number;
  lastCompositeMs: number;
  lastCompileMs: number;
  peakCompileMs: number;
  lastImageDecodeMs: number;
  peakImageDecodeMs: number;
  lastWireDecodeMs: number;
  fontsCached: number;
  imagesCached: number;
  picturesCached: number;
  lastSceneLayers: number;
  wireBytesTotal: number;
  wireBytesPerSec: number;
  frameSeq: bigint;
}

type SceneFrameMsg = Extract<ServerMessage, { kind: "SceneFrame" }>;

const IMAGE_MIME: Record<number, string> = {
  0: "image/png",
  1: "image/jpeg",
  2: "image/webp",
  3: "image/avif",
};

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
    case 6:
      return ck.BlendMode.Dst;
    case 7:
      return ck.BlendMode.SrcIn;
    case 8:
      return ck.BlendMode.DstIn;
    case 9:
      return ck.BlendMode.SrcOut;
    case 10:
      return ck.BlendMode.DstOut;
    case 11:
      return ck.BlendMode.SrcATop;
    case 12:
      return ck.BlendMode.DstATop;
    case 13:
      return ck.BlendMode.Xor;
    case 14:
      return ck.BlendMode.Plus;
    case 15:
      return ck.BlendMode.Modulate;
    case 16:
      return ck.BlendMode.Darken;
    case 17:
      return ck.BlendMode.Lighten;
    default:
      return ck.BlendMode.SrcOver;
  }
}

export class BrowsishRenderer {
  private ck: CanvasKit;
  private canvasEl: RenderCanvas;
  private surface: Surface;
  private mode: RenderMode;
  private backend: "WebGL2" | "Software";
  private useNativeImageDecode: boolean;
  private dpr = 1;

  private typefaces = new Map<bigint, Typeface>();
  private fallbackTypeface: Typeface | null = null;
  private images = new Map<bigint, SkImage>();
  private pendingImageDecodes = new Set<bigint>();
  private pendingImageDependents = new Map<
    bigint,
    Array<{ id: bigint; bounds: Rect; ops: PaintOp[] }>
  >();
  private evictedImages = new Set<bigint>();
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
  private peakCompileMs = 0;
  private lastImageDecodeMs = 0;
  private peakImageDecodeMs = 0;
  private lastWireDecodeMs = 0;
  private rafId = 0;

  private constructor(
    ck: CanvasKit,
    canvasEl: RenderCanvas,
    surface: Surface,
    mode: RenderMode,
    backend: "WebGL2" | "Software",
    useNativeImageDecode: boolean,
  ) {
    this.ck = ck;
    this.canvasEl = canvasEl;
    this.surface = surface;
    this.mode = mode;
    this.backend = backend;
    this.useNativeImageDecode = useNativeImageDecode;
    this.startLoop();
  }

  static async create(
    canvasEl: RenderCanvas,
    mode: RenderMode = "MainThread",
    useNativeImageDecode = false,
  ): Promise<BrowsishRenderer> {
    const ck = await CanvasKitInit({
      locateFile: () => wasmUrl,
    });
    const { surface, backend } = BrowsishRenderer.makeSurface(ck, canvasEl);
    return new BrowsishRenderer(ck, canvasEl, surface, mode, backend, useNativeImageDecode);
  }

  private static makeSurface(
    ck: CanvasKit,
    canvasEl: RenderCanvas,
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
    this.dpr = dpr || 1;
    const pxW = Math.max(1, Math.round(cssWidth * this.dpr));
    const pxH = Math.max(1, Math.round(cssHeight * this.dpr));
    if (this.canvasEl.width === pxW && this.canvasEl.height === pxH) return;
    this.canvasEl.width = pxW;
    this.canvasEl.height = pxH;
    this.surface.delete();
    const next = BrowsishRenderer.makeSurface(this.ck, this.canvasEl);
    this.surface = next.surface;
    this.backend = next.backend;
    this.dirty = true;
  }

  resetPeaks(): void {
    this.peakCompileMs = 0;
    this.peakImageDecodeMs = 0;
  }

  recordWireBytes(bytes: number, decodeMs = 0): void {
    this.wireBytesTotal += bytes;
    this.wireBytesWindow += bytes;
    if (decodeMs > 0) this.lastWireDecodeMs = decodeMs;
  }

  markDirty(): void {
    this.dirty = true;
  }

  handleMessage(msg: ServerMessage): void {
    switch (msg.kind) {
      case "DefineFont": {
        const prev = this.typefaces.get(msg.fontId);
        if (prev) prev.delete();
        const copy = new Uint8Array(msg.data).buffer;
        const tf = this.ck.Typeface.MakeTypefaceFromData(copy);
        if (tf) {
          this.typefaces.set(msg.fontId, tf);
          if (!this.fallbackTypeface) this.fallbackTypeface = tf;
        }
        break;
      }
      case "DefineImage": {
        this.evictedImages.delete(msg.imageId);
        if (msg.encoding === 4) {
          const t0 = performance.now();
          const prev = this.images.get(msg.imageId);
          if (prev) prev.delete();
          const img = this.ck.MakeImage(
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
          if (img) this.images.set(msg.imageId, img);
          this.recordImageDecodeMs(performance.now() - t0);
        } else if (this.useNativeImageDecode && typeof createImageBitmap === "function") {
          // Off-thread native C++ PNG/JPEG/WebP/AVIF decode + zero-readback GPU texture upload
          const t0 = performance.now();
          const imageId = msg.imageId;
          const mime = IMAGE_MIME[msg.encoding] ?? "image/png";
          const copy = new Uint8Array(msg.data);
          this.pendingImageDecodes.add(imageId);
          createImageBitmap(new Blob([copy], { type: mime }))
            .then((bitmap) => {
              this.pendingImageDecodes.delete(imageId);
              if (this.evictedImages.has(imageId)) {
                bitmap.close();
                return;
              }
              const tUpload = performance.now();
              const prev = this.images.get(imageId);
              if (prev) prev.delete();
              const img =
                this.backend === "WebGL2"
                  ? this.ck.MakeLazyImageFromTextureSource(bitmap)
                  : this.ck.MakeImageFromCanvasImageSource(bitmap);
              if (this.backend !== "WebGL2") {
                bitmap.close();
              }
              if (img) {
                this.images.set(imageId, img);
                const deps = this.pendingImageDependents.get(imageId);
                if (deps) {
                  this.pendingImageDependents.delete(imageId);
                  for (const dep of deps) {
                    if (this.pictures.has(dep.id)) {
                      const oldPic = this.pictures.get(dep.id);
                      oldPic?.delete();
                      const nextPic = this.compileDisplayList(dep.id, dep.bounds, dep.ops);
                      if (nextPic) this.pictures.set(dep.id, nextPic);
                    }
                  }
                }
                this.dirty = true;
              }
              // Report only the synchronous JS/GPU-upload cost (decode ran off-thread!)
              void t0;
              this.recordImageDecodeMs(performance.now() - tUpload);
            })
            .catch(() => {
              this.pendingImageDecodes.delete(imageId);
              this.pendingImageDependents.delete(imageId);
            });
        } else {
          const t0 = performance.now();
          const prev = this.images.get(msg.imageId);
          if (prev) prev.delete();
          const img = this.ck.MakeImageFromEncoded(msg.data);
          if (img) this.images.set(msg.imageId, img);
          this.recordImageDecodeMs(performance.now() - t0);
        }
        break;
      }
      case "DefineDisplayList": {
        const t0 = performance.now();
        const prev = this.pictures.get(msg.displayListId);
        if (prev) prev.delete();
        const pic = this.compileDisplayList(msg.displayListId, msg.bounds, msg.ops);
        if (pic) this.pictures.set(msg.displayListId, pic);
        const dt = performance.now() - t0;
        this.lastCompileMs = dt;
        if (dt > this.peakCompileMs) this.peakCompileMs = dt;
        this.dirty = true;
        break;
      }
      case "EvictResources": {
        for (const id of msg.fonts) {
          this.typefaces.get(id)?.delete();
          this.typefaces.delete(id);
        }
        for (const id of msg.images) {
          this.evictedImages.add(id);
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

  private recordImageDecodeMs(ms: number): void {
    this.lastImageDecodeMs = ms;
    if (ms > this.peakImageDecodeMs) this.peakImageDecodeMs = ms;
  }

  getStats(): RenderStats {
    return {
      mode: this.mode,
      backend: this.backend,
      fps: this.fps,
      lastCompositeMs: this.lastCompositeMs,
      lastCompileMs: this.lastCompileMs,
      peakCompileMs: this.peakCompileMs,
      lastImageDecodeMs: this.lastImageDecodeMs,
      peakImageDecodeMs: this.peakImageDecodeMs,
      lastWireDecodeMs: this.lastWireDecodeMs,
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
    globalThis.cancelAnimationFrame(this.rafId);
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
      this.rafId = globalThis.requestAnimationFrame(step);
    };
    this.rafId = globalThis.requestAnimationFrame(step);
  }

  private composite(scene: SceneFrameMsg): void {
    const t0 = performance.now();
    const ck = this.ck;
    const canvas = this.surface.getCanvas();
    const scaleX = scene.viewportW > 0 ? this.canvasEl.width / scene.viewportW : this.dpr;
    const scaleY = scene.viewportH > 0 ? this.canvasEl.height / scene.viewportH : this.dpr;

    canvas.save();
    canvas.clear(argbToColor4f(ck, scene.clearColor));
    canvas.scale(scaleX, scaleY);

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

  private compileDisplayList(id: bigint, bounds: Rect, ops: PaintOp[]): SkPicture | null {
    const ck = this.ck;
    const recorder = new ck.PictureRecorder();
    const canvas = recorder.beginRecording(bounds);
    for (const op of ops) {
      if (op.kind === "DrawImageRect" && this.pendingImageDecodes.has(op.imageId)) {
        let list = this.pendingImageDependents.get(op.imageId);
        if (!list) {
          list = [];
          this.pendingImageDependents.set(op.imageId, list);
        }
        list.push({ id, bounds, ops });
      }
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
    } else if (paint.radialGradient) {
      const rg = paint.radialGradient;
      const colors = Array.from(rg.colors, (c) => argbToColor4f(ck, c));
      const shader = ck.Shader.MakeRadialGradient(
        [rg.cx, rg.cy],
        rg.radius,
        colors,
        Array.from(rg.positions),
        ck.TileMode.Clamp,
      );
      skPaint.setShader(shader);
      disposables.push(shader);
    }
    if (paint.blurSigma !== null && paint.blurSigma > 0) {
      const maskFilter = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, paint.blurSigma, true);
      skPaint.setMaskFilter(maskFilter);
      disposables.push(maskFilter);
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

  private buildPath(verbs: Uint8Array, points: Float32Array) {
    const path = new this.ck.Path();
    let pi = 0;
    for (let vi = 0; vi < verbs.length; vi++) {
      const verb = verbs[vi];
      if (verb === 0) {
        path.moveTo(points[pi], points[pi + 1]);
        pi += 2;
      } else if (verb === 1) {
        path.lineTo(points[pi], points[pi + 1]);
        pi += 2;
      } else if (verb === 2) {
        path.quadTo(points[pi], points[pi + 1], points[pi + 2], points[pi + 3]);
        pi += 4;
      } else if (verb === 3) {
        path.cubicTo(
          points[pi],
          points[pi + 1],
          points[pi + 2],
          points[pi + 3],
          points[pi + 4],
          points[pi + 5],
        );
        pi += 6;
      } else if (verb === 4) {
        path.close();
      }
    }
    return path;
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
        canvas.clipRect(
          op.rect,
          op.difference ? ck.ClipOp.Difference : ck.ClipOp.Intersect,
          op.antialias,
        );
        break;
      case "ClipRRect":
        canvas.clipRRect(
          ck.RRectXY(op.rect, op.rx, op.ry),
          op.difference ? ck.ClipOp.Difference : ck.ClipOp.Intersect,
          op.antialias,
        );
        break;
      case "ClipPath": {
        const path = this.buildPath(op.verbs, op.points);
        canvas.clipPath(
          path,
          op.difference ? ck.ClipOp.Difference : ck.ClipOp.Intersect,
          op.antialias,
        );
        path.delete();
        break;
      }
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
      case "DrawDRRect": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawDRRect(
          ck.RRectXY(op.outer, op.outerRx, op.outerRy),
          ck.RRectXY(op.inner, op.innerRx, op.innerRy),
          skPaint,
        );
        dispose();
        break;
      }
      case "DrawOval": {
        const { skPaint, dispose } = this.buildSkPaint(op.paint);
        canvas.drawOval(op.rect, skPaint);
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
        const path = this.buildPath(op.verbs, op.points);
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
        canvas.drawGlyphs(op.glyphs, op.positions, op.originX, op.originY, font, skPaint);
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
