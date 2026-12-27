import { describe, expect, it, vi } from "vitest";
import type { TabSharingModel } from "../src/platform";
import { setupCommands } from "./command-harness";

async function setup(tabSharing: TabSharingModel = "chosen") {
  const parts = await setupCommands(tabSharing);
  const { browser, sharedTabs, run } = parts;
  return {
    ...parts,
    grants: () => browser.platform.tabs.grantedOrigins!(),
    sharedIds: async () => (await parts.store.read()).attachedTabs.map((tab) => tab.tabId),
    notices: async () => (await parts.store.read()).accessRemovals,
    open: (url: string) => run({ type: "browser:command", command: { type: "browser_open_tab", url } }),
    waitAccess: (tabId?: number, timeoutMs = 5_000) =>
      run({ type: "tab:wait_access", ...(tabId !== undefined ? { tabId } : {}), timeoutMs }),
    stopTab: (tabId: number) => run({ type: "tab:command", tabId, command: { type: "browser_stop_tab" } }),
    stopSite: (site: string) => run({ type: "browser:command", command: { type: "browser_stop_site", site } }),
    snapshot: (tabId: number) => run({ type: "tab:command", tabId, command: { type: "browser_snapshot" } }),
  };
}

describe("event-driven tab:wait_access", () => {
  it("resolves immediately when the tab already has access", async () => {
    const { browser, sharedTabs, waitAccess } = await setup();
    browser.grantedOrigins.add("*://github.com");
    browser.openTab(1, "https://github.com/settings/billing");
    await sharedTabs.attach(await browser.platform.tabs.get(1));

    const res = await waitAccess(1, 5_000);
    expect(res).toMatchObject({
      type: "tab:wait_access:result",
      tabId: 1,
      shareId: "k1",
      granted: true,
      url: "https://github.com/settings/billing",
      grant: "saved",
    });
  });

  it("wakes immediately when the user grants saved site access via permissions.onAdded", async () => {
    const { browser, sharedTabs, open, waitAccess } = await setup();
    const opened = await open("https://github.com/settings/billing/plans");
    expect(opened).toMatchObject({
      type: "tab_opened",
      activeTabGranted: false,
      note: expect.stringContaining("loopin wait --access"),
    });
    const tabId = opened.type === "tab_opened" ? opened.tabId : -1;

    const waiting = waitAccess(tabId, 5_000);
    await new Promise((r) => setTimeout(r, 20));

    // User approves "Allow this site" in Chrome.
    browser.grantedOrigins.add("*://github.com");
    browser.tabsById.get(tabId)!.granted = true;
    await sharedTabs.handleHostPermissionsAdded(["*://github.com/*"]);

    expect(await waiting).toMatchObject({
      type: "tab:wait_access:result",
      tabId,
      granted: true,
      url: "https://github.com/settings/billing/plans",
      grant: "saved",
    });
  });

  it("wakes immediately when the user grants temporary activeTab access via popup resume", async () => {
    const { browser, sharedTabs, open, waitAccess } = await setup();
    const opened = await open("https://temp.example.com/page");
    const tabId = opened.type === "tab_opened" ? opened.tabId : -1;

    const waiting = waitAccess(tabId, 5_000);
    await new Promise((r) => setTimeout(r, 20));

    // User clicks Extensions -> loopin on the paused tab.
    browser.tabsById.get(tabId)!.granted = true;
    await sharedTabs.reconcileTab(tabId);

    expect(await waiting).toMatchObject({
      type: "tab:wait_access:result",
      tabId,
      granted: true,
      url: "https://temp.example.com/page",
      grant: "temporary",
    });
  });

  it("wakes immediately with TAB_NOT_FOUND if the tab is closed or cancelled while waiting", async () => {
    const { browser, sharedTabs, open, waitAccess } = await setup();
    const openedA = await open("https://close.example.com/");
    const tabA = openedA.type === "tab_opened" ? openedA.tabId : -1;
    const waitClose = waitAccess(tabA, 5_000);
    await new Promise((r) => setTimeout(r, 15));
    browser.tabsById.delete(tabA);
    await sharedTabs.handleTabRemoved(tabA);
    expect(await waitClose).toMatchObject({
      type: "tab:command:error",
      error: { code: "TAB_NOT_FOUND", message: expect.stringContaining("closed") },
    });

    const openedB = await open("https://cancel.example.com/");
    const tabB = openedB.type === "tab_opened" ? openedB.tabId : -1;
    const waitCancel = waitAccess(tabB, 5_000);
    await new Promise((r) => setTimeout(r, 15));
    await sharedTabs.detach(tabB, { clearOverlay: true, reason: "user_stopped" });
    expect(await waitCancel).toMatchObject({
      type: "tab:command:error",
      error: { code: "TAB_NOT_FOUND", message: expect.stringContaining("stopped sharing") },
    });
  });

  it("returns granted=false when the slice timeout expires while still paused", async () => {
    const { open, waitAccess } = await setup();
    const opened = await open("https://still-paused.example.com/");
    const tabId = opened.type === "tab_opened" ? opened.tabId : -1;

    const res = await waitAccess(tabId, 40);
    expect(res).toMatchObject({
      type: "tab:wait_access:result",
      tabId,
      granted: false,
    });
  });
});

