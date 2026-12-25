import { agentColor, EncryptedRpcRequestSchema } from "@loopin/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAgentConfig } from "../src/config";
import { createCommandRunner } from "../src/core/commands";
import type { Connection } from "../src/core/connection";
import { createActivityIndicators } from "../src/core/indicators";
import { createSharedTabs } from "../src/core/shared-tabs";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import { createAgentStore } from "../src/state/store";
import { createPageRuntimeClient } from "../src/tabs/page-runtime-client";
import { createTabCommandExecutor } from "../src/tabs/tab-actions";
import { FakeBrowser } from "./fake-browser";

async function setup(tabSharing: "chosen" | "everyTab") {
  const browser = new FakeBrowser(tabSharing === "chosen" ? "activeTab" : "permanent", PAGE_RUNTIME_VERSION, { tabSharing });
  const { platform } = browser;
  const store = createAgentStore(platform.storage, platform.tabs.sessionId);
  browser.storageData.set("loopin_bouncer_session", { kind: "device" });
  await store.saveBrowserPrefix("k");
  const ctx = { platform, store, config: resolveAgentConfig(), lastError: null };
  const runtime = createPageRuntimeClient(platform);
  const connection: Connection = {
    status: "connected", upgradeRequired: null, ensureConnected: async () => {},
    checkHealth() {}, disconnect() {}, send: vi.fn(() => true),
  };
  const indicators = createActivityIndicators(ctx, () => "connected");
  onTestFinished(() => indicators.stop());
  const sharedTabs = createSharedTabs(ctx, { connection, indicators, runtime });
  const executor = createTabCommandExecutor(platform, runtime);
  const runner = createCommandRunner(ctx, { connection, indicators, sharedTabs, executor });
  return { browser, store, connection, sharedTabs, indicators, run: runner.executeEncryptedRpc };
}

const open = { type: "browser:command", command: { type: "browser_open_tab", url: "https://example.com/" }, agent: "frontend" } as const;

