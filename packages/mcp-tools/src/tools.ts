import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ConnectedBrowserSchema,
  TabCommandSchema,
  type BrowserInventoryReport,
  type BrowserActionCommand,
  type ConnectedBrowser,
  type TabCommand,
} from "@loopin/protocol";
import { z } from "zod";
import { EVALUATION_API_URI, evaluationReference } from "./evaluation";
import {
  type CommandOutcome,
  type SharedTabsListing,
  errorResult,
  formatBrowsers,
  formatCommandOutcome,
  formatSharedTabs,
  textResult,
} from "./format";
import { BROWSER_MANIFEST_ENTRIES } from "./manifest-catalog";
import { registerManifestTools } from "./manifest-runtime";

export interface BrowserToolsOptions {
  browsers: {
    list(): Promise<ConnectedBrowser[]>;
    inventory(browser?: string): Promise<BrowserInventoryReport>;
    run(command: BrowserActionCommand, browser?: string): Promise<CommandOutcome>;
  };
  /** Runs a validated command, on `tab` when the agent named one. */
  runCommand(command: TabCommand, tab?: string, options?: { signal?: AbortSignal }): Promise<CallToolResult>;
  /** What the `tab` argument accepts on this transport. */
  tabParamDescription: string;
  tabs: {
    /** Header lines describing the connection, shown above the tab list. */
    list(): Promise<{ header: readonly string[]; listing: SharedTabsListing }>;
    select(
      index: number,
    ): Promise<
      | { ok: false; message: string }
      | { ok: true; snapshot: CommandOutcome; listing: SharedTabsListing }
    >;
  };
}

export function registerBrowserTools(server: McpServer, options: BrowserToolsOptions): void {
  server.registerResource(
    "loopin-evaluation-api",
    EVALUATION_API_URI,
    { mimeType: "text/markdown", description: "Current browser_evaluate capabilities, TypeScript declarations and examples." },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: await evaluationReference(() => options.browsers.list()) }],
    }),
  );

  server.registerTool(
    "browser_list",
    {
      title: "List connected browsers",
      description: "List browsers and their IDs, including browsers with no shared tabs.",
      inputSchema: {},
      outputSchema: { browsers: z.array(ConnectedBrowserSchema) },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const browsers = await options.browsers.list();
      return { ...textResult(formatBrowsers(browsers)), structuredContent: { browsers } };
    },
  );

  registerManifestTools(server, BROWSER_MANIFEST_ENTRIES, {
    tabParamDescription: options.tabParamDescription,
    runtime: {
      async runTabRpc(command, tab, runOptions) {
        const parsed = TabCommandSchema.safeParse(command);
        if (!parsed.success) {
          return {
            mcpResult: errorResult(
              `Error: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
            ),
          };
        }
        return { mcpResult: await options.runCommand(parsed.data, tab, runOptions) };
      },
      runBrowserInventory: (browser) => options.browsers.inventory(browser),
      runBrowserCommand: (command, browser) => options.browsers.run(command, browser),
    },
  });

  server.registerTool(
    "browser_tabs",
    {
      title: "Manage shared tabs",
      description: "List all shared browser tabs, or select a tab by index as the active target",
      inputSchema: {
        action: z
          .enum(["list", "select"])
          .default("list")
          .describe("Operation to perform: 'list' shared tabs or 'select' a tab by index"),
        index: z.number().int().min(0).optional().describe("Zero-based tab index (required for 'select')"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ action, index }) => {
      if (action === "select") {
        if (index === undefined) return errorResult("Error: 'index' is required when action is 'select'");
        const selected = await options.tabs.select(index);
        if (!selected.ok) return errorResult(`Error: ${selected.message}`);
        if (selected.snapshot.ok && selected.snapshot.result.type === "snapshot") {
          return formatCommandOutcome(selected.snapshot, selected.listing);
        }
        return textResult(formatSharedTabs(selected.listing));
      }

      const { header, listing } = await options.tabs.list();
      return textResult([...header, "", formatSharedTabs(listing)].join("\n"));
    },
  );
}
