// The report dialog's player: it plays back the seconds before Report was pressed (an
// `InstantReplay` on a canvas of its own), lets the viewer scrub to the frame that looks wrong
// and drag a box or an ellipse around what is wrong in it (`MarkLayer`). Without a recording it
// shows the screenshot, which can be marked the same way.
//
// It plays once at the recording's own pace as soon as it loads; touching anything stops that,
// and the rest of the first pass runs at full speed in the background, so every frame has a
// preview to scrub over. A frame the scrubber rests on is then drawn exactly by the core.

import { InstantReplay } from "./instant_replay";
import { MarkLayer, type MarkRect, type MarkShape, type ReportMark } from "./mark";

/** How long the scrubber rests on a frame before the core draws it exactly. */
const EXACT_AFTER_MS = 180;
/**
 * The longest the replay runs without letting the page handle events. A replay that falls
 * behind its recording's pace never waits on a timer, and stepping the core settles in
 * microtasks: without this it would hold the page until the end.
 */
const MAX_RUN_MS = 12;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Play and pause icons: glyphs like ⏸ are missing from some systems' fonts. */
const ICONS = {
  play: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 1.5v9l8-4.5z" fill="currentColor"/></svg>',
  pause:
    '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="1.5" width="3" height="9" rx="0.6" fill="currentColor"/><rect x="7" y="1.5" width="3" height="9" rx="0.6" fill="currentColor"/></svg>',
};

/** Waits until `until` (a `performance.now()` time), or at least lets the page run if overdue. */
function pacer(): (until: number) => Promise<void> {
  let ranSince = performance.now();
  return async (until) => {
    const now = performance.now();
    if (until - now > 1 || now - ranSince > MAX_RUN_MS) {
      await sleep(Math.max(0, until - now));
      ranSince = performance.now();
    }
  };
}

export class ReplayPlayer {
  /** The stage, its controls and the mark row. */
  readonly element: HTMLDivElement;
  private readonly stage: HTMLDivElement;
  private readonly still: HTMLImageElement;
  private readonly message: HTMLDivElement;
  private readonly controls: HTMLDivElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly slider: HTMLInputElement;
  private readonly time: HTMLSpanElement;
  private readonly markInfo: HTMLSpanElement;
  private readonly showMark: HTMLButtonElement;
  private readonly clearMark: HTMLButtonElement;
  private readonly tools: Record<MarkShape, HTMLButtonElement>;
  private readonly marks: MarkLayer;

  private canvas: HTMLCanvasElement | null = null;
  private replay: InstantReplay | null = null;
  private viewport = { w: 1, h: 1 };
  /** The frame shown, an index into `replay.frames`. */
  private pos = 0;
  /** The frame the mark is on; null with no mark (or on the screenshot, with no replay). */
  private markFrame: number | null = null;
  /** The first pass plays at the recording's pace until the viewer touches anything. */
  private watching = true;
  private firstPassDone = false;
  private playing = false;
  private playWhenReady = false;
  private exactTimer: number | null = null;
  private stillUrl: string | null = null;
  private showToken = 0;
  /** The mark was the mismatch watch's, not yet changed by the viewer. */
  private markPreset = false;
  private disposed = false;

