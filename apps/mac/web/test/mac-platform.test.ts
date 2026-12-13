import { PAGE_RUNTIME_VERSION, startAgent, type Agent } from "@loopin/browser-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoopinCore } from "../src/host-bridge";
import { createMacPlatform } from "../src/mac-platform";
import { FakeBridge } from "./fake-bridge";

/** A minimal page runtime: what `page-runtime.js` installs, for the methods these tests call. */
const FAKE_RUNTIME = `
  window.__loopinInjections = (window.__loopinInjections ?? 0) + 1;
  window.__loopin = {
    version: ${PAGE_RUNTIME_VERSION},
    snapshot: () => ({ ok: true, result: { type: "snapshot", url: "https://a.test/", title: "A", yaml: "- button \\"Go\\" [ref=e1]" } }),
    destroyOverlay: () => { window.__loopinOverlayDestroyed = true; return { ok: true }; },
    syncRecent: () => ({ ok: true }),
  };
`;

function setup(loadPageRuntime = vi.fn(async () => FAKE_RUNTIME)) {
  const bridge = new FakeBridge();
  const coreSlot: { __loopinCore?: LoopinCore } = {};
  const platform = createMacPlatform({ bridge, coreSlot, loadPageRuntime });
  return { bridge, coreSlot, platform, loadPageRuntime };
}

describe("Mac platform", () => {
  it("identifies the app, its permanent tab access, and that it shares every tab with no Stop", () => {
    const { platform } = setup();
    expect(platform.browserName).toBe("Loopin");
    expect(platform.tabAccess).toBe("permanent");
    expect(platform.tabSharing).toBe("everyTab");
    expect(platform.channel.onStopRequested).toBeUndefined();
  });

  it("words its own update prompts: the backend's names the Chrome extension and its store page", () => {
    const { platform } = setup();
    expect(platform.distribution).toEqual({
      productName: "Mac app",
      shortProductName: "app",
      updateUrl: null,
      usesBackendUpgradePrompt: false,
    });
  });

  it("stores JSON the way chrome.storage does, dropping undefined members", async () => {
    const { bridge, platform } = setup();
    await platform.storage.set({ a: { keep: 1, drop: undefined }, b: [1, "x"] });
    expect(await platform.storage.get(["a", "b", "missing"])).toEqual({ a: { keep: 1 }, b: [1, "x"] });
    await platform.storage.remove(["a"]);
    expect([...bridge.storage.keys()]).toEqual(["b"]);
  });

  it("maps tabs, the launch session and tab events", async () => {
    const { bridge, platform } = setup();
    bridge.openTab(3, "https://a.test/", "A");
    bridge.activeTabId = 3;

    expect(await platform.tabs.sessionId()).toBe("launch-1");
    expect(await platform.tabs.get(3)).toEqual({
      tabId: 3,
      windowId: 1,
      url: "https://a.test/",
      title: "A",
      favIconUrl: undefined,
      status: "complete",
      active: true,
    });
    await expect(platform.tabs.get(9)).rejects.toThrow("No tab with id 9");

    bridge.openTab(4, "https://c.test/", "C");
    expect((await platform.tabs.list()).map((t) => [t.tabId, t.url])).toEqual([
      [3, "https://a.test/"],
      [4, "https://c.test/"],
    ]);

    const updates: unknown[] = [];
    const removed: number[] = [];
    platform.tabs.onUpdated((tabId, change, tab) => updates.push({ tabId, change, url: tab.url }));
    const unsubscribe = platform.tabs.onRemoved((tabId) => removed.push(tabId));

    const tab = { tabId: 3, windowId: 1, url: "https://b.test/", title: "B", status: "loading" as const, active: true };
    bridge.emit("tabs.updated", { tabId: 3, changeInfo: { status: "loading" }, tab });
    bridge.emit("tabs.removed", { tabId: 3 });
    unsubscribe();
    bridge.emit("tabs.removed", { tabId: 4 });

    expect(updates).toEqual([{ tabId: 3, change: { status: "loading" }, url: "https://b.test/" }]);
    expect(removed).toEqual([3]);
  });

  it("opens and navigates tabs through the bridge", async () => {
    const { bridge, platform } = setup();
    bridge.openTab(1, "https://a.test/");
    await platform.tabs.create("https://bouncer.test/device?code=X");
    await platform.tabs.navigate(1, "https://c.test/");
    expect(bridge.callsTo("tabs.create")).toEqual([{ url: "https://bouncer.test/device?code=X" }]);
    expect(bridge.tabs.get(1)?.url).toBe("https://c.test/");
  });

  it("opens distinct background workspace tabs without changing the foreground tab", async () => {
    const { bridge, platform } = setup();
    bridge.openTab(1, "https://a.test/");
    bridge.activeTabId = 1;
    const url = "https://same.test/";
    const tabs = await Promise.all([platform.tabs.create(url, { background: true }), platform.tabs.create(url, { background: true })]);
    expect(tabs.map((tab) => tab.tabId)).toEqual([2, 3]);
    expect(bridge.activeTabId).toBe(1);
    expect(bridge.callsTo("tabs.create")).toEqual([{ url, active: false }, { url, active: false }]);
  });

  it("injects the page runtime into the page world once per document, loading its source once", async () => {
    const { bridge, platform, loadPageRuntime } = setup();
    const tab = bridge.openTab(1, "https://a.test/");

    await platform.scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION);
    await platform.scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION);
    expect(tab.world.__loopinInjections).toBe(1);

    const snap = await platform.scripting.callRuntime(1, "snapshot", [false, null, true], "error");
    expect(snap).toMatchObject({ ok: true, result: { type: "snapshot", title: "A" } });

    // A new document has no runtime; the source is not fetched again.
    const next = bridge.openTab(2, "https://b.test/");
    expect(await platform.scripting.callRuntime(2, "destroyOverlay", [], "skip")).toBeNull();
    await platform.scripting.ensureRuntime(2, PAGE_RUNTIME_VERSION);
    expect(next.world.__loopinInjections).toBe(1);
    expect(loadPageRuntime).toHaveBeenCalledTimes(1);
    expect(bridge.callsTo("tabs.evaluate").every((p) => !("world" in p))).toBe(true);
  });

  it("retries loading the page runtime after a failed load", async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(FAKE_RUNTIME);
    const { bridge, platform } = setup(load);
    bridge.openTab(1, "https://a.test/");
    await expect(platform.scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION)).rejects.toThrow("offline");
    await platform.scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("renders the toolbar indicator with the dot flattened to its color", async () => {
    const { bridge, platform } = setup();
    bridge.openTab(4, "https://a.test/");
    await platform.toolbar.render(4, {
      mode: "active-mutation",
      agent: "research",
      badgeText: "ACT",
      badgeColor: "#7c3aed",
      title: "loopin — Agent acting: Clicking",
      dot: { color: "#a855f7", ringColor: "#e9d5ff", pulse: true },
      pulsePhase: 1,
    });
    await platform.toolbar.render(null, null);
    expect(bridge.indicators.get(4)).toEqual({
      agent: "research",
      dot: "#a855f7",
      badgeText: "ACT",
      badgeColor: "#7c3aed",
      title: "loopin — Agent acting: Clicking",
      pulsePhase: 1,
    });
    expect(bridge.indicators.get(null)).toBeNull();
  });

  it("exposes the request handler as window.__loopinCore for the popup's core.request", async () => {
    const { coreSlot, platform } = setup();
    const unsubscribe = platform.channel.onRequest(async (request) => ({ ok: false, error: `no ${request.type}` }));
    expect(await coreSlot.__loopinCore?.handleRequest({ type: "get_state" })).toEqual({ ok: false, error: "no get_state" });
    unsubscribe();
    expect(coreSlot.__loopinCore).toBeUndefined();
  });

  it("captures background tabs without selecting them, passing quality for JPEG only", async () => {
    const { bridge, platform } = setup();
    bridge.openTab(5, "https://a.test/");
    expect(await platform.captureScreenshot(5, "jpeg", 50)).toBe("jpeg:50");
    expect(await platform.captureScreenshot(5, "png")).toBe("png:-");
    expect(bridge.callsTo("tabs.activate")).toEqual([]);
  });
});

