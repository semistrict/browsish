import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AgentCommandSchema, SANDBOX_API_ID, type AccessRevokedResult, type AgentCommand, type ConnectedBrowser, type TabGrant,
} from "@loopin/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BrowserToolsOptions,
  type SharedTabsListing,
  formatAccessGranted,
  formatAccessRevoked,
  formatCommandOutcome,
  formatSharedTabs,
  formatStopped,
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
      async inventory(browser) {
        calls.push({ command: { type: "browser_inventory" }, browser });
        return { browsers: [] };
      },
      async run(command, browser) {
        calls.push({ command, browser });
        if (command.type === "browser_revoke_site") {
          return {
            ok: true,
            result: {
              type: "access_revoked", site: command.site, removedGrants: ["*://a.test/*"], unsharedTabs: ["k3"],
              remaining: { savedGrants: [], sharedTabs: ["k4"] },
            },
          };
        }
        if (command.type === "browser_stop_site") {
          return {
            ok: true,
            result: {
              type: "stopped", site: command.site, stoppedTabs: ["k3"], unsharedTabs: ["k3"],
            },
          };
        }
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

  it("reports the current API per browser without touching tabs or assuming older agents are sandboxed", async () => {
    const browsers: ConnectedBrowser[] = [];
    const { client, calls } = await connect({
      browsers: {
        async list() { return browsers; },
        async inventory() { throw new Error("Unexpected inventory"); },
        async run() { throw new Error("Unexpected browser command"); },
      },
    });
    const uri = "loopin://evaluation/api";
    const evaluate = (await client.listTools()).tools.find((tool) => tool.name === "browser_evaluate");
    expect(evaluate?.description).toContain(uri);
    async function read() {
      const [resource] = (await client.readResource({ uri })).contents;
      if (!resource || !("text" in resource)) throw new Error("Expected text");
      return resource.text;
    }
    expect(await read()).toContain("No connected browsers");
    browsers.push(
      { browserName: "Chrome", browserPrefix: "k", evaluationApi: SANDBOX_API_ID },
      { browserName: "Loopin", browserPrefix: "m", evaluationApi: "native" },
      { browserName: "Older", browserPrefix: "a" },
      { browserName: "Newer", browserPrefix: "b", evaluationApi: "sandbox-unknown" },
    );
    const reference = await read();
    expect(reference).toContain("browser=k — sandbox");
    expect(reference).toContain("browser=m — live page interpreter");
    expect(reference).toContain("browser=a — API unknown");
    expect(reference).toContain("browser=b — different API version");
    expect(reference).toContain("querySelector(selector: string): Promise<ElementHandle | null>");
    expect(reference).toContain("await field.fill(");
    expect(reference).not.toContain("#act");
    expect(calls).toEqual([]);
  });

  it("normalizes optional script descriptions, retaining the target and rejecting unusable labels", async () => {
    const { client, calls } = await connect();
    const args = { function: "(el) => el.textContent", ref: "e3", element: "Heading" };
    const run = (description?: string) =>
      client.callTool({ name: "browser_evaluate", arguments: { ...args, description } });
    await run("  Reading\n the heading  ");
    expect(calls[0]?.command).toEqual({ type: "browser_evaluate", ...args, description: "Reading the heading" });
    await run();
    expect(calls[1]?.command).toMatchObject(args);
    for (const bad of ["  ", "x".repeat(81)]) expect((await run(bad)).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("accepts a browser filter on the read-only inventory without selecting a tab", async () => {
    const { client, calls } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "browser_inventory");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const report = await client.callTool({ name: "browser_inventory", arguments: { browser: "k" } });
    expect(report.structuredContent).toEqual({ browsers: [] });
    expect(calls).toEqual([{ browser: "k", command: { type: "browser_inventory" } }]);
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
    await client.callTool({ name: "browser_close_tab", arguments: { tab: "k3" } });
    expect(calls).toEqual([
      { command: { type: "browser_done", message: "Token created" }, tab: undefined },
      { command: { type: "browser_snapshot", onlyInteractive: true }, tab: "3" },
      { command: { type: "browser_close_tab" }, tab: "k3" },
    ]);
  });

  it("removes a site's access in the named browser and unshares a tab, saying what is gone and what is left", async () => {
    const { client, calls } = await connect();
    const revoked = await client.callTool({ name: "browser_revoke_site", arguments: { site: "a.test", browser: "k" } });
    expect(text(revoked)).toBe([
      "Removed access to a.test.",
      "- Saved grants removed: *://a.test/*",
      "- Tabs no longer shared: tab=k3",
      "- Saved grants left: none",
      "- Tabs still shared: tab=k4",
    ].join("\n"));
    await client.callTool({ name: "browser_unshare_tab", arguments: { tab: "k3" } });
    expect(calls).toEqual([
      { command: { type: "browser_revoke_site", site: "a.test" }, browser: "k" },
      { command: { type: "browser_unshare_tab" }, tab: "k3" },
    ]);
  });

  it("words what an agent gave up by what it was", () => {
    const remaining = { savedGrants: ["*://a.test/*"], sharedTabs: [] };
    const nothing: AccessRevokedResult = { type: "access_revoked", removedGrants: [], unsharedTabs: [], remaining };
    expect(formatAccessRevoked({ ...nothing, site: "b.test" })).toMatch(/^There was no access to b\.test to remove\./);
    expect(formatAccessRevoked({ ...nothing, unsharedTabs: ["k3"] })).toBe(
      "Stopped sharing tab=k3.\n- Saved grants left: *://a.test/*\n- Tabs still shared: none",
    );
  });

  it("rejects commands that fail cross-field protocol rules without running them", async () => {
    const { client, calls } = await connect();
    const result = await client.callTool({ name: "browser_wait_for", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Error: Either access, time, text, or textGone must be provided");

    const mixed = await client.callTool({ name: "browser_wait_for", arguments: { access: true, text: "Hi" } });
    expect(mixed.isError).toBe(true);
    expect(text(mixed)).toContain("access cannot be combined with text or textGone");

    const tooLong = await client.callTool({ name: "browser_wait_for", arguments: { time: 120 } });
    expect(tooLong.isError).toBe(true);
    expect(text(tooLong)).toContain("at most 30 seconds");

    expect(calls).toEqual([]);

    const okAccess = await client.callTool({ name: "browser_wait_for", arguments: { access: true, tab: "k4", time: 120 } });
    expect(okAccess.isError).toBeFalsy();
    const stoppedSite = await client.callTool({ name: "browser_stop_site", arguments: { site: "a.test", browser: "k" } });
    expect(text(stoppedSite)).toContain("Stopped interacting with a.test");
    await client.callTool({ name: "browser_stop_tab", arguments: { tab: "k3" } });
    expect(calls).toEqual([
      { command: { type: "browser_wait_for", access: true, time: 120 }, tab: "k4" },
      { command: { type: "browser_stop_site", site: "a.test" }, browser: "k" },
      { command: { type: "browser_stop_tab" }, tab: "k3" },
    ]);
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
    await client.callTool({ name: "browser_open_tab", arguments: { url, foreground: true } });
    expect(calls).toEqual([
      { command: { type: "browser_open_tab", url }, browser: "k" },
      { command: { type: "browser_open_tab", url, foreground: true }, browser: undefined },
    ]);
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

  it("says which access the agent holds, for the page and for each tab", () => {
    const text = (grant?: TabGrant) => {
      const [content] = formatCommandOutcome({
        ok: true,
        result: { type: "snapshot", url: "https://app.a.test/x", title: "Settings", yaml: "- button", grant },
      }).content;
      return content?.type === "text" ? content.text : "";
    };
    expect(text("saved")).toContain("- Access: saved for app.a.test\n");
    expect(text("temporary")).toContain("- Access: this tab only, until it leaves the site\n");
    expect(text("permanent")).toContain("- Access: every site in this browser\n");
    // Agents before 0.15.0 do not say.
    expect(text()).not.toContain("Access");

    const [granted, paused] = LISTING.tabs;
    const tabs = formatSharedTabs({
      ...LISTING,
      tabs: [{ ...granted!, grant: "saved" }, { ...granted!, grant: "temporary" }, granted!, paused!],
    }).split("\n");
    expect(tabs[1]).toMatch(/tab=k3 — access: saved for a\.test$/);
    expect(tabs[2]).toMatch(/tab=k3 — access: this tab only, until it leaves the site$/);
    expect(tabs[3]).toMatch(/tab=k3$/);
    expect(tabs[4]).toMatch(/tab=k4 — paused, user click needed$/);
  });

  it("returns a screenshot as an image, followed by its note when it has one", () => {
    const shot = { type: "screenshot", mimeType: "image/png", base64: "AQID" } as const;
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    expect(formatCommandOutcome({ ok: true, result: shot })).toEqual({ content: [image] });
    expect(formatCommandOutcome({ ok: true, result: { ...shot, note: "Partly visible." } })).toEqual({
      content: [image, { type: "text", text: "- Note: Partly visible." }],
    });
  });

  it("formats errors, stopped, access_granted, and done results", () => {
    expect(
      formatCommandOutcome({ ok: false, error: { code: "TAB_NOT_FOUND", message: "Stopped" } }),
    ).toEqual({ isError: true, content: [{ type: "text", text: "Error [TAB_NOT_FOUND]: Stopped" }] });
    expect(formatCommandOutcome({ ok: true, result: { type: "done" } })).toEqual(
      textResult("- The user can see that you are done with this tab."),
    );
    expect(formatStopped({ type: "stopped", stoppedTabs: ["k3"], unsharedTabs: ["k3"] })).toContain(
      "Stopped interacting with tab=k3 (unshared; overlay and badge removed, saved site access kept).",
    );
    expect(formatStopped({ type: "stopped", site: "github.com", stoppedTabs: [], unsharedTabs: [] })).toBe(
      "No shared tabs were active on github.com.",
    );
    expect(
      formatAccessGranted({
        type: "access_granted",
        shareId: "k4",
        url: "https://github.com/settings",
        title: "Settings",
        grant: "saved",
      }),
    ).toContain("- Access: saved for github.com");
  });
});
