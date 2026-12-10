import type { Rect } from "../bvs/types";

/**
 * Physical-pixel dimensions of one cached GPU strip tile.
 * 1280x384 RGBA8888 = 1.875 MiB per strip: spans the full width of a 3x Retina iPhone
 * (1170-1290 px) in a single FBO so scrolling vertically into a new band triggers 1 WebKit
 * FBO allocation and 1 SkPicture R-Tree traversal instead of 3, and cuts composite draw calls 3x.
 */
export const GPU_TILE_W = 1280;
export const GPU_TILE_H = 384;
/** @deprecated Legacy square tile constant kept for backwards compatibility. */
export const GPU_TILE_PX = 512;

/** Maximum visible tiles allowed in a single layer draw before falling back to drawPicture. */
export const MAX_VISIBLE_TILES_PER_DRAW = 48;

/** Minimum PaintOp count for a DisplayList to benefit from GPU tile caching. */
export const MIN_TILED_OP_COUNT = 12;

/** Minimum physical pixel area for a DisplayList to justify GPU FBO allocation over direct drawPicture. */
export const MIN_TILED_AREA_PX = 192 * 192;

/** Number of mutations within VOLATILE_WINDOW_MS before a DisplayList is treated as animated/volatile. */
export const VOLATILE_MUTATION_THRESHOLD = 3;
export const VOLATILE_WINDOW_MS = 1500;

/** Default tile cache byte budgets (phone vs desktop). */
export const GPU_TILE_BUDGET_BYTES = {
  phone: 48 * 1024 * 1024,
  desktop: 96 * 1024 * 1024,
} as const;

export interface DeletableImage {
  delete(): void;
}

export interface TileEntry<T extends DeletableImage> {
  image: T;
  /** Layer-local destination rect corresponding to this tile's physical pixels. */
  localRect: Rect;
  /** Physical pixel dimensions of the tile image (src rect is [0, 0, width, height]). */
  width: number;
  height: number;
  bytes: number;
  dlId: bigint;
}

export interface TileGrid {
  picPxL: number;
  picPxT: number;
  picPxR: number;
  picPxB: number;
  tx0: number;
  tx1: number;
  ty0: number;
  ty1: number;
  tileW: number;
  tileH: number;
  scaleXQ: number;
  scaleYQ: number;
}

/** Floor division matching Rust's `i32::div_euclid` for negative tile coordinates. */
export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/**
 * Computes the physical-pixel tile grid covering the visible portion of a DisplayList layer,
 * or null if the layer is empty, too small, clipped out, or spans too many tiles to cache sensibly.
 */
export function computeTileGrid(
  cullRect: Rect,
  visLocal: Rect,
  effSx: number,
  effSy: number,
  tileW = GPU_TILE_W,
  tileH = GPU_TILE_H,
): TileGrid | null {
  if (cullRect[2] <= cullRect[0] || cullRect[3] <= cullRect[1]) return null;
  if (!(effSx > 0) || !(effSy > 0)) return null;

  const picPxL = Math.floor(cullRect[0] * effSx);
  const picPxT = Math.floor(cullRect[1] * effSy);
  const picPxR = Math.ceil(cullRect[2] * effSx);
  const picPxB = Math.ceil(cullRect[3] * effSy);

  const picArea = (picPxR - picPxL) * (picPxB - picPxT);
  if (picArea < MIN_TILED_AREA_PX) return null;

  const visPxL = Math.max(Math.floor(visLocal[0] * effSx), picPxL);
  const visPxT = Math.max(Math.floor(visLocal[1] * effSy), picPxT);
  const visPxR = Math.min(Math.ceil(visLocal[2] * effSx), picPxR);
  const visPxB = Math.min(Math.ceil(visLocal[3] * effSy), picPxB);

  if (visPxR <= visPxL || visPxB <= visPxT) return null;

  const tx0 = floorDiv(visPxL, tileW);
  const tx1 = floorDiv(visPxR - 1, tileW);
  const ty0 = floorDiv(visPxT, tileH);
  const ty1 = floorDiv(visPxB - 1, tileH);

  const count = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
  if (count <= 0 || count > MAX_VISIBLE_TILES_PER_DRAW) return null;

  return {
    picPxL,
    picPxT,
    picPxR,
    picPxB,
    tx0,
    tx1,
    ty0,
    ty1,
    tileW,
    tileH,
    scaleXQ: Math.round(effSx * 256),
    scaleYQ: Math.round(effSy * 256),
  };
}

/**
 * Tracks per-DisplayList mutation frequency so animated layers (news tickers, live ads,
 * CSS transitions) bypass GPU tile FBO allocation instead of thrashing FBOs every frame.
 */
export class LayerStabilityTracker {
  private readonly history = new Map<bigint, { count: number; windowStartMs: number; lastMutatedMs: number }>();

  recordMutation(dlId: bigint, nowMs: number): void {
    const prev = this.history.get(dlId);
    if (!prev || nowMs - prev.windowStartMs > VOLATILE_WINDOW_MS) {
      this.history.set(dlId, { count: 1, windowStartMs: nowMs, lastMutatedMs: nowMs });
      return;
    }
    prev.count += 1;
    prev.lastMutatedMs = nowMs;
  }

