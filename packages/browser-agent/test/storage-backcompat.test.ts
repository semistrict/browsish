/**
 * Verifies that upgrading the Chrome extension from EVERY prior Chrome Web Store release
 * (`0.1.0` through `0.7.0`) preserves valid local state (browser ID, prefix, sessions, PQ
 * identity, paired CLIs, known devices) and cleanly drops obsolete pre-cutover state, through the
 * shared agent store that now owns these keys (the extension maps it onto `chrome.storage.local`).
 *
 * Shared tabs are the one deliberate exception: they are bound to the browser session whose tab
 * IDs they name (`loopin_attached_tabs_session`). No CWS release recorded that session, so their
 * shared tabs are forgotten on upgrade rather than trusted to still name the same tabs.
 */
import { generateBrowserIdentity } from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import type { KeyValueStorage } from "../src/platform";
import { getRecentActivityKind, getTabVisualState } from "../src/state/activity";
import { createAgentStore, isDeviceSession, type AgentStore } from "../src/state/store";

const SESSION = "browser-session-now";

/** The extension's `chrome.storage.local` as a prior release left it, behind the platform's storage seam. */
function storageFrom(initial: Record<string, unknown>): { store: AgentStore; data: Map<string, unknown>; storage: KeyValueStorage } {
  const data = new Map<string, unknown>(Object.entries(initial));
  const storage: KeyValueStorage = {
    async get(keys) {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (data.has(k)) out[k] = data.get(k);
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    async remove(keys) {
      for (const k of keys) data.delete(k);
    },
  };
  return { store: createAgentStore(storage, async () => SESSION), data, storage };
}

describe("encrypted CLI preference", () => {
  it("requires a literal false to opt in to hosted MCP", async () => {
    for (const value of [undefined, null, "false", 0, true]) {
      const { store } = storageFrom(value === undefined ? {} : { loopin_e2ee_only: value });
      expect((await store.read()).e2eeOnly).toBe(true);
    }
  });

  it.each([true, false])("preserves a saved %s across sign-out and restarts", async (enabled) => {
    const { store, storage } = storageFrom({ loopin_e2ee_only: enabled });
    expect((await store.read()).e2eeOnly).toBe(enabled);
    await store.saveSession(null);
    const restart = () => createAgentStore(storage, async () => SESSION);
    expect((await restart().read()).e2eeOnly).toBe(enabled);
    await store.saveE2eeOnly(!enabled);
    expect((await restart().read()).e2eeOnly).toBe(!enabled);
  });
});

it("keeps only the last 20 closures through worker restarts and clears them at privacy boundaries", async () => {
  const local = storageFrom({});
  const session = storageFrom({});
  const boot = () => createAgentStore(local.storage, async () => SESSION, session.storage);
  const store = boot();
  for (let i = 1; i <= 22; i++) await store.recordClosed({ closedAt: i });
  expect(local.data.size).toBe(0);
  const restarted = boot();
  expect((await restarted.recentlyClosed()).map((tab) => tab.closedAt))
    .toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
  await restarted.saveE2eeOnly(true);
  expect(await restarted.recentlyClosed()).toEqual([]);
  await restarted.recordClosed({ closedAt: 23 });
  await restarted.saveSession(null);
  expect(await boot().recentlyClosed()).toEqual([]);
});

describe("Chrome Web Store upgrade storage backwards compatibility", () => {
  it("upgrades CWS 0.1.0 storage (legacy loopin_session, single loopin_attached_tab, pre-0.6.0 pendingDeviceLogin)", async () => {
    const { store, data } = storageFrom({
      loopin_session: {
        idToken: "eyJ_legacy_id_token",
        refreshToken: "rt_legacy",
        expiresAt: Date.now() + 3600_000,
        user: { sub: "usr_010" },
      },
      loopin_attached_tab: {
        tabId: 12,
        windowId: 1,
        url: "https://example.com/",
        title: "Example 0.1.0",
        activeTabGranted: true,
      },
      loopin_pending_device_login: {
        deviceCode: "dc_old_010",
        userCode: "OLD-010",
        verificationUri: "https://bouncer.semistrict.com/device",
        verificationUriComplete: "https://bouncer.semistrict.com/device?code=OLD-010",
        expiresIn: 600,
        interval: 5,
        startedAt: Date.now(),
        // No deviceFingerprint in 0.1.0
      },
    });

    const state = await store.read();
    expect(state.session).toBeNull();
    expect(data.has("loopin_session")).toBe(false);
    expect(state.pendingDeviceLogin).toBeNull();
    expect(data.has("loopin_pending_device_login")).toBe(false);
    // The single shared tab predates browser-session binding: forgotten, not migrated.
    expect(state.attachedTabs).toEqual([]);
    expect(data.has("loopin_attached_tab")).toBe(false);
    expect(data.has("loopin_attached_tabs")).toBe(false);
  });

  it("upgrades CWS 0.2.0 storage (drops loopin_session, keeps browserId, browserPrefix; forgets session-unbound attachedTabs)", async () => {
    const browserId = crypto.randomUUID();
    const { store, data } = storageFrom({
      loopin_session: { idToken: "eyJ_020", refreshToken: "rt_020", expiresAt: Date.now() + 3600_000 },
      loopin_browser_id: browserId,
      loopin_browser_prefix: "k",
      loopin_attached_tabs: [
        { tabId: 22, windowId: 1, url: "https://v020.example/", title: "v0.2.0", activeTabGranted: true },
      ],
    });

    const state = await store.read();
    expect(state.session).toBeNull();
    expect(data.has("loopin_session")).toBe(false);
    expect(state.browserPrefix).toBe("k");
    expect(await store.getOrCreateBrowserId()).toBe(browserId);
    expect(state.attachedTabs).toEqual([]);
    expect(data.has("loopin_attached_tabs")).toBe(false);
  });

  it("upgrades CWS 0.3.0 storage (preserves TokenSession, drops token-mode pendingDeviceLogin lacking deviceCode)", async () => {
    const tokenSession = {
      token: "bws1.token_mode_session_030",
      refreshAt: Math.floor(Date.now() / 1000) + 3600,
      user: {
        sub: "usr_030",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
      },
    };
    const { store, data } = storageFrom({
      loopin_bouncer_session: tokenSession,
      loopin_pending_device_login: {
        deviceToken: "bws1.pending_device_030",
        userCode: "TOK-030",
        verificationUri: "https://bouncer.semistrict.com/device",
        verificationUriComplete: "https://bouncer.semistrict.com/device?code=TOK-030",
        expiresIn: 600,
        interval: 5,
        startedAt: Date.now(),
      },
      loopin_browser_id: "11111111-1111-4111-8111-111111111111",
      loopin_browser_prefix: "m",
      loopin_attached_tabs: [
        { tabId: 30, windowId: 1, url: "https://v030.example/", title: "v0.3.0", activeTabGranted: true },
      ],
    });

    const state = await store.read();
    expect(state.session).toEqual(tokenSession);
    expect(isDeviceSession(state.session)).toBe(false);
    expect(state.pendingDeviceLogin).toBeNull();
    expect(data.has("loopin_pending_device_login")).toBe(false);
    expect(await store.getOrCreateBrowserId()).toBe("11111111-1111-4111-8111-111111111111");
    expect(state.attachedTabs).toEqual([]);
    expect(state.browserPrefix).toBe("m");
    expect(state.e2eeOnly).toBe(true);
    expect(state.pairedClients).toEqual([]);
    expect(state.knownCertifiedDevices).toEqual([]);
  });

  it("upgrades CWS 0.4.0 / 0.5.0 / 0.5.1 storage (preserves TokenSession, PQ BrowserIdentity with 32-byte seed, pairedClients, e2eeOnly)", async () => {
    const identity = await generateBrowserIdentity();
    // 32-byte hybrid KEM root seed is 43 base64url chars (fixed in 0.5.1, must stay valid forever)
    expect(identity.kemSecretKey.length).toBe(43);
    const now = Date.now();

    const { store } = storageFrom({
      loopin_bouncer_session: {
        token: "bws1.session_051",
        refreshAt: Math.floor(now / 1000) + 3600,
        user: {
          sub: "usr_051",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
          act: null,
        },
      },
      loopin_browser_prefix: "p",
      loopin_e2ee_identity: identity,
      loopin_e2ee_only: true,
      loopin_paired_clients: [
        {
          keyId: "cli_key_040",
          signPublicKey: "pub_040",
          name: "old-laptop",
          fingerprint: "1111-2222-3333-4444",
          pairedAt: now - 10_000,
        },
      ],
      loopin_attached_tabs: [
        {
          tabId: 50,
          windowId: 1,
          url: "https://v050.example/",
          title: "v0.5.0 Tab",
          activeTabGranted: true,
          // 0.5.0 activity shape (before 0.7.0 added lastDoneAt / lastDoneMessage)
          activity: {
            lastQueryAt: now - 5_000,
            lastCommandAt: now - 5_000,
            lastCommandKind: "query",
            lastCommandLabel: "Reading page",
          },
        },
      ],
    });

    const state = await store.read();
    expect(state.e2eeOnly).toBe(true);
    expect(state.pairedClients).toHaveLength(1);
    expect(state.pairedClients[0]?.keyId).toBe("cli_key_040");
    expect(state.browserPrefix).toBe("p");
    expect(state.attachedTabs).toEqual([]);

    // Existing PQ identity must be reused, NOT regenerated!
    const loadedIdentity = await store.getOrCreateBrowserIdentity();
    expect(loadedIdentity).toEqual(identity);
  });

  it("upgrades CWS 0.6.0 / 0.6.1 / 0.7.0 storage (preserves DeviceSession, knownCertifiedDevices, device-cert pendingDeviceLogin, done activity)", async () => {
    const now = Date.now();
    const deviceSession = {
      kind: "device" as const,
      user: {
        sub: "usr_070",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
      },
      accessToken: "bat_070",
      refreshToken: "brt_070",
      expiresAt: now + 3600_000,
      deviceCert: "cert.payload.sig",
      deviceId: "dev_browser_070",
      deviceCertExp: Math.floor(now / 1000) + 86400,
      fingerprint: "aaaa-bbbb-cccc-dddd-eeee",
    };
    const pendingDeviceLogin = {
      deviceCode: "dc_060",
      userCode: "CERT-060",
      verificationUri: "https://bouncer.semistrict.com/device",
      verificationUriComplete: "https://bouncer.semistrict.com/device?code=CERT-060",
      expiresIn: 600,
      interval: 5,
      deviceFingerprint: "aaaa-bbbb-cccc-dddd-eeee",
      startedAt: now,
    };

    const { store } = storageFrom({
      loopin_bouncer_session: deviceSession,
      loopin_pending_device_login: pendingDeviceLogin,
      loopin_browser_prefix: "z",
      loopin_known_certified_devices: [
        {
          deviceId: "dev_cli_060",
          name: "work-mac",
          fingerprint: "1234-5678-90ab-cdef-0000",
          firstSeenAt: now - 60_000,
          lastSeenAt: now - 1_000,
          unseen: false,
        },
      ],
      loopin_attached_tabs: [
        {
          tabId: 70,
          windowId: 1,
          url: "https://v070.example/",
          title: "v0.7.0 Tab",
          activeTabGranted: true,
          activity: {
            lastDoneAt: now - 2_000,
            lastDoneMessage: "Token created",
            lastCommandAt: now - 2_000,
            lastCommandKind: "done",
            lastCommandLabel: "Token created",
          },
        },
      ],
    });

    const state = await store.read();
    expect(isDeviceSession(state.session)).toBe(true);
    expect(state.session).toEqual(deviceSession);
    expect(state.pendingDeviceLogin).toEqual(pendingDeviceLogin);
    expect(state.knownCertifiedDevices).toHaveLength(1);
    expect(state.knownCertifiedDevices[0]?.deviceId).toBe("dev_cli_060");
    expect(state.browserPrefix).toBe("z");
    expect(state.attachedTabs).toEqual([]);
  });

  it("renders the tab activity records of every release (pre-done 0.5.x and 0.7.0 done) once re-shared", async () => {
    const now = Date.now();
    // Shared again in the current browser session, carrying the activity shapes older releases wrote.
    const { store } = storageFrom({
      loopin_attached_tabs_session: SESSION,
      loopin_attached_tabs: [
        {
          tabId: 50,
          windowId: 1,
          url: "https://v050.example/",
          title: "v0.5.0 Tab",
          activeTabGranted: true,
          // 0.5.0 activity shape (before 0.7.0 added "done")
          activity: {
            lastQueryAt: now - 5_000,
            lastCommandAt: now - 5_000,
            lastCommandKind: "query",
            lastCommandLabel: "Reading page",
          },
        },
        {
          tabId: 70,
          windowId: 1,
          url: "https://v070.example/",
          title: "v0.7.0 Tab",
          activeTabGranted: true,
          activity: {
            lastDoneAt: now - 2_000,
            lastDoneMessage: "Token created",
            lastCommandAt: now - 2_000,
            lastCommandKind: "done",
            lastCommandLabel: "Token created",
          },
        },
      ],
    });

    const [v050, v070] = (await store.read()).attachedTabs;
    expect(getRecentActivityKind(v050!.activity, now)).toEqual({ kind: "query", at: now - 5_000 });
    expect(getTabVisualState(v050!, "connected", undefined, now).badgeText).toBe("QRY");
    expect(getRecentActivityKind(v070!.activity, now)).toEqual({ kind: "done", at: now - 2_000 });
    expect(getTabVisualState(v070!, "connected", undefined, now).badgeText).toBe("DONE");
  });
});
