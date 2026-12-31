// Admin pages for problem reports (reports.ts): /admin/reports lists them, /admin/reports/<id>
// shows one: first the frame the viewer marked with the region they marked, then the viewer's
// and Chromium's screenshots side by side (the region outlined on both), its details, a link
// that replays its recording from the marked frame, and a form to resolve it.

import type { ReportMark, ReportStatus, ReportSummary, StoredReport } from "./reports.ts";
import { escapeHtml, SHARED_STYLES } from "./ui.ts";

export const ADMIN_REPORTS_PATH = "/admin/reports";

const PAGE_STYLES = `
  body { padding: 24px 16px 48px; }
  main { max-width: 1100px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--dim); margin: 28px 0 10px; }
  .sub { color: var(--muted); font-size: 13px; }
  .filters { display: flex; gap: 8px; margin: 16px 0; flex-wrap: wrap; }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .row { display: grid; grid-template-columns: 150px 1fr auto; gap: 12px; align-items: start;
    padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface);
    color: var(--text); text-decoration: none; }
  .row:hover { border-color: var(--accent); text-decoration: none; }
  .ref { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--accent); }
  .when { font-size: 12px; color: var(--dim); margin-top: 4px; }
  .note { font-size: 14px; line-height: 1.4; overflow-wrap: anywhere; }
  .url { font-size: 12px; color: var(--muted); margin-top: 4px; overflow-wrap: anywhere; }
  .pill-open { border-color: rgba(252, 211, 77, 0.4); color: var(--amber); }
  .pill-resolved { border-color: rgba(74, 222, 128, 0.35); color: var(--green); }
  .shots { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  figure { margin: 0; }
  figure img { width: 100%; border: 1px solid var(--border); border-radius: 8px; background: #000; }
  figcaption { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .marked { position: relative; display: block; }
  .marked img { display: block; }
  .marked svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .mark-outline { fill: rgba(244, 63, 94, 0.12); stroke: #f43f5e; stroke-width: 3; }
  .mark-outline.dashed { fill: none; stroke-dasharray: 6 4; stroke-width: 2; }
  .lead { max-width: 820px; }
  .missing { padding: 24px; border: 1px dashed var(--border); border-radius: 8px; color: var(--dim); font-size: 13px; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  pre { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px;
    overflow: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap;
    overflow-wrap: anywhere; max-height: 480px; }
  .notebox { white-space: pre-wrap; font-size: 15px; line-height: 1.5; }
  details summary { cursor: pointer; color: var(--muted); font-size: 13px; margin: 10px 0; }
  form textarea { width: 100%; min-height: 80px; background: #020617; color: var(--text);
    border: 1px solid var(--border-strong); border-radius: 8px; padding: 10px; font: inherit; font-size: 13px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; font-size: 13px; margin: 0; }
  dt { color: var(--dim); }
  dd { margin: 0; overflow-wrap: anywhere; }
  @media (max-width: 640px) { .row { grid-template-columns: 1fr; } }
`;

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — ${escapeHtml(title)}</title>
  <style>${SHARED_STYLES}${PAGE_STYLES}</style>
</head>
<body><main>${body}</main></body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
  });
}

function statusPill(status: ReportStatus): string {
  return `<span class="pill pill-${status}">${status}</span>`;
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? escapeHtml(iso) : escapeHtml(d.toISOString().replace("T", " ").slice(0, 19) + " UTC");
}

export function renderReportList(params: {
  reports: ReportSummary[];
  filter: ReportStatus | "all";
  nextCursor: string | null;
}): Response {
  const { reports, filter, nextCursor } = params;
  const filterLink = (value: ReportStatus | "all", label: string) =>
    `<a class="btn btn-sm${filter === value ? " btn-primary" : ""}" href="${ADMIN_REPORTS_PATH}?status=${value}">${label}</a>`;
  const rows = reports
    .map((r) => {
      const files = r.files ? r.files.split(",").join(" · ") : "no files";
      return `<a class="row" href="${ADMIN_REPORTS_PATH}/${escapeHtml(r.id)}">
        <div><div class="ref">${escapeHtml(r.reference)}</div><div class="when">${when(r.createdAt)}</div></div>
        <div><div class="note">${r.note ? escapeHtml(r.note) : '<span class="sub">(no note)</span>'}</div>
          <div class="url">${escapeHtml(r.url || "(no page)")} · ${escapeHtml(files)}</div></div>
        <div>${statusPill(r.status)}</div>
      </a>`;
    })
    .join("");
  const more = nextCursor
    ? `<div class="actions"><a class="btn" href="${ADMIN_REPORTS_PATH}?status=${filter}&cursor=${encodeURIComponent(nextCursor)}">Older reports</a></div>`
    : "";
  return page(
    "Problem reports",
    `<h1>Problem reports</h1>
    <div class="sub">What viewers sent with “Report a problem”, newest first.</div>
    <div class="filters">${filterLink("open", "Open")}${filterLink("resolved", "Resolved")}${filterLink("all", "All")}</div>
    <div class="list">${rows || '<div class="sub">No reports.</div>'}</div>${more}`,
  );
}

