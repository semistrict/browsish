import {
  type ActivityKind,
  type TabActivity,
  describeRecentActivity,
  getRecentActivityKind,
  nextRelativeAgeChangeMs,
  recordCommandActivity,
  RECENT_ACTIVITY_WINDOW_MS,
} from "../state/activity";
import { STOP_EVENT_NAME } from "./runtime-api";

export type IndicatorKind = ActivityKind;

interface CursorActivity {
  kind: IndicatorKind;
  label: string;
  keepActive?: boolean;
  hasScriptDescription?: boolean;
}

export interface PageIndicator {
  pointAt(
    el: Element,
    opts: CursorActivity & { ripple?: "single" | "double" },
  ): Promise<void>;
  dragBetween(startEl: Element, endEl: Element, label: string): Promise<void>;
  showActivity(opts: CursorActivity): void;
  finishActivity(): void;
  /** The agent says it has finished: a calm green check with its summary, then the cursor fades. */
  markDone(label: string): void;
  syncRecent(state: { kind: IndicatorKind; at: number; label?: string; hasScriptDescription?: boolean }): void;
  setHidden(hidden: boolean): void;
  destroy(): void;
}

const HOST_ATTR = "data-loopin-overlay";
const CURSOR_LINGER_MS = 10_000;
/** How long the cursor keeps its energetic "working" wiggle after an action before calming to a sway. */
const CURSOR_BUSY_MS = 1_400;
const HIGHLIGHT_MS = 1_100;
const GLOW_SETTLE_MS = 950;
const FAREWELL_MS = 8_000;

const GLIDE_MIN_MS = 60;
const GLIDE_MAX_MS = 160;
const GLIDE_MS_PER_PX = 0.15;
/** easeOutBack strength: ~2% overshoot past the target before settling, like a real hand. */
const GLIDE_OVERSHOOT = 0.8;
const MAX_TILT_DEG = 14;
const TILT_DEG_PER_PX_PER_MS = 10;

/**
 * Cursor motion states:
 * - "busy": the agent is working — an energetic wiggle.
 * - "idle": visible but between actions — a gentle sway so it still feels alive.
 * - "done": the agent has finished — one happy hop, then still.
 * - "off": hidden, no animation.
 */
type CursorMotion = "busy" | "idle" | "done" | "off";

