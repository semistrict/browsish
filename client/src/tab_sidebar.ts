export const SIDEBAR_STORAGE_KEY = "browsish.sidebarCollapsed";
export const SIDEBAR_HOVER_EXPAND_DELAY_MS = 300;
export const SIDEBAR_HOVER_COLLAPSE_DELAY_MS = 180;
export const TAB_SLIDE_DURATION_MS = 220;
export const TAB_SLIDE_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const TAB_SLIDE_MAX_DELTA_PX = 480;
const TAB_DEFAULT_ROW_GAP_PX = 3;

export function resolveInitialSidebarCollapsed(
  params: URLSearchParams,
  savedValue: string | null,
): boolean {
  const param = params.get("sidebar");
  if (param === "collapsed" || param === "0" || param === "false") {
    return true;
  }
  if (param === "expanded" || param === "1" || param === "true") {
    return false;
  }
  return savedValue !== "0";
}

export interface SidebarHoverPointerInfo {
  pointerType?: string;
  buttons?: number;
}

export interface SidebarHoverControllerOptions {
  isCollapsed: () => boolean;
  onHoverExpandedChange: (expanded: boolean) => void;
  expandDelayMs?: number;
  collapseDelayMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (id: unknown) => void;
}

export interface SidebarHoverController {
  isHoverExpanded(): boolean;
  onPointerEnter(info?: SidebarHoverPointerInfo): void;
  onPointerMove(info?: SidebarHoverPointerInfo): void;
  onPointerLeave(info?: SidebarHoverPointerInfo): void;
  onCollapsedStateChanged(collapsed: boolean): void;
  collapseNow(): void;
  dispose(): void;
}

export function createSidebarHoverController(
  opts: SidebarHoverControllerOptions,
): SidebarHoverController {
  const expandDelayMs = opts.expandDelayMs ?? SIDEBAR_HOVER_EXPAND_DELAY_MS;
  const collapseDelayMs = opts.collapseDelayMs ?? SIDEBAR_HOVER_COLLAPSE_DELAY_MS;
  const schedule = opts.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancel =
    opts.clearTimeoutFn ??
    ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));

  let pointerInside = false;
  let hoverExpanded = false;
  let suppressedUntilLeave = false;
  let expandTimer: unknown = null;
  let collapseTimer: unknown = null;

  const clearExpandTimer = () => {
    if (expandTimer !== null) {
      cancel(expandTimer);
      expandTimer = null;
    }
  };

  const clearCollapseTimer = () => {
    if (collapseTimer !== null) {
      cancel(collapseTimer);
      collapseTimer = null;
    }
  };

  const setHoverExpanded = (next: boolean) => {
    if (next === hoverExpanded) return;
    hoverExpanded = next;
    opts.onHoverExpandedChange(hoverExpanded);
  };

  const onPointerEnter = (info?: SidebarHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    clearCollapseTimer();
    pointerInside = true;
    suppressedUntilLeave = false;
    if (!opts.isCollapsed() || hoverExpanded) return;
    if ((info?.buttons ?? 0) !== 0) return;
    if (expandTimer !== null) return;
    expandTimer = schedule(() => {
      expandTimer = null;
      if (!pointerInside || !opts.isCollapsed() || hoverExpanded) return;
      setHoverExpanded(true);
    }, expandDelayMs);
  };

  const onPointerMove = (info?: SidebarHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    if (pointerInside || suppressedUntilLeave) return;
    onPointerEnter(info);
  };

  const onPointerLeave = (info?: SidebarHoverPointerInfo) => {
    if (info?.pointerType === "touch") return;
    pointerInside = false;
    suppressedUntilLeave = false;
    clearExpandTimer();
    if (!hoverExpanded) return;
    if (collapseTimer !== null) return;
    collapseTimer = schedule(() => {
      collapseTimer = null;
      if (pointerInside || !hoverExpanded) return;
      setHoverExpanded(false);
    }, collapseDelayMs);
  };

  const onCollapsedStateChanged = (collapsed: boolean) => {
    clearExpandTimer();
    clearCollapseTimer();
    if (collapsed && pointerInside) {
      suppressedUntilLeave = true;
    } else if (!collapsed) {
      suppressedUntilLeave = false;
    }
    setHoverExpanded(false);
  };

  const collapseNow = () => {
    clearExpandTimer();
    clearCollapseTimer();
    pointerInside = false;
    setHoverExpanded(false);
  };

  const dispose = () => {
    clearExpandTimer();
    clearCollapseTimer();
  };

  return {
    isHoverExpanded: () => hoverExpanded,
    onPointerEnter,
    onPointerMove,
    onPointerLeave,
    onCollapsedStateChanged,
    collapseNow,
    dispose,
  };
}

