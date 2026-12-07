// The frosted overlay over the browser view while it is not connected: a spinner while the
// browser wakes or the viewer reconnects, or, once the browser fell asleep for lack of use, a
// note saying so and a way to wake it (the button, a click anywhere on it, or Enter/Space).

/** INPUT_IDLE_SHUTDOWN_MS in deploy/cloudflare/src/idle_policy.ts decides when. */
export const ASLEEP_MESSAGE = "Your cloud browser went to sleep after 30 minutes without use.";

export class WakeOverlay {
  private readonly el: HTMLElement | null;
  private readonly msg: HTMLElement | null;
  private readonly button: HTMLButtonElement | null;
  private onWake: (() => void) | null = null;

  constructor(el: HTMLElement | null) {
    this.el = el;
    this.msg = el?.querySelector<HTMLElement>(".wake-msg") ?? null;
    this.button = el?.querySelector<HTMLButtonElement>(".wake-btn") ?? null;
    el?.addEventListener("click", () => this.wake());
    document.addEventListener("keydown", (ev) => {
      if (this.onWake && (ev.key === "Enter" || ev.key === " ")) {
        ev.preventDefault();
        this.wake();
      }
    });
  }

  /** Whether it is showing the browser asleep, waiting to be woken. */
  isAsleep(): boolean {
    return this.onWake !== null;
  }

  hide(): void {
    this.onWake = null;
    this.el?.classList.remove("open", "asleep");
    if (this.button) this.button.hidden = true;
  }

  /** The browser is waking or the viewer reconnecting. Ignored while showing it asleep. */
  showWaking(message: string): void {
    if (this.isAsleep()) return;
    if (this.msg) this.msg.textContent = message;
    this.el?.classList.add("open");
  }

  /** The browser fell asleep: show it, and call `onWake` once (when someone wakes it). */
  showAsleep(onWake: () => void): void {
    this.onWake = onWake;
    if (this.msg) this.msg.textContent = ASLEEP_MESSAGE;
    if (this.button) this.button.hidden = false;
    this.el?.classList.add("open", "asleep");
    this.button?.focus();
  }

  private wake(): void {
    const onWake = this.onWake;
    if (!onWake) return;
    this.onWake = null;
    if (this.button) this.button.hidden = true;
    this.el?.classList.remove("asleep");
    if (this.msg) this.msg.textContent = "Waking your cloud browser…";
    onWake();
  }
}