const STYLES = `
:host {
  all: initial;
  --accent-query: #2563eb;
  --glow-query: rgba(37, 99, 235, 0.24);
  --tint-query: rgba(37, 99, 235, 0.11);
  --accent-mutation: #7c3aed;
  --glow-mutation: rgba(124, 58, 237, 0.28);
  --tint-mutation: rgba(124, 58, 237, 0.13);
  --accent-done: #059669;
  --glow-done: rgba(5, 150, 105, 0.26);
  --tint-done: rgba(5, 150, 105, 0.12);
  --accent: var(--accent-query);
  --glow: var(--glow-query);
  --tint: var(--tint-query);
}

.root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
}

.root[data-hidden="true"] {
  visibility: hidden !important;
}

.root[data-kind="query"] {
  --accent: var(--accent-query);
  --glow: var(--glow-query);
  --tint: var(--tint-query);
}

.root[data-kind="mutation"] {
  --accent: var(--accent-mutation);
  --glow: var(--glow-mutation);
  --tint: var(--tint-mutation);
}

.root[data-kind="done"] {
  --accent: var(--accent-done);
  --glow: var(--glow-done);
  --tint: var(--tint-done);
}

.edge-glow {
  position: fixed;
  inset: 0;
  box-shadow: inset 0 0 0 2.5px var(--accent), inset 0 0 24px var(--glow);
  opacity: 0;
  transition: opacity 280ms ease;
}

.edge-glow[data-visible="true"] {
  opacity: 1;
  animation: loopin-edge-pulse 2.2s ease-in-out infinite;
}

.top-bar {
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translate(-50%, -14px);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(420px, calc(100vw - 24px));
  height: 30px;
  padding: 0 6px 0 11px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.90);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1;
  box-shadow:
    0 6px 20px rgba(15, 23, 42, 0.28),
    0 0 0 1px rgba(255, 255, 255, 0.14),
    0 0 14px var(--bar-glow, var(--glow));
  backdrop-filter: blur(10px);
  opacity: 0;
  pointer-events: none;
  transition:
    opacity 220ms ease,
    transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 220ms ease;
}

.top-bar[data-bar-kind="query"] {
  --bar-accent: var(--accent-query);
  --bar-glow: var(--glow-query);
}

.top-bar[data-bar-kind="mutation"] {
  --bar-accent: var(--accent-mutation);
  --bar-glow: var(--glow-mutation);
}

.top-bar[data-bar-kind="done"] {
  --bar-accent: var(--accent-done);
  --bar-glow: var(--glow-done);
}

.top-bar[data-visible="true"] {
  opacity: 1;
  transform: translate(-50%, 0);
}

.bar-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--bar-accent, var(--accent));
  box-shadow: 0 0 0 2.5px var(--bar-glow, var(--glow));
}

.top-bar[data-active="true"] .bar-dot {
  animation: loopin-dot-pulse 950ms ease-in-out infinite;
}

.bar-brand {
  font-weight: 650;
  letter-spacing: -0.015em;
  color: #ffffff;
  flex: none;
}

.bar-sep {
  color: rgba(248, 250, 252, 0.35);
  flex: none;
}

.bar-status {
  color: rgba(248, 250, 252, 0.88);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bar-stop {
  pointer-events: auto;
  cursor: pointer;
  flex: none;
  margin-left: 2px;
  height: 20px;
  padding: 0 9px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  letter-spacing: -0.01em;
  transition: background-color 120ms ease, transform 100ms ease;
}

.bar-stop:hover {
  background: #ef4444;
}

.bar-stop:active {
  transform: scale(0.95);
}

.bar-stop:focus-visible {
  outline: 2px solid #ffffff;
  outline-offset: 1px;
}

.target-box {
  position: fixed;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  border-radius: 6px;
  border: 2px solid var(--accent);
  background: var(--tint);
  box-shadow: 0 0 0 3px var(--glow);
  opacity: 0;
  transition:
    opacity 180ms ease,
    transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
    width 180ms cubic-bezier(0.22, 1, 0.36, 1),
    height 180ms cubic-bezier(0.22, 1, 0.36, 1);
  will-change: transform, width, height, opacity;
}

.target-box[data-visible="true"] {
  opacity: 1;
}

.cursor-wrap {
  position: fixed;
  left: 0;
  top: 0;
  opacity: 0;
  transition: opacity 260ms ease;
  will-change: transform, opacity;
}

.cursor-wrap[data-visible="true"] {
  opacity: 1;
}

.pointer-tilt,
.pointer-bob {
  display: block;
  transform-origin: 4px 3px;
}

.pointer-tilt {
  transition: transform 160ms ease-out;
}

.cursor-wrap[data-motion="idle"] .pointer-bob {
  animation: loopin-sway 2.6s ease-in-out infinite;
}

.cursor-wrap[data-motion="busy"] .pointer-bob {
  animation: loopin-busy 560ms ease-in-out infinite;
}

.cursor-wrap[data-motion="done"] .pointer-bob {
  animation: loopin-hop 760ms cubic-bezier(0.34, 1.56, 0.64, 1) 1;
}

/* While gliding the lean (pointer-tilt) carries the motion; wiggling on top would look jittery. */
.cursor-wrap[data-gliding="true"] .pointer-bob {
  animation: none;
}

.cursor-wrap[data-clicking="true"] .pointer-svg {
  transform: scale(0.84);
}

.pointer-svg {
  display: block;
  width: 24px;
  height: 24px;
  transform-origin: 4px 3px;
  transition: transform 110ms ease;
  filter: drop-shadow(0 2px 5px rgba(15, 23, 42, 0.34));
}

.pointer-path {
  fill: var(--accent);
  stroke: #ffffff;
  stroke-width: 1.75;
  stroke-linejoin: round;
  transition: fill 160ms ease;
}

.pill {
  position: absolute;
  left: 18px;
  top: 17px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  padding: 4px 9px 4px 7px;
  border-radius: 999px;
  background: var(--accent);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.25);
  transition: background-color 160ms ease;
}

.cursor-wrap[data-flip-x="true"] .pill {
  left: auto;
  right: 12px;
}

.cursor-wrap[data-flip-y="true"] .pill {
  top: auto;
  bottom: 18px;
}

.pill-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.92);
}

.cursor-wrap[data-motion="busy"] .pill-dot {
  animation: loopin-dot-pulse 900ms ease-in-out infinite;
}

.pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.ripple {
  position: fixed;
  left: 0;
  top: 0;
  width: 14px;
  height: 14px;
  margin-left: -7px;
  margin-top: -7px;
  border-radius: 50%;
  border: 2px solid var(--accent);
  background: var(--tint);
  animation: loopin-ripple 540ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

/* Both loops start and end at rest so toggling them on/off never makes the pointer jump. */
@keyframes loopin-sway {
  0%, 100% {
    transform: rotate(0deg) translate(0px, 0px);
  }
  50% {
    transform: rotate(-4deg) translate(0.5px, -1.5px);
  }
}

@keyframes loopin-hop {
  0%, 100% {
    transform: translate(0px, 0px) scale(1);
  }
  30% {
    transform: translate(0px, -7px) scale(1.08);
  }
  55% {
    transform: translate(0px, 0px) scale(0.96);
  }
  75% {
    transform: translate(0px, -2.5px) scale(1.02);
  }
}

@keyframes loopin-busy {
  0%, 100% {
    transform: rotate(0deg) translate(0px, 0px);
  }
  25% {
    transform: rotate(-11deg) translate(-1.5px, 1px);
  }
  50% {
    transform: rotate(2deg) translate(1px, -2.5px);
  }
  75% {
    transform: rotate(10deg) translate(2.5px, 1px);
  }
}

@keyframes loopin-edge-pulse {
  0%, 100% {
    opacity: 0.95;
  }
  50% {
    opacity: 0.55;
  }
}

@keyframes loopin-dot-pulse {
  0%, 100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.38);
    opacity: 0.65;
  }
}

@keyframes loopin-ripple {
  0% {
    transform: translate3d(var(--rx), var(--ry), 0) scale(0.45);
    opacity: 0.95;
  }
  100% {
    transform: translate3d(var(--rx), var(--ry), 0) scale(2.9);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cursor-wrap,
  .pointer-tilt,
  .target-box,
  .edge-glow,
  .top-bar {
    transition-duration: 1ms;
  }
  .edge-glow[data-visible="true"],
  .top-bar[data-active="true"] .bar-dot,
  .cursor-wrap .pointer-bob,
  .cursor-wrap .pill-dot {
    animation: none !important;
  }
}
`;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

