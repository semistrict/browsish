/** The agent's WebSocket lifecycle where connect attempts overlap or are cut short. */
import type { LocalBridgeInitResponse } from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentConfig } from "../src/config";
import { createConnection, type Connection } from "../src/core/connection";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { BrowserPlatform } from "../src/platform";
import { createAgentStore, type DeviceSession } from "../src/state/store";
import { FakeBrowser } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

const SESSION = { kind: "device", accessToken: "bat_test" } as DeviceSession;

/** A promise the test settles when it wants the connect attempt to go on. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let connection: Connection | null = null;

beforeEach(() => {
  FakeWebSocket.instances.length = 0;
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  connection?.disconnect();
  connection = null;
  vi.unstubAllGlobals();
});

function setup(localRelay?: BrowserPlatform["localRelay"]) {
  const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION);
  browser.storageData.set("loopin_bouncer_session", SESSION);
  const platform: BrowserPlatform = { ...browser.platform, localRelay };
  const store = createAgentStore(platform.storage, platform.tabs.sessionId);
  const getValidSession = vi.fn(async (): Promise<DeviceSession | null> => SESSION);
  const opened = createConnection(
    { platform, store, config: resolveAgentConfig({ backendUrl: "https://loopin.example.com" }), lastError: null },
    {
      getValidSession,
      onOpen() {},
      onMessage() {},
      onHeartbeat() {},
      onStatusChange() {},
      shouldReconnect: async () => false,
    },
  );
  connection = opened;
  return { store, getValidSession, connection: opened };
}

describe("connection", () => {
  it("opens one socket when several callers ask to connect at once", async () => {
    // e.g. a woken service worker: startup, a tab update and the popup all find it disconnected.
    const { connection } = setup();
    await Promise.all([connection.ensureConnected(), connection.ensureConnected(), connection.ensureConnected()]);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("opens no socket when disconnected while the session is still being refreshed", async () => {
    const { connection, getValidSession } = setup();
    const refresh = deferred<DeviceSession | null>();
    getValidSession.mockReturnValueOnce(refresh.promise);

    const attempt = connection.ensureConnected();
    await vi.waitFor(() => expect(getValidSession).toHaveBeenCalled());
    connection.disconnect();
    refresh.resolve(SESSION);
    await attempt;

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(connection.status).toBe("disconnected");
  });

  it("connects only to the local relay when the user switches to local mode mid-connect", async () => {
    const { connection, store, getValidSession } = setup();
    const refresh = deferred<DeviceSession | null>();
    getValidSession.mockReturnValueOnce(refresh.promise);

    const cloudAttempt = connection.ensureConnected();
    await vi.waitFor(() => expect(getValidSession).toHaveBeenCalled());
    await store.saveConnectionMode("local");
    connection.disconnect();
    const localAttempt = connection.ensureConnected();
    refresh.resolve(SESSION);
    await Promise.all([cloudAttempt, localAttempt]);

    expect(FakeWebSocket.instances.map((socket) => new URL(socket.url).hostname)).toEqual(["127.0.0.1"]);
  });

  it("keeps the relay address the user chose while an earlier one was still starting", async () => {
    const starting = deferred<LocalBridgeInitResponse | null>();
    const ensureReady = vi.fn(() => starting.promise);
    const { connection, store } = setup({ ensureReady });
    await store.saveConnectionMode("local");

    const attempt = connection.ensureConnected();
    await vi.waitFor(() => expect(ensureReady).toHaveBeenCalled());
    await store.saveLocalRelayUrl("http://127.0.0.1:50001");
    connection.disconnect();
    // The relay found its usual port taken, so the old attempt would save this address.
    starting.resolve({ origin: "http://127.0.0.1:47822", wsToken: "t", cliClient: {} } as LocalBridgeInitResponse);
    await attempt;

    expect((await store.read()).localRelayUrl).toBe("http://127.0.0.1:50001");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
