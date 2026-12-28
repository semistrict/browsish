import CanvasKitInit, {
  type Canvas,
  type CanvasKit,
  type Font as SkFont,
  type GrDirectContext,
  type Image as SkImage,
  type ImageFilter,
  type Paint as SkPaint,
  type PictureRecorder,
  type SkPicture,
  type Surface,
  type Typeface,
} from "canvaskit-wasm";
import wasmUrl from "canvaskit-wasm/bin/canvaskit.wasm?url";

import type { AudioSyncClock } from "../audio/player";
import { decodeDisplayListOps, DisplayListOpStream } from "../bvs/codec";
import type {
  LazyDisplayListOps,
  Matrix2d,
  Paint,
  PaintOp,
  Rect,
  ServerMessage,
} from "../bvs/types";
import type { FramePrint, RenderHost } from "./host";
import {
  BandHashTracker,
  bandsDifferForRect,
  type BandHashContext,
  type BandHashSnapshot,
} from "./band_hash";
import { OffThreadImageDecoder } from "./image_decoder";
import { imageShaderMatrix, imageSourceRect, type ImageDimensions } from "./image_geometry";
import {
  describeOp,
  mapRect,
  opDraws,
  opLocalBounds,
  rectsIntersect,
  type LayerPainters,
  type OpPainter,
} from "./paint_probe";
import { ScrollPredictor, type ScrollPredictorState } from "./scroll";
import {
  computeTileGrid,
  GPU_TILE_BUDGET_BYTES,
  GpuTileCache,
  LayerStabilityTracker,
  MIN_TILED_OP_COUNT,
  type TileGrid,
  tileKey,
} from "./tile_cache";
import {
  KineticScroller,
  ViewZoomController,
  type KineticState,
  type ViewZoomState,
} from "./touch";
import { type Glyphs, TypingAhead, type TypingCounts, type TypingOverlay } from "./typing";
import { computeMultiplayerSceneFit, computeSceneFit, type SceneFit } from "./viewport";

export type RenderMode = "MainThread" | "OffscreenWorker";
export type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;

/** Exact scroll & document-to-viewport camera transform composited for a frame. */
export interface FrameScrollSnapshot {
  localX: number;
  localY: number;
  mpScrollY: number;
  viewScale: number;
  viewOriginX: number;
  viewOriginY: number;
}

/** How a scene maps onto the canvas: its CSS size, the viewer's zoom, and how the scene fits. */
/**
 * Drawing one layer of a scene alone, to see what it paints (`paintersIn`): on a transparent
 * canvas, without the layer's opacity or blending, and with `payload` drawing a display list
 * layer's content in place of its picture.
 */
interface LayerProbe {
  layer: number;
  payload?: (canvas: Canvas) => void;
}

/** A display list operation run at most this many times to test whether it paints a region. */
const MAX_PROBED_OPS = 600;

/** Ops compiled per budget check during incremental DisplayList compilation. */
const COMPILE_CHUNK_OPS = 128;

/**
 * Cap new GPU strip-tile FBO allocations per frame so cold loads, resizes, and fast scroll
 * jumps never trigger a burst of WebKit GPU-process glCheckFramebufferStatus stalls.
 */
const MAX_NEW_TILES_PER_FRAME = 2;
const NEW_TILE_BUDGET_MS = 4;

interface PrewarmTileCandidate {
  dlId: bigint;
  pic: SkPicture;
  grid: TileGrid;
  tx: number;
  ty: number;
  effSx: number;
  effSy: number;
}

interface PictureMeta {
  cullRect: Rect;
  hasNonSrcOver: boolean;
  opCount: number;
  bandHashes: BandHashSnapshot;
}

/** Maximum time to hold a resized DisplayList waiting for its accompanying SceneFrame. */
const STAGED_RESIZE_MAX_MS = 120;

interface DisplayListSource {
  bounds: Rect;
  ops: PaintOp[];
  lazyOps?: LazyDisplayListOps;
  receivedAtSceneCounter: number;
}

interface StagedPicture {
  pic: SkPicture;
  bandHashes: BandHashSnapshot;
  opCount: number;
  stagedAtMs: number;
}

function rectsDiffer(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a[0] - b[0]) > 0.5 ||
    Math.abs(a[1] - b[1]) > 0.5 ||
    Math.abs(a[2] - b[2]) > 0.5 ||
    Math.abs(a[3] - b[3]) > 0.5
  );
}

interface DisplayListDependent extends DisplayListSource {
  id: bigint;
  gen: number;
}

interface ActiveCompile {
  id: bigint;
  gen: number;
  source: DisplayListSource;
  stream: DisplayListOpStream | null;
  opCount: number;
  index: number;
  bandTracker: BandHashTracker;
  recorder: PictureRecorder;
  canvas: Canvas;
}

interface CompositeCamera {
  cssW: number;
  cssH: number;
  zoom: ViewZoomState;
  fit: SceneFit;
  /** The scene matches the resize being waited for; presenting it ends the wait. */
  resizeArrived: boolean;
}

/**
 * The renderer's own state that its inputs do not rebuild: where the viewer scrolled and
 * zoomed, a fling in flight, a resize awaiting the remote reflow. Together with the resources
 * and scene it holds, it is what a replay must start from (see `recorder/`).
 */
export interface RendererState {
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  pendingResizeUntilMs: number;
  pendingResizeW: number;
  pendingResizeH: number;
  lastLocalScrollMs: number;
  sceneFrameCounter: number;
  scroll: ScrollPredictorState;
  zoom: ViewZoomState;
  kinetic: KineticState;
  kineticAnchorX: number;
  kineticAnchorY: number;
  kineticLastTickMs: number;
  /** Whether the next frame draws. */
  dirty: boolean;
  multiplayerActive: boolean;
  mpScrollY: number;
}

/** One CanvasKit per JS realm: every renderer in it (page, popups, replays) shares it. */
let canvasKit: Promise<CanvasKit> | null = null;
function loadCanvasKit(): Promise<CanvasKit> {
  canvasKit ??= CanvasKitInit({ locateFile: () => wasmUrl });
  return canvasKit;
}

/** A small RGBA copy of what the renderer draws (`snapshotThumb`). */
export interface Thumb {
  width: number;
  height: number;
  rgba: Uint8Array;
  /** The scene it shows. */
  frameSeq: number;
}

export interface RenderStats {
  mode: RenderMode;
  backend: "WebGL2" | "Software";
  fps: number;
  lastCompositeMs: number;
  peakCompositeMs: number;
  lastCompileMs: number;
  peakCompileMs: number;
  lastImageDecodeMs: number;
  peakImageDecodeMs: number;
  lastWireDecodeMs: number;
  peakWireDecodeMs: number;
  renderP95Ms: number;
  renderMaxMs: number;
  renderJankFrames: number;
  fontsCached: number;
  imagesCached: number;
  picturesCached: number;
  lastSceneLayers: number;
  wireBytesTotal: number;
  wireBytesPerSec: number;
  frameSeq: bigint;
  externalTexturesCached: number;
  externalVideoFramesReceived: number;
  externalVideoFramesDecoded: number;
  lastExternalVideoCodec: number;
  tileCacheHits: number;
  tileCacheMisses: number;
  tileCacheSize: number;
  /** How drawing the letters typed before the page does went. */
  typing: TypingCounts;
}

type SceneFrameMsg = Extract<ServerMessage, { kind: "SceneFrame" }>;

/** Of a text caret, in CSS px. */
const CARET_WIDTH = 1;

const IMAGE_MIME: Record<number, string> = {
  0: "image/png",
  1: "image/jpeg",
  2: "image/webp",
  3: "image/avif",
};

/** Where Chromium draws the caret of text that starts at `left` and ends at `x`. */
function caretAt(x: number, left: number): number {
  return Math.round(left + Math.round(x - left - CARET_WIDTH / 2));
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
    case 18:
      return ck.BlendMode.ColorDodge;
    case 19:
      return ck.BlendMode.ColorBurn;
    case 20:
      return ck.BlendMode.HardLight;
    case 21:
      return ck.BlendMode.SoftLight;
    case 22:
      return ck.BlendMode.Difference;
    case 23:
      return ck.BlendMode.Exclusion;
    case 24:
      return ck.BlendMode.Hue;
    case 25:
      return ck.BlendMode.Saturation;
    case 26:
      return ck.BlendMode.Color;
    case 27:
      return ck.BlendMode.Luminosity;
    default:
      return ck.BlendMode.SrcOver;
  }
}

function toTileMode(ck: CanvasKit, mode: number) {
  switch (mode) {
    case 1:
      return ck.TileMode.Repeat;
    case 2:
      return ck.TileMode.Mirror;
    case 3:
      return ck.TileMode.Decal;
    default:
      return ck.TileMode.Clamp;
  }
}

function toMat3(m: Matrix2d): number[] {
  return [m[0], m[1], m[2], m[3], m[4], m[5], 0, 0, 1];
}

function isIdentityMat(m: Matrix2d): boolean {
  return (
    m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 && m[4] === 1 && m[5] === 0
  );
}

export class BrowsishRenderer {
  private ck: CanvasKit;
  private canvasEl: RenderCanvas;
  private surface: Surface;
  private grContext: GrDirectContext | null;
  private mode: RenderMode;
  private backend: "WebGL2" | "Software";
  private useNativeImageDecode: boolean;
  private forceSoftware: boolean;
  private dpr = 1;
  private pendingResizeUntilMs = 0;
  private pendingResizeW = 0;
  private pendingResizeH = 0;
  private multiplayerActive = false;
  private mpScrollY = 0;

  private typefaces = new Map<bigint, Typeface>();
  private fallbackTypeface: Typeface | null = null;
  private fontVersions = new Map<bigint, number>();
  private pendingFonts = new Map<bigint, ArrayBuffer>();
  private images = new Map<bigint, SkImage>();
  private imageDeclaredDims = new Map<bigint, ImageDimensions>();
  private externalTextures = new Map<bigint, SkImage>();
  private externalVideoFrames = new Map<bigint, VideoFrame>();
  private externalSurfaceLastSeenFrame = new Map<bigint, { frameNo: number; atMs: number }>();
  private sceneFrameCounter = 0;
  private videoDecoders = new Map<
    bigint,
    {
      codec: string;
      width: number;
      height: number;
      gotKeyframe: boolean;
      passthrough: boolean;
      configSeq: number;
      wantedPtsUs: number | null;
      hasPresented: boolean;
      pausedOffscreen: boolean;
      pendingFrames: VideoFrame[];
      encodedQueue: Array<{ isKeyframe: boolean; timestampUs: number; data: Uint8Array }>;
      pendingPresents: Array<{ ptsUs: number; serverTimeMs: number; arrivalEpochMs: number }>;
      decoder: VideoDecoder;
    }
  >();
  private audioSync: AudioSyncClock = {
    active: false,
    hasServerClock: false,
    offsetMs: 0,
    delayMs: 0,
    activeUntilEpochMs: 0,
  };
  private onKeyframeRequest: ((surfaceId: bigint) => void) | null = null;
  private externalVideoFramesReceived = 0;
  private externalVideoFramesDecoded = 0;
  private lastExternalVideoCodec = -1;
  private dlGeneration = new Map<bigint, number>();
  private nextDlGen = 1;
  private pendingImageDependents = new Map<bigint, DisplayListDependent[]>();
  private pictureDependents = new Map<bigint, DisplayListDependent[]>();
  private pendingBitmapUploads = new Map<
    bigint,
    { bitmap: ImageBitmap; declaredDims: ImageDimensions }
  >();
  private pendingDisplayLists = new Map<bigint, DisplayListSource>();
  private activeCompile: ActiveCompile | null = null;
  private pictures = new Map<bigint, SkPicture>();
  private pictureMeta = new Map<bigint, PictureMeta>();
  private stagedResizedPictures = new Map<bigint, StagedPicture>();
  private tileCache: GpuTileCache<SkImage>;
  private readonly layerStability = new LayerStabilityTracker();
  private readonly bandHashCtx: BandHashContext = {
    hasImage: (imageId) => this.images.has(imageId),
    fontVersion: (fontId) => this.fontVersions.get(fontId) ?? 0,
    pictureVersion: (dlId) => this.dlGeneration.get(dlId) ?? 0,
  };
  private lastScrollDirY = 1;
  private frameRasterizedTiles = 0;
  private prewarmCandidate: PrewarmTileCandidate | null = null;
  private imageDecoder: OffThreadImageDecoder;
  private fontCache = new Map<bigint, Map<number, SkFont>>();
  private fontCacheCount = 0;
  private lastFontKeyId = -2n;
  private lastFontKeySize = -1;
  private lastFont: SkFont | null = null;
  private scratchPaint: SkPaint;
  private scratchAA = true;
  private scratchColor = 0xff000000;
  private scratchStroke = false;
  private scratchStrokeWidth = 0;
  private scratchBlendMode = 0;
  private tilePaint: SkPaint;
  private layerPaint: SkPaint;
  private blurFilterCache = new Map<string, ImageFilter>();
  private readonly color4fBuf = new Float32Array(4);
  private readonly rrectBufA = new Float32Array(12);
  private readonly rrectBufB = new Float32Array(12);
  private readonly tileSrcRect = new Float32Array(4);
  private readonly mat3Buf = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  private gradColorBuf = new Float32Array(16);
  private pathVerbBuf = new Uint8Array(64);
  private readonly bvsToSkVerb: Uint8Array;
  private latestScene: SceneFrameMsg | null = null;
  private dirty = false;
  private lastLocalScrollMs = 0;

  readonly scroll = new ScrollPredictor();
  readonly typing = new TypingAhead();
  /** The page right of the caret of `line`: what is behind the letters. One px wide. */
  private blankColumn: { line: TypingOverlay["line"]; key: string; image: SkImage } | null = null;
  private readonly viewZoom = new ViewZoomController();
  private cssWidth = 0;
  private cssHeight = 0;
  private readonly kinetic = new KineticScroller();
  private kineticAnchorX = 0;
  private kineticAnchorY = 0;
  private kineticLastTickMs = 0;
  private onKineticStep: ((x: number, y: number, dx: number, dy: number) => void) | null = null;
  private onFrameTick: ((now: number) => void) | null = null;
  private onWillComposite: ((snap: FrameScrollSnapshot) => void) | null = null;
  private onDrawn: ((cssWidth: number, cssHeight: number) => void) | null = null;
  private drawnSinceResize = false;
  /** Each display list's operations, kept for `paintersIn` in replays; null live. */
  private retainedOps: Map<bigint, PaintOp[]> | null = null;

  // Perf counters
  private wireBytesTotal = 0;
  private wireBytesWindow = 0;
  private wireBytesPerSec = 0;
  private framesInWindow = 0;
  private fps = 0;
  private lastWindowTime = performance.now();
  private lastCompositeMs = 0;
  private peakCompositeMs = 0;
  private lastCompileMs = 0;
  private peakCompileMs = 0;
  private lastImageDecodeMs = 0;
  private peakImageDecodeMs = 0;
  private lastWireDecodeMs = 0;
  private peakWireDecodeMs = 0;
  private renderRafDeltas: number[] = [];
  private lastRenderRafMs = 0;
  private renderMaxGapMs = 0;
  private renderJankFrames = 0;
  private readonly stopFrames: () => void;

  private constructor(
    private readonly host: RenderHost,
    ck: CanvasKit,
    canvasEl: RenderCanvas,
    surface: Surface,
    grContext: GrDirectContext | null,
    mode: RenderMode,
    backend: "WebGL2" | "Software",
    useNativeImageDecode: boolean,
    forceSoftware: boolean,
    preferImageWorker: boolean,
  ) {
    this.ck = ck;
    this.canvasEl = canvasEl;
    this.surface = surface;
    this.grContext = grContext;
    this.mode = mode;
    this.backend = backend;
    this.useNativeImageDecode = useNativeImageDecode;
    this.forceSoftware = forceSoftware;
    this.scratchPaint = new ck.Paint();
    this.scratchPaint.setAntiAlias(true);
    this.scratchPaint.setColor(this.fillColor4f(0xff000000));
    this.scratchPaint.setStyle(ck.PaintStyle.Fill);
    this.scratchPaint.setBlendMode(ck.BlendMode.SrcOver);
    this.tilePaint = new ck.Paint();
    this.layerPaint = new ck.Paint();
    this.bvsToSkVerb = new Uint8Array([
      ck.MOVE_VERB,
      ck.LINE_VERB,
      ck.QUAD_VERB,
      ck.CUBIC_VERB,
      ck.CLOSE_VERB,
    ]);
    const isSmallScreen =
      typeof screen !== "undefined" && Math.min(screen.width, screen.height) < 600;
    this.tileCache = new GpuTileCache<SkImage>(
      isSmallScreen ? GPU_TILE_BUDGET_BYTES.phone : GPU_TILE_BUDGET_BYTES.desktop,
    );
    this.imageDecoder = new OffThreadImageDecoder(
      preferImageWorker && useNativeImageDecode && mode === "MainThread",
    );
    if (backend === "WebGL2") {
      this.prewarmShaders();
    }
    this.stopFrames = host.frames((now) => this.frame(now));
  }

