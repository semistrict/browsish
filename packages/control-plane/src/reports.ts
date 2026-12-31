// Problem reports: what a viewer sends with "Report a problem" (client/src/report/report.ts),
// the browser's own side added here, kept in object storage (R2 / GCS) for admins to read
// (reports_admin.ts and the admin MCP tools).
//
// Bucket layout:
//   reports/<id>/report.json         StoredReport
//   reports/<id>/<file>              the files in REPORT_FILES that the report has
//   reports-index/<id>               empty; customMetadata is the report's ReportSummary,
//                                    with a random lookup id for the resolution overlay
//   reports/resolved/<random>       encrypted resolution, present only while resolved

import type { ObjectBody, ObjectStore } from "./object_store.ts";

export const REPORT_FILES = {
  "screenshot.png": { contentType: "image/png", from: "viewer" },
  "recording.brec.gz": { contentType: "application/gzip", from: "viewer" },
  "marked.png": { contentType: "image/png", from: "viewer" },
  "reference.png": { contentType: "image/png", from: "browser" },
  /** Chromium's own frames around the press (chromium_frames.ts). */
  "chromium.brf": { contentType: "application/octet-stream", from: "browser" },
  "page.mhtml": { contentType: "multipart/related", from: "browser" },
} as const;
export type ReportFileName = keyof typeof REPORT_FILES;

export function isReportFileName(name: string): name is ReportFileName {
  return Object.hasOwn(REPORT_FILES, name);
}

/** The files a viewer uploads, by their form field. */
const VIEWER_FILE_FIELDS = {
  screenshot: "screenshot.png",
  recording: "recording.brec.gz",
  marked: "marked.png",
} as const;
export type ViewerFileName = (typeof VIEWER_FILE_FIELDS)[keyof typeof VIEWER_FILE_FIELDS];

/**
 * The frame and region the viewer marked as wrong in the replay of their recording
 * (client/src/report/mark.ts): a rectangle in the CSS pixels of the recorded viewport, on the
 * recording's display frame `frame.drawIndex` (marked.png), or on screenshot.png when `frame`
 * is null.
 */
export interface ReportMark {
  frame: { drawIndex: number; t: number; frameSeq: number } | null;
  shape: "box" | "ellipse";
  rect: { x: number; y: number; w: number; h: number };
  viewport: { w: number; h: number };
}

const MAX_VIEWPORT_PX = 100_000;

/**
 * The replay viewer's query for a mark (client/replay.html): `frame`, the display frame to open
 * on, and `mark`, `shape:x,y,w,h` to outline (client/src/report/mark.ts `parseMarkParam` reads it).
 */
export function replayMarkParams(mark: ReportMark | null | undefined): Record<string, string> {
  if (!mark?.frame) return {};
  const r = (n: number) => Math.round(n * 10) / 10;
  const { x, y, w, h } = mark.rect;
  return { frame: String(mark.frame.drawIndex), mark: `${mark.shape}:${r(x)},${r(y)},${r(w)},${r(h)}` };
}

/** A viewer's mark, checked: numbers in range, or null. */
export function parseReportMark(raw: unknown): ReportMark | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null;
  const vp = m.viewport as Record<string, unknown> | undefined;
  const w = num(vp?.w, 1, MAX_VIEWPORT_PX);
  const h = num(vp?.h, 1, MAX_VIEWPORT_PX);
  if (w === null || h === null) return null;
  const r = m.rect as Record<string, unknown> | undefined;
  const rect = { x: num(r?.x, 0, w), y: num(r?.y, 0, h), w: num(r?.w, 0, w), h: num(r?.h, 0, h) };
  if (rect.x === null || rect.y === null || rect.w === null || rect.h === null) return null;
  const shape = m.shape === "ellipse" ? "ellipse" : m.shape === "box" ? "box" : null;
  if (!shape) return null;
  let frame: ReportMark["frame"] = null;
  if (m.frame !== null) {
    const f = m.frame as Record<string, unknown> | undefined;
    const drawIndex = num(f?.drawIndex, 0, 1e7);
    const t = num(f?.t, 0, 1e7);
    const frameSeq = num(f?.frameSeq, 0, Number.MAX_SAFE_INTEGER);
    if (drawIndex === null || t === null || frameSeq === null || !Number.isInteger(drawIndex)) return null;
    frame = { drawIndex, t, frameSeq };
  }
  return {
    frame,
    shape,
    rect: rect as ReportMark["rect"],
    viewport: { w, h },
  };
}

