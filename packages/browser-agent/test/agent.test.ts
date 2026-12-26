/** The agent core driven end to end through a fake platform and a fake backend WebSocket. */
import { deviceKeysFingerprint } from "@bouncer/client/device";
import {
  BrowserIdentitySchema,
  BrowserInventoryResultSchema,
  EncryptedEnvelopeSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  buildBrowserDeviceKeys,
  generateBrowserIdentity,
  generateCliIdentity,
  openRpcResponseEnvelope,
  sealRpcRequestEnvelope,
} from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStateSnapshot } from "../src/agent-api";
import { startAgent, type Agent } from "../src/core/agent";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { TabAccessModel, TabSharingModel } from "../src/platform";
import type { DeviceSession, LocalAttachedTab } from "../src/state/store";
import { AGENT_VERSION } from "../src/version";
import { FakeBrowser, STORE_DISTRIBUTION } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

const TAB = 7;
const TAB_URL = "https://github.com/settings/profile";

const deviceSession = (): DeviceSession => ({
  kind: "device",
  user: {
    sub: "u1",
    role: "member",
    roles: ["member"],
    permissions: [],
    appRole: "member",
    isAdmin: false,
    waitlisted: false,
    act: null,
  },
  accessToken: "bat_test",
  refreshToken: "brt_test",
  expiresAt: Date.now() + 3_600_000,
  deviceCert: "mock.device.cert",
  deviceId: "dev_browser_1",
  deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
  fingerprint: "3f9a-1c07-b2e4-90dd-5a61",
});

let agent: Agent | null = null;

beforeEach(() => {
  FakeWebSocket.instances.length = 0;
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  agent?.stop();
  agent = null;
  vi.unstubAllGlobals();
});

/** A signed-in browser with one open tab, its agent booted and connected to the backend. */
async function connectedAgent(
  tabAccess: TabAccessModel,
  options: { e2eeOnly?: boolean; tabSharing?: TabSharingModel } = {},
) {
  const browser = new FakeBrowser(tabAccess, PAGE_RUNTIME_VERSION, { tabSharing: options.tabSharing });
  browser.storageData.set("loopin_bouncer_session", deviceSession());
  if (options.e2eeOnly !== undefined) browser.storageData.set("loopin_e2ee_only", options.e2eeOnly);
  browser.openTab(TAB, TAB_URL, "GitHub Settings");

  agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.com/" });
  await agent.ready;
  const socket = FakeWebSocket.latest();
  socket.serverOpens();
  socket.serverSends({ type: "connected", connectionId: "c", userSub: "u1", browserPrefix: "k" });
  await vi.waitFor(() => expect(browser.storageData.get("loopin_browser_prefix")).toBe("k"));
  return { browser, socket };
}

async function shareTab(browser: FakeBrowser): Promise<AgentStateSnapshot> {
  const response = await browser.request({
    type: "tab_attach",
    tab: { tabId: TAB, windowId: 1, url: TAB_URL, title: "GitHub Settings" },
  });
  if (!response.ok) throw new Error(response.error);
  return response.data;
}

const storedTab = (browser: FakeBrowser): LocalAttachedTab | undefined =>
  (browser.storageData.get("loopin_attached_tabs") as LocalAttachedTab[] | undefined)?.[0];

const attachedIds = (browser: FakeBrowser): number[] =>
  ((browser.storageData.get("loopin_attached_tabs") as LocalAttachedTab[] | undefined) ?? []).map((t) => t.tabId);

const announcedIds = (socket: FakeWebSocket): number[] =>
  socket.messages().flatMap((m) => (m.type === "tab:attached" ? [(m.tab as { tabId: number }).tabId] : []));

