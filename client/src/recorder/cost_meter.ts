// What the flight recorder costs the render core in time: the work it does per display frame
// (logging inputs, frames and completions, and following the page's resources) and the
// keyframes it cuts. The stats HUD shows it (`RecorderStats`), so recording's cost is measured,
// not assumed.
//
// Work is charged to the display frame that follows it. Averages and peaks cover the last
// `windowMs`; keyframe times are kept apart, as a keyframe is cut once every few seconds.

/** The flight recorder's cost and state, as the stats HUD shows them. */
export interface RecorderStats {
  /** Why nothing is recorded; null while recording. */
  unavailable: string | null;
  /** Bytes of received frames the recording keeps alive. */
  heldBytes: number;
  /** Bytes the page's live resources (fonts, images, display lists, video) take of `heldBytes`. */
  resourceBytes: number;
  maxBytes: number;
  /** How far back the recording reaches now (ms). */
  spanMs: number;
  logEntries: number;
  /** Recorder time per display frame, averaged over the last window (ms). */
  msPerFrame: number;
  /** The most recorder time one display frame took in the last window, keyframes aside (ms). */
  peakFrameMs: number;
  /** How long cutting the last keyframe took (ms). */
  lastKeyframeMs: number;
  /** The longest keyframe cut since the last reset (ms). */
  peakKeyframeMs: number;
}

export type RecorderCost = Pick<
  RecorderStats,
  "msPerFrame" | "peakFrameMs" | "lastKeyframeMs" | "peakKeyframeMs"
>;

export class CostMeter {
  /** Recorder time since the last display frame. */
  private pending = 0;
  private windowStart = Number.NaN;
  private windowSpent = 0;
  private windowFrames = 0;
  private windowPeak = 0;
  private cost: RecorderCost = { msPerFrame: 0, peakFrameMs: 0, lastKeyframeMs: 0, peakKeyframeMs: 0 };

  private readonly windowMs: number;

  constructor(windowMs = 1_000) {
    this.windowMs = windowMs;
  }

  /** Charges `ms` of recorder work to the next display frame. */
  add(ms: number): void {
    this.pending += ms;
  }

  /** A keyframe took `ms` to cut. */
  keyframe(ms: number): void {
    this.cost.lastKeyframeMs = ms;
    if (ms > this.cost.peakKeyframeMs) this.cost.peakKeyframeMs = ms;
  }

  /** Closes a display frame drawn at `now`. */
  endFrame(now: number): void {
    if (Number.isNaN(this.windowStart)) this.windowStart = now;
    this.windowSpent += this.pending;
    this.windowFrames += 1;
    if (this.pending > this.windowPeak) this.windowPeak = this.pending;
    this.pending = 0;
    if (now - this.windowStart < this.windowMs) return;
    this.cost.msPerFrame = this.windowSpent / this.windowFrames;
    this.cost.peakFrameMs = this.windowPeak;
    this.windowStart = now;
    this.windowSpent = 0;
    this.windowFrames = 0;
    this.windowPeak = 0;
  }

  /** Forgets the peaks (the HUD's bench reset). */
  resetPeaks(): void {
    this.cost.peakKeyframeMs = this.cost.lastKeyframeMs;
  }

  snapshot(): RecorderCost {
    return { ...this.cost };
  }
}