/** The largest upload taken: a recording of a busy page runs to tens of MB (64 MB at most). */
export const MAX_REPORT_UPLOAD_BYTES = 80 * 1024 * 1024;
const MAX_REPORT_JSON_BYTES = 1024 * 1024;
const MAX_NOTE_CHARS = 10_000;
/** Reports a browser may send per hour. */
export const REPORTS_PER_HOUR = 10;
/** Report dialogs a browser's viewers may open per hour (each freezes Chromium's frames). */
export const FREEZES_PER_HOUR = 30;

export type ReportStatus = "open" | "resolved";

/** What the viewer sent as `report` (client/src/report/report.ts ReportBody), checked. */
export interface ViewerReport {
  note: string;
  capturedAt: string;
  includeVisuals: boolean;
  includePage: boolean;
  context: Record<string, unknown>;
  errors: unknown[];
  recordingUnavailable: string | null;
  /** What the viewer marked; absent in reports from before marks. */
  mark?: ReportMark | null;
  /**
   * The freeze of Chromium's frames the viewer's press started (`POST api/reports/freeze`),
   * which the browser's side fetches; absent in reports from before it.
   */
  chromiumFreeze?: string | null;
}

const FREEZE_ID_RE = /^[0-9a-f]{1,16}-[0-9a-f]{1,16}$/;

/** A freeze id as the browser minted it, or null. */
export function parseFreezeId(raw: unknown): string | null {
  return typeof raw === "string" && FREEZE_ID_RE.test(raw) ? raw : null;
}

/** The browser's side of a report, as the Durable Object saw it. */
export interface BrowserSide {
  running: boolean;
  activeImageRef: string | null;
  currentImageRef: string | null;
  bootStage: string | null;
  tabs: unknown[];
  /** Why a file the report asked for is missing. */
  missing: Partial<Record<ReportFileName, string>>;
}

export interface StoredReport {
  /** Older submissions cannot be updated without rewriting their manifest. */
  readOnly?: boolean;
  id: string;
  reference: string;
  createdAt: string;
  status: ReportStatus;
  resolution: { note: string; by: string; at: string } | null;
  instance: { instanceId: string; mode: "r" | "rw"; tabLink: boolean };
  owner: string | null;
  /** The signed-in account that sent it; null when the viewer was not signed in. */
  reporter: string | null;
  viewer: ViewerReport;
  browser: BrowserSide;
  files: Partial<Record<ReportFileName, { bytes: number }>>;
}

/** One line of the report list (an index object's customMetadata: strings only). */
export interface ReportSummary {
  id: string;
  reference: string;
  createdAt: string;
  status: ReportStatus;
  note: string;
  url: string;
  owner: string;
  files: string;
}

/** Where a report keeps file `name` (or its report.json). */
export const reportFileKey = (id: string, name: string) => `reports/${id}/${name}`;
const indexKey = (id: string) => `reports-index/${id}`;

const RESOLVED = "reports/resolved/";
const COUNTDOWN_EPOCH = 32503680000000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// The server mints the id at intake. Unlike object timestamps it survives updates,
// and file downloads can enforce the same deadline without fetching the manifest.
export function reportExpiresAt(id: string): number {
  return COUNTDOWN_EPOCH - parseInt(id.slice(0, 9), 36) + RETENTION_MS;
}

export function isActiveReport(id: string): boolean {
  return isReportId(id) && Date.now() < reportExpiresAt(id);
}

const ID_RE = /^[0-9a-z]{13}$/;
export function isReportId(id: string): boolean {
  return ID_RE.test(id);
}

/**
 * A new report id: the time counted down from the year 3000 (base 36, so lexical order is
 * newest first), then four random characters.
 */
export function newReportId(nowMs: number, random: () => number = Math.random): string {
  const countdown = (COUNTDOWN_EPOCH - nowMs).toString(36).padStart(9, "0");
  let tail = "";
  for (let i = 0; i < 4; i++) tail += Math.floor(random() * 36).toString(36);
  return countdown + tail;
}

/** What the viewer is told to quote: "R-" and the id. */
export function reportReference(id: string): string {
  return `R-${id.toUpperCase()}`;
}

/** The report id a reference or id names, or null. */
export function parseReportRef(ref: string): string | null {
  const id = ref.trim().replace(/^R-/i, "").toLowerCase();
  return isReportId(id) ? id : null;
}

/** Admits a report within the hourly limit; `sent` are earlier reports' times (ms). */
export function admitReport(
  sent: number[],
  nowMs: number,
  perHour = REPORTS_PER_HOUR,
): { ok: boolean; sent: number[] } {
  const recent = sent.filter((t) => nowMs - t < 3_600_000);
  if (recent.length >= perHour) return { ok: false, sent: recent };
  return { ok: true, sent: [...recent, nowMs] };
}