describe("agent core", () => {
  it("connects with the stored session and announces this browser's device certificate", async () => {
    const { socket } = await connectedAgent("permanent");
    expect(socket.url).toMatch(/^wss:\/\/loopin\.example\.com\/ws\?access_token=bat_test&browser=/);
    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({ type: "peer:announce", deviceCert: "mock.device.cert" }),
    );
  });

  it("shares a tab: stores it, tells the server, renders the toolbar and reports the host's access model", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    const state = await shareTab(browser);

    expect(state.tabAccess).toBe("permanent");
    expect(state.browserName).toBe("FakeBrowser");
    expect(state.mcpUrl).toBe("https://loopin.example.com/mcp");
    expect(state.wsStatus).toBe("connected");
    expect(state.attachedTabs).toEqual([
      { tabId: TAB, windowId: 1, url: TAB_URL, title: "GitHub Settings", activeTabGranted: true },
    ]);
    expect(socket.messages()).toContainEqual({
      type: "tab:attached",
      tab: {
        tabId: TAB,
        browserName: "FakeBrowser",
        windowId: 1,
        url: TAB_URL,
        title: "GitHub Settings",
        activeTabGranted: true,
        grant: "permanent",
      },
    });
    expect(browser.lastRender(TAB)).toMatchObject({ mode: "idle", badgeText: "ON", pulsePhase: 0 });
  });

  it("runs hosted MCP commands from the backend and answers with the result", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_snapshot" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({
        type: "command:response",
        commandId: "cmd1",
        ok: true,
        result: {
          type: "snapshot", url: TAB_URL, title: "GitHub Settings", yaml: '- button "Go" [ref=e1]', grant: "permanent",
        },
      }),
    );
    expect(storedTab(browser)?.activity).toMatchObject({ lastCommandKind: "query", lastCommandLabel: "Reading page" });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "recent-query" }));
  });

  it.each(["activeTab", "permanent"] as const)("refuses hosted commands and hides tab data by default on %s", async (access) => {
    const { browser, socket } = await connectedAgent(access);
    expect((await shareTab(browser)).e2eeOnly).toBe(true);
    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_snapshot" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "command:error", commandId: "cmd1", error: expect.objectContaining({ code: "E2EE_REQUIRED" }) }),
      ),
    );
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:attached");
    expect(socket.messages()).toContainEqual({ type: "tabs:clear_plaintext", evaluationApi: "native" });
    expect(browser.callsTo("snapshot")).toEqual([]);
  });

  it("detaches a tab whose page Stop button was pressed, leaving the already-removed overlay alone", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    browser.pressStop(TAB);

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "user_stopped" }),
      ),
    );
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
    expect(browser.callsTo("destroyOverlay")).toEqual([]);
    await vi.waitFor(() => expect(browser.lastRender(null)).toBeNull());
  });

  it("resumes a paused share for the popup, but never one that has ended", async () => {
    const { browser } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    const tab = browser.tabsById.get(TAB)!;
    tab.granted = false;
    browser.emitUpdated(tab, { status: "complete" });
    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(false));
    tab.granted = true;
    await browser.request({ type: "tab_resume", tabId: TAB });
    expect(storedTab(browser)?.activeTabGranted).toBe(true);

    await browser.request({ type: "tab_detach", tabId: TAB });
    await browser.request({ type: "tab_resume", tabId: TAB });
    expect(storedTab(browser)).toBeUndefined();
  });

  it("forgets a shared tab when it closes", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);
    browser.closeTab(TAB);
    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_closed" }),
      ),
    );
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
  });

  it("follows title and URL changes of a shared tab", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    browser.navigateTab(TAB, "https://github.com/settings/keys", "SSH keys");

    await vi.waitFor(() =>
      expect(storedTab(browser)).toMatchObject({ url: "https://github.com/settings/keys", title: "SSH keys" }),
    );
    expect(socket.messages().filter((m) => m.type === "tab:attached").at(-1)).toMatchObject({
      tab: { url: "https://github.com/settings/keys", title: "SSH keys" },
    });
  });

  it("reports its agent release to the backend for the minimum-version ratchet", async () => {
    const { socket } = await connectedAgent("permanent");
    expect(new URL(socket.url).searchParams.get("v")).toBe(AGENT_VERSION);
  });

  it("revokes sandbox operations when sharing stops, even if the same tab is re-shared", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    browser.runtime.captureEvaluation = () => ({
      ok: true, documentId: "original", snapshot: { url: TAB_URL, html: "<h1>Title</h1>", target: null },
    });
    browser.runtime.queryElements = () => ({ ok: true, ids: [1] });
    const fn = "async () => (await page.querySelector('h1')).click()";
    const reached = vi.fn();
    browser.platform.evaluateSnapshot = async (source, _, bridge) => {
      const ids = await bridge.query("h1", false);
      reached(source, ids);
      await browser.request({ type: "tab_detach", tabId: TAB });
      await shareTab(browser);
      await bridge.act(1, { type: "click" });
      return { valueJson: "null", highlights: [] };
    };
    socket.serverSends({ type: "command:dispatch", commandId: "eval", tabId: TAB,
      command: { type: "browser_evaluate", function: fn } });
    await vi.waitFor(() => expect(socket.messages().find((msg) => msg.commandId === "eval"))
      .toMatchObject({ type: "command:error", error: { code: "TAB_NOT_FOUND" } }));
    expect(reached).toHaveBeenCalledWith(fn, [1]);
    expect(browser.callsTo("actOnElement")).toHaveLength(0);
    expect(browser.callsTo("evaluate")).toHaveLength(0);
    expect(JSON.stringify(browser.runtimeCalls)).not.toContain(fn);
  });

  it("withholds a hosted result when encrypted-only mode is restored during evaluation", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    browser.runtime.captureEvaluation = () => ({
      ok: true, documentId: "original", snapshot: { url: TAB_URL, html: "<h1>Title</h1>", target: null },
    });
    browser.platform.evaluateSnapshot = async () => {
      await browser.request({ type: "set_e2ee_only", enabled: true });
      return { valueJson: '"private result"', highlights: [] };
    };
    socket.serverSends({ type: "command:dispatch", commandId: "eval", tabId: TAB,
      command: { type: "browser_evaluate", function: "() => document.title" } });
    await vi.waitFor(() => expect(socket.messages().find((msg) => msg.commandId === "eval"))
      .toMatchObject({ type: "command:error", error: { code: "E2EE_REQUIRED" } }));
    expect(socket.messages()).toContainEqual({ type: "tabs:clear_plaintext", evaluationApi: expect.any(String) });
    expect(JSON.stringify(socket.messages())).not.toContain("private result");
  });

  it("runs browser_done: shows the agent's summary on the page and reads as finished", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_done", message: "Token created" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({ type: "command:response", commandId: "cmd1", ok: true, result: { type: "done" } }),
    );
    expect(browser.callsTo("done").map((c) => c.args)).toEqual([["Token created"]]);
    expect(storedTab(browser)?.activity).toMatchObject({ lastCommandKind: "done", lastCommandLabel: "Token created" });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "done", badgeText: "DONE" }));
  });

  it("answers a command this release does not know with an immediate error instead of a timeout", async () => {
    const { socket } = await connectedAgent("permanent");
    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd_future",
      tabId: TAB,
      command: { type: "browser_future_command_v9" },
    });
    expect(socket.messages()).toContainEqual({
      type: "command:error",
      commandId: "cmd_future",
      ok: false,
      error: {
        code: "INVALID_COMMAND",
        message: `This loopin Fake extension (v${AGENT_VERSION}) does not support this command. Please update the extension.`,
      },
    });
  });

  it("stops reconnecting once the backend requires an update, until the user signs out", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    socket.serverSends({
      type: "upgrade_required",
      minVersion: "9.0.0",
      currentVersion: AGENT_VERSION,
      message: "Update loopin to v9.0.0 or newer.",
    });
    socket.serverCloses(WS_CLOSE_UPGRADE_REQUIRED, "Update loopin extension to v9.0.0+");

    const required = await browser.request({ type: "get_state" });
    expect(required).toMatchObject({
      ok: true,
      data: {
        wsStatus: "disconnected",
        lastError: null,
        upgradeRequired: {
          minVersion: "9.0.0",
          message: "Update loopin to v9.0.0 or newer.",
          upgradeUrl: STORE_DISTRIBUTION.updateUrl,
        },
      },
    });
    // get_state reconnects a signed-in agent, but not one the backend refuses.
    expect(FakeWebSocket.instances).toEqual([socket]);

    const signedOut = await browser.request({ type: "auth_logout" });
    expect(signedOut).toMatchObject({ ok: true, data: { upgradeRequired: null } });
  });

  it("words its own update prompt on hosts the backend's prompt does not describe", async () => {
    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION, {
      distribution: {
        productName: "Mac app",
        shortProductName: "app",
        updateUrl: null,
        usesBackendUpgradePrompt: false,
      },
    });
    browser.storageData.set("loopin_bouncer_session", deviceSession());
    agent = startAgent(browser.platform);
    await agent.ready;
    const socket = FakeWebSocket.latest();
    socket.serverOpens();
    socket.serverCloses(WS_CLOSE_UPGRADE_REQUIRED, "Update loopin extension to v9.0.0+");

    expect(await browser.request({ type: "get_state" })).toMatchObject({
      ok: true,
      data: {
        upgradeRequired: {
          message: `Your loopin Mac app (v${AGENT_VERSION}) is out of date. Please update it to continue.`,
          upgradeUrl: null,
        },
      },
    });
  });

  it("opens Bouncer's verification page through the platform when sign-in starts", async () => {
    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION);
    // Bouncer echoes the fingerprint of the device keys it will certify.
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({
        device_fingerprint: await deviceKeysFingerprint(
          buildBrowserDeviceKeys(BrowserIdentitySchema.parse(browser.storageData.get("loopin_e2ee_identity"))),
        ),
        device_code: "dc_1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://bouncer.example.com/device",
        verification_uri_complete: "https://bouncer.example.com/device?code=ABCD-EFGH",
        expires_in: 600,
        interval: 5,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, { bouncerIssuer: "https://bouncer.example.com" });
    await agent.ready;
    const response = await browser.request({ type: "auth_start_device" });

    expect(response).toMatchObject({ ok: true, data: { pendingDeviceLogin: { userCode: "ABCD-EFGH" } } });
    expect(browser.createdTabs).toEqual(["https://bouncer.example.com/device?code=ABCD-EFGH"]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://bouncer.example.com/oauth/device_authorization");
  });
});

