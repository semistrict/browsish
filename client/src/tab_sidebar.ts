export const SIDEBAR_STORAGE_KEY = "browsish.sidebarCollapsed";
export const SIDEBAR_HOVER_EXPAND_DELAY_MS = 300;
export const SIDEBAR_HOVER_COLLAPSE_DELAY_MS = 180;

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
