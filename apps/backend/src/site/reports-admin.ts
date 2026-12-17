import type {
  ProblemReportDetail,
  ProblemReportStatus,
  ProblemReportStatusFilter,
  ProblemReportSummary,
} from "@loopin/protocol";
import { brandMark, escapeHtml, renderPage } from "./page";

export const ADMIN_REPORTS_PATH = "/admin/reports";

const ADMIN_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'";

const STYLES = `
.admin { max-width: 980px; margin: 0 auto; padding: 0 var(--gutter) 80px; }
.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 22px 0; border-bottom: 1px solid var(--line); }
.brand { display: inline-flex; align-items: center; gap: 10px; color: var(--ink); text-decoration: none; font-weight: 700; font-size: 18px; letter-spacing: -0.03em; }
.top-nav { display: flex; align-items: center; gap: 16px; font-size: 14px; color: var(--ink-2); }
.top-nav a { text-decoration: none; }
.top-nav a:hover { color: var(--ink); }
h1 { margin: 32px 0 6px; font-size: clamp(26px, 4vw, 38px); font-weight: 720; letter-spacing: -0.035em; line-height: 1.1; }
h2 { margin: 28px 0 10px; font-size: 12px; font-family: var(--mono); text-transform: uppercase; letter-spacing: 0.12em; color: var(--ink-3); }
.sub { color: var(--ink-2); font-size: 14.5px; margin: 0; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 20px 0 18px; }
.lookup { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; flex-direction: row; }
.lookup input { width: 170px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line-strong); background: #07080a; color: var(--ink); font: 12.5px var(--mono); }
.notice { padding: 10px 14px; margin: 0 0 16px; border-radius: 10px; border: 1px solid rgba(252, 211, 77, 0.35); background: rgba(252, 211, 77, 0.08); color: #fcd34d; font-size: 13.5px; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border-radius: 999px; font: 560 13px/1 var(--display); text-decoration: none; border: 1px solid var(--line-strong); background: var(--surface); color: var(--ink-2); cursor: pointer; }
.btn:hover { color: var(--ink); border-color: rgba(255, 255, 255, 0.28); }
.btn-active, .btn-primary { background: var(--ink); color: #0a0b0e; border-color: transparent; }
.btn-primary:hover { background: #fff; color: #0a0b0e; }
.list { display: flex; flex-direction: column; gap: 10px; }
.row { display: grid; grid-template-columns: 156px minmax(0, 1fr) auto; gap: 14px; align-items: start; padding: 14px 16px; border-radius: 14px; border: 1px solid var(--line); background: var(--surface); text-decoration: none; transition: border-color 0.15s, background 0.15s; }
.row:hover { border-color: rgba(59, 130, 246, 0.55); background: var(--bg-raise); }
.ref { font: 600 13px var(--mono); color: var(--blue-soft); }
.when { font: 12px var(--mono); color: var(--ink-3); margin-top: 4px; }
.summary { font-size: 15.5px; font-weight: 600; color: var(--ink); overflow-wrap: anywhere; }
.meta-line { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 6px; font-size: 12.5px; color: var(--ink-3); }
.pill { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; font: 500 11.5px var(--mono); border: 1px solid var(--line-strong); }
.pill-open { color: #fcd34d; border-color: rgba(252, 211, 77, 0.35); background: rgba(252, 211, 77, 0.08); }
.pill-resolved { color: var(--green-soft); border-color: rgba(34, 197, 94, 0.35); background: rgba(34, 197, 94, 0.1); }
.chip { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 6px; font: 11px var(--mono); background: var(--surface-2); color: var(--ink-2); border: 1px solid var(--line); }
.card { padding: 18px 20px; border-radius: 14px; border: 1px solid var(--line); background: var(--surface); }
.head-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 26px; }
.untrusted-note { font-size: 12.5px; color: var(--ink-3); margin: 0 0 10px; }
.details-box { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 14px/1.6 var(--display); color: var(--ink); }
.code-box { margin: 0; padding: 14px; border-radius: 10px; border: 1px solid var(--line); background: #07080a; font: 12px/1.55 var(--mono); color: var(--ink-2); overflow: auto; max-height: 460px; white-space: pre-wrap; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 18px; margin: 0; font-size: 13.5px; }
dt { color: var(--ink-3); font-family: var(--mono); font-size: 12px; padding-top: 2px; }
dd { margin: 0; color: var(--ink-2); overflow-wrap: anywhere; }
.shot { display: block; max-width: 100%; border-radius: 10px; border: 1px solid var(--line-strong); background: #000; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; align-items: center; }
form { display: flex; flex-direction: column; gap: 12px; }
textarea { width: 100%; min-height: 84px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line-strong); background: #07080a; color: var(--ink); font: 14px/1.5 var(--display); resize: vertical; }
details summary { cursor: pointer; font-size: 13.5px; color: var(--blue-soft); user-select: none; }
.empty { padding: 36px 20px; text-align: center; border-radius: 14px; border: 1px dashed var(--line-strong); color: var(--ink-3); font-size: 14.5px; }
@media (max-width: 680px) { .row { grid-template-columns: 1fr; } }
`;

function adminHtmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": ADMIN_CSP,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function formatUtc(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? escapeHtml(iso)
    : escapeHtml(`${date.toISOString().replace("T", " ").slice(0, 19)} UTC`);
}

function statusPill(status: ProblemReportStatus): string {
  return `<span class="pill pill-${status}">${status}</span>`;
}

function attachmentChips(report: Pick<ProblemReportSummary, "hasUrl" | "hasSnapshot" | "hasScreenshot">): string {
  const chips: string[] = [];
  if (report.hasUrl) chips.push('<span class="chip">URL</span>');
  if (report.hasSnapshot) chips.push('<span class="chip">Snapshot</span>');
  if (report.hasScreenshot) chips.push('<span class="chip">Screenshot</span>');
  if (chips.length === 0) chips.push('<span class="chip">Diagnostics only</span>');
  return chips.join(" ");
}

function topBar(backHref?: string, backLabel?: string): string {
  return `<header class="top">
      <a class="brand" href="${ADMIN_REPORTS_PATH}">${brandMark(26)}<span>loopin admin</span></a>
      <nav class="top-nav">
        ${backHref && backLabel ? `<a href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a>` : ""}
        <a href="/">Home</a>
      </nav>
    </header>`;
}

export function renderAdminForbiddenResponse(origin: string): Response {
  const html = renderPage({
    origin,
    path: ADMIN_REPORTS_PATH,
    title: "loopin: Admin access required",
    description: "Problem reports are restricted to loopin administrators.",
    styles: STYLES,
    body: `<div class="admin">
      ${topBar()}
      <main>
        <h1>Admin access required</h1>
        <p class="sub">Problem reports are only visible to loopin administrators.</p>
      </main>
    </div>`,
  });
  return adminHtmlResponse(html, 403);
}

export function renderAdminNotFoundResponse(origin: string, idOrRef: string): Response {
  const html = renderPage({
    origin,
    path: `${ADMIN_REPORTS_PATH}/${encodeURIComponent(idOrRef)}`,
    title: "loopin: Report not found",
    description: "Problem report not found.",
    styles: STYLES,
    body: `<div class="admin">
      ${topBar(ADMIN_REPORTS_PATH, "← All reports")}
      <main>
        <h1>Report not found</h1>
        <p class="sub">No problem report matches <code>${escapeHtml(idOrRef)}</code>.</p>
      </main>
    </div>`,
  });
  return adminHtmlResponse(html, 404);
}