describe("shared tabs across browser sessions", () => {
  /** Boots an agent on `browser` (its storage as a previous run left it) and returns its state. */
  async function boot(browser: FakeBrowser): Promise<AgentStateSnapshot> {
    agent = startAgent(browser.platform);
    await agent.ready;
    const response = await browser.request({ type: "get_state" });
    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  it("keeps shared tabs while the browser session lasts (e.g. the agent restarted)", async () => {
    const { browser } = await connectedAgent("permanent");
    await shareTab(browser);
    agent?.stop();

    const state = await boot(browser);
    expect(state.attachedTabs.map((t) => t.tabId)).toEqual([TAB]);
  });

  it("forgets shared tabs recorded in an earlier browser session, whose tab IDs were reissued", async () => {
    const { browser } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);
    agent?.stop();

    // The browser restarted: tab IDs start over, and tab 7 is now some unrelated page.
    browser.sessionId = "session-2";
    browser.openTab(TAB, "https://unrelated.example.com/", "Unrelated");
    const rendersBefore = browser.toolbarRenders.length;

    const state = await boot(browser);
    expect(state.attachedTabs).toEqual([]);
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
    // The unrelated tab now holding that ID is never marked as shared.
    expect(browser.toolbarRenders.slice(rendersBefore).filter((r) => r.tabId === TAB)).toEqual([]);
    // On reconnect, reports extension_reloaded so agents know why the prior shared tab went away.
    const nextSocket = FakeWebSocket.latest();
    nextSocket.serverOpens();
    await vi.waitFor(() =>
      expect(nextSocket.messages()).toContainEqual(
        expect.objectContaining({
          type: "tab:detached",
          tabId: TAB,
          reason: "extension_reloaded",
          url: TAB_URL,
          title: "GitHub Settings",
        }),
      ),
    );
  });

  it("migrates a shared tab when Chrome replaces its tab ID (e.g. Memory Saver discard)", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);

    browser.replaceTab(TAB, 99, { granted: false });

    await vi.waitFor(() =>
      expect(storedTab(browser)).toMatchObject({
        tabId: 99,
        url: TAB_URL,
        activeTabGranted: false,
      }),
    );
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_replaced" }),
    );
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({
        type: "tab:attached",
        tab: expect.objectContaining({ tabId: 99, activeTabGranted: false }),
      }),
    );
  });

  it("clears blocked iframe origins when the user grants matching host permissions", async () => {
    const { browser } = await connectedAgent("activeTab");
    await shareTab(browser);
    const stored = browser.storageData.get("loopin_attached_tabs") as Array<Record<string, unknown>>;
    stored[0]!.blockedIframeOrigins = ["https://support.cloud.google.com", "https://other.example.com"];

    browser.emitHostPermissionsAdded(["https://support.cloud.google.com/*"]);

    await vi.waitFor(async () => {
      expect(await browser.request({ type: "get_state" })).toMatchObject({
        ok: true,
        data: {
          attachedTabs: [
            expect.objectContaining({
              tabId: TAB,
              blockedIframeOrigins: ["https://other.example.com"],
            }),
          ],
        },
      });
    });
  });

  it("forgets shared tabs that closed while the agent was not running", async () => {
    const { browser } = await connectedAgent("permanent");
    await shareTab(browser);
    agent?.stop();
    browser.tabsById.delete(TAB);

    const state = await boot(browser);
    expect(state.attachedTabs).toEqual([]);
  });
});

