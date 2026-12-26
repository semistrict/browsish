// The replay viewer (replay.html): loads a flight recording (a file, a dropped file, or
// `?src=<url>`), runs it through a fresh render core, and steps or plays it frame by frame.
// `?frame=N` opens on display frame N and `?mark=shape:x,y,w,h` outlines the region a problem
// report marked there (report/mark.ts); dragging over the frame marks another. For the marked
// region it lists what painted it: the scene's layers and their drawing operations.
// `?chromium=<url>` (a report's chromium.brf) shows Chromium's own frame of the moment the
// replayed frame shows.
// `window.__browsishReplay` drives it from scripts and agents (see docs/RECORDING.md).

import type { Rect } from "../bvs/types";
import { decodeRecording, gunzipIfNeeded, type Recording } from "../recorder/recording";
import type { LayerPainters } from "../renderer/paint_probe";
import { MarkLayer, parseMarkParam, type MarkRect } from "../report/mark";
import { chromiumFrameFor, decodeChromiumFrames, type ChromiumFrame, type ChromiumFrames } from "./chromium_frames";
import { RemoteSession } from "../renderer/session";
import type { RemoteViewEvent } from "../renderer/worker-protocol";
import { describeEntry } from "./describe";
import { Replayer } from "./replayer";
import { Timeline } from "./timeline";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const surface = $<HTMLCanvasElement>("surface");
const timelineCanvas = $<HTMLCanvasElement>("timeline");
const fileInput = $<HTMLInputElement>("file");
const metaEl = $("meta");
const pageEl = $("page");
const positionEl = $("position");
const entriesEl = $("entries");
const divergencesEl = $("divergences");
const emptyEl = $("empty");
const playBtn = $<HTMLButtonElement>("play");
const speedSel = $<HTMLSelectElement>("speed");
const stageEl = $("stage");
const paintersEl = $("painters");
const chromiumBox = $("chromium");
const chromiumImg = $<HTMLImageElement>("chromium-frame");
const chromiumCaption = $("chromium-caption");

const query = new URLSearchParams(location.search);
/** The frame a report marked, and where. */
const reportMark = parseMarkParam(query.get("mark"));
const markedFrame = query.has("frame") ? Number(query.get("frame")) : null;
/** The region looked into: the report's, or one dragged over the frame. */
let probeRect: MarkRect | null = reportMark?.rect ?? null;
const marks = new MarkLayer({ w: 1, h: 1 }, {
  start: () => stop(),
  change: (rect) => {
    probeRect = rect;
    showPainters();
  },
});
stageEl.append(marks.element);

let replayer: Replayer | null = null;
let timeline: Timeline | null = null;
let playing = false;
/** Serializes seeks: each waits for the one before it. */
let seeking: Promise<void> = Promise.resolve();

function onCoreEvent(event: RemoteViewEvent): void {
  if (event.type === "pageMeta") pageEl.textContent = `${event.title || "(untitled)"} — ${event.url}`;
}

async function load(bytes: Uint8Array): Promise<Recording> {
  const recording = decodeRecording(await gunzipIfNeeded(bytes));
  stop();
  replayer?.dispose();
  const { meta } = recording;
  replayer = await Replayer.open(recording, (host) =>
    RemoteSession.replaying(
      surface,
      host,
      { nativeImageDecode: meta.nativeImageDecode, forceSoftware: meta.forceSoftware },
      onCoreEvent,
    ),
  );
  timeline = new Timeline(timelineCanvas, recording, (t) => void seekTime(t));
  emptyEl.hidden = true;
  const { keyframe, log } = recording;
  marks.setViewport(keyframe.state.viewport);
  if (reportMark) {
    marks.setShape(reportMark.shape);
    marks.show(reportMark.rect);
    probeRect = reportMark.rect;
  }
  const spanMs = log.length > 0 ? log[log.length - 1].t - keyframe.t : 0;
  const vp = keyframe.state.viewport;
  metaEl.textContent =
    `${(spanMs / 1000).toFixed(1)} s · ${replayer.draws.length} frames · ` +
    `${vp.w}×${vp.h} @${vp.dpr}x · ${meta.backend} ${meta.mode} · ` +
    `exported ${new Date(meta.exportedAtMs).toLocaleString()}`;
  if (!keyframe.settled) {
    metaEl.textContent += " · started while the page was still loading: its first frames may differ";
  }
  metaEl.title = meta.userAgent;
  await seekDraw(markedFrame !== null && Number.isFinite(markedFrame) ? markedFrame : 0);
  return recording;
}