  /**
   * Compiles Skia Ganesh's core WebGL2/Metal shader pipelines once on startup into a tiny
   * scratch surface so scrolling into unseen shapes, rounded-rect clips, images, gradients,
   * or SaveLayer blends never triggers 80-120ms synchronous shader-compile hitches mid-scroll.
   */
  /**
   * CanvasKit 0.40's `Surface.prototype.makeSurface` assigns `t.be = this.be` without
   * null-checking `this._makeSurface(info)`, throwing `Cannot set properties of null (setting 'be')`
   * whenever offscreen texture creation fails (e.g. oversized tile or transient WebGL failure).
   */
  private safeMakeSurface(info: Parameters<Surface["makeSurface"]>[0]): Surface | null {
    if (
      !Number.isFinite(info.width) ||
      !Number.isFinite(info.height) ||
      info.width <= 0 ||
      info.height <= 0 ||
      info.width > 8192 ||
      info.height > 8192
    ) {
      return null;
    }
    try {
      return this.surface.makeSurface(info) ?? null;
    } catch {
      return null;
    }
  }

  private prewarmShaders(): void {
    const ck = this.ck;
    let scratch: Surface | null = null;
    try {
      scratch = this.safeMakeSurface({
        width: 32,
        height: 32,
        colorType: ck.ColorType.RGBA_8888,
        alphaType: ck.AlphaType.Premul,
        colorSpace: ck.ColorSpace.SRGB,
      });
      if (!scratch) return;
      const c = scratch.getCanvas();
      c.clear(ck.TRANSPARENT);

      // 1. Solid fills (non-AA kSrc background, AA SrcOver rect/rrect/drrect/oval/circle/line, stroke)
      c.drawRect([0, 0, 32, 32], this.applySolidScratchPaint(0xffffffff, false, false, 0, 4));
      c.drawRect([2, 2, 14, 14], this.applySolidScratchPaint(0x80224466, true, false, 0, 0));
      c.drawRRect(
        this.fillRRect(this.rrectBufA, [2, 2, 28, 28], 6, 6),
        this.applySolidScratchPaint(0xff112233, true, false, 0, 0),
      );
      c.drawRRect(
        this.fillRRect(this.rrectBufA, [4, 4, 26, 26], 4, 4),
        this.applySolidScratchPaint(0xff334455, true, true, 1.5, 0),
      );
      c.drawDRRect(
        this.fillRRect(this.rrectBufA, [2, 2, 30, 30], 6, 6),
        this.fillRRect(this.rrectBufB, [5, 5, 27, 27], 3, 3),
        this.applySolidScratchPaint(0xff222222, true, false, 0, 0),
      );
      c.drawOval([4, 6, 28, 26], this.applySolidScratchPaint(0xff225588, true, false, 0, 0));
      c.drawCircle(16, 16, 8, this.applySolidScratchPaint(0xffcc0000, true, false, 0, 0));
      c.drawLine(2, 2, 30, 30, this.applySolidScratchPaint(0xff111111, true, true, 1, 0));

      // 2. Curved path fill + stroke + clipPath
      const builder = new ck.PathBuilder();
      builder.moveTo(4, 24);
      builder.cubicTo(8, 4, 24, 4, 28, 24);
      builder.close();
      const path = builder.detach();
      builder.delete();
      c.drawPath(path, this.applySolidScratchPaint(0xff000000, true, false, 0, 0));
      c.drawPath(path, this.applySolidScratchPaint(0xff444444, true, true, 2, 0));
      c.save();
      c.clipPath(path, ck.ClipOp.Intersect, true);
      c.drawRect([0, 0, 32, 32], this.applySolidScratchPaint(0x80004488, true, false, 0, 0));
      c.restore();
      path.delete();

      // 3. Linear & radial gradient fills
      const gradPaint = new ck.Paint();
      gradPaint.setAntiAlias(true);
      const linGrad = ck.Shader.MakeLinearGradient(
        [0, 0],
        [32, 32],
        new Float32Array([0, 0, 0, 1, 1, 1, 1, 0]),
        [0, 1],
        ck.TileMode.Clamp,
      );
      if (linGrad) {
        gradPaint.setShader(linGrad);
        c.drawRect([0, 0, 32, 32], gradPaint);
        linGrad.delete();
      }
      const radGrad = ck.Shader.MakeRadialGradient(
        [16, 16],
        16,
        new Float32Array([0, 0, 0, 1, 1, 1, 1, 0]),
        [0, 1],
        ck.TileMode.Clamp,
      );
      if (radGrad) {
        gradPaint.setShader(radGrad);
        c.drawRect([0, 0, 32, 32], gradPaint);
        radGrad.delete();
      }
      gradPaint.delete();

      // 4. Texture sampling (Nearest + Linear + ImageShader on RRect) with RRect clip
      const texImg = scratch.makeImageSnapshot();
      if (texImg) {
        c.save();
        c.clipRRect(
          this.fillRRect(this.rrectBufA, [2, 2, 30, 30], 5, 5),
          ck.ClipOp.Intersect,
          true,
        );
        c.drawImageRectOptions(
          texImg,
          [0, 0, 32, 32],
          [2, 2, 30, 30],
          ck.FilterMode.Linear,
          ck.MipmapMode.None,
          this.tilePaint,
        );
        c.drawImageRectOptions(
          texImg,
          [0, 0, 32, 32],
          [0, 0, 32, 32],
          ck.FilterMode.Nearest,
          ck.MipmapMode.None,
          this.tilePaint,
        );
        c.restore();
        const imgShader = texImg.makeShaderOptions(
          ck.TileMode.Clamp,
          ck.TileMode.Clamp,
          ck.FilterMode.Linear,
          ck.MipmapMode.None,
        );
        if (imgShader) {
          const imgPaint = new ck.Paint();
          imgPaint.setAntiAlias(true);
          imgPaint.setShader(imgShader);
          c.drawRRect(this.fillRRect(this.rrectBufA, [2, 2, 30, 30], 6, 6), imgPaint);
          imgPaint.delete();
          imgShader.delete();
        }
        texImg.delete();
      }

      // 5. Nested SaveLayer with opacity + DstIn mask + Gaussian blur
      const lp = this.layerPaint;
      lp.setAlphaf(0.8);
      lp.setBlendMode(ck.BlendMode.SrcOver);
      lp.setImageFilter(null);
      c.saveLayer(lp, [0, 0, 32, 32]);
      c.drawRect([4, 4, 28, 28], this.applySolidScratchPaint(0xff2266aa, true, false, 0, 0));
      lp.setAlphaf(1);
      lp.setBlendMode(ck.BlendMode.DstIn);
      c.saveLayer(lp, [0, 0, 32, 32]);
      c.drawCircle(16, 16, 10, this.applySolidScratchPaint(0xffffffff, true, false, 0, 0));
      c.restore();
      c.restore();

      const blur = this.getCachedBlurFilter(4, false);
      lp.setAlphaf(1);
      lp.setBlendMode(ck.BlendMode.SrcOver);
      lp.setImageFilter(blur);
      c.saveLayer(lp, [0, 0, 32, 32]);
      c.drawRect([8, 8, 24, 24], this.applySolidScratchPaint(0xff000000, true, false, 0, 0));
      c.restore();
      lp.setImageFilter(null);

      scratch.flush();
    } catch {
      // Best-effort warmup; never block renderer creation on mock/minimal GL environments.
    } finally {
      scratch?.delete();
    }
  }

  usesNativeImageDecode(): boolean {
    return this.useNativeImageDecode;
  }

  static async create(
    host: RenderHost,
    canvasEl: RenderCanvas,
    mode: RenderMode = "MainThread",
    useNativeImageDecode = false,
    forceSoftware = false,
    preferImageWorker = true,
  ): Promise<BrowsishRenderer> {
    const ck = await loadCanvasKit();
    const { surface, backend, grContext } = BrowsishRenderer.makeSurface(
      ck,
      canvasEl,
      forceSoftware,
      null,
    );
    return new BrowsishRenderer(
      host,
      ck,
      canvasEl,
      surface,
      grContext,
      mode,
      backend,
      useNativeImageDecode,
      forceSoftware,
      preferImageWorker,
    );
  }

  private static makeSurface(
    ck: CanvasKit,
    canvasEl: RenderCanvas,
    forceSoftware = false,
    existingGrContext: GrDirectContext | null = null,
  ): { surface: Surface; backend: "WebGL2" | "Software"; grContext: GrDirectContext | null } {
    if (!forceSoftware) {
      const w = Math.max(1, canvasEl.width);
      const h = Math.max(1, canvasEl.height);
      if (existingGrContext) {
        try {
          const reused = ck.MakeOnScreenGLSurface(existingGrContext, w, h, ck.ColorSpace.SRGB);
          if (reused) {
            return { surface: reused, backend: "WebGL2", grContext: existingGrContext };
          }
        } catch {
          // fall through to recreate context
        }
      }
      // Opaque WebGL2 backbuffer (alpha: 0) avoids full-screen RGBA alpha blending
      // in Safari/WebKit's compositor at 3x DPR (2.78M pixels/frame on iPhone).
      let grContext: GrDirectContext | null = null;
      let glSurface: Surface | null = null;
      try {
        const glHandle =
          ck.GetWebGLContext(canvasEl, { alpha: 0 }) || ck.GetWebGLContext(canvasEl);
        if (glHandle && glHandle > 0) {
          grContext = ck.MakeWebGLContext(glHandle);
          if (grContext) {
            glSurface = ck.MakeOnScreenGLSurface(grContext, w, h, ck.ColorSpace.SRGB);
          }
        }
      } catch {
        glSurface = null;
      }
      if (!glSurface) {
        if (grContext) {
          try {
            grContext.delete();
          } catch {
            // ignore
          }
          grContext = null;
        }
        try {
          glSurface = ck.MakeWebGLCanvasSurface(canvasEl, ck.ColorSpace.SRGB, { alpha: 0 });
        } catch {
          glSurface = null;
        }
        if (!glSurface) {
          try {
            glSurface = ck.MakeWebGLCanvasSurface(canvasEl);
          } catch {
            glSurface = null;
          }
        }
      }
      if (glSurface) {
        return { surface: glSurface, backend: "WebGL2", grContext };
      }
    }
    const swSurface = ck.MakeSWCanvasSurface(canvasEl);
    if (!swSurface) {
      throw new Error("CanvasKit failed to create WebGL2 or Software canvas surface");
    }
    return { surface: swSurface, backend: "Software", grContext: null };
  }

  setAudioSync(clock: AudioSyncClock): void {
    this.audioSync = { ...clock };
  }

  setMultiplayerActive(active: boolean): void {
    const changed = this.multiplayerActive !== active;
    this.multiplayerActive = active;
    if (!active && this.mpScrollY !== 0) {
      this.mpScrollY = 0;
      this.dirty = true;
    }
    if (active && this.pendingResizeUntilMs !== 0) {
      this.pendingResizeUntilMs = 0;
      this.dirty = true;
    } else if (changed) {
      this.dirty = true;
    }
  }

  setMultiplayerScroll(scrollY: number): void {
    const next = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
    if (Math.abs(next - this.mpScrollY) > 0.01) {
      this.mpScrollY = next;
      this.dirty = true;
    }
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.dpr = dpr || 1;
    this.cssWidth = Math.max(1, cssWidth);
    this.cssHeight = Math.max(1, cssHeight);
    this.viewZoom.setViewport(this.cssWidth, this.cssHeight);
    // Keep the existing scene pinned 1:1 at top-left on the page's clearColor while
    // waiting for the remote browser to reflow, avoiding pillarbox/scale jumps in solo mode.
    // In multiplayer, the shared envelope viewport may intentionally remain larger than this
    // viewer, so fit immediately without stalling.
    this.pendingResizeUntilMs = this.multiplayerActive ? 0 : this.host.now() + 900;
    this.pendingResizeW = this.cssWidth;
    this.pendingResizeH = this.cssHeight;
    this.drawnSinceResize = false;
    const pxW = Math.max(1, Math.round(this.cssWidth * this.dpr));
    const pxH = Math.max(1, Math.round(this.cssHeight * this.dpr));
    if (this.canvasEl.width !== pxW || this.canvasEl.height !== pxH) {
      this.canvasEl.width = pxW;
      this.canvasEl.height = pxH;
      this.surface.delete();
      const next = BrowsishRenderer.makeSurface(
        this.ck,
        this.canvasEl,
        this.forceSoftware,
        this.grContext,
      );
      this.surface = next.surface;
      this.backend = next.backend;
      if (this.grContext && this.grContext !== next.grContext) {
        this.tileCache.clear();
        try {
          this.grContext.delete();
        } catch {
          // ignore
        }
      }
      this.grContext = next.grContext;
    }
    // Synchronously composite into the freshly resized backbuffer before returning so
    // OffscreenCanvas/WebGL never commits an unrendered black frame.
    if (this.latestScene) {
      this.dirty = false;
      this.composite(this.latestScene);
    } else {
      this.dirty = true;
    }
  }

  setViewZoom(
    scale: number,
    originX?: number,
    originY?: number,
    panDx = 0,
    panDy = 0,
  ): ViewZoomState {
    const next = this.viewZoom.setZoom(scale, originX, originY, panDx, panDy);
    this.dirty = true;
    return next;
  }

  setViewZoomState(scale: number, panX: number, panY: number): ViewZoomState {
    const next = this.viewZoom.setState(scale, panX, panY);
    this.dirty = true;
    return next;
  }

  getViewZoom(): ViewZoomState {
    return this.viewZoom.getState();
  }

  resetViewZoom(): ViewZoomState {
    const next = this.viewZoom.reset();
    this.dirty = true;
    return next;
  }

  resetPeaks(): void {
    this.peakCompositeMs = 0;
    this.peakCompileMs = 0;
    this.peakImageDecodeMs = 0;
    this.peakWireDecodeMs = 0;
    this.renderRafDeltas.length = 0;
    this.lastRenderRafMs = 0;
    this.renderMaxGapMs = 0;
    this.renderJankFrames = 0;
    this.tileCache.hits = 0;
    this.tileCache.misses = 0;
  }

  recordWireBytes(bytes: number, decodeMs = 0): void {
    this.wireBytesTotal += bytes;
    this.wireBytesWindow += bytes;
    if (decodeMs > 0) {
      this.lastWireDecodeMs = decodeMs;
      if (decodeMs > this.peakWireDecodeMs) this.peakWireDecodeMs = decodeMs;
    }
  }

  markDirty(): void {
    this.dirty = true;
  }

  noteLocalScroll(deltaY = 0): void {
    this.lastLocalScrollMs = this.host.now();
    if (deltaY > 0.5) this.lastScrollDirY = 1;
    else if (deltaY < -0.5) this.lastScrollDirY = -1;
  }

  setKineticStepHandler(fn: (x: number, y: number, dx: number, dy: number) => void): void {
    this.onKineticStep = fn;
  }

  /** Runs `fn` once per display frame with the frame's time, after the fling's step. */
  setFrameTickHandler(fn: (now: number) => void): void {
    this.onFrameTick = fn;
  }

  /** Calls `handler` once after each resize: when the scene is drawn whole at the new size. */
  setDrawnHandler(handler: (cssWidth: number, cssHeight: number) => void): void {
    this.onDrawn = handler;
  }

  setKeyframeRequestHandler(handler: ((surfaceId: bigint) => void) | null): void {
    this.onKeyframeRequest = handler;
  }

  setWillCompositeHandler(handler: ((snap: FrameScrollSnapshot) => void) | null): void {
    this.onWillComposite = handler;
  }

  startFling(x: number, y: number, vxPxPerMs: number, vyPxPerMs: number): boolean {
    this.kineticAnchorX = x;
    this.kineticAnchorY = y;
    this.kineticLastTickMs = this.host.now();
    const ok = this.kinetic.setVelocity(vxPxPerMs, vyPxPerMs);
    if (ok) {
      this.lastLocalScrollMs = this.kineticLastTickMs;
      if (vyPxPerMs > 0.01) this.lastScrollDirY = 1;
      else if (vyPxPerMs < -0.01) this.lastScrollDirY = -1;
    }
    return ok;
  }

  cancelFling(): void {
    this.kinetic.cancel();
  }

  private evictFontCacheFor(fontId?: bigint): void {
    this.lastFontKeyId = -2n;
    this.lastFontKeySize = -1;
    this.lastFont = null;
    if (fontId === undefined) {
      for (const sizes of this.fontCache.values()) {
        for (const f of sizes.values()) f.delete();
      }
      this.fontCache.clear();
      this.fontCacheCount = 0;
      return;
    }
    const sizes = this.fontCache.get(fontId);
    if (!sizes) return;
    for (const f of sizes.values()) f.delete();
    this.fontCacheCount = Math.max(0, this.fontCacheCount - sizes.size);
    this.fontCache.delete(fontId);
  }