describe("opening a new tab", () => {
  const url = "https://new.test/page";
  const open = async (socket: FakeWebSocket, granted: boolean) => {
    socket.serverSends({
      type: "browser:command",
      commandId: "open",
      command: { type: "browser_open_tab", url },
    });
    await vi.waitFor(() => expect(socket.messages()).toContainEqual({
      type: "command:response",
      commandId: "open",
      ok: true,
      result: expect.objectContaining({ type: "tab_opened", tabId: 8, shareId: "k8", activeTabGranted: granted }),
    }));
  };

  it("lets a hosted agent close the tab it opened, but not the user's", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    await open(socket, false);
    const close = async (commandId: string, tabId: number) => {
      socket.serverSends({ type: "command:dispatch", commandId, tabId, command: { type: "browser_close_tab" } });
      const answer = () => socket.messages().find((msg) => msg.commandId === commandId);
      await vi.waitFor(() => expect(answer()).toBeDefined());
      return answer();
    };
    expect(await close("user", TAB)).toMatchObject({ type: "command:error", error: { code: "TAB_NOT_OWNED" } });
    expect(await close("own", 8)).toMatchObject({ ok: true, result: { type: "tab_closed", shareId: "k8" } });
    expect([...browser.tabsById.keys()]).toEqual([TAB]);
    expect(socket.messages()).toContainEqual(expect.objectContaining({ type: "tab:detached", tabId: 8, reason: "tab_closed" }));
  });

  it("reports current grants, redacts unshared and paused pages, and records only actual shared closures", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    browser.platform.tabs.grantedOrigins = async () => ["https://docs.test/*", "https://docs.test/*"];
    await shareTab(browser);
    await open(socket, false);
    browser.openTab(9, "https://docs.test/private", "Private");
    const inventory = async (commandId: string) => {
      socket.serverSends({ type: "browser:command", commandId, command: { type: "browser_inventory" } });
      const message = () => socket.messages().find((msg) => msg.commandId === commandId);
      await vi.waitFor(() => expect(message()?.ok).toBe(true));
      const result = message()?.result;
      expect(JSON.stringify(result)).not.toContain("private");
      expect(JSON.stringify(result)).not.toContain("Private");
      return BrowserInventoryResultSchema.parse(result);
    };
    const first = await inventory("first");
    expect(first.grantedOrigins).toEqual(["https://docs.test/*"]);
    expect(first.openTabs).toMatchObject([
      { access: "live", position: 1, shareId: "k7", url: TAB_URL },
      { access: "paused", position: 2, shareId: "k8", requestedSite: "https://new.test" },
      { access: "unshared", position: 3 },
    ]);
    expect(first.openTabs[1]).not.toHaveProperty("url");
    expect(first.openTabs[2]).not.toHaveProperty("shareId");
    await browser.request({ type: "tab_detach", tabId: 8 });
    browser.closeTab(8);
    browser.closeTab(9);
    browser.closeTab(TAB);
    await vi.waitFor(() => expect(storedTab(browser)).toBeUndefined());
    expect(await inventory("second")).toMatchObject({
      openTabs: [],
      recentlyClosed: [{ title: "GitHub Settings", url: TAB_URL, closedAt: expect.any(Number) }],
    });
    expect(browser.storageData.has("loopin_recently_closed")).toBe(false);
  });

  it("announces the browser and opens with no shares, leaving existing tabs private", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({ type: "browser:announce", browserName: "FakeBrowser", evaluationApi: "native" }),
    );
    await open(socket, false);
    expect(browser.storageData.get("loopin_attached_tabs")).toMatchObject([{ tabId: 8, activeTabGranted: false }]);
    expect(browser.tabsById.get(TAB)?.url).toBe(TAB_URL);
    expect(browser.lastRender(TAB)).toBeUndefined();
    expect(JSON.stringify(socket.messages())).not.toContain(TAB_URL);
  });

  it("keeps the user on their tab, and asks for access once they switch to the new one", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    const popup = vi.fn(async () => {});
    browser.platform.tabs.showSiteAccessPopup = popup;
    await open(socket, false);
    expect(browser.shownTab()).toBe(TAB);
    expect(socket.messages().find((m) => m.commandId === "open")?.result)
      .toMatchObject({ note: expect.stringContaining("ask the user to switch to it") });
    expect(popup).not.toHaveBeenCalled();

    browser.selectTab(8);
    await vi.waitFor(() => expect(storedTab(browser)?.pendingSiteAccess?.prompted).toBe(true));
    browser.selectTab(TAB);
    browser.selectTab(8);
    // Flush the shared-tab queue before checking that nothing asked again.
    await browser.request({ type: "iframe_origin_granted", pattern: "https://other.test/*" });
    expect(popup.mock.calls).toEqual([[8]]);
  });

  it("switches the user to the new tab only when the agent asks for the foreground", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false, tabSharing: "everyTab" });
    await open(socket, true);
    expect(browser.shownTab()).toBe(TAB);
    socket.serverSends({
      type: "browser:command", commandId: "front", command: { type: "browser_open_tab", url, foreground: true },
    });
    await vi.waitFor(() => expect(browser.shownTab()).toBe(9));
  });

  it("shows the approval once after loading, with only the requested scheme and host stored locally", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    const popup = vi.fn(async () => {});
    browser.platform.tabs.showSiteAccessPopup = popup;
    browser.platform.tabs.create = async (url) => {
      const child = browser.openTab(8, url);
      child.granted = false;
      child.status = "loading";
      return browser.platform.tabs.get(8);
    };
    socket.serverSends({
      type: "browser:command", commandId: "open",
      command: { type: "browser_open_tab", url: "https://new.test:8443/path?search=hello", foreground: true },
    });
    await vi.waitFor(() => expect(browser.lastRender(8)?.mode).toBe("paused"));
    expect(popup).not.toHaveBeenCalled();
    browser.tabsById.get(8)!.status = "complete";
    browser.emitRawUpdate(8, { status: "complete" }, await browser.platform.tabs.get(8));
    await vi.waitFor(() => expect(popup).toHaveBeenCalledWith(8));
    expect(popup).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(storedTab(browser)?.pendingSiteAccess)
      .toEqual({ stage: "requested", site: "https://new.test", prompted: true }));
    expect(JSON.stringify(socket.messages())).not.toContain("new.test");
    expect(browser.injections).toEqual([]);
  });

  it("opens through the encrypted browser route without exposing the tab or URL to the relay", async () => {
    const { browser, socket } = await connectedAgent("activeTab");
    const identity = await generateBrowserIdentity();
    const cli = await generateCliIdentity();
    browser.storageData.set("loopin_e2ee_identity", identity);
    browser.storageData.set("loopin_paired_clients", [{
      keyId: cli.keyId, signPublicKey: cli.signPublicKey, name: "Laptop", fingerprint: "test", pairedAt: Date.now(),
    }]);
    browser.grantedOrigins.add(new URL(url).origin);
    const request = await sealRpcRequestEnvelope({
      cliIdentity: cli,
      browserKeyId: identity.keyId,
      browserKemPublicKey: identity.kemPublicKey,
      payload: { type: "browser:command", command: { type: "browser_open_tab", url } },
    });
    socket.serverSends({ type: "relay:request", envelope: request.envelope });
    const response = await vi.waitFor(() => {
      const message = socket.messages().find((m) => m.type === "relay:response");
      return EncryptedEnvelopeSchema.parse(message?.envelope);
    });
    const opened = await openRpcResponseEnvelope({
      envelope: response,
      expectedEnvelopeId: request.envelope.envelopeId,
      expectedBrowserKeyId: identity.keyId,
      browserSignPublicKey: identity.signPublicKey,
      cliKeyId: cli.keyId,
      kemCiphertextHashB64u: request.kemCiphertextHashB64u,
      responseKey: request.responseKey,
    });
    expect(opened.payload).toMatchObject({ type: "tab_opened", tabId: 8, shareId: "k8", activeTabGranted: true });
    expect(browser.createdTabs).toEqual([url]);
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:attached");
    expect(JSON.stringify(socket.messages())).not.toContain(url);
  });

  it("rejects hosted opening in encrypted-only mode and restores discovery when enabled", async () => {
    const { browser, socket } = await connectedAgent("activeTab");
    expect(socket.messages().some((msg) => msg.type === "browser:announce")).toBe(false);
    socket.serverSends({ type: "browser:command", commandId: "blocked", command: { type: "browser_open_tab", url } });
    await vi.waitFor(() => expect(socket.messages().find((m) => m.commandId === "blocked"))
      .toMatchObject({ type: "command:error", error: { code: "E2EE_REQUIRED" } }));
    expect(browser.createdTabs).toEqual([]);
    await browser.request({ type: "set_e2ee_only", enabled: false });
    expect(socket.messages()).toContainEqual({ type: "browser:announce", browserName: "FakeBrowser", evaluationApi: "native" });
  });

  it("resumes only the requested tab on a matching grant, using the final site after a redirect", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    await open(socket, false);
    expect(browser.siteRequests).toEqual(new Set([8]));
    expect(browser.lastRender(8)?.mode).toBe("paused");
    expect(storedTab(browser)).toMatchObject({ url: TAB_URL, activeTabGranted: true });
    expect(browser.injections).toEqual([]);
    const child = browser.tabsById.get(8)!;
    child.url = "https://final.test/home";
    child.granted = true;
    browser.openTab(9, child.url);
    browser.emitHostPermissionsAdded(["https://new.test/*"]);
    // Flush the shared-tab queue before checking that the unrelated grant was ignored.
    await browser.request({ type: "iframe_origin_granted", pattern: "https://other.test/*" });
    expect(browser.lastRender(8)?.mode).toBe("paused");
    browser.emitHostPermissionsAdded(["https://final.test/*"]);
    await vi.waitFor(() => expect(browser.lastRender(8)?.mode).toBe("idle"));
    const granted = socket.messages().filter((m) => m.type === "tab:attached" &&
      (m.tab as LocalAttachedTab).activeTabGranted);
    expect(granted.map((m) => (m.tab as LocalAttachedTab).tabId)).toEqual([TAB, 8]);
    expect(granted[1]!.tab).toMatchObject({ url: child.url, title: child.title });
  });

  it("never resumes a stopped request, even when access subsequently arrives", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    await open(socket, false);
    await browser.request({ type: "tab_detach", tabId: 8 });
    expect(browser.siteRequests.size).toBe(0);
    browser.tabsById.get(8)!.granted = true;
    browser.emitHostPermissionsAdded(["https://new.test/*"]);
    const state = await shareTab(browser);
    expect(state.attachedTabs.map((t) => t.tabId)).toEqual([TAB]);
  });

  it("respects Stop during the first load and never asks for site access afterward", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    browser.platform.tabs.create = async (url) => {
      const child = browser.openTab(8, url);
      child.granted = false;
      child.status = "loading";
      return browser.platform.tabs.get(8);
    };
    socket.serverSends({
      type: "browser:command",
      commandId: "open",
      command: { type: "browser_open_tab", url },
    });
    await vi.waitFor(() => expect(browser.lastRender(8)?.mode).toBe("paused"));
    await browser.request({ type: "tab_detach", tabId: 8 });
    browser.tabsById.get(8)!.status = "complete";
    browser.emitRawUpdate(8, { status: "complete" }, await browser.platform.tabs.get(8));
    await vi.waitFor(() => expect(socket.messages().find((m) => m.commandId === "open"))
      .toMatchObject({ type: "command:error", error: { code: "TAB_NOT_FOUND" } }));
    expect(browser.siteRequests.size).toBe(0);
    expect((await shareTab(browser)).attachedTabs.map((t) => t.tabId)).toEqual([TAB]);
  });

  it("falls back to the toolbar when native requests are unavailable", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    browser.platform.tabs.requestSiteAccess = async () => { throw new Error("Rate limited"); };
    await open(socket, false);
    expect(socket.messages().find((m) => m.commandId === "open")?.result)
      .toMatchObject({ note: expect.stringContaining("click the loopin icon") });
  });

  it.each(["activeTab", "permanent"] as const)("attaches an accessible site without prompting on %s", async (access) => {
    const { browser, socket } = await connectedAgent(access, {
      e2eeOnly: false,
      tabSharing: access === "permanent" ? "everyTab" : "chosen",
    });
    if (access === "activeTab") await shareTab(browser);
    const popup = vi.fn(async () => {});
    browser.platform.tabs.showSiteAccessPopup = popup;
    browser.grantedOrigins.add(new URL(url).origin);
    await open(socket, true);
    expect(popup).not.toHaveBeenCalled();
    expect(browser.siteRequests.size).toBe(0);
    expect(browser.storageData.get("loopin_attached_tabs")).toMatchObject([
      { tabId: TAB, url: TAB_URL }, { tabId: 8, url, activeTabGranted: true },
    ]);
  });
});

