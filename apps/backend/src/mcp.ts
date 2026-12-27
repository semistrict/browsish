import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  collectBrowserInventory,
  MAX_REPORT_SCREENSHOT_BASE64_CHARS,
  MAX_REPORT_SNAPSHOT_CHARS,
  sharedOnlyInventory,
  type CommandRecord,
  type ProblemReportAttachmentsInput,
  type ProblemReportBrowserInfo,
  type RecentTabDetach,
  type TabDetachReason,
  type UserStatus,
} from "@loopin/protocol";
import {
  type CommandOutcome,
  type SharedTabsListing,
  formatCommandOutcome,
  registerBrowserTools,
  registerProblemReportTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
import type { ReportsDO } from "./reports-do";
import type { UserDO } from "./user-do";

function describeDetachReason(reason: TabDetachReason): string {
  switch (reason) {
    case "extension_reloaded":
      return "the extension reloaded or updated (Chrome clears activeTab grants on update; the tab was not closed by the agent)";
    case "user_stopped":
      return "stopped by the user";
    case "tab_closed":
      return "tab was closed";
    case "tab_replaced":
      return "tab was discarded or replaced by the browser";
    case "signed_out":
      return "signed out";
    case "agent_revoked":
      return "access removed by an agent at the user's request";
    case "agent_stopped":
      return "finished by an agent";
    case "e2ee_only":
      return "switched to E2EE-only mode";
  }
}

function formatRecentDetachLine(detach: RecentTabDetach): string {
  const label = detach.title
    ? `[${detach.title}]${detach.url ? ` (${detach.url})` : ""}`
    : detach.url ?? `tab ${detach.shareId ?? detach.tabId}`;
  const sharePart = detach.shareId ? ` tab=${detach.shareId}` : "";
  return `- ${label}${sharePart} — ${describeDetachReason(detach.reason)}`;
}

function sharedTabsListing(status: UserStatus): SharedTabsListing {
  const browsers = status.extensionConnections;
  const recent = status.recentDetaches ?? [];
  const whenEmpty = [
    "### No tabs shared",
    "- Encrypted CLI only is the default. Use loopin login and the CLI or local stdio (loopin mcp).",
    "- Only if the CLI cannot run and the user wants hosted MCP, have them turn off Encrypted CLI only under End-to-end encryption in the popup.",
    "- For a browser with hosted access enabled, use browser_list and browser_open_tab or ask the user to share a tab.",
    ...(recent.length > 0
      ? ["", "### Recently unshared", ...recent.map(formatRecentDetachLine)]
      : []),
  ];
  return {
    heading: `### Shared tabs (${browsers} browser${browsers === 1 ? "" : "s"} connected)`,
    whenEmpty,
    tabs: status.tabs.map((tab, index) => ({
      index,
      current: tab.tabKey === status.currentTabKey,
      shareId: tab.shareId,
      title: tab.title,
      url: tab.url,
      browserName: tab.browserName,
      activeTabGranted: tab.activeTabGranted,
      grant: tab.grant,
    })),
  };
}

function recordOutcome(record: CommandRecord): CommandOutcome {
  if (record.status === "completed" && record.result) {
    return { ok: true, result: record.result };
  }
  return {
    ok: false,
    error: {
      code: record.error?.code ?? "EXECUTION_FAILED",
      message: record.error?.message ?? "Command did not complete",
    },
  };
}

export interface HostedMcpOptions {
  reportsStub?: DurableObjectStub<ReportsDO>;
  isAdmin?: boolean;
  origin?: string;
}

function resolveHostedTab(status: UserStatus, tabArg?: string) {
  if (tabArg !== undefined) {
    const trimmed = tabArg.trim();
    const byKeyOrShare = status.tabs.find(
      (t) => t.shareId === trimmed || t.tabKey === trimmed || t.url === trimmed,
    );
    if (byKeyOrShare) return byKeyOrShare;
    const idx = Number(trimmed);
    if (Number.isInteger(idx) && idx >= 0 && idx < status.tabs.length) {
      return status.tabs[idx];
    }
    return undefined;
  }
  if (status.currentTabKey) {
    const current = status.tabs.find((t) => t.tabKey === status.currentTabKey);
    if (current) return current;
  }
  return status.tabs.length === 1 ? status.tabs[0] : undefined;
}

function createLoopinMcpServer(
  stub: DurableObjectStub<UserDO>,
  userSub: string,
  options: HostedMcpOptions = {},
): McpServer {
  const server = new McpServer({ name: "loopin", version: "0.1.0" }, {
    instructions: "This is hosted MCP. Use it only if the open-source CLI cannot run and the user has opted in. " +
      "The service can read shared URLs, titles, commands and results. Prefer the encrypted CLI or local stdio (loopin mcp). " +
      SKILLS_INSTRUCTIONS,
  });
  registerSkills(server);

  if (options.reportsStub) {
    const reportsStub = options.reportsStub;
    registerProblemReportTools(server, {
      async submit(input) {
        let browsers: ProblemReportBrowserInfo[] | undefined;
        try {
          const list = await stub.listBrowsers();
          browsers = list.map((b) => ({
            prefix: b.browserPrefix,
            name: b.browserName,
            authMode: "hosted" as const,
            evaluationApi: b.evaluationApi,
            online: true,
          }));
        } catch {
          // Safe diagnostics are best-effort so reporting still works if browsers are unreachable.
        }

        const wantPageContext = Boolean(
          input.includeTabUrl || input.includeSnapshot || input.includeScreenshot,
        );
        let attachments: ProblemReportAttachmentsInput | undefined;

        if (wantPageContext) {
          const status = await stub.getStatus(userSub);
          const tab = resolveHostedTab(status, input.tab);
          if (!tab) {
            throw new Error(
              input.tab !== undefined
                ? `Cannot attach page context: no shared tab matches "${input.tab}".`
                : "Cannot attach page context: no shared tab is currently selected.",
            );
          }
          attachments = {
            ...(tab.url ? { tabUrl: tab.url.slice(0, 4096) } : {}),
            ...(tab.title ? { tabTitle: tab.title.slice(0, 512) } : {}),
            tabShareId: tab.shareId,
          };

          if (input.includeSnapshot) {
            const snap = await stub.executeCommand({
              tabKey: tab.tabKey,
              command: { type: "browser_snapshot" },
            });
            if (snap.status !== "completed" || snap.result?.type !== "snapshot") {
              throw new Error(
                `Cannot attach snapshot: ${snap.error?.message ?? "snapshot command did not complete"}`,
              );
            }
            attachments.snapshotYaml = snap.result.yaml.slice(0, MAX_REPORT_SNAPSHOT_CHARS);
            if (snap.result.url) attachments.tabUrl = snap.result.url.slice(0, 4096);
            if (snap.result.title) attachments.tabTitle = snap.result.title.slice(0, 512);
          }

          if (input.includeScreenshot) {
            const shot = await stub.executeCommand({
              tabKey: tab.tabKey,
              command: { type: "browser_take_screenshot", foreground: true },
            });
            if (shot.status !== "completed" || shot.result?.type !== "screenshot") {
              throw new Error(
                `Cannot attach screenshot: ${shot.error?.message ?? "screenshot command did not complete"}`,
              );
            }
            if (shot.result.base64.length > MAX_REPORT_SCREENSHOT_BASE64_CHARS) {
              throw new Error("Cannot attach screenshot: image exceeds maximum report size (4 MB).");
            }
            attachments.screenshot = {
              mimeType: shot.result.mimeType,
              base64: shot.result.base64,
            };
          }
        }

        const created = await reportsStub.createReport(userSub, {
          summary: input.summary,
          details: input.details,
          source: "mcp-hosted",
          diagnostics: {
            origin: options.origin,
            authMode: "hosted-oauth",
            command: input.command,
            errorCode: input.errorCode,
            errorMessage: input.errorMessage,
            browsers,
          },
          attachments,
        });
        if (!created.ok) {
          throw new Error(
            `Rate limit exceeded: too many problem reports submitted in the last hour. Try again in ${created.retryAfterSec}s.`,
          );
        }
        return created.report;
      },
      admin: options.isAdmin
        ? {
            list: (opts) => reportsStub.listReports(opts),
            get: (report) => reportsStub.getReport(report, { includeScreenshot: true }),
            update: (report, update) => reportsStub.updateReport(report, userSub, update),
          }
        : undefined,
    });
  }

  registerBrowserTools(server, {
    browsers: {
      list: () => stub.listBrowsers(),
      inventory: async (prefix) => collectBrowserInventory(await stub.listBrowsers(), prefix, async ({ browserPrefix }) => {
        const record = await stub.executeBrowserCommand({ type: "browser_inventory" }, browserPrefix);
        if (record.result?.type === "browser_inventory") return record.result;
        if (record.error?.code === "UPGRADE_REQUIRED") {
          const tabs = await stub.listTabs();
          return sharedOnlyInventory(tabs.filter((tab) => tab.shareId.startsWith(browserPrefix)));
        }
        throw new Error(record.error?.message ?? "Browser inventory unavailable.");
      }),
      run: async (command, browser) => recordOutcome(await stub.executeBrowserCommand(command, browser)),
    },
    tabParamDescription:
      "Optional target tab share ID (as in tab=… or a /tab/<id> link), tabKey, or URL to choose the shared tab for this command",
    async runCommand(command, tab) {
      const outcome = recordOutcome(await stub.executeCommand({ tabKey: tab, command }));
      const listing =
        outcome.ok && outcome.result.type === "snapshot"
          ? sharedTabsListing(await stub.getStatus(userSub))
          : undefined;
      return formatCommandOutcome(outcome, listing);
    },
    tabs: {
      async list() {
        const status = await stub.getStatus(userSub);
        return {
          header: ["### loopin extension", `- Connected browsers: ${status.extensionConnections}`],
          listing: sharedTabsListing(status),
        };
      },
      async select(index) {
        const selected = await stub.selectTab(userSub, index);
        if (!selected.ok) return selected;
        const snapshot = await stub.executeCommand({
          tabKey: selected.status.currentTabKey ?? undefined,
          command: { type: "browser_snapshot" },
        });
        return { ok: true, snapshot: recordOutcome(snapshot), listing: sharedTabsListing(selected.status) };
      },
    },
  });

  return server;
}

export async function handleMcpRequest(
  request: Request,
  stub: DurableObjectStub<UserDO>,
  userSub: string,
  options: HostedMcpOptions = {},
): Promise<Response> {
  const server = createLoopinMcpServer(stub, userSub, options);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
