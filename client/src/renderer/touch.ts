import { ScrollRails } from "./scroll_rails.ts";

export const MIN_VIEW_ZOOM = 0.5;
export const MAX_VIEW_ZOOM = 4.0;
export const VIEW_ZOOM_STOPS = [
  0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0,
] as const;

export const TOUCH_SLOP_PX = 8;
export const LONG_PRESS_MS = 520;
export const VELOCITY_WINDOW_MS = 80;
export const VELOCITY_STALE_MS = 60;
export const MAX_FLING_VELOCITY_PX_PER_MS = 8.0;
export const KINETIC_FRICTION_PER_FRAME = 0.94;
export const KINETIC_STOP_SPEED_PX_PER_FRAME = 0.4;
export const TAP_MULTI_WINDOW_MS = 400;
export const TAP_MULTI_RADIUS_PX = 24;

export interface ViewZoomState {
  scale: number;
  panX: number;
  panY: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface TouchPoint {
  id: number;
  x: number;
  y: number;
}

export interface PinchMetrics {
  midX: number;
  midY: number;
  distance: number;
}

export function clampViewZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(MAX_VIEW_ZOOM, Math.max(MIN_VIEW_ZOOM, scale));
}

export function clampViewPan(
  scale: number,
  panX: number,
  panY: number,
  viewportW: number,
  viewportH: number,
): { panX: number; panY: number } {
  const w = Math.max(1, viewportW);
  const h = Math.max(1, viewportH);
  if (scale <= 1) {
    // Center the zoomed-out sheet inside the viewport; exact (0, 0) at scale === 1.
    return {
      panX: (w * (1 - scale)) * 0.5,
      panY: (h * (1 - scale)) * 0.5,
    };
  }
  const minPanX = w * (1 - scale);
  const minPanY = h * (1 - scale);
  return {
    panX: Math.min(0, Math.max(minPanX, panX)),
    panY: Math.min(0, Math.max(minPanY, panY)),
  };
}

export function computeViewZoom(
  current: ViewZoomState,
  targetScale: number,
  originX: number,
  originY: number,
  viewportW: number,
  viewportH: number,
  panDx = 0,
  panDy = 0,
): ViewZoomState {
  const nextScale = clampViewZoom(targetScale);
  const prevScale = clampViewZoom(current.scale);
  if (Math.abs(nextScale - 1) < 1e-4 && panDx === 0 && panDy === 0 && Math.abs(targetScale - 1) < 1e-4) {
    return { scale: 1, panX: 0, panY: 0 };
  }
  const pageX = (originX - current.panX) / prevScale;
  const pageY = (originY - current.panY) / prevScale;
  const rawPanX = originX + panDx - pageX * nextScale;
  const rawPanY = originY + panDy - pageY * nextScale;
  const clamped = clampViewPan(nextScale, rawPanX, rawPanY, viewportW, viewportH);
  return {
    scale: nextScale,
    panX: clamped.panX,
    panY: clamped.panY,
  };
}

export function viewPointToPage(state: ViewZoomState, x: number, y: number): Point2D {
  const s = state.scale > 0 ? state.scale : 1;
  return {
    x: (x - state.panX) / s,
    y: (y - state.panY) / s,
  };
}

export function pagePointToView(state: ViewZoomState, x: number, y: number): Point2D {
  return {
    x: x * state.scale + state.panX,
    y: y * state.scale + state.panY,
  };
}

export function computePinchMetrics(p1: TouchPoint, p2: TouchPoint): PinchMetrics {
  return {
    midX: (p1.x + p2.x) * 0.5,
    midY: (p1.y + p2.y) * 0.5,
    distance: Math.hypot(p2.x - p1.x, p2.y - p1.y),
  };
}

export function computePinchDelta(
  prev: PinchMetrics,
  next: PinchMetrics,
): { scaleFactor: number; panDx: number; panDy: number } {
  const scaleFactor = prev.distance > 1 ? next.distance / prev.distance : 1;
  return {
    scaleFactor,
    panDx: next.midX - prev.midX,
    panDy: next.midY - prev.midY,
  };
}