export function formatTabTooltip(title: string, url: string): string {
  const cleanTitle = title.trim();
  const cleanUrl = url.trim();
  if (cleanTitle && cleanUrl && cleanTitle !== cleanUrl) {
    return `${cleanTitle}\n${cleanUrl}`;
  }
  return cleanTitle || cleanUrl || "New Tab";
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function createFallbackFaviconSvg(doc: Document = document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "tab-fallback-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const circle = doc.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", "8");
  circle.setAttribute("cy", "8");
  circle.setAttribute("r", "5.75");
  circle.setAttribute("stroke", "currentColor");
  circle.setAttribute("stroke-width", "1.25");

  const meridian = doc.createElementNS(SVG_NS, "ellipse");
  meridian.setAttribute("cx", "8");
  meridian.setAttribute("cy", "8");
  meridian.setAttribute("rx", "2.6");
  meridian.setAttribute("ry", "5.75");
  meridian.setAttribute("stroke", "currentColor");
  meridian.setAttribute("stroke-width", "1.15");

  const equator = doc.createElementNS(SVG_NS, "line");
  equator.setAttribute("x1", "2.5");
  equator.setAttribute("y1", "8");
  equator.setAttribute("x2", "13.5");
  equator.setAttribute("y2", "8");
  equator.setAttribute("stroke", "currentColor");
  equator.setAttribute("stroke-width", "1.15");

  svg.append(circle, meridian, equator);
  return svg;
}

export function createTabIconElement(
  isLoading: boolean,
  faviconUrl: string,
  onFallback?: (el: Element) => void,
  doc: Document = document,
): Element {
  if (isLoading) {
    const spinner = doc.createElement("span");
    spinner.className = "tab-spinner";
    spinner.setAttribute("aria-hidden", "true");
    return spinner;
  }
  if (faviconUrl) {
    const img = doc.createElement("img");
    img.className = "tab-favicon";
    img.src = faviconUrl;
    img.alt = "";
    img.decoding = "async";
    img.addEventListener("error", () => {
      const fallback = createFallbackFaviconSvg(doc);
      img.replaceWith(fallback);
      onFallback?.(fallback);
    });
    return img;
  }
  return createFallbackFaviconSvg(doc);
}

export type SidebarEntry<T, G> =
  | { kind: "tab"; tab: T }
  | { kind: "group-header"; group: G };

/**
 * Orders server tabs (oldest-first) into vertical sidebar display order so newly created
 * tabs always appear right under the top "New Tab" button (and within a shared group,
 * right under the group header's "+" button).
 */
export function orderSidebarEntries<
  T extends { tabId: number },
  G extends { id: number; tab_ids: readonly number[] },
>(
  tabs: readonly T[],
  groups: readonly G[],
  showGroups: boolean,
): { entries: SidebarEntry<T, G>[]; orderedTabs: T[] } {
  const entries: SidebarEntry<T, G>[] = [];
  const orderedTabs: T[] = [];

  if (!showGroups || groups.length === 0) {
    for (let i = tabs.length - 1; i >= 0; i--) {
      const tab = tabs[i];
      entries.push({ kind: "tab", tab });
      orderedTabs.push(tab);
    }
    return { entries, orderedTabs };
  }

  const tabsById = new Map<number, T>();
  for (const tab of tabs) {
    tabsById.set(tab.tabId, tab);
  }

  const groupedTabIds = new Set<number>();
  const resolvedGroups: { group: G; members: T[] }[] = [];
  for (const group of groups) {
    const members: T[] = [];
    for (let i = group.tab_ids.length - 1; i >= 0; i--) {
      const tab = tabsById.get(group.tab_ids[i]);
      if (tab && !groupedTabIds.has(tab.tabId)) {
        groupedTabIds.add(tab.tabId);
        members.push(tab);
      }
    }
    if (members.length > 0) {
      resolvedGroups.push({ group, members });
    }
  }

  // Ungrouped tabs go first (newest at top, directly beneath #btn-new-tab).
  for (let i = tabs.length - 1; i >= 0; i--) {
    const tab = tabs[i];
    if (!groupedTabIds.has(tab.tabId)) {
      entries.push({ kind: "tab", tab });
      orderedTabs.push(tab);
    }
  }

  // Shared groups follow, each with its newest member right under the group header "+".
  for (const { group, members } of resolvedGroups) {
    entries.push({ kind: "group-header", group });
    for (const tab of members) {
      entries.push({ kind: "tab", tab });
      orderedTabs.push(tab);
    }
  }

  return { entries, orderedTabs };
}

