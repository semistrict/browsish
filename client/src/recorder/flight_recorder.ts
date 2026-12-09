// The live `RenderHost`: it runs the render core on the real clock and display frames, and keeps
// a rolling recording of the last several seconds of it (see recording.ts, docs/RECORDING.md).
//
// Recording costs a log entry per input, display frame and async completion, and holds frames
// the transport already received. About every `keyframeIntervalMs` it cuts a keyframe, keeps
// the two newest, and drops the log before the older one, so an export covers one to two
// intervals. It cuts a keyframe right after a display frame, when the core has settled (nothing
// waiting to compile or decode), so a replay can start from it exactly; a core that never
// settles gets an unsettled keyframe after twice the interval.
//
// Every frame it holds (in the mirror, a keyframe, or the log) is counted once. Past `maxBytes`
// it drops its older keyframe; if one interval alone is too big it starts over; if the page's
// live resources alone pass half of it, it stops recording for good (`unavailable` says why).
//
// Typed text never enters a recording: the arguments of commands that only send text to the
// browser (keys, paste, find, accessibility values, presence) are blanked.

import type { ServerMessage } from "../bvs/types";
import type { CoreInput, CoreState, InputLog } from "../renderer/core";
import type { FramePrint, RenderHost, WorkBudget } from "../renderer/host";
import type { RemoteViewCommands } from "../renderer/worker-protocol";
import { BufferRefs } from "./buffer_refs.ts";
import { ResourceMirror } from "./mirror.ts";
import type { Keyframe, LogEntry, Recording, RecordingMeta } from "./recording";

export interface FlightRecorderOptions {
  /** False: run the core on the real clock without recording it. */
  record: boolean;
  keyframeIntervalMs: number;
  maxBytes: number;
  /** The clock; `performance.now` by default. */
  clock: () => number;
  requestFrame: (cb: (now: number) => void) => number;
  cancelFrame: (id: number) => void;
}

export const DEFAULT_RECORDER_OPTIONS: FlightRecorderOptions = {
  record: true,
  keyframeIntervalMs: 5_000,
  // What a report uploads is at most about this: keep it sendable from a phone.
  maxBytes: 64 * 1024 * 1024,
  clock: () => performance.now(),
  requestFrame: (cb) => globalThis.requestAnimationFrame(cb),
  cancelFrame: (id) => globalThis.cancelAnimationFrame(id),
};

/** Commands whose text arguments are the viewer's typing: recorded blank. */
const TEXT_COMMANDS: ReadonlySet<keyof RemoteViewCommands> = new Set([
  "key",
  "clipboardPaste",
  "findInPage",
  "a11yAction",
  "presenceUpdate",
  "sendCollabAction",
]);

/** The input as recorded: text the viewer typed blanked out. */
function redacted(input: CoreInput): CoreInput {
  if (input.kind !== "command" || !TEXT_COMMANDS.has(input.name)) return input;
  return { ...input, args: input.args.map((a) => (typeof a === "string" ? "" : a)) };
}

/** What the recorder needs to know of the core. */
export interface CoreProbe {
  /** The core's own state, for a keyframe. */
  state(): CoreState;
  /** Whether nothing waits to be compiled: a keyframe cut now replays exactly. */
  settled(): boolean;
}

interface HeldKeyframe {
  keyframe: Keyframe;
  /** Index in `log` of the first entry after it. */
  logIndex: number;
}

export class FlightRecorder implements RenderHost, InputLog {
  private readonly opts: FlightRecorderOptions;
  private time: number;
  private nextOp = 1;
  /** `settle` steps started and not yet completed. */
  private inFlight = 0;
  private readonly refs = new BufferRefs();
  private readonly mirror = new ResourceMirror(this.refs);
  private log: LogEntry[] = [];
  private keyframes: HeldKeyframe[] = [];
  private probe: CoreProbe | null = null;
  /** When the next keyframe fell due while the core had not settled. */
  private dueSince: number | null = null;
  private stoppedBecause: string | null = null;

  constructor(options: Partial<FlightRecorderOptions> = {}) {
    this.opts = { ...DEFAULT_RECORDER_OPTIONS, ...options };
    this.time = this.opts.clock();
    if (!this.opts.record) this.stoppedBecause = "this view does not record";
  }

  /** Where keyframes read the core from. Recording starts at the next display frame. */
  attach(probe: CoreProbe): void {
    this.probe = probe;
  }

  /** Why there is no recording, or null when there is one. */
  get unavailable(): string | null {
    return this.stoppedBecause ?? (this.keyframes.length === 0 ? "nothing recorded yet" : null);
  }

  // --- RenderHost ---

  now(): number {
    return this.time;
  }

  settle<T>(work: Promise<T>, onValue: (value: T) => void, onError?: (err: unknown) => void): void {
    const op = this.nextOp++;
    this.inFlight += 1;
    work.then(
      (value) => {
        this.inFlight -= 1;
        this.enter({ t: this.opts.clock(), kind: "async", op, ok: true });
        onValue(value);
      },
      (err: unknown) => {
        this.inFlight -= 1;
        this.enter({ t: this.opts.clock(), kind: "async", op, ok: false });
        onError?.(err);
      },
    );
  }

