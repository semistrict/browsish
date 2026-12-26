// Runs a flight recording through a fresh render core, one log entry at a time.
//
// It loads the keyframe (the frames that rebuild what the viewer held, then the core's own
// state), then feeds the log: inputs as they arrived, display frames at their recorded times,
// async completions in their recorded turn. Each frame the live core drew left a print (which
// scene, which scroll offset); a replayed frame that leaves a different one is a divergence:
// the code being replayed does not do what the recorded code did.

import type { LogEntry, Recording } from "../recorder/recording";
import type { CoreInput, CoreState } from "../renderer/core";
import type { Rect } from "../bvs/types";
import type { FramePrint } from "../renderer/host";
import type { LayerPainters } from "../renderer/paint_probe";
import { ReplayHost } from "./replay_host.ts";

/** What a replay needs of the core it runs (`RemoteSession` in the viewer). */
export interface ReplayableCore {
  input(input: CoreInput): unknown;
  compilePending(): void;
  drainVideo(): Promise<void>;
  restoreState(state: CoreState): void;
  /** The print of a frame drawn now. */
  framePrint(): FramePrint | null;
  snapshotPng(): Uint8Array | null;
  paintersIn(rect: Rect): LayerPainters[];
  dispose(): void;
}

/** Makes a fresh core on `host`, for each (re)start of a replay. */
export type CoreFactory = (host: ReplayHost) => Promise<ReplayableCore>;

export interface Divergence {
  /** Index of the log entry. */
  entry: number;
  what: string;
}

/** Scroll offsets within this many CSS px count as the same. */
const SCROLL_TOLERANCE_PX = 0.5;

export class Replayer {
  readonly recording: Recording;
  private readonly makeCore: CoreFactory;
  private host: ReplayHost;
  private session: ReplayableCore;
  /** Index of the next log entry to run. */
  private next = 0;
  private readonly divergences: Divergence[] = [];
  /** What the live core last drew, once the log has said. */
  private liveShows: FramePrint | null = null;
  /** Indexes of the log's display frames. */
  readonly draws: number[];

  private constructor(
    recording: Recording,
    makeCore: CoreFactory,
    host: ReplayHost,
    session: ReplayableCore,
  ) {
    this.recording = recording;
    this.makeCore = makeCore;
    this.host = host;
    this.session = session;
    this.draws = recording.log.flatMap((e, i) => (e.kind === "draw" ? [i] : []));
  }

  static async open(recording: Recording, makeCore: CoreFactory): Promise<Replayer> {
    const { host, session } = await Replayer.start(recording, makeCore);
    return new Replayer(recording, makeCore, host, session);
  }

  /** A core at the recording's keyframe. */
  private static async start(
    recording: Recording,
    makeCore: CoreFactory,
  ): Promise<{ host: ReplayHost; session: ReplayableCore }> {
    const { keyframe } = recording;
    const host = new ReplayHost();
    const session = await makeCore(host);
    host.enter(keyframe.t, undefined);
    for (const frame of keyframe.frames) session.input({ kind: "server", frame });
    await host.finishLoading();
    await session.drainVideo();
    session.compilePending();
    session.restoreState(keyframe.state);
    host.follow(keyframe.nextOp);
    return { host, session };
  }

  /** Index of the next log entry to run. */
  get position(): number {
    return this.next;
  }

  get log(): readonly LogEntry[] {
    return this.recording.log;
  }

  getDivergences(): readonly Divergence[] {
    return this.divergences;
  }

  /** Runs the log up to (not including) entry `index`, restarting if it lies behind. */
  async seek(index: number): Promise<void> {
    const target = Math.max(0, Math.min(index, this.recording.log.length));
    if (target < this.next) await this.restart();
    while (this.next < target) await this.runEntry(this.next++);
  }

  /** Runs the log through its `n`th display frame (counting from 0). */
  async seekDraw(n: number): Promise<void> {
    const draw = this.draws[Math.max(0, Math.min(n, this.draws.length - 1))];
    if (draw !== undefined) await this.seek(draw + 1);
  }

  /** The display frame the replay last ran, counting from 0; -1 before the first. */
  get drawIndex(): number {
    let lo = 0;
    let hi = this.draws.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.draws[mid] < this.next) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** A PNG of what the replay shows now. */
  snapshotPng(): Uint8Array | null {
    return this.session.snapshotPng();
  }

  /** What paints `rect` (CSS px of the recorded view) in the frame shown now. */
  paintersIn(rect: Rect): LayerPainters[] {
    return this.session.paintersIn(rect);
  }

  dispose(): void {
    this.session.dispose();
  }

  private async restart(): Promise<void> {
    this.session.dispose();
    const { host, session } = await Replayer.start(this.recording, this.makeCore);
    this.host = host;
    this.session = session;
    this.next = 0;
    this.divergences.length = 0;
    this.liveShows = null;
  }

  /**
   * How what the replay shows differs from what the live core showed. From an unsettled keyframe
   * the two draw one scene again at different times: the live core as images and display lists
   * that were on their way came in, the replay having loaded them all.
   */
  private compareShown(): string | null {
    return this.liveShows && compareFramePrints(this.liveShows, this.session.framePrint());
  }

  private async runEntry(index: number): Promise<void> {
    const entry = this.recording.log[index];
    this.host.enter(entry.t, entry.budgets);
    switch (entry.kind) {
      case "input":
        this.session.input(entry.input);
        break;
      case "draw": {
        const print = this.host.drawFrame(entry.t);
        this.liveShows = entry.print ?? this.liveShows;
        const what = this.recording.keyframe.settled
          ? compareFramePrints(entry.print, print)
          : this.compareShown();
        if (what) this.divergences.push({ entry: index, what });
        break;
      }
      case "async":
        if (!(await this.host.runCompletion(entry.op))) {
          // A step started before the keyframe completes unseen by the replay; anything else
          // that does not come is a divergence.
          if (typeof entry.op === "string") {
            this.divergences.push({ entry: index, what: `${entry.op} was never called` });
          } else if (entry.op >= this.recording.keyframe.nextOp) {
            this.divergences.push({ entry: index, what: `async step ${entry.op} never completed` });
          }
        }
        break;
    }
  }
}

/** How a replayed frame differs from the recorded one; null when it does not. */
export function compareFramePrints(recorded: FramePrint | null, replayed: FramePrint | null): string | null {
  if (!recorded && !replayed) return null;
  if (!recorded) return `drew scene ${replayed!.frameSeq}, which the live core did not draw`;
  if (!replayed) return `did not draw scene ${recorded.frameSeq}`;
  if (recorded.frameSeq !== replayed.frameSeq) {
    return `drew scene ${replayed.frameSeq} instead of ${recorded.frameSeq}`;
  }
  const dx = Math.abs(recorded.scrollX - replayed.scrollX);
  const dy = Math.abs(recorded.scrollY - replayed.scrollY);
  if (dx > SCROLL_TOLERANCE_PX || dy > SCROLL_TOLERANCE_PX) {
    return (
      `scrolled to (${replayed.scrollX.toFixed(1)}, ${replayed.scrollY.toFixed(1)}) ` +
      `instead of (${recorded.scrollX.toFixed(1)}, ${recorded.scrollY.toFixed(1)})`
    );
  }
  if (Math.abs(recorded.cameraY - replayed.cameraY) > SCROLL_TOLERANCE_PX) {
    return (
      `looked ${replayed.cameraY.toFixed(1)} px down the shared page ` +
      `instead of ${recorded.cameraY.toFixed(1)}`
    );
  }
  return null;
}
