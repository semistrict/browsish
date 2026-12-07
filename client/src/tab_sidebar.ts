export const SIDEBAR_STORAGE_KEY = "browsish.sidebarCollapsed";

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
  return savedValue === "1";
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