describe("tab access model", () => {
  it("activeTab host: a cross-origin navigation revokes access and pauses the tab", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "nav",
      tabId: TAB,
      command: { type: "browser_navigate", url: "https://example.com/elsewhere" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({
          type: "command:response",
          commandId: "nav",
          result: expect.objectContaining({ type: "navigated", activeTabGrantRevoked: true }),
        }),
      ),
    );
    expect(storedTab(browser)).toMatchObject({ activeTabGranted: false });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "paused", badgeText: "!" }));
    // The completed load arrived without a URL, which Chrome-like hosts use to signal revocation.
    expect(socket.messages()).toContainEqual({
      type: "tab:grant_revoked",
      tabId: TAB,
      reason: "cross_origin_navigation",
    });
  });

  it("activeTab host: re-sharing the tab restores access", async () => {
    const { browser } = await connectedAgent("activeTab");
    await shareTab(browser);
    browser.emitRawUpdate(TAB, { status: "complete" }, { tabId: TAB, windowId: 1, status: "complete", active: true });
    await vi.waitFor(() => expect(storedTab(browser)).toMatchObject({ activeTabGranted: false }));

    const state = await shareTab(browser);
    expect(state.attachedTabs[0]).toMatchObject({ activeTabGranted: true });
  });

  it("permanent host: a cross-origin navigation returns a fresh snapshot and access stays", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "nav",
      tabId: TAB,
      command: { type: "browser_navigate", url: "https://example.com/elsewhere" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({
          type: "command:response",
          commandId: "nav",
          result: expect.objectContaining({ type: "snapshot", url: "https://example.com/elsewhere" }),
        }),
      ),
    );
    expect(storedTab(browser)).toMatchObject({ url: "https://example.com/elsewhere", activeTabGranted: true });
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:grant_revoked");
  });

  it("permanent host: a completed load without a URL never revokes access", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: false });
    await shareTab(browser);

    browser.emitRawUpdate(TAB, { status: "complete" }, { tabId: TAB, windowId: 1, status: "complete", active: true });
    const state = await browser.request({ type: "get_state" });

    expect(state).toMatchObject({ ok: true, data: { attachedTabs: [{ activeTabGranted: true }] } });
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:grant_revoked");
  });
});