/**
 * When closing the active tab, picks the adjacent visual neighbor in the sidebar
 * (the tab sliding up into its slot, or the one above when closing the bottom tab).
 */
export function pickNextActiveTabAfterClose(
  orderedTabs: readonly { tabId: number }[],
  closingTabId: number,
  activeTabId: number,
): number | null {
  if (closingTabId !== activeTabId || orderedTabs.length <= 1) return null;
  const idx = orderedTabs.findIndex((t) => t.tabId === closingTabId);
  if (idx === -1) return null;
  return orderedTabs[idx + 1]?.tabId ?? orderedTabs[idx - 1]?.tabId ?? null;
}

export interface TabListAnimatableElement {
  getBoundingClientRect(): { top: number; height: number };
  animate?: (
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) => Animation;
  scrollIntoView?: (arg?: boolean | ScrollIntoViewOptions) => void;
  remove(): void;
  nextSibling: ChildNode | null;
}

export interface TabListContainer {
  readonly children: ArrayLike<TabListAnimatableElement>;
  readonly firstChild: ChildNode | null;
  scrollTop: number;
  getBoundingClientRect(): { top: number; height: number };
  insertBefore<T extends Node>(node: T, child: Node | null): T;
}

export interface TabListAnimatorOptions {
  durationMs?: number;
  easing?: string;
  prefersReducedMotion?: () => boolean;
  getRowGap?: (container: TabListContainer) => number;
}

export interface TabListReconcileOptions {
  scrollToTop?: boolean;
  activeNode?: TabListAnimatableElement | null;
}

export interface TabListAnimator {
  reconcile(
    container: TabListContainer,
    desiredNodes: readonly TabListAnimatableElement[],
    opts?: TabListReconcileOptions,
  ): void;
  reset(): void;
}

function clampDelta(px: number): number {
  if (px > TAB_SLIDE_MAX_DELTA_PX) return TAB_SLIDE_MAX_DELTA_PX;
  if (px < -TAB_SLIDE_MAX_DELTA_PX) return -TAB_SLIDE_MAX_DELTA_PX;
  return px;
}

