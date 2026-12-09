// Figma-style multiplayer page markup (pen, highlighter, arrow, rectangle, text callout,
// threaded comment pins) and per-tab live chat synchronized over BVS CollabState / CollabAction.

import { argbToCssHex } from "./multiplayer.ts";

export type MarkupKind = "pen" | "highlighter" | "arrow" | "rect" | "text" | "comment";
export type MarkupTool = "browse" | MarkupKind;

export interface MarkupReply {
  id: number;
  authorPeerId: number;
  authorSeat: number;
  authorColor: number;
  authorName: string;
  createdAtMs: number;
  text: string;
}

export interface MarkupItem {
  id: number;
  pageKey: string;
  authorPeerId: number;
  authorSeat: number;
  authorColor: number;
  authorName: string;
  createdAtMs: number;
  kind: MarkupKind;
  color: string;
  strokeWidth: number;
  points: Array<[number, number]>;
  text?: string;
  pinNumber?: number;
  resolved?: boolean;
  replies: MarkupReply[];
}

export interface ChatMessage {
  id: number;
  authorPeerId: number;
  authorSeat: number;
  authorColor: number;
  authorName: string;
  createdAtMs: number;
  text: string;
  pinMarkId?: number;
  pinNumber?: number;
  pageKey?: string;
}

export interface TypingPeer {
  peerId: number;
  name: string;
  color: number;
}

export interface TabCollabSnapshot {
  tabId: number;
  marks: MarkupItem[];
  chat: ChatMessage[];
  typingPeers: TypingPeer[];
}

export const MARKUP_COLORS = [
  "#38bdf8", // Sky
  "#fb7185", // Rose
  "#fbbf24", // Amber
  "#34d399", // Emerald
  "#a78bfa", // Violet
  "#f8fafc", // White
] as const;

const STROKE_WIDTHS = [2.5, 4.5, 8] as const;

/** Normalizes a tab URL into a stable per-page key (ignoring `#fragment`). */
export function pageKeyFromUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return `${u.origin}${u.pathname}${u.search}`;
    }
    return trimmed.split("#")[0];
  } catch {
    return trimmed.split("#")[0];
  }
}

/** Builds a smooth quadratic Bézier SVG path string from view-space points. */
export function buildSmoothSvgPath(points: ReadonlyArray<readonly [number, number]>): string {
  if (points.length === 0) return "";
  const fmt = (n: number) => Math.round(n * 10) / 10;
  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${fmt(x)} ${fmt(y)} L ${fmt(x + 0.1)} ${fmt(y + 0.1)}`;
  }
  if (points.length === 2) {
    return `M ${fmt(points[0][0])} ${fmt(points[0][1])} L ${fmt(points[1][0])} ${fmt(points[1][1])}`;
  }
  let d = `M ${fmt(points[0][0])} ${fmt(points[0][1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const cx = points[i][0];
    const cy = points[i][1];
    const mx = (cx + points[i + 1][0]) * 0.5;
    const my = (cy + points[i + 1][1]) * 0.5;
    d += ` Q ${fmt(cx)} ${fmt(cy)} ${fmt(mx)} ${fmt(my)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${fmt(last[0])} ${fmt(last[1])}`;
  return d;
}

/** Computes a crisp arrowhead polyline path at `(x2, y2)` aligned with `(x1, y1) -> (x2, y2)`. */
export function buildArrowHeadPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLen = 14,
): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 2) return "";
  const angle = Math.atan2(dy, dx);
  const spread = Math.PI / 6.5;
  const lx = x2 - headLen * Math.cos(angle - spread);
  const ly = y2 - headLen * Math.sin(angle - spread);
  const rx = x2 - headLen * Math.cos(angle + spread);
  const ry = y2 - headLen * Math.sin(angle + spread);
  const fmt = (n: number) => Math.round(n * 10) / 10;
  return `M ${fmt(lx)} ${fmt(ly)} L ${fmt(x2)} ${fmt(y2)} L ${fmt(rx)} ${fmt(ry)}`;
}

function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Generates a cute deterministic procedural SVG avatar for a peer (friendly face with
 * subtle pastel/seat backdrop, ears/antenna/glasses/smile variants). Used until Bouncer
 * supplies its own procedural avatar claim, at which point an explicit avatar URL wins.
 */
export function renderProceduralAvatarSvg(seed: string, accentHex = "#38bdf8"): string {
  const h = fnv1a32(seed || "peer");
  const bgPalettes = [
    ["#0ea5e9", "#2563eb"],
    ["#f43f5e", "#db2777"],
    ["#f59e0b", "#ea580c"],
    ["#10b981", "#0d9488"],
    ["#8b5cf6", "#6366f1"],
    ["#ec4899", "#8b5cf6"],
  ];
  const [c1, c2] = bgPalettes[h % bgPalettes.length];
  const faceTint = "#fff7ed";
  const eyeStyle = (h >>> 4) % 3; // 0: round sparkle, 1: happy arcs, 2: wink
  const mouthStyle = (h >>> 7) % 3; // 0: smile, 1: cat smile, 2: open grin
  const earStyle = (h >>> 10) % 3; // 0: round bear ears, 1: cat ears, 2: sprout/antenna
  const hasGlasses = ((h >>> 13) & 3) === 0;
  const gradId = `av${(h & 0xffffff).toString(16)}`;
  const safeAccent = /^#[0-9a-f]{6}$/i.test(accentHex) ? accentHex : c1;

  const ears =
    earStyle === 0
      ? `<circle cx="9.5" cy="10.5" r="4.2" fill="${faceTint}"/><circle cx="9.5" cy="10.5" r="2.1" fill="${safeAccent}" opacity="0.45"/><circle cx="22.5" cy="10.5" r="4.2" fill="${faceTint}"/><circle cx="22.5" cy="10.5" r="2.1" fill="${safeAccent}" opacity="0.45"/>`
      : earStyle === 1
        ? `<polygon points="7,14 9,6 15,10" fill="${faceTint}"/><polygon points="25,14 23,6 17,10" fill="${faceTint}"/>`
        : `<path d="M16 9 Q16 5 19.5 5.2" stroke="${faceTint}" stroke-width="1.8" stroke-linecap="round" fill="none"/><circle cx="20" cy="5.5" r="2" fill="${faceTint}"/>`;

  const eyes =
    eyeStyle === 0
      ? `<circle cx="12.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="19.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="13" cy="15.6" r="0.55" fill="#fff"/><circle cx="20" cy="15.6" r="0.55" fill="#fff"/>`
      : eyeStyle === 1
        ? `<path d="M10.7 16.5 Q12.5 14.4 14.3 16.5" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/><path d="M17.7 16.5 Q19.5 14.4 21.3 16.5" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/>`
        : `<circle cx="12.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="13" cy="15.6" r="0.55" fill="#fff"/><path d="M17.8 16.3 Q19.5 14.7 21.2 16.3" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/>`;

  const mouth =
    mouthStyle === 0
      ? `<path d="M13.5 20.2 Q16 22.6 18.5 20.2" stroke="#1e293b" stroke-width="1.5" stroke-linecap="round" fill="none"/>`
      : mouthStyle === 1
        ? `<path d="M13 20 Q14.5 21.8 16 20.3 Q17.5 21.8 19 20" stroke="#1e293b" stroke-width="1.4" stroke-linecap="round" fill="none"/>`
        : `<path d="M13.6 19.8 Q16 23.2 18.4 19.8 Z" fill="#fb7185" stroke="#1e293b" stroke-width="1.1" stroke-linejoin="round"/>`;

  const glasses = hasGlasses
    ? `<rect x="9.6" y="13.8" width="5.6" height="4.6" rx="2" fill="none" stroke="#1e293b" stroke-width="1.15"/><rect x="16.8" y="13.8" width="5.6" height="4.6" rx="2" fill="none" stroke="#1e293b" stroke-width="1.15"/><line x1="15.2" y1="16" x2="16.8" y2="16" stroke="#1e293b" stroke-width="1.15"/>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><defs><linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="32" height="32" rx="16" fill="url(#${gradId})"/>${ears}<circle cx="16" cy="17.5" r="9.2" fill="${faceTint}"/><circle cx="10.4" cy="19.2" r="1.7" fill="#fda4af" opacity="0.55"/><circle cx="21.6" cy="19.2" r="1.7" fill="#fda4af" opacity="0.55"/>${eyes}${glasses}${mouth}</svg>`;
}

