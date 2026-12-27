// The frosted overlay over the browser view while it is not connected: a spinner while the
// browser wakes or the viewer reconnects, or, once nothing reconnects by itself (the browser fell
// asleep for lack of use, or the connection was refused), a note saying so and a way on (the
// button, a click anywhere on it, or Enter/Space).

/** INPUT_IDLE_SHUTDOWN_MS in deploy/cloudflare/src/idle_policy.ts decides when. */
export const ASLEEP_MESSAGE = "Your cloud browser went to sleep after 30 minutes without use.";

interface Prompt {
  /**
   * The overlay's class while it waits. The Worker's injected snippet
   * (packages/control-plane/src/client_snippet.ts) starts the browser first on `asleep`.
   */
  kind: "asleep" | "failed";
  message: string;
  button: string;
  /** What it says once answered, while `onAnswer` takes effect. */
  answered: string;
  /** Called once, when someone answers. */
  onAnswer: () => void;
}

export class WakeOverlay {
  private readonly el: HTMLElement | null;
  private readonly msg: HTMLElement | null;
  private readonly button: HTMLButtonElement | null;
  private prompt: Prompt | null = null;

  constructor(el: HTMLElement | null) {
    this.el = el;
    this.msg = el?.querySelector<HTMLElement>(".wake-msg") ?? null;
    this.button = el?.querySelector<HTMLButtonElement>(".wake-btn") ?? null;
    el?.addEventListener("click", () => this.answer());
    document.addEventListener("keydown", (ev) => {
      if (this.prompt && (ev.key === "Enter" || ev.key === " ")) {
        ev.preventDefault();
        this.answer();
      }
    });
  }

  hide(): void {
    this.prompt = null;
    this.el?.classList.remove("open", "asleep", "failed");
    if (this.button) this.button.hidden = true;
  }

  /** The browser is waking or the viewer reconnecting. Ignored while waiting for an answer. */
  showWaking(message: string): void {
    if (this.prompt) return;
    if (this.msg) this.msg.textContent = message;
    this.el?.classList.add("open");
  }

  /** The browser fell asleep: show it, and call `onWake` once (when someone wakes it). */
  showAsleep(onWake: () => void): void {
    this.ask({
      kind: "asleep",
      message: ASLEEP_MESSAGE,
      button: "Wake",
      answered: "Waking your cloud browser…",
      onAnswer: onWake,
    });
  }

  /** The browser could not be reached: say why, and call `onReload` once (when asked to). */
  showFailed(message: string, onReload: () => void): void {
    this.ask({
      kind: "failed",
      message,
      button: "Reload",
      answered: "Reloading…",
      onAnswer: onReload,
    });
  }

  private ask(prompt: Prompt): void {
    this.hide();
    this.prompt = prompt;
    if (this.msg) this.msg.textContent = prompt.message;
    if (this.button) {
      this.button.textContent = prompt.button;
      this.button.hidden = false;
    }
    this.el?.classList.add("open", prompt.kind);
    this.button?.focus();
  }

  private answer(): void {
    const prompt = this.prompt;
    if (!prompt) return;
    this.prompt = null;
    if (this.button) this.button.hidden = true;
    this.el?.classList.remove(prompt.kind);
    if (this.msg) this.msg.textContent = prompt.answered;
    prompt.onAnswer();
  }
}