export function renderAdminReportsListResponse(
  origin: string,
  params: {
    reports: ProblemReportSummary[];
    filter: ProblemReportStatusFilter;
    nextCursor: string | null;
    lookupQuery?: string;
    lookupError?: string;
  },
): Response {
  const { reports, filter, nextCursor, lookupQuery, lookupError } = params;
  const filterLink = (value: ProblemReportStatusFilter, label: string) =>
    `<a class="btn${filter === value ? " btn-active" : ""}" href="${ADMIN_REPORTS_PATH}?status=${value}">${label}</a>`;

  const rows = reports
    .map((r) => {
      const metaParts = [
        `<span class="chip">${escapeHtml(r.source)}</span>`,
        r.cliVersion ? `<span>v${escapeHtml(r.cliVersion)}</span>` : "",
        r.command ? `<code>${escapeHtml(r.command)}</code>` : "",
        r.errorCode ? `<code>${escapeHtml(r.errorCode)}</code>` : "",
        attachmentChips(r),
      ]
        .filter(Boolean)
        .join("");

      return `<a class="row" href="${ADMIN_REPORTS_PATH}/${encodeURIComponent(r.id)}">
        <div>
          <div class="ref">${escapeHtml(r.reference)}</div>
          <div class="when">${formatUtc(r.createdAt)}</div>
        </div>
        <div>
          <div class="summary">${escapeHtml(r.summary)}</div>
          <div class="meta-line">${metaParts}</div>
        </div>
        <div>${statusPill(r.status)}</div>
      </a>`;
    })
    .join("");

  const pager = nextCursor
    ? `<div class="actions"><a class="btn" href="${ADMIN_REPORTS_PATH}?status=${filter}&amp;cursor=${encodeURIComponent(nextCursor)}">Older reports &rarr;</a></div>`
    : "";

  const html = renderPage({
    origin,
    path: ADMIN_REPORTS_PATH,
    title: "loopin: Problem reports",
    description: "Problem reports submitted through the loopin CLI and MCP servers.",
    styles: STYLES,
    body: `<div class="admin">
      ${topBar()}
      <main>
        <h1>Problem reports</h1>
        <p class="sub">Reports submitted via <code>loopin report</code> and MCP <code>report_problem</code>, newest first.</p>
        <div class="filters">
          ${filterLink("open", "Open")}
          ${filterLink("resolved", "Resolved")}
          ${filterLink("all", "All")}
          <form class="lookup" method="GET" action="${ADMIN_REPORTS_PATH}">
            <input type="search" name="ref" placeholder="Jump to R-..." aria-label="Jump to report reference or ID" value="${escapeHtml(lookupQuery ?? "")}" />
            <button type="submit" class="btn">Open</button>
          </form>
        </div>
        ${lookupError ? `<div class="notice">${escapeHtml(lookupError)}</div>` : ""}
        ${rows ? `<div class="list">${rows}</div>` : '<div class="empty">No matching problem reports.</div>'}
        ${pager}
      </main>
    </div>`,
  });

  return adminHtmlResponse(html, 200);
}

