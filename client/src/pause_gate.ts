// Why a viewer is disconnected on purpose, and when it may connect again.
//
// - hidden: the page has been in the background a while (see background_pause.ts); showing it
//   again reconnects, waking the browser if it went to sleep meanwhile.
// - asleep: the browser was put to sleep for lack of use while this viewer was connected (the
//   server closed it with WS_CLOSE_ASLEEP). Only a deliberate wake reconnects: coming back to the
//   tab is not reason enough to start the browser again.
//
// The viewer is connected while no reason holds.

export type PauseReason = "hidden" | "asleep";

export class PauseGate {
  private readonly reasons = new Set<PauseReason>();
  private readonly apply: (paused: boolean) => void;

  /** `apply(paused)` is called whenever the viewer should disconnect or connect again. */
  constructor(apply: (paused: boolean) => void) {
    this.apply = apply;
  }

  set(reason: PauseReason, holds: boolean): void {
    const wasPaused = this.paused();
    if (holds) {
      this.reasons.add(reason);
    } else {
      this.reasons.delete(reason);
    }
    const nowPaused = this.paused();
    if (nowPaused !== wasPaused) this.apply(nowPaused);
  }

  has(reason: PauseReason): boolean {
    return this.reasons.has(reason);
  }

  paused(): boolean {
    return this.reasons.size > 0;
  }
}