describe("the agent core on the Mac platform", () => {
  let agent: Agent | null = null;

  afterEach(() => {
    agent?.stop();
    agent = null;
    vi.unstubAllGlobals();
  });

  /** A signed-in agent (its WebSocket never opens) in an app with tab 7 open. */
  async function signedInAgent() {
    vi.stubGlobal(
      "WebSocket",
      class {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        readyState = 0;
        addEventListener() {}
        close() {}
      },
    );
    const { bridge, coreSlot, platform } = setup();
    bridge.storage.set("loopin_bouncer_session", {
      kind: "device",
      user: { sub: "u" },
      accessToken: "a",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
      deviceCert: "c",
      deviceId: "d",
      deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
      fingerprint: "f",
    });
    bridge.openTab(7, "https://a.test/", "A");
    agent = startAgent(platform);
    await agent.ready;
    return { bridge, coreSlot, platform };
  }

  const sharedTabIds = async (coreSlot: { __loopinCore?: LoopinCore }): Promise<number[]> => {
    const response = (await coreSlot.__loopinCore!.handleRequest({ type: "get_state" })) as {
      data: { attachedTabs: Array<{ tabId: number }> };
    };
    return response.data.attachedTabs.map((t) => t.tabId);
  };

  it("shares every tab, open or opened later, and marks each with its own indicator state", async () => {
    const { bridge, coreSlot } = await signedInAgent();
    expect(await sharedTabIds(coreSlot)).toEqual([7]);
    await vi.waitFor(() => expect(bridge.indicators.get(7)).toMatchObject({ badgeText: expect.any(String) }));

    const opened = bridge.openTab(8, "https://b.test/", "B");
    bridge.emit("tabs.updated", { tabId: 8, changeInfo: { status: "loading" }, tab: opened });

    await vi.waitFor(async () => expect(await sharedTabIds(coreSlot)).toEqual([7, 8]));
    await vi.waitFor(() => expect(bridge.indicators.get(8)).toMatchObject({ badgeText: expect.any(String) }));
  });

  it("forgets shared tabs after a relaunch, when tab ids start over", async () => {
    const { bridge } = await signedInAgent();
    agent?.stop();

    // The new launch has tabs of its own, numbered from scratch.
    bridge.sessionId = "launch-2";
    bridge.tabs.clear();
    bridge.indicators.clear();
    bridge.openTab(1, "https://b.test/", "B");
    const coreSlot: { __loopinCore?: LoopinCore } = {};
    agent = startAgent(createMacPlatform({ bridge, coreSlot, loadPageRuntime: async () => FAKE_RUNTIME }));
    await agent.ready;

    expect(await coreSlot.__loopinCore!.handleRequest({ type: "get_state" })).toMatchObject({
      ok: true,
      data: { attachedTabs: [{ tabId: 1, url: "https://b.test/" }] },
    });
    expect(await sharedTabIds(coreSlot)).toEqual([1]);
    expect(bridge.indicators.has(7)).toBe(false);
  });
});
