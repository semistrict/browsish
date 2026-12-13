import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BrowserClickCommandSchema,
  BrowserDoneCommandSchema,
  BrowserDragCommandSchema,
  BrowserEvaluateCommandSchema,
  BrowserHoverCommandSchema,
  BrowserNavigateBackCommandSchema,
  BrowserNavigateCommandSchema,
  BrowserNavigateForwardCommandSchema,
  BrowserOpenTabCommandSchema,
  BrowserPrefixSchema,
  ConnectedBrowserSchema,
  type BrowserOpenTabCommand,
  type BrowserInventoryReport,
  BrowserInventoryReportSchema,
  type ConnectedBrowser,
  BrowserPressKeyCommandSchema,
  BrowserSelectOptionCommandSchema,
  BrowserSnapshotCommandSchema,
  BrowserTakeScreenshotCommandSchema,
  BrowserTypeCommandSchema,
  BrowserWaitForCommandSchema,
  TabCommandSchema,
  type TabCommand,
} from "@loopin/protocol";
import { z } from "zod";
import {
  type CommandOutcome,
  type SharedTabsListing,
  errorResult,
  formatCommandOutcome,
  formatBrowsers,
  formatBrowserInventory,
  formatSharedTabs,
  textResult,
} from "./format";
import { EVALUATION_API_URI, evaluationReference } from "./evaluation";

interface CommandToolSpec {
  /** The MCP tool name is the protocol command type. */
  schema: z.ZodObject<{ type: z.ZodLiteral<TabCommand["type"]> } & z.ZodRawShape>;
  title: string;
  description: string;
  readOnly: boolean;
  /** Accepts a `tab` argument choosing (and selecting) which shared tab to act on. */
  targetsTab?: boolean;
}

/**
 * Every tab command exposed as an MCP tool. Inputs come straight from the protocol schemas
 * (including their field descriptions), so adding a command to the protocol and a row here is
 * all it takes to expose it on both the hosted and the E2EE CLI MCP servers.
 */
const COMMAND_TOOLS: readonly CommandToolSpec[] = [
  {
    schema: BrowserSnapshotCommandSchema,
    title: "Page snapshot",
    description:
      "Capture accessibility snapshot of a shared tab (defaults to the current shared tab), this is better than screenshot",
    readOnly: true,
    targetsTab: true,
  },
  {
    schema: BrowserClickCommandSchema,
    title: "Click",
    description: "Perform click on a web page",
    readOnly: false,
  },
  {
    schema: BrowserHoverCommandSchema,
    title: "Hover mouse",
    description: "Hover over element on page",
    readOnly: true,
  },
  {
    schema: BrowserDragCommandSchema,
    title: "Drag mouse",
    description: "Perform drag and drop between two elements",
    readOnly: false,
  },
  {
    schema: BrowserSelectOptionCommandSchema,
    title: "Select option",
    description: "Select an option in a dropdown",
    readOnly: false,
  },
  {
    schema: BrowserTypeCommandSchema,
    title: "Type text",
    description: "Type text into editable element",
    readOnly: false,
  },
  {
    schema: BrowserPressKeyCommandSchema,
    title: "Press a key",
    description: "Press a key on the keyboard",
    readOnly: false,
  },
  {
    schema: BrowserNavigateCommandSchema,
    title: "Navigate to a URL",
    description:
      "Navigate the shared tab to an http(s) URL (same-origin navigations keep activeTab access and return a fresh snapshot; cross-origin navigations pause access unless the destination has a site grant)",
    readOnly: false,
  },
  {
    schema: BrowserNavigateBackCommandSchema,
    title: "Go back",
    description: "Go back to the previous page",
    readOnly: true,
  },
  {
    schema: BrowserNavigateForwardCommandSchema,
    title: "Go forward",
    description: "Go forward to the next page",
    readOnly: true,
  },
  {
    schema: BrowserTakeScreenshotCommandSchema,
    title: "Take a screenshot",
    description:
      "Take a screenshot of the current shared tab viewport, or of one element when given its ref. You can't perform actions based on the screenshot, use browser_snapshot for actions.",
    readOnly: true,
  },
  {
    schema: BrowserWaitForCommandSchema,
    title: "Wait for",
    description: "Wait for text to appear or disappear or a specified time to pass",
    readOnly: true,
  },
  {
    schema: BrowserEvaluateCommandSchema,
    title: "Evaluate JavaScript",
    description:
      `Read ${EVALUATION_API_URI} for the connected browsers’ APIs and examples. Chrome 0.12+ runs functions in a sandbox. document and optional ref are a snapshot. ` +
      "For live elements use await page.querySelector(css) or await page.querySelectorAll(css), then await " +
      "textContent(), getAttribute(name), value(), fill(text), click(), focus(), scrollIntoView() or highlight(color). " +
      "No direct page JS, network or extension APIs in the sandbox. Native Loopin uses the live page.",
    readOnly: false,
  },
  {
    schema: BrowserDoneCommandSchema,
    title: "Done",
    description:
      "Tell the user you have finished in this tab: their page shows a Done message (with your optional summary) and the cursor stops working. Call it once when you have completed what the user asked for here; your next command in the tab clears it.",
    readOnly: true,
  },
];

