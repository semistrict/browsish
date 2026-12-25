import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  EncryptedRpcRequestSchema,
  NATIVE_HOST_NAME,
  formatPairingToken,
  generateBrowserIdentity,
  generatePairingSecret,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type ServerToExtensionMessage,
} from "@loopin/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { LoopinRelayClient } from "../src/client";
import { createMemoryConfigStore } from "../src/config";
import { createLocalRelayServer, type RunningLocalRelay } from "../src/local-relay";
import {
  PUBLISHED_CHROME_EXTENSION_ID,
  ensureLocalRelayDaemon,
  installNativeMessagingHost,
  registerTrustedLocalBrowser,
  writeLocalRelayState,
} from "../src/local-state";

const activeRelays: RunningLocalRelay[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeRelays.length > 0) {
    await activeRelays.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function connectFakeBrowserWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  connected: Extract<ServerToExtensionMessage, { type: "connected" }>;
  close: () => void;
}> {
  const ws = headers ? new WebSocket(url, { headers } as never) : new WebSocket(url);
  const connected = await new Promise<Extract<ServerToExtensionMessage, { type: "connected" }>>(
    (resolve, reject) => {
      const onError = (err: Event) => reject(err);
      const onMessage = (event: MessageEvent) => {
        const text = String(event.data);
        if (text === "pong") return;
        const msg = JSON.parse(text) as ServerToExtensionMessage;
        if (msg.type === "connected") {
          ws.removeEventListener("error", onError);
          ws.removeEventListener("message", onMessage);
          resolve(msg);
        }
      };
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("message", onMessage);
    },
  );
  return { ws, connected, close: () => ws.close() };
}