describe("agent workspaces", () => {
  it("keeps new Chrome tabs paused until site access is approved", async () => {
    const { browser, run } = await setup("chosen");
    expect(await run(open)).toMatchObject({ type: "tab_opened", activeTabGranted: false });
    expect(await run({ type: "tab:command", tabId: 1, agent: "frontend", command: { type: "browser_snapshot" } }))
      .toMatchObject({ type: "tab:command:error", error: { code: "ACTIVE_TAB_REQUIRED" } });
    expect(browser.runtimeCalls).toHaveLength(0);
    expect(EncryptedRpcRequestSchema.safeParse({ ...open, command: { ...open.command, url: "file:///test" } }).success).toBe(false);
    expect(EncryptedRpcRequestSchema.safeParse({ ...open, agent: "../bad" }).success).toBe(false);
  });

  it.each(["saved", "temporary"] as const)("tells the agent that access to a tab is %s", async (grant) => {
    const { browser, run, sharedTabs } = await setup("chosen");
    browser.openTab(5, "https://app.example.com/home");
    if (grant === "saved") browser.grantedOrigins.add("https://app.example.com");
    await sharedTabs.attach(await browser.platform.tabs.get(5));

    expect(await run({ type: "tabs:list" })).toMatchObject({ tabs: [{ tabId: 5, grant }] });
    expect(await run({ type: "tab:command", tabId: 5, command: { type: "browser_snapshot" } }))
      .toMatchObject({ type: "tab:command:result", result: { type: "snapshot", grant } });

    // A paused tab has no access to describe.
    browser.tabsById.get(5)!.granted = false;
    await sharedTabs.reconcileTab(5);
    const paused = await run({ type: "tabs:list" });
    expect(paused).toMatchObject({ tabs: [{ activeTabGranted: false }] });
    expect(paused.type === "tabs:list" && paused.tabs[0]!.grant).toBeUndefined();
  });

  it("tracks reloads privately and invalidates watches on cross-origin navigation and re-sharing", async () => {
    const { browser, store, run, sharedTabs, connection, indicators } = await setup("everyTab");
    try {
      await run(open);
      const listing = async () => {
        const result = await run({ type: "tabs:list" });
        if (result.type !== "tabs:list") throw new Error("Expected tabs");
        return result.tabs[0]!;
      };
      const first = await listing();
      expect(first).toMatchObject({ shareEpoch: expect.any(String), loadRevision: 0 });
      const live = await browser.platform.tabs.get(1);
      await sharedTabs.handleTabUpdated(1, { title: "new" }, live);
      expect((await listing()).loadRevision).toBe(0);
      await sharedTabs.handleTabUpdated(1, { status: "complete" }, live);
      expect(await listing()).toMatchObject({ shareEpoch: first.shareEpoch, loadRevision: 1 });
      const url = "https://other.example/";
      await sharedTabs.handleTabUpdated(1, { url }, { ...live, url });
      await sharedTabs.handleTabUpdated(1, { url: live.url }, live);
      const next = await listing();
      expect(next.shareEpoch).not.toBe(first.shareEpoch);
      await sharedTabs.detach(1, { clearOverlay: false });
      await sharedTabs.attach(live);
      expect((await listing()).shareEpoch).not.toBe(next.shareEpoch);
      expect(await run({
        type: "tab:command", tabId: 1, shareEpoch: next.shareEpoch, command: { type: "browser_evaluate", function: "() => 1" },
      })).toMatchObject({ type: "tab:command:error", error: { code: "TAB_NOT_FOUND" } });
      expect(browser.callsTo("evaluate")).toHaveLength(0);
      await store.saveE2eeOnly(false);
      await sharedTabs.announceAll();
      expect(JSON.stringify(vi.mocked(connection.send).mock.calls)).not.toMatch(/shareEpoch|loadRevision/);
    } finally {
      indicators.stop();
    }
  });

  it("cancels an approved action if sharing stops while the command is starting", async () => {
    const { browser, run, sharedTabs, indicators } = await setup("everyTab");
    try {
      await run(open);
      const { shareEpoch } = sharedTabs.tracking(1);
      vi.spyOn(indicators, "refresh").mockImplementationOnce(() => sharedTabs.detach(1, { clearOverlay: false }));
      expect(await run({
        type: "tab:command", tabId: 1, shareEpoch, command: { type: "browser_evaluate", function: "() => 1" },
      })).toMatchObject({ type: "tab:command:error", error: { code: "TAB_NOT_FOUND" } });
      expect(browser.callsTo("evaluate")).toHaveLength(0);
    } finally {
      indicators.stop();
    }
  });

  describe("closing tabs", () => {
    const close = (tabId: number, agent?: string) =>
      ({ type: "tab:command", tabId, agent, command: { type: "browser_close_tab" } }) as const;
    const refused = (code: string) => ({ type: "tab:command:error", error: { code } });

    for (const sharing of ["chosen", "everyTab"] as const) {
      it(`lets an agent close only the tabs it opened (${sharing})`, async () => {
        const { browser, store, sharedTabs, run } = await setup(sharing);
        browser.openTab(1, "https://user.test/", "User's tab");
        await sharedTabs.attach(await browser.platform.tabs.get(1));
        expect(await run(open)).toMatchObject({ type: "tab_opened", tabId: 2 });

        // Working in the user's tab does not make it the agent's.
        await run({ type: "tab:command", tabId: 1, agent: "frontend", command: { type: "browser_snapshot" } });
        expect(await run(close(1, "frontend"))).toMatchObject(refused("TAB_NOT_OWNED"));
        expect(await run(close(2, "research"))).toMatchObject(refused("TAB_NOT_OWNED"));
        expect(await run(close(2))).toMatchObject(refused("TAB_NOT_OWNED"));
        expect([...browser.tabsById.keys()]).toEqual([1, 2]);

        // On "chosen" hosts the new tab still awaits site access, which closing does not need.
        expect(await run(close(2, "frontend"))).toMatchObject({
          type: "tab:command:result", result: { type: "tab_closed", shareId: "k2" },
        });
        expect([...browser.tabsById.keys()]).toEqual([1]);
        expect((await store.read()).attachedTabs.map((tab) => tab.tabId)).toEqual([1]);
        expect(await run(close(2, "frontend"))).toMatchObject(refused("TAB_NOT_FOUND"));
      });
    }

    it("keeps ownership across reloads and tab replacement, until the user stops sharing", async () => {
      const { browser, sharedTabs, run } = await setup("everyTab");
      browser.openTab(1, "https://user.test/", "User's tab");
      await run(open);
      await run({ ...open, agent: "research" });
      await sharedTabs.attach(await browser.platform.tabs.get(2));
      browser.replaceTab(2, 20);
      await sharedTabs.handleTabReplaced(20, 2);
      expect(await run(close(20, "frontend"))).toMatchObject({ result: { type: "tab_closed" } });

      await sharedTabs.detach(3, { clearOverlay: false });
      await sharedTabs.attach(await browser.platform.tabs.get(3));
      expect(await run(close(3, "research"))).toMatchObject(refused("TAB_NOT_OWNED"));
    });

    it("leaves a window's last tab open and keeps the tab when the browser cannot close it", async () => {
      const { browser, store, run } = await setup("everyTab");
      await run(open);
      expect(await run(close(1, "frontend"))).toMatchObject(refused("EXECUTION_FAILED"));
      browser.openTab(2, "https://user.test/").windowId = 2;
      expect(await run(close(1, "frontend"))).toMatchObject(refused("EXECUTION_FAILED"));

      browser.openTab(3, "https://user.test/");
      vi.spyOn(browser.platform.tabs, "close").mockRejectedValueOnce(new Error("held open"));
      expect(await run(close(1, "frontend"))).toMatchObject({ type: "tab:command:error" });
      expect((await store.read()).attachedTabs.map((tab) => tab.tabId)).toContain(1);
      expect(await run(close(1, "frontend"))).toMatchObject({ result: { type: "tab_closed" } });
    });
  });

  it("distinguishes equal URLs, colors each workspace locally, and rejects recycled IDs", async () => {
    const { browser, store, connection, sharedTabs, indicators, run } = await setup("everyTab");
    try {
      const [a, b] = await Promise.all([run(open), run({ ...open, agent: "research" })]);
      expect(a).toMatchObject({ type: "tab_opened", shareId: "k1", browserSessionId: "session-1" });
      expect(b).toMatchObject({ type: "tab_opened", shareId: "k2" });
      expect(await run({ type: "tabs:list" })).toMatchObject({
        tabs: [{ agent: "frontend" }, { agent: "research" }],
      });
      const request = { type: "tab:command", tabId: 1, command: { type: "browser_snapshot" }, agent: "docs" } as const;
      expect(await run({ ...request, browserSessionId: "prior" })).toMatchObject({
        type: "tab:command:error", error: { code: "TAB_NOT_FOUND" },
      });
      expect(browser.runtimeCalls).toHaveLength(0);
      expect(await run({ ...request, browserSessionId: "session-1" })).toMatchObject({
        type: "tab:command:result", tabId: 1, browserSessionId: "session-1",
      });
      for (const [tabId, name] of [[1, "docs"], [2, "research"]] as const) {
        expect(browser.toolbarRenders.findLast((render) => render.tabId === tabId)?.state).toMatchObject({
          agent: name, title: expect.stringContaining(name), dot: { color: agentColor(name) },
        });
      }
      await store.saveE2eeOnly(false);
      await sharedTabs.announceAll();
      const hosted = JSON.stringify(vi.mocked(connection.send).mock.calls);
      expect(hosted).toContain("tab:attached");
      expect(hosted).not.toMatch(/frontend|research|docs/);
    } finally {
      indicators.stop();
    }
  });
});