/**
 * Tracks client-side vector view zoom (0.5x..4.0x) and clamped viewport pan.
 * Shared by both BrowsishRenderer (compositor) and main.ts (input mapping) so
 * coordinate transforms remain bit-identical across main-thread and worker modes.
 */
export class ViewZoomController {
  private scale = 1;
  private panX = 0;
  private panY = 0;
  private viewportW: number;
  private viewportH: number;

  constructor(viewportW = 1280, viewportH = 800) {
    this.viewportW = Math.max(1, viewportW);
    this.viewportH = Math.max(1, viewportH);
  }

  setViewport(viewportW: number, viewportH: number): ViewZoomState {
    this.viewportW = Math.max(1, viewportW);
    this.viewportH = Math.max(1, viewportH);
    const clamped = clampViewPan(
      this.scale,
      this.panX,
      this.panY,
      this.viewportW,
      this.viewportH,
    );
    this.panX = clamped.panX;
    this.panY = clamped.panY;
    return this.getState();
  }

  getState(): ViewZoomState {
    return { scale: this.scale, panX: this.panX, panY: this.panY };
  }

  isZoomed(): boolean {
    return Math.abs(this.scale - 1) > 0.01;
  }

  setState(scale: number, panX: number, panY: number): ViewZoomState {
    const nextScale = clampViewZoom(scale);
    const clamped = clampViewPan(nextScale, panX, panY, this.viewportW, this.viewportH);
    this.scale = nextScale;
    this.panX = clamped.panX;
    this.panY = clamped.panY;
    return this.getState();
  }

  reset(): ViewZoomState {
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;
    return this.getState();
  }

  setZoom(
    targetScale: number,
    originX = this.viewportW * 0.5,
    originY = this.viewportH * 0.5,
    panDx = 0,
    panDy = 0,
  ): ViewZoomState {
    const next = computeViewZoom(
      this.getState(),
      targetScale,
      originX,
      originY,
      this.viewportW,
      this.viewportH,
      panDx,
      panDy,
    );
    this.scale = next.scale;
    this.panX = next.panX;
    this.panY = next.panY;
    return next;
  }

  zoomByFactor(
    factor: number,
    originX: number,
    originY: number,
    panDx = 0,
    panDy = 0,
  ): ViewZoomState {
    if (!Number.isFinite(factor) || factor <= 0) return this.getState();
    return this.setZoom(this.scale * factor, originX, originY, panDx, panDy);
  }

  zoomStep(
    direction: 1 | -1,
    originX = this.viewportW * 0.5,
    originY = this.viewportH * 0.5,
  ): ViewZoomState {
    let target = this.scale;
    if (direction > 0) {
      target = MAX_VIEW_ZOOM;
      for (const stop of VIEW_ZOOM_STOPS) {
        if (stop > this.scale + 0.01) {
          target = stop;
          break;
        }
      }
    } else {
      target = MIN_VIEW_ZOOM;
      for (let i = VIEW_ZOOM_STOPS.length - 1; i >= 0; i--) {
        if (VIEW_ZOOM_STOPS[i] < this.scale - 0.01) {
          target = VIEW_ZOOM_STOPS[i];
          break;
        }
      }
    }
    return this.setZoom(target, originX, originY);
  }

  /**
   * When zoomed in (> 1.0x), absorbs scroll deltas into smooth zoomed-view pan first
   * and returns any leftover overflow scaled into page coordinates for remote scrolling.
   */
  consumeScrollPan(
    deltaX: number,
    deltaY: number,
  ): { remDeltaX: number; remDeltaY: number; panned: boolean } {
    if (this.scale <= 1) {
      return { remDeltaX: deltaX, remDeltaY: deltaY, panned: false };
    }
    const prevPanX = this.panX;
    const prevPanY = this.panY;
    const clamped = clampViewPan(
      this.scale,
      prevPanX - deltaX,
      prevPanY - deltaY,
      this.viewportW,
      this.viewportH,
    );
    this.panX = clamped.panX;
    this.panY = clamped.panY;
    const consumedX = prevPanX - this.panX;
    const consumedY = prevPanY - this.panY;
    return {
      remDeltaX: (deltaX - consumedX) / this.scale,
      remDeltaY: (deltaY - consumedY) / this.scale,
      panned: Math.abs(consumedX) > 1e-4 || Math.abs(consumedY) > 1e-4,
    };
  }

