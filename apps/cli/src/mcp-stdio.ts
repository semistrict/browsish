import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type SharedTabsListing,
  formatCommandOutcome,
  formatSharedTabs,
  registerBrowserTools,
  registerProblemReportTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
import { NO_ENCRYPTED_BROWSER, type LoopinRelayClient, type TabsListOutcome } from "./client";
import {
  getProblemReport,
  listProblemReports,
  submitProblemReport,
  updateProblemReport,
} from "./reports";
import { registerSiteSkills } from "./site-skill-commands";
import pkg from "../package.json";

function sharedTabsListing(outcome: TabsListOutcome): SharedTabsListing {
  const browsers = outcome.onlinePairedBrowsers;
  return {
    heading: `### Shared tabs (${browsers} browser${browsers === 1 ? "" : "s"} online · PQ E2EE)`,
    whenEmpty:
      browsers === 0
        ? [NO_ENCRYPTED_BROWSER]
        : ["### No tabs shared", "- Open a new tab or ask the user to share an existing tab."],
    tabs: outcome.tabs.map((tab) => ({
      index: tab.index,
      current: tab.shareId === outcome.currentShareId,
      shareId: tab.shareId,
      title: tab.title,
      url: tab.url,
      browserName: tab.agent ? `${tab.browserName} · ${tab.agent}` : tab.browserName,
      activeTabGranted: tab.activeTabGranted,
    })),
  };
}

export function formatTabsListMarkdown(outcome: TabsListOutcome): string {
  return formatSharedTabs(sharedTabsListing(outcome));
}

export function createLocalE2eeMcpServer(client: LoopinRelayClient): McpServer {
  const server = new McpServer({ name: "loopin-e2ee", version: pkg.version }, {
    instructions: "This local stdio server uses the end-to-end encrypted CLI. " + SKILLS_INSTRUCTIONS,
  });
  registerSkills(server);
  registerSiteSkills(server, client);
  registerProblemReportTools(server, {
    submit: (input) =>
      submitProblemReport(client, input, { source: "mcp-stdio", cliVersion: pkg.version }),
    admin: client.isAdmin()
      ? {
          list: (opts) => listProblemReports(client, opts),
          get: (report) => getProblemReport(client, report, { includeScreenshot: true }),
          update: (report, update) => updateProblemReport(client, report, update),
        }
      : undefined,
  });

  registerBrowserTools(server, {
    browsers: {
      list: () => client.listBrowsers(),
      inventory: (prefix) => client.inventory(prefix),
      open: (command, browser) => client.openTab(command, browser),
    },
    tabParamDescription: "Optional target tab share ID (e.g. k3v), index, or URL to choose the shared tab for this command",
    async runCommand(command, tab) {
      const outcome = await client.executeCommand(command, { tab });
      const listing =
        outcome.ok && outcome.result.type === "snapshot"
          ? sharedTabsListing(await client.listTabs())
          : undefined;
      return formatCommandOutcome(outcome, listing);
    },
    tabs: {
      async list() {
        const listed = await client.listTabs();
        return {
          header: [
            "### loopin (post-quantum E2EE)",
            `- Connected browsers: ${listed.onlinePairedBrowsers}`,
          ],
          listing: sharedTabsListing(listed),
        };
      },
      async select(index) {
        const selected = await client.selectTab(index);
        if (!selected.ok) return selected;
        const snapshot = await client.snapshotSelected(selected.tab);
        return { ok: true, snapshot, listing: sharedTabsListing(selected.tabsOutcome) };
      },
    },
  });

  return server;
}

export async function runStdioMcpServer(client: LoopinRelayClient): Promise<void> {
  const server = createLocalE2eeMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