  isVolatile(dlId: bigint, nowMs: number): boolean {
    const prev = this.history.get(dlId);
    if (!prev) return false;
    if (nowMs - prev.lastMutatedMs > VOLATILE_WINDOW_MS) {
      this.history.delete(dlId);
      return false;
    }
    return prev.count >= VOLATILE_MUTATION_THRESHOLD;
  }

  delete(dlId: bigint): void {
    this.history.delete(dlId);
  }

  clear(): void {
    this.history.clear();
  }
}

export function tileKey(
  dlId: bigint,
  scaleXQ: number,
  scaleYQ: number,
  tx: number,
  ty: number,
): string {
  return `${dlId}:${scaleXQ}:${scaleYQ}:${tx}:${ty}`;
}

/**
 * Bounded LRU cache of GPU-resident Skia tile images, keyed by (displayListId, scale, tx, ty).
 * Uses Map insertion order for O(1) LRU promotion and eviction, plus a per-DL key index so
 * invalidating a recompiled or evicted DisplayList is O(tiles_for_dl).
 */
export class GpuTileCache<T extends DeletableImage> {
  private readonly entries = new Map<string, TileEntry<T>>();
  private readonly byDl = new Map<bigint, Set<string>>();
  private totalBytes = 0;
  private maxBytes: number;
  hits = 0;
  misses = 0;

  constructor(maxBytes: number = GPU_TILE_BUDGET_BYTES.desktop) {
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  setBudgetBytes(maxBytes: number): void {
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
    if (this.totalBytes > this.maxBytes) {
      this.evictLru();
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): TileEntry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // O(1) LRU touch via Map insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry;
  }

  insert(key: string, entry: TileEntry<T>): void {
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
      prev.image.delete();
      this.entries.delete(key);
      this.removeFromDlIndex(prev.dlId, key);
    }
    this.entries.set(key, entry);
    this.totalBytes += entry.bytes;
    let set = this.byDl.get(entry.dlId);
    if (!set) {
      set = new Set();
      this.byDl.set(entry.dlId, set);
    }
    set.add(key);

    if (this.totalBytes > this.maxBytes) {
      this.evictLru();
    }
  }

  hasTilesForDisplayList(dlId: bigint): boolean {
    const keys = this.byDl.get(dlId);
    return keys !== undefined && keys.size > 0;
  }

  invalidateDisplayList(dlId: bigint): void {
    const keys = this.byDl.get(dlId);
    if (!keys) return;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        entry.image.delete();
        this.entries.delete(key);
      }
    }
    this.byDl.delete(dlId);
  }

  /**
   * Selectively invalidates only tiles belonging to `dlId` that satisfy `predicate`,
   * preserving unchanged strip tiles across interest-rect shifts and partial repaints.
   * Returns the number of evicted tiles.
   */
  invalidateDisplayListWhere(dlId: bigint, predicate: (entry: TileEntry<T>) => boolean): number {
    const keys = this.byDl.get(dlId);
    if (!keys) return 0;
    let evicted = 0;
    for (const key of [...keys]) {
      const entry = this.entries.get(key);
      if (!entry) {
        keys.delete(key);
        continue;
      }
      if (predicate(entry)) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        entry.image.delete();
        this.entries.delete(key);
        keys.delete(key);
        evicted += 1;
      }
    }
    if (keys.size === 0) {
      this.byDl.delete(dlId);
    }
    return evicted;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.image.delete();
    }
    this.entries.clear();
    this.byDl.clear();
    this.totalBytes = 0;
  }

  private removeFromDlIndex(dlId: bigint, key: string): void {
    const set = this.byDl.get(dlId);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this.byDl.delete(dlId);
  }

  private evictLru(): void {
    const target = Math.floor((this.maxBytes * 3) / 4);
    for (const [key, entry] of this.entries) {
      if (this.totalBytes <= target) break;
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.removeFromDlIndex(entry.dlId, key);
      entry.image.delete();
    }
  }
}

/**
 * Decides whether to run CanvasKit WebGL2 on an OffscreenCanvas inside a Web Worker.
 *
 * On WebKit (iOS/iPadOS browsers and Safari), OffscreenCanvas commit performs synchronous
 * cross-process IPC waits and full-frame copies (`RemoteImageBufferProxy::flushDrawingContext`,
 * `tryCopyToLayer`, `sinkIntoSerializedImageBuffer`), whereas main-thread WebGL2 presents
 * directly to CoreAnimation via IOSurface with lower latency and phase-locked touch input.
 * Explicit `?worker=1` or `?worker=0` overrides always win.
 */
export function shouldUseOffscreenWorker(opts: {
  hasOffscreenCanvas: boolean;
  forceMainThread: boolean;
  forceWorker: boolean;
  forceSoftware: boolean;
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}): boolean {
  if (opts.forceMainThread || opts.forceSoftware || !opts.hasOffscreenCanvas) {
    return false;
  }
  if (opts.forceWorker) {
    return true;
  }
  const ua = opts.userAgent || "";
  const isIosDevice =
    /iPhone|iPad|iPod/i.test(ua) ||
    (opts.platform === "MacIntel" && (opts.maxTouchPoints ?? 0) > 1);
  if (isIosDevice) {
    return false;
  }
  const isSafariWebKit =
    /AppleWebKit\//i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox|Android/i.test(ua);
  if (isSafariWebKit) {
    return false;
  }
  return true;
}
