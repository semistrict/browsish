import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { collectBrowserInventory, sharedOnlyInventory } from "@loopin/protocol";
import type { CommandRecord, RecentTabDetach, TabDetachReason, UserStatus } from "@loopin/protocol";
import {
  type CommandOutcome,
  type SharedTabsListing,
  formatCommandOutcome,
  registerBrowserTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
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

function createLoopinMcpServer(stub: DurableObjectStub<UserDO>, userSub: string): McpServer {
  const server = new McpServer({ name: "loopin", version: "0.1.0" }, {
    instructions: "This is hosted MCP. Use it only if the open-source CLI cannot run and the user has opted in. " +
      "The service can read shared URLs, titles, commands and results. Prefer the encrypted CLI or local stdio (loopin mcp). " +
      SKILLS_INSTRUCTIONS,
  });
  registerSkills(server);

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
      open: async (command, browser) => recordOutcome(await stub.executeBrowserCommand(command, browser)),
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
): Promise<Response> {
  const server = createLoopinMcpServer(stub, userSub);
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