function seekDraw(n: number): Promise<void> {
  seeking = seeking.then(async () => {
    if (!replayer) return;
    await replayer.seekDraw(n);
    render();
  });
  return seeking;
}

function seekTime(t: number): Promise<void> {
  if (!replayer) return Promise.resolve();
  const { draws, log } = replayer;
  let best = 0;
  for (let i = 0; i < draws.length; i++) {
    if (log[draws[i]].t <= t) best = i;
    else break;
  }
  stop();
  return seekDraw(best);
}

function render(): void {
  if (!replayer || !timeline) return;
  const { log, draws } = replayer;
  const n = replayer.drawIndex;
  const drawEntry = draws[n] ?? -1;
  const t = drawEntry >= 0 ? log[drawEntry].t : replayer.recording.keyframe.t;
  const t0 = replayer.recording.keyframe.t;
  positionEl.textContent = `frame ${n + 1} / ${draws.length} · +${(t - t0).toFixed(1)} ms`;
  timeline.setPlayhead(t);
  timeline.setDivergences(replayer.getDivergences().map((d) => d.entry));

  // What led up to this frame: the entries since the previous one.
  const from = n > 0 ? draws[n - 1] + 1 : 0;
  const to = drawEntry >= 0 ? drawEntry : -1;
  const rows: string[] = [];
  for (let i = from; i <= to; i++) {
    const e = log[i];
    const rel = `+${(e.t - t0).toFixed(1)}`.padStart(9);
    const budgets = e.budgets?.length ? ` [compiled ${e.budgets.join(", ")}]` : "";
    rows.push(`${rel}  ${describeEntry(e)}${budgets}`);
  }
  entriesEl.textContent = rows.join("\n") || "(nothing)";

  const divergences = replayer.getDivergences();
  divergencesEl.textContent =
    divergences.length === 0
      ? "Replay matches the recording so far."
      : divergences
          .map((d) => `+${(log[d.entry].t - t0).toFixed(1)} ms: ${d.what}`)
          .join("\n");
  divergencesEl.classList.toggle("bad", divergences.length > 0);
  placeMarks();
  showPainters();
  showChromium();
}

/** Lays the mark layer over the frame as drawn. */
function placeMarks(): void {
  const s = surface.getBoundingClientRect();
  const st = stageEl.getBoundingClientRect();
  Object.assign(marks.element.style, {
    left: `${s.left - st.left}px`,
    top: `${s.top - st.top}px`,
    width: `${s.width}px`,
    height: `${s.height}px`,
  });
}

/** Chromium's frames of the report, when `?chromium=` gave them. */
let chromium: ChromiumFrames | null = null;
let chromiumShown: ChromiumFrame | null = null;
let chromiumUrl: string | null = null;

/** Chromium's frame of the scene the replay shows. */
function showChromium(): void {
  chromiumBox.hidden = !chromium;
  if (!chromium || !replayer) return;
  const { log, draws } = replayer;
  // The scene on screen: the latest display frame up to here that drew one.
  let seq: number | null = null;
  for (let n = replayer.drawIndex; n >= 0 && seq === null; n--) {
    const e = log[draws[n]];
    if (e.kind === "draw" && e.print) seq = e.print.frameSeq;
  }
  const frame = seq === null ? null : chromiumFrameFor(chromium.frames, seq);
  if (!frame) {
    chromiumCaption.textContent = "Chromium kept no frame of this moment.";
    chromiumImg.hidden = true;
    return;
  }
  const fromPress = ((frame.atMs - chromium.pressedAtMs) / 1000).toFixed(1);
  chromiumCaption.textContent =
    `Chromium's frame of scene ${frame.sceneSeq} (this frame shows scene ${seq}), ` +
    `${fromPress.startsWith("-") ? fromPress : `+${fromPress}`} s from the press.`;
  if (frame === chromiumShown) return;
  chromiumShown = frame;
  if (chromiumUrl) URL.revokeObjectURL(chromiumUrl);
  chromiumUrl = URL.createObjectURL(frame.jpeg);
  chromiumImg.src = chromiumUrl;
  chromiumImg.hidden = false;
}