  viewToPage(x: number, y: number): Point2D {
    return viewPointToPage(this.getState(), x, y);
  }

  pageToView(x: number, y: number): Point2D {
    return pagePointToView(this.getState(), x, y);
  }
}

interface PositionSample {
  x: number;
  y: number;
  t: number;
}

/**
 * Rolling ~80ms pointer velocity estimator (returns px/ms in pointer space).
 */
export class VelocityTracker {
  private samples: PositionSample[] = [];
  private readonly windowMs: number;
  private readonly staleMs: number;

  constructor(windowMs = VELOCITY_WINDOW_MS, staleMs = VELOCITY_STALE_MS) {
    this.windowMs = windowMs;
    this.staleMs = staleMs;
  }

  reset(): void {
    this.samples.length = 0;
  }

  addSample(x: number, y: number, timeMs: number): void {
    this.samples.push({ x, y, t: timeMs });
    this.prune(timeMs);
  }

  getVelocity(nowMs: number): { vx: number; vy: number } {
    this.prune(nowMs);
    const n = this.samples.length;
    if (n < 2) return { vx: 0, vy: 0 };
    const last = this.samples[n - 1];
    if (nowMs - last.t > this.staleMs) {
      return { vx: 0, vy: 0 };
    }
    const first = this.samples[0];
    const dt = last.t - first.t;
    if (dt < 1) return { vx: 0, vy: 0 };
    let vx = (last.x - first.x) / dt;
    let vy = (last.y - first.y) / dt;
    const speed = Math.hypot(vx, vy);
    if (speed > MAX_FLING_VELOCITY_PX_PER_MS) {
      const k = MAX_FLING_VELOCITY_PX_PER_MS / speed;
      vx *= k;
      vy *= k;
    }
    return { vx, vy };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    // Keep at least the most recent sample preceding the cutoff if needed for span calculation.
    while (this.samples.length > 2 && this.samples[1].t < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 1 && this.samples[0].t < cutoff - this.windowMs) {
      this.samples.shift();
    }
  }
}

export interface KineticStepResult {
  dx: number;
  dy: number;
  active: boolean;
}

/**
 * Exponential-friction inertial scroll physics (0.94 per 16ms frame, refresh-rate independent).
 */
/** A fling's velocity (px/ms); zero when none is in flight. */
export interface KineticState {
  vx: number;
  vy: number;
  active: boolean;
}

export class KineticScroller {
  private vx = 0; // px/ms in scroll direction
  private vy = 0;
  private active = false;
  private rafId = 0;
  private lastTickMs = 0;
  private readonly frictionPerFrame: number;
  private readonly stopSpeedPxPerFrame: number;

  constructor(
    frictionPerFrame = KINETIC_FRICTION_PER_FRAME,
    stopSpeedPxPerFrame = KINETIC_STOP_SPEED_PX_PER_FRAME,
  ) {
    this.frictionPerFrame = frictionPerFrame;
    this.stopSpeedPxPerFrame = stopSpeedPxPerFrame;
  }

  isActive(): boolean {
    return this.active;
  }

  captureState(): KineticState {
    return { vx: this.vx, vy: this.vy, active: this.active };
  }

  restoreState(state: KineticState): void {
    this.vx = state.vx;
    this.vy = state.vy;
    this.active = state.active;
  }

  speedPxPerFrame(): number {
    return Math.hypot(this.vx, this.vy) * 16;
  }

