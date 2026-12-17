/**
 * Backwards-compatibility & version-ratchet integration tests against every Chrome Web Store
 * release of the loopin extension (`0.1.0` through `0.7.0`) and future versioned releases.
 *
 * Each test uses the exact wire URL, auth method, and frozen Zod schemas shipped in that CWS
 * release so regressions (e.g., breaking `/auth/*`, altering `connected` fields, breaking
 * manual `lp2` E2EE envelopes, or hanging on unsupported commands) are caught immediately.
 */
import {
  CWS_RELEASE_HISTORY,
  DEFAULT_MIN_EXTENSION_VERSION,
  EXTENSION_ID,
  EXTENSION_STORE_URL,
  EncryptedEnvelopeSchema,
  EncryptedRpcRequestSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  generatePairingSecret,
  isSemverAtLeast,
  openPairAckEnvelope,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  openRpcResponseEnvelope,
  sealPairAckEnvelope,
  sealPairHelloEnvelope,
  sealRpcRequestEnvelope,
  sealRpcResponseEnvelope,
  type EncryptedEnvelope,
  type RelaySendResponse,
} from "@loopin/protocol";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity, postJson, signInExtension } from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

// ---------------------------------------------------------------------------
// Frozen ServerToExtension wire schemas from historical CWS releases
// ---------------------------------------------------------------------------

/** Exact 13 commands shipped in CWS 0.3.0 through 0.6.1 (NO `browser_done`). */
const Pre070CommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("browser_snapshot"),
    onlyInteractive: z.boolean().optional(),
    includePatterns: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("browser_click"),
    element: z.string().min(1),
    ref: z.string().min(1),
    doubleClick: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("browser_hover"),
    element: z.string().min(1),
    ref: z.string().min(1),
  }),
  z.object({
    type: z.literal("browser_drag"),
    startElement: z.string().min(1),
    startRef: z.string().min(1),
    endElement: z.string().min(1),
    endRef: z.string().min(1),
  }),
  z.object({
    type: z.literal("browser_select_option"),
    element: z.string().min(1),
    ref: z.string().min(1),
    values: z.array(z.string()),
  }),
  z.object({
    type: z.literal("browser_type"),
    element: z.string().min(1),
    ref: z.string().min(1),
    text: z.string(),
    submit: z.boolean().optional(),
    slowly: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("browser_press_key"),
    key: z.string().min(1),
  }),
  z.object({
    type: z.literal("browser_navigate"),
    url: z.string().url(),
  }),
  z.object({ type: z.literal("browser_navigate_back") }),
  z.object({ type: z.literal("browser_navigate_forward") }),
  z.object({
    type: z.literal("browser_take_screenshot"),
    raw: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("browser_wait_for"),
    time: z.number().optional(),
    text: z.string().optional(),
    textGone: z.string().optional(),
  }),
  z.object({
    type: z.literal("browser_evaluate"),
    function: z.string().min(1),
    element: z.string().optional(),
    ref: z.string().optional(),
  }),
]);

/** Frozen ServerToExtensionMessageSchema from CWS 0.3.0 (no relay:request, no browser_done). */
const Cws030ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    connectionId: z.string(),
    userSub: z.string(),
    browserPrefix: z.string().length(1),
  }),
  z.object({
    type: z.literal("command:dispatch"),
    commandId: z.string(),
    tabId: z.number().int().positive(),
    command: Pre070CommandSchema,
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
]);

/** Frozen ServerToExtensionMessageSchema from CWS 0.4.0–0.6.1 (adds relay:request, no browser_done). */
const Cws040To061ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    connectionId: z.string(),
    userSub: z.string(),
    browserPrefix: z.string().length(1),
  }),
  z.object({
    type: z.literal("command:dispatch"),
    commandId: z.string(),
    tabId: z.number().int().positive(),
    command: Pre070CommandSchema,
  }),
  z.object({
    type: z.literal("relay:request"),
    envelope: EncryptedEnvelopeSchema,
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
]);

