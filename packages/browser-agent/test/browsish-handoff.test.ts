/** End-to-end tests for Browsish Bouncer device login and E2EE session handoff. */
import {
  HANDOFF_CRYPTO_SUITE,
  HANDOFF_PROTOCOL_VERSION,
  generateHandoffKeyPair,
  openSessionHandoffEnvelope,
  type HandoffEnvelope,
  type SessionHandoffPayload,
} from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowsishHandoffProgress } from "../src/agent-api";
import { startAgent, type Agent } from "../src/core/agent";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { BrowsishWebAuthResult } from "../src/platform";
import type { DeviceSession } from "../src/state/store";
import { FakeBrowser } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

const BROWSISH_URL = "https://browsish.example.com";

const makeDeviceSession = (accessToken = "bat_browsish_1"): DeviceSession => ({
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
  accessToken,
  refreshToken: "brt_browsish_1",
  expiresAt: Date.now() + 3_600_000,
  deviceCert: "mock.browsish.cert",
  deviceId: "dev_browsish_1",
  deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
  fingerprint: "3f9a-1c07-b2e4-90dd-5a61",
});

const samplePayload = (): SessionHandoffPayload => ({
  v: HANDOFF_PROTOCOL_VERSION,
  ts: Date.now(),
  url: "https://app.example.com/inbox",
  origin: "https://app.example.com",
  title: "Inbox",
  cookies: [
    {
      name: "session",
      value: "s3cr3t",
      domain: ".example.com",
      hostOnly: false,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      session: true,
    },
  ],
  localStorage: [["theme", "dark"]],
  sessionStorage: [["draft", "hello"]],
  indexedDb: [
    {
      name: "authDb",
      version: 1,
      stores: [
        {
          name: "tokens",
          keyPath: "id",
          autoIncrement: false,
          indexes: [],
          records: [{ key: "primary", value: { id: "primary", tok: "abc" } }],
        },
      ],
    },
  ],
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

describe("Browsish E2EE session handoff", () => {
  it("fetches pubkey, encrypts session client-side, posts opaque envelope, and opens openUrl", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let receivedEnvelope: HandoffEnvelope | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization");
      if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
        expect(auth).toBe("Bearer bat_browsish");
        return Response.json({
          v: HANDOFF_PROTOCOL_VERSION,
          suite: HANDOFF_CRYPTO_SUITE,
          keyId: serverKey.keyId,
          publicKey: serverKey.publicKey,
        });
      }
      if (url === `${BROWSISH_URL}/api/handoff/session`) {
        expect(auth).toBe("Bearer bat_browsish");
        const body = JSON.parse(String(init?.body)) as { envelope: HandoffEnvelope; context: string };
        expect(body.context).toBe("default");
        // Verify no plaintext secrets leaked outside the ciphertext
        expect(String(init?.body)).not.toContain("s3cr3t");
        expect(String(init?.body)).not.toContain("app.example.com");
        receivedEnvelope = body.envelope;
        return Response.json({
          ok: true,
          tabId: 42,
          url: "https://app.example.com/inbox",
          openUrl: `${BROWSISH_URL}/i/tok_123/`,
          seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const payload = samplePayload();
    const res = await browser.request({ type: "browsish_handoff", payload });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.lastBrowsishHandoff).toMatchObject({
      url: payload.url,
      openUrl: `${BROWSISH_URL}/i/tok_123/`,
      seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
    });
    expect(browser.createdTabs).toContain(`${BROWSISH_URL}/i/tok_123/`);

    // Verify container can decrypt the exact envelope sent by the agent
    expect(receivedEnvelope).not.toBeNull();
    const decrypted = await openSessionHandoffEnvelope({
      envelope: receivedEnvelope!,
      serverKeyId: serverKey.keyId,
      serverPublicKeyBytes: serverKey.publicKeyBytes,
      serverPrivateKey: serverKey.privateKey,
    });
    expect(decrypted).toEqual(payload);
  });

  it("retries once automatically when container returns 409 KEY_MISMATCH", async () => {
    const oldKey = await generateHandoffKeyPair();
    const newKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let pubkeyCalls = 0;
    let sessionCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
        pubkeyCalls += 1;
        const k = pubkeyCalls === 1 ? oldKey : newKey;
        return Response.json({
          v: HANDOFF_PROTOCOL_VERSION,
          suite: HANDOFF_CRYPTO_SUITE,
          keyId: k.keyId,
          publicKey: k.publicKey,
        });
      }
      if (url === `${BROWSISH_URL}/api/handoff/session`) {
        sessionCalls += 1;
        const body = JSON.parse(String(init?.body)) as { envelope: HandoffEnvelope };
        if (body.envelope.keyId !== newKey.keyId) {
          return Response.json({ error: "Key rotated", code: "KEY_MISMATCH" }, { status: 409 });
        }
        const decrypted = await openSessionHandoffEnvelope({
          envelope: body.envelope,
          serverKeyId: newKey.keyId,
          serverPublicKeyBytes: newKey.publicKeyBytes,
          serverPrivateKey: newKey.privateKey,
        });
        expect(decrypted.url).toBe("https://app.example.com/inbox");
        return Response.json({
          ok: true,
          tabId: 7,
          url: decrypted.url,
          openUrl: `${BROWSISH_URL}/i/tok_retry/`,
          seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const res = await browser.request({ type: "browsish_handoff", payload: samplePayload() });
    expect(res.ok).toBe(true);
    expect(pubkeyCalls).toBe(2);
    expect(sessionCalls).toBe(2);
    expect(browser.createdTabs).toContain(`${BROWSISH_URL}/i/tok_retry/`);
  });

  it("fails cleanly when not signed into Browsish", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const res = await browser.request({ type: "browsish_handoff", payload: samplePayload() });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/Sign in to Browsish/i);
    }
  });

  it("completes background handoff on permission grant and deduplicates by handoffId", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let onHandoffReady: ((tab: { tabId: number; url?: string }, handoffId: string) => void) | null = null;
    const captureTabSession = vi.fn(async () => samplePayload());
    const platform = {
      ...browser.platform,
      captureTabSession,
      channel: {
        ...browser.platform.channel,
        onBrowsishHandoffReady(listener: (tab: { tabId: number; url?: string }, handoffId: string) => void) {
          onHandoffReady = listener;
          return () => {
            onHandoffReady = null;
          };
        },
      },
    };

    let postCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          return Response.json({
            v: HANDOFF_PROTOCOL_VERSION,
            suite: HANDOFF_CRYPTO_SUITE,
            keyId: serverKey.keyId,
            publicKey: serverKey.publicKey,
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          postCount += 1;
          return Response.json({
            ok: true,
            tabId: 9,
            url: "https://app.example.com/inbox",
            openUrl: `${BROWSISH_URL}/i/tok_bg/`,
            seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    // Simulate both macOS `permissions.onAdded` AND a fallback popup request for the same handoffId
    onHandoffReady!(tab, "hid-123");
    const res = await browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-123" });
    expect(res.ok).toBe(true);
    expect(captureTabSession).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);
    expect(browser.createdTabs).toEqual([`${BROWSISH_URL}/i/tok_bg/`]);
  });

  it("opens the handoff tab immediately, overlaps capture + container wake, reports stages, and navigates in place", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let resolveCapture!: (p: SessionHandoffPayload) => void;
    let resolvePubkey!: (r: Response) => void;
    let resolveSession!: (r: Response) => void;
    const captureTabSession = vi.fn(
      () =>
        new Promise<SessionHandoffPayload>((resolve) => {
          resolveCapture = resolve;
        }),
    );

    const progressUpdates: BrowsishHandoffProgress[] = [];
    const openedTabs: Array<{ handoffId: string; sourceTabId?: number }> = [];
    const handoffTabId = 99;
    const platform = {
      ...browser.platform,
      captureTabSession,
      openBrowsishHandoffTab: vi.fn(async (handoffId: string, sourceTab?: { tabId: number }) => {
        openedTabs.push({ handoffId, sourceTabId: sourceTab?.tabId });
        browser.openTab(handoffTabId, `chrome-extension://ext/handoff.html?id=${handoffId}`, "Opening…");
        return { tabId: handoffTabId, windowId: 1 };
      }),
      notifyBrowsishHandoffProgress: (progress: BrowsishHandoffProgress) => {
        progressUpdates.push(progress);
      },
    };

    let pubkeyStarted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          pubkeyStarted = true;
          return new Promise<Response>((resolve) => {
            resolvePubkey = resolve;
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          return new Promise<Response>((resolve) => {
            resolveSession = resolve;
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    const reqPromise = browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-live" });

    // Handoff tab opens immediately and pubkey fetch starts BEFORE capture finishes!
    await vi.waitFor(() => {
      expect(openedTabs).toEqual([{ handoffId: "hid-live", sourceTabId: 11 }]);
      expect(pubkeyStarted).toBe(true);
    });

    // Finish local capture while container is still cold-starting -> stage moves to "connecting"
    resolveCapture(samplePayload());
    await vi.waitFor(() => {
      expect(progressUpdates.at(-1)?.stage).toBe("connecting");
    });
    expect(progressUpdates.at(-1)?.captured).toEqual({
      cookies: 1,
      localStorage: 1,
      sessionStorage: 1,
      indexedDbDatabases: 1,
    });

    // Popup reopening mid-handoff sees activeBrowsishHandoff in get_state!
    const stateRes = await browser.request({ type: "get_state" });
    expect(stateRes.ok).toBe(true);
    if (stateRes.ok) {
      expect(stateRes.data.activeBrowsishHandoff).toMatchObject({
        handoffId: "hid-live",
        stage: "connecting",
        handoffTabId,
      });
    }

    // Container wakes and returns pubkey -> moves to "uploading"
    resolvePubkey(
      Response.json({
        v: HANDOFF_PROTOCOL_VERSION,
        suite: HANDOFF_CRYPTO_SUITE,
        keyId: serverKey.keyId,
        publicKey: serverKey.publicKey,
      }),
    );
    await vi.waitFor(() => {
      expect(progressUpdates.at(-1)?.stage).toBe("uploading");
    });

    // Session upload succeeds -> navigates the existing handoff tab in place (never creates a 2nd tab)
    resolveSession(
      Response.json({
        ok: true,
        tabId: 5,
        url: "https://app.example.com/inbox",
        openUrl: `${BROWSISH_URL}/i/tok_inplace/`,
        seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
      }),
    );
    const res = await reqPromise;
    expect(res.ok).toBe(true);
    expect(browser.createdTabs).toEqual([]);
    expect(browser.tabsById.get(handoffTabId)?.url).toBe(`${BROWSISH_URL}/i/tok_inplace/`);
    expect(progressUpdates.map((p) => p.stage)).toContain("opening");
    expect(progressUpdates.at(-1)?.stage).toBe("done");
  });

  it("reuses a pre-warmed pubkey from browsish_warm and still recovers from 409 KEY_MISMATCH", async () => {
    const staleKey = await generateHandoffKeyPair();
    const freshKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let pubkeyCalls = 0;
    const platform = {
      ...browser.platform,
      captureTabSession: vi.fn(async () => samplePayload()),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          pubkeyCalls += 1;
          const k = pubkeyCalls === 1 ? staleKey : freshKey;
          return Response.json({
            v: HANDOFF_PROTOCOL_VERSION,
            suite: HANDOFF_CRYPTO_SUITE,
            keyId: k.keyId,
            publicKey: k.publicKey,
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          const body = JSON.parse(String(init?.body)) as { envelope: HandoffEnvelope };
          if (body.envelope.keyId !== freshKey.keyId) {
            return Response.json({ error: "Key rotated", code: "KEY_MISMATCH" }, { status: 409 });
          }
          return Response.json({
            ok: true,
            tabId: 8,
            url: "https://app.example.com/inbox",
            openUrl: `${BROWSISH_URL}/i/tok_warm/`,
            seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    // Pre-warm caches staleKey (1st pubkey fetch)
    await browser.request({ type: "browsish_warm" });
    await vi.waitFor(() => expect(pubkeyCalls).toBe(1));

    // Handoff uses cached key first, gets 409, refreshes once (2nd pubkey fetch), and succeeds!
    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    const res = await browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-warm" });
    expect(res.ok).toBe(true);
    expect(pubkeyCalls).toBe(2);
    expect(browser.createdTabs).toEqual([`${BROWSISH_URL}/i/tok_warm/`]);
  });

  it("aborts an in-flight handoff if the user closes the handoff tab", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let fetchCalled = false;
    let fetchAborted = false;
    const handoffTabId = 77;
    const platform = {
      ...browser.platform,
      captureTabSession: vi.fn(async () => samplePayload()),
      openBrowsishHandoffTab: vi.fn(async (handoffId: string) => {
        browser.openTab(handoffTabId, `chrome-extension://ext/handoff.html?id=${handoffId}`, "Opening…");
        return { tabId: handoffTabId, windowId: 1 };
      }),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalled = true;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            fetchAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    const reqPromise = browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-close" });

    await vi.waitFor(() => {
      expect(browser.tabsById.has(handoffTabId)).toBe(true);
      expect(fetchCalled).toBe(true);
    });
    browser.closeTab(handoffTabId);

    const res = await reqPromise;
    expect(res.ok).toBe(false);
    expect(fetchAborted).toBe(true);
    expect(browser.createdTabs).toEqual([]);

    const statusRes = await browser.request({ type: "browsish_handoff_status", handoffId: "hid-close" });
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      expect(statusRes.data.browsishHandoff?.stage).toBe("cancelled");
    }
  });

  it("retries a failed handoff in place without opening a second tab", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    const handoffTabId = 88;
    const openBrowsishHandoffTab = vi.fn(async (handoffId: string) => {
      browser.openTab(handoffTabId, `chrome-extension://ext/handoff.html?id=${handoffId}`, "Opening…");
      return { tabId: handoffTabId, windowId: 1 };
    });
    const platform = {
      ...browser.platform,
      captureTabSession: vi.fn(async () => samplePayload()),
      openBrowsishHandoffTab,
    };

    let sessionAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          return Response.json({
            v: HANDOFF_PROTOCOL_VERSION,
            suite: HANDOFF_CRYPTO_SUITE,
            keyId: serverKey.keyId,
            publicKey: serverKey.publicKey,
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          sessionAttempts += 1;
          if (sessionAttempts === 1) {
            return Response.json({ error: "Container restarting" }, { status: 502 });
          }
          return Response.json({
            ok: true,
            tabId: 15,
            url: "https://app.example.com/inbox",
            openUrl: `${BROWSISH_URL}/i/tok_retried/`,
            seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    const first = await browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-retry" });
    expect(first.ok).toBe(false);
    expect(openBrowsishHandoffTab).toHaveBeenCalledTimes(1);

    const statusAfterFail = await browser.request({
      type: "browsish_handoff_status",
      handoffId: "hid-retry",
    });
    expect(statusAfterFail.ok).toBe(true);
    if (statusAfterFail.ok) {
      expect(statusAfterFail.data.browsishHandoff).toMatchObject({
        stage: "error",
        error: "Container restarting",
        needsAuth: false,
        handoffTabId,
      });
    }

    const retry = await browser.request({ type: "browsish_handoff_retry", handoffId: "hid-retry" });
    expect(retry.ok).toBe(true);

    await vi.waitFor(() => {
      expect(browser.tabsById.get(handoffTabId)?.url).toBe(`${BROWSISH_URL}/i/tok_retried/`);
    });
    expect(openBrowsishHandoffTab).toHaveBeenCalledTimes(1);
    expect(browser.createdTabs).toEqual([]);
  });

  it("exchanges the primary Loopin refresh token via RFC 8693 without a second Browsish login", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    const delegatedLoopinSession: DeviceSession = {
      ...makeDeviceSession("bat_loopin"),
      refreshToken: "brt_loopin_shared",
      delegatedResources: [BROWSISH_URL],
    };
    browser.storageData.set("loopin_bouncer_session", delegatedLoopinSession);
    // No separate loopin_browsish_session stored!

    const exchangeForms: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://bouncer.example.com/oauth/token") {
          const form = new URLSearchParams(String(init?.body ?? ""));
          exchangeForms.push(form);
          expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
          expect(form.get("client_id")).toBe("https://loopin.example.com");
          expect(form.get("subject_token")).toBe("brt_loopin_shared");
          expect(form.get("resource")).toBe(BROWSISH_URL);
          if (form.get("requested_token_type") === "urn:bouncer:token-type:handoff_code") {
            return Response.json({
              access_token: "bhc_web_handoff_123",
              issued_token_type: "urn:bouncer:token-type:handoff_code",
              token_type: "N_A",
              expires_in: 60,
              scope: "openid offline_access",
            });
          }
          return Response.json({
            access_token: "bat_delegated_browsish",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "openid",
          });
        }
        const auth = new Headers(init?.headers).get("Authorization");
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          expect(auth).toBe("Bearer bat_delegated_browsish");
          return Response.json({
            v: HANDOFF_PROTOCOL_VERSION,
            suite: HANDOFF_CRYPTO_SUITE,
            keyId: serverKey.keyId,
            publicKey: serverKey.publicKey,
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          expect(auth).toBe("Bearer bat_delegated_browsish");
          return Response.json({
            ok: true,
            tabId: 42,
            url: "https://app.example.com/inbox",
            openUrl: `${BROWSISH_URL}/b/`,
            seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      bouncerIssuer: "https://bouncer.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const state = await browser.request({ type: "get_state" });
    expect(state.ok).toBe(true);
    if (state.ok) {
      expect(state.data.browsishSignedIn).toBe(true);
    }

    const res = await browser.request({ type: "browsish_handoff", payload: samplePayload() });
    expect(res.ok).toBe(true);
    expect(exchangeForms).toHaveLength(2);
    expect(exchangeForms[0]!.get("requested_token_type")).toBeNull();
    expect(exchangeForms[1]!.get("requested_token_type")).toBe("urn:bouncer:token-type:handoff_code");
    expect(browser.createdTabs).toEqual([
      `${BROWSISH_URL}/auth/handoff?code=bhc_web_handoff_123&return_to=%2Fb%2F`,
    ]);
  });

  it("mints single-use web handoff codes for same-browser Browsish auto-auth and rejects invalid callers/states", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    const delegatedLoopinSession: DeviceSession = {
      ...makeDeviceSession("bat_loopin"),
      refreshToken: "brt_loopin_auto",
      delegatedResources: [BROWSISH_URL],
    };
    browser.storageData.set("loopin_bouncer_session", delegatedLoopinSession);

    let authHandler: ((origin: string) => Promise<BrowsishWebAuthResult>) | null = null;
    const platform = {
      ...browser.platform,
      channel: {
        ...browser.platform.channel,
        onBrowsishAuthRequest(handler: (origin: string) => Promise<BrowsishWebAuthResult>) {
          authHandler = handler;
          return () => {
            authHandler = null;
          };
        },
      },
    };

    let codeSeq = 0;
    let failNextExchange = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://bouncer.example.com/oauth/token") {
          if (failNextExchange) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          const form = new URLSearchParams(String(init?.body ?? ""));
          expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
          expect(form.get("client_id")).toBe("https://loopin.example.com");
          expect(form.get("subject_token")).toBe("brt_loopin_auto");
          expect(form.get("resource")).toBe(BROWSISH_URL);
          expect(form.get("requested_token_type")).toBe("urn:bouncer:token-type:handoff_code");
          codeSeq += 1;
          return Response.json({
            access_token: `bhc_auto_${codeSeq}`,
            issued_token_type: "urn:bouncer:token-type:handoff_code",
            token_type: "N_A",
            expires_in: 60,
            scope: "openid offline_access",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      bouncerIssuer: "https://bouncer.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;
    expect(authHandler).not.toBeNull();

    // Happy path: mints a fresh single-use code on each call
    expect(await authHandler!(BROWSISH_URL)).toEqual({ ok: true, code: "bhc_auto_1" });
    expect(await authHandler!(`${BROWSISH_URL}/`)).toEqual({ ok: true, code: "bhc_auto_2" });

    // Origin mismatch is rejected before touching storage or Bouncer
    expect(await authHandler!("https://evil.example.com")).toEqual({
      ok: false,
      reason: "origin_mismatch",
    });

    // Bouncer failure surfaces cleanly without throwing
    failNextExchange = true;
    expect(await authHandler!(BROWSISH_URL)).toEqual({ ok: false, reason: "error" });
    failNextExchange = false;

    // Local mode refuses cloud auto-auth even if a cloud session remains stored
    browser.storageData.set("loopin_connection_mode", "local");
    expect(await authHandler!(BROWSISH_URL)).toEqual({ ok: false, reason: "not_signed_in" });
    browser.storageData.delete("loopin_connection_mode");

    // Non-delegated session refuses cleanly
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_no_deleg"));
    expect(await authHandler!(BROWSISH_URL)).toEqual({ ok: false, reason: "not_delegated" });

    // Signed-out extension refuses cleanly
    browser.storageData.delete("loopin_bouncer_session");
    expect(await authHandler!(BROWSISH_URL)).toEqual({ ok: false, reason: "not_signed_in" });
  });
});
