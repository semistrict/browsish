import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentCommandSchema, type AgentCommand } from "@loopin/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BrowserToolsOptions,
  type SharedTabsListing,
  formatCommandOutcome,
  registerBrowserTools,
  textResult,
} from "../src/index";

const LISTING: SharedTabsListing = {
  heading: "### Shared tabs (1 browser connected)",
  whenEmpty: ["### No tabs shared"],
  tabs: [
    { index: 0, current: true, shareId: "k3", title: "Settings", url: "https://a.test/", activeTabGranted: true },
    { index: 1, current: false, shareId: "k4", url: "https://b.test/", browserName: "Brave", activeTabGranted: false },
  ],
};

let client: Client | undefined;

async function connect(overrides: Partial<BrowserToolsOptions> = {}) {
  const calls: Array<{ command: AgentCommand; tab?: string; browser?: string }> = [];
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerBrowserTools(server, {
    browsers: {
      async list() {
        return [{ browserPrefix: "k", browserName: "Chrome" }];
      },
      async open(command, browser) {
        calls.push({ command, browser });
        return { ok: true, result: { type: "tab_opened", tabId: 3, shareId: "k3", activeTabGranted: true, note: "Ready." } };
      },
    },
    tabParamDescription: "Tab to act on",
    async runCommand(command, tab) {
      calls.push({ command, tab });
      return textResult("ran");
    },
    tabs: {
      async list() {
        return { header: ["### test"], listing: LISTING };
      },
      async select() {
        return { ok: false, message: "no such tab" };
      },
    },
    ...overrides,
  });
  client = new Client({ name: "agent", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, calls };
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
}

afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("registerBrowserTools", () => {
  it("exposes every protocol command as a tool, plus browser and tab discovery", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    const commandTypes = AgentCommandSchema.options.map((schema) => schema.shape.type.value);
    expect(names).toEqual([...commandTypes, "browser_list", "browser_tabs"].sort());
  });

  it("documents tool inputs with the protocol's field descriptions", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const click = tools.find((tool) => tool.name === "browser_click")!;
    const props = click.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.element?.description).toContain("shown to the user");
    expect(props).not.toHaveProperty("type");

    const snapshot = tools.find((tool) => tool.name === "browser_snapshot")!;
    const snapshotProps = snapshot.inputSchema.properties as Record<string, { description?: string }>;
    expect(snapshotProps.tab?.description).toBe("Tab to act on");
  });

  it("runs commands with their protocol type and routes the tab argument separately", async () => {
    const { client, calls } = await connect();
    await client.callTool({ name: "browser_done", arguments: { message: "Token created" } });
    await client.callTool({ name: "browser_snapshot", arguments: { tab: 3, onlyInteractive: true } });
    expect(calls).toEqual([
      { command: { type: "browser_done", message: "Token created" }, tab: undefined },
      { command: { type: "browser_snapshot", onlyInteractive: true }, tab: "3" },
    ]);
  });

  it("rejects commands that fail cross-field protocol rules without running them", async () => {
    const { client, calls } = await connect();
    const result = await client.callTool({ name: "browser_wait_for", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Error: Either time, text, or textGone must be provided");
    expect(calls).toEqual([]);
  });

  it("discovers browsers independently and only opens web URLs on a browser target", async () => {
    const { client, calls } = await connect();
    const listed = await client.callTool({ name: "browser_list", arguments: {} });
    expect(text(listed)).toContain("Chrome browser=k");
    expect(listed.structuredContent).toEqual({ browsers: [{ browserPrefix: "k", browserName: "Chrome" }] });
    for (const url of ["file:///tmp/local", "javascript:void(0)", "chrome://settings", "invalid"]) {
      const result = await client.callTool({ name: "browser_open_tab", arguments: { url } });
      expect(result.isError).toBe(true);
    }
    const url = "https://new.test/";
    const stale = await client.callTool({ name: "browser_open_tab", arguments: { tab: "k3", url } });
    expect(stale.isError).toBe(true);
    await client.callTool({ name: "browser_open_tab", arguments: { browser: "k", url } });
    expect(calls).toEqual([{ command: { type: "browser_open_tab", url }, browser: "k" }]);
  });

  it("lists shared tabs and reports selection failures", async () => {
    const { client } = await connect();
    const listed = await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
    expect(text(listed)).toBe(
      [
        "### test",
        "",
        "### Shared tabs (1 browser connected)",
        "- 0: (current) [Settings] (https://a.test/) tab=k3",
        "- 1: [Brave] [Untitled] (https://b.test/) tab=k4 — paused, user click needed",
      ].join("\n"),
    );

    const noIndex = await client.callTool({ name: "browser_tabs", arguments: { action: "select" } });
    expect(text(noIndex)).toBe("Error: 'index' is required when action is 'select'");
    const missing = await client.callTool({ name: "browser_tabs", arguments: { action: "select", index: 9 } });
    expect(text(missing)).toBe("Error: no such tab");
  });
});

describe("formatCommandOutcome", () => {
  it("prefixes a snapshot with the shared tabs only when there is more than one", () => {
    const snapshot = {
      ok: true as const,
      result: { type: "snapshot" as const, url: "https://a.test/", title: "Settings", yaml: "- button" },
    };
    const multi = formatCommandOutcome(snapshot, LISTING).content[0];
    expect(multi?.type === "text" && multi.text).toContain("### Current tab");
    const single = formatCommandOutcome(snapshot, { ...LISTING, tabs: LISTING.tabs.slice(0, 1) }).content[0];
    expect(single?.type === "text" && single.text).not.toContain("### Current tab");
  });

  it("returns a screenshot as an image, followed by its note when it has one", () => {
    const shot = { type: "screenshot", mimeType: "image/png", base64: "AQID" } as const;
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    expect(formatCommandOutcome({ ok: true, result: shot })).toEqual({ content: [image] });
    expect(formatCommandOutcome({ ok: true, result: { ...shot, note: "Partly visible." } })).toEqual({
      content: [image, { type: "text", text: "- Note: Partly visible." }],
    });
  });

  it("formats errors and done results", () => {
    expect(
      formatCommandOutcome({ ok: false, error: { code: "TAB_NOT_FOUND", message: "Stopped" } }),
    ).toEqual({ isError: true, content: [{ type: "text", text: "Error [TAB_NOT_FOUND]: Stopped" }] });
    expect(formatCommandOutcome({ ok: true, result: { type: "done" } })).toEqual(
      textResult("- The user can see that you are done with this tab."),
    );
  });
});
