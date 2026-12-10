// Noticing on its own that Browsish draws a page differently from Chromium. Every half minute,
// and only once the page has been still for a few seconds, the viewer compares a small copy of
// what it drew with a frame Chromium takes of the tab
// (`GET api/tabs/<id>/reference-frame.jpg`, crates/browsish-server/src/reference_frames_api.rs).
// A difference in the same place on two checks in a row is a lasting mismatch: the report
// button gets a dot, and pressing it marks the region that differs. Nothing is sent anywhere
// unless the viewer then sends a report. Never per frame: a check costs a 160 px drawing and
// one screenshot.

import type { Thumb } from "../renderer/engine";

/** How often a still page is checked. */
const CHECK_EVERY_MS = 30_000;
/** A difference is checked again this soon, to see whether it lasts. */
const CONFIRM_AFTER_MS = 5_000;
/** How long the page must have been still. */
const STILL_FOR_MS = 3_000;
/** The size the two pictures are compared at, and of a compared cell (px). */
const COMPARE_WIDTH = 80;
const CELL = 8;
/** A cell differs when its mean luminance difference passes this (of 255). */
const CELL_THRESHOLD = 40;
/** Scenes a check may itself make Chromium draw (a screenshot draws a frame or two). */
const SCENES_A_CHECK_DRAWS = 3;

/** Luminance, one byte a pixel. */
export interface Gray {
  width: number;
  height: number;
  data: Uint8Array;
}

/** The cells (`CELL` px squares, row-major index) where `a` and `b` differ. */
export function differingCells(a: Gray, b: Gray): Set<number> {
  const out = new Set<number>();
  if (a.width !== b.width || a.height !== b.height) return out;
  const cols = Math.ceil(a.width / CELL);
  const rows = Math.ceil(a.height / CELL);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      let n = 0;
      for (let y = r * CELL; y < Math.min(a.height, (r + 1) * CELL); y++) {
        for (let x = c * CELL; x < Math.min(a.width, (c + 1) * CELL); x++) {
          const i = y * a.width + x;
          sum += Math.abs(a.data[i] - b.data[i]);
          n += 1;
        }
      }
      if (n > 0 && sum / n > CELL_THRESHOLD) out.add(r * cols + c);
    }
  }
  return out;
}

/** The region `cells` cover, in the CSS px of a `viewport` the `width`-px pictures show. */
export function cellsRegion(
  cells: Iterable<number>,
  width: number,
  height: number,
  viewport: { w: number; h: number },
): { x: number; y: number; w: number; h: number } | null {
  const cols = Math.ceil(width / CELL);
  let l = Infinity;
  let t = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  for (const i of cells) {
    const x = (i % cols) * CELL;
    const y = Math.floor(i / cols) * CELL;
    l = Math.min(l, x);
    t = Math.min(t, y);
    r = Math.max(r, Math.min(width, x + CELL));
    b = Math.max(b, Math.min(height, y + CELL));
  }
  if (!Number.isFinite(l)) return null;
  const sx = viewport.w / width;
  const sy = viewport.h / height;
  return { x: l * sx, y: t * sy, w: (r - l) * sx, h: (b - t) * sy };
}

/** What the watch needs of the viewer. */
export interface MismatchSources {
  /** The page shown, its scene, and whether it can be compared now (zoom 1, solo, visible). */
  state(): { url: string; frameSeq: number; scrollY: number; tabId: number; comparable: boolean };
  /** The viewport, in CSS px. */
  viewport(): { w: number; h: number };
  thumb(maxWidth: number): Promise<Thumb | null>;
  /**
   * Chromium's frame of the tab now, at its own size (the browser never scales it: that would
   * make Chromium draw the page small for every viewer), and the scene it was asked at.
   */
  chromium(tabId: number): Promise<{ jpeg: Blob; sceneSeq: number } | null>;
  /** A lasting mismatch in `region` (CSS px), or none any more (null). */
  onMismatch(region: { x: number; y: number; w: number; h: number } | null): void;
}

/** Draws `source` at `width` px wide and returns its luminance. */
function grayOf(source: CanvasImageSource, width: number, height: number): Gray {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2D context");
  ctx.drawImage(source, 0, 0, width, height);
  const px = ctx.getImageData(0, 0, width, height).data;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) {
    data[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
  }
  return { width, height, data };
}

