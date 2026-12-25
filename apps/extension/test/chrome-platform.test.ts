import { EXTENSION_STORE_URL } from "@loopin/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSISH_AUTH_HANDOFF_MESSAGE,
  BROWSISH_HANDOFF_PROGRESS_MESSAGE,
} from "../src/chrome-messages";
import { createChromePlatform } from "../src/chrome-platform";
import { PENDING_HANDOFF_STORAGE_KEY } from "../src/session-export";

type MessageSenderStub = {
  tab?: { id?: number; incognito?: boolean };
  origin?: string;
  url?: string;
  frameId?: number;
};
type MessageListener = (message: unknown, sender: MessageSenderStub, sendResponse: (r: unknown) => void) => unknown;

function stubChrome() {
  const messageListeners = new Set<MessageListener>();
  const externalMessageListeners = new Set<MessageListener>();
  const permissionAddedListeners = new Set<(permissions: { origins?: string[] }) => void>();
  const tabReplacedListeners = new Set<(addedTabId: number, removedTabId: number) => void>();
  const chromeStub = {
    runtime: {
      onMessage: {
        addListener: (l: MessageListener) => messageListeners.add(l),
        removeListener: (l: MessageListener) => messageListeners.delete(l),
      },
      onMessageExternal: {
        addListener: (l: MessageListener) => externalMessageListeners.add(l),
        removeListener: (l: MessageListener) => externalMessageListeners.delete(l),
      },
      getManifest: () => ({ action: { default_title: "loopin — Control Active Tab" } }),
      getURL: vi.fn((path: string) => `chrome-extension://ext-id/${path}`),
      sendMessage: vi.fn(async () => undefined),
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
      setBadgeTextColor: vi.fn(async () => undefined),
      setTitle: vi.fn(async () => undefined),
      setIcon: vi.fn(async () => undefined),
    },
    permissions: {
      contains: vi.fn(async () => true),
      removeHostAccessRequest: vi.fn(async (_request: { tabId: number }) => undefined),
      remove: vi.fn(async (_permissions: { origins?: string[] }) => true),
      onAdded: {
        addListener: (l: (p: { origins?: string[] }) => void) => permissionAddedListeners.add(l),
        removeListener: (l: (p: { origins?: string[] }) => void) => permissionAddedListeners.delete(l),
      },
    },
    scripting: {
      executeScript: vi.fn(async (): Promise<Array<{ frameId: number; result: unknown }>> => [
        { frameId: 0, result: true },
      ]),
    },
    storage: {
      session: {
        data: {} as Record<string, unknown>,
        get: vi.fn(async (key: string) => (key in chromeStub.storage.session.data ? { [key]: chromeStub.storage.session.data[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => Object.assign(chromeStub.storage.session.data, items)),
        remove: vi.fn(async (key: string) => {
          delete chromeStub.storage.session.data[key];
        }),
      },
    },
    tabs: {
      get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 9, index: 2, active: true, status: "complete" })),
      create: vi.fn(async (props: { windowId?: number }) => ({ id: 42, windowId: props.windowId ?? 9 })),
      remove: vi.fn(async (_tabId: number) => {}),
      query: vi.fn(async (_query: unknown) => [{ id: 1, windowId: 9, index: 0, active: true }]),
      update: vi.fn(async (tabId: number, _props: unknown) => ({ id: tabId, windowId: 9, active: true, status: "complete" })),
      captureVisibleTab: vi.fn(async () => "data:image/png;base64,iVBOR"),
      onReplaced: {
        addListener: (l: (a: number, r: number) => void) => tabReplacedListeners.add(l),
        removeListener: (l: (a: number, r: number) => void) => tabReplacedListeners.delete(l),
      },
    },
  };
  vi.stubGlobal("chrome", chromeStub);
  /** Delivers a runtime message the way Chrome does: to every listener, collecting responses. */
  const deliver = (message: unknown, sender: MessageSenderStub = {}) => {
    const responses: unknown[] = [];
    const keptOpen = [...messageListeners].map((l) => l(message, sender, (r) => responses.push(r)));
    return { responses, keptOpen };
  };
  const deliverExternal = (message: unknown, sender: MessageSenderStub = {}) => {
    const responses: unknown[] = [];
    const keptOpen = [...externalMessageListeners].map((l) => l(message, sender, (r) => responses.push(r)));
    return { responses, keptOpen };
  };
  const emitPermissionsAdded = (origins: string[] = []) => {
    for (const l of permissionAddedListeners) l({ origins });
  };
  const emitTabReplaced = (addedTabId: number, removedTabId: number) => {
    for (const l of tabReplacedListeners) l(addedTabId, removedTabId);
  };
  return {
    chromeStub,
    deliver,
    deliverExternal,
    messageListeners,
    externalMessageListeners,
    emitPermissionsAdded,
    emitTabReplaced,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Chrome platform", () => {
  it("is distributed on the Chrome Web Store, whose listing the backend's update prompt links to", () => {
    stubChrome();
    expect(createChromePlatform().distribution).toEqual({
      productName: "Chrome extension",
      shortProductName: "extension",
      updateUrl: EXTENSION_STORE_URL,
      usesBackendUpgradePrompt: true,
    });
  });

  it("shares only the tabs the user chooses, each of which the page overlay can stop", () => {
    stubChrome();
    const platform = createChromePlatform();
    expect(platform.tabSharing).toBe("chosen");
    expect(platform.channel.onStopRequested).toBeTypeOf("function");
  });

  it("routes the page stop bridge's message to the stop signal, with the sending tab", () => {
    const { deliver } = stubChrome();
    const platform = createChromePlatform();
    const stopped: number[] = [];
    const handler = vi.fn();
    platform.channel.onRequest(handler);
    platform.channel.onStopRequested!((tabId) => stopped.push(tabId));

    const { responses } = deliver({ type: "tab_detach_self" }, { tab: { id: 5 } });

    expect(stopped).toEqual([5]);
    expect(handler).not.toHaveBeenCalled();
    expect(responses).toEqual([{ ok: true }]);
  });

  it("routes popup requests to the agent and keeps the channel open for its async answer", async () => {
    const { deliver, messageListeners } = stubChrome();
    const platform = createChromePlatform();
    const answer = { ok: false as const, error: "nope" };
    const unsubscribe = platform.channel.onRequest(async () => answer);
    const stopped = vi.fn();
    platform.channel.onStopRequested!(stopped);

    const { responses, keptOpen } = deliver({ type: "get_state" });
    expect(keptOpen).toContain(true);
    await vi.waitFor(() => expect(responses).toEqual([answer]));
    expect(stopped).not.toHaveBeenCalled();

    unsubscribe();
    expect(messageListeners.size).toBe(1);
  });

  it("renders toolbar states with chrome.action and restores the manifest title on reset", async () => {
    const { chromeStub } = stubChrome();
    const { toolbar } = createChromePlatform();

    await toolbar.render(3, {
      mode: "idle",
      badgeText: "ON",
      badgeColor: "#16a34a",
      title: "loopin — Tab shared with agent (idle)",
      dot: null,
      pulsePhase: 0,
    });
    expect(chromeStub.action.setBadgeText).toHaveBeenLastCalledWith({ tabId: 3, text: "ON" });
    expect(chromeStub.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ tabId: 3, color: "#16a34a" });
    expect(chromeStub.action.setBadgeTextColor).toHaveBeenLastCalledWith({ tabId: 3, color: "#ffffff" });

    await toolbar.render(null, null);
    expect(chromeStub.action.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    expect(chromeStub.action.setTitle).toHaveBeenLastCalledWith({ title: "loopin — Control Active Tab" });
  });

  it("captures the shown tab's window and strips the data URL prefix, without switching tabs", async () => {
    const { chromeStub } = stubChrome();
    const platform = createChromePlatform();
    expect(await platform.captureStage!.isShown(4)).toBe(true);
    expect(await platform.captureScreenshot(4, "jpeg", 50)).toBe("iVBOR");
    expect(chromeStub.tabs.captureVisibleTab).toHaveBeenCalledWith(9, { format: "jpeg", quality: 50 });

    chromeStub.tabs.get.mockResolvedValue({ id: 4, windowId: 9, index: 2, active: false, status: "complete" });
    expect(await platform.captureStage!.isShown(4)).toBe(false);
    await expect(platform.captureScreenshot(4, "jpeg", 50)).rejects.toThrow("switched away");
    expect(chromeStub.tabs.update).not.toHaveBeenCalled();
  });

  it("switches back to the user's tab after a capture, unless they have already moved on", async () => {
    const { chromeStub } = stubChrome();
    const { show } = createChromePlatform().captureStage!;
    const switchBack = await show(4);
    expect(chromeStub.tabs.query).toHaveBeenCalledWith({ active: true, windowId: 9 });
    expect(chromeStub.tabs.update.mock.calls).toEqual([[4, { active: true }]]);
    await switchBack();
    expect(chromeStub.tabs.update).toHaveBeenLastCalledWith(1, { active: true });

    const switchBackLater = await show(4);
    chromeStub.tabs.update.mockClear();
    chromeStub.tabs.get.mockResolvedValue({ id: 4, windowId: 9, index: 2, active: false, status: "complete" });
    await switchBackLater();
    expect(chromeStub.tabs.update).not.toHaveBeenCalled();
  });

  it("keeps background tabs out of sight and safe from Memory Saver", async () => {
    const { chromeStub } = stubChrome();
    const { tabs } = createChromePlatform();
    await tabs.create("https://example.com/", { background: true });
    expect(chromeStub.tabs.create).toHaveBeenLastCalledWith({ url: "https://example.com/", active: false });
    expect(chromeStub.tabs.update.mock.calls).toEqual([[42, { autoDiscardable: false }]]);

    await tabs.create("https://example.com/");
    expect(chromeStub.tabs.create).toHaveBeenLastCalledWith({ url: "https://example.com/", active: true });
    expect(chromeStub.tabs.update).toHaveBeenCalledTimes(1);
  });

  it("keeps one tab session per browser session, in chrome.storage.session", async () => {
    const { chromeStub } = stubChrome();
    const first = await createChromePlatform().tabs.sessionId();
    expect(await createChromePlatform().tabs.sessionId()).toBe(first);
    // A browser restart clears chrome.storage.session, and with it every tab ID.
    chromeStub.storage.session.data = {};
    expect(await createChromePlatform().tabs.sessionId()).not.toBe(first);
  });

  it("resumes a staged Browsish handoff when chrome.permissions.onAdded fires after popup dismissal", async () => {
    const { chromeStub, emitPermissionsAdded } = stubChrome();
    const platform = createChromePlatform();
    const ready: Array<{ tabId: number; handoffId: string }> = [];
    platform.channel.onBrowsishHandoffReady!((tab, handoffId) => {
      ready.push({ tabId: tab.tabId, handoffId });
    });

    chromeStub.storage.session.data[PENDING_HANDOFF_STORAGE_KEY] = {
      handoffId: "h-macos-1",
      tab: { tabId: 11, windowId: 1, url: "https://app.example.com/", title: "App" },
      pattern: "*://*.example.com/*",
      siteDomain: "example.com",
      stagedAt: Date.now(),
    };

    emitPermissionsAdded();
    await vi.waitFor(() => expect(ready).toEqual([{ tabId: 11, handoffId: "h-macos-1" }]));
    expect(chromeStub.storage.session.data[PENDING_HANDOFF_STORAGE_KEY]).toBeUndefined();
  });

  it("opens the dedicated handoff tab next to the source tab and broadcasts progress without invoking onRequest", async () => {
    const { chromeStub, deliver } = stubChrome();
    const platform = createChromePlatform();
    const handler = vi.fn();
    platform.channel.onRequest(handler);

    const opened = await platform.openBrowsishHandoffTab!("h-42", {
      tabId: 11,
      windowId: 9,
      url: "https://app.example.com/",
      title: "App",
    });
    expect(opened).toEqual({ tabId: 42, windowId: 9 });
    expect(chromeStub.tabs.create).toHaveBeenCalledWith({
      url: "chrome-extension://ext-id/handoff.html?id=h-42",
      active: true,
      windowId: 9,
      index: 3,
    });

    const progress = {
      handoffId: "h-42",
      stage: "connecting" as const,
      startedAt: 1000,
      stageStartedAt: 1100,
      updatedAt: 1100,
      sourceTab: { tabId: 11, windowId: 9, url: "https://app.example.com/" },
    };
    platform.notifyBrowsishHandoffProgress!(progress);
    expect(chromeStub.runtime.sendMessage).toHaveBeenCalledWith({
      type: BROWSISH_HANDOFF_PROGRESS_MESSAGE,
      progress,
    });

    deliver({ type: BROWSISH_HANDOFF_PROGRESS_MESSAGE, progress });
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps agent function source out of every Chrome scripting channel", async () => {
    const { chromeStub } = stubChrome();
    const { scripting, evaluateSnapshot } = createChromePlatform();
    expect(evaluateSnapshot).toBeTypeOf("function");
    const args = ["() => document.title", null];
    await expect(scripting.callRuntime(7, "evaluate", args, "error")).rejects.toThrow("sandbox");
    await expect(scripting.callAllFramesIfPresent!(7, "evaluate", args)).rejects.toThrow("sandbox");
    expect(chromeStub.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("ensures page-runtime.js across all accessible frames and targets specific frameIds for calls", async () => {
    const { chromeStub } = stubChrome();
    chromeStub.scripting.executeScript
      .mockResolvedValueOnce([
        { frameId: 5, result: false },
        { frameId: 0, result: true },
        { frameId: 8, result: false },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const platform = createChromePlatform();
    const frameIds = await platform.scripting.ensureAllFrames!(7, 8);
    expect(frameIds).toEqual([0, 5, 8]);
    expect(chromeStub.scripting.executeScript).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ target: { tabId: 7, allFrames: true }, world: "MAIN" }),
    );
    expect(chromeStub.scripting.executeScript).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        target: { tabId: 7, frameIds: [5, 8] },
        world: "MAIN",
        files: ["page-runtime.js"],
      }),
    );
    expect(chromeStub.scripting.executeScript).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ target: { tabId: 7, frameIds: [0] }, world: "ISOLATED" }),
    );

    chromeStub.scripting.executeScript.mockResolvedValueOnce([{ frameId: 5, result: { ok: true } }]);
    expect(await platform.scripting.callRuntime(7, "click", ["f1e2", false], "error", 5)).toEqual({ ok: true });
    expect(chromeStub.scripting.executeScript).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { tabId: 7, frameIds: [5] }, world: "MAIN" }),
    );
  });

  it("closes a tab, and fails when its page holds it open", async () => {
    vi.useFakeTimers();
    try {
      const { chromeStub } = stubChrome();
      const { tabs } = createChromePlatform();
      await tabs.close(7);
      expect(chromeStub.tabs.remove).toHaveBeenCalledWith(7);

      chromeStub.tabs.remove.mockReturnValueOnce(new Promise<void>(() => {}));
      const heldOpen = expect(tabs.close(7)).rejects.toThrow("did not close");
      await vi.runAllTimersAsync();
      await heldOpen;
    } finally {
      vi.useRealTimers();
    }
  });

  it("neither switches tabs nor captures once the signal aborts, even between Chrome's answers", async () => {
    const { chromeStub } = stubChrome();
    const platform = createChromePlatform();
    const abortDuring = (method: { mockImplementationOnce(work: () => Promise<never>): unknown }, answer: unknown) => {
      const share = new AbortController();
      method.mockImplementationOnce(async () => { share.abort(new Error("Share ended")); return answer as never; });
      return share.signal;
    };
    const duringQuery = abortDuring(chromeStub.tabs.query, [{ id: 1, windowId: 9, index: 0, active: true }]);
    await expect(platform.captureStage!.show(4, duringQuery)).rejects.toThrow("Share ended");
    expect(chromeStub.tabs.update).not.toHaveBeenCalled();
    const duringGet = abortDuring(chromeStub.tabs.get, { id: 4, windowId: 9, index: 2, active: true, status: "complete" });
    await expect(platform.captureScreenshot(4, "png", undefined, duringGet)).rejects.toThrow("Share ended");
    expect(chromeStub.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });

  it("counts a request for access as withdrawn only if Chrome has none any more", async () => {
    const { chromeStub } = stubChrome();
    const cancel = createChromePlatform().tabs.cancelSiteAccessRequest!;
    await cancel(4);
    expect(chromeStub.permissions.removeHostAccessRequest).toHaveBeenCalledWith({ tabId: 4 });
    const fail = (message: string) =>
      chromeStub.permissions.removeHostAccessRequest.mockRejectedValueOnce(new Error(message));
    fail("Extension cannot remove a host access request that doesn't exist.");
    await cancel(4);
    fail("Extension cannot remove a host access request due to rate limiting.");
    await expect(cancel(4)).rejects.toThrow("rate limiting");
  });

  it("removes saved grants through Chrome, but not for a browser embedding Browsish, which has none", async () => {
    const { chromeStub } = stubChrome();
    await createChromePlatform().tabs.removeGrantedOrigins!(["*://a.test/*"]);
    expect(chromeStub.permissions.remove).toHaveBeenCalledWith({ origins: ["*://a.test/*"] });
    expect(createChromePlatform({ embeddedBrowsish: true }).tabs.removeGrantedOrigins).toBeUndefined();
  });

  it("forwards chrome.tabs.onReplaced and chrome.permissions.onAdded origin grants", () => {
    const { emitTabReplaced, emitPermissionsAdded } = stubChrome();
    const platform = createChromePlatform();
    const replaced: Array<[number, number]> = [];
    const granted: string[][] = [];

    platform.tabs.onReplaced!((added, removed) => replaced.push([added, removed]));
    platform.channel.onHostPermissionsAdded!((origins) => granted.push(origins));

    emitTabReplaced(22, 11);
    emitPermissionsAdded(["https://support.cloud.google.com/*"]);

    expect(replaced).toEqual([[22, 11]]);
    expect(granted).toEqual([["https://support.cloud.google.com/*"]]);
  });

  it("configures embedded Browsish mode with permanent everyTab access and external delegated auth", async () => {
    stubChrome();
    const expiresAt = Date.now() + 3600_000;
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          user: { sub: "usr_1", email: "user@example.com", name: "User" },
          accessToken: "delegated-loopin-tok",
          expiresAt,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const platform = createChromePlatform({ embeddedBrowsish: true });
    expect(platform.browserName).toBe("Browsish");
    expect(platform.tabAccess).toBe("permanent");
    expect(platform.tabSharing).toBe("everyTab");
    expect(platform.captureTabSession).toBeUndefined();
    expect(platform.openBrowsishHandoffTab).toBeUndefined();
    expect(platform.channel.onStopRequested).toBeUndefined();
    expect(platform.channel.onBrowsishAuthRequest).toBeUndefined();
    expect(platform.externalAuth).toBeDefined();

    const session = await platform.externalAuth!.fetchSession();
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:4748/loopin-auth", { cache: "no-store" });
    expect(session).toEqual({
      kind: "delegated",
      user: {
        sub: "usr_1",
        email: "user@example.com",
        name: "User",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
      },
      accessToken: "delegated-loopin-tok",
      expiresAt,
    });
  });

  it("handles external Browsish auth handoff messages from top-level non-incognito tabs only", async () => {
    const { deliverExternal, externalMessageListeners } = stubChrome();
    const platform = createChromePlatform();
    const seenOrigins: string[] = [];
    const unsubscribe = platform.channel.onBrowsishAuthRequest!(async (origin) => {
      seenOrigins.push(origin);
      return { ok: true, code: "bhc_ext_123" };
    });

    // Unrelated external messages are ignored
    const unrelated = deliverExternal(
      { type: "something_else" },
      { origin: "https://browsish.semistrict.com", frameId: 0 },
    );
    expect(unrelated.keptOpen).toEqual([false]);
    expect(unrelated.responses).toEqual([]);
    expect(seenOrigins).toEqual([]);

    // Incognito tabs are refused without invoking the handler
    const incog = deliverExternal(
      { type: BROWSISH_AUTH_HANDOFF_MESSAGE },
      { origin: "https://browsish.semistrict.com", frameId: 0, tab: { id: 1, incognito: true } },
    );
    expect(incog.keptOpen).toEqual([false]);
    expect(incog.responses).toEqual([{ ok: false, reason: "not_signed_in" }]);

    // Non-top-level subframes are refused
    const subframe = deliverExternal(
      { type: BROWSISH_AUTH_HANDOFF_MESSAGE },
      { origin: "https://browsish.semistrict.com", frameId: 2, tab: { id: 1, incognito: false } },
    );
    expect(subframe.keptOpen).toEqual([false]);
    expect(subframe.responses).toEqual([{ ok: false, reason: "origin_mismatch" }]);

    // Top-level Browsish tab forwards sender.origin and keeps channel open for async code
    const ok = deliverExternal(
      { type: BROWSISH_AUTH_HANDOFF_MESSAGE },
      { origin: "https://browsish.semistrict.com", frameId: 0, tab: { id: 2, incognito: false } },
    );
    expect(ok.keptOpen).toEqual([true]);
    await vi.waitFor(() => {
      expect(ok.responses).toEqual([{ ok: true, code: "bhc_ext_123" }]);
    });
    expect(seenOrigins).toEqual(["https://browsish.semistrict.com"]);

    // Falls back to sender.url when sender.origin is omitted
    const fromUrl = deliverExternal(
      { type: BROWSISH_AUTH_HANDOFF_MESSAGE },
      { url: "https://browsish.semistrict.com/b/", frameId: 0 },
    );
    await vi.waitFor(() => {
      expect(fromUrl.responses).toEqual([{ ok: true, code: "bhc_ext_123" }]);
    });
    expect(seenOrigins).toEqual([
      "https://browsish.semistrict.com",
      "https://browsish.semistrict.com",
    ]);

    unsubscribe();
    expect(externalMessageListeners.size).toBe(0);
  });
});