  /** Initializes kinetic velocity without scheduling rAF (useful for deterministic stepping/tests). */
  setVelocity(vxPxPerMs: number, vyPxPerMs: number): boolean {
    const speedPerFrame = Math.hypot(vxPxPerMs, vyPxPerMs) * 16;
    if (!Number.isFinite(speedPerFrame) || speedPerFrame < this.stopSpeedPxPerFrame) {
      this.vx = 0;
      this.vy = 0;
      this.active = false;
      return false;
    }
    this.vx = vxPxPerMs;
    this.vy = vyPxPerMs;
    this.active = true;
    return true;
  }

  /** Advances physics by `dtMs` milliseconds and returns scroll delta for this frame. */
  step(dtMs: number): KineticStepResult {
    if (!this.active) return { dx: 0, dy: 0, active: false };
    const clampedDt = Math.min(64, Math.max(1, dtMs));
    const dx = this.vx * clampedDt;
    const dy = this.vy * clampedDt;
    const decay = Math.pow(this.frictionPerFrame, clampedDt / 16);
    this.vx *= decay;
    this.vy *= decay;
    if (this.speedPxPerFrame() < this.stopSpeedPxPerFrame) {
      this.vx = 0;
      this.vy = 0;
      this.active = false;
    }
    return { dx, dy, active: this.active };
  }

  start(
    vxPxPerMs: number,
    vyPxPerMs: number,
    onFrame: (dx: number, dy: number) => void,
  ): boolean {
    this.cancel();
    if (!this.setVelocity(vxPxPerMs, vyPxPerMs)) {
      return false;
    }
    this.lastTickMs = performance.now();
    const tick = (now: number) => {
      this.rafId = 0;
      if (!this.active) return;
      const dt = Math.max(1, now - this.lastTickMs);
      this.lastTickMs = now;
      const res = this.step(dt);
      if (Math.abs(res.dx) > 1e-3 || Math.abs(res.dy) > 1e-3) {
        onFrame(res.dx, res.dy);
      }
      if (res.active) {
        this.rafId = globalThis.requestAnimationFrame(tick);
      }
    };
    this.rafId = globalThis.requestAnimationFrame(tick);
    return true;
  }

  cancel(): void {
    if (this.rafId) {
      globalThis.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.vx = 0;
    this.vy = 0;
    this.active = false;
  }
}

export interface TouchControllerCallbacks {
  onTouchStart?: () => void;
  isEditableTap?: (x: number, y: number) => boolean;
  onTap: (x: number, y: number, clickCount: number) => void;
  onScroll: (x: number, y: number, deltaX: number, deltaY: number) => void;
  onFling?: (x: number, y: number, vxPxPerMs: number, vyPxPerMs: number) => boolean;
  /** UIKit already includes the motion preceding WebKit's pointercancel. */
  nativePanEnabled?: () => boolean;
  onCancelFling?: () => void;
  onPinch: (
    scaleFactor: number,
    originX: number,
    originY: number,
    panDx: number,
    panDy: number,
  ) => void;
  isZoomed: () => boolean;
  onResetZoom: () => void;
  onLongPress?: (x: number, y: number, clientX: number, clientY: number) => void;
}

type GestureState = "idle" | "pending" | "nativePan" | "scroll" | "longpress" | "pinch" | "pinch_cooldown";

/**
 * Unified touch gesture recognizer for `#surface`:
 * - Single-finger tap (<8px) with clickCount + double-tap reset when zoomed
 * - Single-finger 1:1 scroll (>=8px) with 80ms velocity tracking + rAF kinetic momentum fling,
 *   railed to the axis the drag set out along (scroll_rails.ts)
 * - Long-press (>=520ms stationary) dispatching synthetic `contextmenu` on canvas
 * - Two-finger pinch-to-zoom + simultaneous two-finger pan at 120fps
 */
export class TouchController {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: TouchControllerCallbacks;
  private readonly activePointers = new Map<number, TouchPoint>();
  private readonly velocity = new VelocityTracker();
  private readonly kinetic = new KineticScroller();
  private readonly rails = new ScrollRails(
    TOUCH_SLOP_PX,
    globalThis.screen?.width ?? 0,
    globalThis.screen?.height ?? 0,
  );