function asRect(m: MarkRect): Rect {
  return [m.x, m.y, m.x + m.w, m.y + m.h];
}

/** What painted the region looked into, in the frame shown. */
function painters(): LayerPainters[] | null {
  return replayer && probeRect ? replayer.paintersIn(asRect(probeRect)) : null;
}

/** The last answer, by frame and region: working it out draws every layer again. */
let paintersShown = "";

function showPainters(): void {
  if (!replayer || !probeRect) {
    paintersEl.textContent = "Drag over the frame to see what painted a region.";
    paintersShown = "";
    return;
  }
  const n = replayer.drawIndex;
  const key = `${n}|${probeRect.x},${probeRect.y},${probeRect.w},${probeRect.h}`;
  if (key === paintersShown) return;
  if (playing) {
    paintersEl.textContent = "Pause to see what painted the region.";
    paintersShown = "";
    return;
  }
  paintersShown = key;
  const note =
    reportMark && markedFrame !== null && probeRect === reportMark.rect && n !== markedFrame
      ? `(The report marked frame ${markedFrame + 1}; this is frame ${n + 1}.)\n`
      : "";
  const found = painters() ?? [];
  if (found.length === 0) {
    paintersEl.textContent = `${note}Nothing in the scene paints there: what shows is the page's background.`;
    return;
  }
  const lines: string[] = [];
  for (const p of found) {
    const what = p.payload === "DisplayList" ? `display list ${p.id}` : p.payload === "ExternalTexture" ? `surface ${p.id}` : "solid color";
    lines.push(`layer ${p.layer}: ${what}`);
    if (p.ops === null) {
      if (p.payload === "DisplayList") lines.push("  (operations not kept)");
      continue;
    }
    for (const op of p.ops) {
      const b = op.bounds ? ` [${op.bounds.map((v) => Math.round(v)).join(", ")}]` : "";
      lines.push(`  #${op.index} ${op.what}${b}`);
    }
    if (p.untested > 0) lines.push(`  (${p.untested} more operations reach it, not tested)`);
  }
  paintersEl.textContent = note + lines.join("\n");
}

function stop(): void {
  playing = false;
  playBtn.textContent = "▶";
  showPainters();
}