/** Glide duration grows with distance so short hops are snappy and long sweeps stay readable. */
export function cursorGlideDurationMs(distancePx: number): number {
  return clamp(GLIDE_MIN_MS + distancePx * GLIDE_MS_PER_PX, GLIDE_MIN_MS, GLIDE_MAX_MS);
}

/**
 * Progress along the glide path for linear time `raw` in [0, 1]: starts from rest, accelerates,
 * overshoots the target slightly and settles back exactly on it at `raw = 1`.
 */
export function cursorGlideEase(raw: number): number {
  const r = clamp(raw, 0, 1);
  // Smoothstep eases in from rest; easeOutBack on top adds the small overshoot and settle.
  const u = r * r * (3 - 2 * r) - 1;
  return 1 + (GLIDE_OVERSHOOT + 1) * u ** 3 + GLIDE_OVERSHOOT * u ** 2;
}

function defaultIdlePosition(): { x: number; y: number } {
  const vw = Math.max(320, window.innerWidth || 1024);
  return { x: Math.max(48, vw - 175), y: 68 };
}

function elementCenter(el: Element): { x: number; y: number; rect: DOMRect } | null {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const vw = Math.max(1, window.innerWidth || 1024);
  const vh = Math.max(1, window.innerHeight || 768);
  const x = clamp(rect.left + rect.width / 2, 8, vw - 8);
  const y = clamp(rect.top + rect.height / 2, 8, vh - 8);
  return { x, y, rect };
}

/** An empty overlay over the page, which the page's own styles and scripts cannot reach. */
function createOverlay(): { host: HTMLDivElement; root: HTMLDivElement } {
  const host = document.createElement("div");
  host.setAttribute(HOST_ATTR, "");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;";
  const styleEl = document.createElement("style");
  styleEl.textContent = STYLES;
  const root = document.createElement("div");
  root.className = "root";
  root.dataset.kind = "query";
  host.attachShadow({ mode: "closed" }).append(styleEl, root);
  return { host, root };
}