/** An SVG outlining `mark` over an image of its viewport (dashed: the same region elsewhere). */
export function markOverlaySvg(mark: ReportMark, dashed = false): string {
  const { rect, viewport } = mark;
  const cls = `mark-outline${dashed ? " dashed" : ""}`;
  const shape =
    mark.shape === "ellipse"
      ? `<ellipse class="${cls}" cx="${rect.x + rect.w / 2}" cy="${rect.y + rect.h / 2}" rx="${rect.w / 2}" ry="${rect.h / 2}" vector-effect="non-scaling-stroke" />`
      : `<rect class="${cls}" x="${rect.x}" y="${rect.y}" width="${rect.w}" height="${rect.h}" rx="4" vector-effect="non-scaling-stroke" />`;
  return `<svg viewBox="0 0 ${viewport.w} ${viewport.h}" preserveAspectRatio="none" aria-hidden="true">${shape}</svg>`;
}

/** Where a mark is, in words. */
export function describeMark(mark: ReportMark): string {
  const { rect } = mark;
  const where = `a ${Math.round(rect.w)}×${Math.round(rect.h)} ${mark.shape === "ellipse" ? "ellipse" : "box"} at (${Math.round(rect.x)}, ${Math.round(rect.y)}) of the ${mark.viewport.w}×${mark.viewport.h} viewport`;
  return mark.frame
    ? `${where}, on display frame ${mark.frame.drawIndex} of the recording (${(mark.frame.t / 1000).toFixed(2)} s in, scene ${mark.frame.frameSeq})`
    : `${where}, on the screenshot taken when Report was pressed`;
}

function json(value: unknown): string {
  return escapeHtml(JSON.stringify(value, null, 2));
}