describe("local loopback relay (same-machine mode)", () => {
  it("serves /health, /tab/:id and /skill.md locally and blocks cross-origin probes", async () => {
    const relay = await createLocalRelayServer({ port: 0 });
    activeRelays.push(relay);

    const health = await fetch(`${relay.origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      service: "loopin-local-relay",
      port: relay.port,
      origin: relay.origin,
      peers: 0,
    });

    const crossOriginHealth = await fetch(`${relay.origin}/health`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(crossOriginHealth.status).toBe(403);

    const tabDoc = await fetch(`${relay.origin}/tab/k3v`);
    expect(tabDoc.status).toBe(200);
    const tabMd = await tabDoc.text();
    expect(tabMd).toContain("same machine only");
    expect(tabMd).toContain("no Cloudflare proxy");
    expect(tabMd).toContain(`loopin snapshot --tab k3v --origin ${relay.origin}`);
    expect(tabMd).toContain(`${relay.origin}/skill.md`);
    expect(tabMd).toContain("`saved for <site>`");

    const crossSiteTab = await fetch(`${relay.origin}/tab/k3v`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSiteTab.status).toBe(403);

    const skillDoc = await fetch(`${relay.origin}/skill.md`);
    expect(skillDoc.status).toBe(200);
    const skillMd = await skillDoc.text();
    expect(skillMd).toContain("same machine");
    expect(skillMd).toContain(relay.origin);

    const unauthPeers = await fetch(`${relay.origin}/relay/peers`);
    expect(unauthPeers.status).toBe(401);
  });

  it("pairs over PQ E2EE (including #pair= fragment) and executes encrypted RPC without Cloudflare or Bouncer", async () => {
    const relay = await createLocalRelayServer({ port: 0 });
    activeRelays.push(relay);

    const browserIdentity = await generateBrowserIdentity();
    const pairingSecret = generatePairingSecret();
    const wsUrl = `${relay.origin.replace("http:", "ws:")}/ws?browser=11111111-1111-4111-8111-111111111111&prefix=k&access_token=${encodeURIComponent(relay.token)}`;
    const { ws, connected, close } = await connectFakeBrowserWs(wsUrl);
    try {
      expect(connected.browserPrefix).toBe("k");
      expect(connected.userSub).toBe("local");

      // Exercise text ping/pong keepalive.
      const pongPromise = new Promise<string>((resolve) => {
        const handler = (event: MessageEvent) => {
          if (String(event.data) === "pong") {
            ws.removeEventListener("message", handler);
            resolve("pong");
          }
        };
        ws.addEventListener("message", handler);
      });
      ws.send("ping");
      expect(await pongPromise).toBe("pong");

      ws.send(JSON.stringify({ type: "tabs:clear_plaintext", evaluationApi: "native" }));

      let pairedCliKey: { keyId: string; signPublicKey: string } | null = null;
      ws.addEventListener("message", (event) => {
        const raw = String(event.data);
        if (raw === "pong") return;
        const msg = JSON.parse(raw) as ServerToExtensionMessage;
        if (msg.type !== "relay:request") return;

        void (async () => {
          if (msg.envelope.kind === "pair:hello") {
            const opened = await openPairHelloEnvelope({
              envelope: msg.envelope,
              browserIdentity,
              pairingSecret,
            });
            pairedCliKey = { keyId: opened.cliKeyId, signPublicKey: opened.cliSignPublicKey };
            const ack = await sealPairAckEnvelope({
              envelopeId: msg.envelope.envelopeId,
              browserIdentity,
              cliKeyId: opened.cliKeyId,
              browserPrefix: connected.browserPrefix,
              browserName: "Chrome",
              responseKey: opened.responseKey,
            });
            ws.send(JSON.stringify({ type: "relay:response", envelope: ack }));
            return;
          }
          if (msg.envelope.kind === "rpc:request" && pairedCliKey) {
            const opened = await openRpcRequestEnvelope({
              envelope: msg.envelope,
              browserIdentity,
              cliSignPublicKey: pairedCliKey.signPublicKey,
              expectedSenderKeyId: pairedCliKey.keyId,
            });
            const rpc = EncryptedRpcRequestSchema.parse(opened.payload);
            const payload =
              rpc.type === "tabs:list"
                ? {
                    type: "tabs:list" as const,
                    browserPrefix: connected.browserPrefix,
                    browserName: "Chrome",
                    tabs: [
                      {
                        tabId: 5,
                        shareId: "k5",
                        url: "https://example.com/",
                        title: "Example Domain",
                        activeTabGranted: true,
                      },
                    ],
                  }
                : {
                    type: "tab:command:result" as const,
                    tabId: 5,
                    shareId: "k5",
                    result: {
                      type: "snapshot" as const,
                      url: "https://example.com/",
                      title: "Example Domain",
                      yaml: "- heading \"Example Domain\" [ref=e1]",
                    },
                  };
            const resEnv = await sealRpcResponseEnvelope({
              envelopeId: msg.envelope.envelopeId,
              browserIdentity,
              cliKeyId: pairedCliKey.keyId,
              kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
              responseKey: opened.responseKey,
              payload,
            });
            ws.send(JSON.stringify({ type: "relay:response", envelope: resEnv }));
          }
        })();
      });

      const store = createMemoryConfigStore({ session: null });
      const client = new LoopinRelayClient({
        store,
        local: true,
        origin: relay.origin,
        localToken: relay.token,
      });

      const token = formatPairingToken({
        browserPrefix: "k",
        browserKeyId: browserIdentity.keyId,
        pairingSecret,
      });

      // Accepts `#pair=...` fragment directly as pasted from the local tab link.
      const paired = await client.pair(`#pair=${token}`, "test-cli");
      expect(paired.browserPrefix).toBe("k");
      expect(paired.browserName).toBe("Chrome");
      expect(store.load().mode).toBe("local");

      const listed = await client.listTabs();
      expect(listed.tabs).toHaveLength(1);
      expect(listed.tabs[0]?.shareId).toBe("k5");

      const snap = await client.executeCommand({ type: "browser_snapshot" }, { tab: "k5" });
      expect(snap.ok).toBe(true);
      if (snap.ok && snap.result.type === "snapshot") {
        expect(snap.result.yaml).toContain("Example Domain");
      }
    } finally {
      close();
    }
  });

  it("auto-pairs via registerTrustedLocalBrowser (Mac / Chrome Native Messaging path)", async () => {
    const relay = await createLocalRelayServer({ port: 0 });
    activeRelays.push(relay);

    const store = createMemoryConfigStore({ session: null });
    const browserIdentity = await generateBrowserIdentity();

    const bridgeRes = await registerTrustedLocalBrowser(
      store,
      {
        browserId: "22222222-2222-4222-8222-222222222222",
        preferredPrefix: "m",
        browserName: "Loopin",
        browserKeyId: browserIdentity.keyId,
        browserKemPublicKey: browserIdentity.kemPublicKey,
        browserSignPublicKey: browserIdentity.signPublicKey,
      },
      {
        ensureDaemon: async () => ({
          pid: process.pid,
          port: relay.port,
          origin: relay.origin,
          token: relay.token,
          startedAt: Date.now(),
        }),
      },
    );

    expect(bridgeRes.origin).toBe(relay.origin);
    expect(bridgeRes.wsToken).toBe(relay.token);
    expect(bridgeRes.cliClient.keyId).toBe(store.load().identity?.keyId);
    expect(store.load().pairedBrowsers["m"]?.browserName).toBe("Loopin");
  });

  describe("ensureLocalRelayDaemon", () => {
    const startRelay = async (configDir: string, requestedPort?: number): Promise<RunningLocalRelay> => {
      const relay = await createLocalRelayServer({ port: 0 });
      activeRelays.push(relay);
      const { port, origin, token } = relay;
      writeLocalRelayState({ pid: process.pid, port, requestedPort, origin, token, startedAt: Date.now() }, configDir);
      return relay;
    };
    const makeConfigDir = (): string => {
      const configDir = mkdtempSync(join(tmpdir(), "loopin-relay-state-"));
      tempDirs.push(configDir);
      return configDir;
    };
    const refuseToSpawn = (): void => {
      throw new Error("A relay already serves this request.");
    };

    it("waits for the relay it started instead of returning one on another port", async () => {
      const configDir = makeConfigDir();
      const other = await startRelay(configDir);
      const wantedPort = other.port === 40_000 ? 40_001 : 40_000;
      let started: Promise<RunningLocalRelay> | undefined;

      const state = await ensureLocalRelayDaemon({
        configDir,
        port: wantedPort,
        // Long enough for the first look to find only the other relay.
        spawnDaemon: (port) => {
          started = sleep(300).then(() => startRelay(configDir, port));
        },
      });

      expect(state.origin).toBe((await started!).origin);
      expect(state.origin).not.toBe(other.origin);
    });

    it("reuses the relay that moved to a free port because the requested one was taken", async () => {
      const configDir = makeConfigDir();
      const relay = await startRelay(configDir, 47_821);

      const byRequest = await ensureLocalRelayDaemon({ configDir, port: 47_821, spawnDaemon: refuseToSpawn });
      const byPort = await ensureLocalRelayDaemon({ configDir, port: relay.port, spawnDaemon: refuseToSpawn });
      const any = await ensureLocalRelayDaemon({ configDir, spawnDaemon: refuseToSpawn });

      expect([byRequest.origin, byPort.origin, any.origin]).toEqual([relay.origin, relay.origin, relay.origin]);
    });
  });

  it("installs Chrome Native Messaging host manifest and executable launcher", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopin-nmh-"));
    tempDirs.push(dir);
    const home = join(dir, "home");
    const configDir = join(dir, "config");

    const installed = installNativeMessagingHost({
      configDir,
      home,
      platform: "darwin",
    });

    expect(existsSync(installed.launcherPath)).toBe(true);
    expect(readFileSync(installed.launcherPath, "utf8")).toContain("local' 'native-host'");
    expect(installed.manifestPaths.length).toBeGreaterThanOrEqual(1);

    const manifest = JSON.parse(readFileSync(installed.manifestPaths[0]!, "utf8")) as {
      name: string;
      path: string;
      type: string;
      allowed_origins: string[];
    };
    expect(manifest.name).toBe(NATIVE_HOST_NAME);
    expect(manifest.path).toBe(installed.launcherPath);
    expect(manifest.type).toBe("stdio");
    expect(manifest.allowed_origins).toEqual([`chrome-extension://${PUBLISHED_CHROME_EXTENSION_ID}/`]);
  });
});
