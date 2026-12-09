export const CHROME_COLLAPSE_MIN_SCROLL_Y = 56;
export const CHROME_COLLAPSE_DELTA_PX = 40;
export const CHROME_REVEAL_DELTA_PX = 32;
export const CHROME_TOP_REVEAL_Y = 4;
export const CHROME_MIN_SCROLLABLE_EXTRA_PX = 64;
export const CHROME_HOVER_REVEAL_DELAY_MS = 120;
export const CHROME_HOVER_HIDE_DELAY_MS = 240;
export const CHROME_RESIZE_CLAMP_IGNORE_MS = 350;

export function resolveAutoHideEnabled(params: URLSearchParams, bareMode: boolean): boolean {
  if (bareMode) return false;
  const param = params.get("autohide");
  if (param === "0" || param === "false" || param === "off") {
    return false;
  }
  return true;
}

export interface ChromeAutoHideState {
  collapsed: boolean;
  hoverRevealed: boolean;
  /** True whenever the chrome bar is visually shown (either docked expanded or hover-revealed). */
  visible: boolean;
}

export interface ChromeHoverPointerInfo {
  pointerType?: string;
  buttons?: number;
}

export interface ChromeAutoHideOptions {
  enabled?: boolean;
  getChromeHeight?: () => number;
  onStateChange: (state: ChromeAutoHideState, prev: ChromeAutoHideState) => void;
  collapseMinScrollY?: number;
  collapseDeltaPx?: number;
  revealDeltaPx?: number;
  topRevealY?: number;
  minScrollableExtraPx?: number;
  hoverRevealDelayMs?: number;
  hoverHideDelayMs?: number;
  resizeClampIgnoreMs?: number;
  nowFn?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (id: unknown) => void;
}

export interface ChromeAutoHideController {
  getState(): ChromeAutoHideState;
  isPinned(): boolean;
  getPinReasons(): string[];
  setPin(reason: string, active: boolean): void;
  onUserScrollIntent(deltaY: number): void;
  onScrollPosition(scrollY: number, maxScrollY?: number | null): void;
  resetForNavigation(scrollY?: number): void;
  resetScrollAnchor(scrollY: number): void;
  reveal(): void;
  collapseNow(): void;
  onTopEdgePointerEnter(info?: ChromeHoverPointerInfo): void;
  onTopEdgePointerLeave(info?: ChromeHoverPointerInfo): void;
  onChromePointerEnter(info?: ChromeHoverPointerInfo): void;
  onChromePointerLeave(info?: ChromeHoverPointerInfo): void;
  dismissHoverReveal(): void;
  dispose(): void;
}

