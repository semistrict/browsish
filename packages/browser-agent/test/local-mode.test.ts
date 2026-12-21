import {
  DEFAULT_LOCAL_RELAY_URL,
  formatKeyFingerprint,
  generateCliIdentity,
} from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgent, type Agent } from "../src/core/agent";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import { FakeBrowser } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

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

describe("browser-agent local mode (same-machine without Cloudflare or Bouncer)", () => {
  it("enables local mode without signing in, connects to 127.0.0.1, shares tabs, and blocks hosted commands", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION, { tabSharing: "chosen" });
    browser.openTab(7, "https://example.com/", "Example");

    agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.test" });
    await agent.ready;
    expect(FakeWebSocket.instances).toHaveLength(0);

    const enabled = await agent.handleRequest({ type: "local_enable" });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    expect(enabled.data.connectionMode).toBe("local");
    expect(enabled.data.localRelayUrl).toBe(DEFAULT_LOCAL_RELAY_URL);
    expect(enabled.data.browserPrefix).toMatch(/^[0-9a-hjkmnp-tv-z]$/);
    expect(enabled.data.session).toBeNull();

    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toMatch(/^ws:\/\/127\.0\.0\.1:47821\/ws\?/);
    expect(ws.url).toContain(`prefix=${enabled.data.browserPrefix}`);

    ws.serverOpens();
    ws.serverSends({
      type: "connected",
      connectionId: "local-conn-1",
      userSub: "local",
      browserPrefix: enabled.data.browserPrefix!,
    });

    // Attach tab in local mode without any Bouncer session.
    const attached = await agent.handleRequest({
      type: "tab_attach",
      tab: { tabId: 7, windowId: 1, url: "https://example.com/", title: "Example" },
    });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(attached.data.attachedTabs).toHaveLength(1);

    // Local mode never sends plaintext tab:attached messages and refuses hosted commands.
    expect(ws.messages().some((m) => m.type === "tab:attached")).toBe(false);
    ws.serverSends({
      type: "command:dispatch",
      commandId: "cmd_hosted_1",
      tabId: 7,
      command: { type: "browser_snapshot" },
    });
    await vi.waitFor(() => {
      const err = ws.messages().find((m) => m.commandId === "cmd_hosted_1") as
        | { error?: { code?: string } }
        | undefined;
      expect(err?.error?.code).toBe("E2EE_REQUIRED");
    });

    // local_prepare_copy mints a single-use pairing token when 0 CLIs are paired yet.
    const prepared = await agent.handleRequest({ type: "local_prepare_copy" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.data.activePairing?.token).toMatch(/^lp2\./);
    expect(prepared.data.activePairing?.command).toContain("--local");

    // Rejects non-loopback local URLs.
    const badUrl = await agent.handleRequest({
      type: "local_set_url",
      localRelayUrl: "http://192.168.1.5:47821",
    });
    expect(badUrl.ok).toBe(false);

    // Disconnecting returns cleanly to cloud mode and forgets shared tabs.
    const disabled = await agent.handleRequest({ type: "local_disable" });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    expect(disabled.data.connectionMode).toBe("cloud");
    expect(disabled.data.attachedTabs).toHaveLength(0);
  });

  it("auto-starts and auto-pairs via platform.localRelay.ensureReady on everyTab hosts", async () => {
    const cliIdentity = await generateCliIdentity();
    const cliFingerprint = await formatKeyFingerprint(cliIdentity.keyId);
    const ensureReady = vi.fn(async () => ({
      origin: "http://127.0.0.1:49001",
      wsToken: "local_ws_token_1234567890",
      cliClient: {
        keyId: cliIdentity.keyId,
        signPublicKey: cliIdentity.signPublicKey,
        name: "mac-cli",
        fingerprint: cliFingerprint,
      },
    }));

    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION, { tabSharing: "everyTab" });
    browser.openTab(3, "https://example.org/", "Example Org");

    agent = startAgent(
      { ...browser.platform, localRelay: { ensureReady } },
      { backendUrl: "https://loopin.example.test" },
    );
    await agent.ready;

    const enabled = await agent.handleRequest({ type: "local_enable" });
    expect(enabled.ok).toBe(true);

    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    expect(ensureReady).toHaveBeenCalledTimes(1);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toContain("ws://127.0.0.1:49001/ws?");
    expect(ws.url).toContain("access_token=local_ws_token_1234567890");

    const stateRes = await agent.handleRequest({ type: "get_state" });
    expect(stateRes.ok).toBe(true);
    if (!stateRes.ok) return;
    expect(stateRes.data.localRelayUrl).toBe("http://127.0.0.1:49001");
    expect(stateRes.data.pairedClients).toHaveLength(1);
    expect(stateRes.data.pairedClients[0]?.keyId).toBe(cliIdentity.keyId);
    // everyTab host shares open tabs automatically in local mode.
    expect(stateRes.data.attachedTabs.map((t) => t.tabId)).toEqual([3]);
  });

  it("preserves shared tabs when switching between Local and Cloud modes", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION, { tabSharing: "chosen" });
    browser.openTab(7, "https://example.com/", "Example");

    agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.test" });
    await agent.ready;

    await agent.handleRequest({ type: "local_enable" });
    await agent.handleRequest({
      type: "tab_attach",
      tab: { tabId: 7, windowId: 1, url: "https://example.com/", title: "Example" },
    });

    // Simulate a saved cloud session and switch to "Another computer" (cloud_enable).
    await browser.platform.storage.set({
      loopin_bouncer_session: {
        kind: "device",
        user: {
          sub: "u1",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
        },
        accessToken: "bat_test",
        refreshToken: "brt_test",
        expiresAt: Date.now() + 3_600_000,
        deviceCert: "mock.device.cert",
        deviceId: "dev_browser_1",
        deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
        fingerprint: "3f9a-1c07-b2e4-90dd-5a61",
      },
    });

    const cloudRes = await agent.handleRequest({ type: "cloud_enable" });
    expect(cloudRes.ok).toBe(true);
    if (!cloudRes.ok) return;
    expect(cloudRes.data.connectionMode).toBe("cloud");
    // Already-shared tab stays shared across the Local -> Cloud switch.
    expect(cloudRes.data.attachedTabs.map((t) => t.tabId)).toEqual([7]);

    // Switching back to Local keeps both the tab and the saved cloud session.
    const backLocal = await agent.handleRequest({ type: "local_enable" });
    expect(backLocal.ok).toBe(true);
    if (!backLocal.ok) return;
    expect(backLocal.data.connectionMode).toBe("local");
    expect(backLocal.data.session).not.toBeNull();
    expect(backLocal.data.attachedTabs.map((t) => t.tabId)).toEqual([7]);
  });
});