function createTopBar(): { topBar: HTMLDivElement; barStatus: HTMLSpanElement } {
  const topBar = document.createElement("div");
  topBar.className = "top-bar";
  topBar.dataset.barKind = "query";
  const barDot = document.createElement("span");
  barDot.className = "bar-dot";
  const barBrand = document.createElement("span");
  barBrand.className = "bar-brand";
  barBrand.textContent = "loopin";
  const barSep = document.createElement("span");
  barSep.className = "bar-sep";
  barSep.textContent = "·";
  const barStatus = document.createElement("span");
  barStatus.className = "bar-status";
  topBar.append(barDot, barBrand, barSep, barStatus);
  return { topBar, barStatus };
}

/** Tells the user why the overlay went away, then goes away too. */
export function showFarewell(message: string): void {
  const { host, root } = createOverlay();
  const { topBar, barStatus } = createTopBar();
  topBar.dataset.barKind = "done";
  topBar.dataset.visible = "true";
  topBar.style.paddingRight = "12px";
  barStatus.textContent = message;
  root.append(topBar);
  document.documentElement.appendChild(host);
  setTimeout(() => host.remove(), FAREWELL_MS);
}

/**
 * The on-page overlay. With `onStop`, its top bar has a Stop button that removes the overlay, calls
 * `onStop` and dispatches `STOP_EVENT_NAME` for the host; without it, the bar has no Stop button.
 */
