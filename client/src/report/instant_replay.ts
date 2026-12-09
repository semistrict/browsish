// The seconds before a report, played back in the report dialog: the flight recording runs
// through a fresh render core on a canvas of its own (replay/replayer.ts), so the live view keeps
// rendering untouched. Nothing here runs until the viewer presses Report.
//
// The first pass plays the recording at its own pace and keeps a small WebP of every frame it
// draws (`FrameStrip`), so scrubbing back shows a frame at once. The core itself only runs
// forward: showing an earlier frame exactly (`exact`) starts it again from the keyframe.

import { decodeRecording, type Recording } from "../recorder/recording";
import { Replayer } from "../replay/replayer";
import { RemoteSession } from "../renderer/session";

/** A frame the recording drew. */
export interface ReplayFrame {
  /** Its index among the log's display frames (`Replayer.draws`; replay.html's `seekFrame`). */
  drawIndex: number;
  /** When, in ms since the recording starts. */
  t: number;
  /** The scene it drew. */
  frameSeq: number;
}

/** Previews of the frames as they are first drawn, kept small and compressed. */
class FrameStrip {
  private readonly blobs: Array<Promise<Blob | null> | undefined> = [];
  private readonly width: number;
  private readonly height: number;

  constructor(sourceW: number, sourceH: number, maxWidth = 640) {
    const scale = Math.min(1, maxWidth / Math.max(1, sourceW));
    this.width = Math.max(1, Math.round(sourceW * scale));
    this.height = Math.max(1, Math.round(sourceH * scale));
  }

  /**
   * Keeps frame `i` from `source`. Call it right after the frame is drawn, in the same task: a
   * WebGL canvas's picture is only readable until it is presented.
   */
  add(i: number, source: HTMLCanvasElement): void {
    const small = new OffscreenCanvas(this.width, this.height);
    const ctx = small.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, this.width, this.height);
    this.blobs[i] = small.convertToBlob({ type: "image/webp", quality: 0.8 }).catch(() => null);
  }

  has(i: number): boolean {
    return this.blobs[i] !== undefined;
  }

  /** Frame `i`, or the nearest kept frame before it. */
  get(i: number): Promise<Blob | null> {
    for (let j = Math.min(i, this.blobs.length - 1); j >= 0; j--) {
      const blob = this.blobs[j];
      if (blob) return blob;
    }
    return Promise.resolve(null);
  }
}

export class InstantReplay {
  readonly recording: Recording;
  /** The frames that drew something, in order. */
  readonly frames: readonly ReplayFrame[];
  /** The recorded viewport, in CSS px: marks are placed in it. */
  readonly viewport: { w: number; h: number };
  private readonly replayer: Replayer;
  private readonly canvas: HTMLCanvasElement;
  private readonly strip: FrameStrip;
  /** Serializes everything that moves the core. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The frame the core shows, an index into `frames`; -1 before the first. */
  private shown = -1;
  private disposed = false;

  private constructor(recording: Recording, replayer: Replayer, canvas: HTMLCanvasElement) {
    this.recording = recording;
    this.replayer = replayer;
    this.canvas = canvas;
    const t0 = recording.keyframe.t;
    this.frames = replayer.draws.flatMap((logIndex, drawIndex) => {
      const entry = recording.log[logIndex];
      return entry.kind === "draw" && entry.print
        ? [{ drawIndex, t: entry.t - t0, frameSeq: entry.print.frameSeq }]
        : [];
    });
    const vp = recording.keyframe.state.viewport;
    this.viewport = { w: vp.w, h: vp.h };
    this.strip = new FrameStrip(Math.round(vp.w * vp.dpr), Math.round(vp.h * vp.dpr));
  }

  /** Loads `bytes` (a .brec) onto `canvas`, at the recording's keyframe. */
  static async open(bytes: Uint8Array, canvas: HTMLCanvasElement): Promise<InstantReplay> {
    const recording = decodeRecording(bytes);
    const { meta } = recording;
    const replayer = await Replayer.open(recording, (host) =>
      RemoteSession.replaying(
        canvas,
        host,
        { nativeImageDecode: meta.nativeImageDecode, forceSoftware: meta.forceSoftware },
        () => {},
      ),
    );
    return new InstantReplay(recording, replayer, canvas);
  }

  /** The recording's length (ms). */
  get durationMs(): number {
    const last = this.frames[this.frames.length - 1];
    return last ? last.t : 0;
  }

  /** The frame the canvas shows exactly; -1 before the first. */
  get exactFrame(): number {
    return this.shown;
  }

  /** A preview of frame `i` (or the nearest earlier one): quick, small. */
  preview(i: number): Promise<Blob | null> {
    return this.strip.get(i);
  }

  /**
   * Draws every frame once, from the first, keeping a preview of each. `pace(i)` is awaited
   * before frame `i`: it sets the speed (real time while the viewer watches, none when they
   * have moved on). `onFrame(i)` follows each frame drawn.
   */
  firstPass(pace: (i: number) => Promise<void>, onFrame: (i: number) => void): Promise<void> {
    return this.enqueue(async () => {
      for (let i = this.shown + 1; i < this.frames.length && !this.disposed; i++) {
        await pace(i);
        if (this.disposed) return;
        await this.replayer.seekDraw(this.frames[i].drawIndex);
        this.shown = i;
        this.strip.add(i, this.canvas);
        onFrame(i);
      }
    });
  }

  /** Shows frame `i` exactly on the canvas, starting the core again if it lies behind. */
  exact(i: number): Promise<void> {
    return this.enqueue(async () => {
      const target = Math.max(0, Math.min(i, this.frames.length - 1));
      if (this.disposed || target === this.shown || this.frames.length === 0) return;
      await this.replayer.seekDraw(this.frames[target].drawIndex);
      this.shown = target;
      if (!this.strip.has(target)) this.strip.add(target, this.canvas);
    });
  }

  /** A full-size PNG of frame `i`, as the core draws it. */
  png(i: number): Promise<Uint8Array | null> {
    return this.exact(i).then(() => (this.disposed ? null : this.replayer.snapshotPng()));
  }

  dispose(): void {
    this.disposed = true;
    void this.queue.then(() => {
      this.replayer.dispose();
      // A page gets few WebGL contexts: give this one back now, not when it is collected.
      this.canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }
}
