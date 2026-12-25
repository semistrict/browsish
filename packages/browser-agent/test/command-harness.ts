import { onTestFinished, vi } from "vitest";
import { resolveAgentConfig } from "../src/config";
import { createAccessRevocation } from "../src/core/access-revocation";
import { createCommandRunner } from "../src/core/commands";
import type { Connection } from "../src/core/connection";
import { createActivityIndicators } from "../src/core/indicators";
import { createSharedTabs } from "../src/core/shared-tabs";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { TabSharingModel } from "../src/platform";
import { createAgentStore } from "../src/state/store";
import { createPageRuntimeClient } from "../src/tabs/page-runtime-client";
import { createTabCommandExecutor } from "../src/tabs/tab-actions";
import { FakeBrowser } from "./fake-browser";

/** The parts of an agent that run commands, on a fake browser with the prefix `k`. */
export async function setupCommands(tabSharing: TabSharingModel) {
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
  const executor = createTabCommandExecutor(platform, runtime);
  const sharedTabs = createSharedTabs(ctx, {
    connection, indicators, runtime,
    onTabForgotten: (tabId) => executor.forgetTab?.(tabId),
    onSiteAccessRemoved: () => executor.forgetSnapshots?.(),
  });
  const revocation = createAccessRevocation(ctx, { sharedTabs });
  const runner = createCommandRunner(ctx, { connection, indicators, sharedTabs, revocation, executor });
  return { browser, store, connection, sharedTabs, indicators, run: runner.executeEncryptedRpc };
}