  private getCachedFont(fontId: bigint, size: number): SkFont {
    const resolved = this.typefaces.get(fontId);
    const keyId = resolved ? fontId : -1n;
    const sizeQ = Math.round(size * 100);
    if (keyId === this.lastFontKeyId && sizeQ === this.lastFontKeySize && this.lastFont) {
      return this.lastFont;
    }
    let sizes = this.fontCache.get(keyId);
    const existing = sizes?.get(sizeQ);
    if (existing) {
      this.lastFontKeyId = keyId;
      this.lastFontKeySize = sizeQ;
      this.lastFont = existing;
      return existing;
    }
    if (this.fontCacheCount > 256) {
      this.evictFontCacheFor();
      sizes = undefined;
    }
    if (!sizes) {
      sizes = new Map();
      this.fontCache.set(keyId, sizes);
    }
    const tf = resolved ?? this.fallbackTypeface;
    const font = new this.ck.Font(tf, size);
    font.setSubpixel(true);
    sizes.set(sizeQ, font);
    this.fontCacheCount += 1;
    this.lastFontKeyId = keyId;
    this.lastFontKeySize = sizeQ;
    this.lastFont = font;
    return font;
  }

  private isActivelyScrolling(nowMs: number): boolean {
    return this.kinetic.isActive() || nowMs - this.lastLocalScrollMs < 100;
  }

  private installFont(fontId: bigint, data: ArrayBuffer): void {
    const tf = this.ck.Typeface.MakeTypefaceFromData(data);
    if (tf) {
      const prev = this.typefaces.get(fontId);
      this.evictFontCacheFor(fontId);
      this.typefaces.set(fontId, tf);
      this.fontVersions.set(fontId, (this.fontVersions.get(fontId) ?? 0) + 1);
      if (!this.fallbackTypeface || this.fallbackTypeface === prev) {
        this.fallbackTypeface = tf;
        this.evictFontCacheFor(-1n);
      }
      if (prev) prev.delete();
    }
  }

  private flushPendingFonts(budgetMs: number): boolean {
    if (this.pendingFonts.size === 0) return false;
    const budget = this.host.budget(budgetMs);
    let parsed = 0;
    while (budget.more(parsed) && this.pendingFonts.size > 0) {
      const first = this.pendingFonts.entries().next();
      if (first.done) break;
      const [fontId, data] = first.value;
      this.pendingFonts.delete(fontId);
      this.installFont(fontId, data);
      parsed += 1;
    }
    budget.end(parsed);
    if (this.pendingFonts.size > 0) {
      this.dirty = true;
    }
    return parsed > 0;
  }