export function createChromeAutoHideController(
  opts: ChromeAutoHideOptions,
): ChromeAutoHideController {
  const enabled = opts.enabled ?? true;
  const getChromeHeight = opts.getChromeHeight ?? (() => 44);
  const collapseMinScrollY = opts.collapseMinScrollY ?? CHROME_COLLAPSE_MIN_SCROLL_Y;
  const collapseDeltaPx = opts.collapseDeltaPx ?? CHROME_COLLAPSE_DELTA_PX;
  const revealDeltaPx = opts.revealDeltaPx ?? CHROME_REVEAL_DELTA_PX;
  const topRevealY = opts.topRevealY ?? CHROME_TOP_REVEAL_Y;
  const minScrollableExtraPx = opts.minScrollableExtraPx ?? CHROME_MIN_SCROLLABLE_EXTRA_PX;
  const hoverRevealDelayMs = opts.hoverRevealDelayMs ?? CHROME_HOVER_REVEAL_DELAY_MS;
  const hoverHideDelayMs = opts.hoverHideDelayMs ?? CHROME_HOVER_HIDE_DELAY_MS;
  const resizeClampIgnoreMs = opts.resizeClampIgnoreMs ?? CHROME_RESIZE_CLAMP_IGNORE_MS;
  const nowFn = opts.nowFn ?? (() => performance.now());
  const schedule = opts.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancel =
    opts.clearTimeoutFn ??
    ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));

  const pins = new Set<string>();
  let collapsed = false;
  let hoverRevealed = false;

  let hasScrollSample = false;
  let lastScrollY = 0;
  let accumulatedDelta = 0;
  let clampIgnoreUntilMs = 0;
  let hasUpwardUserIntent = false;

  let pointerInTopEdge = false;
  let pointerInChrome = false;
  let hoverRevealTimer: unknown = null;
  let hoverHideTimer: unknown = null;

  const snapshot = (): ChromeAutoHideState => ({
    collapsed,
    hoverRevealed,
    visible: !collapsed || hoverRevealed,
  });

  const clearHoverRevealTimer = () => {
    if (hoverRevealTimer !== null) {
      cancel(hoverRevealTimer);
      hoverRevealTimer = null;
    }
  };

  const clearHoverHideTimer = () => {
    if (hoverHideTimer !== null) {
      cancel(hoverHideTimer);
      hoverHideTimer = null;
    }
  };

  const applyState = (nextCollapsed: boolean, nextHoverRevealed: boolean) => {
    const normalizedHover = nextCollapsed ? nextHoverRevealed : false;
    if (nextCollapsed === collapsed && normalizedHover === hoverRevealed) return;
    const prev = snapshot();
    collapsed = nextCollapsed;
    hoverRevealed = normalizedHover;
    if (!collapsed) {
      clearHoverRevealTimer();
      clearHoverHideTimer();
    }
    opts.onStateChange(snapshot(), prev);
  };

  const isPinned = () => !enabled || pins.size > 0;

  const setPin = (reason: string, active: boolean) => {
    const hadPin = pins.has(reason);
    if (active === hadPin) return;
    if (active) {
      pins.add(reason);
      accumulatedDelta = 0;
      clampIgnoreUntilMs = 0;
      hasUpwardUserIntent = false;
      clearHoverRevealTimer();
      clearHoverHideTimer();
      applyState(false, false);
    } else {
      pins.delete(reason);
      if (pins.size === 0) {
        // Stay calmly visible after unlocking until the user scrolls down again.
        accumulatedDelta = 0;
      }
    }
  };

  const onUserScrollIntent = (deltaY: number) => {
    if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 0.25) return;
    if (deltaY < -0.5) {
      hasUpwardUserIntent = true;
      clampIgnoreUntilMs = 0;
    } else if (deltaY > 0.5) {
      hasUpwardUserIntent = false;
      if (hoverRevealed) {
        clearHoverRevealTimer();
        clearHoverHideTimer();
        applyState(true, false);
      }
    }
  };

  const canCollapseForScrollableRange = (maxScrollY?: number | null): boolean => {
    if (maxScrollY === undefined || maxScrollY === null || !Number.isFinite(maxScrollY)) {
      return true;
    }
    const chromeH = Math.max(0, getChromeHeight());
    const minNeeded = Math.max(collapseMinScrollY, chromeH + minScrollableExtraPx);
    return maxScrollY >= minNeeded;
  };

  const onScrollPosition = (scrollY: number, maxScrollY?: number | null) => {
    if (!Number.isFinite(scrollY)) return;
    const y = Math.max(0, scrollY);

    if (!hasScrollSample) {
      hasScrollSample = true;
      lastScrollY = y;
      accumulatedDelta = 0;
      if (y <= topRevealY) {
        applyState(false, false);
      }
      return;
    }

    const delta = y - lastScrollY;
    lastScrollY = y;

    if (y <= topRevealY) {
      accumulatedDelta = 0;
      clampIgnoreUntilMs = 0;
      hasUpwardUserIntent = false;
      applyState(false, false);
      return;
    }

    if (isPinned()) {
      accumulatedDelta = 0;
      applyState(false, false);
      return;
    }

    // If the page dynamically shrank to become non-scrollable while collapsed, reveal cleanly.
    if (
      collapsed &&
      maxScrollY !== undefined &&
      maxScrollY !== null &&
      Number.isFinite(maxScrollY) &&
      maxScrollY <= 1
    ) {
      accumulatedDelta = 0;
      clampIgnoreUntilMs = 0;
      applyState(false, false);
      return;
    }

    if (Math.abs(delta) < 0.25) return;

    const now = nowFn();
    if (collapsed && delta < 0 && now < clampIgnoreUntilMs && !hasUpwardUserIntent) {
      // Ignore viewport-growth scroll clamping right after collapsing near the bottom of a page.
      accumulatedDelta = 0;
      return;
    }

    if (delta > 0) {
      if (hoverRevealed) {
        clearHoverRevealTimer();
        clearHoverHideTimer();
        applyState(true, false);
      }
      if (!collapsed) {
        accumulatedDelta = accumulatedDelta < 0 ? delta : accumulatedDelta + delta;
        if (
          y >= collapseMinScrollY &&
          accumulatedDelta >= collapseDeltaPx &&
          canCollapseForScrollableRange(maxScrollY)
        ) {
          accumulatedDelta = 0;
          clampIgnoreUntilMs = now + resizeClampIgnoreMs;
          hasUpwardUserIntent = false;
          applyState(true, false);
        }
      } else {
        accumulatedDelta = 0;
      }
      return;
    }

    // delta < 0 (scrolling up)
    if (collapsed) {
      accumulatedDelta = accumulatedDelta > 0 ? delta : accumulatedDelta + delta;
      if (accumulatedDelta <= -revealDeltaPx) {
        accumulatedDelta = 0;
        clampIgnoreUntilMs = 0;
        hasUpwardUserIntent = false;
        applyState(false, false);
      }
    } else {
      accumulatedDelta = 0;
    }
  };

  const resetForNavigation = (scrollY = 0) => {
    const y = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
    hasScrollSample = true;
    lastScrollY = y;
    accumulatedDelta = 0;
    clampIgnoreUntilMs = 0;
    hasUpwardUserIntent = false;
    pointerInTopEdge = false;
    pointerInChrome = false;
    clearHoverRevealTimer();
    clearHoverHideTimer();
    applyState(false, false);
  };

  const resetScrollAnchor = (scrollY: number) => {
    const y = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
    hasScrollSample = true;
    lastScrollY = y;
    accumulatedDelta = 0;
    clampIgnoreUntilMs = 0;
    hasUpwardUserIntent = false;
    if (y <= topRevealY) {
      applyState(false, false);
    }
  };

  const reveal = () => {
    accumulatedDelta = 0;
    clampIgnoreUntilMs = 0;
    hasUpwardUserIntent = false;
    pointerInTopEdge = false;
    pointerInChrome = false;
    clearHoverRevealTimer();
    clearHoverHideTimer();
    applyState(false, false);
  };

  const collapseNow = () => {
    if (isPinned()) return;
    accumulatedDelta = 0;
    clampIgnoreUntilMs = nowFn() + resizeClampIgnoreMs;
    hasUpwardUserIntent = false;
    clearHoverRevealTimer();
    clearHoverHideTimer();
    applyState(true, false);
  };

  const scheduleHoverHideIfOutside = () => {
    if (pointerInTopEdge || pointerInChrome || !collapsed || !hoverRevealed || isPinned()) {
      return;
    }
    if (hoverHideTimer !== null) return;
    hoverHideTimer = schedule(() => {
      hoverHideTimer = null;
      if (pointerInTopEdge || pointerInChrome || !collapsed || !hoverRevealed || isPinned()) {
        return;
      }
      applyState(true, false);
    }, hoverHideDelayMs);
  };

  const onTopEdgePointerEnter = (info?: ChromeHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    clearHoverHideTimer();
    pointerInTopEdge = true;
    if (!collapsed || hoverRevealed || isPinned()) return;
    if ((info?.buttons ?? 0) !== 0) return;
    if (hoverRevealTimer !== null) return;
    hoverRevealTimer = schedule(() => {
      hoverRevealTimer = null;
      if (!pointerInTopEdge || !collapsed || hoverRevealed || isPinned()) return;
      applyState(true, true);
    }, hoverRevealDelayMs);
  };

  const onTopEdgePointerLeave = (info?: ChromeHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    pointerInTopEdge = false;
    if (!pointerInChrome) {
      clearHoverRevealTimer();
      scheduleHoverHideIfOutside();
    }
  };

  const onChromePointerEnter = (info?: ChromeHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    clearHoverHideTimer();
    pointerInChrome = true;
  };

  const onChromePointerLeave = (info?: ChromeHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    pointerInChrome = false;
    if (!pointerInTopEdge) {
      clearHoverRevealTimer();
      scheduleHoverHideIfOutside();
    }
  };

  const dismissHoverReveal = () => {
    pointerInTopEdge = false;
    pointerInChrome = false;
    clearHoverRevealTimer();
    clearHoverHideTimer();
    if (collapsed && hoverRevealed) {
      applyState(true, false);
    }
  };

  const dispose = () => {
    clearHoverRevealTimer();
    clearHoverHideTimer();
  };

  return {
    getState: snapshot,
    isPinned,
    getPinReasons: () => [...pins],
    setPin,
    onUserScrollIntent,
    onScrollPosition,
    resetForNavigation,
    resetScrollAnchor,
    reveal,
    collapseNow,
    onTopEdgePointerEnter,
    onTopEdgePointerLeave,
    onChromePointerEnter,
    onChromePointerLeave,
    dismissHoverReveal,
    dispose,
  };
}
