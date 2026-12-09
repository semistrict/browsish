// The replay viewer's timeline: one lane per kind of log entry over the recording's time, the
// document's recorded scroll position as a curve (motion bugs show up as kinks and steps), the
// replay's divergences, and a playhead. Clicking it seeks.

import type { LogEntry, Recording } from "../recorder/recording";
import { serverMessageType } from "./describe";

const LANES = ["frames", "server", "input", "async"] as const;
const LANE_H = 14;
const LABEL_W = 56;
const CURVE_H = 72;
const PAD = 6;

const COLORS = {
  label: "#64748b",
  grid: "#1e293b",
  drawn: "#38bdf8",
  idle: "#334155",
  input: "#e2e8f0",
  link: "#f59e0b",
  async: "#2dd4bf",
  curve: "#a78bfa",
  divergence: "#f43f5e",
  playhead: "#f8fafc",
};

/** Server frame colors by message type. */
function serverColor(type: number): string {
  switch (type) {
    case 0x06:
      return "#38bdf8"; // SceneFrame
    case 0x04:
      return "#a78bfa"; // DefineDisplayList
    case 0x03:
    case 0x02:
      return "#f59e0b"; // images, fonts
    case 0x0b:
    case 0x14:
    case 0x15:
      return "#22c55e"; // video and textures
    case 0x05:
      return "#f43f5e"; // evictions
    default:
      return "#64748b";
  }
}

export class Timeline {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly t0: number;
  private readonly t1: number;
  private playheadT: number;
  private divergentTimes: number[] = [];

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly recording: Recording,
    onSeek: (t: number) => void,
  ) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    const log = recording.log;
    this.t0 = recording.keyframe.t;
    this.t1 = Math.max(this.t0 + 1, log.length > 0 ? log[log.length - 1].t : this.t0 + 1);
    this.playheadT = this.t0;
    let dragging = false;
    const seekAt = (ev: PointerEvent) => onSeek(this.timeAt(ev.offsetX));
    canvas.addEventListener("pointerdown", (ev) => {
      dragging = true;
      canvas.setPointerCapture(ev.pointerId);
      seekAt(ev);
    });
    canvas.addEventListener("pointermove", (ev) => {
      if (dragging) seekAt(ev);
    });
    canvas.addEventListener("pointerup", () => {
      dragging = false;
    });
  }

  get height(): number {
    return PAD * 2 + LANES.length * LANE_H + CURVE_H;
  }

  setPlayhead(t: number): void {
    this.playheadT = t;
    this.draw();
  }

  setDivergences(entries: readonly number[]): void {
    this.divergentTimes = entries.map((i) => this.recording.log[i]?.t ?? this.t0);
    this.draw();
  }

  draw(): void {
    const { canvas, ctx } = this;
    const dpr = globalThis.devicePixelRatio || 1;
    const cssW = canvas.clientWidth;
    const cssH = this.height;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.height = `${cssH}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";

    LANES.forEach((lane, i) => {
      const y = PAD + i * LANE_H;
      ctx.fillStyle = COLORS.label;
      ctx.fillText(lane, 4, y + LANE_H / 2);
      ctx.fillStyle = COLORS.grid;
      ctx.fillRect(LABEL_W, y + LANE_H - 1, cssW - LABEL_W, 1);
    });

    for (const entry of this.recording.log) {
      const x = this.xAt(entry.t);
      const [lane, color] = this.markFor(entry);
      ctx.fillStyle = color;
      ctx.fillRect(x, PAD + lane * LANE_H + 2, 1, LANE_H - 4);
    }

    this.drawScrollCurve(cssW);

    ctx.fillStyle = COLORS.divergence;
    for (const t of this.divergentTimes) ctx.fillRect(this.xAt(t), 0, 1, cssH);

    ctx.fillStyle = COLORS.playhead;
    ctx.fillRect(this.xAt(this.playheadT) - 0.5, 0, 2, cssH);
  }

  private markFor(entry: LogEntry): [number, string] {
    switch (entry.kind) {
      case "draw":
        return [0, entry.print ? COLORS.drawn : COLORS.idle];
      case "async":
        return [3, COLORS.async];
      case "input":
        if (entry.input.kind === "server") return [1, serverColor(serverMessageType(entry.input.frame))];
        return [2, entry.input.kind === "link" ? COLORS.link : COLORS.input];
    }
  }

  private drawScrollCurve(cssW: number): void {
    const points = this.recording.log.flatMap((e) =>
      // Where the viewer looked: the document's scroll plus the multiplayer camera.
      e.kind === "draw" && e.print ? [{ t: e.t, y: e.print.scrollY + e.print.cameraY }] : [],
    );
    const top = PAD + LANES.length * LANE_H + 4;
    const h = CURVE_H - 8;
    const { ctx } = this;
    ctx.fillStyle = COLORS.label;
    ctx.fillText("scrollY", 4, top + h / 2);
    if (points.length === 0) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) {
      lo = Math.min(lo, p.y);
      hi = Math.max(hi, p.y);
    }
    const span = Math.max(1, hi - lo);
    ctx.fillText(`${Math.round(hi)}`, cssW - 40, top + 5);
    ctx.fillText(`${Math.round(lo)}`, cssW - 40, top + h - 5);
    ctx.strokeStyle = COLORS.curve;
    ctx.lineWidth = 1;
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = this.xAt(p.t);
      const y = top + h - ((p.y - lo) / span) * h;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = COLORS.curve;
    for (const p of points) {
      ctx.fillRect(this.xAt(p.t) - 1, top + h - ((p.y - lo) / span) * h - 1, 2, 2);
    }
  }

  private xAt(t: number): number {
    const w = this.canvas.clientWidth - LABEL_W - PAD;
    return LABEL_W + ((t - this.t0) / (this.t1 - this.t0)) * w;
  }

  private timeAt(x: number): number {
    const w = this.canvas.clientWidth - LABEL_W - PAD;
    return this.t0 + ((x - LABEL_W) / w) * (this.t1 - this.t0);
  }
}
