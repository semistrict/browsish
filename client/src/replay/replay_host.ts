// The `RenderHost` a replay runs the render core on (see renderer/host.ts). It hands out the
// recorded times and budgets and holds each asynchronous completion back until the log says
// it happened, so the core takes the same steps in the same order as it did live.
//
// `settle` steps are matched by number, counting from the keyframe's `nextOp`; named callbacks
// (video decoder output) by name, in the order they are called.

import type { FramePrint, RenderHost, WorkBudget } from "../renderer/host";

/** How long a replay waits for asynchronous work the log says completed. */
const SETTLE_WAIT_MS = 3_000;

export class ReplayHost implements RenderHost {
  private time = 0;
  private nextOp = 1;
  /** False while loading the keyframe: completions then apply as soon as they come. */
  private following = false;
  /** The first op of the log; earlier ones were started before the keyframe. */
  private firstOp = 1;
  private loading: Promise<unknown>[] = [];
  /**
   * `settle` steps started while loading the keyframe count down from -1, clear of the log's:
   * their live counterparts predate the keyframe, so they apply as they come.
   */
  private lastLoadingOp = 0;
  private draw: ((now: number) => FramePrint | null) | null = null;
  private budgets: number[] = [];
  /** Completions that came in, per op or callback name, waiting for their turn in the log. */
  private readonly arrived = new Map<number | string, Array<() => void>>();
  private readonly waiting = new Map<number | string, () => void>();

  now(): number {
    return this.time;
  }

  settle<T>(work: Promise<T>, onValue: (value: T) => void, onError?: (err: unknown) => void): void {
    const op = this.following ? this.nextOp++ : --this.lastLoadingOp;
    const done = work.then(
      (value) => this.complete(op, () => onValue(value)),
      (err: unknown) => this.complete(op, () => onError?.(err)),
    );
    if (!this.following) this.loading.push(done);
  }

  callback<A extends unknown[]>(key: string, fn: (...args: A) => void): (...args: A) => void {
    return (...args: A) => this.complete(key, () => fn(...args));
  }

  budget(ms: number): WorkBudget {
    if (!this.following) return { more: () => true, end: () => {} };
    const limit = this.budgets.shift();
    // A run the live core did not make (a divergence): give it what it would have had.
    if (limit === undefined) return { more: (done) => done === 0 || ms === Infinity, end: () => {} };
    return { more: (done) => done < limit, end: () => {} };
  }

  frames(draw: (now: number) => FramePrint | null): () => void {
    this.draw = draw;
    return () => {
      this.draw = null;
    };
  }

  /** Waits for the keyframe's async work (image decodes) to land. */
  async finishLoading(): Promise<void> {
    while (this.loading.length > 0) {
      const batch = this.loading;
      this.loading = [];
      await Promise.allSettled(batch);
    }
  }

  /** Starts following the log: numbered steps count from the keyframe's `nextOp`. */
  follow(nextOp: number): void {
    this.following = true;
    this.firstOp = nextOp;
    this.nextOp = nextOp;
  }

  /** Sets the clock and the budgets for the log entry about to run. */
  enter(t: number, budgets: number[] | undefined): void {
    this.time = t;
    this.budgets = budgets ? [...budgets] : [];
  }

  drawFrame(now: number): FramePrint | null {
    return this.draw ? this.draw(now) : null;
  }

  /**
   * Runs the next completion of `op` (a step number or a callback name), waiting for it if it
   * has not come in yet. False when it does not come: a step started before the keyframe, or a
   * replay that diverged.
   */
  async runCompletion(op: number | string): Promise<boolean> {
    if (typeof op === "number" && (op < this.firstOp || op >= this.nextOp)) return false;
    let queue = this.arrived.get(op);
    if (!queue || queue.length === 0) {
      const came = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.waiting.delete(op);
          resolve(false);
        }, SETTLE_WAIT_MS);
        this.waiting.set(op, () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!came) return false;
      queue = this.arrived.get(op);
    }
    const run = queue?.shift();
    if (!run) return false;
    run();
    return true;
  }

  private complete(op: number | string, apply: () => void): void {
    if (!this.following || (typeof op === "number" && op < 0)) {
      apply();
      return;
    }
    const queue = this.arrived.get(op) ?? [];
    queue.push(apply);
    this.arrived.set(op, queue);
    const wake = this.waiting.get(op);
    if (wake) {
      this.waiting.delete(op);
      wake();
    }
  }
}