describe("every-tab sharing (the Mac app)", () => {
  const OTHER = 8;
  const OTHER_URL = "https://example.com/";

  const everyTabAgent = (options: { e2eeOnly?: boolean } = {}) =>
    connectedAgent("permanent", { ...options, tabSharing: "everyTab" });

  it("shares every open tab once connected, and says so in its state", async () => {
    const { browser, socket } = await everyTabAgent({ e2eeOnly: false });

    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    await vi.waitFor(() => expect(announcedIds(socket)).toEqual([TAB]));
    const state = await browser.request({ type: "get_state" });
    expect(state).toMatchObject({
      ok: true,
      data: { tabSharing: "everyTab", attachedTabs: [{ tabId: TAB, url: TAB_URL, activeTabGranted: true }] },
    });
  });

  it("shares a tab as it opens, once, however many events it reports", async () => {
    const { browser, socket } = await everyTabAgent({ e2eeOnly: false });
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    browser.createTab(OTHER, OTHER_URL, "Example Domain");

    await vi.waitFor(() =>
      expect(browser.storageData.get("loopin_attached_tabs")).toContainEqual(
        expect.objectContaining({ tabId: OTHER, url: OTHER_URL, title: "Example Domain" }),
      ),
    );
    expect(attachedIds(browser)).toEqual([TAB, OTHER]);
    expect(announcedIds(socket).filter((id) => id === OTHER).length).toBeGreaterThanOrEqual(1);
  });

  it("runs commands in a tab nobody switched on", async () => {
    const { browser, socket } = await everyTabAgent({ e2eeOnly: false });
    browser.createTab(OTHER, OTHER_URL, "Example Domain");
    await vi.waitFor(() => expect(attachedIds(browser)).toContain(OTHER));

    socket.serverSends({ type: "command:dispatch", commandId: "c1", tabId: OTHER, command: { type: "browser_snapshot" } });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "command:response", commandId: "c1", ok: true }),
      ),
    );
  });

  it("forgets a tab when it closes", async () => {
    const { browser, socket } = await everyTabAgent({ e2eeOnly: false });
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    browser.closeTab(TAB);

    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([]));
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_closed" }),
    );
  });

  it("offers nothing to stop: refuses detach requests and has no Stop button to listen to", async () => {
    const { browser } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    expect(browser.platform.channel.onStopRequested).toBeUndefined();
    expect(await browser.request({ type: "tab_detach", tabId: TAB })).toEqual({
      ok: false,
      error: "Every tab in FakeBrowser is shared; there is nothing to stop.",
    });
    expect(await browser.request({ type: "tab_detach_all" })).toMatchObject({ ok: false });
    expect(attachedIds(browser)).toEqual([TAB]);
  });

  it("shares nothing while signed out, and stops sharing when the user signs out", async () => {
    const { browser } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));

    expect(await browser.request({ type: "auth_logout" })).toMatchObject({ ok: true, data: { attachedTabs: [] } });
    browser.createTab(OTHER, OTHER_URL);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const state = await browser.request({ type: "get_state" });
    expect(state).toMatchObject({ ok: true, data: { session: null, attachedTabs: [] } });
  });

  it("keeps every tab private from hosted MCP by default", async () => {
    const { browser, socket } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    browser.createTab(OTHER, OTHER_URL);
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB, OTHER]));

    expect(announcedIds(socket)).toEqual([]);
  });
});