export interface CollabViewportTransform {
  /** Uniform CSS-pixel scale from document space into viewport space (`fit.scale * zoom.scale`). */
  scale: number;
  /** Document origin `(0, 0)` projected into viewport CSS pixels. */
  originX: number;
  originY: number;
  /** Cached viewport CSS dimensions (avoids layout reads during scroll). */
  viewportW: number;
  viewportH: number;
}

export type DocBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];

const MAX_GPU_SVG_LAYER_PX = 4096;
const MAX_GPU_SVG_LAYER_SCALE = 1.25;

/** Projects a document-space point into viewport CSS coordinates. */
export function docPointToView(
  t: CollabViewportTransform,
  docX: number,
  docY: number,
): { x: number; y: number } {
  return {
    x: docX * t.scale + t.originX,
    y: docY * t.scale + t.originY,
  };
}

/** Inverse-projects a viewport CSS point into document coordinates. */
export function viewPointToDoc(
  t: CollabViewportTransform,
  viewX: number,
  viewY: number,
): { x: number; y: number } {
  const s = t.scale > 0 ? t.scale : 1;
  return {
    x: (viewX - t.originX) / s,
    y: (viewY - t.originY) / s,
  };
}

/** Computes padded document-space bounds for a single vector mark's points. */
export function computeVectorShapeBounds(
  kind: "pen" | "highlighter" | "arrow" | "rect",
  strokeWidth: number,
  docPoints: ReadonlyArray<readonly [number, number]>,
): DocBounds | null {
  if (docPoints.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  if (kind === "arrow" || kind === "rect") {
    const first = docPoints[0];
    const last = docPoints[docPoints.length - 1];
    minX = Math.min(first[0], last[0]);
    minY = Math.min(first[1], last[1]);
    maxX = Math.max(first[0], last[0]);
    maxY = Math.max(first[1], last[1]);
  } else {
    for (let i = 0; i < docPoints.length; i++) {
      const x = docPoints[i][0];
      const y = docPoints[i][1];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const pad =
    kind === "arrow"
      ? Math.max(24, strokeWidth * 4.5)
      : Math.max(16, strokeWidth * 1.5 + 8);
  return [
    Math.floor(minX - pad),
    Math.floor(minY - pad),
    Math.ceil(maxX + pad),
    Math.ceil(maxY + pad),
  ];
}

/** Merges multiple document-space bounding boxes into a single union box. */
export function unionDocBounds(boxes: Iterable<DocBounds | null>): DocBounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (!b) continue;
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

/**
 * Returns true when vector marks can be promoted to a bounded, GPU-composited `<svg>`
 * layer (`translate3d` with zero SVG re-rasterization per scroll frame). Falls back to
 * a viewport-sized `<g transform>` on giant sparse spans (>4096px) or deep zoom (>1.25x).
 */
export function shouldUseGpuSvgLayer(bounds: DocBounds | null, scale: number): boolean {
  if (!bounds) return false;
  const w = bounds[2] - bounds[0];
  const h = bounds[3] - bounds[1];
  return (
    w > 0 &&
    h > 0 &&
    w <= MAX_GPU_SVG_LAYER_PX &&
    h <= MAX_GPU_SVG_LAYER_PX &&
    scale > 0 &&
    scale <= MAX_GPU_SVG_LAYER_SCALE
  );
}

/** Builds a lightweight content signature so retained SVG/DOM nodes only rebuild on actual edits. */
export function buildMarkSignature(mark: MarkupItem): string {
  const pts = mark.points;
  const ptSig =
    pts.length === 0
      ? "0"
      : `${pts.length}:${pts[0][0]},${pts[0][1]}:${pts[pts.length - 1][0]},${pts[pts.length - 1][1]}`;
  const replySig =
    mark.replies.length === 0
      ? "0"
      : `${mark.replies.length}:${mark.replies[mark.replies.length - 1].id}:${mark.replies[mark.replies.length - 1].text}`;
  return `${mark.kind}|${mark.color}|${mark.strokeWidth}|${mark.pinNumber ?? ""}|${mark.resolved ? 1 : 0}|${mark.text ?? ""}|${ptSig}|${replySig}`;
}

export interface CollabCallbacks {
  getViewportTransform: () => CollabViewportTransform;
  scrollToDocY: (docY: number) => void;
  getActiveTabId: () => number;
  getCurrentUrl: () => string;
  getCurrentTabTitle: () => string;
  getSelfPeerId: () => number;
  getSelfColorHex: () => string;
  sendCollabAction: (payloadJson: string) => void;
  focusCanvas: () => void;
  onWheelPassThrough?: (ev: WheelEvent) => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const TOOL_SPECS: ReadonlyArray<{
  id: MarkupTool;
  title: string;
  shortcut: string;
  svg: string;
}> = [
  {
    id: "browse",
    title: "Browse page (V)",
    shortcut: "V",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4.5 3.2L15.4 10.7L10.3 11.4L8.2 16.4L4.5 3.2Z"/></svg>`,
  },
  {
    id: "pen",
    title: "Freehand pen (P)",
    shortcut: "P",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 3.5l3 3-9.5 9.5-3.8.8.8-3.8 9.5-9.5z"/></svg>`,
  },
  {
    id: "highlighter",
    title: "Highlighter (H)",
    shortcut: "H",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 3.5l5 5-7 7H4.5v-5l7-7z"/><line x1="3" y1="17.5" x2="17" y2="17.5"/></svg>`,
  },
  {
    id: "arrow",
    title: "Arrow (A)",
    shortcut: "A",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="16" x2="15.5" y2="4.5"/><polyline points="8.5 4.5 15.5 4.5 15.5 11.5"/></svg>`,
  },
  {
    id: "rect",
    title: "Rectangle callout (R)",
    shortcut: "R",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3.5" y="4.5" width="13" height="11" rx="2"/></svg>`,
  },
  {
    id: "text",
    title: "Text note (T)",
    shortcut: "T",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.5 5h11M10 5v10.5M7.5 15.5h5"/></svg>`,
  },
  {
    id: "comment",
    title: "Comment pin (C)",
    shortcut: "C",
    svg: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.2c3.8 0 6.8 2.7 6.8 6.1 0 3.4-3 6.1-6.8 6.1H4.2l1.2-2.6C4 11.7 3.2 10.6 3.2 9.3c0-3.4 3-6.1 6.8-6.1z"/></svg>`,
  },
];

function formatClockTime(tsMs: number): string {
  try {
    const d = new Date(tsMs);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

interface RetainedSvgMark {
  sig: string;
  el: SVGElement;
  bounds: DocBounds | null;
}

interface RetainedPinEntry {
  sig: string;
  kind: "text" | "comment";
  docX: number;
  docY: number;
  anchorEl: HTMLDivElement;
  pinBtn: HTMLButtonElement | null;
  visible: boolean;
}

interface RetainedOpenCard {
  markId: number;
  sig: string;
  docX: number;
  docY: number;
  el: HTMLDivElement;
  visible: boolean;
}

export class CollabController {
  private readonly wrap: HTMLElement;
  private readonly cb: CollabCallbacks;
  private readonly bareMode: boolean;

  private readonly overlayEl: HTMLDivElement;
  private readonly svgEl: SVGSVGElement;
  private readonly svgWorldEl: SVGGElement;
  private readonly svgCommittedEl: SVGGElement;
  private readonly svgPreviewEl: SVGGElement;
  private readonly captureEl: HTMLDivElement;
  private readonly pinsLayerEl: HTMLDivElement;
  private readonly draftBoxEl: HTMLDivElement;
  private readonly dockEl: HTMLDivElement;
  private readonly markupBtn: HTMLButtonElement;
  private readonly markupCountEl: HTMLSpanElement;
  private readonly chatBtn: HTMLButtonElement;
  private readonly chatUnreadEl: HTMLSpanElement;
  private readonly chatDrawerEl: HTMLElement;
  private readonly chatSubEl: HTMLDivElement;
  private readonly chatListEl: HTMLDivElement;
  private readonly chatTypingEl: HTMLDivElement;
  private readonly chatInputEl: HTMLTextAreaElement;

  private readonly toolBtns = new Map<MarkupTool, HTMLButtonElement>();
  private readonly colorBtns = new Map<string, HTMLButtonElement>();
  private widthBtn!: HTMLButtonElement;
  private visibilityBtn!: HTMLButtonElement;

  private readonly stateByTab = new Map<number, TabCollabSnapshot>();
  private readonly seenChatCountByTab = new Map<number, number>();

  // Retained annotation DOM & SVG caches (never torn down during scrolling!)
  private readonly svgMarksById = new Map<number, RetainedSvgMark>();
  private readonly pinEntriesById = new Map<number, RetainedPinEntry>();
  private openCard: RetainedOpenCard | null = null;
  private committedSvgBounds: DocBounds | null = null;
  private previewSvgBounds: DocBounds | null = null;
  private svgRenderMode: "none" | "gpu" | "viewport" = "none";
  private lastSvgBoxKey = "";
  private lastAppliedTransform: CollabViewportTransform | null = null;
  private lastAppliedChatInset = 12;
  private chatInsetPx = 12;

  private dockOpen = false;
  private chatOpen = false;
  private marksVisible = true;
  private activeTool: MarkupTool = "browse";
  private activeColor: string = MARKUP_COLORS[0];
  private colorCustomized = false;
  private strokeWidthIdx = 1;
  private openPinId: number | null = null;
  private lastPageKey = "";

  // Live drag drawing state (in document coordinates)
  private dragPointerId: number | null = null;
  private dragWrapRect: DOMRect | null = null;
  private dragPoints: Array<[number, number]> = [];
  private draftDocPt: [number, number] | null = null;
  private draftKind: "text" | "comment" | null = null;

  private typingSent = false;
  private typingTimer: number | null = null;

  constructor(wrap: HTMLElement, chrome: HTMLElement, cb: CollabCallbacks, bareMode: boolean) {
    this.wrap = wrap;
    this.cb = cb;
    this.bareMode = bareMode;

    // Overlay container inside #viewport-wrap
    this.overlayEl = document.createElement("div");
    this.overlayEl.id = "collab-overlay";

    this.svgEl = document.createElementNS(SVG_NS, "svg");
    this.svgEl.setAttribute("class", "collab-svg");
    this.svgEl.setAttribute("hidden", "");

    this.svgWorldEl = document.createElementNS(SVG_NS, "g");
    this.svgWorldEl.setAttribute("class", "collab-svg-world");

    this.svgCommittedEl = document.createElementNS(SVG_NS, "g");
    this.svgCommittedEl.setAttribute("class", "collab-svg-committed");

    this.svgPreviewEl = document.createElementNS(SVG_NS, "g");
    this.svgPreviewEl.setAttribute("class", "collab-svg-preview");

    this.svgWorldEl.append(this.svgCommittedEl, this.svgPreviewEl);
    this.svgEl.appendChild(this.svgWorldEl);

    this.captureEl = document.createElement("div");
    this.captureEl.className = "collab-capture";

    this.pinsLayerEl = document.createElement("div");
    this.pinsLayerEl.className = "collab-pins";
    this.pinsLayerEl.addEventListener(
      "wheel",
      (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest(".collab-pin-card, .collab-draft-composer")) return;
        this.cb.onWheelPassThrough?.(ev);
      },
      { passive: false },
    );

    this.draftBoxEl = document.createElement("div");
    this.draftBoxEl.className = "collab-draft-composer";
    this.draftBoxEl.hidden = true;

    this.overlayEl.append(this.svgEl, this.captureEl, this.pinsLayerEl, this.draftBoxEl);
    this.wrap.appendChild(this.overlayEl);

    // Floating Figma-style bottom tool dock
    this.dockEl = this.buildDock();
    this.wrap.appendChild(this.dockEl);

    // Right-side Tab Chat drawer
    const drawer = this.buildChatDrawer();
    this.chatDrawerEl = drawer.root;
    this.chatSubEl = drawer.subtitle;
    this.chatListEl = drawer.list;
    this.chatTypingEl = drawer.typing;
    this.chatInputEl = drawer.input;
    this.wrap.appendChild(this.chatDrawerEl);

    // Toolbar buttons in #chrome
    this.markupBtn = document.createElement("button");
    this.markupBtn.id = "collab-markup-btn";
    this.markupBtn.type = "button";
    this.markupBtn.className = "nav-btn collab-toolbar-btn";
    this.markupBtn.title = "Mark up this page (Figma tools)";
    this.markupBtn.setAttribute("aria-label", "Mark up page");
    this.markupBtn.innerHTML = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 3.5l3 3-9.5 9.5-3.8.8.8-3.8 9.5-9.5z"/></svg>`;
    this.markupCountEl = document.createElement("span");
    this.markupCountEl.className = "collab-btn-badge";
    this.markupCountEl.hidden = true;
    this.markupBtn.appendChild(this.markupCountEl);
    this.markupBtn.addEventListener("click", () => this.toggleDock());

    this.chatBtn = document.createElement("button");
    this.chatBtn.id = "collab-chat-btn";
    this.chatBtn.type = "button";
    this.chatBtn.className = "nav-btn collab-toolbar-btn";
    this.chatBtn.title = "Tab chat";
    this.chatBtn.setAttribute("aria-label", "Tab chat");
    this.chatBtn.innerHTML = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4.5h12a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 14.5H8.2L4.5 17v-2.5H4A1.5 1.5 0 0 1 2.5 13V6A1.5 1.5 0 0 1 4 4.5z"/></svg>`;
    this.chatUnreadEl = document.createElement("span");
    this.chatUnreadEl.className = "collab-btn-badge unread";
    this.chatUnreadEl.hidden = true;
    this.chatBtn.appendChild(this.chatUnreadEl);
    this.chatBtn.addEventListener("click", () => this.toggleChat());

    if (!this.bareMode) {
      const mpPill = document.getElementById("mp-pill");
      const menuBtn = document.getElementById("btn-menu");
      const anchor = mpPill ?? menuBtn;
      if (anchor && anchor.parentElement === chrome) {
        chrome.insertBefore(this.markupBtn, anchor);
        chrome.insertBefore(this.chatBtn, anchor);
      } else {
        chrome.append(this.markupBtn, this.chatBtn);
      }
    }

    this.wireCaptureHandlers();
    this.wireGlobalShortcuts();
    this.syncToolbarUi();
  }

  private buildDock(): HTMLDivElement {
    const dock = document.createElement("div");
    dock.id = "collab-dock";
    dock.className = "collab-dock";
    dock.hidden = true;
    dock.setAttribute("role", "toolbar");
    dock.setAttribute("aria-label", "Page markup tools");

    for (const spec of TOOL_SPECS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "collab-dock-btn";
      btn.dataset.tool = spec.id;
      btn.title = spec.title;
      btn.setAttribute("aria-label", spec.title);
      btn.innerHTML = `${spec.svg}<span class="collab-key-hint">${spec.shortcut}</span>`;
      btn.addEventListener("click", () => this.setTool(spec.id));
      this.toolBtns.set(spec.id, btn);
      dock.appendChild(btn);
    }

    const div1 = document.createElement("span");
    div1.className = "collab-dock-sep";
    dock.appendChild(div1);

    const swatchRow = document.createElement("div");
    swatchRow.className = "collab-swatches";
    for (const hex of MARKUP_COLORS) {
      const sw = document.createElement("button");
      sw.type = "button";
      sw.className = "collab-swatch";
      sw.style.background = hex;
      sw.title = `Color ${hex}`;
      sw.setAttribute("aria-label", `Select color ${hex}`);
      sw.addEventListener("click", () => {
        this.activeColor = hex;
        this.colorCustomized = true;
        this.syncDockUi();
      });
      this.colorBtns.set(hex, sw);
      swatchRow.appendChild(sw);
    }
    dock.appendChild(swatchRow);

    this.widthBtn = document.createElement("button");
    this.widthBtn.type = "button";
    this.widthBtn.className = "collab-dock-btn collab-width-btn";
    this.widthBtn.title = "Cycle stroke width (S / M / L)";
    this.widthBtn.addEventListener("click", () => {
      this.strokeWidthIdx = (this.strokeWidthIdx + 1) % STROKE_WIDTHS.length;
      this.syncDockUi();
    });
    dock.appendChild(this.widthBtn);

    const div2 = document.createElement("span");
    div2.className = "collab-dock-sep";
    dock.appendChild(div2);

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "collab-dock-btn";
    undoBtn.title = "Undo my last mark";
    undoBtn.setAttribute("aria-label", "Undo my last mark");
    undoBtn.innerHTML = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 7.5H12.5a4 4 0 1 1 0 8H9"/><polyline points="8.5 4.5 5.5 7.5 8.5 10.5"/></svg>`;
    undoBtn.addEventListener("click", () => this.undoLastOwnMark());
    dock.appendChild(undoBtn);

    this.visibilityBtn = document.createElement("button");
    this.visibilityBtn.type = "button";
    this.visibilityBtn.className = "collab-dock-btn";
    this.visibilityBtn.title = "Hide/show annotations";
    this.visibilityBtn.setAttribute("aria-label", "Toggle annotations visibility");
    this.visibilityBtn.addEventListener("click", () => {
      this.marksVisible = !this.marksVisible;
      this.syncDockUi();
      this.renderMarks();
    });
    dock.appendChild(this.visibilityBtn);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "collab-dock-btn danger";
    clearBtn.title = "Clear all marks on this page";
    clearBtn.setAttribute("aria-label", "Clear marks on this page");
    clearBtn.innerHTML = `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 6 16 6"/><path d="M7 6V4.5A1 1 0 0 1 8 3.5h4a1 1 0 0 1 1 1V6"/><path d="M6 6l.8 10a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9L14 6"/></svg>`;
    clearBtn.addEventListener("click", () => this.clearPageMarks());
    dock.appendChild(clearBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "collab-dock-btn";
    closeBtn.title = "Close markup dock (Esc)";
    closeBtn.setAttribute("aria-label", "Close markup dock");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => this.closeDock());
    dock.appendChild(closeBtn);

    return dock;
  }

  private buildChatDrawer(): {
    root: HTMLElement;
    subtitle: HTMLDivElement;
    list: HTMLDivElement;
    typing: HTMLDivElement;
    input: HTMLTextAreaElement;
  } {
    const root = document.createElement("aside");
    root.id = "tab-chat-drawer";
    root.className = "tab-chat-drawer";
    root.hidden = true;
    root.setAttribute("aria-label", "Tab chat");

    const header = document.createElement("header");
    header.className = "tab-chat-header";
    const titleWrap = document.createElement("div");
    titleWrap.className = "tab-chat-title-wrap";
    const h = document.createElement("div");
    h.className = "tab-chat-title";
    h.textContent = "Tab Chat";
    const subtitle = document.createElement("div");
    subtitle.className = "tab-chat-subtitle";
    titleWrap.append(h, subtitle);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "nav-btn tab-chat-close";
    closeBtn.title = "Close tab chat";
    closeBtn.setAttribute("aria-label", "Close tab chat");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => this.setChatOpen(false));
    header.append(titleWrap, closeBtn);

    const list = document.createElement("div");
    list.className = "tab-chat-list";

    const typing = document.createElement("div");
    typing.className = "tab-chat-typing";
    typing.hidden = true;

    const form = document.createElement("form");
    form.className = "tab-chat-form";
    const input = document.createElement("textarea");
    input.className = "tab-chat-input";
    input.rows = 1;
    input.maxLength = 1000;
    input.placeholder = "Message this tab…";
    input.setAttribute("aria-label", "Tab chat message");

    const sendBtn = document.createElement("button");
    sendBtn.type = "submit";
    sendBtn.className = "tab-chat-send";
    sendBtn.textContent = "Send";

    input.addEventListener("input", () => {
      this.noteLocalChatTyping(input.value.trim().length > 0);
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        this.submitChatInput();
      } else if (ev.key === "Escape") {
        ev.stopPropagation();
        this.setChatOpen(false);
      }
    });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.submitChatInput();
    });

    form.append(input, sendBtn);
    root.append(header, list, typing, form);
    return { root, subtitle, list, typing, input };
  }

  private wireCaptureHandlers(): void {
    const viewCoords = (ev: PointerEvent, rect?: DOMRect | null): { x: number; y: number } => {
      const r = rect ?? this.wrap.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };

    this.captureEl.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || this.activeTool === "browse") return;
      ev.preventDefault();
      ev.stopPropagation();
      const wrapRect = this.wrap.getBoundingClientRect();
      const v = viewCoords(ev, wrapRect);
      const doc = viewPointToDoc(this.cb.getViewportTransform(), v.x, v.y);

      if (this.activeTool === "text" || this.activeTool === "comment") {
        this.openDraftComposer(this.activeTool, [doc.x, doc.y]);
        return;
      }

      this.closeDraftComposer();
      this.dragPointerId = ev.pointerId;
      this.dragWrapRect = wrapRect;
      this.dragPoints = [[doc.x, doc.y]];
      this.captureEl.setPointerCapture(ev.pointerId);
      this.syncDragPreview();
    });

    this.captureEl.addEventListener("pointermove", (ev) => {
      if (this.dragPointerId !== ev.pointerId) return;
      ev.preventDefault();
      ev.stopPropagation();
      const v = viewCoords(ev, this.dragWrapRect);
      const doc = viewPointToDoc(this.cb.getViewportTransform(), v.x, v.y);
      if (this.activeTool === "arrow" || this.activeTool === "rect") {
        if (this.dragPoints.length === 1) {
          this.dragPoints.push([doc.x, doc.y]);
        } else {
          this.dragPoints[1] = [doc.x, doc.y];
        }
      } else {
        const prev = this.dragPoints[this.dragPoints.length - 1];
        if (!prev || Math.hypot(doc.x - prev[0], doc.y - prev[1]) >= 2.5) {
          if (this.dragPoints.length < 500) {
            this.dragPoints.push([doc.x, doc.y]);
          }
        }
      }
      this.syncDragPreview();
    });

    const finishDrag = (ev: PointerEvent) => {
      if (this.dragPointerId !== ev.pointerId) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (this.captureEl.hasPointerCapture(ev.pointerId)) {
        this.captureEl.releasePointerCapture(ev.pointerId);
      }
      const kind = this.activeTool;
      const pts = this.dragPoints;
      this.dragPointerId = null;
      this.dragWrapRect = null;
      this.dragPoints = [];

      if (
        (kind === "pen" || kind === "highlighter" || kind === "arrow" || kind === "rect") &&
        pts.length >= 2
      ) {
        const strokeWidth =
          kind === "highlighter"
            ? STROKE_WIDTHS[this.strokeWidthIdx] * 4.2
            : STROKE_WIDTHS[this.strokeWidthIdx];
        this.sendAction({
          type: "add_mark",
          tabId: this.effectiveTabId(),
          pageKey: this.currentPageKey(),
          kind,
          color: this.effectiveColor(),
          strokeWidth,
          points: pts.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]),
        });
      }
      this.syncDragPreview();
    };

    this.captureEl.addEventListener("pointerup", finishDrag);
    this.captureEl.addEventListener("pointercancel", finishDrag);
  }

  private wireGlobalShortcuts(): void {
    window.addEventListener("keydown", (ev) => {
      if (!this.dockOpen) return;
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key === "escape") {
        if (!this.draftBoxEl.hidden) {
          this.closeDraftComposer();
        } else if (this.activeTool !== "browse") {
          this.setTool("browse");
        } else {
          this.closeDock();
        }
        ev.preventDefault();
        return;
      }
      const map: Record<string, MarkupTool> = {
        v: "browse",
        p: "pen",
        h: "highlighter",
        a: "arrow",
        r: "rect",
        t: "text",
        c: "comment",
      };
      if (map[key]) {
        ev.preventDefault();
        this.setTool(map[key]);
      }
    });
  }

  private effectiveTabId(): number {
    return this.cb.getActiveTabId() || 1;
  }

  private currentPageKey(): string {
    return pageKeyFromUrl(this.cb.getCurrentUrl());
  }

  private effectiveColor(): string {
    if (this.colorCustomized) return this.activeColor;
    const seatHex = this.cb.getSelfColorHex();
    if (/^#[0-9a-f]{6}$/i.test(seatHex)) return seatHex;
    return this.activeColor;
  }

  private sendAction(action: Record<string, unknown>): void {
    this.cb.sendCollabAction(JSON.stringify(action));
  }

  public isMarkupCapturing(): boolean {
    return this.activeTool !== "browse";
  }

  public toggleDock(): void {
    if (this.dockOpen) {
      this.closeDock();
    } else {
      this.dockOpen = true;
      this.dockEl.hidden = false;
      if (!this.colorCustomized) {
        const seatHex = this.cb.getSelfColorHex();
        if (/^#[0-9a-f]{6}$/i.test(seatHex)) this.activeColor = seatHex;
      }
      if (this.activeTool === "browse") {
        this.setTool("pen");
      } else {
        this.syncDockUi();
      }
      this.syncToolbarUi();
    }
  }

  public closeDock(): void {
    this.dockOpen = false;
    this.dockEl.hidden = true;
    this.closeDraftComposer();
    this.setTool("browse");
    this.syncToolbarUi();
  }

  public setTool(tool: MarkupTool): void {
    this.activeTool = tool;
    this.closeDraftComposer();
    this.captureEl.classList.toggle("active", tool !== "browse");
    this.captureEl.dataset.tool = tool;
    this.syncDockUi();
    if (tool === "browse") {
      this.cb.focusCanvas();
    }
  }

  public toggleChat(): void {
    this.setChatOpen(!this.chatOpen);
  }

  public setChatOpen(open: boolean): void {
    this.chatOpen = open;
    this.chatDrawerEl.hidden = !open;
    this.chatInsetPx = open ? (this.chatDrawerEl.offsetWidth || 310) + 12 : 12;
    if (open) {
      this.markCurrentTabChatSeen();
      this.renderChat();
      window.setTimeout(() => this.chatInputEl.focus(), 20);
    } else {
      this.noteLocalChatTyping(false);
    }
    this.applyTransform(true);
    this.syncToolbarUi();
  }

  public onTabOrUrlChanged(): void {
    const nextKey = this.currentPageKey();
    if (nextKey !== this.lastPageKey) {
      this.lastPageKey = nextKey;
      this.openPinId = null;
      this.closeDraftComposer();
    }
    if (this.chatOpen) {
      this.markCurrentTabChatSeen();
    }
    this.renderMarks();
    this.renderChat();
    this.syncToolbarUi();
  }

  public onCollabState(tabId: number, payloadJson: string): void {
    let parsed: TabCollabSnapshot | null = null;
    try {
      parsed = JSON.parse(payloadJson) as TabCollabSnapshot;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.tabId !== "number") return;
    const prev = this.stateByTab.get(tabId);
    this.stateByTab.set(tabId, {
      tabId: parsed.tabId,
      marks: Array.isArray(parsed.marks) ? parsed.marks : [],
      chat: Array.isArray(parsed.chat) ? parsed.chat : [],
      typingPeers: Array.isArray(parsed.typingPeers) ? parsed.typingPeers : [],
    });
    const curCount = this.stateByTab.get(tabId)!.chat.length;
    if (!prev) {
      // Initial sync for a tab doesn't flash unread unless chat already has messages?
      // Mark existing history as seen on first attach so only new arrivals badge unread!
      this.seenChatCountByTab.set(tabId, curCount);
    } else if (this.chatOpen && tabId === this.effectiveTabId()) {
      this.seenChatCountByTab.set(tabId, curCount);
    }
    if (tabId === this.effectiveTabId()) {
      this.renderMarks();
      this.renderChat();
    }
    this.syncToolbarUi();
  }

  /**
   * Pure GPU-composited reposition for scroll, zoom, or viewport resize.
   * Performs zero DOM creation/teardown and zero synchronous layout reads.
   */
  public reposition(): void {
    this.applyTransform(false);
  }

  private currentTabSnapshot(): TabCollabSnapshot {
    const tid = this.effectiveTabId();
    return (
      this.stateByTab.get(tid) ?? {
        tabId: tid,
        marks: [],
        chat: [],
        typingPeers: [],
      }
    );
  }

  private visibleMarksForCurrentPage(): MarkupItem[] {
    const snap = this.currentTabSnapshot();
    const key = this.currentPageKey();
    return snap.marks.filter((m) => !key || !m.pageKey || m.pageKey === key);
  }

  private markCurrentTabChatSeen(): void {
    const snap = this.currentTabSnapshot();
    this.seenChatCountByTab.set(snap.tabId, snap.chat.length);
  }

  private syncDockUi(): void {
    for (const [id, btn] of this.toolBtns.entries()) {
      btn.classList.toggle("active", id === this.activeTool);
      btn.setAttribute("aria-pressed", id === this.activeTool ? "true" : "false");
    }
    const curColor = this.effectiveColor().toLowerCase();
    for (const [hex, btn] of this.colorBtns.entries()) {
      btn.classList.toggle("active", hex.toLowerCase() === curColor);
    }
    const labels = ["S", "M", "L"];
    this.widthBtn.textContent = labels[this.strokeWidthIdx];
    this.visibilityBtn.classList.toggle("muted", !this.marksVisible);
    this.visibilityBtn.innerHTML = this.marksVisible
      ? `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 10s3-5 7.5-5 7.5 5 7.5 5-3 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2.2"/></svg>`
      : `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 3l14 14M6.5 6.8C4.4 8 3 10 3 10s3 5 7 5c1.3 0 2.5-.4 3.5-1M10 5c4 0 7 5 7 5a13 13 0 0 1-1.9 2.4"/></svg>`;
  }

  private syncToolbarUi(): void {
    this.markupBtn.classList.toggle("active", this.dockOpen);
    this.chatBtn.classList.toggle("active", this.chatOpen);

    const marks = this.visibleMarksForCurrentPage();
    if (marks.length > 0) {
      this.markupCountEl.textContent = String(marks.length);
      this.markupCountEl.hidden = false;
    } else {
      this.markupCountEl.hidden = true;
    }

    const snap = this.currentTabSnapshot();
    const seen = this.seenChatCountByTab.get(snap.tabId) ?? 0;
    const unread = this.chatOpen ? 0 : Math.max(0, snap.chat.length - seen);
    if (unread > 0) {
      this.chatUnreadEl.textContent = unread > 99 ? "99+" : String(unread);
      this.chatUnreadEl.hidden = false;
    } else {
      this.chatUnreadEl.hidden = true;
    }
    this.syncDockUi();
  }

  private undoLastOwnMark(): void {
    const selfId = this.cb.getSelfPeerId();
    const marks = this.visibleMarksForCurrentPage();
    for (let i = marks.length - 1; i >= 0; i--) {
      if (selfId === 0 || marks[i].authorPeerId === selfId) {
        this.sendAction({
          type: "delete_mark",
          tabId: this.effectiveTabId(),
          markId: marks[i].id,
        });
        return;
      }
    }
  }

  private clearPageMarks(): void {
    this.openPinId = null;
    this.sendAction({
      type: "clear_marks",
      tabId: this.effectiveTabId(),
      pageKey: this.currentPageKey(),
      ownOnly: false,
    });
  }

  private openDraftComposer(kind: "text" | "comment", docPt: [number, number]): void {
    this.draftKind = kind;
    this.draftDocPt = docPt;
    this.draftBoxEl.replaceChildren();
    this.draftBoxEl.hidden = false;

    const form = document.createElement("form");
    form.className = "collab-draft-form";

    const header = document.createElement("div");
    header.className = "collab-draft-header";
    header.textContent = kind === "comment" ? "Add Comment Pin" : "Add Text Callout";

    const input = document.createElement("textarea");
    input.className = "collab-draft-input";
    input.rows = 2;
    input.maxLength = 1000;
    input.placeholder = kind === "comment" ? "Add a comment…" : "Type callout text…";

    const actions = document.createElement("div");
    actions.className = "collab-draft-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "collab-btn-ghost";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => this.closeDraftComposer());

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "collab-btn-primary";
    submitBtn.textContent = kind === "comment" ? "Post Pin" : "Place";

    actions.append(cancelBtn, submitBtn);
    form.append(header, input, actions);

    const submit = () => {
      const text = input.value.trim();
      if (!text || !this.draftDocPt || !this.draftKind) return;
      this.sendAction({
        type: "add_mark",
        tabId: this.effectiveTabId(),
        pageKey: this.currentPageKey(),
        kind: this.draftKind,
        color: this.effectiveColor(),
        strokeWidth: STROKE_WIDTHS[this.strokeWidthIdx],
        points: [[Math.round(this.draftDocPt[0] * 10) / 10, Math.round(this.draftDocPt[1] * 10) / 10]],
        text,
      });
      this.closeDraftComposer();
    };

    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submit();
      } else if (ev.key === "Escape") {
        ev.stopPropagation();
        this.closeDraftComposer();
      }
    });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      submit();
    });

    this.draftBoxEl.appendChild(form);
    const t = this.cb.getViewportTransform();
    const v = docPointToView(t, docPt[0], docPt[1]);
    this.positionFloatingCard(this.draftBoxEl, v.x, v.y, t.viewportW, t.viewportH);
    window.setTimeout(() => input.focus(), 10);
  }

  private closeDraftComposer(): void {
    this.draftBoxEl.hidden = true;
    this.draftBoxEl.replaceChildren();
    this.draftDocPt = null;
    this.draftKind = null;
  }

  private positionFloatingCard(
    el: HTMLElement,
    viewX: number,
    viewY: number,
    viewportW: number,
    viewportH: number,
  ): void {
    const w = viewportW > 0 ? viewportW : 800;
    const h = viewportH > 0 ? viewportH : 600;
    const cardW = 268;
    const cardH = 160;
    const maxLeft = Math.max(12, w - this.chatInsetPx - cardW);
    let left = viewX + 16;
    if (left > maxLeft) {
      left = viewX - cardW - 16;
    }
    left = Math.max(12, Math.min(maxLeft, left));
    const top = Math.max(12, Math.min(h - cardH - 68, viewY - 12));
    el.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
  }

  /**
   * Reconciles retained document-space SVG & DOM mark elements when collab state,
   * page, visibility, or open pin changes. Never called on scroll ticks.
   */
  private renderMarks(): void {
    this.pinsLayerEl.hidden = !this.marksVisible;
    if (!this.marksVisible) {
      this.svgEl.setAttribute("hidden", "");
      this.svgRenderMode = "none";
      this.lastSvgBoxKey = "";
      return;
    }

    const marks = this.visibleMarksForCurrentPage();
    const liveSvgIds = new Set<number>();
    const livePinIds = new Set<number>();
    let svgChanged = false;
    let openMark: MarkupItem | null = null;

    for (const mark of marks) {
      if (
        mark.kind === "pen" ||
        mark.kind === "highlighter" ||
        mark.kind === "arrow" ||
        mark.kind === "rect"
      ) {
        liveSvgIds.add(mark.id);
        const sig = buildMarkSignature(mark);
        const existing = this.svgMarksById.get(mark.id);
        if (!existing || existing.sig !== sig) {
          const built = this.buildVectorShapeElement(
            mark.kind,
            mark.color,
            mark.strokeWidth,
            mark.points,
            false,
          );
          if (built) {
            if (existing) {
              existing.el.replaceWith(built.el);
            } else {
              this.svgCommittedEl.appendChild(built.el);
            }
            this.svgMarksById.set(mark.id, { sig, el: built.el, bounds: built.bounds });
          } else if (existing) {
            existing.el.remove();
            this.svgMarksById.delete(mark.id);
          }
          svgChanged = true;
        }
        continue;
      }

      if (mark.points.length === 0) continue;
      livePinIds.add(mark.id);
      const sig = buildMarkSignature(mark);
      const existing = this.pinEntriesById.get(mark.id);
      const docX = mark.points[0][0];
      const docY = mark.points[0][1];

      if (!existing || existing.sig !== sig) {
        const entry = this.buildRetainedPinEntry(mark, sig, docX, docY);
        if (existing) {
          existing.anchorEl.replaceWith(entry.anchorEl);
        } else {
          this.pinsLayerEl.appendChild(entry.anchorEl);
        }
        this.pinEntriesById.set(mark.id, entry);
      } else if (existing.pinBtn) {
        existing.pinBtn.classList.toggle("open", this.openPinId === mark.id);
      }

      if (mark.kind === "comment" && this.openPinId === mark.id) {
        openMark = mark;
      }
    }

    for (const [id, entry] of this.svgMarksById.entries()) {
      if (!liveSvgIds.has(id)) {
        entry.el.remove();
        this.svgMarksById.delete(id);
        svgChanged = true;
      }
    }
    for (const [id, entry] of this.pinEntriesById.entries()) {
      if (!livePinIds.has(id)) {
        entry.anchorEl.remove();
        this.pinEntriesById.delete(id);
      }
    }

    // Reconcile the retained open comment card (only rebuild if open pin or its thread changed)
    if (!openMark) {
      if (this.openCard) {
        this.openCard.el.remove();
        this.openCard = null;
      }
    } else {
      const cardSig = buildMarkSignature(openMark);
      const docX = openMark.points[0][0];
      const docY = openMark.points[0][1];
      if (!this.openCard || this.openCard.markId !== openMark.id || this.openCard.sig !== cardSig) {
        const cardEl = this.buildCommentCardElement(openMark);
        if (this.openCard) {
          this.openCard.el.replaceWith(cardEl);
        } else {
          this.pinsLayerEl.appendChild(cardEl);
        }
        this.openCard = {
          markId: openMark.id,
          sig: cardSig,
          docX,
          docY,
          el: cardEl,
          visible: true,
        };
      }
    }

    if (svgChanged) {
      const boxes: Array<DocBounds | null> = [];
      for (const entry of this.svgMarksById.values()) {
        boxes.push(entry.bounds);
      }
      this.committedSvgBounds = unionDocBounds(boxes);
    }

    this.syncDragPreview(false);
    this.applyTransform(true);
  }

  /** Updates only the live drag preview SVG group without touching committed marks or pins. */
  private syncDragPreview(applyNow = true): void {
    this.svgPreviewEl.replaceChildren();
    this.previewSvgBounds = null;
    if (this.marksVisible && this.dragPointerId !== null && this.dragPoints.length >= 2) {
      const kind = this.activeTool;
      if (kind === "pen" || kind === "highlighter" || kind === "arrow" || kind === "rect") {
        const built = this.buildVectorShapeElement(
          kind,
          this.effectiveColor(),
          kind === "highlighter"
            ? STROKE_WIDTHS[this.strokeWidthIdx] * 4.2
            : STROKE_WIDTHS[this.strokeWidthIdx],
          this.dragPoints,
          true,
        );
        if (built) {
          this.svgPreviewEl.appendChild(built.el);
          this.previewSvgBounds = built.bounds;
        }
      }
    }
    if (applyNow) {
      this.applyTransform(true);
    }
  }

  /**
   * Projects all retained marks, pins, open card, and draft composer with pure
   * GPU-composited transforms (no DOM creation, no layout reads).
   */
  private applyTransform(force: boolean): void {
    const t = this.cb.getViewportTransform();
    const prev = this.lastAppliedTransform;
    if (prev && this.chatOpen && Math.abs(t.viewportW - prev.viewportW) > 0.5) {
      this.chatInsetPx = (this.chatDrawerEl.offsetWidth || 310) + 12;
    }

    if (
      !force &&
      prev &&
      Math.abs(t.scale - prev.scale) <= 1e-6 &&
      Math.abs(t.originX - prev.originX) <= 0.005 &&
      Math.abs(t.originY - prev.originY) <= 0.005 &&
      Math.abs(t.viewportW - prev.viewportW) <= 0.5 &&
      Math.abs(t.viewportH - prev.viewportH) <= 0.5 &&
      this.chatInsetPx === this.lastAppliedChatInset
    ) {
      return;
    }
    this.lastAppliedTransform = { ...t };
    this.lastAppliedChatInset = this.chatInsetPx;

    const scale = t.scale > 0 ? t.scale : 1;

    // 1. Vector marks SVG layer
    const totalBounds =
      this.committedSvgBounds && this.previewSvgBounds
        ? unionDocBounds([this.committedSvgBounds, this.previewSvgBounds])
        : (this.committedSvgBounds ?? this.previewSvgBounds);

    if (!this.marksVisible || !totalBounds) {
      if (this.svgRenderMode !== "none") {
        this.svgEl.setAttribute("hidden", "");
        this.svgRenderMode = "none";
        this.lastSvgBoxKey = "";
      }
    } else if (shouldUseGpuSvgLayer(totalBounds, scale)) {
      const [minX, minY, maxX, maxY] = totalBounds;
      const bbW = maxX - minX;
      const bbH = maxY - minY;
      const boxKey = `gpu:${minX},${minY},${bbW},${bbH}`;
      if (this.svgRenderMode !== "gpu" || this.lastSvgBoxKey !== boxKey) {
        if (this.svgRenderMode === "none") {
          this.svgEl.removeAttribute("hidden");
        }
        this.svgWorldEl.removeAttribute("transform");
        this.svgEl.style.width = `${bbW}px`;
        this.svgEl.style.height = `${bbH}px`;
        this.svgEl.setAttribute("viewBox", `${minX} ${minY} ${bbW} ${bbH}`);
        this.svgRenderMode = "gpu";
        this.lastSvgBoxKey = boxKey;
      }
      const tx = t.originX + minX * scale;
      const ty = t.originY + minY * scale;
      this.svgEl.style.transform =
        Math.abs(scale - 1) <= 1e-5
          ? `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`
          : `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(6)})`;
    } else {
      const vpW = Math.max(1, Math.round(t.viewportW));
      const vpH = Math.max(1, Math.round(t.viewportH));
      const boxKey = `vp:${vpW},${vpH}`;
      if (this.svgRenderMode !== "viewport" || this.lastSvgBoxKey !== boxKey) {
        if (this.svgRenderMode === "none") {
          this.svgEl.removeAttribute("hidden");
        }
        this.svgEl.style.width = "";
        this.svgEl.style.height = "";
        this.svgEl.style.transform = "";
        this.svgEl.setAttribute("viewBox", `0 0 ${vpW} ${vpH}`);
        this.svgRenderMode = "viewport";
        this.lastSvgBoxKey = boxKey;
      }
      this.svgWorldEl.setAttribute(
        "transform",
        `matrix(${scale.toFixed(6)},0,0,${scale.toFixed(6)},${t.originX.toFixed(2)},${t.originY.toFixed(2)})`,
      );
    }

    // 2. Retained pins & text notes (sub-pixel GPU translate3d)
    if (this.marksVisible) {
      const viewW = t.viewportW > 0 ? t.viewportW : 1200;
      const viewH = t.viewportH > 0 ? t.viewportH : 800;
      for (const entry of this.pinEntriesById.values()) {
        const vx = entry.docX * scale + t.originX;
        const vy = entry.docY * scale + t.originY;
        const inView = vy >= -160 && vy <= viewH + 160 && vx >= -320 && vx <= viewW + 320;
        if (inView !== entry.visible) {
          entry.visible = inView;
          entry.anchorEl.hidden = !inView;
        }
        if (inView) {
          entry.anchorEl.style.transform = `translate3d(${vx.toFixed(2)}px, ${vy.toFixed(2)}px, 0)`;
        }
      }

      if (this.openCard) {
        const vx = this.openCard.docX * scale + t.originX;
        const vy = this.openCard.docY * scale + t.originY;
        const inView = vy >= -160 && vy <= viewH + 160 && vx >= -320 && vx <= viewW + 320;
        if (inView !== this.openCard.visible) {
          this.openCard.visible = inView;
          this.openCard.el.hidden = !inView;
        }
        if (inView) {
          this.positionFloatingCard(this.openCard.el, vx + 12, vy - 8, viewW, viewH);
        }
      }
    }

    // 3. Active draft composer
    if (this.draftDocPt && !this.draftBoxEl.hidden) {
      const v = docPointToView(t, this.draftDocPt[0], this.draftDocPt[1]);
      this.positionFloatingCard(this.draftBoxEl, v.x, v.y, t.viewportW, t.viewportH);
    }
  }

  private buildRetainedPinEntry(
    mark: MarkupItem,
    sig: string,
    docX: number,
    docY: number,
  ): RetainedPinEntry {
    if (mark.kind === "text") {
      const anchor = document.createElement("div");
      anchor.className = "collab-text-anchor";
      anchor.dataset.markId = String(mark.id);

      const tag = document.createElement("div");
      tag.className = "collab-text-tag";
      tag.style.borderColor = mark.color;
      tag.dataset.markId = String(mark.id);

      const authorDot = document.createElement("span");
      authorDot.className = "collab-text-dot";
      authorDot.style.background = mark.color;

      const body = document.createElement("span");
      body.className = "collab-text-body";
      body.textContent = mark.text || "";

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "collab-text-del";
      delBtn.title = "Delete note";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.sendAction({ type: "delete_mark", tabId: this.effectiveTabId(), markId: mark.id });
      });

      tag.title = `${mark.authorName} · ${formatClockTime(mark.createdAtMs)}`;
      tag.append(authorDot, body, delBtn);
      anchor.appendChild(tag);
      return { sig, kind: "text", docX, docY, anchorEl: anchor, pinBtn: null, visible: true };
    }

    const anchor = document.createElement("div");
    anchor.className = "collab-pin-anchor";
    anchor.dataset.markId = String(mark.id);

    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "collab-pin";
    if (mark.resolved) pin.classList.add("resolved");
    if (this.openPinId === mark.id) pin.classList.add("open");
    pin.dataset.markId = String(mark.id);
    pin.style.background = mark.color;
    pin.title = `#${mark.pinNumber ?? ""} ${mark.authorName}: ${mark.text ?? ""}`;
    pin.textContent = mark.resolved ? "✓" : String(mark.pinNumber ?? "•");
    pin.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.openPinId = this.openPinId === mark.id ? null : mark.id;
      this.renderMarks();
    });
    anchor.appendChild(pin);
    return { sig, kind: "comment", docX, docY, anchorEl: anchor, pinBtn: pin, visible: true };
  }

  private buildCommentCardElement(mark: MarkupItem): HTMLDivElement {
    const card = document.createElement("div");
    card.className = "collab-pin-card";
    card.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    card.addEventListener("click", (ev) => ev.stopPropagation());

    const head = document.createElement("div");
    head.className = "collab-pin-card-head";
    const title = document.createElement("span");
    title.className = "collab-pin-card-title";
    title.textContent = `Comment #${mark.pinNumber ?? mark.id}`;

    const actions = document.createElement("div");
    actions.className = "collab-pin-card-actions";

    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "collab-pin-act";
    resolveBtn.title = mark.resolved ? "Reopen thread" : "Resolve thread";
    resolveBtn.textContent = mark.resolved ? "Reopen" : "✓ Resolve";
    resolveBtn.addEventListener("click", () => {
      this.sendAction({
        type: "resolve_mark",
        tabId: this.effectiveTabId(),
        markId: mark.id,
        resolved: !mark.resolved,
      });
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "collab-pin-act danger";
    delBtn.title = "Delete comment pin";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      this.openPinId = null;
      this.sendAction({ type: "delete_mark", tabId: this.effectiveTabId(), markId: mark.id });
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "collab-pin-act";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => {
      this.openPinId = null;
      this.renderMarks();
    });

    actions.append(resolveBtn, delBtn, closeBtn);
    head.append(title, actions);

    const thread = document.createElement("div");
    thread.className = "collab-pin-thread";
    thread.appendChild(
      this.buildThreadRow(mark.authorName, argbToCssHex(mark.authorColor), mark.createdAtMs, mark.text || ""),
    );
    for (const r of mark.replies) {
      thread.appendChild(
        this.buildThreadRow(r.authorName, argbToCssHex(r.authorColor), r.createdAtMs, r.text),
      );
    }

    const replyForm = document.createElement("form");
    replyForm.className = "collab-pin-reply-form";
    const replyInput = document.createElement("input");
    replyInput.type = "text";
    replyInput.className = "collab-pin-reply-input";
    replyInput.placeholder = "Reply…";
    replyInput.maxLength = 1000;
    const replyBtn = document.createElement("button");
    replyBtn.type = "submit";
    replyBtn.className = "collab-btn-primary";
    replyBtn.textContent = "Reply";
    replyForm.append(replyInput, replyBtn);
    replyForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const text = replyInput.value.trim();
      if (!text) return;
      replyInput.value = "";
      this.sendAction({
        type: "reply_mark",
        tabId: this.effectiveTabId(),
        markId: mark.id,
        text,
      });
    });

    card.append(head, thread, replyForm);
    return card;
  }

  private buildThreadRow(
    authorName: string,
    accentHex: string,
    createdAtMs: number,
    text: string,
  ): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "collab-thread-row";

    const av = document.createElement("span");
    av.className = "collab-avatar";
    av.innerHTML = renderProceduralAvatarSvg(authorName, accentHex);

    const content = document.createElement("div");
    content.className = "collab-thread-content";
    const meta = document.createElement("div");
    meta.className = "collab-thread-meta";
    const nameEl = document.createElement("span");
    nameEl.className = "collab-thread-name";
    nameEl.textContent = authorName;
    const timeEl = document.createElement("span");
    timeEl.className = "collab-thread-time";
    timeEl.textContent = formatClockTime(createdAtMs);
    meta.append(nameEl, timeEl);

    const body = document.createElement("div");
    body.className = "collab-thread-body";
    body.textContent = text;
    content.append(meta, body);

    row.append(av, content);
    return row;
  }

  private buildVectorShapeElement(
    kind: "pen" | "highlighter" | "arrow" | "rect",
    color: string,
    strokeWidth: number,
    docPoints: ReadonlyArray<readonly [number, number]>,
    isPreview: boolean,
  ): { el: SVGElement; bounds: DocBounds } | null {
    if (docPoints.length < 2) return null;
    const bounds = computeVectorShapeBounds(kind, strokeWidth, docPoints);
    if (!bounds) return null;

    if (kind === "pen" || kind === "highlighter") {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", buildSmoothSvgPath(docPoints));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", color);
      path.setAttribute("stroke-width", String(strokeWidth));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      if (kind === "highlighter") {
        path.setAttribute("stroke-opacity", isPreview ? "0.34" : "0.38");
      } else if (isPreview) {
        path.setAttribute("stroke-opacity", "0.82");
      }
      return { el: path, bounds };
    }

    const [x1, y1] = docPoints[0];
    const [x2, y2] = docPoints[docPoints.length - 1];

    if (kind === "arrow") {
      const g = document.createElementNS(SVG_NS, "g");
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(Math.round(x1 * 10) / 10));
      line.setAttribute("y1", String(Math.round(y1 * 10) / 10));
      line.setAttribute("x2", String(Math.round(x2 * 10) / 10));
      line.setAttribute("y2", String(Math.round(y2 * 10) / 10));
      line.setAttribute("stroke", color);
      line.setAttribute("stroke-width", String(strokeWidth));
      line.setAttribute("stroke-linecap", "round");
      g.appendChild(line);

      const headD = buildArrowHeadPath(x1, y1, x2, y2, Math.max(12, strokeWidth * 3.4));
      if (headD) {
        const head = document.createElementNS(SVG_NS, "path");
        head.setAttribute("d", headD);
        head.setAttribute("fill", "none");
        head.setAttribute("stroke", color);
        head.setAttribute("stroke-width", String(strokeWidth));
        head.setAttribute("stroke-linecap", "round");
        head.setAttribute("stroke-linejoin", "round");
        g.appendChild(head);
      }
      if (isPreview) g.setAttribute("opacity", "0.82");
      return { el: g, bounds };
    }

    const rx = Math.min(x1, x2);
    const ry = Math.min(y1, y2);
    const rw = Math.abs(x2 - x1);
    const rh = Math.abs(y2 - y1);
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", String(Math.round(rx * 10) / 10));
    rect.setAttribute("y", String(Math.round(ry * 10) / 10));
    rect.setAttribute("width", String(Math.round(rw * 10) / 10));
    rect.setAttribute("height", String(Math.round(rh * 10) / 10));
    rect.setAttribute("rx", "6");
    rect.setAttribute("fill", color);
    rect.setAttribute("fill-opacity", "0.14");
    rect.setAttribute("stroke", color);
    rect.setAttribute("stroke-width", String(strokeWidth));
    if (isPreview) rect.setAttribute("stroke-dasharray", "6 4");
    return { el: rect, bounds };
  }

  private submitChatInput(): void {
    const text = this.chatInputEl.value.trim();
    if (!text) return;
    this.chatInputEl.value = "";
    this.noteLocalChatTyping(false);
    this.sendAction({
      type: "send_chat",
      tabId: this.effectiveTabId(),
      text,
    });
  }

  private noteLocalChatTyping(active: boolean): void {
    if (this.typingTimer !== null) {
      window.clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    if (active) {
      if (!this.typingSent) {
        this.typingSent = true;
        this.sendAction({ type: "chat_typing", tabId: this.effectiveTabId(), typing: true });
      }
      this.typingTimer = window.setTimeout(() => {
        this.typingTimer = null;
        if (this.typingSent) {
          this.typingSent = false;
          this.sendAction({ type: "chat_typing", tabId: this.effectiveTabId(), typing: false });
        }
      }, 2800);
    } else if (this.typingSent) {
      this.typingSent = false;
      this.sendAction({ type: "chat_typing", tabId: this.effectiveTabId(), typing: false });
    }
  }

  private renderChat(): void {
    const tabTitle = this.cb.getCurrentTabTitle() || this.cb.getCurrentUrl() || "Current tab";
    this.chatSubEl.textContent = tabTitle;

    const snap = this.currentTabSnapshot();
    const selfId = this.cb.getSelfPeerId();
    const wasAtBottom =
      this.chatListEl.scrollHeight - this.chatListEl.scrollTop - this.chatListEl.clientHeight < 48;

    this.chatListEl.replaceChildren();
    if (snap.chat.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tab-chat-empty";
      empty.textContent = "No messages in this tab yet. Say hi or drop a comment pin on the page!";
      this.chatListEl.appendChild(empty);
    } else {
      for (const msg of snap.chat) {
        const item = document.createElement("div");
        item.className = "tab-chat-msg";
        if (selfId !== 0 && msg.authorPeerId === selfId) {
          item.classList.add("mine");
        }
        const accentHex = argbToCssHex(msg.authorColor);
        const av = document.createElement("span");
        av.className = "collab-avatar";
        av.innerHTML = renderProceduralAvatarSvg(msg.authorName, accentHex);

        const bodyWrap = document.createElement("div");
        bodyWrap.className = "tab-chat-msg-body-wrap";

        const meta = document.createElement("div");
        meta.className = "tab-chat-msg-meta";
        const nameEl = document.createElement("span");
        nameEl.className = "tab-chat-msg-name";
        nameEl.style.color = accentHex;
        nameEl.textContent = msg.authorName;
        const timeEl = document.createElement("span");
        timeEl.className = "tab-chat-msg-time";
        timeEl.textContent = formatClockTime(msg.createdAtMs);
        meta.append(nameEl, timeEl);

        if (typeof msg.pinMarkId === "number") {
          const pinChip = document.createElement("button");
          pinChip.type = "button";
          pinChip.className = "tab-chat-pin-chip";
          pinChip.textContent = `Pin #${msg.pinNumber ?? ""}`;
          pinChip.title = "Jump to comment pin on page";
          const targetMarkId = msg.pinMarkId;
          pinChip.addEventListener("click", () => this.focusCommentPin(targetMarkId));
          meta.appendChild(pinChip);
        }

        const textEl = document.createElement("div");
        textEl.className = "tab-chat-msg-text";
        textEl.textContent = msg.text;

        bodyWrap.append(meta, textEl);
        item.append(av, bodyWrap);
        this.chatListEl.appendChild(item);
      }
    }

    const othersTyping = snap.typingPeers.filter((p) => p.peerId !== selfId);
    if (othersTyping.length > 0) {
      const names = othersTyping.map((p) => p.name).join(", ");
      this.chatTypingEl.textContent =
        othersTyping.length === 1 ? `${names} is typing…` : `${names} are typing…`;
      this.chatTypingEl.hidden = false;
    } else {
      this.chatTypingEl.hidden = true;
    }

    if (wasAtBottom) {
      this.chatListEl.scrollTop = this.chatListEl.scrollHeight;
    }
  }

  private focusCommentPin(markId: number): void {
    const snap = this.currentTabSnapshot();
    const mark = snap.marks.find((m) => m.id === markId);
    if (!mark || mark.points.length === 0) return;
    this.marksVisible = true;
    this.openPinId = mark.id;
    this.cb.scrollToDocY(Math.max(0, mark.points[0][1] - 180));
    this.syncDockUi();
    this.renderMarks();
  }
}
