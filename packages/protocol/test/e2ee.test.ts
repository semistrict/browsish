import { describe, expect, it } from "vitest";
import {
  BrowserIdentitySchema,
  CliIdentitySchema,
  PQ_PAIR_SUITE,
  PQ_RPC_SUITE,
  buildBrowserDeviceKeys,
  buildCliDeviceKeys,
  extractCertifiedBrowserPeer,
  extractCertifiedCliPeer,
  formatKeyFingerprint,
  formatPairingToken,
  generateBrowserIdentity,
  generateCliIdentity,
  generatePairingSecret,
  openPairAckEnvelope,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  openRpcResponseEnvelope,
  parsePairingToken,
  sealPairAckEnvelope,
  sealPairHelloEnvelope,
  sealRpcRequestEnvelope,
  sealRpcResponseEnvelope,
} from "../src/index";

describe("loopin post-quantum hybrid E2EE (ML-KEM-1024+P-384 + ML-DSA-87 + AES-256-GCM)", () => {
  it("round-trips compact lp2 pairing tokens directly and inside a pasted command", async () => {
    const browser = await generateBrowserIdentity();
    const cli = await generateCliIdentity();
    expect(BrowserIdentitySchema.parse(browser)).toEqual(browser);
    expect(CliIdentitySchema.parse(cli)).toEqual(cli);
    const secret = generatePairingSecret();
    const token = formatPairingToken({
      browserPrefix: "k",
      browserKeyId: browser.keyId,
      pairingSecret: secret,
    });

    expect(token.length).toBeLessThan(110);
    expect(parsePairingToken(token)).toEqual({
      browserPrefix: "k",
      browserKeyId: browser.keyId,
      pairingSecret: secret,
    });
    expect(parsePairingToken(`  loopin pair ${token}\n`)).toEqual({
      browserPrefix: "k",
      browserKeyId: browser.keyId,
      pairingSecret: secret,
    });
    expect(parsePairingToken("lp2.l.bad.bad")).toBeNull();
    expect(parsePairingToken("not-a-token")).toBeNull();

    const fp = await formatKeyFingerprint(browser.keyId);
    expect(fp).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  });

  it("completes post-quantum out-of-band pairing and verifies browser PQ key commitment", async () => {
    const browser = await generateBrowserIdentity();
    const cli = await generateCliIdentity();
    const attacker = await generateBrowserIdentity();
    const secret = generatePairingSecret();

    const hello = await sealPairHelloEnvelope({
      cliIdentity: cli,
      browserKeyId: browser.keyId,
      pairingSecret: secret,
      cliName: "macbook-pro",
    });
    expect(hello.envelope.suite).toBe(PQ_PAIR_SUITE);
    expect(JSON.stringify(hello.envelope)).not.toContain("macbook-pro");

    // Wrong pairing secret cannot open pair:hello (MITM / forgery blocked)
    await expect(
      openPairHelloEnvelope({
        envelope: hello.envelope,
        browserIdentity: browser,
        pairingSecret: generatePairingSecret(),
      }),
    ).rejects.toThrow();

    const openedHello = await openPairHelloEnvelope({
      envelope: hello.envelope,
      browserIdentity: browser,
      pairingSecret: secret,
    });
    expect(openedHello.cliKeyId).toBe(cli.keyId);
    expect(openedHello.cliSignPublicKey).toBe(cli.signPublicKey);
    expect(openedHello.cliName).toBe("macbook-pro");

    const ack = await sealPairAckEnvelope({
      envelopeId: hello.envelope.envelopeId,
      browserIdentity: browser,
      cliKeyId: openedHello.cliKeyId,
      browserPrefix: "k",
      browserName: "Chrome",
      responseKey: openedHello.responseKey,
    });

    const openedAck = await openPairAckEnvelope({
      envelope: ack,
      expectedEnvelopeId: hello.envelope.envelopeId,
      expectedBrowserKeyId: browser.keyId,
      expectedBrowserPrefix: "k",
      cliKeyId: cli.keyId,
      responseKey: hello.responseKey,
    });
    expect(openedAck.browserName).toBe("Chrome");
    expect(openedAck.browserKemPublicKey).toBe(browser.kemPublicKey);
    expect(openedAck.browserSignPublicKey).toBe(browser.signPublicKey);

    // Substituting another browser's PQ keys fails the out-of-band keyId commitment
    const fakeAck = await sealPairAckEnvelope({
      envelopeId: hello.envelope.envelopeId,
      browserIdentity: attacker,
      cliKeyId: cli.keyId,
      browserPrefix: "k",
      browserName: "Evil",
      responseKey: openedHello.responseKey,
    });
    await expect(
      openPairAckEnvelope({
        envelope: fakeAck,
        expectedEnvelopeId: hello.envelope.envelopeId,
        expectedBrowserKeyId: browser.keyId,
        expectedBrowserPrefix: "k",
        cliKeyId: cli.keyId,
        responseKey: hello.responseKey,
      }),
    ).rejects.toThrow();
  });

  it("encrypts and ML-DSA-87 authenticates RPC requests and responses via ML-KEM-1024+P-384", async () => {
    const browser = await generateBrowserIdentity();
    const cli = await generateCliIdentity();
    const rogueCli = await generateCliIdentity();

    const sealedReq = await sealRpcRequestEnvelope({
      cliIdentity: cli,
      browserKeyId: browser.keyId,
      browserKemPublicKey: browser.kemPublicKey,
      payload: { type: "tabs:list" },
    });
    expect(sealedReq.envelope.suite).toBe(PQ_RPC_SUITE);
    expect(JSON.stringify(sealedReq.envelope)).not.toContain("tabs:list");

    // Rogue CLI signature rejected before decryption
    await expect(
      openRpcRequestEnvelope({
        envelope: sealedReq.envelope,
        browserIdentity: browser,
        cliSignPublicKey: rogueCli.signPublicKey,
        expectedSenderKeyId: cli.keyId,
      }),
    ).rejects.toThrow(/ML-DSA-87/);

    const openedReq = await openRpcRequestEnvelope<{ type: string }>({
      envelope: sealedReq.envelope,
      browserIdentity: browser,
      cliSignPublicKey: cli.signPublicKey,
      expectedSenderKeyId: cli.keyId,
    });
    expect(openedReq.payload).toEqual({ type: "tabs:list" });

    const sealedRes = await sealRpcResponseEnvelope({
      envelopeId: sealedReq.envelope.envelopeId,
      browserIdentity: browser,
      cliKeyId: cli.keyId,
      kemCiphertextHashB64u: openedReq.kemCiphertextHashB64u,
      responseKey: openedReq.responseKey,
      payload: { type: "tabs:list", tabs: [{ url: "https://secret.internal" }] },
    });
    expect(JSON.stringify(sealedRes)).not.toContain("secret.internal");

    const openedRes = await openRpcResponseEnvelope<{ type: string; tabs: Array<{ url: string }> }>({
      envelope: sealedRes,
      expectedEnvelopeId: sealedReq.envelope.envelopeId,
      expectedBrowserKeyId: browser.keyId,
      browserSignPublicKey: browser.signPublicKey,
      cliKeyId: cli.keyId,
      kemCiphertextHashB64u: sealedReq.kemCiphertextHashB64u,
      responseKey: sealedReq.responseKey,
    });
    expect(openedRes.payload.tabs[0]?.url).toBe("https://secret.internal");

    // Tampering with envelopeId breaks signature + AAD
    await expect(
      openRpcRequestEnvelope({
        envelope: { ...sealedReq.envelope, envelopeId: "env_tampered_12345678" },
        browserIdentity: browser,
        cliSignPublicKey: cli.signPublicKey,
        expectedSenderKeyId: cli.keyId,
      }),
    ).rejects.toThrow();

    // Reflection attack fails
    await expect(
      openRpcResponseEnvelope({
        envelope: { ...sealedReq.envelope, kind: "rpc:response", senderKeyId: browser.keyId },
        expectedEnvelopeId: sealedReq.envelope.envelopeId,
        expectedBrowserKeyId: browser.keyId,
        browserSignPublicKey: browser.signPublicKey,
        cliKeyId: cli.keyId,
        kemCiphertextHashB64u: sealedReq.kemCiphertextHashB64u,
        responseKey: sealedReq.responseKey,
      }),
    ).rejects.toThrow();

    // Stale replay rejected
    const staleReq = await sealRpcRequestEnvelope({
      cliIdentity: cli,
      browserKeyId: browser.keyId,
      browserKemPublicKey: browser.kemPublicKey,
      payload: { type: "tabs:list" },
      now: Date.now() - 10 * 60_000,
    });
    await expect(
      openRpcRequestEnvelope({
        envelope: staleReq.envelope,
        browserIdentity: browser,
        cliSignPublicKey: cli.signPublicKey,
        expectedSenderKeyId: cli.keyId,
      }),
    ).rejects.toThrow(/clock skew/);
  });

  it("validates Bouncer certified device_keys bundles and binds sender/recipient device_ids", async () => {
    const browser = await generateBrowserIdentity();
    const cli = await generateCliIdentity();
    const nowSec = Math.floor(Date.now() / 1000);

    const browserPeer = await extractCertifiedBrowserPeer({
      sub: "usr_1",
      clientId: "https://loopin.semistrict.com",
      deviceId: "dev_browser_1234567890",
      deviceName: "Chrome",
      deviceKeys: buildBrowserDeviceKeys(browser),
      fingerprint: "1111-2222-3333-4444-5555",
      privateApp: false,
      iat: nowSec,
      exp: nowSec + 86400,
    });
    expect(browserPeer.kemPublicKey).toBe(browser.kemPublicKey);
    expect(browserPeer.signPublicKey).toBe(browser.signPublicKey);

    const cliPeer = await extractCertifiedCliPeer({
      sub: "usr_1",
      clientId: "https://loopin.semistrict.com",
      deviceId: "dev_cli_0987654321",
      deviceName: "macbook",
      deviceKeys: buildCliDeviceKeys(cli),
      fingerprint: "aaaa-bbbb-cccc-dddd-eeee",
      privateApp: false,
      iat: nowSec,
      exp: nowSec + 86400,
    });
    expect(cliPeer.signPublicKey).toBe(cli.signPublicKey);

    // Tampered key_id inside certified bundle is rejected
    await expect(
      extractCertifiedBrowserPeer({
        sub: "usr_1",
        clientId: "https://loopin.semistrict.com",
        deviceId: "dev_bad",
        deviceName: "Bad",
        deviceKeys: { ...buildBrowserDeviceKeys(browser), key_id: cli.keyId },
        fingerprint: "1111-2222-3333-4444-5555",
        privateApp: false,
        iat: nowSec,
        exp: nowSec + 86400,
      }),
    ).rejects.toThrow(/key_id/);

    // Device IDs are cryptographically bound into both request and response transcripts
    const sealedReq = await sealRpcRequestEnvelope({
      cliIdentity: cli,
      browserKeyId: browserPeer.keyId,
      browserKemPublicKey: browserPeer.kemPublicKey,
      senderDeviceId: cliPeer.deviceId,
      recipientDeviceId: browserPeer.deviceId,
      senderCert: "mock.device.cert.token.value.that.is.long.enough",
      payload: { type: "tabs:list" },
    });

    // Wrong expectedRecipientDeviceId rejected
    await expect(
      openRpcRequestEnvelope({
        envelope: sealedReq.envelope,
        browserIdentity: browser,
        cliSignPublicKey: cliPeer.signPublicKey,
        expectedSenderKeyId: cliPeer.keyId,
        expectedSenderDeviceId: cliPeer.deviceId,
        expectedRecipientDeviceId: "dev_other_browser",
      }),
    ).rejects.toThrow(/recipientDeviceId/);

    const openedReq = await openRpcRequestEnvelope<{ type: string }>({
      envelope: sealedReq.envelope,
      browserIdentity: browser,
      cliSignPublicKey: cliPeer.signPublicKey,
      expectedSenderKeyId: cliPeer.keyId,
      expectedSenderDeviceId: cliPeer.deviceId,
      expectedRecipientDeviceId: browserPeer.deviceId,
    });
    expect(openedReq.payload).toEqual({ type: "tabs:list" });

    const sealedRes = await sealRpcResponseEnvelope({
      envelopeId: sealedReq.envelope.envelopeId,
      browserIdentity: browser,
      cliKeyId: cliPeer.keyId,
      senderDeviceId: browserPeer.deviceId,
      recipientDeviceId: cliPeer.deviceId,
      kemCiphertextHashB64u: openedReq.kemCiphertextHashB64u,
      responseKey: openedReq.responseKey,
      payload: { type: "tabs:list", tabs: [] },
    });

    const openedRes = await openRpcResponseEnvelope<{ type: string }>({
      envelope: sealedRes,
      expectedEnvelopeId: sealedReq.envelope.envelopeId,
      expectedBrowserKeyId: browserPeer.keyId,
      browserSignPublicKey: browserPeer.signPublicKey,
      cliKeyId: cliPeer.keyId,
      expectedSenderDeviceId: browserPeer.deviceId,
      expectedRecipientDeviceId: cliPeer.deviceId,
      kemCiphertextHashB64u: sealedReq.kemCiphertextHashB64u,
      responseKey: sealedReq.responseKey,
    });
    expect(openedRes.payload.type).toBe("tabs:list");
  });
});