  constructor() {
    this.still = el("img", { alt: "", className: "report-still" });
    this.canvas = null;
    this.message = el("div", { className: "report-stage-msg" });
    this.marks = new MarkLayer(this.viewport, {
      start: () => this.interrupt(),
      change: (rect) => this.onMark(rect),
    });
    this.stage = el("div", { className: "report-stage" }, this.still, this.marks.element, this.message);

    this.playBtn = el("button", { type: "button", className: "report-tool", title: "Play / pause (space)" });
    this.slider = el("input", { type: "range", min: "0", max: "0", step: "1", value: "0" });
    this.slider.setAttribute("aria-label", "Frame");
    this.time = el("span", { className: "report-time" });
    this.controls = el("div", { className: "report-player-controls" }, this.playBtn, this.slider, this.time);

    const tool = (shape: MarkShape, glyph: string, label: string) => {
      const b = el("button", { type: "button", className: "report-tool", title: label }, glyph);
      b.setAttribute("aria-label", label);
      b.addEventListener("click", () => this.setShape(shape));
      return b;
    };
    this.tools = {
      box: tool("box", "▭", "Mark with a box"),
      ellipse: tool("ellipse", "◯", "Mark with a circle"),
    };
    this.markInfo = el("span", { className: "report-mark-info" });
    this.showMark = el("button", { type: "button", className: "report-link" }, "Show");
    this.clearMark = el("button", { type: "button", className: "report-link" }, "Clear");
    const markRow = el(
      "div",
      { className: "report-mark-row" },
      this.tools.box,
      this.tools.ellipse,
      this.markInfo,
      this.showMark,
      this.clearMark,
    );
    this.element = el("div", { className: "report-player" }, this.stage, this.controls, markRow);

    this.playBtn.addEventListener("click", () => this.togglePlay());
    this.slider.addEventListener("input", () => {
      this.interrupt();
      this.show(Number(this.slider.value));
    });
    this.showMark.addEventListener("click", () => {
      if (this.markFrame !== null) {
        this.interrupt();
        this.show(this.markFrame);
      }
    });
    this.clearMark.addEventListener("click", () => this.marks.clear());
    this.reset();
  }

  /**
   * Loads what was captured: the recording to replay, else the screenshot alone. `preset` starts
   * marked on the newest frame (a region the mismatch watch found).
   */
  async load(recording: Uint8Array | null, screenshot: Uint8Array | null, preset: MarkRect | null = null): Promise<void> {
    this.reset();
    /** What to say over the screenshot when there is no replay to show. */
    let note: string | null = null;
    if (recording) {
      this.message.textContent = "Loading the replay…";
      const canvas = el("canvas", { className: "report-canvas", width: 1, height: 1 });
      this.canvas = canvas;
      this.stage.prepend(canvas);
      try {
        const replay = await InstantReplay.open(recording, canvas);
        if (this.disposed) {
          replay.dispose();
          return;
        }
        if (replay.frames.length > 0) {
          this.replay = replay;
          this.setViewport(replay.viewport);
          this.controls.hidden = false;
          this.slider.max = String(replay.frames.length - 1);
          this.message.textContent = "";
          if (preset) this.presetMark(preset, replay.frames.length - 1);
          void this.runFirstPass(replay);
          return;
        }
        replay.dispose();
        // The page drew nothing new in those seconds: the screenshot is all there was.
        note = "Nothing changed on screen in the seconds before you pressed Report.";
      } catch (err) {
        console.warn("Report replay failed:", err);
        note = `Could not play the recording back here (${err instanceof Error ? err.message : String(err)}).`;
      }
      canvas.remove();
      this.canvas = null;
    }
    if (screenshot) await this.showScreenshot(screenshot);
    else this.message.textContent = "Nothing to show: no screenshot or recording.";
    if (preset && screenshot) this.presetMark(preset, null);
    // The report still carries the recording: an admin's replay may do better.
    if (note) this.message.textContent = note;
  }

  /** What the viewer marked, in the page's CSS pixels. */
  get mark(): ReportMark | null {
    const rect = this.marks.rect;
    if (!rect) return null;
    const frame = this.replay && this.markFrame !== null ? this.replay.frames[this.markFrame] : null;
    return {
      frame: frame ? { drawIndex: frame.drawIndex, t: frame.t, frameSeq: frame.frameSeq } : null,
      shape: this.marks.shape,
      rect: { ...rect },
      viewport: { ...this.viewport },
    };
  }

  /** A full-size PNG of the marked frame; null when the mark is on the screenshot. */
  async markedPng(): Promise<Uint8Array | null> {
    if (!this.replay || this.markFrame === null || !this.marks.rect) return null;
    return this.replay.png(this.markFrame);
  }