export class ReportUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** The viewer's report and files from a `POST api/reports` body. */
export async function parseReportUpload(request: Request): Promise<{
  viewer: ViewerReport;
  files: Partial<Record<ViewerFileName, Blob>>;
}> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_REPORT_UPLOAD_BYTES) {
    throw new ReportUploadError("The report is too large", 413);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new ReportUploadError("Expected multipart/form-data", 400);
  }
  const json = form.get("report");
  if (!(json instanceof File) && typeof json !== "string") {
    throw new ReportUploadError("Missing the report part", 400);
  }
  const text = typeof json === "string" ? json : await json.text();
  if (text.length > MAX_REPORT_JSON_BYTES) throw new ReportUploadError("The report is too large", 413);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ReportUploadError("The report is not JSON", 400);
  }
  const viewer: ViewerReport = {
    note: typeof raw.note === "string" ? raw.note.slice(0, MAX_NOTE_CHARS) : "",
    capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt.slice(0, 40) : "",
    includeVisuals: raw.includeVisuals === true,
    includePage: raw.includeVisuals === true && raw.includePage === true,
    context: raw.context && typeof raw.context === "object" ? (raw.context as Record<string, unknown>) : {},
    errors: Array.isArray(raw.errors) ? raw.errors.slice(-500) : [],
    recordingUnavailable:
      typeof raw.recordingUnavailable === "string" ? raw.recordingUnavailable.slice(0, 500) : null,
    mark: raw.includeVisuals === true ? parseReportMark(raw.mark) : null,
    chromiumFreeze: raw.includeVisuals === true ? parseFreezeId(raw.chromiumFreeze) : null,
  };
  const files: Partial<Record<ViewerFileName, Blob>> = {};
  if (viewer.includeVisuals) {
    for (const [field, name] of Object.entries(VIEWER_FILE_FIELDS) as [string, ViewerFileName][]) {
      // A marked frame only comes with a mark on one.
      if (name === "marked.png" && !viewer.mark?.frame) continue;
      const part = form.get(field);
      if (part instanceof File) files[name] = part;
    }
  }
  return { viewer, files };
}

/** The page the viewer showed, from its context, for the report list. */
export function reportedUrl(viewer: ViewerReport): string {
  const state = viewer.context.viewer as { url?: unknown } | undefined;
  return typeof state?.url === "string" ? state.url : "";
}

/** The tab the viewer showed, if it said. */
export function reportedTabId(viewer: ViewerReport): number | null {
  const state = viewer.context.viewer as { activeTabId?: unknown } | undefined;
  const id = state?.activeTabId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/** R2 keeps at most 2 KB of custom metadata per object; the note and page share what is left. */
const SUMMARY_TEXT_BYTES = 1200;

/** `text` cut to at most `bytes` bytes of UTF-8, at a character boundary. */
export function clipUtf8(text: string, bytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, bytes)).replace(/\uFFFD$/, "");
}

function summarize(report: StoredReport): ReportSummary {
  return {
    id: report.id,
    reference: report.reference,
    createdAt: report.createdAt,
    status: report.status,
    note: clipUtf8(report.viewer.note, SUMMARY_TEXT_BYTES / 2),
    url: clipUtf8(reportedUrl(report.viewer), SUMMARY_TEXT_BYTES / 2),
    owner: report.owner ?? "",
    files: Object.keys(report.files).join(","),
  };
}

// Only the immutable manifest carries the key. A late resolution can leave
// ciphertext awaiting lifecycle collection, never a new copy of viewer data,
// the operator's note, identity, or the report id in plaintext.
interface Triage {
  slot: string;
  key: number[];
}

async function readManifest(bucket: ObjectStore, id: string) {
  if (!isActiveReport(id)) return null;
  const obj = await bucket.get(reportFileKey(id, "report.json"));
  if (!obj) return null;
  // Keep key material out of report JSON, including for older MCP readers.
  const metadata = obj.customMetadata?.triage;
  const triage: Triage | undefined = metadata ? JSON.parse(metadata) : undefined;
  return { report: await obj.json<StoredReport>(), triage };
}

