// The render core's only window onto time and onto work that finishes on its own schedule.
//
// The core (`RemoteSession` + `BrowsishRenderer`) is a state machine: what it draws depends only
// on the inputs it is handed (server frames, viewer commands, flings), the frames it is asked
// to draw, and the moments asynchronous work (image decodes, video decoder output) completes.
// Everything that is not an input goes through a `RenderHost`:
//
// - `FlightRecorder` (recorder/flight_recorder.ts) is the live host. It reads the real clock and
//   logs each of these moments, so the last few seconds can be replayed exactly.
// - `ReplayHost` (replay/replay_host.ts) plays such a log back: it hands out the recorded times
//   and applies each completion at its recorded turn, so the core runs the same steps again.
//
// State-bearing code therefore reads `host.now()`, never `performance.now()`. Code that only
// measures how long something took for the stats HUD still uses `performance.now()`.

/** Where a frame left the screen: which scene it drew and where the viewer looked into it. */
export interface FramePrint {
  frameSeq: number;
  /** The document's local scroll. */
  scrollX: number;
  scrollY: number;
  /** How far the multiplayer camera looks down the shared scene; 0 outside multiplayer. */
  cameraY: number;
}

/** A run of work under a time budget, such as compiling display lists within one frame. */
export interface WorkBudget {
  /** Whether to start another item, `done` items in. */
  more(done: number): boolean;
  /** Ends the run after `done` items. */
  end(done: number): void;
}

export interface RenderHost {
  /** Logical time (ms, on the `performance.now()` clock): when the current input arrived. */
  now(): number;
  /** Applies the outcome of `work` in its turn. */
  settle<T>(work: Promise<T>, onValue: (value: T) => void, onError?: (err: unknown) => void): void;
  /**
   * Wraps a callback others call on their own schedule (a `VideoDecoder`'s output, say). `key`
   * names it for good, so a replay matches its calls however the core got there: name it by
   * what it serves (`video:<surface>:output`), never by when it was made.
   */
  callback<A extends unknown[]>(key: string, fn: (...args: A) => void): (...args: A) => void;
  /** A budget of `ms` real milliseconds for a run of work. */
  budget(ms: number): WorkBudget;
  /**
   * Calls `draw` once per display frame with the frame's time; `draw` reports what it put on
   * screen (null when it drew nothing). Returns a function that stops the frames.
   */
  frames(draw: (now: number) => FramePrint | null): () => void;
}