describe("stopping interaction so overlay pill and badge go away immediately", () => {
  it("stops a single Chrome tab cleanly: destroys overlay without farewell, clears badge, unshares tab, and keeps saved site grant", async () => {
    const { browser, sharedTabs, stopTab, snapshot, grants, sharedIds, notices } = await setup("chosen");
    browser.grantedOrigins.add("*://github.com");
    browser.openTab(1, "https://github.com/settings/billing");
    browser.openTab(2, "https://other.test/");
    await sharedTabs.attach(await browser.platform.tabs.get(1));
    await sharedTabs.attach(await browser.platform.tabs.get(2));
    await snapshot(1);

    const stopped = await stopTab(1);
    expect(stopped).toMatchObject({
      type: "tab:command:result",
      tabId: 1,
      shareId: "k1",
      result: { type: "stopped", stoppedTabs: ["k1"], unsharedTabs: ["k1"] },
    });

    // Tab stays open, saved grant stays intact, no popup revocation banner, overlay destroyed with NO farewell.
    expect(browser.tabsById.has(1)).toBe(true);
    expect(await grants()).toEqual(["*://github.com/*"]);
    expect(await sharedIds()).toEqual([2]);
    expect(await notices()).toEqual([]);
    expect(browser.callsTo("destroyOverlay").filter((c) => c.tabId === 1)).toEqual([
      { tabId: 1, method: "destroyOverlay", args: [] },
    ]);
    // Toolbar indicator for tab 1 was reset to null (badge cleared).
    expect(browser.toolbarRenders.filter((r) => r.tabId === 1).at(-1)?.state).toBeNull();
  });

  it("stops a paused Chrome tab and withdraws its host access request", async () => {
    const { browser, open, stopTab, sharedIds } = await setup("chosen");
    const opened = await open("https://new-site.test/page");
    const tabId = opened.type === "tab_opened" ? opened.tabId : -1;
    await vi.waitFor(() => expect(browser.siteRequests.has(tabId)).toBe(true));

    expect(await stopTab(tabId)).toMatchObject({
      type: "tab:command:result",
      result: { type: "stopped", stoppedTabs: [`k${tabId}`], unsharedTabs: [`k${tabId}`] },
    });
    expect(browser.siteRequests.has(tabId)).toBe(false);
    expect(await sharedIds()).toEqual([]);
  });

  it("stops every shared tab on a website without removing saved site permissions", async () => {
    const { browser, sharedTabs, stopSite, snapshot, grants, sharedIds, notices } = await setup("chosen");
    browser.grantedOrigins.add("*://github.com").add("*://www.github.com").add("*://other.test");
    browser.openTab(1, "https://github.com/a");
    browser.openTab(2, "https://www.github.com/b");
    browser.openTab(3, "https://other.test/");
    for (const id of [1, 2, 3]) await sharedTabs.attach(await browser.platform.tabs.get(id));
    await snapshot(1);
    await snapshot(2);

    expect(await stopSite("https://github.com/settings/billing")).toEqual({
      type: "stopped",
      site: "github.com",
      stoppedTabs: ["k1", "k2"],
      unsharedTabs: ["k1", "k2"],
    });
    expect(await sharedIds()).toEqual([3]);
    expect(await grants()).toEqual(["*://github.com/*", "*://www.github.com/*", "*://other.test/*"]);
    expect(await notices()).toEqual([]);
    expect(browser.callsTo("destroyOverlay").map((c) => ({ tabId: c.tabId, args: c.args }))).toEqual([
      { tabId: 1, args: [] },
      { tabId: 2, args: [] },
    ]);
  });

  it("clears overlay and activity badge on everyTab browsers (Loopin Browser) without refusing", async () => {
    const { browser, sharedTabs, stopTab, stopSite, snapshot, sharedIds, store } = await setup("everyTab");
    browser.openTab(1, "https://github.com/a");
    browser.openTab(2, "https://github.com/b");
    for (const id of [1, 2]) await sharedTabs.attach(await browser.platform.tabs.get(id));
    await snapshot(1);
    await snapshot(2);

    expect((await store.read()).attachedTabs[0]?.activity).toBeDefined();

    expect(await stopTab(1)).toMatchObject({
      type: "tab:command:result",
      result: { type: "stopped", stoppedTabs: ["k1"], unsharedTabs: [] },
    });
    expect((await store.read()).attachedTabs.find((t) => t.tabId === 1)?.activity).toBeUndefined();
    expect(browser.callsTo("destroyOverlay").filter((c) => c.tabId === 1)).toEqual([
      { tabId: 1, method: "destroyOverlay", args: [] },
    ]);
    // Every tab remains shared in Loopin Browser, and badge returns to idle (not QRY/ACT/DONE).
    expect(await sharedIds()).toEqual([1, 2]);
    expect(browser.toolbarRenders.filter((r) => r.tabId === 1).at(-1)?.state?.mode).toBe("idle");

    expect(await stopSite("github.com")).toEqual({
      type: "stopped",
      site: "github.com",
      stoppedTabs: ["k1", "k2"],
      unsharedTabs: [],
    });
    expect((await store.read()).attachedTabs.every((t) => t.activity === undefined)).toBe(true);
  });

  it("rejects invalid site patterns on stop-site", async () => {
    const { stopSite } = await setup("chosen");
    expect(await stopSite("*.example.com")).toMatchObject({
      type: "browser:command:error",
      error: { code: "EXECUTION_FAILED", message: expect.stringContaining("not a single website") },
    });
  });
});
