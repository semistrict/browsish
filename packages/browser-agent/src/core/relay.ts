/** Post-quantum end-to-end encrypted relay: CLI pairing handshakes and encrypted RPCs. */
import {
  EncryptedRpcRequestSchema,
  extractCertifiedCliPeer,
  formatKeyFingerprint,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type EncryptedEnvelope,
  type EncryptedRpcResponse,
  type RelayErrorCode,
} from "@loopin/protocol";
import type { BouncerDeviceClient } from "@bouncer/client/device";
import { isDeviceSession, type KnownCertifiedDevice, type PairedCliClient } from "../state/store";
import type { CommandRunner } from "./commands";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";

const MAX_PAIRING_FAILURES = 5;
const MAX_SEEN_ENVELOPES = 500;

export interface RelayHandler {
  handleRelayRequest(envelope: EncryptedEnvelope): Promise<void>;
}

/** The CLI an encrypted RPC claims to come from, once its keys are established. */
interface RpcSender {
  cliSignPublicKey: string;
  cliKeyId: string;
  senderDeviceId?: string;
  recipientDeviceId?: string;
  certifiedPeer: { deviceId: string; name: string; fingerprint: string } | null;
}

export function createRelayHandler(
  ctx: AgentContext,
  deps: { connection: Connection; commands: CommandRunner; deviceBouncer: BouncerDeviceClient },
): RelayHandler {
  const { store, platform } = ctx;
  const { connection, commands, deviceBouncer } = deps;

  /** Bounded FIFO set of recently processed encrypted envelope IDs to prevent replays. */
  const seenEnvelopeIds = new Set<string>();

  const recordSeenEnvelopeId = (envelopeId: string): void => {
    seenEnvelopeIds.add(envelopeId);
    if (seenEnvelopeIds.size > MAX_SEEN_ENVELOPES) {
      const oldest = seenEnvelopeIds.values().next().value;
      if (oldest !== undefined) seenEnvelopeIds.delete(oldest);
    }
  };

  const sendRelayError = (envelopeId: string, code: RelayErrorCode, message: string): void => {
    connection.send({ type: "relay:error", envelopeId, code, message });
  };

  const handlePairHello = async (envelope: EncryptedEnvelope): Promise<void> => {
    const state = await store.read();
    const pending = state.pendingPairing;
    if (!pending) {
      sendRelayError(
        envelope.envelopeId,
        "PAIRING_NOT_ACTIVE",
        "Pairing is not active in this browser. Open the loopin popup and click Pair CLI first.",
      );
      return;
    }

    if (Date.now() > pending.expiresAt) {
      await store.savePendingPairing(null);
      sendRelayError(
        envelope.envelopeId,
        "PAIRING_EXPIRED",
        "The pairing code expired. Generate a new pairing code in the loopin popup.",
      );
      return;
    }

    if (!state.browserPrefix) {
      sendRelayError(
        envelope.envelopeId,
        "INVALID_ENVELOPE",
        "Browser has not finished connecting to the relay yet.",
      );
      return;
    }

    const browserIdentity = await store.getOrCreateBrowserIdentity();
    let opened: Awaited<ReturnType<typeof openPairHelloEnvelope>>;
    try {
      opened = await openPairHelloEnvelope({
        envelope,
        browserIdentity,
        pairingSecret: pending.pairingSecret,
      });
    } catch {
      const nextFailures = pending.failedAttempts + 1;
      await store.savePendingPairing(
        nextFailures >= MAX_PAIRING_FAILURES ? null : { ...pending, failedAttempts: nextFailures },
      );
      sendRelayError(
        envelope.envelopeId,
        "DECRYPTION_FAILED",
        "Pairing handshake verification failed. Check that the pairing token is current.",
      );
      return;
    }

    recordSeenEnvelopeId(envelope.envelopeId);
    // Single-use pairing secret: consume immediately before replying.
    await store.savePendingPairing(null);

    const newClient: PairedCliClient = {
      keyId: opened.cliKeyId,
      signPublicKey: opened.cliSignPublicKey,
      name: opened.cliName,
      fingerprint: await formatKeyFingerprint(opened.cliKeyId),
      pairedAt: Date.now(),
    };
    const existingIdx = state.pairedClients.findIndex((c) => c.keyId === newClient.keyId);
    await store.savePairedClients(
      existingIdx >= 0
        ? state.pairedClients.map((c, i) => (i === existingIdx ? newClient : c))
        : [...state.pairedClients, newClient],
    );

    const ackEnvelope = await sealPairAckEnvelope({
      envelopeId: envelope.envelopeId,
      browserIdentity,
      cliKeyId: opened.cliKeyId,
      browserPrefix: state.browserPrefix,
      browserName: platform.browserName,
      responseKey: opened.responseKey,
    });
    connection.send({ type: "relay:response", envelope: ackEnvelope });
  };

  const recordCertifiedDevice = async (deviceId: string, name: string, fingerprint: string) => {
    const { knownCertifiedDevices } = await store.read();
    const now = Date.now();
    const existing = knownCertifiedDevices.find((d) => d.deviceId === deviceId);
    const next: KnownCertifiedDevice[] = existing
      ? knownCertifiedDevices.map((d) =>
          d.deviceId === deviceId ? { ...d, name, fingerprint, lastSeenAt: now } : d,
        )
      : [
          ...knownCertifiedDevices,
          { deviceId, name, fingerprint, firstSeenAt: now, lastSeenAt: now, unseen: true },
        ];
    await store.saveKnownCertifiedDevices(next);
  };

  /** Establishes the sender's keys, or sends the relay error explaining why it cannot. */
  const resolveRpcSender = async (envelope: EncryptedEnvelope): Promise<RpcSender | null> => {
    const state = await store.read();

    if (!envelope.senderCert) {
      // Optional manual `lp2` out-of-band pairing fallback.
      const client = state.pairedClients.find((c) => c.keyId === envelope.senderKeyId);
      if (!client) {
        sendRelayError(
          envelope.envelopeId,
          "UNPAIRED_CLIENT",
          "This CLI is not authorized for this browser. Run 'loopin login' (with Bouncer device certificates) or 'loopin pair'.",
        );
        return null;
      }
      return { cliSignPublicKey: client.signPublicKey, cliKeyId: client.keyId, certifiedPeer: null };
    }

    // Zero-pairing Bouncer Device Certificate verification (offline via Bouncer JWKS).
    if (!state.session || !isDeviceSession(state.session)) {
      sendRelayError(
        envelope.envelopeId,
        "CERT_INVALID",
        "This browser is not signed in with a Bouncer device certificate. Sign out and sign in again in the loopin popup.",
      );
      return null;
    }

    let cliPeer: Awaited<ReturnType<typeof extractCertifiedCliPeer>>;
    try {
      const verified = await deviceBouncer.verifyDeviceCert(envelope.senderCert, {
        expectedSub: state.session.user.sub,
      });
      cliPeer = await extractCertifiedCliPeer(verified);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid Bouncer device certificate";
      sendRelayError(envelope.envelopeId, /expired/i.test(msg) ? "CERT_EXPIRED" : "CERT_INVALID", msg);
      return null;
    }

    if (
      cliPeer.keyId !== envelope.senderKeyId ||
      envelope.senderDeviceId !== cliPeer.deviceId ||
      envelope.recipientDeviceId !== state.session.deviceId
    ) {
      sendRelayError(
        envelope.envelopeId,
        "CERT_INVALID",
        "Encrypted envelope sender or recipient device_id does not match certified keys.",
      );
      return null;
    }

    return {
      cliSignPublicKey: cliPeer.signPublicKey,
      cliKeyId: cliPeer.keyId,
      senderDeviceId: cliPeer.deviceId,
      recipientDeviceId: state.session.deviceId,
      certifiedPeer: {
        deviceId: cliPeer.deviceId,
        name: cliPeer.deviceName,
        fingerprint: cliPeer.fingerprint,
      },
    };
  };

  const handleEncryptedRpc = async (envelope: EncryptedEnvelope): Promise<void> => {
    const browserIdentity = await store.getOrCreateBrowserIdentity();
    const sender = await resolveRpcSender(envelope);
    if (!sender) return;

    let opened: Awaited<ReturnType<typeof openRpcRequestEnvelope>>;
    try {
      opened = await openRpcRequestEnvelope({
        envelope,
        browserIdentity,
        cliSignPublicKey: sender.cliSignPublicKey,
        expectedSenderKeyId: sender.cliKeyId,
        expectedSenderDeviceId: sender.senderDeviceId,
        expectedRecipientDeviceId: sender.recipientDeviceId,
      });
    } catch {
      sendRelayError(
        envelope.envelopeId,
        "DECRYPTION_FAILED",
        "Encrypted RPC signature or ciphertext verification failed.",
      );
      return;
    }

    recordSeenEnvelopeId(envelope.envelopeId);

    if (sender.certifiedPeer) {
      const { deviceId, name, fingerprint } = sender.certifiedPeer;
      await recordCertifiedDevice(deviceId, name, fingerprint);
    }

    const parsedRpc = EncryptedRpcRequestSchema.safeParse(opened.payload);
    const rpcResponse: EncryptedRpcResponse = parsedRpc.success
      ? await commands.executeEncryptedRpc(parsedRpc.data)
      : {
          type: "tab:command:error",
          error: {
            code: "INVALID_COMMAND",
            message: parsedRpc.error.issues[0]?.message ?? "Invalid encrypted RPC payload",
          },
        };

    const resEnvelope = await sealRpcResponseEnvelope({
      envelopeId: envelope.envelopeId,
      browserIdentity,
      cliKeyId: sender.cliKeyId,
      senderDeviceId: sender.recipientDeviceId,
      recipientDeviceId: sender.senderDeviceId,
      kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
      responseKey: opened.responseKey,
      payload: rpcResponse,
    });
    connection.send({ type: "relay:response", envelope: resEnvelope });
  };

  return {
    async handleRelayRequest(envelope) {
      if (seenEnvelopeIds.has(envelope.envelopeId)) {
        sendRelayError(envelope.envelopeId, "REPLAY_DETECTED", "Duplicate encrypted envelope rejected");
        return;
      }
      if (envelope.kind === "pair:hello") {
        await handlePairHello(envelope);
      } else if (envelope.kind === "rpc:request") {
        await handleEncryptedRpc(envelope);
      } else {
        sendRelayError(
          envelope.envelopeId,
          "INVALID_ENVELOPE",
          `Unsupported relay request kind: ${envelope.kind}`,
        );
      }
    },
  };
}