  /** Keys the dialog passes on while focus is not in a text field. True: handled. */
  handleKey(ev: KeyboardEvent): boolean {
    if (!this.replay) return false;
    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
      this.interrupt();
      this.show(this.pos + (ev.key === "ArrowRight" ? 1 : -1));
      return true;
    }
    if (ev.key === " ") {
      this.togglePlay();
      return true;
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.playing = false;
    this.clearExactTimer();
    this.replay?.dispose();
    this.replay = null;
    this.canvas?.remove();
    this.canvas = null;
    if (this.stillUrl) URL.revokeObjectURL(this.stillUrl);
    this.stillUrl = null;
  }

  // --- internals ---

  private reset(): void {
    this.controls.hidden = true;
    this.still.hidden = true;
    this.message.textContent = "";
    this.pos = 0;
    this.markFrame = null;
    this.watching = true;
    this.firstPassDone = false;
    this.playing = false;
    this.playWhenReady = false;
    this.setShape("box");
    this.marks.clear();
    this.syncPlayButton();
  }

  private setViewport(viewport: { w: number; h: number }): void {
    this.viewport = { w: Math.max(1, viewport.w), h: Math.max(1, viewport.h) };
    this.stage.style.setProperty("--ar", String(this.viewport.w / this.viewport.h));
    this.marks.setViewport(this.viewport);
  }

  private async showScreenshot(png: Uint8Array): Promise<void> {
    const url = URL.createObjectURL(new Blob([new Uint8Array(png)], { type: "image/png" }));
    this.setStill(url);
    await this.still.decode().catch(() => {});
    // The screenshot is the canvas's pixels: the page's CSS size times the screen's density.
    const dpr = window.devicePixelRatio || 1;
    this.setViewport({
      w: Math.round(this.still.naturalWidth / dpr),
      h: Math.round(this.still.naturalHeight / dpr),
    });
    this.message.textContent = "";
  }

  private async runFirstPass(replay: InstantReplay): Promise<void> {
    const started = performance.now();
    const t0 = replay.frames[0].t;
    const pace = pacer();
    await replay.firstPass(
      // While the viewer watches, at the recording's pace; once they take over, at full speed.
      (i) => pace(this.watching ? started + (replay.frames[i].t - t0) : 0),
      (i) => {
        if (this.watching) this.show(i);
      },
    );
    if (this.disposed) return;
    this.firstPassDone = true;
    this.watching = false;
    if (this.playWhenReady) {
      this.playWhenReady = false;
      void this.play();
    } else {
      this.show(this.pos);
    }
    this.syncPlayButton();
  }

  /** The viewer took over: stop playing on our own. */
  private interrupt(): void {
    this.watching = false;
    this.playing = false;
    this.playWhenReady = false;
    this.syncPlayButton();
  }

  private togglePlay(): void {
    if (!this.replay) return;
    if (this.playing || (this.watching && !this.firstPassDone) || this.playWhenReady) {
      this.interrupt();
      return;
    }
    if (!this.firstPassDone) {
      this.playWhenReady = true;
      this.syncPlayButton();
      return;
    }
    void this.play();
  }

  /** Plays from the frame shown (from the start, at the end) to the last, at the recording's pace. */
  private async play(): Promise<void> {
    const replay = this.replay;
    if (!replay) return;
    this.playing = true;
    this.syncPlayButton();
    let from = this.pos >= replay.frames.length - 1 ? 0 : this.pos;
    await replay.exact(from);
    if (!this.playing) return;
    this.show(from);
    let started = performance.now();
    const pace = pacer();
    for (let i = from + 1; i < replay.frames.length && this.playing; i++) {
      await pace(started + (replay.frames[i].t - replay.frames[from].t));
      if (!this.playing) break;
      await replay.exact(i);
      if (!this.playing) break;
      this.show(i);
      if (performance.now() - started > replay.frames[i].t - replay.frames[from].t + 250) {
        // Falling behind (a slow device): carry on from here rather than rush to catch up.
        from = i;
        started = performance.now();
      }
    }
    this.playing = false;
    this.syncPlayButton();
  }