export function createPageIndicator(
  onStop?: () => void,
  options?: { subframe?: boolean },
): PageIndicator {
  const isSubframe = options?.subframe === true;
  let host: HTMLDivElement | null = null;
  let root: HTMLDivElement | null = null;
  let edgeGlow: HTMLDivElement | null = null;
  let topBar: HTMLDivElement | null = null;
  let barStatus: HTMLSpanElement | null = null;
  let targetBox: HTMLDivElement | null = null;
  let cursorWrap: HTMLDivElement | null = null;
  let pointerTilt: HTMLDivElement | null = null;
  let pillText: HTMLSpanElement | null = null;

  let pos: { x: number; y: number } | null = null;
  let activeHold = false;
  let recent: TabActivity = {};
  let motion: CursorMotion = "off";

  /** Ends the glide in progress, if any: its cursor lands on the target and its awaiter resumes. */
  let finishGlide: (() => void) | null = null;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;
  let calmTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let glowTimer: ReturnType<typeof setTimeout> | null = null;
  let barTimer: ReturnType<typeof setTimeout> | null = null;
  let watchingVisibility = false;

  const ensureMounted = (): boolean => {
    if (typeof document === "undefined" || !document.documentElement) return false;
    if (host && host.isConnected && root) return true;

    for (const stale of Array.from(document.documentElement.children)) {
      if (stale.hasAttribute(HOST_ATTR)) {
        stale.remove();
      }
    }

    ({ host, root } = createOverlay());

    if (!isSubframe) {
      edgeGlow = document.createElement("div");
      edgeGlow.className = "edge-glow";

      ({ topBar, barStatus } = createTopBar());
      if (onStop) {
        const barStop = document.createElement("button");
        barStop.type = "button";
        barStop.className = "bar-stop";
        barStop.textContent = "Stop";
        barStop.title = "Stop sharing this tab with your agent";
        barStop.addEventListener("click", (event) => {
          if (!event.isTrusted) return;
          event.preventDefault();
          event.stopPropagation();
          api.destroy();
          onStop();
          window.dispatchEvent(new CustomEvent(STOP_EVENT_NAME));
        });
        topBar.append(barStop);
      }
    }

    targetBox = document.createElement("div");
    targetBox.className = "target-box";

    cursorWrap = document.createElement("div");
    cursorWrap.className = "cursor-wrap";

    pointerTilt = document.createElement("div");
    pointerTilt.className = "pointer-tilt";
    const pointerBob = document.createElement("div");
    pointerBob.className = "pointer-bob";
    pointerTilt.appendChild(pointerBob);

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "pointer-svg");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("class", "pointer-path");
    path.setAttribute("d", "M4 3L19 11.2L11.8 13.1L8.4 20L4 3Z");
    svg.appendChild(path);
    pointerBob.appendChild(svg);

    const pill = document.createElement("div");
    pill.className = "pill";
    const dot = document.createElement("span");
    dot.className = "pill-dot";
    pillText = document.createElement("span");
    pillText.className = "pill-text";
    pill.append(dot, pillText);

    cursorWrap.append(pointerTilt, pill);
    if (edgeGlow && topBar) {
      root.append(edgeGlow, targetBox, cursorWrap, topBar);
    } else {
      root.append(targetBox, cursorWrap);
    }
    document.documentElement.appendChild(host);
    return true;
  };

  const applyCursorPosition = (x: number, y: number) => {
    if (!cursorWrap) return;
    const vw = Math.max(320, window.innerWidth || 1024);
    const vh = Math.max(240, window.innerHeight || 768);
    cursorWrap.dataset.flipX = x > vw - 210 ? "true" : "false";
    cursorWrap.dataset.flipY = y > vh - 70 ? "true" : "false";
    cursorWrap.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  };

  const setMotion = (next: CursorMotion) => {
    motion = next;
    if (cursorWrap) cursorWrap.dataset.motion = next;
    renderStatus();
  };

  const setTilt = (deg: number) => {
    if (pointerTilt) pointerTilt.style.transform = deg === 0 ? "" : `rotate(${deg.toFixed(1)}deg)`;
  };

  /** Stops any in-flight glide, settling its promise so the command awaiting it is never stranded. */
  const cancelGlide = () => {
    finishGlide?.();
  };

  /**
   * Glides the agent cursor to the target, taking longer the farther it goes. The clock, not
   * rendering, ends the glide: pages render no frames while hidden (a background tab, an occluded
   * window, a web view that is not on screen), and an agent action must never wait on that.
   * Frames only draw the path while the page shows it.
   */
  const glideTo = (targetX: number, targetY: number): Promise<void> => {
    cancelGlide();
    const start = pos ?? defaultIdlePosition();
    pos = { x: targetX, y: targetY };

    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4 || prefersReducedMotion() || document.visibilityState !== "visible") {
      applyCursorPosition(targetX, targetY);
      return Promise.resolve();
    }

    // Gentle perpendicular curve offset so the cursor arcs organically across the page.
    const arcOffset = clamp(dist * 0.12, 8, 42) * (dx >= 0 ? -1 : 1);
    const ctrlX = (start.x + targetX) / 2 - (dy / dist) * arcOffset;
    const ctrlY = (start.y + targetY) / 2 + (dx / dist) * arcOffset;
    const durationMs = cursorGlideDurationMs(dist);

    applyCursorPosition(start.x, start.y);
    if (cursorWrap) cursorWrap.dataset.gliding = "true";

    return new Promise((resolve) => {
      const t0 = performance.now();
      let frame: number | null = null;
      const finish = () => {
        if (frame !== null) cancelAnimationFrame(frame);
        clearTimeout(timer);
        if (finishGlide === finish) finishGlide = null;
        applyCursorPosition(targetX, targetY);
        if (cursorWrap) cursorWrap.dataset.gliding = "false";
        setTilt(0);
        resolve();
      };
      const timer = setTimeout(finish, durationMs);
      let prev = { x: start.x, at: t0 };
      let tilt = 0;
      const step = (now: number) => {
        const t = cursorGlideEase((now - t0) / durationMs);
        const u = 1 - t;
        const x = u * u * start.x + 2 * u * t * ctrlX + t * t * targetX;
        const y = u * u * start.y + 2 * u * t * ctrlY + t * t * targetY;
        applyCursorPosition(x, y);

        // Lean into horizontal travel, smoothed so the pointer swings rather than snaps.
        const vx = (x - prev.x) / Math.max(1, now - prev.at);
        tilt += (clamp(vx * TILT_DEG_PER_PX_PER_MS, -MAX_TILT_DEG, MAX_TILT_DEG) - tilt) * 0.3;
        setTilt(tilt);
        prev = { x, at: now };

        frame = requestAnimationFrame(step);
      };
      finishGlide = finish;
      frame = requestAnimationFrame(step);
    });
  };

  /**
   * What the pill and the top bar say, worked out in one place so they never disagree, and kept in
   * step with the cursor's motion: while busy they name the action in progress ("Clicking
   * \"Save\""); afterwards they summarize it ("Interacted just now") so a finished action never
   * reads as still happening; once the agent marks itself done they show its summary.
   */
  const currentStatus = (
    now: number,
  ): { kind: ActivityKind; text: string; nextRefreshMs: number | null } | null => {
    if (motion === "busy" && recent.lastCommandKind && recent.lastCommandLabel) {
      return { kind: recent.lastCommandKind, text: recent.lastCommandLabel, nextRefreshMs: null };
    }
    const latest = getRecentActivityKind(recent, now, RECENT_ACTIVITY_WINDOW_MS);
    if (!latest) return null;
    // Short scripts may finish before the first paint. Keep the description until
    // the next action or the normal recent-activity timeout, without a busy animation.
    if (recent.hasScriptDescription && recent.lastCommandLabel) {
      return {
        kind: latest.kind,
        text: `Script · ${recent.lastCommandLabel}`,
        nextRefreshMs: Math.max(1, latest.at + RECENT_ACTIVITY_WINDOW_MS - now),
      };
    }
    if (latest.kind === "done") {
      return {
        kind: "done",
        text: `✓ ${recent.lastCommandLabel || "Done"}`,
        nextRefreshMs: Math.max(1, latest.at + RECENT_ACTIVITY_WINDOW_MS - now),
      };
    }
    return {
      kind: latest.kind,
      text: describeRecentActivity(latest.kind, now - latest.at),
      nextRefreshMs: nextRelativeAgeChangeMs(latest.at, now, RECENT_ACTIVITY_WINDOW_MS),
    };
  };

  const clearBarTimer = () => {
    if (barTimer !== null) {
      clearTimeout(barTimer);
      barTimer = null;
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") renderStatus();
  };

  const setVisibilityWatch = (active: boolean) => {
    if (active === watchingVisibility || typeof document === "undefined") return;
    watchingVisibility = active;
    if (active) document.addEventListener("visibilitychange", onVisibilityChange);
    else document.removeEventListener("visibilitychange", onVisibilityChange);
  };

  const renderStatus = () => {
    clearBarTimer();
    if (!host?.isConnected) {
      setVisibilityWatch(false);
      return;
    }
    const status = currentStatus(Date.now());
    if (!status) {
      if (topBar) {
        topBar.dataset.active = "false";
        topBar.dataset.visible = "false";
      }
      setVisibilityWatch(false);
      return;
    }
    if (pillText) pillText.textContent = status.text;
    if (topBar && barStatus) {
      topBar.dataset.barKind = status.kind;
      topBar.dataset.active = motion === "busy" ? "true" : "false";
      topBar.dataset.visible = "true";
      barStatus.textContent = status.text;
    }
    if (status.nextRefreshMs !== null && (topBar !== null || motion !== "off")) {
      barTimer = setTimeout(renderStatus, status.nextRefreshMs);
      setVisibilityWatch(true);
    } else {
      setVisibilityWatch(false);
    }
  };

  const clearActionTimers = () => {
    if (fadeTimer !== null) {
      clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    if (calmTimer !== null) {
      clearTimeout(calmTimer);
      calmTimer = null;
    }
    if (glowTimer !== null) {
      clearTimeout(glowTimer);
      glowTimer = null;
    }
  };

  const scheduleFade = () => {
    fadeTimer = setTimeout(() => {
      fadeTimer = null;
      if (cursorWrap && !activeHold) {
        cursorWrap.dataset.visible = "false";
        setMotion("off");
      }
    }, CURSOR_LINGER_MS);
  };

  /** After an action completes: drop the edge glow, calm the wiggle to a sway, then fade out. */
  const scheduleSettle = () => {
    clearActionTimers();
    if (activeHold) return;
    glowTimer = setTimeout(() => {
      glowTimer = null;
      if (edgeGlow && !activeHold) edgeGlow.dataset.visible = "false";
    }, GLOW_SETTLE_MS);
    calmTimer = setTimeout(() => {
      calmTimer = null;
      if (!activeHold) setMotion("idle");
    }, CURSOR_BUSY_MS);
    scheduleFade();
  };

  /** Records the activity and shows the cursor where it is (or enters at the default spot). */
  const showCursor = ({ kind, label, hasScriptDescription }: CursorActivity) => {
    if (!root || !cursorWrap) return;
    clearActionTimers();
    recent = recordCommandActivity(recent, kind, label, Date.now(), hasScriptDescription);
    root.dataset.kind = kind;
    cursorWrap.dataset.visible = "true";
  };

  /** Shows the cursor in its busy state. Callers settle it (unless held) once the action is done. */
  const activateCursorVisual = (activity: CursorActivity) => {
    activeHold = activity.keepActive ?? false;
    showCursor(activity);
    if (edgeGlow) edgeGlow.dataset.visible = "true";
    setMotion("busy");
  };

  const highlightRect = (rect: DOMRect) => {
    if (!targetBox) return;
    const pad = 3;
    targetBox.style.transform = `translate3d(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px, 0)`;
    targetBox.style.width = `${Math.round(Math.max(8, rect.width + pad * 2))}px`;
    targetBox.style.height = `${Math.round(Math.max(8, rect.height + pad * 2))}px`;
    targetBox.dataset.visible = "true";

    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (targetBox) targetBox.dataset.visible = "false";
    }, HIGHLIGHT_MS);
  };

  const spawnRipple = (x: number, y: number) => {
    if (!root) return;
    if (cursorWrap) {
      cursorWrap.dataset.clicking = "true";
      setTimeout(() => {
        if (cursorWrap) cursorWrap.dataset.clicking = "false";
      }, 150);
    }
    const ripple = document.createElement("div");
    ripple.className = "ripple";
    ripple.style.setProperty("--rx", `${Math.round(x)}px`);
    ripple.style.setProperty("--ry", `${Math.round(y)}px`);
    root.appendChild(ripple);
    const cleanup = () => ripple.remove();
    ripple.addEventListener("animationend", cleanup, { once: true });
    setTimeout(cleanup, 700);
  };

  const api: PageIndicator = {
    async pointAt(el, opts) {
      if (!ensureMounted()) return;
      const center = elementCenter(el);
      if (!center) {
        api.showActivity(opts);
        return;
      }
      activateCursorVisual(opts);
      highlightRect(center.rect);
      await glideTo(center.x, center.y);
      if (opts.ripple === "single") {
        spawnRipple(center.x, center.y);
      } else if (opts.ripple === "double") {
        spawnRipple(center.x, center.y);
        setTimeout(() => spawnRipple(center.x, center.y), 140);
      }
      scheduleSettle();
    },

    async dragBetween(startEl, endEl, label) {
      if (!ensureMounted()) return;
      const start = elementCenter(startEl);
      if (start) {
        activateCursorVisual({ kind: "mutation", label, keepActive: true });
        highlightRect(start.rect);
        await glideTo(start.x, start.y);
      }
      const end = elementCenter(endEl);
      if (end) {
        highlightRect(end.rect);
        await glideTo(end.x, end.y);
        spawnRipple(end.x, end.y);
      }
      api.finishActivity();
    },

    showActivity(opts) {
      if (!ensureMounted()) return;
      const target = pos ?? defaultIdlePosition();
      activateCursorVisual(opts);
      applyCursorPosition(target.x, target.y);
      pos = target;
      scheduleSettle();
    },

    finishActivity() {
      // A held action (slow typing, waiting, a script) is already over: calm down right away.
      const wasHeld = activeHold;
      activeHold = false;
      scheduleSettle();
      if (wasHeld && motion === "busy") setMotion("idle");
      else renderStatus();
    },

    markDone(label) {
      if (!ensureMounted()) return;
      activeHold = false;
      showCursor({ kind: "done", label });
      const at = pos ?? defaultIdlePosition();
      applyCursorPosition(at.x, at.y);
      pos = at;
      if (edgeGlow) edgeGlow.dataset.visible = "false";
      setMotion("done");
      spawnRipple(at.x, at.y);
      scheduleFade();
    },

    syncRecent(state) {
      if (!ensureMounted()) return;
      if (Date.now() - state.at >= RECENT_ACTIVITY_WINDOW_MS) return;
      // Restores what the agent last did after the page reloads; never rewinds newer activity.
      if (state.at > (recent.lastCommandAt ?? 0)) {
        recent = recordCommandActivity(recent, state.kind, state.label ?? "", state.at, state.hasScriptDescription);
      }
      renderStatus();
    },

    setHidden(hidden) {
      if (!root) return;
      root.dataset.hidden = hidden ? "true" : "false";
    },

    destroy() {
      cancelGlide();
      clearActionTimers();
      if (highlightTimer !== null) {
        clearTimeout(highlightTimer);
        highlightTimer = null;
      }
      clearBarTimer();
      setVisibilityWatch(false);
      activeHold = false;
      if (host) {
        host.remove();
        host = null;
      }
      root = null;
      edgeGlow = null;
      topBar = null;
      barStatus = null;
      targetBox = null;
      cursorWrap = null;
      pointerTilt = null;
      pillText = null;
    },
  };

  return api;
}
