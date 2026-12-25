import {
  CreateProblemReportResponseSchema,
  ListProblemReportsResponseSchema,
  MAX_REPORT_SCREENSHOT_BASE64_CHARS,
  MAX_REPORT_SNAPSHOT_CHARS,
  normalizeReportIdentifier,
  parseTabShareId,
  ProblemReportDetailSchema,
  UpdateProblemReportResponseSchema,
  type CreateProblemReportRequest,
  type CreateProblemReportResponse,
  type ListProblemReportsResponse,
  type ProblemReportAttachmentsInput,
  type ProblemReportBrowserInfo,
  type ProblemReportDetail,
  type ProblemReportDiagnostics,
  type ProblemReportSource,
  type ProblemReportStatusFilter,
  type ProblemReportSummary,
  type UpdateProblemReportRequest,
} from "@loopin/protocol";
import type { ReportProblemInput } from "@loopin/mcp-tools";
import type { ListedTab, LoopinRelayClient } from "./client";

async function readApiError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    if (typeof body.message === "string" && body.message.trim()) return body.message;
    if (typeof body.error === "string" && body.error.trim()) return body.error;
  } catch {
    // Non-JSON error response
  }
  return `${fallback} (HTTP ${res.status})`;
}

async function collectSafeBrowsers(client: LoopinRelayClient): Promise<ProblemReportBrowserInfo[] | undefined> {
  try {
    const resolved = await client.resolveOnlineBrowsers();
    const list: ProblemReportBrowserInfo[] = [];
    for (const b of resolved.browsers.values()) {
      list.push({
        prefix: b.browserPrefix,
        name: b.browserName,
        authMode: b.authMode,
        evaluationApi: b.evaluationApi,
        online: true,
      });
    }
    return list;
  } catch {
    return undefined;
  }
}

function matchListedTab(
  tabs: readonly ListedTab[],
  currentShareId: string | null,
  tabArg?: string,
): ListedTab | undefined {
  if (tabArg !== undefined) {
    const trimmed = tabArg.trim();
    const asIndex = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
    if (asIndex !== null && tabs[asIndex]) return tabs[asIndex];
    const parsedShare = parseTabShareId(trimmed);
    if (parsedShare) {
      return tabs.find(
        (t) => t.browserPrefix === parsedShare.browserPrefix && t.tabId === parsedShare.tabId,
      );
    }
    return tabs.find((t) => t.shareId === trimmed || t.url === trimmed);
  }
  if (currentShareId) {
    const current = tabs.find((t) => t.shareId === currentShareId);
    if (current) return current;
  }
  return tabs.length === 1 ? tabs[0] : undefined;
}

async function collectOptInAttachments(
  client: LoopinRelayClient,
  input: ReportProblemInput,
): Promise<ProblemReportAttachmentsInput | undefined> {
  const wantPageContext = Boolean(
    input.includeTabUrl || input.includeSnapshot || input.includeScreenshot,
  );
  if (!wantPageContext) return undefined;

  const listed = await client.listTabs();
  const tab = matchListedTab(listed.tabs, listed.currentShareId, input.tab);
  if (!tab) {
    throw new Error(
      input.tab !== undefined
        ? `Cannot attach page context: no shared tab matches "${input.tab}".`
        : "Cannot attach page context: no shared tab is currently selected. Pass --tab <shareId> or select a tab first.",
    );
  }

  const attachments: ProblemReportAttachmentsInput = {
    ...(tab.url ? { tabUrl: tab.url.slice(0, 4096) } : {}),
    ...(tab.title ? { tabTitle: tab.title.slice(0, 512) } : {}),
    tabShareId: tab.shareId,
  };

  if (input.includeSnapshot) {
    const outcome = await client.executeCommand(
      { type: "browser_snapshot" },
      { selection: tab, preserveSelection: true },
    );
    if (!outcome.ok || outcome.result.type !== "snapshot") {
      throw new Error(
        `Cannot attach snapshot: ${outcome.ok ? "unexpected response" : outcome.error.message}`,
      );
    }
    attachments.snapshotYaml = outcome.result.yaml.slice(0, MAX_REPORT_SNAPSHOT_CHARS);
    if (outcome.result.url) attachments.tabUrl = outcome.result.url.slice(0, 4096);
    if (outcome.result.title) attachments.tabTitle = outcome.result.title.slice(0, 512);
  }

  if (input.includeScreenshot) {
    const outcome = await client.executeCommand(
      { type: "browser_take_screenshot", foreground: true },
      { selection: tab, preserveSelection: true },
    );
    if (!outcome.ok || outcome.result.type !== "screenshot") {
      throw new Error(
        `Cannot attach screenshot: ${outcome.ok ? "unexpected response" : outcome.error.message}`,
      );
    }
    if (outcome.result.base64.length > MAX_REPORT_SCREENSHOT_BASE64_CHARS) {
      throw new Error("Cannot attach screenshot: image exceeds maximum report size (4 MB).");
    }
    attachments.screenshot = {
      mimeType: outcome.result.mimeType,
      base64: outcome.result.base64,
    };
  }

  return attachments;
}

