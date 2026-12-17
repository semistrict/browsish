import {
  EncryptedRpcRequestSchema,
  formatPairingToken,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  generatePairingSecret,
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
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity, signInExtension } from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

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

describe("Post-quantum E2EE dumb relay (/relay/peers & /relay/send)", () => {
  it("rejects unauthenticated requests to /relay/peers and /relay/send", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const peersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`),
      env,
      ctx,
    );
    expect(peersRes.status).toBe(401);

    const sendRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      env,
      ctx,
    );
    expect(sendRes.status).toBe(401);
  });

  it("relays PQ pairing and encrypted RPC blindly, enforces user isolation, and keeps DO free of plaintext tab data", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const aliceExtSession = await signInExtension(handler, bouncer, "usr_alice_pq");
    const aliceCliSession = await signInExtension(handler, bouncer, "usr_alice_pq");
    const bobCliSession = await signInExtension(handler, bouncer, "usr_bob_pq");
    const aliceMcpToken = await bouncer.signAccessToken("usr_alice_pq");

    const browserIdentity = await generateBrowserIdentity();
    const cliIdentity = await generateCliIdentity();
    let activePairingSecret: string | null = generatePairingSecret();
    const pairedCliKeys = new Map<string, string>();
    const secretUrl = "https://vault.internal.example/payroll-2026";
    const secretTitle = "Confidential Payroll Sheet";

    // Connect Alice's extension over /ws
    const wsRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?session_token=${encodeURIComponent(aliceExtSession)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const extSocket = wsRes.webSocket!;
    extSocket.accept();

    let resolvePrefix!: (prefix: string) => void;
    const prefixReady = new Promise<string>((r) => {
      resolvePrefix = r;
    });

    // Track every wire frame seen by the relay to verify zero plaintext leakage
    const observedRelayFrames: string[] = [];

    extSocket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      observedRelayFrames.push(event.data);
      const msg = JSON.parse(event.data) as {
        type: string;
        browserPrefix?: string;
        commandId?: string;
        envelope?: EncryptedEnvelope;
      };

      if (msg.type === "connected" && msg.browserPrefix) {
        resolvePrefix(msg.browserPrefix);
        return;
      }

      // Strict E2EE-only mode refuses plaintext hosted MCP commands
      if (msg.type === "command:dispatch" && msg.commandId) {
        extSocket.send(
          JSON.stringify({
            type: "command:error",
            commandId: msg.commandId,
            ok: false,
            error: {
              code: "E2EE_REQUIRED",
              message: "Encrypted CLI only mode enabled",
            },
          }),
        );
        return;
      }

      if (msg.type === "relay:request" && msg.envelope) {
        const envMsg = msg.envelope;
        void (async () => {
          const browserPrefix = await prefixReady;
          if (envMsg.kind === "pair:hello") {
            if (!activePairingSecret) {
              extSocket.send(
                JSON.stringify({
                  type: "relay:error",
                  envelopeId: envMsg.envelopeId,
                  code: "PAIRING_NOT_ACTIVE",
                  message: "Not active",
                }),
              );
              return;
            }
            const opened = await openPairHelloEnvelope({
              envelope: envMsg,
              browserIdentity,
              pairingSecret: activePairingSecret,
            });
            activePairingSecret = null; // single-use!
            pairedCliKeys.set(opened.cliKeyId, opened.cliSignPublicKey);
            const ack = await sealPairAckEnvelope({
              envelopeId: envMsg.envelopeId,
              browserIdentity,
              cliKeyId: opened.cliKeyId,
              browserPrefix,
              browserName: "Chrome",
              responseKey: opened.responseKey,
            });
            const wire = JSON.stringify({ type: "relay:response", envelope: ack });
            observedRelayFrames.push(wire);
            extSocket.send(wire);
            return;
          }

          if (envMsg.kind === "rpc:request") {
            const cliSignPub = pairedCliKeys.get(envMsg.senderKeyId);
            if (!cliSignPub) {
              extSocket.send(
                JSON.stringify({
                  type: "relay:error",
                  envelopeId: envMsg.envelopeId,
                  code: "UNPAIRED_CLIENT",
                  message: "Unpaired",
                }),
              );
              return;
            }
            const opened = await openRpcRequestEnvelope({
              envelope: envMsg,
              browserIdentity,
              cliSignPublicKey: cliSignPub,
              expectedSenderKeyId: envMsg.senderKeyId,
            });
            const rpc = EncryptedRpcRequestSchema.parse(opened.payload);
            const responsePayload =
              rpc.type === "tabs:list"
                ? {
                    type: "tabs:list",
                    browserPrefix,
                    browserName: "Chrome",
                    tabs: [
                      {
                        tabId: 42,
                        shareId: formatTabShareId(browserPrefix, 42),
                        url: secretUrl,
                        title: secretTitle,
                        activeTabGranted: true,
                      },
                    ],
                  }
                : {
                    type: "tab:command:result",
                    tabId: 42,
                    shareId: formatTabShareId(browserPrefix, 42),
                    result: {
                      type: "snapshot",
                      url: secretUrl,
                      title: secretTitle,
                      yaml: '- heading "Confidential Payroll Sheet" [ref=e1]',
                    },
                  };
            const resEnv = await sealRpcResponseEnvelope({
              envelopeId: envMsg.envelopeId,
              browserIdentity,
              cliKeyId: envMsg.senderKeyId,
              kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
              responseKey: opened.responseKey,
              payload: responsePayload,
            });
            const wire = JSON.stringify({ type: "relay:response", envelope: resEnv });
            observedRelayFrames.push(wire);
            extSocket.send(wire);
          }
        })();
      }
    });

    const browserPrefix = await prefixReady;

    // Simulate previously attached plaintext tab, then switching to E2EE-only via tabs:clear_plaintext
    extSocket.send(
      JSON.stringify({
        type: "tab:attached",
        tab: { tabId: 42, url: "https://old-plaintext.example", title: "Old", activeTabGranted: true },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    extSocket.send(JSON.stringify({ type: "tabs:clear_plaintext" }));
    await new Promise((r) => setTimeout(r, 15));

    // Hosted MCP sees ZERO tabs after tabs:clear_plaintext
    const mcpTabsRes = await handler.fetch!(
      mcpPost(aliceMcpToken, {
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
    expect(mcpTabsJson.result.content[0]?.text).not.toContain("old-plaintext.example");

    // 1. Alice lists online peers — sees only opaque prefix + connectionId
    const peersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${aliceCliSession}` },
      }),
      env,
      ctx,
    );
    expect(peersRes.status).toBe(200);
    const peersJson = (await peersRes.json()) as {
      peers: Array<{ browserPrefix: string; connectionId: string }>;
    };
    expect(peersJson.peers).toHaveLength(1);
    expect(peersJson.peers[0]?.browserPrefix).toBe(browserPrefix);

    // Bob's DO is completely isolated — sees zero peers
    const bobPeersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${bobCliSession}` },
      }),
      env,
      ctx,
    );
    expect(await bobPeersRes.json()).toEqual({ peers: [] });

    // 2. Post-quantum out-of-band pairing through the dumb relay
    const pairingToken = formatPairingToken({
      browserPrefix,
      browserKeyId: browserIdentity.keyId,
      pairingSecret: activePairingSecret!,
    });
    expect(pairingToken.startsWith(`lp2.${browserPrefix}.`)).toBe(true);

    const hello = await sealPairHelloEnvelope({
      cliIdentity,
      browserKeyId: browserIdentity.keyId,
      pairingSecret: activePairingSecret!,
      cliName: "audit-cli",
    });

    const pairRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceCliSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope: hello.envelope }),
      }),
      env,
      ctx,
    );
    expect(pairRes.status).toBe(200);
    const pairBody = (await pairRes.json()) as RelaySendResponse;
    expect(pairBody.ok).toBe(true);
    if (!pairBody.ok) throw new Error("Expected pairing ack");

    const ack = await openPairAckEnvelope({
      envelope: pairBody.envelope,
      expectedEnvelopeId: hello.envelope.envelopeId,
      expectedBrowserKeyId: browserIdentity.keyId,
      expectedBrowserPrefix: browserPrefix,
      cliKeyId: cliIdentity.keyId,
      responseKey: hello.responseKey,
    });
    expect(ack.browserName).toBe("Chrome");
    expect(ack.browserKemPublicKey).toBe(browserIdentity.kemPublicKey);

    // 3. Encrypted RPC: browser_snapshot over ML-KEM-1024+P-384 + ML-DSA-87 + AES-256-GCM
    const snapReq = await sealRpcRequestEnvelope({
      cliIdentity,
      browserKeyId: ack.browserKeyId,
      browserKemPublicKey: ack.browserKemPublicKey,
      payload: {
        type: "tab:command",
        tabId: 42,
        command: { type: "browser_snapshot" },
      },
    });
    const snapRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceCliSession}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope: snapReq.envelope }),
      }),
      env,
      ctx,
    );
    const snapBody = (await snapRes.json()) as RelaySendResponse;
    expect(snapBody.ok).toBe(true);
    if (!snapBody.ok) throw new Error("Expected encrypted snapshot response");

    const openedSnap = await openRpcResponseEnvelope<{
      type: string;
      result: { url: string; title: string; yaml: string };
    }>({
      envelope: snapBody.envelope,
      expectedEnvelopeId: snapReq.envelope.envelopeId,
      expectedBrowserKeyId: ack.browserKeyId,
      browserSignPublicKey: ack.browserSignPublicKey,
      cliKeyId: cliIdentity.keyId,
      kemCiphertextHashB64u: snapReq.kemCiphertextHashB64u,
      responseKey: snapReq.responseKey,
    });
    expect(openedSnap.payload.result.url).toBe(secretUrl);
    expect(openedSnap.payload.result.title).toBe(secretTitle);

    // Verify Cloudflare NEVER saw the secret URL, title, or DOM content in any wire frame!
    const allWireTraffic = observedRelayFrames.join("\n");
    expect(allWireTraffic).not.toContain(secretUrl);
    expect(allWireTraffic).not.toContain(secretTitle);
    expect(allWireTraffic).not.toContain("browser_snapshot");
    expect(allWireTraffic).not.toContain("payroll");

    extSocket.close(1000, "done");
  });

  it("authenticates direct BouncerDeviceClient native tokens on /ws and /relay/peers and relays peer:announce deviceCert", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const extToken = bouncer.issueOpaqueAccessToken("usr_native_dev", env.BOUNCER_ORIGIN);
    const cliToken = bouncer.issueOpaqueAccessToken("usr_native_dev", env.BOUNCER_ORIGIN);
    const fakeDeviceCert = "header.payload.signature_mock_bouncer_device_cert_for_relay_test";

    const wsRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/ws?access_token=${encodeURIComponent(extToken)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const extSocket = wsRes.webSocket!;
    extSocket.accept();

    extSocket.send(JSON.stringify({ type: "peer:announce", deviceCert: fakeDeviceCert }));
    await new Promise((r) => setTimeout(r, 20));

    const peersRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${cliToken}` },
      }),
      env,
      ctx,
    );
    expect(peersRes.status).toBe(200);
    const peersJson = (await peersRes.json()) as {
      peers: Array<{ browserPrefix: string; connectionId: string; deviceCert?: string }>;
    };
    expect(peersJson.peers).toHaveLength(1);
    expect(peersJson.peers[0]?.deviceCert).toBe(fakeDeviceCert);

    // An MCP-scoped token (aud = .../mcp) is rejected on /relay/peers (aud must be origin)
    const wrongAudToken = bouncer.issueOpaqueAccessToken("usr_native_dev", `${env.BOUNCER_ORIGIN}/mcp`);
    const badRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/relay/peers`, {
        headers: { Authorization: `Bearer ${wrongAudToken}` },
      }),
      env,
      ctx,
    );
    expect(badRes.status).toBe(401);

    extSocket.close(1000, "done");
  });
});