describe("an agent its host signs in (Browsish)", () => {
  const hostBrowser = () => {
    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION, { tabSharing: "everyTab", hostAccount: true });
    browser.openTab(TAB, TAB_URL, "Docs");
    return browser;
  };
  const hostSession = (accessToken: string, expiresIn = 3_600_000) =>
    ({ kind: "delegated", accessToken, expiresAt: Date.now() + expiresIn }) as const;
  const start = async (browser: FakeBrowser) => {
    agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.com" });
    await agent.ready;
    return agent;
  };

  it("shares nothing until the host signs it in, then every open tab with hosted MCP", async () => {
    const browser = hostBrowser();
    const hosted = await start(browser);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(attachedIds(browser)).toEqual([]);

    await hosted.setHostSession(hostSession("host-token"));

    const socket = FakeWebSocket.latest();
    expect(new URL(socket.url).searchParams.get("access_token")).toBe("host-token");
    expect(attachedIds(browser)).toEqual([TAB]);
    socket.serverOpens();
    await vi.waitFor(() => expect(announcedIds(socket)).toEqual([TAB]));
  });

  it("keeps the token out of persistent storage and out of what the popup sees", async () => {
    const browser = hostBrowser();
    const hosted = await start(browser);
    await hosted.setHostSession(hostSession("host-token"));

    const response = await hosted.handleRequest({ type: "get_state" });
    expect(response).toMatchObject({ ok: true, data: { e2eeOnly: false, connectionMode: "cloud" } });
    expect(JSON.stringify(response)).not.toContain("host-token");
    expect(JSON.stringify([...browser.storageData])).not.toContain("host-token");
  });

  it("drops what an earlier release's own sign-in and encryption setting left behind", async () => {
    const browser = hostBrowser();
    browser.storageData.set("loopin_bouncer_session", { kind: "device", accessToken: "old", expiresAt: Date.now() + 1e6 });
    browser.storageData.set("loopin_connection_mode", "local");
    browser.storageData.set("loopin_e2ee_only", true);
    const hosted = await start(browser);

    expect(await hosted.handleRequest({ type: "get_state" })).toMatchObject({
      data: { session: null, connectionMode: "cloud", e2eeOnly: false },
    });
    expect(browser.storageData.has("loopin_bouncer_session")).toBe(false);
  });

  it("reconnects with a renewed session after the last one ran out", async () => {
    const browser = hostBrowser();
    const hosted = await start(browser);
    await hosted.setHostSession(hostSession("expired", -1));
    expect(FakeWebSocket.instances).toHaveLength(0);

    await hosted.setHostSession(hostSession("renewed"));
    expect(new URL(FakeWebSocket.latest().url).searchParams.get("access_token")).toBe("renewed");
  });

  it("stops sharing when the host signs it out", async () => {
    const browser = hostBrowser();
    const hosted = await start(browser);
    await hosted.setHostSession(hostSession("host-token"));
    FakeWebSocket.latest().serverOpens();

    await hosted.setHostSession(null);
    expect(attachedIds(browser)).toEqual([]);
    expect(browser.sessionData.has("loopin_bouncer_session")).toBe(false);
    expect(await hosted.handleRequest({ type: "get_state" })).toMatchObject({
      data: { session: null, wsStatus: "disconnected" },
    });
  });

  it("leaves no badge on the toolbar button when the host signs it out", async () => {
    const browser = hostBrowser();
    const secondTab = TAB + 1;
    browser.openTab(secondTab, "https://other.example/", "Other");
    const { toolbar } = browser.platform;
    const render = toolbar.render.bind(toolbar);
    // Chrome sets a badge in several steps, and clears one in fewer.
    toolbar.render = async (tabId, state) => {
      await new Promise((resolve) => setTimeout(resolve, state ? 10 : 1));
      await render(tabId, state);
    };
    const hosted = await start(browser);
    await hosted.setHostSession(hostSession("host-token"));
    FakeWebSocket.latest().serverOpens();
    await vi.waitFor(() => expect(browser.lastRender(secondTab)).toMatchObject({ badgeText: "ON" }));

    await hosted.setHostSession(null);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([null, TAB, secondTab].map((tabId) => browser.lastRender(tabId))).toEqual([null, null, null]);
  });

  it.each([
    { type: "auth_start_device" },
    { type: "local_enable" },
    { type: "pair_start" },
    { type: "set_e2ee_only", enabled: true },
  ] as const)("refuses $type", async (request) => {
    const hosted = await start(hostBrowser());
    expect(await hosted.handleRequest(request)).toEqual({
      ok: false,
      error: "FakeBrowser signs loopin in with its own account.",
    });
  });
});

