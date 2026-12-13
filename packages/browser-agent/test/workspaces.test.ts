import { agentColor, EncryptedRpcRequestSchema } from "@loopin/protocol";
import { describe, expect, it, vi } from "vitest";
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
    disconnect() {}, send: vi.fn(() => true),
  };
  const indicators = createActivityIndicators(ctx, () => "connected");
  const sharedTabs = createSharedTabs(ctx, { connection, indicators, runtime });
  const executor = createTabCommandExecutor(platform, runtime);
  const runner = createCommandRunner(ctx, { connection, indicators, sharedTabs, executor });
  return { browser, connection, sharedTabs, indicators, run: runner.executeEncryptedRpc };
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

  it("distinguishes equal URLs, colors each workspace locally, and rejects recycled IDs", async () => {
    const { browser, connection, sharedTabs, indicators, run } = await setup("everyTab");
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
      await sharedTabs.announceAll();
      const hosted = JSON.stringify(vi.mocked(connection.send).mock.calls);
      expect(hosted).toContain("tab:attached");
      expect(hosted).not.toMatch(/frontend|research|docs/);
    } finally {
      indicators.stop();
    }
  });
});