export async function submitProblemReport(
  client: LoopinRelayClient,
  input: ReportProblemInput,
  options: { source: ProblemReportSource; cliVersion: string },
): Promise<CreateProblemReportResponse> {
  const browsers = await collectSafeBrowsers(client);
  const attachments = await collectOptInAttachments(client, input);

  const rawAuthMode = client.getAuthMode();
  const diagnostics: ProblemReportDiagnostics = {
    cliVersion: options.cliVersion,
    nodeVersion: process.version,
    os: `${process.platform} ${process.arch}`,
    origin: client.getOrigin(),
    authMode: rawAuthMode === "local" ? "none" : rawAuthMode,
    sessionName: client.agent,
    command: input.command,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    browsers,
  };

  const payload: CreateProblemReportRequest = {
    summary: input.summary,
    details: input.details,
    source: options.source,
    diagnostics,
    attachments,
  };

  const res = await client.authorizedFetch("/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (res.status === 401) {
    throw new Error("Session rejected by server. Run 'loopin login' again.");
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "Failed to submit problem report"));
  }

  return CreateProblemReportResponseSchema.parse(await res.json());
}

export async function listProblemReports(
  client: LoopinRelayClient,
  options: { status?: ProblemReportStatusFilter; limit?: number; cursor?: string } = {},
): Promise<ListProblemReportsResponse> {
  const params = new URLSearchParams();
  if (options.status) params.set("status", options.status);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.cursor) params.set("cursor", options.cursor);
  const query = params.toString();

  const res = await client.authorizedFetch(`/reports${query ? `?${query}` : ""}`, {
    method: "GET",
  });
  if (res.status === 401) {
    throw new Error("Session rejected by server. Run 'loopin login' again.");
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "Failed to list problem reports"));
  }
  return ListProblemReportsResponseSchema.parse(await res.json());
}

export async function getProblemReport(
  client: LoopinRelayClient,
  idOrRef: string,
  options: { includeScreenshot?: boolean } = {},
): Promise<ProblemReportDetail | null> {
  const normalized = normalizeReportIdentifier(idOrRef);
  if (!normalized) return null;
  const query = options.includeScreenshot ? "?includeScreenshot=1" : "";
  const res = await client.authorizedFetch(`/reports/${encodeURIComponent(normalized)}${query}`, {
    method: "GET",
  });
  if (res.status === 404) return null;
  if (res.status === 401) {
    throw new Error("Session rejected by server. Run 'loopin login' again.");
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "Failed to fetch problem report"));
  }
  return ProblemReportDetailSchema.parse(await res.json());
}

export async function updateProblemReport(
  client: LoopinRelayClient,
  idOrRef: string,
  update: UpdateProblemReportRequest,
): Promise<ProblemReportSummary | null> {
  const normalized = normalizeReportIdentifier(idOrRef);
  if (!normalized) return null;
  const res = await client.authorizedFetch(`/reports/${encodeURIComponent(normalized)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(update),
  });
  if (res.status === 404) return null;
  if (res.status === 401) {
    throw new Error("Session rejected by server. Run 'loopin login' again.");
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "Failed to update problem report"));
  }
  const parsed = UpdateProblemReportResponseSchema.parse(await res.json());
  return parsed.report;
}
