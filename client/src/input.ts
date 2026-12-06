// Input encoding shared by every canvas that forwards to the remote browser: the page and
// extension popups and side panels.

/** BVS modifier bits: 1 Shift, 2 Ctrl, 4 Alt, 8 Meta. */
export function modifiersFromEvent(e: MouseEvent | KeyboardEvent): number {
  let m = 0;
  if (e.shiftKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.altKey) m |= 4;
  if (e.metaKey) m |= 8;
  return m;
}

/** A pointer button byte: the button in bits 0..3, the click count (1..3) in bits 4..5. */
export function wireButton(button: number, clickCount: number): number {
  return (button & 0x0f) | ((clickCount & 0x03) << 4);
}

/**
 * Counts clicks locally, so double and triple clicks survive network jitter: a press of
 * the same button within 500ms and 6px of the last continues it.
 */
export class ClickCounter {
  private count = 0;
  private lastAtMs = 0;
  private lastX = 0;
  private lastY = 0;
  private lastButton = -1;

  /** Records a press and returns its click count. */
  press(button: number, x: number, y: number, atMs: number): number {
    const continues =
      button === this.lastButton &&
      atMs - this.lastAtMs <= 500 &&
      Math.abs(x - this.lastX) <= 6 &&
      Math.abs(y - this.lastY) <= 6;
    this.count = continues ? (this.count % 3) + 1 : 1;
    this.lastAtMs = atMs;
    this.lastX = x;
    this.lastY = y;
    this.lastButton = button;
    return this.count;
  }

  /** The click count of the press a release ends. */
  current(): number {
    return Math.max(1, this.count);
  }

  reset(): void {
    this.count = 0;
    this.lastAtMs = 0;
    this.lastButton = -1;
  }
}

/** Editing shortcuts (Cmd/Ctrl + A, C, X, Z, Y) the remote page handles itself. */
export const REMOTE_EDIT_CODES = new Set(["KeyA", "KeyC", "KeyX", "KeyZ", "KeyY"]);

/** The text a key press types, if any. */
export function keyText(e: KeyboardEvent): string {
  return e.key.length === 1 ? e.key : "";
}