  private state: GestureState = "idle";
  private primaryPointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private startClientX = 0;
  private startClientY = 0;
  private startScreenX = 0;
  private startScreenY = 0;
  private lastX = 0;
  private lastY = 0;
  private scrollAnchorX = 0;
  private scrollAnchorY = 0;
  private lastPinch: PinchMetrics | null = null;
  private longPressTimer: number | null = null;
  private pendingTapTimer: number | null = null;
  private suppressedTapByMomentum = false;
  private cachedRect: DOMRect | null = null;
  private lastSampleTimeMs = 0;
  private delegatedFlingStartedMs = 0;
  private delegatedFlingSpeedPerFrame = 0;

  // Touch multi-tap tracking
  private lastTapTimeMs = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private tapCount = 0;

  constructor(canvas: HTMLCanvasElement, callbacks: TouchControllerCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerCancel);
  }

  isActive(): boolean {
    return this.activePointers.size > 0;
  }

  cancelMomentum(): void {
    this.kinetic.cancel();
    if (this.delegatedFlingSpeedPerFrame > 0) {
      this.delegatedFlingSpeedPerFrame = 0;
      this.delegatedFlingStartedMs = 0;
      this.callbacks.onCancelFling?.();
    }
  }

  resetTapTracking(): void {
    this.clearPendingTapTimer();
    this.tapCount = 0;
    this.lastTapTimeMs = 0;
  }

  destroy(): void {
    this.clearLongPressTimer();
    this.clearPendingTapTimer();
    this.cancelMomentum();
    this.activePointers.clear();
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
  }

  private sampleTime(e: PointerEvent): number {
    const raw = Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : performance.now();
    if (raw < this.lastSampleTimeMs) {
      return this.lastSampleTimeMs;
    }
    this.lastSampleTimeMs = raw;
    return raw;
  }

  private isDelegatedFlingFast(nowMs: number): boolean {
    if (this.delegatedFlingSpeedPerFrame <= 0) return false;
    const elapsed = Math.max(0, nowMs - this.delegatedFlingStartedMs);
    const estSpeed =
      this.delegatedFlingSpeedPerFrame * Math.pow(KINETIC_FRICTION_PER_FRAME, elapsed / 16);
    return estSpeed > 1.5;
  }