  callback<A extends unknown[]>(key: string, fn: (...args: A) => void): (...args: A) => void {
    return (...args: A) => {
      this.enter({ t: this.opts.clock(), kind: "async", op: key, ok: true });
      fn(...args);
    };
  }

  budget(ms: number): WorkBudget {
    const start = this.opts.clock();
    return {
      more: (done) => done === 0 || this.opts.clock() - start < ms,
      end: (done) => {
        const entry = this.log[this.log.length - 1];
        if (entry) (entry.budgets ??= []).push(done);
      },
    };
  }

  frames(draw: (now: number) => FramePrint | null): () => void {
    let id = 0;
    let stopped = false;
    const step = (now: number) => {
      if (stopped) return;
      const entry: LogEntry = { t: now, kind: "draw", print: null };
      this.enter(entry);
      entry.print = draw(now);
      this.maybeCutKeyframe(now);
      id = this.opts.requestFrame(step);
    };
    id = this.opts.requestFrame(step);
    return () => {
      stopped = true;
      this.opts.cancelFrame(id);
    };
  }

  // --- InputLog ---

  record(input: CoreInput, msg?: ServerMessage): void {
    const t = this.opts.clock();
    this.enter({ t, kind: "input", input: redacted(input) });
    if (this.stoppedBecause !== null || input.kind !== "server") return;
    if (msg) this.mirror.observe(msg, input.frame);
    this.enforceLimit();
  }

  // --- Export ---

  /** The recording from the oldest keyframe held up to now. */
  export(meta: Omit<RecordingMeta, "version" | "exportedAtMs" | "exportedAtPerfMs">): Recording {
    const first = this.keyframes[0];
    if (!first || this.stoppedBecause !== null) {
      throw new Error(`No recording: ${this.unavailable}`);
    }
    return {
      meta: {
        version: 1,
        exportedAtMs: Date.now(),
        exportedAtPerfMs: this.opts.clock(),
        ...meta,
      },
      keyframe: first.keyframe,
      log: this.log.slice(first.logIndex),
    };
  }

  // --- internals ---

  private enter(entry: LogEntry): void {
    this.time = entry.t;
    if (this.stoppedBecause !== null || this.keyframes.length === 0) return;
    this.log.push(entry);
    if (entry.kind === "input" && entry.input.kind === "server") this.refs.retain(entry.input.frame);
  }

  /** After a display frame: cut a keyframe if one is due and the core has settled. */
  private maybeCutKeyframe(now: number): void {
    const probe = this.probe;
    if (!probe || this.stoppedBecause !== null) return;
    const newest = this.keyframes[this.keyframes.length - 1];
    if (newest && now - newest.keyframe.t < this.opts.keyframeIntervalMs) return;
    this.dueSince ??= now;
    const settled = this.inFlight === 0 && probe.settled();
    if (!settled && now - this.dueSince < this.opts.keyframeIntervalMs) return;
    this.dueSince = null;
    const frames = this.mirror.frames();
    for (const f of frames) this.refs.retain(f);
    this.keyframes.push({
      keyframe: { t: now, frames, state: probe.state(), nextOp: this.nextOp, settled },
      logIndex: this.log.length,
    });
    if (this.keyframes.length > 2) this.dropOldestKeyframe();
  }

  private dropOldestKeyframe(): void {
    const dropped = this.keyframes.shift();
    if (dropped) for (const f of dropped.keyframe.frames) this.refs.release(f);
    const keepFrom = this.keyframes[0]?.logIndex ?? this.log.length;
    for (let i = 0; i < keepFrom; i++) {
      const entry = this.log[i];
      if (entry.kind === "input" && entry.input.kind === "server") this.refs.release(entry.input.frame);
    }
    this.log = this.log.slice(keepFrom);
    for (const held of this.keyframes) held.logIndex -= keepFrom;
  }

  private enforceLimit(): void {
    while (this.refs.bytes > this.opts.maxBytes && this.keyframes.length > 1) {
      this.dropOldestKeyframe();
    }
    if (this.refs.bytes <= this.opts.maxBytes) return;
    if (this.mirror.bytes > this.opts.maxBytes / 2) {
      this.stop(
        `the page holds ${Math.round(this.mirror.bytes / 1048576)} MB of resources, more than ` +
          `the recorder keeps (${Math.round(this.opts.maxBytes / 2097152)} MB)`,
      );
      return;
    }
    // One interval's traffic outgrew the limit: start over from a keyframe at the next frame.
    while (this.keyframes.length > 0) this.dropOldestKeyframe();
  }

  private stop(reason: string): void {
    this.stoppedBecause = reason;
    this.keyframes = [];
    this.log = [];
    this.mirror.clear();
    this.refs.clear();
  }
}
