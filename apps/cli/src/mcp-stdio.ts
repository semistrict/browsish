import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z, type ZodTypeAny } from "zod";
import { isPageCommand, type CommandManifestEntry } from "@loopin/protocol";
import {
  BROWSISH_INSTANCE_TOOLS,
  BUILTIN_MANIFEST,
  type BrowsishMcpToolDefinition,
  type SharedTabsListing,
  formatCommandOutcome,
  formatSharedTabs,
  mergeManifests,
  registerBrowserTools,
  registerManifestTools,
  registerProblemReportTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
import { NO_ENCRYPTED_BROWSER, NO_LOCAL_BROWSER, type LoopinRelayClient, type TabsListOutcome } from "./client";
import { fetchRemoteManifest } from "./manifest-cache";
import {
  getProblemReport,
  listProblemReports,
  submitProblemReport,
  updateProblemReport,
} from "./reports";
import { createCliManifestRuntime, LOCAL_ONLY_CLI_COMMANDS } from "./runtime";
import { registerSiteSkills } from "./site-skill-commands";
import pkg from "../package.json";

const TAB_PARAM_DESCRIPTION =
  "Optional target tab share ID (e.g. k3v), index, or URL to choose the shared tab for this command";

function sharedTabsListing(outcome: TabsListOutcome, local = false): SharedTabsListing {
  const browsers = outcome.onlinePairedBrowsers;
  return {
    heading: `### Shared tabs (${browsers} browser${browsers === 1 ? "" : "s"} online · ${local ? "Local PQ E2EE" : "PQ E2EE"})`,
    whenEmpty:
      browsers === 0
        ? [local ? NO_LOCAL_BROWSER : NO_ENCRYPTED_BROWSER]
        : ["### No tabs shared", "- Open a new tab or ask the user to share an existing tab."],
    tabs: outcome.tabs.map((tab) => ({
      index: tab.index,
      current: tab.shareId === outcome.currentShareId,
      shareId: tab.shareId,
      title: tab.title,
      url: tab.url,
      browserName: tab.agent ? `${tab.browserName} · ${tab.agent}` : tab.browserName,
      activeTabGranted: tab.activeTabGranted,
      grant: tab.grant,
    })),
  };
}

export function formatTabsListMarkdown(outcome: TabsListOutcome, local = false): string {
  return formatSharedTabs(sharedTabsListing(outcome, local));
}

function jsonSchemaToZodShape(
  schema: BrowsishMcpToolDefinition["inputSchema"],
): Record<string, ZodTypeAny> {
  const required = new Set(schema.required ?? []);
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, raw] of Object.entries(schema.properties)) {
    const prop = raw as { type?: string; enum?: readonly string[]; description?: string };
    let field: ZodTypeAny;
    if (prop.type === "string" && Array.isArray(prop.enum) && prop.enum.length > 0) {
      field = z.enum(prop.enum as [string, ...string[]]);
    } else if (prop.type === "number") {
      field = z.number();
    } else if (prop.type === "boolean") {
      field = z.boolean();
    } else {
      field = z.string();
    }
    if (prop.description) field = field.describe(prop.description);
    shape[key] = required.has(key) ? field : field.optional();
  }
  return shape;
}

function registerBrowsishCloudTools(server: McpServer, client: LoopinRelayClient): void {
  for (const tool of BROWSISH_INSTANCE_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.annotations?.title ?? tool.name,
        description: tool.description,
        inputSchema: jsonSchemaToZodShape(tool.inputSchema),
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => {
        const res = await client.callBrowsishMcpTool(tool.name, args ?? {});
        return {
          content: res.content.map((item) =>
            item.type === "image" && item.data
              ? { type: "image" as const, data: item.data, mimeType: item.mimeType ?? "image/png" }
              : { type: "text" as const, text: item.text ?? "" },
          ),
          ...(res.isError ? { isError: true } : {}),
        };
      },
    );
  }
}

