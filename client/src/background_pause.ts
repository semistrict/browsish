// Disconnects a viewer that has been in the background (hidden, so nobody can
// interact with it) for a while, so it stops counting as an active client and
// the cloud browser can hibernate. Coming back to the tab reconnects, which
// wakes the browser if it hibernated in the meantime.

/** How long a viewer may sit hidden before it disconnects. */
export const BACKGROUND_PAUSE_MS = 2 * 60 * 1000;

export interface BackgroundPauseHost {
  isHidden(): boolean;
  /** A hidden viewer that is still playing audio is in use and stays connected. */
  isAudible(): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  setPaused(paused: boolean): void;
}

export class BackgroundPause {
  private readonly host: BackgroundPauseHost;
  private readonly delayMs: number;
  private timer: unknown = null;
  private paused = false;

  constructor(host: BackgroundPauseHost, delayMs = BACKGROUND_PAUSE_MS) {
    this.host = host;
    this.delayMs = delayMs;
    this.visibilityChanged();
  }

  /** Call on every `visibilitychange`. */
  visibilityChanged(): void {
    if (this.host.isHidden()) {
      if (!this.paused && this.timer === null) this.schedule();
      return;
    }
    this.cancel();
    if (this.paused) {
      this.paused = false;
      this.host.setPaused(false);
    }
  }

  private schedule(): void {
    this.timer = this.host.setTimer(() => {
      this.timer = null;
      if (!this.host.isHidden()) return;
      if (this.host.isAudible()) {
        this.schedule();
        return;
      }
      this.paused = true;
      this.host.setPaused(true);
    }, this.delayMs);
  }

  private cancel(): void {
    if (this.timer !== null) {
      this.host.clearTimer(this.timer);
      this.timer = null;
    }
  }
}
