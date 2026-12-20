// Taking a viewer's problem report (`POST /i/<link>/api/reports`, reports.ts) in the stateless
// Worker, so a large upload never sits in the browser's Durable Object beside its live session.
// The Durable Object only admits it (the hourly limit) and adds the browser's side.

import type { ObjectStore } from "./object_store.ts";
import {
  MAX_REPORT_UPLOAD_BYTES,
  newReportId,
  parseReportUpload,
  reportReference,
  ReportUploadError,
  storeReport,
  type BrowserSide,
  type ReportFileName,
  type StoredReport,
  type ViewerReport,
} from "./reports.ts";

export interface ReportIntake {
  bucket: ObjectStore;
  instance: StoredReport["instance"];
  /** The signed-in account sending it, if any. */
  reporter: string | null;
  /** Reserves a slot under the browser's hourly limit; false when it is used up. */
  admit(): Promise<boolean>;
  /** The browser's side, with the files it stored itself (its screenshot, the page copy). */
  browserSide(
    reportId: string,
    viewer: ViewerReport,
  ): Promise<{ owner: string | null; browser: BrowserSide; files: Partial<Record<ReportFileName, { bytes: number }>> }>;
  nowMs: number;
}

const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

export async function receiveReport(request: Request, intake: ReportIntake): Promise<Response> {
  const length = request.headers.get("content-length");
  if (length === null) {
    return Response.json({ error: "Send the report with its length" }, { status: 411, headers: NO_STORE });
  }
  if (Number(length) > MAX_REPORT_UPLOAD_BYTES) {
    return Response.json({ error: "The report is too large" }, { status: 413, headers: NO_STORE });
  }
  if (!(await intake.admit())) {
    return Response.json(
      { error: "This browser sent too many reports in the last hour; try again later" },
      { status: 429, headers: NO_STORE },
    );
  }
  let upload: Awaited<ReturnType<typeof parseReportUpload>>;
  try {
    upload = await parseReportUpload(request);
  } catch (err) {
    if (err instanceof ReportUploadError) {
      return Response.json({ error: err.message }, { status: err.status, headers: NO_STORE });
    }
    throw err;
  }
  const id = newReportId(intake.nowMs);
  const side = await intake.browserSide(id, upload.viewer);
  const stored = await storeReport(
    intake.bucket,
    {
      id,
      reference: reportReference(id),
      createdAt: new Date(intake.nowMs).toISOString(),
      status: "open",
      resolution: null,
      instance: intake.instance,
      owner: side.owner,
      reporter: intake.reporter,
      viewer: upload.viewer,
      browser: side.browser,
    },
    upload.files,
    side.files,
  );
  return Response.json({ id: stored.id, reference: stored.reference }, { status: 201, headers: NO_STORE });
}

/**
 * Reads at most `maxBytes` of `body`: null (and the rest cancelled) when there is more, so
 * an oversized answer never sits whole in memory.
 */
export async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}