export function renderReportDetail(params: {
  report: StoredReport;
  /** Where the admin fetches a file of the report. */
  fileHref: (name: string) => string;
  /** Opens the recording in the replay viewer; null when there is none. */
  replayHref: string | null;
  /** Chromium's frame of the moment scene `seq` showed (from chromium.brf). */
  chromiumFrameHref?: (seq: number) => string;
}): Response {
  const { report, fileHref, replayHref, chromiumFrameHref } = params;
  const { viewer, browser } = report;
  const mark = viewer.mark ?? null;
  const shot = (name: "screenshot.png" | "reference.png", caption: string) => {
    const missing = browser.missing[name];
    // The marked region, outlined where it lies on this picture too.
    const overlay = mark ? markOverlaySvg(mark, mark.frame !== null || name === "reference.png") : "";
    const body = report.files[name]
      ? `<a class="marked" href="${fileHref(name)}"><img src="${fileHref(name)}" alt="${escapeHtml(caption)}" />${overlay}</a>`
      : `<div class="missing">${escapeHtml(missing ? `Not captured: ${missing}` : "Not included")}</div>`;
    return `<figure><figcaption>${escapeHtml(caption)}</figcaption>${body}</figure>`;
  };
  const markedName = mark?.frame ? "marked.png" : "screenshot.png";
  // Chromium's own frame of the marked moment: when it shows the same thing, the page did it.
  const chromiumSide =
    mark?.frame && report.files["chromium.brf"] && chromiumFrameHref
      ? `<figure><figcaption>What Chromium drew at the same moment (scene ${mark.frame.frameSeq}, or the nearest it kept)</figcaption><a class="marked" href="${escapeHtml(
          chromiumFrameHref(mark.frame.frameSeq),
        )}"><img src="${escapeHtml(chromiumFrameHref(mark.frame.frameSeq))}" alt="Chromium's frame" />${markOverlaySvg(mark, true)}</a></figure>`
      : "";
  const lead = mark
    ? `<h2>What the viewer marked</h2>
    <div class="shots"><figure class="lead"><figcaption>${escapeHtml(describeMark(mark))}</figcaption>${
      report.files[markedName]
        ? `<a class="marked" href="${fileHref(markedName)}"><img src="${fileHref(markedName)}" alt="The marked frame" />${markOverlaySvg(mark)}</a>`
        : `<div class="missing">The marked frame was not included.</div>`
    }</figure>${chromiumSide}</div>`
    : "";
  const downloads = (["recording.brec.gz", "page.mhtml"] as const)
    .filter((name) => report.files[name])
    .map(
      (name) =>
        `<a class="btn btn-sm" href="${fileHref(name)}?download=1">Download ${escapeHtml(name)} (${(
          (report.files[name]?.bytes ?? 0) / 1048576
        ).toFixed(1)} MB)</a>`,
    )
    .join("");
  const replay = replayHref
    ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(replayHref)}">${
        mark?.frame ? "Replay from the marked frame" : "Replay the recording"
      }</a>`
    : `<span class="sub">No recording${viewer.recordingUnavailable ? `: ${escapeHtml(viewer.recordingUnavailable)}` : ""}.</span>`;
  const resolution = report.resolution
    ? `<div class="banner banner-info">Resolved ${when(report.resolution.at)} by ${escapeHtml(report.resolution.by)}${
        report.resolution.note ? `: ${escapeHtml(report.resolution.note)}` : ""
      }</div>`
    : "";
  const nextStatus: ReportStatus = report.status === "open" ? "resolved" : "open";
  return page(
    report.reference,
    `<div class="sub"><a href="${ADMIN_REPORTS_PATH}">← All reports</a></div>
    <h1>${escapeHtml(report.reference)} ${statusPill(report.status)}</h1>
    <div class="sub">${when(report.createdAt)}</div>
    ${resolution}
    ${lead}
    <h2>Note</h2>
    <div class="notebox">${viewer.note ? escapeHtml(viewer.note) : '<span class="sub">(no note)</span>'}</div>
    <h2>What was on screen</h2>
    <div class="shots">${shot("screenshot.png", "What the viewer saw (Browsish's rendering)")}${shot(
      "reference.png",
      viewer.chromiumFreeze ? "What Chromium rendered for the same tab, when Report was pressed" : "What Chromium rendered for the same tab",
    )}</div>
    <div class="actions">${replay}${downloads}</div>
    <h2>Report</h2>
    <dl>
      <dt>Browser</dt><dd>${escapeHtml(report.instance.instanceId)} (${report.instance.mode === "rw" ? "read-write" : "read-only"}${report.instance.tabLink ? ", tab link" : ""})</dd>
      <dt>Owner</dt><dd>${escapeHtml(report.owner ?? "unknown")}</dd>
      <dt>Sent by</dt><dd>${escapeHtml(report.reporter ?? "a viewer not signed in")}</dd>
      <dt>Image</dt><dd>${escapeHtml(browser.activeImageRef ?? "not running")}${
        browser.currentImageRef && browser.currentImageRef !== browser.activeImageRef ? " (an update is pending)" : ""
      }</dd>
      <dt>Running</dt><dd>${browser.running ? "yes" : `no${browser.bootStage ? ` (${escapeHtml(browser.bootStage)})` : ""}`}</dd>
    </dl>
    <h2>Recent errors (${viewer.errors.length})</h2>
    <pre>${viewer.errors.length ? json(viewer.errors) : "None."}</pre>
    <details><summary>Viewer context: page, connection, render stats, device</summary><pre>${json(viewer.context)}</pre></details>
    <details><summary>Browser tabs</summary><pre>${json(browser.tabs)}</pre></details>
    ${report.readOnly ? "<p>This older report is read-only to preserve its original expiration.</p>" : `<h2>${nextStatus === "resolved" ? "Resolve" : "Reopen"}</h2>
    <form method="post" action="${ADMIN_REPORTS_PATH}/${escapeHtml(report.id)}/status">
      <input type="hidden" name="status" value="${nextStatus}" />
      <textarea name="note" placeholder="What was found or done (optional)"></textarea>
      <div class="actions"><button class="btn btn-primary" type="submit">${nextStatus === "resolved" ? "Mark resolved" : "Reopen"}</button></div>
    </form>`}`,
  );
}
