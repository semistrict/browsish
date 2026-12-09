// A three-finger tap: how a phone reports what was just on screen (it has no Alt+B). Three
// fingers that land together and lift again soon, without moving, are a gesture pages do not
// use; pinching takes two.

/** The fingers must all be down within this long, and all lift within this long of that. */
const LAND_MS = 250;
const TAP_MS = 600;
/** Movement (CSS px) that makes it a drag, not a tap. */
const SLOP_PX = 24;

export function onThreeFingerTap(target: HTMLElement, fn: () => void): void {
  let tap: { firstAt: number; threeAt: number; starts: Map<number, { x: number; y: number }> } | null =
    null;
  let first = 0;

  target.addEventListener(
    "touchstart",
    (ev) => {
      if (ev.touches.length === 1) first = ev.timeStamp;
      if (ev.touches.length !== 3) {
        if (ev.touches.length > 3) tap = null;
        return;
      }
      if (ev.timeStamp - first > LAND_MS) return;
      const starts = new Map<number, { x: number; y: number }>();
      for (const t of Array.from(ev.touches)) starts.set(t.identifier, { x: t.clientX, y: t.clientY });
      tap = { firstAt: first, threeAt: ev.timeStamp, starts };
    },
    { passive: true, capture: true },
  );
  target.addEventListener(
    "touchmove",
    (ev) => {
      if (!tap) return;
      for (const t of Array.from(ev.changedTouches)) {
        const s = tap.starts.get(t.identifier);
        if (s && Math.hypot(t.clientX - s.x, t.clientY - s.y) > SLOP_PX) {
          tap = null;
          return;
        }
      }
    },
    { passive: true, capture: true },
  );
  target.addEventListener(
    "touchend",
    (ev) => {
      if (!tap || ev.touches.length > 0) return;
      const ok = ev.timeStamp - tap.threeAt <= TAP_MS;
      tap = null;
      if (ok) fn();
    },
    { passive: true, capture: true },
  );
  target.addEventListener(
    "touchcancel",
    () => {
      tap = null;
    },
    { passive: true, capture: true },
  );
}