export class MismatchWatch {
  private readonly sources: MismatchSources;
  private timer: number | null = null;
  private stillKey = "";
  private stillSince = 0;
  /** The scene once the last check was over: a check draws a scene or two of its own. */
  private seqAfterCheck = -1;
  private lastCheck = 0;
  /** The cells that differed on the last check, waiting for a second to confirm them. */
  private pending: { key: string; cells: Set<number> } | null = null;
  private reported = false;
  private running = false;
  private checks = 0;
  private lastDiffering = 0;

  constructor(sources: MismatchSources) {
    this.sources = sources;
  }

  /** How the watch has gone (the viewer's state, which reports carry). */
  status(): { checks: number; lastDifferingCells: number; suspected: boolean } {
    return { checks: this.checks, lastDifferingCells: this.lastDiffering, suspected: this.reported };
  }

  start(): void {
    this.timer ??= window.setInterval(() => void this.tick(), 1_000);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    const s = this.sources.state();
    const now = performance.now();
    // Still: the same page at the same scroll, drawing nothing new but what a check drew.
    const quietSeq = s.frameSeq <= this.seqAfterCheck + SCENES_A_CHECK_DRAWS ? this.seqAfterCheck : s.frameSeq;
    const key = `${s.url}|${Math.round(s.scrollY)}|${quietSeq}`;
    if (key !== this.stillKey) {
      this.stillKey = key;
      this.stillSince = now;
      if (this.pending && !this.pending.key.startsWith(`${s.url}|${Math.round(s.scrollY)}|`)) {
        this.pending = null;
      }
      return;
    }
    const wait = this.pending ? CONFIRM_AFTER_MS : CHECK_EVERY_MS;
    if (!s.comparable || now - this.stillSince < STILL_FOR_MS || now - this.lastCheck < wait) return;
    this.running = true;
    try {
      await this.check(s, key);
    } catch (err) {
      console.debug("Mismatch check failed:", err);
    } finally {
      this.lastCheck = performance.now();
      this.seqAfterCheck = this.sources.state().frameSeq;
      this.running = false;
    }
  }

  private async check(s: ReturnType<MismatchSources["state"]>, key: string): Promise<void> {
    const thumb = await this.sources.thumb(COMPARE_WIDTH * 2);
    const chromium = await this.sources.chromium(s.tabId);
    if (!thumb || !chromium) return;
    // Another scene came in between: these show different moments.
    if (Math.abs(chromium.sceneSeq - thumb.frameSeq) > SCENES_A_CHECK_DRAWS) return;
    const height = Math.max(1, Math.round((COMPARE_WIDTH * thumb.height) / thumb.width));
    // Scaled with averaging: drawing a full-size frame straight down to a few dozen pixels
    // samples single pixels, and text turns into noise that reads as a difference.
    const small = { resizeWidth: COMPARE_WIDTH, resizeHeight: height, resizeQuality: "high" } as const;
    const mine = await createImageBitmap(new ImageData(new Uint8ClampedArray(thumb.rgba), thumb.width, thumb.height), small);
    const theirs = await createImageBitmap(chromium.jpeg, small);
    const cells = differingCells(grayOf(mine, COMPARE_WIDTH, height), grayOf(theirs, COMPARE_WIDTH, height));
    mine.close();
    theirs.close();
    this.checks += 1;
    this.lastDiffering = cells.size;
    const pageKey = key.slice(0, key.lastIndexOf("|") + 1);
    if (cells.size === 0) {
      this.pending = null;
      if (this.reported) this.sources.onMismatch(null);
      this.reported = false;
      return;
    }
    const before = this.pending?.key === pageKey ? this.pending.cells : null;
    const lasting = before ? [...cells].filter((c) => before.has(c)) : [];
    if (lasting.length === 0) {
      this.pending = { key: pageKey, cells };
      return;
    }
    this.pending = null;
    this.reported = true;
    this.sources.onMismatch(cellsRegion(lasting, COMPARE_WIDTH, height, this.sources.viewport()));
  }
}