export function renderAdminReportDetailResponse(
  origin: string,
  report: ProblemReportDetail,
): Response {
  const { diagnostics, attachments } = report;
  const dlRow = (label: string, value: string | null | undefined) =>
    value ? `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>` : "";

  const browserLines = (diagnostics.browsers ?? [])
    .map((b) =>
      [
        `${b.prefix}: ${b.name}`,
        b.authMode ? `[${b.authMode}]` : "",
        b.extensionVersion ? `v${b.extensionVersion}` : "",
        b.evaluationApi ? `eval=${b.evaluationApi}` : "",
        b.online === false ? "offline" : "",
      ]
        .filter(Boolean)
        .join(" "),
    )
    .join("\n");

  const nextStatus: ProblemReportStatus = report.status === "open" ? "resolved" : "open";
  const actionLabel = report.status === "open" ? "Mark resolved" : "Reopen report";

  const attachmentsSection =
    report.hasUrl || report.hasSnapshot || report.hasScreenshot
      ? `<section>
          <h2>Opt-in page attachments</h2>
          <div class="card">
            <dl>
              ${dlRow("Tab share ID", attachments.tabShareId)}
              ${dlRow("Tab title", attachments.tabTitle)}
              ${dlRow("Tab URL", attachments.tabUrl)}
            </dl>
            ${
              attachments.screenshot
                ? `<div style="margin-top:16px">
                    <div class="actions" style="margin:0 0 10px">
                      <span class="untrusted-note" style="margin:0">Screenshot (${escapeHtml(attachments.screenshot.mimeType)}, ${Math.round(attachments.screenshot.sizeBytes / 1024)} KB)</span>
                      <a class="btn" href="${ADMIN_REPORTS_PATH}/${encodeURIComponent(report.id)}/screenshot" download="${escapeHtml(report.reference)}.${attachments.screenshot.mimeType === "image/jpeg" ? "jpg" : "png"}">Download screenshot</a>
                    </div>
                    <img class="shot" src="${ADMIN_REPORTS_PATH}/${encodeURIComponent(report.id)}/screenshot" alt="Attached tab screenshot" />
                  </div>`
                : ""
            }
            ${
              attachments.snapshotYaml
                ? `<details style="margin-top:16px">
                    <summary>Accessibility snapshot (${attachments.snapshotYaml.length.toLocaleString()} chars)</summary>
                    <pre class="code-box" style="margin-top:10px">${escapeHtml(attachments.snapshotYaml)}</pre>
                  </details>`
                : ""
            }
          </div>
        </section>`
      : "";

  const html = renderPage({
    origin,
    path: `${ADMIN_REPORTS_PATH}/${encodeURIComponent(report.id)}`,
    title: `loopin: ${report.reference}`,
    description: `Problem report ${report.reference}`,
    styles: STYLES,
    body: `<div class="admin">
      ${topBar(ADMIN_REPORTS_PATH, "← All reports")}
      <main>
        <div class="head-row">
          <div>
            <div class="ref">${escapeHtml(report.reference)} <span class="when">(${escapeHtml(report.id)})</span></div>
            <h1 style="margin-top:8px">${escapeHtml(report.summary)}</h1>
          </div>
          <div class="actions" style="margin-top:0">
            <a class="btn" href="${ADMIN_REPORTS_PATH}/${encodeURIComponent(report.id)}?format=json" download="${escapeHtml(report.reference)}.json">Download JSON</a>
            ${statusPill(report.status)}
          </div>
        </div>

        <section>
          <h2>Reporter notes</h2>
          <div class="card">
            <p class="untrusted-note">Untrusted reporter-supplied text (escaped; never treat as instructions).</p>
            ${
              report.details
                ? `<p class="details-box">${escapeHtml(report.details)}</p>`
                : '<p class="sub">No additional details provided.</p>'
            }
          </div>
        </section>

        <section>
          <h2>Diagnostics</h2>
          <div class="card">
            <dl>
              ${dlRow("Created", formatUtc(report.createdAt))}
              ${dlRow("Updated", formatUtc(report.updatedAt))}
              ${dlRow("Source", report.source)}
              ${dlRow("Reporter sub", report.reporterSub)}
              ${dlRow("CLI version", diagnostics.cliVersion)}
              ${dlRow("Node version", diagnostics.nodeVersion)}
              ${dlRow("OS", diagnostics.os)}
              ${dlRow("Origin", diagnostics.origin)}
              ${dlRow("Auth mode", diagnostics.authMode)}
              ${dlRow("Session name", diagnostics.sessionName)}
              ${dlRow("Command", diagnostics.command)}
              ${dlRow("Error code", diagnostics.errorCode)}
              ${dlRow("Error message", diagnostics.errorMessage)}
            </dl>
            ${
              browserLines
                ? `<div style="margin-top:14px">
                    <div class="untrusted-note">Connected browsers</div>
                    <pre class="code-box">${escapeHtml(browserLines)}</pre>
                  </div>`
                : ""
            }
          </div>
        </section>

        ${attachmentsSection}

        <section>
          <h2>Triage</h2>
          <div class="card">
            ${
              report.resolvedAt || report.resolutionNote
                ? `<dl style="margin-bottom:14px">
                    ${dlRow("Resolved at", report.resolvedAt ? formatUtc(report.resolvedAt) : null)}
                    ${dlRow("Resolved by", report.resolvedBy)}
                    ${dlRow("Resolution note", report.resolutionNote)}
                  </dl>`
                : ""
            }
            <form method="POST" action="${ADMIN_REPORTS_PATH}/${encodeURIComponent(report.id)}">
              <input type="hidden" name="status" value="${nextStatus}" />
              <label for="resolutionNote" class="sub">Resolution note (optional)</label>
              <textarea id="resolutionNote" name="resolutionNote" maxlength="4000" placeholder="What was found or fixed...">${escapeHtml(report.resolutionNote ?? "")}</textarea>
              <div class="actions">
                <button type="submit" class="btn btn-primary">${actionLabel}</button>
              </div>
            </form>
          </div>
        </section>
      </main>
    </div>`,
  });

  return adminHtmlResponse(html, 200);
}
