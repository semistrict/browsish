import type { Rect } from "../bvs/types";

/**
 * Physical-pixel edge length of one cached GPU tile.
 * 512x512 RGBA8888 = 1 MiB per tile: fine enough that newly exposed scroll bands
 * rasterize within a single frame on mobile GPUs while keeping draw-call counts low.
 */
export const GPU_TILE_PX = 512;

/** Maximum visible tiles allowed in a single layer draw before falling back to drawPicture. */
export const MAX_VISIBLE_TILES_PER_DRAW = 64;

/** Minimum PaintOp count for a DisplayList to benefit from GPU tile caching. */
export const MIN_TILED_OP_COUNT = 12;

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
  scaleXQ: number;
  scaleYQ: number;
}

/** Floor division matching Rust's `i32::div_euclid` for negative tile coordinates. */
export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/**
 * Computes the physical-pixel tile grid covering the visible portion of a DisplayList layer,
 * or null if the layer is empty, clipped out, or spans too many tiles to cache sensibly.
 */
export function computeTileGrid(
  cullRect: Rect,
  visLocal: Rect,
  effSx: number,
  effSy: number,
  tilePx = GPU_TILE_PX,
): TileGrid | null {
  if (cullRect[2] <= cullRect[0] || cullRect[3] <= cullRect[1]) return null;
  if (!(effSx > 0) || !(effSy > 0)) return null;

  const picPxL = Math.floor(cullRect[0] * effSx);
  const picPxT = Math.floor(cullRect[1] * effSy);
  const picPxR = Math.ceil(cullRect[2] * effSx);
  const picPxB = Math.ceil(cullRect[3] * effSy);

  const visPxL = Math.max(Math.floor(visLocal[0] * effSx), picPxL);
  const visPxT = Math.max(Math.floor(visLocal[1] * effSy), picPxT);
  const visPxR = Math.min(Math.ceil(visLocal[2] * effSx), picPxR);
  const visPxB = Math.min(Math.ceil(visLocal[3] * effSy), picPxB);

  if (visPxR <= visPxL || visPxB <= visPxT) return null;

  const tx0 = floorDiv(visPxL, tilePx);
  const tx1 = floorDiv(visPxR - 1, tilePx);
  const ty0 = floorDiv(visPxT, tilePx);
  const ty1 = floorDiv(visPxB - 1, tilePx);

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
    scaleXQ: Math.round(effSx * 256),
    scaleYQ: Math.round(effSy * 256),
  };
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