export interface BrowserToolsOptions {
  browsers: {
    list(): Promise<ConnectedBrowser[]>;
    inventory(browser?: string): Promise<BrowserInventoryReport>;
    open(command: BrowserOpenTabCommand, browser?: string): Promise<CommandOutcome>;
  };
  /** Runs a validated command, on `tab` when the agent named one. */
  runCommand(command: TabCommand, tab?: string): Promise<CallToolResult>;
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

function annotationsFor(readOnly: boolean) {
  return readOnly
    ? { readOnlyHint: true, destructiveHint: false }
    : { readOnlyHint: false, destructiveHint: true };
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join("; ");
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
      annotations: annotationsFor(true),
    },
    async () => {
      const browsers = await options.browsers.list();
      return { ...textResult(formatBrowsers(browsers)), structuredContent: { browsers } };
    },
  );

  server.registerTool(
    "browser_inventory",
    {
      title: "Inspect browser access and open tabs",
      description: "List connected browsers, saved site grants, live domains, open tabs and recently closed shared tabs. Unshared tabs show position only. Does not change tab selection.",
      inputSchema: z.strictObject({
        browser: BrowserPrefixSchema.optional().describe("ID from browser_list. Omit for all connected browsers."),
      }),
      outputSchema: BrowserInventoryReportSchema.shape,
      annotations: annotationsFor(true),
    },
    async ({ browser }) => {
      try {
        const report = await options.browsers.inventory(browser);
        return { ...textResult(formatBrowserInventory(report)), structuredContent: report };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "browser_open_tab",
    {
      title: "Open a new tab",
      description:
        "Open and select a new HTTP(S) tab in a connected browser. No shared tab is needed. Wait for site approval if prompted, then take a snapshot.",
      inputSchema: z.strictObject({
        url: BrowserOpenTabCommandSchema.shape.url,
        browser: BrowserPrefixSchema.optional().describe("ID from browser_list. Required when multiple browsers are connected."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ url, browser }) =>
      formatCommandOutcome(await options.browsers.open({ type: "browser_open_tab", url }, browser)),
  );

  for (const spec of COMMAND_TOOLS) {
    const type = spec.schema.shape.type.value;
    const { type: _type, ...fields } = spec.schema.shape;
    const inputSchema: z.ZodRawShape = spec.targetsTab
      ? {
          tab: z.union([z.string(), z.number()]).optional().describe(options.tabParamDescription),
          ...fields,
        }
      : fields;

    server.registerTool(
      type,
      {
        title: spec.title,
        description: spec.description,
        inputSchema,
        annotations: annotationsFor(spec.readOnly),
      },
      async (params: Record<string, unknown>) => {
        const { tab, ...args } = params;
        // Full protocol validation catches cross-field rules the per-field input schema can't
        // express (e.g. browser_wait_for needs at least one condition).
        const parsed = TabCommandSchema.safeParse({ ...args, type });
        if (!parsed.success) return errorResult(`Error: ${describeIssues(parsed.error)}`);
        return options.runCommand(parsed.data, tab === undefined ? undefined : String(tab));
      },
    );
  }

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
