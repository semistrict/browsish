/**
 * Verifies backwards compatibility between the current `@loopin/cli` and prior Chrome Web Store
 * extension releases (`0.4.0`–`0.6.1`) as well as pre-0.6.0 CLI config files on disk.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EncryptedRpcRequestSchema,
  RelaySendRequestSchema,
  formatKeyFingerprint,
  formatPairingToken,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  generatePairingSecret,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type RelaySendResponse,
} from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli";
import {
  DEFAULT_BOUNCER_ISSUER,
  createFileConfigStore,
  createMemoryConfigStore,
  isCliDeviceSession,
} from "../src/config";

describe("@loopin/cli backwards compatibility with prior CWS releases", () => {
  it("talks to a CWS 0.4.0–0.5.1 extension (manual lp2 pairing, no deviceCert) even from a 0.6.0+ certified CLI session, and handles pre-0.7.0 INVALID_COMMAND for browser_done", async () => {
    const browserPrefix = "r";
    const browserIdentity = await generateBrowserIdentity();
    const cliIdentity = await generateCliIdentity();
    let pairingSecret: string | null = generatePairingSecret();
    const pairingToken = formatPairingToken({
      browserPrefix,
      browserKeyId: browserIdentity.keyId,
      pairingSecret,
    });
    const pairedClients = new Map<string, string>();

    // Simulated CWS 0.5.1 extension:
    // - Never announces a deviceCert on /relay/peers
    // - Rejects envelopes carrying senderCert/senderDeviceId/recipientDeviceId if manual-paired
    // - Only recognizes the 13 pre-0.7.0 commands (returns INVALID_COMMAND for browser_done)
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;

      if (pathname === "/relay/peers") {
        return Response.json({ peers: [{ browserPrefix, connectionId: "conn_051" }] });
      }

      if (pathname === "/relay/send") {
        const req = RelaySendRequestSchema.parse(JSON.parse(String(init?.body ?? "")));
        // CWS 0.4.0-0.5.1 manual-pair flow must NOT include Bouncer device-cert fields
        expect(req.envelope.senderCert).toBeUndefined();
        expect(req.envelope.senderDeviceId).toBeUndefined();
        expect(req.envelope.recipientDeviceId).toBeUndefined();

        if (req.envelope.kind === "pair:hello" && pairingSecret) {
          const opened = await openPairHelloEnvelope({
            envelope: req.envelope,
            browserIdentity,
            pairingSecret,
          });
          pairingSecret = null;
          pairedClients.set(opened.cliKeyId, opened.cliSignPublicKey);
          const ack = await sealPairAckEnvelope({
            envelopeId: req.envelope.envelopeId,
            browserIdentity,
            cliKeyId: opened.cliKeyId,
            browserPrefix,
            browserName: "Chrome",
            responseKey: opened.responseKey,
          });
          return Response.json({ ok: true, envelope: ack } satisfies RelaySendResponse);
        }

        const cliSignPub = pairedClients.get(req.envelope.senderKeyId);
        if (!cliSignPub) {
          return Response.json({
            ok: false,
            error: { code: "UNPAIRED_CLIENT", message: "Unpaired" },
          } satisfies RelaySendResponse);
        }

        const opened = await openRpcRequestEnvelope({
          envelope: req.envelope,
          browserIdentity,
          cliSignPublicKey: cliSignPub,
          expectedSenderKeyId: req.envelope.senderKeyId,
        });

        const rawPayload = opened.payload as { type?: string; command?: { type?: string } };
        let responsePayload: unknown;
        if (rawPayload.type === "browser:command" ||
            (rawPayload.type === "tab:command" && rawPayload.command?.type === "browser_done")) {
          // Exact behavior of CWS 0.4.0-0.6.1 handleEncryptedRpc on unknown command:
          // EncryptedRpcRequestSchema.safeParse fails -> INVALID_COMMAND
          responsePayload = {
            type: "tab:command:error",
            error: {
              code: "INVALID_COMMAND",
              message: "Invalid encrypted RPC payload",
            },
          };
        } else {
          const rpc = EncryptedRpcRequestSchema.parse(opened.payload);
          responsePayload =
            rpc.type === "tabs:list"
              ? {
                  type: "tabs:list",
                  browserPrefix,
                  browserName: "Chrome",
                  tabs: [
                    {
                      tabId: 15,
                      shareId: formatTabShareId(browserPrefix, 15),
                      url: "https://legacy-051.example/",
                      title: "Legacy 0.5.1 Tab",
                      activeTabGranted: true,
                    },
                  ],
                }
              : {
                  type: "tab:command:result",
                  tabId: 15,
                  shareId: formatTabShareId(browserPrefix, 15),
                  result: {
                    type: "snapshot",
                    url: "https://legacy-051.example/",
                    title: "Legacy 0.5.1 Tab",
                    yaml: '- heading "Legacy 0.5.1 Tab" [ref=e1]',
                  },
                };
        }

        const resEnv = await sealRpcResponseEnvelope({
          envelopeId: req.envelope.envelopeId,
          browserIdentity,
          cliKeyId: req.envelope.senderKeyId,
          kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
          responseKey: opened.responseKey,
          payload: responsePayload,
        });
        return Response.json({ ok: true, envelope: resEnv } satisfies RelaySendResponse);
      }

      return new Response("Not found", { status: 404 });
    };

    // CLI has a 0.6.0+ certified DeviceSession, talking to a 0.5.1 extension without a cert!
    const store = createMemoryConfigStore({
      origin: "https://loopin.example.test",
      issuer: "https://bouncer.example.test",
      identity: cliIdentity,
      session: {
        kind: "device",
        accessToken: "bat_cli_070",
        refreshToken: "brt_cli_070",
        expiresAt: Date.now() + 3600_000,
        deviceCert: "mock.cli.device.cert",
        deviceId: "dev_cli_070",
        deviceCertExp: Math.floor(Date.now() / 1000) + 86400,
        fingerprint: "1111-2222-3333-4444-5555",
        user: {
          sub: "usr_compat",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
          act: null,
        },
      },
    });

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    expect((await run(["pair", pairingToken, "--name", "modern-cli"])).code).toBe(0);

    const snap = await run(["snapshot", "--tab", formatTabShareId(browserPrefix, 15)]);
    expect(snap.code).toBe(0);
    expect(snap.stdout).toContain("Legacy 0.5.1 Tab");

    // Calling `loopin done` against a pre-0.7.0 extension returns a clean error instead of hanging
    const done = await run(["done", "Finished"]);
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("INVALID_COMMAND");

    const open = await run(["open", "https://new.test/"]);
    expect(open.code).toBe(1);
    expect(open.stderr).toContain("UPGRADE_REQUIRED");
  });

  it("loads a pre-0.6.0 CLI config.json (TokenSession without kind or issuer) without data loss", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "loopin-cli-compat-"));
    try {
      const configPath = join(tmp, "config.json");
      const cliIdentity = await generateCliIdentity();
      const browserIdentity = await generateBrowserIdentity();
      const fp = await formatKeyFingerprint(browserIdentity.keyId);

      // Exact config.json layout written by CLI 0.4.0 / 0.5.0 / 0.5.1 (no `issuer`, TokenSession)
      writeFileSync(
        configPath,
        JSON.stringify({
          origin: "https://loopin.semistrict.com",
          session: {
            token: "bws1.legacy_cli_session",
            refreshAt: Math.floor(Date.now() / 1000) + 3600,
            user: {
              sub: "usr_legacy_cli",
              role: "member",
              roles: ["member"],
              permissions: [],
              appRole: "member",
              isAdmin: false,
              waitlisted: false,
              act: null,
            },
          },
          identity: cliIdentity,
          pairedBrowsers: {
            k: {
              browserPrefix: "k",
              browserName: "Chrome",
              browserKeyId: browserIdentity.keyId,
              browserKemPublicKey: browserIdentity.kemPublicKey,
              browserSignPublicKey: browserIdentity.signPublicKey,
              fingerprint: fp,
              pairedAt: 1_700_000_000_000,
            },
          },
          currentTab: { browserPrefix: "k", tabId: 42, shareId: "k1a" },
        }),
      );

      const store = createFileConfigStore(configPath);
      const loaded = store.load();
      expect(loaded.origin).toBe("https://loopin.semistrict.com");
      expect(loaded.issuer).toBe(DEFAULT_BOUNCER_ISSUER);
      expect(isCliDeviceSession(loaded.session)).toBe(false);
      expect(loaded.session).toMatchObject({ token: "bws1.legacy_cli_session" });
      expect(loaded.identity).toEqual(cliIdentity);
      expect(loaded.pairedBrowsers.k?.browserKeyId).toBe(browserIdentity.keyId);
      expect(loaded.currentTab).toEqual({ browserPrefix: "k", tabId: 42, shareId: "k1a" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
