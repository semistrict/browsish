import {
  CURSOR_REGION_EDITABLE,
  CURSOR_REGION_FIXED,
  CURSOR_REGION_PASS_THROUGH,
  type CursorRegion,
} from "../bvs/types.ts";

// Composite search fields (including Google's) focus their editor when the
// leading icon is tapped. Only extend into the matching row's plain backdrop.
// Leave the actual remote click in place and respect buttons and overlays.
export function tapsEditor(
  regions: CursorRegion[],
  index: number,
  x: number,
  y: number,
): boolean {
  const hit = regions[index];
  if (hit.flags & CURSOR_REGION_EDITABLE) return true;
  if (hit.cursor !== 0 || hit.flags & CURSOR_REGION_PASS_THROUGH) return false;
  const [left, top, right, bottom] = hit.rect;
  const height = bottom - top;
  if (x - left > height) return false;
  for (let i = index + 1; i < regions.length; i++) {
    const field = regions[i];
    if (!(field.flags & CURSOR_REGION_EDITABLE)) continue;
    if ((field.flags ^ hit.flags) & CURSOR_REGION_FIXED) continue;
    const [l, t, r, b] = field.rect;
    if (
      x < l && l - left <= height && r <= right && r - l >= 2 * height &&
      t >= top && t - top <= 2 && b <= bottom && bottom - b <= 2 &&
      y >= t && y <= b
    ) return true;
  }
  return false;
}

// iOS sends a compatibility click after pointerup even when the pointer
// events were canceled. It focuses the canvas and closes the keyboard.
export function preserveKeyboardFocus(canvas: HTMLCanvasElement, input: HTMLInputElement): void {
  canvas.addEventListener(
    "touchend",
    (event) => {
      if (event.cancelable && document.activeElement === input) event.preventDefault();
    },
    { passive: false },
  );
}