export function createLocalE2eeMcpServer(
  client: LoopinRelayClient,
  options: { extraManifestEntries?: readonly CommandManifestEntry[] } = {},
): McpServer {
  const isLocal = () => client.getAuthMode() === "local";
  const server = new McpServer({ name: "loopin-e2ee", version: pkg.version }, {
    instructions: "This local stdio server uses the end-to-end encrypted CLI. " + SKILLS_INSTRUCTIONS,
  });
  registerSkills(server);
  registerSiteSkills(server, client);

  const runtime = createCliManifestRuntime(client, {
    source: "mcp-stdio",
    cliVersion: pkg.version,
    buildTabsListing: (outcome) => sharedTabsListing(outcome, isLocal()),
  });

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

  let cachedTabsListing: SharedTabsListing | undefined;

  registerBrowserTools(server, {
    browsers: {
      list: () => client.listBrowsers(),
      inventory: (prefix) => client.inventory(prefix),
      run: async (command, browser) => {
        cachedTabsListing = undefined;
        return client.runBrowserCommand(command, browser);
      },
    },
    tabParamDescription: TAB_PARAM_DESCRIPTION,
    async runCommand(command, tab, runOptions) {
      // Closing, unsharing, or stopping a tab outdates the listing.
      if (!isPageCommand(command)) cachedTabsListing = undefined;
      const outcome = await client.executeCommand(command, { tab, signal: runOptions?.signal });
      const listing =
        outcome.ok && outcome.result.type === "snapshot" && cachedTabsListing && cachedTabsListing.tabs.length > 1
          ? cachedTabsListing
          : undefined;
      return formatCommandOutcome(outcome, listing);
    },
    tabs: {
      async list() {
        const listed = await client.listTabs();
        const listing = sharedTabsListing(listed, isLocal());
        cachedTabsListing = listing;
        return {
          header: [
            isLocal()
              ? "### loopin (local — same machine, post-quantum E2EE)"
              : "### loopin (post-quantum E2EE)",
            `- Connected browsers: ${listed.onlinePairedBrowsers}`,
          ],
          listing,
        };
      },
      async select(index) {
        const selected = await client.selectTab(index);
        if (!selected.ok) return selected;
        const snapshot = await client.snapshotSelected(selected.tab);
        const listing = sharedTabsListing(selected.tabsOutcome, isLocal());
        cachedTabsListing = listing;
        return { ok: true, snapshot, listing };
      },
    },
  });

  if (client.hasBrowsishAccess()) {
    registerBrowsishCloudTools(server, client);
  }

  if (options.extraManifestEntries && options.extraManifestEntries.length > 0) {
    registerManifestTools(server, options.extraManifestEntries, {
      runtime,
      tabParamDescription: TAB_PARAM_DESCRIPTION,
    });
  }

  return server;
}

/**
 * Resolves any additional declarative commands published in the server's `/cli/manifest.json`
 * (fast timeout with cache fallback so offline stdio startup never stalls).
 */
export async function loadExtraManifestEntriesForMcp(
  client: LoopinRelayClient,
  timeoutMs = 2_000,
): Promise<CommandManifestEntry[]> {
  if (client.isLocalMode()) return [];
  const remote = await fetchRemoteManifest(client, { timeoutMs });
  if (!remote) return [];
  const merged = mergeManifests(BUILTIN_MANIFEST, remote, LOCAL_ONLY_CLI_COMMANDS);
  const builtinIds = new Set(BUILTIN_MANIFEST.commands.map((c) => c.id));
  return merged.commands.filter((c) => !builtinIds.has(c.id));
}

export async function runStdioMcpServer(client: LoopinRelayClient): Promise<void> {
  const extraManifestEntries = await loadExtraManifestEntriesForMcp(client);
  const server = createLocalE2eeMcpServer(client, { extraManifestEntries });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