function defaultPrefersReducedMotion(): boolean {
  return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function defaultGetRowGap(container: TabListContainer): number {
  if (typeof globalThis.getComputedStyle !== "function") return TAB_DEFAULT_ROW_GAP_PX;
  const parsed = Number.parseFloat(
    globalThis.getComputedStyle(container as unknown as Element).rowGap || "",
  );
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : TAB_DEFAULT_ROW_GAP_PX;
}

/**
 * Reconciles `#tab-list` children with FLIP slide animations:
 * - Newly created tabs emerge smoothly from directly above their slot (right under the
 *   New Tab button or shared-group "+" header), clipped cleanly so they never overlap it.
 * - Existing tabs below smoothly slide down in lockstep (or slide up when a tab closes).
 * - Non-structural updates (title, favicon, loading, active class) leave running animations
 *   untouched so rapid navigation events never cut a slide short.
 */
export function createTabListAnimator(opts: TabListAnimatorOptions = {}): TabListAnimator {
  const durationMs = opts.durationMs ?? TAB_SLIDE_DURATION_MS;
  const easing = opts.easing ?? TAB_SLIDE_EASING;
  const prefersReducedMotion = opts.prefersReducedMotion ?? defaultPrefersReducedMotion;
  const getRowGap = opts.getRowGap ?? defaultGetRowGap;

  let hasRendered = false;
  const activeAnimations = new WeakMap<TabListAnimatableElement, Animation>();

  const cancelSlide = (node: TabListAnimatableElement) => {
    const prev = activeAnimations.get(node);
    if (!prev) return;
    activeAnimations.delete(node);
    try {
      prev.cancel();
    } catch {
      // Ignore already-finished or synthetic animations.
    }
  };

  const playSlide = (node: TabListAnimatableElement, keyframes: Keyframe[]) => {
    if (typeof node.animate !== "function") return;
    cancelSlide(node);
    const anim = node.animate(keyframes, { duration: durationMs, easing });
    if (!anim) return;
    activeAnimations.set(node, anim);
    const cleanup = () => {
      if (activeAnimations.get(node) === anim) {
        activeAnimations.delete(node);
      }
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  };

  const reconcile = (
    container: TabListContainer,
    desiredNodes: readonly TabListAnimatableElement[],
    reconcileOpts?: TabListReconcileOptions,
  ) => {
    const currentChildren = Array.from(container.children);
    const sameSequence =
      currentChildren.length === desiredNodes.length &&
      currentChildren.every((child, i) => child === desiredNodes[i]);

    if (sameSequence) {
      if (desiredNodes.length > 0) hasRendered = true;
      if (reconcileOpts?.scrollToTop) {
        container.scrollTop = 0;
      } else if (reconcileOpts?.activeNode) {
        reconcileOpts.activeNode.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }

    const shouldAnimate =
      hasRendered &&
      !prefersReducedMotion() &&
      container.getBoundingClientRect().height > 0 &&
      desiredNodes.length > 0;

    // FIRST: capture each existing node's live visual Y (including any in-flight slide),
    // then cancel old slide animations so the post-mutation measurement reflects true layout.
    const prevScrollTop = container.scrollTop;
    const prevTops = new Map<TabListAnimatableElement, number>();
    if (shouldAnimate) {
      for (const child of currentChildren) {
        prevTops.set(child, child.getBoundingClientRect().top);
      }
      for (const child of currentChildren) {
        cancelSlide(child);
      }
    }

    // Apply minimal DOM diff (preserves pointer capture & hover on untouched nodes).
    const desiredSet = new Set<TabListAnimatableElement>(desiredNodes);
    for (const child of currentChildren) {
      if (!desiredSet.has(child)) {
        cancelSlide(child);
        child.remove();
      }
    }
    let cursorNode: ChildNode | null = container.firstChild;
    for (const node of desiredNodes) {
      if ((cursorNode as unknown as TabListAnimatableElement | null) === node) {
        cursorNode = cursorNode?.nextSibling ?? null;
      } else {
        container.insertBefore(node as unknown as Node, cursorNode);
      }
    }

    if (reconcileOpts?.scrollToTop) {
      container.scrollTop = 0;
    } else if (reconcileOpts?.activeNode) {
      reconcileOpts.activeNode.scrollIntoView?.({ block: "nearest" });
    }

    if (desiredNodes.length > 0) {
      hasRendered = true;
    }
    if (!shouldAnimate) return;

    const scrollDelta = container.scrollTop - prevScrollTop;

    // LAST: measure final settled geometry after DOM & scroll update.
    const nextRects = new Map<TabListAnimatableElement, { top: number; height: number }>();
    const existingDeltas = new Map<TabListAnimatableElement, number>();
    for (const node of desiredNodes) {
      const rect = node.getBoundingClientRect();
      nextRects.set(node, rect);
      const prevTop = prevTops.get(node);
      if (prevTop !== undefined) {
        existingDeltas.set(node, clampDelta(prevTop - rect.top));
      }
    }

    const rowGap = getRowGap(container);

    // INVERT & PLAY for existing nodes that changed position.
    for (const [node, deltaY] of existingDeltas.entries()) {
      if (Math.abs(deltaY) < 0.5) continue;
      playSlide(node, [
        { transform: `translateY(${deltaY}px)` },
        { transform: "translateY(0)" },
      ]);
    }

    // INVERT & PLAY for newly inserted runs of nodes: slide down out from directly beneath
    // the button/header above them in lockstep with the existing tabs below.
    let i = 0;
    while (i < desiredNodes.length) {
      if (prevTops.has(desiredNodes[i])) {
        i++;
        continue;
      }
      let j = i;
      let runHeight = 0;
      while (j < desiredNodes.length && !prevTops.has(desiredNodes[j])) {
        const rect = nextRects.get(desiredNodes[j]);
        runHeight += (rect?.height ?? 34) + rowGap;
        j++;
      }
      const nextExisting = j < desiredNodes.length ? desiredNodes[j] : null;
      const belowDeltaY = nextExisting ? existingDeltas.get(nextExisting) : undefined;
      const rawOffset =
        scrollDelta === 0 && belowDeltaY !== undefined && belowDeltaY < -0.5
          ? Math.min(-runHeight, belowDeltaY)
          : -runHeight;
      const enterOffset = clampDelta(rawOffset);

      for (let k = i; k < j; k++) {
        playSlide(desiredNodes[k], [
          {
            transform: `translateY(${enterOffset}px)`,
            clipPath: "inset(100% 0% 0% 0% round 8px)",
            opacity: 0,
          },
          {
            transform: "translateY(0)",
            clipPath: "inset(0% 0% 0% 0% round 8px)",
            opacity: 1,
          },
        ]);
      }
      i = j;
    }
  };

  return {
    reconcile,
    reset() {
      hasRendered = false;
    },
  };
}