function mcpPost(token: string, body: unknown): Request<unknown, IncomingRequestCfProperties> {
  return new Request(`${env.BOUNCER_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

function envWithMinVersion(minVersion: string): Env {
  return {
    ...env,
    MIN_EXTENSION_VERSION: minVersion as Env["MIN_EXTENSION_VERSION"],
  };
}

/** Reads the upgrade_required message and close event from a ratcheted WebSocket response. */
async function expectUpgradeRequiredWs(res: Response, expectedMinVersion: string) {
  expect(res.status).toBe(101);
  expect(res.headers.get("X-Loopin-Min-Extension-Version")).toBe(expectedMinVersion);
  const sock = res.webSocket!;
  expect(sock).toBeDefined();

  const messages: unknown[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    sock.addEventListener("close", (event) => {
      resolve({ code: event.code, reason: event.reason });
    });
  });
  sock.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      messages.push(JSON.parse(event.data));
    }
  });
  sock.accept();

  const closeInfo = await closed;
  expect(closeInfo.code).toBe(WS_CLOSE_UPGRADE_REQUIRED);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    type: "upgrade_required",
    minVersion: expectedMinVersion,
    upgradeUrl: EXTENSION_STORE_URL,
  });
  return messages[0] as {
    type: "upgrade_required";
    minVersion: string;
    currentVersion?: string;
    message: string;
    upgradeUrl: string;
  };
}

describe("Chrome Web Store release back-compat & upgrade ratchet", () => {
  it("exposes the active ratchet floor on /health and matches DEFAULT_MIN_EXTENSION_VERSION", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    expect(env.MIN_EXTENSION_VERSION).toBe(DEFAULT_MIN_EXTENSION_VERSION);

    const res = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}/health`), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      minExtensionVersion: DEFAULT_MIN_EXTENSION_VERSION,
    });
  });

  it("rejects pre-ratchet CWS releases 0.1.0 and 0.2.0 (?token=...) with HTTP 426 Upgrade Required", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    // 0.1.0: /ws?token=<idToken> (no browser param)
    const res010 = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/ws?token=legacy_id_token_010`, {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(res010.status).toBe(426);
    expect(res010.headers.get("X-Loopin-Min-Extension-Version")).toBe(DEFAULT_MIN_EXTENSION_VERSION);
    expect(await res010.json()).toMatchObject({
      error: "upgrade_required",
      minVersion: DEFAULT_MIN_EXTENSION_VERSION,
      currentVersion: "0.1.0",
      upgradeUrl: EXTENSION_STORE_URL,
    });

    // 0.2.0: /ws?token=<idToken>&browser=<uuid>
    const res020 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?token=legacy_id_token_020&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(res020.status).toBe(426);
    expect(await res020.json()).toMatchObject({
      error: "upgrade_required",
      minVersion: DEFAULT_MIN_EXTENSION_VERSION,
      currentVersion: "0.2.0",
      upgradeUrl: EXTENSION_STORE_URL,
    });
  });

  it("remains backwards-compatible with CWS 0.3.0 (token-mode auth, unversioned /ws, 13 hosted commands, fast-fail browser_done)", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const userSub = "usr_cws_030";
    const mcpToken = await bouncer.signAccessToken(userSub);

    // 0.3.0 auth flow: /auth/device/start + /auth/device/poll with Extension Origin CORS
    const startRes = await handler.fetch!(
      postJson("/auth/device/start", {}, { Origin: EXTENSION_ORIGIN }),
      env,
      ctx,
    );
    expect(startRes.status).toBe(200);
    expect(startRes.headers.get("Access-Control-Allow-Origin")).toBe(EXTENSION_ORIGIN);
    const start = (await startRes.json()) as { user_code: string; device_token: string };
    bouncer.approveDevice(start.user_code, userSub);

    const pollRes = await handler.fetch!(
      postJson(
        "/auth/device/poll",
        { device_token: start.device_token, interval: 5, mode: "token" },
        { Origin: EXTENSION_ORIGIN },
      ),
      env,
      ctx,
    );
    expect(pollRes.status).toBe(200);
    const poll = (await pollRes.json()) as { status: string; session: string };
    expect(poll.status).toBe("approved");

    // 0.3.0 WS URL: ?session_token=...&browser=<uuid> (NO ?v= param)
    const wsRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?session_token=${encodeURIComponent(poll.session)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const sock = wsRes.webSocket!;
    sock.accept();

    let resolvePrefix!: (p: string) => void;
    const prefixReady = new Promise<string>((r) => {
      resolvePrefix = r;
    });
    const unparseableFrames: string[] = [];

    sock.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const parsed = Cws030ServerMessageSchema.safeParse(JSON.parse(event.data));
      if (!parsed.success) {
        unparseableFrames.push(event.data);
        return;
      }
      const msg = parsed.data;
      if (msg.type === "connected") {
        resolvePrefix(msg.browserPrefix);
      } else if (msg.type === "command:dispatch") {
        if (msg.command.type === "browser_snapshot") {
          sock.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url: "https://legacy-030.example/",
                title: "Legacy 0.3.0 Tab",
                yaml: '- heading "Legacy 0.3.0 Tab" [ref=e1]',
              },
            }),
          );
        }
      }
    });

    const prefix = await prefixReady;
    const shareId = formatTabShareId(prefix, 77);

    // 0.3.0 sends tab:attached
    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 77,
          browserName: "Chrome",
          windowId: 1,
          url: "https://legacy-030.example/",
          title: "Legacy 0.3.0 Tab",
          activeTabGranted: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // Hosted MCP snapshot succeeds against 0.3.0 extension
    const snapRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: { tab: shareId } },
      }),
      env,
      ctx,
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(snapJson.result.isError).not.toBe(true);
    expect(snapJson.result.content[0]?.text).toContain("Legacy 0.3.0 Tab");

    // 0.3.0 share URL (/tab/<shareId>) still serves instructions
    const tabRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/tab/${shareId}`),
      env,
      ctx,
    );
    expect(tabRes.status).toBe(200);
    expect(await tabRes.text()).toContain(shareId);

    // Calling browser_done (introduced in 0.7.0) against 0.3.0 fails fast with UPGRADE_REQUIRED
    // instead of hanging until COMMAND_TIMEOUT and never sends an unparseable frame to 0.3.0
    const doneRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_done", arguments: { message: "Finished" } },
      }),
      env,
      ctx,
    );
    const doneJson = (await doneRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(doneJson.result.isError).toBe(true);
    expect(doneJson.result.content[0]?.text).toContain("UPGRADE_REQUIRED");
    expect(unparseableFrames).toEqual([]);

    sock.close(1000, "done");
  });

  it("remains backwards-compatible with CWS 0.4.0 / 0.5.0 / 0.5.1 (manual lp2 PQ E2EE relay without deviceCert)", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const userSub = "usr_cws_040_051";
    const extSession = await signInExtension(handler, bouncer, userSub);
    const cliSession = await signInExtension(handler, bouncer, userSub);
    const mcpToken = await bouncer.signAccessToken(userSub);

    const browserIdentity = await generateBrowserIdentity();
    const cliIdentity = await generateCliIdentity();
    let pairingSecret: string | null = generatePairingSecret();
    const pairedCliKeys = new Map<string, string>();

    // 0.4.0-0.5.1 WS URL: ?session_token=...&browser=<uuid> (no ?v=, never sends peer:announce)
    const wsRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?session_token=${encodeURIComponent(extSession)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const sock = wsRes.webSocket!;
    sock.accept();

    let resolvePrefix!: (p: string) => void;
    const prefixReady = new Promise<string>((r) => {
      resolvePrefix = r;
    });

    sock.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const parsed = Cws040To061ServerMessageSchema.safeParse(JSON.parse(event.data));
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "connected") {
        resolvePrefix(msg.browserPrefix);
      } else if (msg.type === "relay:request") {
        const envelope: EncryptedEnvelope = msg.envelope;
        void (async () => {
          const browserPrefix = await prefixReady;
          if (envelope.kind === "pair:hello" && pairingSecret) {
            const opened = await openPairHelloEnvelope({
              envelope,
              browserIdentity,
              pairingSecret,
            });
            pairingSecret = null;
            pairedCliKeys.set(opened.cliKeyId, opened.cliSignPublicKey);
            const ack = await sealPairAckEnvelope({
              envelopeId: envelope.envelopeId,
              browserIdentity,
              cliKeyId: opened.cliKeyId,
              browserPrefix,
              browserName: "Chrome",
              responseKey: opened.responseKey,
            });
            sock.send(JSON.stringify({ type: "relay:response", envelope: ack }));
          } else if (envelope.kind === "rpc:request") {
            const cliSignPub = pairedCliKeys.get(envelope.senderKeyId);
            if (!cliSignPub) return;
            const opened = await openRpcRequestEnvelope({
              envelope,
              browserIdentity,
              cliSignPublicKey: cliSignPub,
              expectedSenderKeyId: envelope.senderKeyId,
            });
            const rpc = EncryptedRpcRequestSchema.parse(opened.payload);
            expect(rpc.type).toBe("tabs:list");
            const resEnv = await sealRpcResponseEnvelope({
              envelopeId: envelope.envelopeId,
              browserIdentity,
              cliKeyId: envelope.senderKeyId,
              kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
              responseKey: opened.responseKey,
              payload: {
                type: "tabs:list",
                browserPrefix,
                browserName: "Chrome",
                tabs: [
                  {
                    tabId: 51,
                    shareId: formatTabShareId(browserPrefix, 51),
                    url: "https://e2ee-051.example/",
                    title: "Legacy 0.5.1 E2EE Tab",
                    activeTabGranted: true,
                  },
                ],
              },
            });
            sock.send(JSON.stringify({ type: "relay:response", envelope: resEnv }));
          }
        })();
      }
    });

    const browserPrefix = await prefixReady;
    sock.send(JSON.stringify({ type: "tabs:clear_plaintext" }));
    await new Promise((r) => setTimeout(r, 15));

    // /relay/peers lists the 0.4.0-0.5.1 peer without deviceCert
    const peersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${cliSession}` },
      }),
      env,
      ctx,
    );
    expect(peersRes.status).toBe(200);
    const peersJson = (await peersRes.json()) as {
      peers: Array<{ browserPrefix: string; connectionId: string; deviceCert?: string }>;
    };
    expect(peersJson.peers).toHaveLength(1);
    expect(peersJson.peers[0]?.browserPrefix).toBe(browserPrefix);
    expect(peersJson.peers[0]?.deviceCert).toBeUndefined();

    // Manual lp2 pairing + encrypted tabs:list without deviceCert/deviceId works end-to-end
    const hello = await sealPairHelloEnvelope({
      cliIdentity,
      browserKeyId: browserIdentity.keyId,
      pairingSecret: pairingSecret!,
      cliName: "compat-cli",
    });
    const pairRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cliSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope: hello.envelope }),
      }),
      env,
      ctx,
    );
    const pairBody = (await pairRes.json()) as RelaySendResponse;
    expect(pairBody.ok).toBe(true);
    if (!pairBody.ok) throw new Error("Expected pair ack");
    const ack = await openPairAckEnvelope({
      envelope: pairBody.envelope,
      expectedEnvelopeId: hello.envelope.envelopeId,
      expectedBrowserKeyId: browserIdentity.keyId,
      expectedBrowserPrefix: browserPrefix,
      cliKeyId: cliIdentity.keyId,
      responseKey: hello.responseKey,
    });

    const tabsReq = await sealRpcRequestEnvelope({
      cliIdentity,
      browserKeyId: ack.browserKeyId,
      browserKemPublicKey: ack.browserKemPublicKey,
      payload: { type: "tabs:list" },
    });
    const tabsRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cliSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope: tabsReq.envelope }),
      }),
      env,
      ctx,
    );
    const tabsBody = (await tabsRes.json()) as RelaySendResponse;
    expect(tabsBody.ok).toBe(true);
    if (!tabsBody.ok) throw new Error("Expected encrypted tabs:list");
    const openedTabs = await openRpcResponseEnvelope<{
      type: string;
      tabs: Array<{ title: string }>;
    }>({
      envelope: tabsBody.envelope,
      expectedEnvelopeId: tabsReq.envelope.envelopeId,
      expectedBrowserKeyId: ack.browserKeyId,
      browserSignPublicKey: ack.browserSignPublicKey,
      cliKeyId: cliIdentity.keyId,
      kemCiphertextHashB64u: tabsReq.kemCiphertextHashB64u,
      responseKey: tabsReq.responseKey,
    });
    expect(openedTabs.payload.tabs[0]?.title).toBe("Legacy 0.5.1 E2EE Tab");

    // /skill.md (linked by 0.5.0+) works, and hosted MCP sees no plaintext tabs
    const skillRes = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}/skill.md`), env, ctx);
    expect(skillRes.status).toBe(200);
    const mcpTabsRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "list" } },
      }),
      env,
      ctx,
    );
    const mcpTabsJson = (await mcpTabsRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(mcpTabsJson.result.content[0]?.text).toContain("No tabs shared");

    sock.close(1000, "done");
  });

  it("remains backwards-compatible with CWS 0.6.0, 0.6.1, and 0.7.0 (unversioned access_token + peer:announce + ?e2ee=1 + browser_done)", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const userSub = "usr_cws_060_070";
    const extAccessToken = bouncer.issueOpaqueAccessToken(userSub, env.BOUNCER_ORIGIN);
    const cliAccessToken = bouncer.issueOpaqueAccessToken(userSub, env.BOUNCER_ORIGIN);
    const mcpToken = await bouncer.signAccessToken(userSub);
    const fakeDeviceCert = "header.payload.signature_mock_bouncer_device_cert_cws_070_test";

    // 0.6.0 / 0.6.1 / 0.7.0 WS URL: ?access_token=...&browser=<uuid> (NO ?v= param)
    const wsRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(extAccessToken)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const sock = wsRes.webSocket!;
    sock.accept();

    let resolvePrefix!: (p: string) => void;
    const prefixReady = new Promise<string>((r) => {
      resolvePrefix = r;
    });

    sock.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const msg = JSON.parse(event.data) as {
        type: string;
        browserPrefix?: string;
        commandId?: string;
        command?: { type: string };
      };
      if (msg.type === "connected" && msg.browserPrefix) {
        resolvePrefix(msg.browserPrefix);
      } else if (msg.type === "command:dispatch" && msg.commandId) {
        if (msg.command?.type === "browser_snapshot") {
          sock.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url: "https://cws-070.example/",
                title: "CWS 0.7.0 Tab",
                yaml: '- heading "CWS 0.7.0 Tab" [ref=e1]',
              },
            }),
          );
        } else if (msg.command?.type === "browser_done") {
          sock.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: { type: "done" },
            }),
          );
        }
      }
    });

    const prefix = await prefixReady;
    const shareId = formatTabShareId(prefix, 70);

    sock.send(JSON.stringify({ type: "peer:announce", deviceCert: fakeDeviceCert }));
    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 70,
          browserName: "Chrome",
          windowId: 1,
          url: "https://cws-070.example/",
          title: "CWS 0.7.0 Tab",
          activeTabGranted: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // /relay/peers returns the announced deviceCert (0.6.0+)
    const peersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${cliAccessToken}` },
      }),
      env,
      ctx,
    );
    expect(peersRes.status).toBe(200);
    expect(await peersRes.json()).toMatchObject({
      peers: [{ browserPrefix: prefix, deviceCert: fakeDeviceCert }],
    });

    // /tab/<shareId>?e2ee=1 (0.6.1+) works
    const e2eeTabRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/tab/${shareId}?e2ee=1`),
      env,
      ctx,
    );
    expect(e2eeTabRes.status).toBe(200);
    expect(await e2eeTabRes.text()).toContain(`npx -y @semistrict/loopin snapshot --tab ${shareId}`);

    // Both browser_snapshot (0.6.0+) and browser_done (0.7.0) succeed on unversioned 0.7.0
    const doneRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_done", arguments: { message: "All set" } },
      }),
      env,
      ctx,
    );
    const doneJson = (await doneRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(doneJson.result.isError).not.toBe(true);

    // Element screenshots (0.8.0) fail fast: 0.7.0 would strip the ref and capture the viewport
    const elementShotRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_take_screenshot", arguments: { element: "Heading", ref: "e1" } },
      }),
      env,
      ctx,
    );
    const elementShotJson = (await elementShotRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(elementShotJson.result.isError).toBe(true);
    expect(elementShotJson.result.content[0]?.text).toContain("UPGRADE_REQUIRED");
    expect(elementShotJson.result.content[0]?.text).toContain("v0.8.0 or newer");

    sock.close(1000, "done");
  });

  it("enforces the upgrade-required ratchet when MIN_EXTENSION_VERSION is raised to 0.6.0 or 0.8.0", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const userSub = "usr_ratchet";
    const legacySession = await signInExtension(handler, bouncer, userSub);
    const deviceToken = bouncer.issueOpaqueAccessToken(userSub, env.BOUNCER_ORIGIN);
    const mcpToken = await bouncer.signAccessToken(userSub);

    // --- Ratchet floor = 0.6.0 ---
    const env060 = envWithMinVersion("0.6.0");

    // 1. Unversioned 0.3.0-0.5.1 (?session_token=...) receives upgrade_required + close 4426
    const rejected030 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?session_token=${encodeURIComponent(legacySession)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env060,
      ctx,
    );
    const msg030 = await expectUpgradeRequiredWs(rejected030, "0.6.0");
    expect(msg030.currentVersion).toBe("0.3.0");

    // 2. Explicit ?v=0.5.1 (even with device access_token) receives upgrade_required + close 4426
    const rejected051 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&browser=${crypto.randomUUID()}&v=0.5.1`,
        { headers: { Upgrade: "websocket" } },
      ),
      env060,
      ctx,
    );
    const msg051 = await expectUpgradeRequiredWs(rejected051, "0.6.0");
    expect(msg051.currentVersion).toBe("0.5.1");

    // 3. Non-WS probe with outdated ?v=0.5.1 receives HTTP 426 Upgrade Required JSON
    const http426 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&v=0.5.1`,
      ),
      env060,
      ctx,
    );
    expect(http426.status).toBe(426);
    expect(await http426.json()).toMatchObject({
      error: "upgrade_required",
      minVersion: "0.6.0",
      currentVersion: "0.5.1",
    });

    // 4. Ratcheted sockets must NOT have registered as connected extensions in UserDO
    const tabsRes = await handler.fetch!(
      mcpPost(mcpToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "list" } },
      }),
      env060,
      ctx,
    );
    const tabsJson = (await tabsRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(tabsJson.result.content[0]?.text).toContain("Connected browsers: 0");

    // 5. Unversioned 0.6.0-0.7.0 (?access_token=...) IS still accepted at floor 0.6.0
    const allowed060 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env060,
      ctx,
    );
    expect(allowed060.status).toBe(101);
    const sock060 = allowed060.webSocket!;
    const connected060 = new Promise<{ type: string; browserPrefix: string }>((resolve) => {
      sock060.addEventListener("message", (event) => {
        if (typeof event.data === "string") resolve(JSON.parse(event.data));
      });
    });
    sock060.accept();
    expect((await connected060).type).toBe("connected");
    sock060.close(1000, "done");

    // --- Ratchet floor = 0.8.0 (drops ALL unversioned CWS builds <= 0.7.0) ---
    const env080 = envWithMinVersion("0.8.0");

    const rejectedUnversioned = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env080,
      ctx,
    );
    await expectUpgradeRequiredWs(rejectedUnversioned, "0.8.0");

    const rejected070 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&browser=${crypto.randomUUID()}&v=0.7.0`,
        { headers: { Upgrade: "websocket" } },
      ),
      env080,
      ctx,
    );
    const msg070 = await expectUpgradeRequiredWs(rejected070, "0.8.0");
    expect(msg070.currentVersion).toBe("0.7.0");

    // Explicit ?v=0.8.0 succeeds cleanly
    const allowed080 = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(deviceToken)}&browser=${crypto.randomUUID()}&v=0.8.0`,
        { headers: { Upgrade: "websocket" } },
      ),
      env080,
      ctx,
    );
    expect(allowed080.status).toBe(101);
    const sock080 = allowed080.webSocket!;
    const connected080 = new Promise<{ type: string }>((resolve) => {
      sock080.addEventListener("message", (event) => {
        if (typeof event.data === "string") resolve(JSON.parse(event.data));
      });
    });
    sock080.accept();
    expect((await connected080).type).toBe("connected");
    sock080.close(1000, "done");
  });

  it("verifies every release in CWS_RELEASE_HISTORY obeys the active ratchet floor", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const userSub = "usr_cws_matrix";
    const legacySession = await signInExtension(handler, bouncer, userSub);
    const deviceToken = bouncer.issueOpaqueAccessToken(userSub, env.BOUNCER_ORIGIN);

    for (const release of CWS_RELEASE_HISTORY) {
      const qs = new URLSearchParams();
      if (release.wsAuthParam === "token") {
        qs.set("token", "legacy_id_token");
      } else if (release.wsAuthParam === "session_token") {
        qs.set("session_token", legacySession);
      } else {
        qs.set("access_token", deviceToken);
      }
      if (release.sendsBrowserId) {
        qs.set("browser", crypto.randomUUID());
      }
      if (release.sendsVersionParam) {
        qs.set("v", release.version);
      }

      const res = await handler.fetch!(
        new Request(`${env.BOUNCER_ORIGIN}/ws?${qs.toString()}`, {
          headers: { Upgrade: "websocket" },
        }),
        env,
        ctx,
      );

      if (isSemverAtLeast(release.version, DEFAULT_MIN_EXTENSION_VERSION)) {
        expect(res.status, `CWS ${release.version} must connect`).toBe(101);
        const sock = res.webSocket!;
        const firstMsg = new Promise<{ type: string }>((resolve) => {
          sock.addEventListener("message", (event) => {
            if (typeof event.data === "string") resolve(JSON.parse(event.data));
          });
        });
        sock.accept();
        expect((await firstMsg).type, `CWS ${release.version} must receive connected`).toBe(
          "connected",
        );
        sock.close(1000, "done");
      } else {
        expect(res.status, `CWS ${release.version} must be rejected with 426`).toBe(426);
        expect(await res.json()).toMatchObject({
          error: "upgrade_required",
          minVersion: DEFAULT_MIN_EXTENSION_VERSION,
          currentVersion: release.version,
        });
      }
    }
  });
});