async function play(): Promise<void> {
  if (!replayer) return;
  playing = true;
  playBtn.textContent = "⏸";
  while (playing && replayer) {
    const n = replayer.drawIndex;
    if (n + 1 >= replayer.draws.length) break;
    const { log, draws } = replayer;
    const gap = log[draws[n + 1]].t - (n >= 0 ? log[draws[n]].t : log[draws[0]].t);
    const started = performance.now();
    await seekDraw(n + 1);
    const wait = gap / Number(speedSel.value) - (performance.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  stop();
}

playBtn.addEventListener("click", () => (playing ? stop() : void play()));
$("first").addEventListener("click", () => {
  stop();
  void seekDraw(0);
});
$("prev").addEventListener("click", () => {
  stop();
  if (replayer) void seekDraw(Math.max(0, replayer.drawIndex - 1));
});
$("next").addEventListener("click", () => {
  stop();
  if (replayer) void seekDraw(replayer.drawIndex + 1);
});
document.addEventListener("keydown", (ev) => {
  if (!replayer || ev.target instanceof HTMLInputElement) return;
  if (ev.key === "ArrowRight") void seekDraw(replayer.drawIndex + 1);
  else if (ev.key === "ArrowLeft") void seekDraw(Math.max(0, replayer.drawIndex - 1));
  else if (ev.key === " ") playing ? stop() : void play();
  else return;
  ev.preventDefault();
});
window.addEventListener("resize", () => {
  timeline?.draw();
  placeMarks();
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (file) await load(new Uint8Array(await file.arrayBuffer())).catch(showError);
});
document.addEventListener("dragover", (ev) => ev.preventDefault());
document.addEventListener("drop", async (ev) => {
  ev.preventDefault();
  const file = ev.dataTransfer?.files[0];
  if (file) await load(new Uint8Array(await file.arrayBuffer())).catch(showError);
});

function showError(err: unknown): void {
  emptyEl.hidden = false;
  emptyEl.textContent = `Could not load the recording: ${err instanceof Error ? err.message : String(err)}`;
}

async function fetchRecording(src: string): Promise<Uint8Array> {
  const res = await fetch(src, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} fetching ${src}`);
  return new Uint8Array(await res.arrayBuffer());
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** For scripts and agents: load a recording, step it, take PNGs, check it replays exactly. */
(window as unknown as Record<string, unknown>).__browsishReplay = {
  load: async (src: string) => {
    const recording = await load(await fetchRecording(src));
    const { log, keyframe } = recording;
    return {
      frames: replayer?.draws.length ?? 0,
      entries: log.length,
      durationMs: log.length > 0 ? log[log.length - 1].t - keyframe.t : 0,
      /** False: its first frames may differ from what was recorded (docs/RECORDING.md). */
      settled: keyframe.settled,
    };
  },
  /** Every display frame as recorded: when, and what it drew (null: nothing). */
  frames: () => {
    if (!replayer) return [];
    const t0 = replayer.recording.keyframe.t;
    return replayer.draws.map((i, index) => {
      const entry = replayer!.log[i];
      return { index, t: entry.t - t0, drew: entry.kind === "draw" ? entry.print : null };
    });
  },
  seekFrame: async (n: number) => {
    stop();
    await seekDraw(n);
    return replayer?.drawIndex ?? -1;
  },
  /** The current frame: what the recording says it drew, and a PNG of what the replay drew. */
  frame: () => {
    if (!replayer) return null;
    const n = replayer.drawIndex;
    const entry = replayer.log[replayer.draws[n]];
    const png = replayer.snapshotPng();
    return {
      index: n,
      t: entry ? entry.t - replayer.recording.keyframe.t : 0,
      recorded: entry?.kind === "draw" ? entry.print : null,
      pngBase64: png ? toBase64(png) : "",
    };
  },
  /** The region looked into (the report's mark, or one dragged), in CSS px of the view. */
  mark: () => probeRect,
  /** What paints `rect` ([l, t, r, b], CSS px) or the marked region, in the frame shown. */
  painters: (rect?: Rect) =>
    replayer ? (rect ? replayer.paintersIn(rect) : painters()) : null,
  /** Chromium's frame shown for the current one (`?chromium=`): its scene and time. */
  chromium: () =>
    chromiumShown ? { sceneSeq: chromiumShown.sceneSeq, atMs: chromiumShown.atMs, width: chromiumShown.width } : null,
  /** Replays the whole recording and lists where it differs from what was recorded. */
  verify: async () => {
    if (!replayer) return null;
    stop();
    await seekDraw(0);
    await seekDraw(replayer.draws.length - 1);
    return replayer.getDivergences().map((d) => ({
      t: replayer!.log[d.entry].t - replayer!.recording.keyframe.t,
      what: d.what,
    }));
  },
};
const chromiumSrc = query.get("chromium");
if (chromiumSrc) {
  fetchRecording(chromiumSrc)
    .then((bytes) => {
      chromium = decodeChromiumFrames(bytes);
      showChromium();
    })
    .catch((err) => {
      chromiumBox.hidden = false;
      chromiumCaption.textContent = `Could not load Chromium's frames: ${err instanceof Error ? err.message : String(err)}`;
    });
}
const src = query.get("src");
if (src) {
  emptyEl.textContent = "Loading recording…";
  fetchRecording(src).then(load).catch(showError);
}
