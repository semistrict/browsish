// Touch scroll rails: a drag that starts out mostly vertical scrolls only vertically (and mostly
// horizontal only horizontally) until it strays well off that axis, as in Chrome on a phone.
//
// A port of Chromium's SnapScrollController (ui/events/gesture_detection/
// snap_scroll_controller.cc), which GestureProvider applies to every touch scroll and fling.
// Without it a vertical swipe carries a pixel or two of sideways jitter to the page, and
// Chromium hands such a wheel event to any horizontal scroller under the finger (a carousel,
// say) instead of to the page: the page does not move although the finger went down.

/** How much larger one axis's travel must be than the other's for the drag to rail to it. */
const MIN_RAIL_RATIO = 1.25;
/** The rail-breaking channel's minimum width, as a multiple of the touch slop. */
const CHANNEL_PER_SLOP = 1.5;
/** Display diagonal (px) over which the channel grows to its minimum width. */
const CHANNEL_PER_DISPLAY_DIAGONAL = 480;

export type RailMode = "pending" | "vertical" | "horizontal" | "free";

/**
 * How far a railed drag may wander off its axis, in total, before the rail breaks: wider on
 * larger displays, between 1.5 and 4.5 times the slop.
 */
function channelDistance(slop: number, displayW: number, displayH: number): number {
  const min = slop * CHANNEL_PER_SLOP;
  const max = min * 3;
  if (!(displayW > 0) || !(displayH > 0)) return min;
  const scaled = Math.hypot(displayW, displayH) * (min / CHANNEL_PER_DISPLAY_DIAGONAL);
  return Math.max(min, Math.min(max, scaled));
}

export class ScrollRails {
  private mode: RailMode = "free";
  private downX = 0;
  private downY = 0;
  private offAxis = { x: 0, y: 0 };
  private readonly slop: number;
  private readonly channel: number;

  /** `slop`: the drag distance a touch must travel to scroll (px); the display's size (px). */
  constructor(slop: number, displayW: number, displayH: number) {
    this.slop = slop;
    this.channel = channelDistance(slop, displayW, displayH);
  }

  get current(): RailMode {
    return this.mode;
  }

  /** A finger went down: the next drag picks its rail afresh. */
  down(x: number, y: number): void {
    this.mode = "pending";
    this.downX = x;
    this.downY = y;
    this.offAxis = { x: 0, y: 0 };
  }

  /** The finger moved to (`x`, `y`): once past the slop, the drag rails to a clear axis. */
  move(x: number, y: number): void {
    if (this.mode !== "pending") return;
    const dx = Math.abs(x - this.downX);
    const dy = Math.abs(y - this.downY);
    const maxBound = this.slop * 2;
    if (dx * dx + dy * dy > this.slop * this.slop) {
      if (!dy || (dx / dy > MIN_RAIL_RATIO && dy < maxBound)) this.mode = "horizontal";
      else if (!dx || (dy / dx > MIN_RAIL_RATIO && dx < maxBound)) this.mode = "vertical";
    }
    if (this.mode === "pending" && dx > maxBound && dy > maxBound) this.mode = "free";
  }

  /**
   * A scroll of (`dx`, `dy`): what of it to send on, with the off-axis part removed while the
   * drag stays on its rail. Wandering a channel's width off the rail in total breaks it for the
   * rest of the drag; travelling a channel's width along it forgives the wandering so far.
   */
  scroll(dx: number, dy: number): { dx: number; dy: number } {
    if (this.mode === "vertical" || this.mode === "horizontal") {
      this.offAxis.x += Math.abs(dx);
      this.offAxis.y += Math.abs(dy);
      const along = this.mode === "vertical" ? this.offAxis.y : this.offAxis.x;
      const across = this.mode === "vertical" ? this.offAxis.x : this.offAxis.y;
      if (across > this.channel) this.mode = "free";
      else if (along > this.channel) this.offAxis = { x: 0, y: 0 };
    }
    return this.railed(dx, dy);
  }

  /** A fling's velocity, railed like the drag that threw it. */
  fling(vx: number, vy: number): { vx: number; vy: number } {
    const { dx, dy } = this.railed(vx, vy);
    return { vx: dx, vy: dy };
  }

  private railed(dx: number, dy: number): { dx: number; dy: number } {
    if (this.mode === "vertical") return { dx: 0, dy };
    if (this.mode === "horizontal") return { dx, dy: 0 };
    return { dx, dy };
  }
}