  /** Shows frame `i`: exactly if the core is on it, else its preview until the core gets there. */
  private show(i: number): void {
    const replay = this.replay;
    if (!replay) return;
    const n = Math.max(0, Math.min(i, replay.frames.length - 1));
    this.pos = n;
    this.slider.value = String(n);
    const fromEnd = (replay.durationMs - replay.frames[n].t) / 1000;
    this.time.textContent = fromEnd < 0.05 ? "0.0 s" : `−${fromEnd.toFixed(1)} s`;
    this.time.title = "Before you pressed Report";
    this.syncMark();
    this.clearExactTimer();
    if (replay.exactFrame === n) {
      this.still.hidden = true;
      return;
    }
    const token = ++this.showToken;
    void replay.preview(n).then((blob) => {
      if (!blob || token !== this.showToken || replay.exactFrame === n || this.disposed) return;
      this.setStill(URL.createObjectURL(blob));
    });
    this.exactTimer = window.setTimeout(() => {
      this.exactTimer = null;
      void replay.exact(n).then(() => {
        if (this.pos === n && replay.exactFrame === n) this.still.hidden = true;
      });
    }, EXACT_AFTER_MS);
  }

  private setStill(url: string): void {
    if (this.stillUrl) URL.revokeObjectURL(this.stillUrl);
    this.stillUrl = url;
    this.still.src = url;
    this.still.hidden = false;
  }

  private clearExactTimer(): void {
    if (this.exactTimer !== null) {
      clearTimeout(this.exactTimer);
      this.exactTimer = null;
    }
  }

  private setShape(shape: MarkShape): void {
    this.marks.setShape(shape);
    for (const [s, b] of Object.entries(this.tools)) b.setAttribute("aria-pressed", String(s === shape));
  }

  /** Marks `rect` on frame `frame` (null: the screenshot), as if the viewer had. */
  private presetMark(rect: MarkRect, frame: number | null): void {
    this.marks.show(rect);
    this.markFrame = frame;
    this.markPreset = true;
    this.syncMark();
  }

  private onMark(rect: MarkRect | null): void {
    this.markPreset = false;
    this.markFrame = rect && this.replay ? this.pos : null;
    this.syncMark();
  }

  /** The mark shows on its own frame only; elsewhere the row offers to go back to it. */
  private syncMark(): void {
    const marked = this.marks.rect !== null;
    const onScreenshot = !this.replay;
    const here = onScreenshot || this.markFrame === this.pos;
    this.marks.setVisible(here);
    this.clearMark.hidden = !marked;
    this.showMark.hidden = !marked || here;
    if (!marked) {
      this.markInfo.textContent = onScreenshot
        ? "Drag over the picture to mark what looks wrong."
        : "Stop on the frame that looks wrong, then drag over what is wrong in it.";
    } else if (this.markPreset) {
      this.markInfo.textContent =
        "Marked where Browsish's drawing differs from Chromium's. Drag again to mark something else.";
    } else if (onScreenshot || !this.replay || this.markFrame === null) {
      this.markInfo.textContent = "Marked.";
    } else {
      const f = this.replay.frames[this.markFrame];
      const fromEnd = (this.replay.durationMs - f.t) / 1000;
      this.markInfo.textContent = `Marked the frame at −${fromEnd.toFixed(1)} s.`;
    }
  }

  private syncPlayButton(): void {
    const active = this.playing || this.playWhenReady || (this.watching && !this.firstPassDone);
    this.playBtn.innerHTML = active ? ICONS.pause : ICONS.play;
    this.playBtn.setAttribute("aria-label", active ? "Pause" : "Play");
  }
}