describe("access recovery and connection resilience", () => {
  it("auto-resumes a paused tab when a completed navigation returns to an accessible site", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);

    // Cross-origin navigation pauses the tab.
    browser.navigateTab(TAB, "https://accounts.other.test/login", "Login");
    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(false));

    // Returning to a site with permanent host permission reveals tab.url on load completion.
    const tab = browser.tabsById.get(TAB)!;
    tab.url = TAB_URL;
    tab.title = "Profile";
    tab.granted = true;
    tab.status = "complete";
    browser.emitUpdated(tab, { status: "complete", url: TAB_URL });

    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(true));
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({
        type: "tab:attached",
        tab: expect.objectContaining({ tabId: TAB, url: TAB_URL, activeTabGranted: true }),
      }),
    );
  });

  it("resumes an existing paused tab (without pendingSiteAccess) when matching host permission is granted", async () => {
    const { browser } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);

    browser.navigateTab(TAB, "https://docs.other.test/guide", "Guide");
    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(false));
    expect(storedTab(browser)?.pendingSiteAccess).toBeUndefined();

    browser.tabsById.get(TAB)!.granted = true;
    browser.emitHostPermissionsAdded(["*://docs.other.test/*"]);

    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(true));
    expect(storedTab(browser)?.url).toBe("https://docs.other.test/guide");
  });

  it("tells the server when access to a shared tab becomes saved, and when it is temporary again", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    const announced = () => socket.messages().filter((m) => m.type === "tab:attached").map((m) => (m.tab as { grant?: string }).grant);
    expect(announced()).toEqual(["temporary"]);

    browser.grantedOrigins.add(new URL(TAB_URL).origin);
    browser.emitHostPermissionsAdded(["https://unrelated.test/*"]);
    browser.emitHostPermissionsAdded(["https://github.com/*"]);
    await vi.waitFor(() => expect(announced()).toEqual(["temporary", "saved"]));

    // The user removed the grant, but had also shared this tab, so it stays accessible.
    browser.grantedOrigins.clear();
    browser.emitHostPermissionsRemoved(["https://github.com/*"]);
    await vi.waitFor(() => expect(announced()).toEqual(["temporary", "saved", "temporary"]));
    expect(storedTab(browser)?.activeTabGranted).toBe(true);
  });

  it("pauses a live tab immediately when its host permission is removed", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    expect(storedTab(browser)?.activeTabGranted).toBe(true);

    browser.tabsById.get(TAB)!.granted = false;
    browser.emitHostPermissionsRemoved(["*://github.com/*"]);

    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(false));
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({ type: "tab:grant_revoked", tabId: TAB, reason: "permission_removed" }),
    );
  });

  it("does not pause a live tab when a screenshot fails with ACTIVE_TAB_REQUIRED while the tab itself is still accessible", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    // Simulate a raced captureVisibleTab failing because another tab became active momentarily.
    browser.platform.captureScreenshot = async () => {
      throw new Error("Either the '<all_urls>' or 'activeTab' permission is required.");
    };

    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd_ss",
      tabId: TAB,
      command: { type: "browser_take_screenshot" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "command:error", commandId: "cmd_ss" }),
      ),
    );
    // The shared tab itself still has live access (tab.url is visible), so it must remain granted.
    expect(storedTab(browser)?.activeTabGranted).toBe(true);
  });

  it("keeps reconnecting after a transient network error during token refresh", async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
      browser.openTab(TAB, TAB_URL, "Profile");
      browser.storageData.set("loopin_bouncer_session", {
        ...deviceSession(),
        expiresAt: Date.now() - 10_000,
      });
      // First refresh attempt fails with a transient network error (not a 4xx Bouncer refusal).
      const fetchMock = vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      });
      vi.stubGlobal("fetch", fetchMock);

      agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.com" });
      await agent.ready;
      expect(FakeWebSocket.instances.length).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(browser.storageData.get("loopin_bouncer_session")).toBeTruthy();

      // Simulate token/network recovery before the scheduled backoff fires (no popup needed).
      browser.storageData.set("loopin_bouncer_session", {
        ...deviceSession(),
        expiresAt: Date.now() + 3_600_000,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeWebSocket.instances.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes and reconnects a half-open WebSocket when server pongs stop arriving", async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
      browser.openTab(TAB, TAB_URL, "Profile");
      browser.storageData.set("loopin_bouncer_session", deviceSession());

      agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.com" });
      await agent.ready;
      expect(FakeWebSocket.instances.length).toBe(1);
      const first = FakeWebSocket.latest();
      first.serverOpens();

      // Advance past 3 heartbeats (60s) with zero pongs from the server, plus reconnect backoff.
      await vi.advanceTimersByTimeAsync(62_000);
      expect(first.readyState).toBe(FakeWebSocket.CLOSED);
      expect(FakeWebSocket.instances.length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles tab access and reconnects when onWake fires", async () => {
    const { browser, socket } = await connectedAgent("activeTab", { e2eeOnly: false });
    await shareTab(browser);
    browser.tabsById.get(TAB)!.granted = false;
    socket.serverCloses(1011, "network drop");

    browser.emitWake();

    await vi.waitFor(() => expect(storedTab(browser)?.activeTabGranted).toBe(false));
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2));
  });
});