  private clearLongPressTimer(): void {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private clearPendingTapTimer(): void {
    if (this.pendingTapTimer !== null) {
      window.clearTimeout(this.pendingTapTimer);
      this.pendingTapTimer = null;
    }
  }

  private canvasPoint(e: PointerEvent): Point2D {
    const rect = this.cachedRect ?? this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  private firstTwoPointers(): [TouchPoint, TouchPoint] | null {
    const iter = this.activePointers.values();
    const p1 = iter.next().value as TouchPoint | undefined;
    const p2 = iter.next().value as TouchPoint | undefined;
    if (!p1 || !p2) return null;
    return [p1, p2];
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== "touch") return;
    e.preventDefault();

    const nowMs = performance.now();
    const wasFastFling =
      (this.kinetic.isActive() && this.kinetic.speedPxPerFrame() > 1.5) ||
      this.isDelegatedFlingFast(nowMs);
    this.cancelMomentum();

    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }

    if (this.activePointers.size === 0) {
      this.cachedRect = this.canvas.getBoundingClientRect();
    }
    const pt = this.canvasPoint(e);
    this.activePointers.set(e.pointerId, { id: e.pointerId, x: pt.x, y: pt.y });

    if (this.activePointers.size === 1) {
      this.callbacks.onTouchStart?.();
      this.state = "pending";
      this.primaryPointerId = e.pointerId;
      this.startX = pt.x;
      this.startY = pt.y;
      this.rails.down(pt.x, pt.y);
      this.startClientX = e.clientX;
      this.startClientY = e.clientY;
      this.startScreenX = e.screenX;
      this.startScreenY = e.screenY;
      this.lastX = pt.x;
      this.lastY = pt.y;
      this.suppressedTapByMomentum = wasFastFling;
      this.velocity.reset();
      this.lastSampleTimeMs = 0;
      this.velocity.addSample(pt.x, pt.y, this.sampleTime(e));

      this.clearLongPressTimer();
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null;
        if (this.state !== "pending" || this.activePointers.size !== 1) return;
        this.state = "longpress";
        const ctxEvt = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: this.startClientX,
          clientY: this.startClientY,
          screenX: this.startScreenX,
          screenY: this.startScreenY,
          button: 2,
          buttons: 2,
        });
        this.canvas.dispatchEvent(ctxEvt);
        this.callbacks.onLongPress?.(
          this.startX,
          this.startY,
          this.startClientX,
          this.startClientY,
        );
      }, LONG_PRESS_MS);
    } else if (this.activePointers.size === 2) {
      this.clearLongPressTimer();
      this.clearPendingTapTimer();
      this.suppressedTapByMomentum = false;
      this.state = "pinch";
      const pair = this.firstTwoPointers();
      this.lastPinch = pair ? computePinchMetrics(pair[0], pair[1]) : null;
    }
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (e.pointerType !== "touch") return;
    const tracked = this.activePointers.get(e.pointerId);
    if (!tracked) return;
    e.preventDefault();

    const pt = this.canvasPoint(e);
    tracked.x = pt.x;
    tracked.y = pt.y;

    if (this.state === "pinch") {
      const pair = this.firstTwoPointers();
      if (!pair) return;
      const nextPinch = computePinchMetrics(pair[0], pair[1]);
      if (this.lastPinch) {
        const { scaleFactor, panDx, panDy } = computePinchDelta(this.lastPinch, nextPinch);
        this.callbacks.onPinch(
          scaleFactor,
          this.lastPinch.midX,
          this.lastPinch.midY,
          panDx,
          panDy,
        );
      }
      this.lastPinch = nextPinch;
      return;
    }

    if (e.pointerId !== this.primaryPointerId) return;
    this.rails.move(pt.x, pt.y);

    if (this.state === "pending") {
      const travel = Math.hypot(pt.x - this.startX, pt.y - this.startY);
      if (travel >= TOUCH_SLOP_PX) {
        this.clearLongPressTimer();
        this.clearPendingTapTimer();
        this.suppressedTapByMomentum = false;
        // Choose one owner for the entire drag, including any momentum.
        if (!this.callbacks.isZoomed() && this.callbacks.nativePanEnabled?.()) {
          this.state = "nativePan";
          return;
        }
        this.state = "scroll";
        this.scrollAnchorX = this.startX;
        this.scrollAnchorY = this.startY;
        const dx = pt.x - this.lastX;
        const dy = pt.y - this.lastY;
        this.lastX = pt.x;
        this.lastY = pt.y;
        this.velocity.addSample(pt.x, pt.y, this.sampleTime(e));
        this.scrollBy(-dx, -dy);
      }
      return;
    }

    if (this.state === "scroll") {
      const dx = pt.x - this.lastX;
      const dy = pt.y - this.lastY;
      this.lastX = pt.x;
      this.lastY = pt.y;
      this.velocity.addSample(pt.x, pt.y, this.sampleTime(e));
      this.scrollBy(-dx, -dy);
    }
  };

  /** Scrolls by a drag's delta, railed to the axis the drag set out along. */
  private scrollBy(deltaX: number, deltaY: number): void {
    if (deltaX === 0 && deltaY === 0) return;
    const { dx, dy } = this.rails.scroll(deltaX, deltaY);
    if (dx !== 0 || dy !== 0) {
      this.callbacks.onScroll(this.scrollAnchorX, this.scrollAnchorY, dx, dy);
    }
  }

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.pointerType !== "touch") return;
    if (!this.activePointers.has(e.pointerId)) return;
    e.preventDefault();

    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const pt = this.canvasPoint(e);
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size === 0) {
      this.cachedRect = null;
    }

    if (this.state === "pinch") {
      this.lastPinch = null;
      this.state = this.activePointers.size > 0 ? "pinch_cooldown" : "idle";
      return;
    }

    if (this.state === "pinch_cooldown" || this.state === "longpress") {
      if (this.activePointers.size === 0) {
        this.clearLongPressTimer();
        this.state = "idle";
        this.primaryPointerId = null;
      }
      return;
    }

    if (this.state === "pending" && e.pointerId === this.primaryPointerId) {
      this.clearLongPressTimer();
      this.state = "idle";
      this.primaryPointerId = null;
      if (this.suppressedTapByMomentum) {
        this.suppressedTapByMomentum = false;
        this.resetTapTracking();
        return;
      }
      const now = e.timeStamp || performance.now();
      if (
        now - this.lastTapTimeMs <= TAP_MULTI_WINDOW_MS &&
        Math.hypot(pt.x - this.lastTapX, pt.y - this.lastTapY) <= TAP_MULTI_RADIUS_PX
      ) {
        this.tapCount = (this.tapCount % 3) + 1;
      } else {
        this.tapCount = 1;
      }
      this.lastTapTimeMs = now;
      this.lastTapX = pt.x;
      this.lastTapY = pt.y;

      // WebKit needs focus inside the user gesture. Deliver editor taps
      // immediately, including double taps for word selection.
      const zoomGesture = this.callbacks.isZoomed() && !this.callbacks.isEditableTap?.(pt.x, pt.y);
      if (this.tapCount === 2 && zoomGesture) {
        this.resetTapTracking();
        this.callbacks.onResetZoom();
        return;
      }
      this.clearPendingTapTimer();
      if (this.tapCount === 1 && zoomGesture) {
        // Defer first tap while zoomed so a double-tap to reset zoom does not activate a link/button.
        const tapX = pt.x;
        const tapY = pt.y;
        this.pendingTapTimer = window.setTimeout(() => {
          this.pendingTapTimer = null;
          this.callbacks.onTap(tapX, tapY, 1);
        }, TAP_MULTI_WINDOW_MS);
        return;
      }
      this.callbacks.onTap(pt.x, pt.y, this.tapCount);
      return;
    }

    if (this.state === "scroll" && e.pointerId === this.primaryPointerId) {
      this.state = "idle";
      this.primaryPointerId = null;
      const vel = this.velocity.getVelocity(this.sampleTime(e));
      const anchorX = this.scrollAnchorX;
      const anchorY = this.scrollAnchorY;
      // Scroll direction is opposite to finger movement direction; the fling keeps the drag's rail.
      const { vx, vy } = this.rails.fling(-vel.vx, -vel.vy);
      // When unzoomed, delegate kinetic fling directly into the renderer/Worker's own
      // rAF loop so physics and compositing are 100% phase-locked with zero postMessage hops.
      if (!this.callbacks.isZoomed() && this.callbacks.onFling?.(anchorX, anchorY, vx, vy)) {
        this.delegatedFlingStartedMs = performance.now();
        this.delegatedFlingSpeedPerFrame = Math.hypot(vx, vy) * 16;
      } else {
        this.delegatedFlingStartedMs = 0;
        this.delegatedFlingSpeedPerFrame = 0;
        this.kinetic.start(vx, vy, (dx, dy) => {
          this.callbacks.onScroll(anchorX, anchorY, dx, dy);
        });
      }
      return;
    }

    if (this.activePointers.size === 0) {
      this.clearLongPressTimer();
      this.state = "idle";
      this.primaryPointerId = null;
    }
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (e.pointerType !== "touch") return;
    if (!this.activePointers.has(e.pointerId)) return;
    this.activePointers.delete(e.pointerId);
    this.clearLongPressTimer();
    this.cancelMomentum();
    this.lastPinch = null;
    if (this.activePointers.size === 0) {
      this.cachedRect = null;
      this.state = "idle";
      this.primaryPointerId = null;
    }
  };
}
