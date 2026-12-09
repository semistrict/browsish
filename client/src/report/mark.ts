// Marking what looks wrong: the viewer drags a box or an ellipse over a frame of the report's
// replay (or its screenshot). The mark is kept in the recorded viewport's CSS pixels, the page's
// own coordinates, whatever size the dialog shows the frame at.

const SVG_NS = "http://www.w3.org/2000/svg";

/** A tap (a drag shorter than this, in screen px) marks a square this big around it, in CSS px. */
const TAP_SLOP_PX = 6;
const TAP_MARK_PX = 48;

export type MarkShape = "box" | "ellipse";

/** A rectangle in the recorded viewport's CSS pixels. */
export interface MarkRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What the viewer marked, as a report carries it (report.ts, docs/RECORDING.md). */
export interface ReportMark {
  /** The frame marked; null: the screenshot taken when Report was pressed. */
  frame: {
    /** Its index among the recording's display frames (replay.html `?frame=`). */
    drawIndex: number;
    /** When, in ms since the recording starts. */
    t: number;
    /** The scene it drew. */
    frameSeq: number;
  } | null;
  shape: MarkShape;
  rect: MarkRect;
  /** The viewport the rectangle lies in (CSS px). */
  viewport: { w: number; h: number };
}

/**
 * Parses a `shape:x,y,w,h` mark (replay.html's `?mark=`, as the Worker's `replayMarkParams`
 * in deploy/cloudflare/src/reports.ts writes it).
 */
export function parseMarkParam(value: string | null): { shape: MarkShape; rect: MarkRect } | null {
  const m = /^(box|ellipse):(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)$/.exec(value ?? "");
  if (!m) return null;
  const [x, y, w, h] = m.slice(2).map(Number);
  return { shape: m[1] as MarkShape, rect: { x, y, w, h } };
}

/** An SVG shape outlining `rect`, in a `viewBox` of the viewport's CSS px. */
function markOutline(shape: MarkShape, rect: MarkRect): SVGElement {
  const el = document.createElementNS(SVG_NS, shape === "ellipse" ? "ellipse" : "rect");
  if (shape === "ellipse") {
    el.setAttribute("cx", String(rect.x + rect.w / 2));
    el.setAttribute("cy", String(rect.y + rect.h / 2));
    el.setAttribute("rx", String(rect.w / 2));
    el.setAttribute("ry", String(rect.h / 2));
  } else {
    el.setAttribute("x", String(rect.x));
    el.setAttribute("y", String(rect.y));
    el.setAttribute("width", String(rect.w));
    el.setAttribute("height", String(rect.h));
    el.setAttribute("rx", "4");
  }
  el.setAttribute("class", "mark-outline");
  el.setAttribute("vector-effect", "non-scaling-stroke");
  return el;
}

/** An SVG that fills its container, its coordinates the viewport's CSS px. */
function markOverlay(viewport: { w: number; h: number }): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${viewport.w} ${viewport.h}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.classList.add("mark-layer");
  return svg;
}

/** Lets the viewer drag a mark over the element it covers. */
export class MarkLayer {
  readonly element: SVGSVGElement;
  private viewport: { w: number; h: number };
  private shapeValue: MarkShape = "box";
  private rectValue: MarkRect | null = null;
  private visible = true;
  private drag: { id: number; x0: number; y0: number; sx: number; sy: number } | null = null;
  private readonly on: { start(): void; change(rect: MarkRect | null): void };

  /** `on.start` follows a drag starting (the dialog pauses), `on.change` a mark made or cleared. */
  constructor(
    viewport: { w: number; h: number },
    on: { start(): void; change(rect: MarkRect | null): void },
  ) {
    this.on = on;
    this.viewport = viewport;
    this.element = markOverlay(viewport);
    this.element.classList.add("drawable");
    this.element.setAttribute("aria-label", "Drag to mark what looks wrong");
    this.element.addEventListener("pointerdown", (ev) => this.down(ev));
    this.element.addEventListener("pointermove", (ev) => this.move(ev));
    this.element.addEventListener("pointerup", (ev) => this.up(ev));
    this.element.addEventListener("pointercancel", () => {
      this.drag = null;
    });
  }

  get shape(): MarkShape {
    return this.shapeValue;
  }

  get rect(): MarkRect | null {
    return this.rectValue;
  }

  setViewport(viewport: { w: number; h: number }): void {
    this.viewport = viewport;
    this.element.setAttribute("viewBox", `0 0 ${viewport.w} ${viewport.h}`);
    this.clear();
  }

  /** Shows `rect` as the mark, as if dragged. */
  show(rect: MarkRect): void {
    this.rectValue = { ...rect };
    this.visible = true;
    this.render();
  }

  setShape(shape: MarkShape): void {
    this.shapeValue = shape;
    this.render();
  }

  /** Shows or hides the mark (it belongs to one frame). */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.render();
  }

  clear(): void {
    this.rectValue = null;
    this.drag = null;
    this.render();
    this.on.change(null);
  }

  /** Screen point to viewport CSS px, clamped to the viewport. */
  private toViewport(ev: PointerEvent): { x: number; y: number } {
    const box = this.element.getBoundingClientRect();
    const x = ((ev.clientX - box.left) / Math.max(1, box.width)) * this.viewport.w;
    const y = ((ev.clientY - box.top) / Math.max(1, box.height)) * this.viewport.h;
    return {
      x: Math.max(0, Math.min(this.viewport.w, x)),
      y: Math.max(0, Math.min(this.viewport.h, y)),
    };
  }

  private down(ev: PointerEvent): void {
    if (ev.button !== 0 || this.drag) return;
    ev.preventDefault();
    this.element.setPointerCapture(ev.pointerId);
    const p = this.toViewport(ev);
    this.drag = { id: ev.pointerId, x0: p.x, y0: p.y, sx: ev.clientX, sy: ev.clientY };
    this.on.start();
  }

  private move(ev: PointerEvent): void {
    const drag = this.drag;
    if (!drag || ev.pointerId !== drag.id) return;
    if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < TAP_SLOP_PX) return;
    const p = this.toViewport(ev);
    this.rectValue = {
      x: Math.min(drag.x0, p.x),
      y: Math.min(drag.y0, p.y),
      w: Math.abs(p.x - drag.x0),
      h: Math.abs(p.y - drag.y0),
    };
    this.visible = true;
    this.render();
  }

  private up(ev: PointerEvent): void {
    const drag = this.drag;
    if (!drag || ev.pointerId !== drag.id) return;
    this.drag = null;
    if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < TAP_SLOP_PX) {
      // A tap marks a spot.
      const half = TAP_MARK_PX / 2;
      const x = Math.max(0, Math.min(this.viewport.w - TAP_MARK_PX, drag.x0 - half));
      const y = Math.max(0, Math.min(this.viewport.h - TAP_MARK_PX, drag.y0 - half));
      this.rectValue = { x, y, w: Math.min(TAP_MARK_PX, this.viewport.w), h: Math.min(TAP_MARK_PX, this.viewport.h) };
    }
    this.visible = true;
    this.render();
    this.on.change(this.rectValue);
  }

  private render(): void {
    this.element.replaceChildren();
    if (this.rectValue && this.visible) {
      this.element.append(markOutline(this.shapeValue, this.rectValue));
    }
  }
}