async function resolutionKey(triage: Triage) {
  return crypto.subtle.importKey("raw", new Uint8Array(triage.key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * Stores a report and `files`; `stored` lists files already in place (the browser's own,
 * which its runtime wrote).
 */
export async function storeReport(
  bucket: ObjectStore,
  report: Omit<StoredReport, "files">,
  files: Partial<Record<ReportFileName, Blob>>,
  alreadyStored: Partial<Record<ReportFileName, { bytes: number }>> = {},
): Promise<StoredReport> {
  const stored: StoredReport = { ...report, files: { ...alreadyStored } };
  for (const [name, data] of Object.entries(files) as [ReportFileName, Blob][]) {
    await bucket.put(reportFileKey(report.id, name), data, {
      httpMetadata: { contentType: REPORT_FILES[name].contentType },
    });
    stored.files[name] = { bytes: data.size };
  }
  const triage: Triage = { slot: crypto.randomUUID(), key: Array.from(crypto.getRandomValues(new Uint8Array(32))) };
  await bucket.put(reportFileKey(report.id, "report.json"), JSON.stringify(stored), {
    customMetadata: { triage: JSON.stringify(triage) },
    httpMetadata: { contentType: "application/json" },
  });
  await bucket.put(indexKey(report.id), "", {
    customMetadata: { ...summarize(stored), slot: triage.slot },
  });
  return stored;
}

export async function getReport(bucket: ObjectStore, id: string): Promise<StoredReport | null> {
  const manifest = await readManifest(bucket, id);
  if (!manifest) return null;
  const { triage, report } = manifest;
  if (!triage) return { ...report, readOnly: true };
  const obj = await bucket.get(RESOLVED + triage.slot);
  if (!obj) return report;
  const data = new Uint8Array(await obj.arrayBuffer());
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: data.subarray(0, 12) }, await resolutionKey(triage), data.subarray(12),
  );
  report.status = "resolved";
  report.resolution = JSON.parse(new TextDecoder().decode(plain));
  return report;
}

export async function getReportFile(
  bucket: ObjectStore,
  id: string,
  name: ReportFileName,
  range?: Headers,
): Promise<ObjectBody | null> {
  if (!isActiveReport(id)) return null;
  return bucket.get(reportFileKey(id, name), range ? { range } : undefined);
}

/**
 * Reports newest first, optionally only those with `status`. `cursor` continues a listing:
 * pass back the one a page returned (null: there are no more).
 */
export async function listReports(
  bucket: ObjectStore,
  options: { status?: ReportStatus; limit?: number; cursor?: string } = {},
): Promise<{ reports: ReportSummary[]; cursor: string | null }> {
  const asked = Number(options.limit ?? 50);
  const limit = Number.isFinite(asked) ? Math.max(1, Math.min(Math.floor(asked), 200)) : 50;
  const reports: ReportSummary[] = [];
  // List opaque slots in batches instead of issuing a HEAD for every report.
  const resolved = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: RESOLVED, cursor, limit: 1000 });
    for (const obj of page.objects) resolved.add(obj.key.slice(RESOLVED.length));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  let pageCursor: string | undefined;
  for (;;) {
    const page = await bucket.list({
      prefix: "reports-index/",
      limit: 1000,
      include: ["customMetadata"],
      ...(pageCursor ? { cursor: pageCursor } : options.cursor ? { startAfter: options.cursor } : {}),
    });
    for (const obj of page.objects) {
      const entry = obj.customMetadata as unknown as (ReportSummary & { slot?: string }) | undefined;
      if (!entry || !isActiveReport(entry.id)) continue;
      const { slot, ...meta } = entry;
      if (slot && resolved.has(slot)) meta.status = "resolved";
      if (options.status && meta.status !== options.status) continue;
      reports.push(meta);
      if (reports.length === limit) return { reports, cursor: obj.key };
    }
    if (!page.truncated) return { reports, cursor: null };
    pageCursor = page.cursor;
  }
}

/** Opens or resolves a report. */
export async function setReportStatus(
  bucket: ObjectStore,
  id: string,
  status: ReportStatus,
  note: string,
  by: string,
  nowIso: string,
): Promise<StoredReport | null> {
  const manifest = await readManifest(bucket, id);
  if (!manifest) return null;
  const { triage, report } = manifest;
  // Pre-migration reports have no immutable key. Never backfill by rewriting them.
  if (!triage) return null;
  const path = RESOLVED + triage.slot;
  report.status = status;
  report.resolution = status === "resolved" ? { note: note.slice(0, MAX_NOTE_CHARS), by, at: nowIso } : null;
  if (report.resolution) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(report.resolution));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await resolutionKey(triage), plain);
    if (!isActiveReport(id)) return null;
    await bucket.put(path, new Blob([iv, encrypted]));
  } else {
    await bucket.delete(path);
  }
  return report;
}