  handleMessage(msg: ServerMessage, predecodedBitmap?: Promise<ImageBitmap>): void {
    switch (msg.kind) {
      case "DefineFont": {
        const copy = new Uint8Array(msg.data).buffer;
        if (this.isActivelyScrolling(this.host.now())) {
          this.pendingFonts.set(msg.fontId, copy);
          this.dirty = true;
        } else {
          this.pendingFonts.delete(msg.fontId);
          this.installFont(msg.fontId, copy);
        }
        break;
      }
      case "DefineImage": {
        const declaredDims: ImageDimensions = [msg.width, msg.height];
        this.imageDeclaredDims.set(msg.imageId, declaredDims);
        if (msg.encoding === 4) {
          const t0 = performance.now();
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
          if (img) this.commitDecodedImage(msg.imageId, img);
          this.recordImageDecodeMs(performance.now() - t0);
        } else if (
          predecodedBitmap ||
          (this.useNativeImageDecode && typeof createImageBitmap === "function")
        ) {
          // Off-thread native PNG/JPEG/WebP/AVIF decode + budgeted per-frame GPU texture upload
          // so image bursts on heavy news pages never stall a single WebGL2 frame.
          const imageId = msg.imageId;
          const mime = IMAGE_MIME[msg.encoding] ?? "image/png";
          const decodePromise = predecodedBitmap ?? this.imageDecoder.decode(msg.data, mime);
          this.host.settle(
            decodePromise,
            (bitmap) => {
              // The tuple also identifies the definition that started this decode.
              if (this.imageDeclaredDims.get(imageId) !== declaredDims) {
                bitmap.close();
                return;
              }
              const prevQueued = this.pendingBitmapUploads.get(imageId);
              if (prevQueued) prevQueued.bitmap.close();
              this.pendingBitmapUploads.set(imageId, { bitmap, declaredDims });
              this.dirty = true;
            },
            () => {
              if (this.imageDeclaredDims.get(imageId) === declaredDims) {
                this.pendingImageDependents.delete(imageId);
              }
            },
          );
        } else {
          const t0 = performance.now();
          const img = this.ck.MakeImageFromEncoded(msg.data);
          if (img) this.commitDecodedImage(msg.imageId, img);
          this.recordImageDecodeMs(performance.now() - t0);
        }
        break;
      }
      case "DefineDisplayList": {
        // Coalesce burst updates for the same displayListId and compile inside
        // the rAF render loop with a per-frame time budget so scrolling stays smooth.
        if (this.activeCompile?.id === msg.displayListId) {
          this.activeCompile.recorder.delete();
          this.activeCompile = null;
        }
        this.pendingDisplayLists.set(msg.displayListId, {
          bounds: msg.bounds,
          ops: msg.ops,
          lazyOps: msg.lazyOps,
          receivedAtSceneCounter: this.sceneFrameCounter,
        });
        if (this.retainedOps) {
          this.retainedOps.set(
            msg.displayListId,
            msg.lazyOps ? decodeDisplayListOps(msg.lazyOps) : msg.ops,
          );
        }
        this.dirty = true;
        break;
      }
      case "EvictResources": {
        for (const id of msg.fonts) {
          this.pendingFonts.delete(id);
          this.fontVersions.delete(id);
          const prev = this.typefaces.get(id);
          this.evictFontCacheFor(id);
          this.typefaces.delete(id);
          if (prev) {
            if (this.fallbackTypeface === prev) {
              this.fallbackTypeface = this.typefaces.values().next().value ?? null;
              this.evictFontCacheFor(-1n);
            }
            prev.delete();
          }
        }
        for (const id of msg.images) {
          this.imageDeclaredDims.delete(id);
          const queued = this.pendingBitmapUploads.get(id);
          if (queued) {
            queued.bitmap.close();
            this.pendingBitmapUploads.delete(id);
          }
          this.images.get(id)?.delete();
          this.images.delete(id);
          this.pendingImageDependents.delete(id);
        }
        for (const id of msg.displayLists) {
          if (this.activeCompile?.id === id) {
            this.activeCompile.recorder.delete();
            this.activeCompile = null;
          }
          this.pendingDisplayLists.delete(id);
          const staged = this.stagedResizedPictures.get(id);
          if (staged) {
            staged.pic.delete();
            this.stagedResizedPictures.delete(id);
          }
          this.dlGeneration.delete(id);
          this.tileCache.invalidateDisplayList(id);
          this.layerStability.delete(id);
          this.pictures.get(id)?.delete();
          this.pictures.delete(id);
          this.pictureMeta.delete(id);
          this.pictureDependents.delete(id);
          this.retainedOps?.delete(id);
        }
        break;
      }
      case "ConfigureExternalVideo": {
        this.handleConfigureExternalVideo(msg);
        break;
      }
      case "UpdateExternalTexture": {
        this.handleExternalTexture(msg, predecodedBitmap);
        break;
      }
      case "PresentExternalTexture": {
        this.handlePresentExternalTexture(msg);
        break;
      }
      case "DefineAlphabet":
        this.typing.defineAlphabet(msg.alphabetId, msg);
        break;
      case "SceneFrame": {
        this.latestScene = msg;
        this.sceneFrameCounter += 1;
        this.flushStagedResizedPictures();
        const nowMs = this.host.now();
        this.scroll.syncFromServer(msg.scrollNodes, msg.ackInputSeq, nowMs);
        this.typing.scene(msg.textCaret);
        // Touch active display lists in Map insertion order (LRU) so background tabs'
        // SkPictures are retained across tab switches without desyncing ClientKnownResources.
        for (const l of msg.layers) {
          if (l.payload.kind === "DisplayList") {
            const id = l.payload.displayListId;
            const pic = this.pictures.get(id);
            if (pic) {
              this.pictures.delete(id);
              this.pictures.set(id, pic);
            }
          } else if (l.payload.kind === "ExternalTexture") {
            this.externalSurfaceLastSeenFrame.set(l.payload.surfaceId, {
              frameNo: this.sceneFrameCounter,
              atMs: nowMs,
            });
          }
        }
        // Release removed external video surfaces/decoders once absent for >60 frames and >10s
        if (this.externalTextures.size > 0 || this.videoDecoders.size > 0) {
          const allSurfaces = new Set<bigint>([
            ...this.externalTextures.keys(),
            ...this.videoDecoders.keys(),
          ]);
          for (const sid of allSurfaces) {
            const seen = this.externalSurfaceLastSeenFrame.get(sid);
            if (
              seen &&
              this.sceneFrameCounter - seen.frameNo > 60 &&
              nowMs - seen.atMs > 10_000
            ) {
              this.externalTextures.get(sid)?.delete();
              this.externalTextures.delete(sid);
              this.externalVideoFrames.get(sid)?.close();
              this.externalVideoFrames.delete(sid);
              const dec = this.videoDecoders.get(sid);
              if (dec) {
                for (const pf of dec.pendingFrames) pf.close();
                dec.pendingFrames.length = 0;
                if (dec.decoder.state !== "closed") dec.decoder.close();
              }
              this.videoDecoders.delete(sid);
              this.externalSurfaceLastSeenFrame.delete(sid);
            }
          }
        }
        if (this.pictures.size > 4096) {
          const activeIds = new Set<bigint>();
          for (const l of msg.layers) {
            if (l.payload.kind === "DisplayList") activeIds.add(l.payload.displayListId);
          }
          for (const [id, pic] of this.pictures.entries()) {
            if (this.pictures.size <= 3072) break;
            // Retain PictureShader child display lists (>= 0x5000...) alongside active layers.
            if (!activeIds.has(id) && id < 0x5000000000000000n) {
              this.tileCache.invalidateDisplayList(id);
              pic.delete();
              this.pictures.delete(id);
              this.pictureMeta.delete(id);
              this.dlGeneration.delete(id);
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

  private isExternalSurfaceNearViewport(surfaceId: bigint, marginFactor = 0): boolean {
    const scene = this.latestScene;
    if (!scene) return true;
    const vpH = this.multiplayerActive ? Math.max(scene.viewportH, this.cssHeight) : scene.viewportH;
    const marginY = vpH * marginFactor;
    const visTop = (this.multiplayerActive ? this.mpScrollY : 0) - marginY;
    const visBottom = (this.multiplayerActive ? this.mpScrollY + vpH : scene.viewportH) + marginY;
    let found = false;
    for (let i = 0; i < scene.layers.length; i++) {
      const layer = scene.layers[i];
      if (layer.payload.kind !== "ExternalTexture" || layer.payload.surfaceId !== surfaceId) {
        continue;
      }
      found = true;
      const [sx, kx, tx, ky, sy, ty] = layer.transform;
      if (kx !== 0 || ky !== 0 || sx <= 0 || sy <= 0) return true;
      let offX = 0;
      let offY = 0;
      if (layer.scrollId !== 0) {
        const off = this.scroll.getCumulativeOffset(layer.scrollId);
        offX = off.x;
        offY = off.y;
      }
      if (layer.sticky) {
        const st = this.scroll.stickyOffset(layer.sticky);
        offX -= st.x;
        offY -= st.y;
      }
      const r = layer.payload.dstRect;
      const l = r[0] * sx + tx - offX;
      const t = r[1] * sy + ty - offY;
      const right = r[2] * sx + tx - offX;
      const bottom = r[3] * sy + ty - offY;
      if (right >= 0 && bottom >= visTop && l <= scene.viewportW && t <= visBottom) {
        return true;
      }
    }
    // If not yet placed in a scene, stay conservative and let the next frame present when ready.
    return !found;
  }

  private isExternalSurfaceVisible(surfaceId: bigint): boolean {
    return this.isExternalSurfaceNearViewport(surfaceId, 0);
  }

  private setExternalTextureImage(
    surfaceId: bigint,
    img: SkImage | null,
    backingFrame?: VideoFrame,
  ): void {
    if (!img) {
      backingFrame?.close();
      return;
    }
    const prev = this.externalTextures.get(surfaceId);
    if (prev) prev.delete();
    const prevFrame = this.externalVideoFrames.get(surfaceId);
    if (prevFrame && prevFrame !== backingFrame) {
      prevFrame.close();
    }
    if (backingFrame) {
      this.externalVideoFrames.set(surfaceId, backingFrame);
    } else {
      this.externalVideoFrames.delete(surfaceId);
    }
    this.externalTextures.set(surfaceId, img);
    if (this.isExternalSurfaceVisible(surfaceId)) {
      this.dirty = true;
    }
  }

  private displayDecodedVideoFrame(surfaceId: bigint, frame: VideoFrame): void {
    if (this.backend === "WebGL2") {
      // Keep VideoFrame open until replaced so MakeLazyImageFromTextureSource
      // uploads live GPU texture data during composite().
      const img = this.ck.MakeLazyImageFromTextureSource(frame as unknown as ImageBitmap);
      this.setExternalTextureImage(surfaceId, img, frame);
    } else {
      try {
        const img = this.ck.MakeImageFromCanvasImageSource(frame as unknown as ImageBitmap);
        this.setExternalTextureImage(surfaceId, img);
      } finally {
        frame.close();
      }
    }
    this.externalVideoFramesDecoded += 1;
  }

  private presentQueuedFrame(surfaceId: bigint, targetPtsUs: number): boolean {
    const entry = this.videoDecoders.get(surfaceId);
    if (!entry || entry.pendingFrames.length === 0) return false;

    // Pick the newest frame whose timestamp <= targetPtsUs + 8ms slack.
    let chosenIdx = -1;
    for (let i = 0; i < entry.pendingFrames.length; i++) {
      if (entry.pendingFrames[i].timestamp <= targetPtsUs + 8000) {
        chosenIdx = i;
      } else {
        break;
      }
    }
    // If decode ran ahead (e.g. initial GOP replay) and all queued frames are
    // slightly newer than targetPtsUs, display the earliest frame instead of
    // freezing on a timestamp that already rotated out.
    if (chosenIdx < 0) {
      const leadUs = entry.pendingFrames[0].timestamp - targetPtsUs;
      if (leadUs > 0 && leadUs <= 250_000) {
        chosenIdx = 0;
      } else {
        return false;
      }
    }

    for (let i = 0; i < chosenIdx; i++) {
      entry.pendingFrames[i].close();
    }
    const chosen = entry.pendingFrames[chosenIdx];
    entry.pendingFrames.splice(0, chosenIdx + 1);
    entry.hasPresented = true;
    // A replay's present can arrive before WebCodecs has decoded even its keyframe.
    // Keep chasing that target until decode reaches it, even when playback is paused.
    const reached = chosen.timestamp + 8000 >= targetPtsUs;
    this.displayDecodedVideoFrame(surfaceId, chosen);
    return reached;
  }

  private openVideoDecoder(
    surfaceId: bigint,
    codecStr: string,
    width: number,
    height: number,
    passthrough: boolean,
    configSeq: number,
    description?: Uint8Array,
  ) {
    const prev = this.videoDecoders.get(surfaceId);
    if (prev) {
      for (const pf of prev.pendingFrames) pf.close();
      prev.pendingFrames.length = 0;
      prev.encodedQueue.length = 0;
      prev.pendingPresents.length = 0;
      if (prev.decoder.state !== "closed") prev.decoder.close();
    }

    const entry = {
      codec: codecStr,
      width,
      height,
      gotKeyframe: false,
      passthrough,
      configSeq,
      wantedPtsUs: null as number | null,
      hasPresented: false,
      pausedOffscreen: false,
      pendingFrames: [] as VideoFrame[],
      encodedQueue: [] as Array<{ isKeyframe: boolean; timestampUs: number; data: Uint8Array }>,
      pendingPresents: [] as Array<{ ptsUs: number; serverTimeMs: number; arrivalEpochMs: number }>,
      decoder: null as unknown as VideoDecoder,
    };

    const decoder = new VideoDecoder({
      output: this.host.callback(`video:${surfaceId}:output`, (frame: VideoFrame) => {
        if (!entry.passthrough) {
          entry.hasPresented = true;
          this.displayDecodedVideoFrame(surfaceId, frame);
          return;
        }
        // Insert in ascending PTS order (handles B-frame decode/presentation order).
        const ts = frame.timestamp;
        let insertAt = entry.pendingFrames.length;
        while (insertAt > 0 && entry.pendingFrames[insertAt - 1].timestamp > ts) {
          insertAt -= 1;
        }
        entry.pendingFrames.splice(insertAt, 0, frame);
        // Keep the open VideoFrame ring small (<= 6 frames) so macOS/Chrome
        // hardware VideoDecoder surface pools never stall waiting for close().
        while (entry.pendingFrames.length > 6) {
          const evicted = entry.pendingFrames.shift();
          if (!evicted) break;
          if (entry.wantedPtsUs !== null && evicted.timestamp <= entry.wantedPtsUs + 8000) {
            entry.hasPresented = true;
            if (evicted.timestamp + 8000 >= entry.wantedPtsUs) entry.wantedPtsUs = null;
            this.displayDecodedVideoFrame(surfaceId, evicted);
          } else {
            evicted.close();
          }
        }
        if (entry.wantedPtsUs !== null) {
          if (this.presentQueuedFrame(surfaceId, entry.wantedPtsUs)) {
            entry.wantedPtsUs = null;
          }
        } else if (!entry.hasPresented) {
          // Immediately paint frame 0 so paused/loading video isn't blank.
          const first = entry.pendingFrames.shift();
          if (first) {
            entry.hasPresented = true;
            this.displayDecodedVideoFrame(surfaceId, first);
          }
        }
        this.pumpPassthroughDecoder(surfaceId, entry);
      }),
      error: this.host.callback(`video:${surfaceId}:error`, () => {
        entry.gotKeyframe = false;
        entry.encodedQueue.length = 0;
        entry.pendingPresents.length = 0;
        this.onKeyframeRequest?.(surfaceId);
      }),
    });

    const cfg: VideoDecoderConfig = {
      codec: codecStr,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    };
    if (description && description.byteLength > 0) {
      cfg.description = description;
    }
    decoder.configure(cfg);
    entry.decoder = decoder;
    this.videoDecoders.set(surfaceId, entry);
    return entry;
  }

  private handleConfigureExternalVideo(
    msg: Extract<ServerMessage, { kind: "ConfigureExternalVideo" }>,
  ): void {
    if (typeof VideoDecoder !== "function" || !msg.codecString) return;
    this.externalSurfaceLastSeenFrame.set(msg.surfaceId, {
      frameNo: this.sceneFrameCounter,
      atMs: this.host.now(),
    });
    this.openVideoDecoder(
      msg.surfaceId,
      msg.codecString,
      msg.codedWidth || msg.visibleWidth || 2,
      msg.codedHeight || msg.visibleHeight || 2,
      true,
      msg.configSeq,
      msg.description.byteLength > 0 ? msg.description : undefined,
    );
  }

  private pumpPassthroughDecoder(
    surfaceId: bigint,
    entry: {
      gotKeyframe: boolean;
      wantedPtsUs: number | null;
      pendingFrames: VideoFrame[];
      encodedQueue: Array<{ isKeyframe: boolean; timestampUs: number; data: Uint8Array }>;
      decoder: VideoDecoder;
    },
  ): void {
    if (entry.decoder.state !== "configured") return;
    const maxInFlight = entry.wantedPtsUs !== null ? 5 : 4;
    while (
      entry.encodedQueue.length > 0 &&
      entry.pendingFrames.length + entry.decoder.decodeQueueSize < maxInFlight
    ) {
      const next = entry.encodedQueue.shift()!;
      try {
        entry.decoder.decode(
          new EncodedVideoChunk({
            type: next.isKeyframe ? "key" : "delta",
            timestamp: next.timestampUs,
            data: next.data,
          }),
        );
      } catch {
        entry.gotKeyframe = false;
        entry.encodedQueue.length = 0;
        this.onKeyframeRequest?.(surfaceId);
        return;
      }
    }
  }

  private presentDueEpochMs(
    item: { serverTimeMs: number; arrivalEpochMs: number },
    nowEpochMs: number,
  ): number {
    const sync = this.audioSync;
    if (!sync.active || nowEpochMs > sync.activeUntilEpochMs) return nowEpochMs;
    const raw =
      item.serverTimeMs > 0 && sync.hasServerClock
        ? item.serverTimeMs + sync.offsetMs
        : item.arrivalEpochMs + Math.max(0, sync.delayMs);
    return Math.max(nowEpochMs - 2000, Math.min(nowEpochMs + 4000, raw));
  }

  private tickVideoPresents(nowMs: number): void {
    const nowEpochMs = performance.timeOrigin + nowMs;
    const sync = this.audioSync;
    const audioActive = sync.active && nowEpochMs <= sync.activeUntilEpochMs;
    for (const [surfaceId, entry] of this.videoDecoders) {
      if (!entry.passthrough || entry.pausedOffscreen) continue;
      if (entry.pendingPresents.length > 0) {
        let duePts: number | null = null;
        while (entry.pendingPresents.length > 0) {
          const head = entry.pendingPresents[0];
          const due = audioActive ? this.presentDueEpochMs(head, nowEpochMs) : nowEpochMs;
          if (due <= nowEpochMs + 8) {
            duePts = head.ptsUs;
            entry.pendingPresents.shift();
          } else {
            break;
          }
        }
        if (duePts !== null) {
          entry.wantedPtsUs = this.presentQueuedFrame(surfaceId, duePts) ? null : duePts;
        }
      }
      this.pumpPassthroughDecoder(surfaceId, entry);
    }
  }

  private handlePresentExternalTexture(
    msg: Extract<ServerMessage, { kind: "PresentExternalTexture" }>,
  ): void {
    const surfaceId = msg.surfaceId;
    this.externalSurfaceLastSeenFrame.set(surfaceId, {
      frameNo: this.sceneFrameCounter,
      atMs: this.host.now(),
    });
    const entry = this.videoDecoders.get(surfaceId);
    if (!entry || !entry.passthrough || entry.pausedOffscreen) return;
    const targetPtsUs = Number(msg.timestampUs);
    const nowEpochMs = performance.timeOrigin + this.host.now();
    const serverTimeMs = msg.serverTimeUs > 0n ? Number(msg.serverTimeUs) / 1000 : 0;
    const item = { ptsUs: targetPtsUs, serverTimeMs, arrivalEpochMs: nowEpochMs };
    const due = entry.hasPresented ? this.presentDueEpochMs(item, nowEpochMs) : nowEpochMs;
    if (entry.pendingPresents.length === 0 && due <= nowEpochMs + 8) {
      entry.wantedPtsUs = this.presentQueuedFrame(surfaceId, targetPtsUs) ? null : targetPtsUs;
      this.pumpPassthroughDecoder(surfaceId, entry);
      return;
    }
    entry.pendingPresents.push(item);
    if (entry.pendingPresents.length > 240) {
      entry.pendingPresents.shift();
    }
    this.pumpPassthroughDecoder(surfaceId, entry);
  }

  private handleExternalTexture(
    msg: Extract<ServerMessage, { kind: "UpdateExternalTexture" }>,
    predecodedBitmap?: Promise<ImageBitmap>,
  ): void {
    const surfaceId = msg.surfaceId;
    this.externalSurfaceLastSeenFrame.set(surfaceId, {
      frameNo: this.sceneFrameCounter,
      atMs: this.host.now(),
    });
    this.externalVideoFramesReceived += 1;
    this.lastExternalVideoCodec = msg.codec;

    // Skip decoding high-rate video/texture streams that have scrolled more than half a
    // viewport off-screen (once we have an initial still frame) so hardware VideoDecoder
    // pools and GPU memory bandwidth stay free for smooth scrolling.
    const nearViewport = this.isExternalSurfaceNearViewport(surfaceId, 0.5);

    if (msg.codec === 0) {
      if (!nearViewport && this.externalTextures.has(surfaceId)) return;
      // Raw RGBA8888 (zstd-compressed on wire)
      const t0 = performance.now();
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
      this.setExternalTextureImage(surfaceId, img);
      this.externalVideoFramesDecoded += 1;
      this.recordImageDecodeMs(performance.now() - t0);
      return;
    }

    if (msg.codec >= 1 && msg.codec <= 3) {
      if (!nearViewport && this.externalTextures.has(surfaceId)) {
        predecodedBitmap?.then((b) => b.close(), () => {});
        return;
      }
      // Compressed frame (1=JPEG, 2=WebP, 3=PNG)
      const mime =
        msg.codec === 1 ? "image/jpeg" : msg.codec === 2 ? "image/webp" : "image/png";
      if (predecodedBitmap || typeof createImageBitmap === "function") {
        const decodePromise = predecodedBitmap ?? this.imageDecoder.decode(msg.data, mime);
        this.host.settle(decodePromise, (bitmap) => {
          let img: SkImage | null = null;
          let shouldCloseBitmap = true;
          if (this.backend === "WebGL2") {
            try {
              img = this.surface.makeImageFromTextureSource(bitmap);
            } catch {
              img = null;
            }
            if (!img) {
              img = this.ck.MakeLazyImageFromTextureSource(bitmap);
              shouldCloseBitmap = false;
            }
          } else {
            img = this.ck.MakeImageFromCanvasImageSource(bitmap);
          }
          if (shouldCloseBitmap) bitmap.close();
          this.setExternalTextureImage(surfaceId, img);
          this.externalVideoFramesDecoded += 1;
        });
      } else {
        this.setExternalTextureImage(surfaceId, this.ck.MakeImageFromEncoded(msg.data));
        this.externalVideoFramesDecoded += 1;
      }
      return;
    }

    if (msg.codec >= 4 && msg.codec <= 7 && typeof VideoDecoder === "function") {
      // WebCodecs hardware/software video stream (4=H264, 5=VP8, 6=VP9, 7=AV1)
      let entry = this.videoDecoders.get(surfaceId);
      if (!nearViewport) {
        if (entry && entry.hasPresented) {
          if (entry.pendingFrames.length > 0) {
            for (const pf of entry.pendingFrames) pf.close();
            entry.pendingFrames.length = 0;
          }
          entry.encodedQueue.length = 0;
          entry.pendingPresents.length = 0;
          entry.pausedOffscreen = true;
          entry.gotKeyframe = false;
          entry.wantedPtsUs = null;
          return;
        }
        if (!entry) {
          return;
        }
      } else if (entry?.pausedOffscreen) {
        entry.pausedOffscreen = false;
        this.onKeyframeRequest?.(surfaceId);
      }
      if (
        !entry ||
        entry.decoder.state === "closed" ||
        (!entry.passthrough &&
          (entry.width !== msg.width || entry.height !== msg.height))
      ) {
        const fallbackCodec =
          msg.codec === 4
            ? "avc1.64002a"
            : msg.codec === 5
              ? "vp8"
              : msg.codec === 6
                ? "vp09.00.41.08"
                : "av01.0.08M.08";
        entry = this.openVideoDecoder(
          surfaceId,
          entry?.passthrough ? entry.codec : fallbackCodec,
          msg.width,
          msg.height,
          msg.isPassthrough,
          entry?.configSeq ?? 0,
        );
      }
      if (!entry.gotKeyframe) {
        if (!msg.isKeyframe) return;
        entry.gotKeyframe = true;
      }
      if (entry.decoder.state === "configured") {
        if (entry.passthrough) {
          entry.encodedQueue.push({
            isKeyframe: msg.isKeyframe,
            timestampUs: Number(msg.timestampUs),
            data: msg.data,
          });
          if (entry.encodedQueue.length > 600) {
            let lastKey = -1;
            for (let i = entry.encodedQueue.length - 1; i >= 0; i--) {
              if (entry.encodedQueue[i].isKeyframe) {
                lastKey = i;
                break;
              }
            }
            if (lastKey > 0) {
              entry.encodedQueue.splice(0, lastKey);
            } else {
              entry.encodedQueue.length = 0;
              entry.gotKeyframe = false;
              this.onKeyframeRequest?.(surfaceId);
              return;
            }
          }
          this.pumpPassthroughDecoder(surfaceId, entry);
        } else {
          try {
            entry.decoder.decode(
              new EncodedVideoChunk({
                type: msg.isKeyframe ? "key" : "delta",
                timestamp: Number(msg.timestampUs),
                data: msg.data,
              }),
            );
          } catch {
            entry.gotKeyframe = false;
            this.onKeyframeRequest?.(surfaceId);
          }
        }
      }
    }
  }

  private recordImageDecodeMs(ms: number): void {
    this.lastImageDecodeMs = ms;
    if (ms > this.peakImageDecodeMs) this.peakImageDecodeMs = ms;
  }

  getStats(): RenderStats {
    let renderP95Ms = 0;
    if (this.renderRafDeltas.length > 0) {
      const sorted = [...this.renderRafDeltas].sort((a, b) => a - b);
      renderP95Ms = sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))];
    }
    return {
      mode: this.mode,
      backend: this.backend,
      fps: this.fps,
      lastCompositeMs: this.lastCompositeMs,
      peakCompositeMs: this.peakCompositeMs,
      lastCompileMs: this.lastCompileMs,
      peakCompileMs: this.peakCompileMs,
      lastImageDecodeMs: this.lastImageDecodeMs,
      peakImageDecodeMs: this.peakImageDecodeMs,
      lastWireDecodeMs: this.lastWireDecodeMs,
      peakWireDecodeMs: this.peakWireDecodeMs,
      renderP95Ms,
      renderMaxMs: this.renderMaxGapMs,
      renderJankFrames: this.renderJankFrames,
      fontsCached: this.typefaces.size,
      imagesCached: this.images.size,
      picturesCached: this.pictures.size,
      lastSceneLayers: this.latestScene?.layers.length ?? 0,
      wireBytesTotal: this.wireBytesTotal,
      wireBytesPerSec: this.wireBytesPerSec,
      frameSeq: this.latestScene?.frameSeq ?? 0n,
      externalTexturesCached: this.externalTextures.size,
      externalVideoFramesReceived: this.externalVideoFramesReceived,
      externalVideoFramesDecoded: this.externalVideoFramesDecoded,
      lastExternalVideoCodec: this.lastExternalVideoCodec,
      tileCacheHits: this.tileCache.hits,
      tileCacheMisses: this.tileCache.misses,
      tileCacheSize: this.tileCache.size,
      typing: this.typing.counts,
    };
  }

  /**
   * A small copy of the latest scene as the current state draws it, at most `maxWidth` px wide
   * (RGBA, unpremultiplied), and the scene it is: for comparing with Chromium's own frame
   * (report/mismatch_watch.ts). It presents nothing and changes no state.
   */
  snapshotThumb(maxWidth: number): Thumb | null {
    const scene = this.latestScene;
    if (!scene) return null;
    const ck = this.ck;
    const scale = Math.min(1, maxWidth / Math.max(1, this.canvasEl.width));
    const width = Math.max(1, Math.round(this.canvasEl.width * scale));
    const height = Math.max(1, Math.round(this.canvasEl.height * scale));
    const info = {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    };
    const offscreen = this.safeMakeSurface(info);
    if (!offscreen) return null;
    try {
      const canvas = offscreen.getCanvas();
      canvas.scale(scale, scale);
      this.drawScene(canvas, scene, this.compositeCamera(scene), null, false);
      offscreen.flush();
      const snap = offscreen.makeImageSnapshot();
      try {
        const rgba = snap.readPixels(0, 0, info);
        return rgba instanceof Uint8Array
          ? { width, height, rgba, frameSeq: Number(scene.frameSeq) }
          : null;
      } finally {
        snap.delete();
      }
    } finally {
      offscreen.delete();
    }
  }

  /** Keeps each display list's operations from now on, for `paintersIn` (replays only). */
  retainDisplayListOps(): void {
    this.retainedOps ??= new Map();
  }

  /**
   * What paints `rect` (CSS px of the view) in the scene shown: the layers that put pixels
   * there and, in display lists, the operations that changed them, in paint order. A lead on
   * what drew something wrong. Slow (it draws each layer alone, and runs each operation that
   * could reach the region one at a time, into an offscreen surface), and changes no state.
   */
  paintersIn(rect: Rect): LayerPainters[] {
    const scene = this.latestScene;
    if (!scene) return [];
    const ck = this.ck;
    const camera = this.compositeCamera(scene);
    const W = this.canvasEl.width;
    const H = this.canvasEl.height;
    const pxX = camera.cssW > 0 ? W / camera.cssW : this.dpr;
    const pxY = camera.cssH > 0 ? H / camera.cssH : this.dpr;
    const l = Math.max(0, Math.floor(rect[0] * pxX));
    const t = Math.max(0, Math.floor(rect[1] * pxY));
    const r = Math.min(W, Math.ceil(rect[2] * pxX));
    const b = Math.min(H, Math.ceil(rect[3] * pxY));
    if (r <= l || b <= t) return [];
    const device: Rect = [l, t, r, b];
    const surface = this.safeMakeSurface({
      width: W,
      height: H,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Premul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!surface) return [];
    const read = (): Uint8Array => {
      surface.flush();
      const snap = surface.makeImageSnapshot();
      try {
        const px = snap.readPixels(l, t, {
          width: r - l,
          height: b - t,
          colorType: ck.ColorType.RGBA_8888,
          alphaType: ck.AlphaType.Premul,
          colorSpace: ck.ColorSpace.SRGB,
        });
        return px instanceof Uint8Array ? px : new Uint8Array(0);
      } finally {
        snap.delete();
      }
    };
    const painted = (px: Uint8Array) => px.some((v, i) => i % 4 === 3 && v !== 0);
    const same = (a: Uint8Array, c: Uint8Array) => a.length === c.length && a.every((v, i) => v === c[i]);
    const toCss = (d: Rect): Rect => [d[0] / pxX, d[1] / pxY, d[2] / pxX, d[3] / pxY];

    const found: LayerPainters[] = [];
    try {
      const canvas = surface.getCanvas();
      for (const [index, layer] of scene.layers.entries()) {
        this.drawScene(canvas, scene, camera, { layer: index });
        if (!painted(read())) continue;
        const payload = layer.payload;
        const id =
          payload.kind === "DisplayList"
            ? String(payload.displayListId)
            : payload.kind === "ExternalTexture"
              ? String(payload.surfaceId)
              : "";
        const entry: LayerPainters = { layer: index, payload: payload.kind, id, ops: null, untested: 0 };
        found.push(entry);
        const ops = payload.kind === "DisplayList" ? this.retainedOps?.get(payload.displayListId) : undefined;
        if (!ops) continue;
        // Run the list's operations one at a time; an operation that could reach the region is
        // tested by whether the region's pixels changed.
        const hits: OpPainter[] = [];
        let tested = 0;
        this.drawScene(canvas, scene, camera, {
          layer: index,
          payload: (c) => {
            let before = read();
            for (const [i, op] of ops.entries()) {
              if (op.kind === "SaveLayer") {
                c.save(); // its alpha and blending do not change what it covers
                continue;
              }
              if (!opDraws(op)) {
                this.replayOp(c, op);
                continue;
              }
              const local = opLocalBounds(op);
              const where = local ? mapRect(c.getTotalMatrix(), local) : null;
              if (where && !rectsIntersect(where, device)) {
                this.replayOp(c, op);
                continue;
              }
              if (tested >= MAX_PROBED_OPS) {
                entry.untested += 1;
                this.replayOp(c, op);
                continue;
              }
              tested += 1;
              this.replayOp(c, op);
              const after = read();
              if (!same(before, after)) {
                hits.push({ index: i, kind: op.kind, bounds: where ? toCss(where) : null, what: describeOp(op) });
              }
              before = after;
            }
          },
        });
        entry.ops = hits;
      }
    } finally {
      surface.delete();
    }
    return found;
  }

  /** Compiles every display list waiting to be. */
  compilePending(): void {
    this.flushPendingFonts(Infinity);
    this.flushPendingBitmapUploads(Infinity);
    this.flushPendingDisplayLists(Infinity);
    this.flushStagedResizedPictures();
  }

  /**
   * A PNG of the latest scene as the current state draws it, which is what the last frame
   * showed unless something has changed since. It presents nothing and changes no state.
   *
   * It draws into an offscreen surface instead of reading the screen back. A presented WebGL
   * buffer is cleared, and Skia cannot copy WebGL's default framebuffer (multisampled, opaque
   * RGB) into the RGBA texture a snapshot needs: the copy fails and the PNG is transparent.
   */
  snapshotPng(): Uint8Array | null {
    const scene = this.latestScene;
    if (!scene) return null;
    const ck = this.ck;
    const offscreen = this.safeMakeSurface({
      width: this.canvasEl.width,
      height: this.canvasEl.height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Premul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!offscreen) return null;
    try {
      this.drawScene(offscreen.getCanvas(), scene, this.compositeCamera(scene));
      offscreen.flush();
      const snap = offscreen.makeImageSnapshot();
      try {
        const encoded = snap.encodeToBytes(ck.ImageFormat.PNG, 100);
        return encoded ? new Uint8Array(encoded) : null;
      } finally {
        snap.delete();
      }
    } finally {
      offscreen.delete();
    }
  }

  destroy(): void {
    this.stopFrames();
    this.kinetic.cancel();
    this.imageDecoder.dispose();
    if (this.activeCompile) {
      this.activeCompile.recorder.delete();
      this.activeCompile = null;
    }
    this.tileCache.clear();
    this.layerStability.clear();
    for (const q of this.pendingBitmapUploads.values()) q.bitmap.close();
    this.pendingBitmapUploads.clear();
    for (const f of this.blurFilterCache.values()) f.delete();
    this.blurFilterCache.clear();
    for (const p of this.pictures.values()) p.delete();
    this.pictureMeta.clear();
    for (const s of this.stagedResizedPictures.values()) s.pic.delete();
    this.stagedResizedPictures.clear();
    this.dropBlankColumn();
    for (const i of this.images.values()) i.delete();
    this.imageDeclaredDims.clear();
    for (const tex of this.externalTextures.values()) tex.delete();
    for (const vf of this.externalVideoFrames.values()) vf.close();
    this.externalVideoFrames.clear();
    for (const d of this.videoDecoders.values()) {
      for (const pf of d.pendingFrames) pf.close();
      d.pendingFrames.length = 0;
      d.encodedQueue.length = 0;
      d.pendingPresents.length = 0;
      if (d.decoder.state !== "closed") d.decoder.close();
    }
    this.videoDecoders.clear();
    this.pendingImageDependents.clear();
    this.pendingDisplayLists.clear();
    this.pendingFonts.clear();
    this.fontVersions.clear();
    this.pictureDependents.clear();
    this.dlGeneration.clear();
    this.externalSurfaceLastSeenFrame.clear();
    this.evictFontCacheFor();
    this.scratchPaint.delete();
    this.tilePaint.delete();
    this.layerPaint.delete();
    for (const t of this.typefaces.values()) t.delete();
    this.surface.delete();
    if (this.grContext) {
      this.grContext.delete();
      this.grContext = null;
    }
  }

  private commitCompiledPicture(
    id: bigint,
    pic: SkPicture,
    bandHashes: BandHashSnapshot,
    opCount: number,
  ): void {
    const prev = this.pictures.get(id);
    if (prev && prev !== pic) prev.delete();
    this.storePicture(id, pic, bandHashes, opCount);
    this.enqueuePictureDependents(id);
    this.dirty = true;
  }

  private flushStagedResizedPictures(expiredBeforeMs?: number): boolean {
    if (this.stagedResizedPictures.size === 0) return false;
    let flushed = false;
    for (const [id, staged] of [...this.stagedResizedPictures.entries()]) {
      if (expiredBeforeMs !== undefined && staged.stagedAtMs > expiredBeforeMs) {
        continue;
      }
      this.stagedResizedPictures.delete(id);
      this.commitCompiledPicture(id, staged.pic, staged.bandHashes, staged.opCount);
      flushed = true;
    }
    return flushed;
  }

  private storePicture(
    id: bigint,
    pic: SkPicture,
    bandHashes: BandHashSnapshot,
    opCount: number,
  ): void {
    const prevMeta = this.pictureMeta.get(id);
    if (prevMeta) {
      const hadTiles = this.tileCache.hasTilesForDisplayList(id);
      const evicted = hadTiles
        ? this.tileCache.invalidateDisplayListWhere(id, (entry) =>
            bandsDifferForRect(prevMeta.bandHashes, bandHashes, entry.localRect),
          )
        : 0;
      const now = this.host.now();
      if (evicted > 0 || (!hadTiles && this.layerStability.isVolatile(id, now))) {
        this.layerStability.recordMutation(id, now);
      }
    } else {
      this.tileCache.invalidateDisplayList(id);
    }
    this.pictures.set(id, pic);
    const cr = pic.cullRect();
    this.pictureMeta.set(id, {
      cullRect: [cr[0], cr[1], cr[2], cr[3]],
      hasNonSrcOver: bandHashes.hasNonSrcOver,
      opCount,
      bandHashes,
    });
  }

  private registerCompileDeps(
    id: bigint,
    gen: number,
    source: DisplayListSource,
    op: PaintOp,
  ): void {
    if (op.kind === "DrawImageRect") {
      if (this.images.has(op.imageId)) return;
      let list = this.pendingImageDependents.get(op.imageId);
      if (!list) {
        list = [];
        this.pendingImageDependents.set(op.imageId, list);
      }
      const existingIdx = list.findIndex((d) => d.id === id);
      const dep: DisplayListDependent = { id, gen, ...source };
      if (existingIdx >= 0) list[existingIdx] = dep;
      else list.push(dep);
    } else if ("paint" in op && op.paint.shader?.kind === "Image") {
      const imageId = op.paint.shader.imageId;
      if (this.images.has(imageId)) return;
      let list = this.pendingImageDependents.get(imageId);
      if (!list) {
        list = [];
        this.pendingImageDependents.set(imageId, list);
      }
      const existingIdx = list.findIndex((d) => d.id === id);
      const dep: DisplayListDependent = { id, gen, ...source };
      if (existingIdx >= 0) list[existingIdx] = dep;
      else list.push(dep);
    } else if ("paint" in op && op.paint.shader?.kind === "Picture") {
      const childId = op.paint.shader.displayListId;
      let list = this.pictureDependents.get(childId);
      if (!list) {
        list = [];
        this.pictureDependents.set(childId, list);
      }
      const existingIdx = list.findIndex((d) => d.id === id);
      const dep: DisplayListDependent = { id, gen, ...source };
      if (existingIdx >= 0) list[existingIdx] = dep;
      else list.push(dep);
    }
  }

  private pickNextPendingDl(onlyNew: boolean): bigint | null {
    for (const id of this.pendingDisplayLists.keys()) {
      if (!this.pictures.has(id)) return id;
    }
    if (!onlyNew) {
      for (const id of this.pendingDisplayLists.keys()) {
        return id;
      }
    }
    return null;
  }

  private startActiveCompile(id: bigint, source: DisplayListSource): ActiveCompile {
    const gen = this.nextDlGen++;
    this.dlGeneration.set(id, gen);
    const recorder = new this.ck.PictureRecorder();
    // Pass computeBounds=true so Skia builds an R-Tree BBH inside the SkPicture,
    // culling off-screen ops in tall documents during direct drawPicture or tile rasterization.
    const canvas = recorder.beginRecording(source.bounds, true);
    const stream = source.lazyOps ? new DisplayListOpStream(source.lazyOps) : null;
    const opCount = stream ? stream.opCount : source.ops.length;
    return {
      id,
      gen,
      source,
      stream,
      opCount,
      index: 0,
      bandTracker: new BandHashTracker(),
      recorder,
      canvas,
    };
  }

  private enqueueDependentDisplayList(dep: DisplayListDependent): boolean {
    if (this.dlGeneration.get(dep.id) !== dep.gen || !this.pictures.has(dep.id)) {
      return false;
    }
    if (!this.pendingDisplayLists.has(dep.id)) {
      this.pendingDisplayLists.set(dep.id, {
        bounds: dep.bounds,
        ops: dep.ops,
        lazyOps: dep.lazyOps,
        receivedAtSceneCounter: dep.receivedAtSceneCounter,
      });
    }
    return true;
  }

  private enqueuePictureDependents(childId: bigint): void {
    const parents = this.pictureDependents.get(childId);
    if (!parents) return;
    const stillLive: DisplayListDependent[] = [];
    for (const p of parents) {
      if (this.dlGeneration.get(p.id) !== p.gen) continue;
      stillLive.push(p);
      this.enqueueDependentDisplayList(p);
    }
    if (stillLive.length > 0) this.pictureDependents.set(childId, stillLive);
    else this.pictureDependents.delete(childId);
  }

  private flushPendingBitmapUploads(budgetMs: number): boolean {
    if (this.pendingBitmapUploads.size === 0) return false;
    const budget = this.host.budget(budgetMs);
    let uploaded = 0;
    const t0 = performance.now();

    while (budget.more(uploaded) && this.pendingBitmapUploads.size > 0) {
      const first = this.pendingBitmapUploads.entries().next();
      if (first.done) break;
      const [imageId, entry] = first.value;
      this.pendingBitmapUploads.delete(imageId);

      if (this.imageDeclaredDims.get(imageId) !== entry.declaredDims) {
        entry.bitmap.close();
        continue;
      }

      const tUpload = performance.now();
      let img: SkImage | null = null;
      let shouldCloseBitmap = true;
      if (this.backend === "WebGL2") {
        try {
          img = this.surface.makeImageFromTextureSource(entry.bitmap);
        } catch {
          img = null;
        }
        if (!img) {
          img = this.ck.MakeLazyImageFromTextureSource(entry.bitmap);
          shouldCloseBitmap = false;
        }
      } else {
        img = this.ck.MakeImageFromCanvasImageSource(entry.bitmap);
      }
      if (shouldCloseBitmap) {
        entry.bitmap.close();
      }
      if (img) {
        this.commitDecodedImage(imageId, img);
      }
      this.recordImageDecodeMs(performance.now() - tUpload);
      uploaded += 1;
    }

    budget.end(uploaded);
    if (this.pendingBitmapUploads.size > 0) {
      this.dirty = true;
    }
    if (uploaded > 0 && performance.now() - t0 > 0) {
      return true;
    }
    return uploaded > 0;
  }

  private flushPendingDisplayLists(budgetMs: number, onlyNew = false): boolean {
    const canResumeActive =
      this.activeCompile !== null && (!onlyNew || !this.pictures.has(this.activeCompile.id));
    if (!canResumeActive && this.pendingDisplayLists.size === 0) return false;
    if (!canResumeActive && this.pickNextPendingDl(onlyNew) === null) return false;

    if (this.pendingFonts.size > 0) {
      // Ensure fonts arriving alongside a DisplayList are installed before DrawGlyphs replay.
      this.flushPendingFonts(budgetMs === Infinity ? Infinity : Math.min(2, budgetMs));
    }

    const budget = this.host.budget(budgetMs);
    let chunks = 0;
    let completedAny = false;
    const tSliceStart = performance.now();

    while (budget.more(chunks)) {
      let cur =
        this.activeCompile !== null && (!onlyNew || !this.pictures.has(this.activeCompile.id))
          ? this.activeCompile
          : null;
      if (!cur) {
        // Only start a brand-new DL if no other compile is currently paused (or finish paused first when !onlyNew).
        if (this.activeCompile !== null) break;
        const nextId = this.pickNextPendingDl(onlyNew);
        if (nextId === null) break;
        const item = this.pendingDisplayLists.get(nextId);
        this.pendingDisplayLists.delete(nextId);
        if (!item) continue;
        cur = this.startActiveCompile(nextId, item);
        this.activeCompile = cur;
      }

      const end = Math.min(cur.opCount, cur.index + COMPILE_CHUNK_OPS);
      if (cur.stream) {
        for (let i = cur.index; i < end; i++) {
          const op = cur.stream.next();
          cur.bandTracker.pushOp(op, this.bandHashCtx);
          this.registerCompileDeps(cur.id, cur.gen, cur.source, op);
          this.replayOp(cur.canvas, op);
        }
      } else {
        const ops = cur.source.ops;
        for (let i = cur.index; i < end; i++) {
          const op = ops[i];
          cur.bandTracker.pushOp(op, this.bandHashCtx);
          this.registerCompileDeps(cur.id, cur.gen, cur.source, op);
          this.replayOp(cur.canvas, op);
        }
      }
      cur.index = end;
      chunks += 1;

      if (cur.index >= cur.opCount) {
        const pic = cur.recorder.finishRecordingAsPicture();
        cur.recorder.delete();
        this.activeCompile = null;
        if (pic) {
          const bandHashes = cur.bandTracker.finish();
          const prevMeta = this.pictureMeta.get(cur.id);
          // When a DefineDisplayList changes an existing layer's bounds before the
          // accompanying SceneFrame arrives (e.g. an off-screen banner growing from
          // 101px to 293px before its transform shifts from y=-101 to y=-293), stage
          // the swap until the next SceneFrame so the resized layer never flashes at
          // the stale transform/clipRect.
          if (
            prevMeta &&
            cur.source.receivedAtSceneCounter === this.sceneFrameCounter &&
            rectsDiffer(prevMeta.cullRect, cur.source.bounds)
          ) {
            const oldStaged = this.stagedResizedPictures.get(cur.id);
            if (oldStaged) oldStaged.pic.delete();
            this.stagedResizedPictures.set(cur.id, {
              pic,
              bandHashes,
              opCount: cur.opCount,
              stagedAtMs: this.host.now(),
            });
          } else {
            const oldStaged = this.stagedResizedPictures.get(cur.id);
            if (oldStaged) {
              oldStaged.pic.delete();
              this.stagedResizedPictures.delete(cur.id);
            }
            this.commitCompiledPicture(cur.id, pic, bandHashes, cur.opCount);
            completedAny = true;
          }
        }
      }
    }

    budget.end(chunks);
    if (chunks > 0) {
      const dt = performance.now() - tSliceStart;
      this.lastCompileMs = dt;
      if (dt > this.peakCompileMs) this.peakCompileMs = dt;
    }
    if (this.activeCompile !== null || this.pendingDisplayLists.size > 0) {
      this.dirty = true;
    }
    return completedAny;
  }

  /** Draws one display frame at `now`; reports what it put on screen. */
  private frame(now: number): FramePrint | null {
    const frameStartMs = performance.now();
    if (this.lastRenderRafMs > 0) {
      const rafDt = now - this.lastRenderRafMs;
      if (rafDt < 5000) {
        this.renderRafDeltas.push(rafDt);
        if (this.renderRafDeltas.length > 600) this.renderRafDeltas.shift();
        if (rafDt > this.renderMaxGapMs) this.renderMaxGapMs = rafDt;
        if (rafDt > 33.4) this.renderJankFrames += 1;
      }
    }
    this.lastRenderRafMs = now;

    if (now - this.lastWindowTime >= 1000) {
      const dt = (now - this.lastWindowTime) / 1000;
      this.fps = Math.round(this.framesInWindow / dt);
      this.wireBytesPerSec = Math.round(this.wireBytesWindow / dt);
      this.framesInWindow = 0;
      this.wireBytesWindow = 0;
      this.lastWindowTime = now;
    }

    // Phase-locked kinetic fling: advance inertial scroll inside the exact same
    // frame as composite() so there is zero MainThread<->Worker phase beat.
    if (this.kinetic.isActive()) {
      const dt = Math.max(1, now - this.kineticLastTickMs);
      this.kineticLastTickMs = now;
      const res = this.kinetic.step(dt);
      if (Math.abs(res.dx) > 1e-3 || Math.abs(res.dy) > 1e-3) {
        this.lastLocalScrollMs = now;
        this.onKineticStep?.(this.kineticAnchorX, this.kineticAnchorY, res.dx, res.dy);
      }
    }
    this.onFrameTick?.(now);
    this.tickVideoPresents(now);

    const scrolling = this.isActivelyScrolling(now);
    if (this.stagedResizedPictures.size > 0) {
      if (this.flushStagedResizedPictures(now - STAGED_RESIZE_MAX_MS)) {
        this.dirty = true;
      }
    }
    if (!scrolling && this.scroll.reconcileIfQuiet(now)) {
      this.dirty = true;
    }

    // Notify main-thread overlays BEFORE budgeted display-list compilation and GPU replay
    // so scrollSync arrives in time for the same browser vsync even when new layers compile.
    if (this.dirty && this.latestScene) {
      this.notifyWillComposite(this.latestScene);
    }

    if (!scrolling && this.pendingFonts.size > 0) {
      this.flushPendingFonts(3);
    }
    if (!scrolling && this.pendingBitmapUploads.size > 0) {
      this.flushPendingBitmapUploads(3.5);
    }

    if (this.pendingDisplayLists.size > 0 || this.activeCompile !== null) {
      // While actively scrolling, compile only brand-new layers before composite()
      // so slow full-page recompiles never delay presenting the scrolled frame.
      if (this.flushPendingDisplayLists(scrolling ? 3 : 6, scrolling)) {
        this.dirty = true;
      }
    }

    let print: FramePrint | null = null;
    if (this.dirty && this.latestScene) {
      this.dirty = false;
      this.composite(this.latestScene, frameStartMs);
      this.framesInWindow += 1;
      print = this.framePrint();
    }
    if (!this.drawnSinceResize && this.latestScene && !this.dirty && this.isCompiled()) {
      this.drawnSinceResize = true;
      this.onDrawn?.(this.cssWidth, this.cssHeight);
    }

    // Drain deferred scroll work ONLY while total rAF elapsed time stays well below the
    // 16.6ms vsync budget (leaving headroom for WebKit prepareForDisplay + Metal submission).
    const SCROLL_FRAME_HEADROOM_MS = 8.5;
    if (scrolling) {
      if (this.pendingFonts.size > 0) {
        const rem = SCROLL_FRAME_HEADROOM_MS - (performance.now() - frameStartMs);
        if (rem >= 2.0) {
          this.flushPendingFonts(Math.min(2, rem));
        } else {
          this.dirty = true;
        }
      }
      if (this.pendingBitmapUploads.size > 0) {
        const rem = SCROLL_FRAME_HEADROOM_MS - (performance.now() - frameStartMs);
        if (rem >= 2.0) {
          if (this.flushPendingBitmapUploads(Math.min(1.5, rem))) {
            this.dirty = true;
          }
        } else {
          this.dirty = true;
        }
      }
      if (this.pendingDisplayLists.size > 0 || this.activeCompile !== null) {
        const rem = SCROLL_FRAME_HEADROOM_MS - (performance.now() - frameStartMs);
        if (rem >= 2.0) {
          if (this.flushPendingDisplayLists(Math.min(2.5, rem), false)) {
            this.dirty = true;
          }
        } else {
          this.dirty = true;
        }
      }
    }
    return print;
  }

  /** The print of a frame drawn now; null before the first scene. */
  framePrint(): FramePrint | null {
    if (!this.latestScene) return null;
    const doc = this.scroll.documentScrollOffsets();
    return {
      frameSeq: Number(this.latestScene.frameSeq),
      scrollX: doc.localX,
      scrollY: doc.localY,
      cameraY: this.multiplayerActive ? this.mpScrollY : 0,
    };
  }

  /** The state a replay restores after loading the resources and scene it starts from. */
  captureState(): RendererState {
    return {
      cssWidth: this.cssWidth,
      cssHeight: this.cssHeight,
      dpr: this.dpr,
      pendingResizeUntilMs: this.pendingResizeUntilMs,
      pendingResizeW: this.pendingResizeW,
      pendingResizeH: this.pendingResizeH,
      lastLocalScrollMs: this.lastLocalScrollMs,
      sceneFrameCounter: this.sceneFrameCounter,
      scroll: this.scroll.captureState(),
      zoom: this.viewZoom.getState(),
      kinetic: this.kinetic.captureState(),
      kineticAnchorX: this.kineticAnchorX,
      kineticAnchorY: this.kineticAnchorY,
      kineticLastTickMs: this.kineticLastTickMs,
      dirty: this.dirty,
      multiplayerActive: this.multiplayerActive,
      mpScrollY: this.mpScrollY,
    };
  }

  /** Whether nothing waits to be compiled or uploaded. */
  isSettled(): boolean {
    return this.isCompiled() && this.pendingBitmapUploads.size === 0;
  }

  /** Whether the latest scene's text is drawn as it came. */
  private isCompiled(): boolean {
    return (
      this.pendingFonts.size === 0 &&
      this.pendingDisplayLists.size === 0 &&
      this.activeCompile === null &&
      this.stagedResizedPictures.size === 0
    );
  }

  /** Waits until every video decoder has put out all it was given. */
  async drainVideo(): Promise<void> {
    for (const [surfaceId, d] of this.videoDecoders) {
      if (d.pendingPresents.length > 0) {
        const last = d.pendingPresents[d.pendingPresents.length - 1];
        d.pendingPresents.length = 0;
        d.wantedPtsUs = this.presentQueuedFrame(surfaceId, last.ptsUs) ? null : last.ptsUs;
      }
      if (d.decoder.state === "configured") {
        while (d.encodedQueue.length > 0) {
          const next = d.encodedQueue.shift()!;
          try {
            d.decoder.decode(
              new EncodedVideoChunk({
                type: next.isKeyframe ? "key" : "delta",
                timestamp: next.timestampUs,
                data: next.data,
              }),
            );
          } catch {
            break;
          }
        }
      }
    }
    await Promise.allSettled(
      [...this.videoDecoders.values()].map((d) =>
        d.decoder.state === "configured" ? d.decoder.flush() : Promise.resolve(),
      ),
    );
  }

  /** Restores a keyframe's state; what it held is on screen, drawn by the resize. */
  restoreState(state: RendererState): void {
    this.multiplayerActive = state.multiplayerActive;
    this.mpScrollY = state.mpScrollY ?? 0;
    this.resize(state.cssWidth, state.cssHeight, state.dpr);
    this.pendingResizeUntilMs = state.pendingResizeUntilMs;
    this.pendingResizeW = state.pendingResizeW;
    this.pendingResizeH = state.pendingResizeH;
    this.lastLocalScrollMs = state.lastLocalScrollMs;
    this.sceneFrameCounter = state.sceneFrameCounter;
    this.scroll.restoreState(state.scroll);
    this.viewZoom.setState(state.zoom.scale, state.zoom.panX, state.zoom.panY);
    this.kinetic.restoreState(state.kinetic);
    this.kineticAnchorX = state.kineticAnchorX;
    this.kineticAnchorY = state.kineticAnchorY;
    this.kineticLastTickMs = state.kineticLastTickMs;
    this.dirty = state.dirty;
  }

  /**
   * How `scene` maps onto the canvas now. It reads state and changes none: `resizeArrived`
   * says the scene matches a resize being waited for, which presenting it then ends.
   */
  private compositeCamera(scene: SceneFrameMsg): CompositeCamera {
    const cssW = this.cssWidth > 0 ? this.cssWidth : this.canvasEl.width / (this.dpr || 1);
    const cssH = this.cssHeight > 0 ? this.cssHeight : this.canvasEl.height / (this.dpr || 1);
    const zoom = this.viewZoom.getState();
    const awaitingResizeMatch =
      this.host.now() < this.pendingResizeUntilMs &&
      Math.abs(cssW - this.pendingResizeW) <= 1 &&
      Math.abs(cssH - this.pendingResizeH) <= 1;
    const resizeArrived =
      awaitingResizeMatch &&
      Math.abs(scene.viewportW - cssW) <= 1 &&
      Math.abs(scene.viewportH - cssH) <= 1;
    const fit = awaitingResizeMatch
      ? { scale: 1, offsetX: 0, offsetY: 0, letterboxed: false }
      : this.multiplayerActive
        ? computeMultiplayerSceneFit(cssW, cssH, scene.viewportW, scene.viewportH, this.mpScrollY)
        : computeSceneFit(cssW, cssH, scene.viewportW, scene.viewportH);
    return { cssW, cssH, zoom, fit, resizeArrived };
  }

  private notifyWillComposite(scene: SceneFrameMsg): void {
    this.emitWillComposite(this.compositeCamera(scene));
  }

  private emitWillComposite({ zoom, fit }: CompositeCamera): void {
    if (!this.onWillComposite) return;
    const doc = this.scroll.documentScrollOffsets();
    const viewScale = fit.scale * zoom.scale;
    const viewOriginX = (fit.offsetX - doc.localX * fit.scale) * zoom.scale + zoom.panX;
    const viewOriginY = (fit.offsetY - doc.localY * fit.scale) * zoom.scale + zoom.panY;
    this.onWillComposite({
      localX: doc.localX,
      localY: doc.localY,
      mpScrollY: this.mpScrollY,
      viewScale,
      viewOriginX,
      viewOriginY,
    });
  }

  /** Presents `scene` on the canvas. */
  private composite(scene: SceneFrameMsg, frameStartMs = performance.now()): void {
    const t0 = performance.now();
    const camera = this.compositeCamera(scene);
    if (camera.resizeArrived) this.pendingResizeUntilMs = 0;
    // Emit camera transform for direct composite() callers like resize() (deduplicated in session).
    this.emitWillComposite(camera);
    this.frameRasterizedTiles = 0;
    this.prewarmCandidate = null;
    this.drawScene(this.surface.getCanvas(), scene, camera);
    if (this.isCompiled()) this.typing.settle();
    this.drawTyping(this.surface.getCanvas(), scene, camera);
    this.surface.flush();
    this.lastCompositeMs = performance.now() - t0;
    if (this.lastCompositeMs > this.peakCompositeMs) {
      this.peakCompositeMs = this.lastCompositeMs;
    }
    // Pre-warm at most 1 off-screen strip immediately ahead of the scroll direction on fast
    // frames so upcoming scroll bands hit warm GPU tiles with zero FBO stalls.
    const cand = this.prewarmCandidate as PrewarmTileCandidate | null;
    this.prewarmCandidate = null;
    if (
      cand &&
      this.frameRasterizedTiles === 0 &&
      this.lastCompositeMs < 5 &&
      performance.now() - frameStartMs < 6 &&
      this.pendingFonts.size === 0 &&
      this.pendingDisplayLists.size === 0 &&
      this.activeCompile === null &&
      this.pendingBitmapUploads.size === 0 &&
      this.pictures.get(cand.dlId) === cand.pic
    ) {
      this.rasterizeTile(cand.dlId, cand.pic, cand.grid, cand.tx, cand.ty, cand.effSx, cand.effSy);
    }
  }

  private getCachedBlurFilter(sigma: number, clamp: boolean): ImageFilter {
    // Quantize blur sigmas to 0.5px steps so tiny floating-point variations reuse one
    // cached SkImageFilter and one compiled WebGL2 Gaussian kernel shader.
    const qSigma = Math.max(0.5, Math.round(sigma * 2) / 2);
    const key = `${qSigma}:${clamp ? 1 : 0}`;
    const existing = this.blurFilterCache.get(key);
    if (existing) return existing;
    if (this.blurFilterCache.size > 32) {
      for (const f of this.blurFilterCache.values()) f.delete();
      this.blurFilterCache.clear();
    }
    const filter = this.ck.ImageFilter.MakeBlur(
      qSigma,
      qSigma,
      clamp ? this.ck.TileMode.Clamp : this.ck.TileMode.Decal,
      null,
    );
    this.blurFilterCache.set(key, filter);
    return filter;
  }

  private rasterizeTile(
    dlId: bigint,
    pic: SkPicture,
    grid: TileGrid,
    tx: number,
    ty: number,
    effSx: number,
    effSy: number,
  ): { image: SkImage; localRect: Rect; width: number; height: number } | null {
    const ck = this.ck;
    const tilePxL = Math.max(tx * grid.tileW, grid.picPxL);
    const tilePxT = Math.max(ty * grid.tileH, grid.picPxT);
    const tilePxR = Math.min((tx + 1) * grid.tileW, grid.picPxR);
    const tilePxB = Math.min((ty + 1) * grid.tileH, grid.picPxB);
    const tw = tilePxR - tilePxL;
    const th = tilePxB - tilePxT;
    if (tw <= 0 || th <= 0) return null;

    const tileSurf = this.safeMakeSurface({
      width: tw,
      height: th,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Premul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!tileSurf) return null;

    const tileLeftLocal = tilePxL / effSx;
    const tileTopLocal = tilePxT / effSy;
    const tileRightLocal = tilePxR / effSx;
    const tileBottomLocal = tilePxB / effSy;
    const localRect: Rect = [tileLeftLocal, tileTopLocal, tileRightLocal, tileBottomLocal];

    const tc = tileSurf.getCanvas();
    tc.clear(ck.TRANSPARENT);
    tc.scale(effSx, effSy);
    tc.translate(-tileLeftLocal, -tileTopLocal);
    tc.drawPicture(pic);
    const img = tileSurf.makeImageSnapshot();
    tileSurf.delete();
    if (!img) return null;

    const key = tileKey(dlId, grid.scaleXQ, grid.scaleYQ, tx, ty);
    this.tileCache.insert(key, {
      image: img,
      localRect,
      width: tw,
      height: th,
      bytes: tw * th * 4,
      dlId,
    });
    return { image: img, localRect, width: tw, height: th };
  }

  private drawTiledPicture(
    canvas: Canvas,
    dlId: bigint,
    pic: SkPicture,
    meta: PictureMeta,
    visLocal: Rect,
    effSx: number,
    effSy: number,
    pixelAligned: boolean,
  ): boolean {
    if (this.layerStability.isVolatile(dlId, this.host.now())) return false;
    const grid = computeTileGrid(meta.cullRect, visLocal, effSx, effSy);
    if (!grid) return false;
    const ck = this.ck;
    const filterMode = pixelAligned ? ck.FilterMode.Nearest : ck.FilterMode.Linear;

    let rasterized = 0;
    const t0 = performance.now();
    // Contiguous band of completely-uncached rows collapsed into a single clipped drawPicture.
    let tailBandTop = Infinity;
    let tailBandBottom = -Infinity;
    let tailBandLeft = Infinity;
    let tailBandRight = -Infinity;

    const flushTailBand = () => {
      if (tailBandRight > tailBandLeft && tailBandBottom > tailBandTop) {
        canvas.save();
        canvas.clipRect(
          [tailBandLeft, tailBandTop, tailBandRight, tailBandBottom],
          ck.ClipOp.Intersect,
          false,
        );
        canvas.drawPicture(pic);
        canvas.restore();
        tailBandTop = Infinity;
        tailBandBottom = -Infinity;
        tailBandLeft = Infinity;
        tailBandRight = -Infinity;
      }
    };

    for (let ty = grid.ty0; ty <= grid.ty1; ty++) {
      // Check if we are out of FBO budget and this entire row is uncached — if so, merge it
      // into a single clipped drawPicture band instead of issuing one drawPicture per tile.
      const outOfBudget =
        this.frameRasterizedTiles >= MAX_NEW_TILES_PER_FRAME ||
        (rasterized > 0 && performance.now() - t0 >= NEW_TILE_BUDGET_MS);
      if (outOfBudget) {
        let rowHasCached = false;
        for (let tx = grid.tx0; tx <= grid.tx1; tx++) {
          if (this.tileCache.has(tileKey(dlId, grid.scaleXQ, grid.scaleYQ, tx, ty))) {
            rowHasCached = true;
            break;
          }
        }
        if (!rowHasCached) {
          const rowPxL = Math.max(grid.tx0 * grid.tileW, grid.picPxL);
          const rowPxT = Math.max(ty * grid.tileH, grid.picPxT);
          const rowPxR = Math.min((grid.tx1 + 1) * grid.tileW, grid.picPxR);
          const rowPxB = Math.min((ty + 1) * grid.tileH, grid.picPxB);
          if (rowPxR > rowPxL && rowPxB > rowPxT) {
            tailBandLeft = Math.min(tailBandLeft, rowPxL / effSx);
            tailBandTop = Math.min(tailBandTop, rowPxT / effSy);
            tailBandRight = Math.max(tailBandRight, rowPxR / effSx);
            tailBandBottom = Math.max(tailBandBottom, rowPxB / effSy);
          }
          continue;
        }
      }

      flushTailBand();

      for (let tx = grid.tx0; tx <= grid.tx1; tx++) {
        const key = tileKey(dlId, grid.scaleXQ, grid.scaleYQ, tx, ty);
        const cached = this.tileCache.get(key);
        if (cached) {
          this.tileSrcRect[0] = 0;
          this.tileSrcRect[1] = 0;
          this.tileSrcRect[2] = cached.width;
          this.tileSrcRect[3] = cached.height;
          canvas.drawImageRectOptions(
            cached.image,
            this.tileSrcRect,
            cached.localRect,
            filterMode,
            ck.MipmapMode.None,
            this.tilePaint,
          );
          continue;
        }

        if (
          this.frameRasterizedTiles < MAX_NEW_TILES_PER_FRAME &&
          (rasterized === 0 || performance.now() - t0 < NEW_TILE_BUDGET_MS)
        ) {
          this.tileCache.misses += 1;
          const built = this.rasterizeTile(dlId, pic, grid, tx, ty, effSx, effSy);
          if (built) {
            rasterized += 1;
            this.frameRasterizedTiles += 1;
            this.tileSrcRect[0] = 0;
            this.tileSrcRect[1] = 0;
            this.tileSrcRect[2] = built.width;
            this.tileSrcRect[3] = built.height;
            canvas.drawImageRectOptions(
              built.image,
              this.tileSrcRect,
              built.localRect,
              filterMode,
              ck.MipmapMode.None,
              this.tilePaint,
            );
            continue;
          }
        }
        // Over per-frame FBO budget on a partially-cached row: draw just this tile's rect
        // directly so there is no blank/checkerboard frame and zero overdraw.
        const tilePxL = Math.max(tx * grid.tileW, grid.picPxL);
        const tilePxT = Math.max(ty * grid.tileH, grid.picPxT);
        const tilePxR = Math.min((tx + 1) * grid.tileW, grid.picPxR);
        const tilePxB = Math.min((ty + 1) * grid.tileH, grid.picPxB);
        if (tilePxR <= tilePxL || tilePxB <= tilePxT) continue;
        const localRect: Rect = [
          tilePxL / effSx,
          tilePxT / effSy,
          tilePxR / effSx,
          tilePxB / effSy,
        ];
        canvas.save();
        canvas.clipRect(localRect, ck.ClipOp.Intersect, false);
        canvas.drawPicture(pic);
        canvas.restore();
      }
    }

    flushTailBand();

    // Capture 1 off-screen strip immediately ahead of the scroll direction for post-flush pre-warm.
    if (!this.prewarmCandidate && this.frameRasterizedTiles === 0) {
      const nextTy = this.lastScrollDirY >= 0 ? grid.ty1 + 1 : grid.ty0 - 1;
      const nextTop = Math.max(nextTy * grid.tileH, grid.picPxT);
      const nextBot = Math.min((nextTy + 1) * grid.tileH, grid.picPxB);
      if (nextBot > nextTop) {
        for (let tx = grid.tx0; tx <= grid.tx1; tx++) {
          if (!this.tileCache.has(tileKey(dlId, grid.scaleXQ, grid.scaleYQ, tx, nextTy))) {
            this.prewarmCandidate = { dlId, pic, grid, tx, ty: nextTy, effSx, effSy };
            break;
          }
        }
      }
    }
    return true;
  }

  private pxPerCss({ cssW, cssH }: CompositeCamera): { x: number; y: number } {
    return {
      x: cssW > 0 ? this.canvasEl.width / cssW : this.dpr,
      y: cssH > 0 ? this.canvasEl.height / cssH : this.dpr,
    };
  }

  /** From here on `canvas` is drawn on in CSS px of the scene. */
  private pointCamera(canvas: Canvas, camera: CompositeCamera): void {
    const { zoom, fit } = camera;
    const px = this.pxPerCss(camera);
    canvas.scale(px.x, px.y);
    if (zoom.scale !== 1 || zoom.panX !== 0 || zoom.panY !== 0) {
      canvas.translate(zoom.panX, zoom.panY);
      canvas.scale(zoom.scale, zoom.scale);
    }
    if (fit.offsetX !== 0 || fit.offsetY !== 0) {
      canvas.translate(fit.offsetX, fit.offsetY);
    }
    if (fit.scale !== 1) {
      canvas.scale(fit.scale, fit.scale);
    }
  }

  /** Draws what was typed and `scene`, just drawn, does not show yet. */
  private drawTyping(canvas: Canvas, scene: SceneFrameMsg, camera: CompositeCamera): void {
    const overlay = this.typing.overlay();
    // The caret is where the server's scroll offsets put it.
    if (!overlay || !this.typefaces.has(overlay.fontId) || this.scroll.isAhead()) return;
    const ck = this.ck;
    const { line } = overlay;
    const { x: pxX, y: pxY } = this.pxPerCss(camera);
    const { zoom, fit } = camera;
    const toPxX = (x: number) => (zoom.panX + zoom.scale * (fit.offsetX + fit.scale * x)) * pxX;
    const toPxY = (y: number) => (zoom.panY + zoom.scale * (fit.offsetY + fit.scale * y)) * pxY;

    canvas.save();
    // The letters the page will not show, and its caret, give way to what is behind them. In an
    // empty field the caret is up to a pixel off the line of the text.
    const left = Math.round(toPxX(caretAt(overlay.erase[0], line.left)));
    const top = Math.floor(toPxY(line.top - 1));
    const bottom = Math.ceil(toPxY(line.bottom + 1));
    const right = Math.ceil(toPxX(Math.max(line.x, caretAt(line.x, line.left)) + CARET_WIDTH));
    canvas.clipRect(
      [toPxX(line.clip[0]), toPxY(line.clip[1]), toPxX(line.clip[2]), toPxY(line.clip[3])],
      ck.ClipOp.Intersect,
      false,
    );
    const font = this.getCachedFont(overlay.fontId, overlay.size);
    const drawLetters = ({ ids, xs }: Glyphs) => {
      if (ids.length === 0) return;
      const positions = Float32Array.from({ length: ids.length * 2 }, (_, i) => (i % 2 ? 0 : xs[i / 2]));
      const paint = this.applySolidScratchPaint(line.color, true, false, 0, 0);
      canvas.drawGlyphs(ids, positions, 0, line.baseline, font, paint);
    };

    const behind = this.blankColumnAt(scene, camera, line, right, top, bottom - top);
    if (behind) {
      canvas.save();
      canvas.clipRect([left, top, right, bottom], ck.ClipOp.Intersect, false);
      canvas.drawImageRectOptions(
        behind,
        [0, 0, 1, bottom - top],
        [left, top, right, bottom],
        ck.FilterMode.Nearest,
        ck.MipmapMode.None,
        this.applySolidScratchPaint(0xffffffff, false, false, 0, 0),
      );
      this.pointCamera(canvas, camera);
      drawLetters(overlay.kept);
      canvas.restore();
    }
    this.pointCamera(canvas, camera);
    drawLetters(overlay.added);
    const caretX = caretAt(overlay.endX, line.left);
    canvas.drawRect(
      [caretX, line.top, caretX + CARET_WIDTH, line.bottom],
      this.applySolidScratchPaint(line.caretColor, false, false, 0, 0),
    );
    canvas.restore();
  }

  /**
   * The column of `scene` at `x` (canvas px), right of the caret of `line`, where the field is
   * blank. It is drawn apart: the screen cannot be read back (see `snapshotPng`).
   */
  private blankColumnAt(
    scene: SceneFrameMsg,
    camera: CompositeCamera,
    line: TypingOverlay["line"],
    x: number,
    top: number,
    height: number,
  ): SkImage | null {
    const key = `${x},${top},${height}`;
    if (this.blankColumn?.line === line && this.blankColumn.key === key) return this.blankColumn.image;
    this.dropBlankColumn();
    const ck = this.ck;
    const surface = this.safeMakeSurface({
      width: 1,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Premul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!surface) return null;
    try {
      const canvas = surface.getCanvas();
      canvas.translate(-x, -top);
      this.drawScene(canvas, scene, camera, null, false);
      this.blankColumn = { line, key, image: surface.makeImageSnapshot() };
      return this.blankColumn.image;
    } finally {
      surface.delete();
    }
  }

  private dropBlankColumn(): void {
    this.blankColumn?.image.delete();
    this.blankColumn = null;
  }

  /** Draws `scene` onto `canvas`, the size of this one, as `camera` places it. */
  private drawScene(
    canvas: Canvas,
    scene: SceneFrameMsg,
    camera: CompositeCamera,
    probe: LayerProbe | null = null,
    allowTileCache = true,
  ): void {
    const ck = this.ck;
    const { cssW, cssH, zoom, fit } = camera;
    const { x: pxPerCssX, y: pxPerCssY } = this.pxPerCss(camera);
    const visTop = this.multiplayerActive ? this.mpScrollY : 0;
    const visBottom = this.multiplayerActive
      ? this.mpScrollY + cssH / (fit.scale > 0 ? fit.scale : 1)
      : scene.viewportH;
    const fitScale = fit.scale > 0 ? fit.scale : 1;
    const sceneVisL = -fit.offsetX / fitScale;
    const sceneVisT = -fit.offsetY / fitScale;
    const sceneVisR = (cssW - fit.offsetX) / fitScale;
    const sceneVisB = (cssH - fit.offsetY) / fitScale;
    const isUnzoomed = zoom.scale === 1 && zoom.panX === 0 && zoom.panY === 0;

    canvas.save();
    if (probe) {
      canvas.clear(ck.TRANSPARENT);
    } else if (zoom.scale < 1 || fit.letterboxed) {
      canvas.clear(this.fillColor4f(0xff070b14));
    } else {
      canvas.clear(this.fillColor4f(scene.clearColor));
    }
    this.pointCamera(canvas, camera);
    if (!probe && (zoom.scale < 1 || fit.letterboxed) && scene.viewportW > 0 && scene.viewportH > 0) {
      canvas.clipRect([0, 0, scene.viewportW, scene.viewportH], ck.ClipOp.Intersect, false);
      canvas.drawRect(
        [0, 0, scene.viewportW, scene.viewportH],
        this.applySolidScratchPaint(scene.clearColor, false, false, 0, 0),
      );
    }

    for (let index = 0; index < scene.layers.length; index++) {
      if (probe && index !== probe.layer) continue;
      const layer = scene.layers[index];
      // Defense in depth: never apply destructive Porter-Duff mask blend modes
      // (Clear=5, DstIn=8, DstOut=10) directly onto the flattened root canvas.
      if (layer.blendMode === 5 || layer.blendMode === 8 || layer.blendMode === 10) {
        continue;
      }

      const [sx, kx, tx, ky, sy, ty] = layer.transform;
      let offX = 0;
      let offY = 0;
      if (layer.scrollId !== 0) {
        const off = this.scroll.getCumulativeOffset(layer.scrollId);
        offX = off.x;
        offY = off.y;
      }
      if (layer.sticky) {
        const st = this.scroll.stickyOffset(layer.sticky);
        offX -= st.x;
        offY -= st.y;
      }

      const axisAligned = kx === 0 && ky === 0 && sx > 0 && sy > 0;
      const dlMeta =
        layer.payload.kind === "DisplayList"
          ? this.pictureMeta.get(layer.payload.displayListId)
          : undefined;

      // Skip drawing DisplayList layers whose scrolled screen-space bounds lie
      // completely outside the viewport (avoids SkPicture replay + GPU work).
      if (
        dlMeta &&
        isUnzoomed &&
        axisAligned &&
        layer.filterBlurSigma === 0 &&
        layer.backdropBlurSigma === 0
      ) {
        const cr = dlMeta.cullRect;
        const l = cr[0] * sx + tx - offX;
        const t = cr[1] * sy + ty - offY;
        const r = cr[2] * sx + tx - offX;
        const b = cr[3] * sy + ty - offY;
        if (r < 0 || b < visTop || l > scene.viewportW || t > visBottom) {
          continue;
        }
      }

      canvas.save();

      // Clip by every ancestor ScrollNode's dynamically-positioned viewport rect.
      if (layer.scrollId !== 0) {
        let cur = layer.scrollId;
        let depth = 0;
        while (cur !== 0 && depth < 16) {
          depth += 1;
          const vp = this.scroll.getScreenViewportRect(cur);
          if (vp) {
            canvas.clipRect(vp, ck.ClipOp.Intersect, false);
          }
          const node = this.scroll.getNode(cur);
          const parent = node ? node.parentScrollId : 0;
          if (parent === cur) break;
          cur = parent;
        }
      } else if (layer.clipScrollId !== 0 && !layer.clipRect) {
        const vp = this.scroll.getScreenViewportRect(layer.clipScrollId);
        if (vp) {
          canvas.clipRect(vp, ck.ClipOp.Intersect, false);
        }
      }
      if (layer.clipRect) {
        const coff =
          layer.clipScrollId !== 0
            ? this.scroll.getCumulativeOffset(layer.clipScrollId)
            : { x: 0, y: 0 };
        canvas.clipRect(
          [
            layer.clipRect[0] - coff.x,
            layer.clipRect[1] - coff.y,
            layer.clipRect[2] - coff.x,
            layer.clipRect[3] - coff.y,
          ],
          ck.ClipOp.Intersect,
          true,
        );
      }

      if (offX !== 0 || offY !== 0) {
        canvas.translate(-offX, -offY);
      }
      if (kx !== 0 || ky !== 0 || sx !== 1 || sy !== 1) {
        this.mat3Buf[0] = sx;
        this.mat3Buf[1] = kx;
        this.mat3Buf[2] = tx;
        this.mat3Buf[3] = ky;
        this.mat3Buf[4] = sy;
        this.mat3Buf[5] = ty;
        canvas.concat(this.mat3Buf);
      } else if (tx !== 0 || ty !== 0) {
        canvas.translate(tx, ty);
      }

      const needsLayer =
        !probe &&
        (layer.opacity < 0.999 ||
          layer.blendMode !== 0 ||
          layer.filterBlurSigma > 0 ||
          layer.backdropBlurSigma > 0);

      if (needsLayer) {
        const lp = this.layerPaint;
        lp.setAlphaf(layer.opacity);
        lp.setBlendMode(layer.blendMode !== 0 ? toBlendMode(ck, layer.blendMode) : ck.BlendMode.SrcOver);
        lp.setImageFilter(
          layer.filterBlurSigma > 0 ? this.getCachedBlurFilter(layer.filterBlurSigma, false) : null,
        );
        let backdropFilter: ImageFilter | null = null;
        let layerBounds: Float32Array | Rect | undefined = undefined;
        if (layer.backdropBlurSigma > 0) {
          backdropFilter = this.getCachedBlurFilter(layer.backdropBlurSigma, true);
          if (layer.payload.kind === "DisplayList") {
            if (dlMeta) layerBounds = dlMeta.cullRect;
            else {
              const pic = this.pictures.get(layer.payload.displayListId);
              if (pic) layerBounds = pic.cullRect();
            }
          } else if (layer.payload.kind === "SolidColor") {
            layerBounds = layer.payload.rect;
          } else if (layer.payload.kind === "ExternalTexture") {
            layerBounds = layer.payload.dstRect;
          }
          if (layerBounds) {
            canvas.clipRect(layerBounds, ck.ClipOp.Intersect, true);
          }
        }
        canvas.saveLayer(lp, layerBounds ?? null, backdropFilter);
      }

      if (layer.payload.kind === "DisplayList" && probe?.payload) {
        probe.payload(canvas);
      } else if (layer.payload.kind === "DisplayList") {
        const dlId = layer.payload.displayListId;
        const pic = this.pictures.get(dlId);
        if (pic) {
          const effSx = sx * fitScale * zoom.scale * pxPerCssX;
          const effSy = sy * fitScale * zoom.scale * pxPerCssY;
          const canTile =
            allowTileCache &&
            !probe &&
            this.backend === "WebGL2" &&
            isUnzoomed &&
            axisAligned &&
            layer.filterBlurSigma === 0 &&
            layer.backdropBlurSigma === 0 &&
            effSx >= 0.25 &&
            effSx <= 8 &&
            effSy >= 0.25 &&
            effSy <= 8 &&
            dlMeta !== undefined &&
            !dlMeta.hasNonSrcOver &&
            dlMeta.opCount >= MIN_TILED_OP_COUNT;
          if (canTile && dlMeta) {
            const visLocal: Rect = [
              (sceneVisL + offX - tx) / sx,
              (sceneVisT + offY - ty) / sy,
              (sceneVisR + offX - tx) / sx,
              (sceneVisB + offY - ty) / sy,
            ];
            const fracX = Math.abs((fit.offsetX * pxPerCssX + (tx - offX) * fitScale * pxPerCssX) % 1);
            const fracY = Math.abs((fit.offsetY * pxPerCssY + (ty - offY) * fitScale * pxPerCssY) % 1);
            const pixelAligned =
              (fracX < 1e-3 || fracX > 1 - 1e-3) && (fracY < 1e-3 || fracY > 1 - 1e-3);
            if (!this.drawTiledPicture(canvas, dlId, pic, dlMeta, visLocal, effSx, effSy, pixelAligned)) {
              canvas.drawPicture(pic);
            }
          } else {
            canvas.drawPicture(pic);
          }
        }
      } else if (layer.payload.kind === "SolidColor") {
        canvas.drawRect(
          layer.payload.rect,
          this.applySolidScratchPaint(layer.payload.color, false, false, 0, 0),
        );
      } else if (layer.payload.kind === "ExternalTexture") {
        const sid = layer.payload.surfaceId;
        const pausedDec = this.videoDecoders.get(sid);
        if (pausedDec?.pausedOffscreen && this.isExternalSurfaceNearViewport(sid, 0.5)) {
          pausedDec.pausedOffscreen = false;
          this.onKeyframeRequest?.(sid);
        }
        const tex = this.externalTextures.get(sid);
        if (tex) {
          this.tileSrcRect[0] = 0;
          this.tileSrcRect[1] = 0;
          this.tileSrcRect[2] = tex.width();
          this.tileSrcRect[3] = tex.height();
          canvas.drawImageRectOptions(
            tex,
            this.tileSrcRect,
            layer.payload.dstRect,
            ck.FilterMode.Linear,
            ck.MipmapMode.None,
            this.applySolidScratchPaint(0xffffffff, true, false, 0, 0),
          );
        }
      }

      if (needsLayer) {
        canvas.restore();
      }
      canvas.restore();
    }

    canvas.restore();
  }

  private commitDecodedImage(imageId: bigint, img: SkImage): void {
    const prev = this.images.get(imageId);
    if (prev) prev.delete();
    this.images.set(imageId, img);
    const deps = this.pendingImageDependents.get(imageId);
    if (deps) {
      this.pendingImageDependents.delete(imageId);
      // Coalesce image-dependent DisplayList rebuilds into pendingDisplayLists instead of
      // synchronously recompiling full pages on every single image decode completion.
      for (const dep of deps) {
        this.enqueueDependentDisplayList(dep);
      }
    }
    this.dirty = true;
  }

  private fillColor4f(argb: number): Float32Array {
    this.color4fBuf[0] = ((argb >>> 16) & 0xff) / 255;
    this.color4fBuf[1] = ((argb >>> 8) & 0xff) / 255;
    this.color4fBuf[2] = (argb & 0xff) / 255;
    this.color4fBuf[3] = ((argb >>> 24) & 0xff) / 255;
    return this.color4fBuf;
  }

  private fillRRect(buf: Float32Array, rect: Rect, rx: number, ry: number): Float32Array {
    buf[0] = rect[0];
    buf[1] = rect[1];
    buf[2] = rect[2];
    buf[3] = rect[3];
    buf[4] = rx;
    buf[5] = ry;
    buf[6] = rx;
    buf[7] = ry;
    buf[8] = rx;
    buf[9] = ry;
    buf[10] = rx;
    buf[11] = ry;
    return buf;
  }

  private fillGradColors(colors: Uint32Array): Float32Array {
    const need = colors.length * 4;
    if (this.gradColorBuf.length < need) {
      this.gradColorBuf = new Float32Array(Math.max(need, this.gradColorBuf.length * 2));
    }
    const out = this.gradColorBuf.subarray(0, need);
    for (let i = 0; i < colors.length; i++) {
      const argb = colors[i];
      const o = i * 4;
      out[o] = ((argb >>> 16) & 0xff) / 255;
      out[o + 1] = ((argb >>> 8) & 0xff) / 255;
      out[o + 2] = (argb & 0xff) / 255;
      out[o + 3] = ((argb >>> 24) & 0xff) / 255;
    }
    return out;
  }

  private applySolidScratchPaint(
    color: number,
    antialias: boolean,
    stroke: boolean,
    strokeWidth: number,
    blendMode: number,
  ): SkPaint {
    const sp = this.scratchPaint;
    if (antialias !== this.scratchAA) {
      sp.setAntiAlias(antialias);
      this.scratchAA = antialias;
    }
    if (color !== this.scratchColor) {
      sp.setColor(this.fillColor4f(color));
      this.scratchColor = color;
    }
    if (stroke !== this.scratchStroke) {
      sp.setStyle(stroke ? this.ck.PaintStyle.Stroke : this.ck.PaintStyle.Fill);
      this.scratchStroke = stroke;
    }
    if (stroke && strokeWidth !== this.scratchStrokeWidth) {
      sp.setStrokeWidth(strokeWidth);
      this.scratchStrokeWidth = strokeWidth;
    }
    if (blendMode !== this.scratchBlendMode) {
      sp.setBlendMode(blendMode !== 0 ? toBlendMode(this.ck, blendMode) : this.ck.BlendMode.SrcOver);
      this.scratchBlendMode = blendMode;
    }
    return sp;
  }

  /**
   * Prepares an `SkPaint` for `paint`. Returns `null` when the dirty-tracked reusable
   * `this.scratchPaint` was updated (zero allocations), or an array whose `[0]` is a fresh
   * `SkPaint` followed by its owned Shader/MaskFilter/PathEffect disposables.
   */
  private acquirePaint(paint: Paint): Array<{ delete(): void }> | null {
    if (
      !paint.shader &&
      (paint.blurSigma === null || paint.blurSigma <= 0) &&
      (!paint.dash || paint.dash.intervals.length < 2)
    ) {
      this.applySolidScratchPaint(
        paint.color,
        paint.antialias,
        paint.stroke,
        paint.strokeWidth,
        paint.blendMode,
      );
      return null;
    }

    const ck = this.ck;
    const skPaint = new ck.Paint();
    const disposables: Array<{ delete(): void }> = [skPaint];

    skPaint.setAntiAlias(paint.antialias);
    skPaint.setColor(this.fillColor4f(paint.color));
    skPaint.setStyle(paint.stroke ? ck.PaintStyle.Stroke : ck.PaintStyle.Fill);
    if (paint.stroke) {
      skPaint.setStrokeWidth(paint.strokeWidth);
    }
    if (paint.blendMode !== 0) {
      skPaint.setBlendMode(toBlendMode(ck, paint.blendMode));
    }
    if (paint.shader) {
      const s = paint.shader;
      let shader = null;
      if (s.kind === "Linear") {
        shader = ck.Shader.MakeLinearGradient(
          [s.x0, s.y0],
          [s.x1, s.y1],
          this.fillGradColors(s.colors),
          s.positions as unknown as number[],
          toTileMode(ck, s.tileMode),
          isIdentityMat(s.matrix) ? undefined : toMat3(s.matrix),
        );
      } else if (s.kind === "Radial") {
        shader = ck.Shader.MakeRadialGradient(
          [s.cx, s.cy],
          s.radius,
          this.fillGradColors(s.colors),
          s.positions as unknown as number[],
          toTileMode(ck, s.tileMode),
          isIdentityMat(s.matrix) ? undefined : toMat3(s.matrix),
        );
      } else if (s.kind === "Conical") {
        shader = ck.Shader.MakeTwoPointConicalGradient(
          [s.startX, s.startY],
          s.startR,
          [s.endX, s.endY],
          s.endR,
          this.fillGradColors(s.colors),
          s.positions as unknown as number[],
          toTileMode(ck, s.tileMode),
          isIdentityMat(s.matrix) ? undefined : toMat3(s.matrix),
        );
      } else if (s.kind === "Sweep") {
        shader = ck.Shader.MakeSweepGradient(
          s.cx,
          s.cy,
          this.fillGradColors(s.colors),
          s.positions as unknown as number[],
          toTileMode(ck, s.tileMode),
          isIdentityMat(s.matrix) ? null : toMat3(s.matrix),
          0,
          s.startAngle,
          s.endAngle,
        );
      } else if (s.kind === "Image") {
        const img = this.images.get(s.imageId);
        if (img) {
          const matrix = imageShaderMatrix(
            s.matrix,
            this.imageDeclaredDims.get(s.imageId),
            img.width(),
            img.height(),
          );
          shader = img.makeShaderOptions(
            toTileMode(ck, s.tmx),
            toTileMode(ck, s.tmy),
            ck.FilterMode.Linear,
            ck.MipmapMode.None,
            isIdentityMat(matrix) ? undefined : toMat3(matrix),
          );
        }
      } else if (s.kind === "Picture") {
        const pic = this.pictures.get(s.displayListId);
        if (pic) {
          shader = pic.makeShader(
            toTileMode(ck, s.tmx),
            toTileMode(ck, s.tmy),
            ck.FilterMode.Linear,
            isIdentityMat(s.matrix) ? undefined : toMat3(s.matrix),
            s.tile,
          );
        }
      }
      if (shader) {
        skPaint.setShader(shader);
        disposables.push(shader);
      }
    }
    if (paint.blurSigma !== null && paint.blurSigma > 0) {
      const maskFilter = ck.MaskFilter.MakeBlur(ck.BlurStyle.Normal, paint.blurSigma, true);
      skPaint.setMaskFilter(maskFilter);
      disposables.push(maskFilter);
    }
    if (paint.dash && paint.dash.intervals.length >= 2) {
      const pathEffect = ck.PathEffect.MakeDash(
        paint.dash.intervals as unknown as number[],
        paint.dash.phase,
      );
      if (pathEffect) {
        skPaint.setPathEffect(pathEffect);
        disposables.push(pathEffect);
      }
    }
    return disposables;
  }

  private releasePaint(disposables: Array<{ delete(): void }>): void {
    for (let i = disposables.length - 1; i >= 0; i--) {
      disposables[i].delete();
    }
  }

  private buildPath(verbs: Uint8Array, points: Float32Array, evenOdd = false) {
    const n = verbs.length;
    if (n > 0) {
      if (this.pathVerbBuf.length < n) {
        this.pathVerbBuf = new Uint8Array(Math.max(n, this.pathVerbBuf.length * 2));
      }
      const mapped = this.pathVerbBuf.subarray(0, n);
      const lut = this.bvsToSkVerb;
      let valid = true;
      for (let i = 0; i < n; i++) {
        const v = verbs[i];
        if (v > 4) {
          valid = false;
          break;
        }
        mapped[i] = lut[v];
      }
      if (valid) {
        const path = this.ck.Path.MakeFromVerbsPointsWeights(mapped, points);
        if (evenOdd) {
          path.setFillType(this.ck.FillType.EvenOdd);
        }
        return path;
      }
    }

    const builder = new this.ck.PathBuilder();
    if (evenOdd) {
      builder.setFillType(this.ck.FillType.EvenOdd);
    }
    let pi = 0;
    for (let vi = 0; vi < verbs.length; vi++) {
      const verb = verbs[vi];
      if (verb === 0) {
        builder.moveTo(points[pi], points[pi + 1]);
        pi += 2;
      } else if (verb === 1) {
        builder.lineTo(points[pi], points[pi + 1]);
        pi += 2;
      } else if (verb === 2) {
        builder.quadTo(points[pi], points[pi + 1], points[pi + 2], points[pi + 3]);
        pi += 4;
      } else if (verb === 3) {
        builder.cubicTo(
          points[pi],
          points[pi + 1],
          points[pi + 2],
          points[pi + 3],
          points[pi + 4],
          points[pi + 5],
        );
        pi += 6;
      } else if (verb === 4) {
        builder.close();
      }
    }
    const path = builder.detach();
    builder.delete();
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
        const p = this.layerPaint;
        p.setAlphaf(op.alpha / 255);
        p.setBlendMode(op.blendMode !== 0 ? toBlendMode(ck, op.blendMode) : ck.BlendMode.SrcOver);
        p.setImageFilter(
          op.blurSigma > 0 ? this.getCachedBlurFilter(op.blurSigma, false) : null,
        );
        canvas.saveLayer(p, op.bounds ?? undefined);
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
        this.mat3Buf[0] = sx;
        this.mat3Buf[1] = kx;
        this.mat3Buf[2] = tx;
        this.mat3Buf[3] = ky;
        this.mat3Buf[4] = sy;
        this.mat3Buf[5] = ty;
        canvas.concat(this.mat3Buf);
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
          this.fillRRect(this.rrectBufA, op.rect, op.rx, op.ry),
          op.difference ? ck.ClipOp.Difference : ck.ClipOp.Intersect,
          op.antialias,
        );
        break;
      case "ClipPath": {
        const path = this.buildPath(op.verbs, op.points, op.evenOdd);
        const isDiff = op.difference !== op.inverse;
        canvas.clipPath(
          path,
          isDiff ? ck.ClipOp.Difference : ck.ClipOp.Intersect,
          op.antialias,
        );
        path.delete();
        break;
      }
      case "DrawRect": {
        const d = this.acquirePaint(op.paint);
        canvas.drawRect(op.rect, d ? (d[0] as SkPaint) : this.scratchPaint);
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawRRect": {
        const d = this.acquirePaint(op.paint);
        canvas.drawRRect(
          this.fillRRect(this.rrectBufA, op.rect, op.rx, op.ry),
          d ? (d[0] as SkPaint) : this.scratchPaint,
        );
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawDRRect": {
        const d = this.acquirePaint(op.paint);
        canvas.drawDRRect(
          this.fillRRect(this.rrectBufA, op.outer, op.outerRx, op.outerRy),
          this.fillRRect(this.rrectBufB, op.inner, op.innerRx, op.innerRy),
          d ? (d[0] as SkPaint) : this.scratchPaint,
        );
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawOval": {
        const d = this.acquirePaint(op.paint);
        canvas.drawOval(op.rect, d ? (d[0] as SkPaint) : this.scratchPaint);
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawCircle": {
        const d = this.acquirePaint(op.paint);
        canvas.drawCircle(op.cx, op.cy, op.radius, d ? (d[0] as SkPaint) : this.scratchPaint);
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawLine": {
        const d = this.acquirePaint(op.paint);
        canvas.drawLine(op.x0, op.y0, op.x1, op.y1, d ? (d[0] as SkPaint) : this.scratchPaint);
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawPath": {
        const path = this.buildPath(op.verbs, op.points, op.evenOdd);
        const d = this.acquirePaint(op.paint);
        const skPaint = d ? (d[0] as SkPaint) : this.scratchPaint;
        if (op.inverse) {
          canvas.save();
          canvas.clipPath(path, ck.ClipOp.Difference, op.paint.antialias);
          canvas.drawPaint(skPaint);
          canvas.restore();
        } else {
          canvas.drawPath(path, skPaint);
        }
        if (d) this.releasePaint(d);
        path.delete();
        break;
      }
      case "DrawImageRect": {
        const img = this.images.get(op.imageId);
        if (!img) break;
        const src = imageSourceRect(
          op.src,
          this.imageDeclaredDims.get(op.imageId),
          img.width(),
          img.height(),
        );
        const argb = ((op.alpha & 0xff) << 24) | 0x00ffffff;
        canvas.drawImageRect(
          img,
          src,
          op.dst,
          this.applySolidScratchPaint(argb >>> 0, true, false, 0, 0),
        );
        break;
      }
      case "DrawGlyphs": {
        const font = this.getCachedFont(op.fontId, op.size);
        const d = this.acquirePaint(op.paint);
        canvas.drawGlyphs(
          op.glyphs,
          op.positions,
          op.originX,
          op.originY,
          font,
          d ? (d[0] as SkPaint) : this.scratchPaint,
        );
        if (d) this.releasePaint(d);
        break;
      }
      case "DrawText": {
        const font = this.getCachedFont(op.fontId, op.size);
        const d = this.acquirePaint(op.paint);
        canvas.drawText(op.text, op.x, op.y, d ? (d[0] as SkPaint) : this.scratchPaint, font);
        if (d) this.releasePaint(d);
        break;
      }
    }
  }
}
