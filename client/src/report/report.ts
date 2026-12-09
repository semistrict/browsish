// A problem report: what the viewer saw and how it was doing at the moment they pressed
// "Report a problem", the flight recording of the seconds before, the frame and region they
// marked in its replay, and their note.
//
// It goes to `POST api/reports` (deploy/cloudflare/src/reports.ts) as multipart/form-data:
//   report     JSON (`ReportBody`)
//   screenshot image/png, what the viewer drew            (only with `includeVisuals`)
//   recording  gzip of a .brec flight recording            (only with `includeVisuals`)
//   marked     image/png, the frame the viewer marked      (only with `includeVisuals` and a
//              mark on a replayed frame; `mark` in the JSON says where)
// The server adds its own side (Chromium's screenshot of the same tab, the page copy when
// `includePage`, the browser's version and state). A server without the endpoint (a local
// browsish-server) gets none: the viewer can download the report as a zip instead.

import { gzip } from "../recorder/recording";
import type { RecordingExport } from "../renderer/worker-protocol";
import { zipStore } from "../zip";
import type { DiagnosticEntry } from "./diagnostics_log";
import type { ReportMark } from "./mark";

/** Where a report's parts come from. */
export interface ReportSources {
  /**
   * Asks the browser to keep Chromium's own frames of these seconds (`POST api/reports/freeze`);
   * the id it keeps them under, or null.
   */
  freezeChromium(): Promise<string | null>;
  exportRecording(): Promise<RecordingExport>;
  capturePng(): Promise<Uint8Array | null>;
  /** The viewer's state, connection and render stats, device. */
  context(): Record<string, unknown>;
  errors(): DiagnosticEntry[];
}

/** Everything captured the moment the viewer asked to report. */
export interface ReportCapture {
  capturedAt: string;
  /**
   * Where the browser keeps Chromium's frames of the moment (null: it does not). Only sending
   * waits for it: the dialog's replay need not.
   */
  chromiumFreeze: Promise<string | null>;
  recording: RecordingExport;
  screenshot: Uint8Array | null;
  context: Record<string, unknown>;
  errors: DiagnosticEntry[];
}

export interface ReportChoices {
  note: string;
  /** What the viewer marked, and a PNG of the replayed frame it is on (null: the screenshot). */
  mark: { mark: ReportMark; png: Uint8Array | null } | null;
  /** Screenshot and recording: they show the page. */
  includeVisuals: boolean;
  /** Ask the server for an offline copy of the page (MHTML). */
  includePage: boolean;
}

/** The report's JSON part. */
export interface ReportBody {
  version: 1;
  note: string;
  capturedAt: string;
  includeVisuals: boolean;
  includePage: boolean;
  context: Record<string, unknown>;
  errors: DiagnosticEntry[];
  /** Why there is no recording, when there is none. */
  recordingUnavailable: string | null;
  /** The frame and region the viewer marked as wrong, if they did. */
  mark: ReportMark | null;
  /** Chromium's frames of the moment, kept by the browser under this id. */
  chromiumFreeze: string | null;
}

export type SubmitResult =
  | { ok: true; id: string; reference: string }
  | { ok: false; unsupported: true }
  | { ok: false; unsupported: false; error: string };

/**
 * Freezes what the viewer sees now: Chromium's frames are asked for first (a request to the
 * browser, answered later), then the recording, so nothing after this enters it.
 */
export async function captureReport(sources: ReportSources): Promise<ReportCapture> {
  const chromiumFreeze = sources.freezeChromium().catch(() => null);
  const recording = await sources.exportRecording();
  const screenshot = await sources.capturePng().catch(() => null);
  return {
    capturedAt: new Date().toISOString(),
    chromiumFreeze,
    recording,
    screenshot,
    context: sources.context(),
    errors: sources.errors(),
  };
}

function reportBody(
  capture: ReportCapture,
  choices: ReportChoices,
  chromiumFreeze: string | null,
): ReportBody {
  const recordingUnavailable = !choices.includeVisuals
    ? "left out by the viewer"
    : "unavailable" in capture.recording
      ? capture.recording.unavailable
      : null;
  return {
    version: 1,
    note: choices.note.trim(),
    capturedAt: capture.capturedAt,
    includeVisuals: choices.includeVisuals,
    includePage: choices.includeVisuals && choices.includePage,
    context: capture.context,
    errors: capture.errors,
    recordingUnavailable,
    mark: choices.includeVisuals ? (choices.mark?.mark ?? null) : null,
    chromiumFreeze: choices.includeVisuals ? chromiumFreeze : null,
  };
}

/** The report's files: report.json, and with visuals screenshot.png, recording.brec.gz, marked.png. */
async function reportFiles(
  capture: ReportCapture,
  choices: ReportChoices,
): Promise<Array<{ name: string; type: string; data: Uint8Array<ArrayBuffer> }>> {
  const json = JSON.stringify(reportBody(capture, choices, await capture.chromiumFreeze), null, 2);
  const files = [
    { name: "report.json", type: "application/json", data: new TextEncoder().encode(json) },
  ];
  if (choices.includeVisuals && capture.screenshot) {
    files.push({ name: "screenshot.png", type: "image/png", data: new Uint8Array(capture.screenshot) });
  }
  if (choices.includeVisuals && "bytes" in capture.recording) {
    const gz = await gzip(capture.recording.bytes);
    files.push({ name: "recording.brec.gz", type: "application/gzip", data: new Uint8Array(gz) });
  }
  if (choices.includeVisuals && choices.mark?.png) {
    files.push({ name: "marked.png", type: "image/png", data: new Uint8Array(choices.mark.png) });
  }
  return files;
}

const FORM_FIELDS: Record<string, string> = {
  "report.json": "report",
  "screenshot.png": "screenshot",
  "recording.brec.gz": "recording",
  "marked.png": "marked",
};

/** Sends the report; `onProgress` gets the share uploaded so far (0..1). */
export async function submitReport(
  capture: ReportCapture,
  choices: ReportChoices,
  onProgress: (share: number) => void,
): Promise<SubmitResult> {
  const form = new FormData();
  for (const file of await reportFiles(capture, choices)) {
    form.append(FORM_FIELDS[file.name], new Blob([file.data], { type: file.type }), file.name);
  }
  // Relative, so it stays under the page's capability path (/i/<token>/api/reports).
  const url = new URL("api/reports", document.baseURI).toString();
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.addEventListener("progress", (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded / ev.total);
    });
    xhr.addEventListener("load", () => {
      if (xhr.status === 404 || xhr.status === 405) {
        resolve({ ok: false, unsupported: true });
        return;
      }
      try {
        const data = JSON.parse(xhr.responseText) as { id?: string; reference?: string; error?: string };
        if (xhr.status >= 200 && xhr.status < 300 && data.id && data.reference) {
          resolve({ ok: true, id: data.id, reference: data.reference });
        } else {
          resolve({ ok: false, unsupported: false, error: data.error ?? `HTTP ${xhr.status}` });
        }
      } catch {
        resolve({ ok: false, unsupported: false, error: `HTTP ${xhr.status}` });
      }
    });
    xhr.addEventListener("error", () =>
      resolve({ ok: false, unsupported: false, error: "the upload failed (network error)" }),
    );
    xhr.send(form);
  });
}

/** The report as a zip, for a server that does not collect reports. */
export async function reportZip(capture: ReportCapture, choices: ReportChoices): Promise<Blob> {
  const files = await reportFiles(capture, choices);
  return zipStore(files.map((f) => ({ name: f.name, data: f.data })));
}
