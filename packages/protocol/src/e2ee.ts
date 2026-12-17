import type { DeviceKeys, VerifiedDeviceCert } from "@bouncer/client/device";
import { ml_kem1024_p384 } from "@noble/post-quantum/hybrid.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { z } from "zod";
import { isBrowserPrefix } from "./ids";

/**
 * Post-quantum end-to-end encryption for loopin (CNSA 2.0 Level 5 + Hybrid KEM):
 *
 * - Key Establishment: ML-KEM-1024 + P-384 hybrid KEM (FIPS 203 + NIST P-384)
 * - Mutual Authentication: ML-DSA-87 digital signatures (FIPS 204, NIST Level 5)
 * - Key Derivation: HKDF-SHA-384
 * - Authenticated Encryption: AES-256-GCM
 * - Out-of-Band Pairing: 256-bit random one-time PSK + SHA-384 public-key commitment
 */

export const E2EE_PROTOCOL_VERSION = 2 as const;
export const PQ_RPC_SUITE = "MLKEM1024-P384+MLDSA87+AES256GCM" as const;
export const PQ_PAIR_SUITE = "PQ-PSK256+MLDSA87+AES256GCM" as const;
export const PQ_KEM_ALG = "ML-KEM-1024+P-384" as const;
export const PQ_SIG_ALG = "ML-DSA-87" as const;

const PROTOCOL_DOMAIN = "loopin-pq-e2ee-v2";
const REQUEST_KEY_INFO = "loopin:pq:request";
const RESPONSE_KEY_INFO = "loopin:pq:response";
const AES_GCM_IV_BYTES = 12;
const KEY_ID_BYTES = 32;
const PAIRING_SECRET_BYTES = 32;
const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60_000;

const KEM_PUBLIC_KEY_BYTES = ml_kem1024_p384.lengths.publicKey!;
const KEM_CIPHERTEXT_BYTES = ml_kem1024_p384.lengths.cipherText!;
const DSA_PUBLIC_KEY_BYTES = ml_dsa87.lengths.publicKey!;
const DSA_SIGNATURE_BYTES = ml_dsa87.lengths.signature!;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid base64url string");
  }
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function sha384(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-384", toArrayBuffer(bytes)));
}

function decodeFixedBytes(b64u: string, expectedLen: number, label: string): Uint8Array {
  const bytes = base64UrlDecode(b64u);
  if (bytes.length !== expectedLen) {
    throw new Error(`Expected ${expectedLen}-byte ${label}, got ${bytes.length}`);
  }
  return bytes;
}

export const BrowserIdentitySchema = z.object({
  v: z.literal(E2EE_PROTOCOL_VERSION),
  suite: z.literal(PQ_RPC_SUITE),
  keyId: z.string().min(40).max(64),
  kemPublicKey: z.string().min(100),
  /** 32-byte ML-KEM-1024+P-384 hybrid root seed (43 chars base64url). */
  kemSecretKey: z.string().min(40),
  signPublicKey: z.string().min(100),
  signSecretKey: z.string().min(100),
});

export type BrowserIdentity = z.infer<typeof BrowserIdentitySchema>;

export const CliIdentitySchema = z.object({
  v: z.literal(E2EE_PROTOCOL_VERSION),
  suite: z.literal(PQ_RPC_SUITE),
  keyId: z.string().min(40).max(64),
  signPublicKey: z.string().min(100),
  signSecretKey: z.string().min(100),
});

export type CliIdentity = z.infer<typeof CliIdentitySchema>;

export const EnvelopeKindSchema = z.enum([
  "pair:hello",
  "pair:ack",
  "rpc:request",
  "rpc:response",
]);

export type EnvelopeKind = z.infer<typeof EnvelopeKindSchema>;

export const EncryptedEnvelopeSchema = z.object({
  v: z.literal(E2EE_PROTOCOL_VERSION),
  suite: z.enum([PQ_RPC_SUITE, PQ_PAIR_SUITE]),
  kind: EnvelopeKindSchema,
  envelopeId: z.string().min(8).max(128),
  /** Sender's SHA-384-derived 256-bit keyId (base64url). */
  senderKeyId: z.string().min(40).max(64),
  /** Optional Bouncer device_id of the sender (bound into KDF, AAD, and ML-DSA-87 signature). */
  senderDeviceId: z.string().min(4).max(128).optional(),
  /** Optional Bouncer device_id of the intended recipient (bound into KDF, AAD, and signature). */
  recipientDeviceId: z.string().min(4).max(128).optional(),
  /** Optional Bouncer-signed device certificate (bouncer-device-cert+jwt) for zero-pairing auth. */
  senderCert: z.string().min(40).optional(),
  /** ML-KEM-1024 + P-384 hybrid ciphertext (present on rpc:request). */
  kemCiphertext: z.string().min(100).optional(),
  /** 12-byte AES-256-GCM nonce (base64url). */
  iv: z.string().min(14).max(32),
  /** AES-256-GCM ciphertext + 16-byte authentication tag (base64url). */
  ciphertext: z.string().min(20),
  /** ML-DSA-87 signature over (aad || iv || ciphertext) on rpc:request and rpc:response. */
  signature: z.string().min(100).optional(),
});

export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>;

export async function computeBrowserKeyId(
  kemPublicKeyB64u: string,
  signPublicKeyB64u: string,
): Promise<string> {
  const kemPub = decodeFixedBytes(kemPublicKeyB64u, KEM_PUBLIC_KEY_BYTES, "ML-KEM-1024+P-384 public key");
  const signPub = decodeFixedBytes(signPublicKeyB64u, DSA_PUBLIC_KEY_BYTES, "ML-DSA-87 public key");
  const digest = await sha384(
    concatBytes(encoder.encode(`${PROTOCOL_DOMAIN}:browser:`), kemPub, signPub),
  );
  return base64UrlEncode(digest.subarray(0, KEY_ID_BYTES));
}

export async function computeCliKeyId(signPublicKeyB64u: string): Promise<string> {
  const signPub = decodeFixedBytes(signPublicKeyB64u, DSA_PUBLIC_KEY_BYTES, "ML-DSA-87 public key");
  const digest = await sha384(concatBytes(encoder.encode(`${PROTOCOL_DOMAIN}:cli:`), signPub));
  return base64UrlEncode(digest.subarray(0, KEY_ID_BYTES));
}

export async function generateBrowserIdentity(): Promise<BrowserIdentity> {
  const kem = ml_kem1024_p384.keygen();
  const sign = ml_dsa87.keygen();
  const kemPublicKey = base64UrlEncode(kem.publicKey);
  const kemSecretKey = base64UrlEncode(kem.secretKey);
  const signPublicKey = base64UrlEncode(sign.publicKey);
  const signSecretKey = base64UrlEncode(sign.secretKey);
  const keyId = await computeBrowserKeyId(kemPublicKey, signPublicKey);
  return {
    v: E2EE_PROTOCOL_VERSION,
    suite: PQ_RPC_SUITE,
    keyId,
    kemPublicKey,
    kemSecretKey,
    signPublicKey,
    signSecretKey,
  };
}

export async function generateCliIdentity(): Promise<CliIdentity> {
  const sign = ml_dsa87.keygen();
  const signPublicKey = base64UrlEncode(sign.publicKey);
  const signSecretKey = base64UrlEncode(sign.secretKey);
  const keyId = await computeCliKeyId(signPublicKey);
  return {
    v: E2EE_PROTOCOL_VERSION,
    suite: PQ_RPC_SUITE,
    keyId,
    signPublicKey,
    signSecretKey,
  };
}

/** Builds the Bouncer `device_keys` bundle certified for a browser extension install. */
export function buildBrowserDeviceKeys(identity: BrowserIdentity): DeviceKeys {
  return {
    suite: PQ_RPC_SUITE,
    key_id: identity.keyId,
    sig: { alg: PQ_SIG_ALG, pub: identity.signPublicKey },
    kem: { alg: PQ_KEM_ALG, pub: identity.kemPublicKey },
  };
}

/** Builds the Bouncer `device_keys` bundle certified for a CLI install. */
export function buildCliDeviceKeys(identity: CliIdentity): DeviceKeys {
  return {
    suite: PQ_RPC_SUITE,
    key_id: identity.keyId,
    sig: { alg: PQ_SIG_ALG, pub: identity.signPublicKey },
  };
}

export interface CertifiedBrowserPeer {
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  keyId: string;
  kemPublicKey: string;
  signPublicKey: string;
  iat: number;
  exp: number;
}

export interface CertifiedCliPeer {
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  keyId: string;
  signPublicKey: string;
  iat: number;
  exp: number;
}

/**
 * Validates loopin's suite, ML-DSA-87 signing key, ML-KEM-1024+P-384 KEM key, and SHA-384
 * key_id commitment inside a Bouncer-verified browser device certificate.
 */
export async function extractCertifiedBrowserPeer(
  cert: VerifiedDeviceCert,
): Promise<CertifiedBrowserPeer> {
  const { deviceKeys } = cert;
  if (deviceKeys.suite !== PQ_RPC_SUITE) {
    throw new Error(`Unsupported browser E2EE suite: ${deviceKeys.suite}`);
  }
  if (deviceKeys.sig.alg !== PQ_SIG_ALG) {
    throw new Error(`Unsupported browser signing algorithm: ${deviceKeys.sig.alg}`);
  }
  const kemRaw = deviceKeys.kem;
  if (
    !kemRaw ||
    typeof kemRaw !== "object" ||
    Array.isArray(kemRaw) ||
    kemRaw.alg !== PQ_KEM_ALG ||
    typeof kemRaw.pub !== "string"
  ) {
    throw new Error(`Browser device cert missing valid ${PQ_KEM_ALG} KEM key`);
  }
  decodeFixedBytes(deviceKeys.sig.pub, DSA_PUBLIC_KEY_BYTES, "ML-DSA-87 public key");
  decodeFixedBytes(kemRaw.pub, KEM_PUBLIC_KEY_BYTES, "ML-KEM-1024+P-384 public key");
  const expectedKeyId = await computeBrowserKeyId(kemRaw.pub, deviceKeys.sig.pub);
  if (expectedKeyId !== deviceKeys.key_id) {
    throw new Error("Browser device cert key_id does not match certified PQ public keys");
  }
  return {
    deviceId: cert.deviceId,
    deviceName: cert.deviceName ?? "Browser",
    fingerprint: cert.fingerprint,
    keyId: deviceKeys.key_id,
    kemPublicKey: kemRaw.pub,
    signPublicKey: deviceKeys.sig.pub,
    iat: cert.iat,
    exp: cert.exp,
  };
}

/**
 * Validates loopin's suite, ML-DSA-87 signing key, and SHA-384 key_id commitment inside a
 * Bouncer-verified CLI device certificate.
 */
export async function extractCertifiedCliPeer(cert: VerifiedDeviceCert): Promise<CertifiedCliPeer> {
  const { deviceKeys } = cert;
  if (deviceKeys.suite !== PQ_RPC_SUITE) {
    throw new Error(`Unsupported CLI E2EE suite: ${deviceKeys.suite}`);
  }
  if (deviceKeys.sig.alg !== PQ_SIG_ALG) {
    throw new Error(`Unsupported CLI signing algorithm: ${deviceKeys.sig.alg}`);
  }
  decodeFixedBytes(deviceKeys.sig.pub, DSA_PUBLIC_KEY_BYTES, "ML-DSA-87 public key");
  const expectedKeyId = await computeCliKeyId(deviceKeys.sig.pub);
  if (expectedKeyId !== deviceKeys.key_id) {
    throw new Error("CLI device cert key_id does not match certified ML-DSA-87 public key");
  }
  return {
    deviceId: cert.deviceId,
    deviceName: cert.deviceName ?? "CLI",
    fingerprint: cert.fingerprint,
    keyId: deviceKeys.key_id,
    signPublicKey: deviceKeys.sig.pub,
    iat: cert.iat,
    exp: cert.exp,
  };
}

/** Human-readable 64-bit fingerprint derived from a peer's keyId (e.g. `A1B2-C3D4-E5F6-0718`). */
export async function formatKeyFingerprint(keyIdB64u: string): Promise<string> {
  const keyIdBytes = decodeFixedBytes(keyIdB64u, KEY_ID_BYTES, "keyId");
  const digest = await sha384(concatBytes(encoder.encode(`${PROTOCOL_DOMAIN}:fp:`), keyIdBytes));
  const hex = Array.from(digest.subarray(0, 8), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

/** Generates a 256-bit post-quantum one-time pairing secret (Grover-resistant 128-bit PQ security). */
export function generatePairingSecret(): string {
  const bytes = new Uint8Array(PAIRING_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export interface PairingTokenData {
  browserPrefix: string;
  browserKeyId: string;
  pairingSecret: string;
}

export function formatPairingToken(data: PairingTokenData): string {
  if (!isBrowserPrefix(data.browserPrefix)) {
    throw new Error(`Invalid browser prefix: ${JSON.stringify(data.browserPrefix)}`);
  }
  decodeFixedBytes(data.browserKeyId, KEY_ID_BYTES, "browser keyId");
  decodeFixedBytes(data.pairingSecret, PAIRING_SECRET_BYTES, "pairing secret");
  return `lp2.${data.browserPrefix}.${data.browserKeyId}.${data.pairingSecret}`;
}

/**
 * Parses a post-quantum pairing token (`lp2.<prefix>.<browserKeyId>.<pairingSecret>`).
 * Also tolerates pasting the full `loopin pair lp2...` command shown in the popup.
 */
export function parsePairingToken(input: string): PairingTokenData | null {
  const match = input
    .trim()
    .match(/(?:^|\s)(lp2\.[0-9a-zA-Z]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:\s|$)/);
  if (!match?.[1]) return null;
  const parts = match[1].split(".");
  if (parts.length !== 4 || parts[0] !== "lp2") return null;
  const browserPrefix = parts[1]!.toLowerCase();
  const browserKeyId = parts[2]!;
  const pairingSecret = parts[3]!;
  if (!isBrowserPrefix(browserPrefix)) return null;
  try {
    decodeFixedBytes(browserKeyId, KEY_ID_BYTES, "browser keyId");
    decodeFixedBytes(pairingSecret, PAIRING_SECRET_BYTES, "pairing secret");
  } catch {
    return null;
  }
  return { browserPrefix, browserKeyId, pairingSecret };
}

async function deriveDirectionalKeys(params: {
  ikm: Uint8Array;
  suite: typeof PQ_RPC_SUITE | typeof PQ_PAIR_SUITE;
  envelopeId: string;
  initiatorKeyId: string;
  responderKeyId: string;
  initiatorDeviceId?: string;
  responderDeviceId?: string;
  bindingBytes?: Uint8Array;
}): Promise<{ requestKey: CryptoKey; responseKey: CryptoKey }> {
  const deviceBinding =
    params.initiatorDeviceId || params.responderDeviceId
      ? concatBytes(
          encoder.encode("|"),
          encoder.encode(params.initiatorDeviceId ?? ""),
          encoder.encode("|"),
          encoder.encode(params.responderDeviceId ?? ""),
        )
      : new Uint8Array(0);
  const transcript = concatBytes(
    encoder.encode(PROTOCOL_DOMAIN),
    encoder.encode("|"),
    encoder.encode(params.suite),
    encoder.encode("|"),
    encoder.encode(params.envelopeId),
    encoder.encode("|"),
    decodeFixedBytes(params.initiatorKeyId, KEY_ID_BYTES, "initiator keyId"),
    decodeFixedBytes(params.responderKeyId, KEY_ID_BYTES, "responder keyId"),
    deviceBinding,
    params.bindingBytes ?? new Uint8Array(0),
  );
  const salt = await sha384(transcript);
  const hkdfBase = await crypto.subtle.importKey("raw", toArrayBuffer(params.ikm), "HKDF", false, [
    "deriveKey",
  ]);

  const [requestKey, responseKey] = await Promise.all([
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-384",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode(REQUEST_KEY_INFO)),
      },
      hkdfBase,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-384",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode(RESPONSE_KEY_INFO)),
      },
      hkdfBase,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);

  return { requestKey, responseKey };
}

function buildAad(params: {
  suite: typeof PQ_RPC_SUITE | typeof PQ_PAIR_SUITE;
  kind: EnvelopeKind;
  envelopeId: string;
  senderKeyId: string;
  recipientKeyId: string;
  senderDeviceId?: string;
  recipientDeviceId?: string;
  kemCiphertextHashB64u?: string;
}): Uint8Array {
  const fields: unknown[] = [
    E2EE_PROTOCOL_VERSION,
    params.suite,
    params.kind,
    params.envelopeId,
    params.senderKeyId,
    params.recipientKeyId,
    params.kemCiphertextHashB64u ?? "",
  ];
  if (params.senderDeviceId || params.recipientDeviceId) {
    fields.push(params.senderDeviceId ?? "", params.recipientDeviceId ?? "");
  }
  return encoder.encode(JSON.stringify(fields));
}

function buildSignatureInput(aad: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  return concatBytes(encoder.encode(`${PROTOCOL_DOMAIN}:sig:`), aad, iv, ciphertext);
}

interface TimestampedInner<T> {
  ts: number;
  payload: T;
}

function assertClockSkew(ts: unknown, now: number, maxClockSkewMs: number): number {
  if (typeof ts !== "number" || !Number.isFinite(ts)) {
    throw new Error("Invalid envelope timestamp");
  }
  if (Math.abs(now - ts) > maxClockSkewMs) {
    throw new Error("Envelope timestamp outside allowed clock skew");
  }
  return ts;
}

// -----------------------------------------------------------------------------
// 1. Out-of-Band Post-Quantum Pairing (256-bit PSK + ML-DSA-87 + SHA-384)
// -----------------------------------------------------------------------------

interface SignedPairHelloInner {
  ts: number;
  cliName: string;
  cliSignPublicKey: string;
  proofSignature: string;
}

interface SignedPairAckInner {
  ts: number;
  browserPrefix: string;
  browserName: string;
  browserKemPublicKey: string;
  browserSignPublicKey: string;
  proofSignature: string;
}

function pairHelloProofTranscript(params: {
  envelopeId: string;
  cliKeyId: string;
  browserKeyId: string;
  cliSignPublicKey: string;
  cliName: string;
  ts: number;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      PROTOCOL_DOMAIN,
      "pair:hello:proof",
      params.envelopeId,
      params.cliKeyId,
      params.browserKeyId,
      params.cliSignPublicKey,
      params.cliName,
      params.ts,
    ]),
  );
}

function pairAckProofTranscript(params: {
  envelopeId: string;
  browserKeyId: string;
  cliKeyId: string;
  browserPrefix: string;
  browserName: string;
  browserKemPublicKey: string;
  browserSignPublicKey: string;
  ts: number;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      PROTOCOL_DOMAIN,
      "pair:ack:proof",
      params.envelopeId,
      params.browserKeyId,
      params.cliKeyId,
      params.browserPrefix,
      params.browserName,
      params.browserKemPublicKey,
      params.browserSignPublicKey,
      params.ts,
    ]),
  );
}

export async function sealPairHelloEnvelope(params: {
  envelopeId?: string;
  cliIdentity: CliIdentity;
  browserKeyId: string;
  pairingSecret: string;
  cliName: string;
  now?: number;
}): Promise<{ envelope: EncryptedEnvelope; responseKey: CryptoKey }> {
  const envelopeId =
    params.envelopeId ?? `env_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const pskBytes = decodeFixedBytes(params.pairingSecret, PAIRING_SECRET_BYTES, "pairing secret");
  const ts = params.now ?? Date.now();

  const { requestKey, responseKey } = await deriveDirectionalKeys({
    ikm: pskBytes,
    suite: PQ_PAIR_SUITE,
    envelopeId,
    initiatorKeyId: params.cliIdentity.keyId,
    responderKeyId: params.browserKeyId,
  });

  const proofMsg = pairHelloProofTranscript({
    envelopeId,
    cliKeyId: params.cliIdentity.keyId,
    browserKeyId: params.browserKeyId,
    cliSignPublicKey: params.cliIdentity.signPublicKey,
    cliName: params.cliName,
    ts,
  });
  const proofSig = ml_dsa87.sign(proofMsg, base64UrlDecode(params.cliIdentity.signSecretKey));

  const inner: SignedPairHelloInner = {
    ts,
    cliName: params.cliName,
    cliSignPublicKey: params.cliIdentity.signPublicKey,
    proofSignature: base64UrlEncode(proofSig),
  };

  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const aad = buildAad({
    suite: PQ_PAIR_SUITE,
    kind: "pair:hello",
    envelopeId,
    senderKeyId: params.cliIdentity.keyId,
    recipientKeyId: params.browserKeyId,
  });

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      requestKey,
      toArrayBuffer(encoder.encode(JSON.stringify(inner))),
    ),
  );

  return {
    envelope: {
      v: E2EE_PROTOCOL_VERSION,
      suite: PQ_PAIR_SUITE,
      kind: "pair:hello",
      envelopeId,
      senderKeyId: params.cliIdentity.keyId,
      iv: base64UrlEncode(iv),
      ciphertext: base64UrlEncode(ciphertext),
    },
    responseKey,
  };
}

export async function openPairHelloEnvelope(params: {
  envelope: EncryptedEnvelope;
  browserIdentity: BrowserIdentity;
  pairingSecret: string;
  now?: number;
  maxClockSkewMs?: number;
}): Promise<{
  cliKeyId: string;
  cliSignPublicKey: string;
  cliName: string;
  ts: number;
  responseKey: CryptoKey;
}> {
  const { envelope } = params;
  if (envelope.kind !== "pair:hello" || envelope.suite !== PQ_PAIR_SUITE) {
    throw new Error("Invalid pair:hello envelope kind or suite");
  }

  const pskBytes = decodeFixedBytes(params.pairingSecret, PAIRING_SECRET_BYTES, "pairing secret");
  const iv = decodeFixedBytes(envelope.iv, AES_GCM_IV_BYTES, "AES-GCM IV");
  const ciphertext = base64UrlDecode(envelope.ciphertext);

  const { requestKey, responseKey } = await deriveDirectionalKeys({
    ikm: pskBytes,
    suite: PQ_PAIR_SUITE,
    envelopeId: envelope.envelopeId,
    initiatorKeyId: envelope.senderKeyId,
    responderKeyId: params.browserIdentity.keyId,
  });

  const aad = buildAad({
    suite: PQ_PAIR_SUITE,
    kind: "pair:hello",
    envelopeId: envelope.envelopeId,
    senderKeyId: envelope.senderKeyId,
    recipientKeyId: params.browserIdentity.keyId,
  });

  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      requestKey,
      toArrayBuffer(ciphertext),
    ),
  );

  const inner = JSON.parse(decoder.decode(plaintext)) as SignedPairHelloInner;
  const ts = assertClockSkew(
    inner.ts,
    params.now ?? Date.now(),
    params.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );

  const computedCliKeyId = await computeCliKeyId(inner.cliSignPublicKey);
  if (computedCliKeyId !== envelope.senderKeyId) {
    throw new Error("CLI sign public key does not match senderKeyId");
  }

  const proofMsg = pairHelloProofTranscript({
    envelopeId: envelope.envelopeId,
    cliKeyId: envelope.senderKeyId,
    browserKeyId: params.browserIdentity.keyId,
    cliSignPublicKey: inner.cliSignPublicKey,
    cliName: inner.cliName,
    ts,
  });
  const sigBytes = decodeFixedBytes(inner.proofSignature, DSA_SIGNATURE_BYTES, "ML-DSA-87 signature");
  const pubBytes = decodeFixedBytes(inner.cliSignPublicKey, DSA_PUBLIC_KEY_BYTES, "ML-DSA-87 public key");
  if (!ml_dsa87.verify(sigBytes, proofMsg, pubBytes)) {
    throw new Error("Invalid ML-DSA-87 proof signature in pair:hello");
  }

  return {
    cliKeyId: envelope.senderKeyId,
    cliSignPublicKey: inner.cliSignPublicKey,
    cliName: inner.cliName,
    ts,
    responseKey,
  };
}

export async function sealPairAckEnvelope(params: {
  envelopeId: string;
  browserIdentity: BrowserIdentity;
  cliKeyId: string;
  browserPrefix: string;
  browserName: string;
  responseKey: CryptoKey;
  now?: number;
}): Promise<EncryptedEnvelope> {
  const ts = params.now ?? Date.now();
  const proofMsg = pairAckProofTranscript({
    envelopeId: params.envelopeId,
    browserKeyId: params.browserIdentity.keyId,
    cliKeyId: params.cliKeyId,
    browserPrefix: params.browserPrefix,
    browserName: params.browserName,
    browserKemPublicKey: params.browserIdentity.kemPublicKey,
    browserSignPublicKey: params.browserIdentity.signPublicKey,
    ts,
  });
  const proofSig = ml_dsa87.sign(proofMsg, base64UrlDecode(params.browserIdentity.signSecretKey));

  const inner: SignedPairAckInner = {
    ts,
    browserPrefix: params.browserPrefix,
    browserName: params.browserName,
    browserKemPublicKey: params.browserIdentity.kemPublicKey,
    browserSignPublicKey: params.browserIdentity.signPublicKey,
    proofSignature: base64UrlEncode(proofSig),
  };

  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const aad = buildAad({
    suite: PQ_PAIR_SUITE,
    kind: "pair:ack",
    envelopeId: params.envelopeId,
    senderKeyId: params.browserIdentity.keyId,
    recipientKeyId: params.cliKeyId,
  });

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      params.responseKey,
      toArrayBuffer(encoder.encode(JSON.stringify(inner))),
    ),
  );

  return {
    v: E2EE_PROTOCOL_VERSION,
    suite: PQ_PAIR_SUITE,
    kind: "pair:ack",
    envelopeId: params.envelopeId,
    senderKeyId: params.browserIdentity.keyId,
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(ciphertext),
  };
}

export async function openPairAckEnvelope(params: {
  envelope: EncryptedEnvelope;
  expectedEnvelopeId: string;
  expectedBrowserKeyId: string;
  expectedBrowserPrefix: string;
  cliKeyId: string;
  responseKey: CryptoKey;
  now?: number;
  maxClockSkewMs?: number;
}): Promise<{
  browserPrefix: string;
  browserName: string;
  browserKeyId: string;
  browserKemPublicKey: string;
  browserSignPublicKey: string;
  ts: number;
}> {
  const { envelope } = params;
  if (envelope.kind !== "pair:ack" || envelope.suite !== PQ_PAIR_SUITE) {
    throw new Error("Invalid pair:ack envelope kind or suite");
  }
  if (envelope.envelopeId !== params.expectedEnvelopeId) {
    throw new Error("pair:ack envelopeId mismatch");
  }
  if (envelope.senderKeyId !== params.expectedBrowserKeyId) {
    throw new Error("pair:ack browser keyId mismatch");
  }

  const iv = decodeFixedBytes(envelope.iv, AES_GCM_IV_BYTES, "AES-GCM IV");
  const ciphertext = base64UrlDecode(envelope.ciphertext);
  const aad = buildAad({
    suite: PQ_PAIR_SUITE,
    kind: "pair:ack",
    envelopeId: envelope.envelopeId,
    senderKeyId: params.expectedBrowserKeyId,
    recipientKeyId: params.cliKeyId,
  });

  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      params.responseKey,
      toArrayBuffer(ciphertext),
    ),
  );

  const inner = JSON.parse(decoder.decode(plaintext)) as SignedPairAckInner;
  const ts = assertClockSkew(
    inner.ts,
    params.now ?? Date.now(),
    params.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );

  if (inner.browserPrefix !== params.expectedBrowserPrefix) {
    throw new Error("pair:ack browser prefix mismatch");
  }

  // Cryptographically verify the browser's full PQ public keys match the out-of-band keyId!
  const computedBrowserKeyId = await computeBrowserKeyId(
    inner.browserKemPublicKey,
    inner.browserSignPublicKey,
  );
  if (computedBrowserKeyId !== params.expectedBrowserKeyId) {
    throw new Error("Browser PQ public keys do not match out-of-band keyId commitment");
  }

  const proofMsg = pairAckProofTranscript({
    envelopeId: envelope.envelopeId,
    browserKeyId: params.expectedBrowserKeyId,
    cliKeyId: params.cliKeyId,
    browserPrefix: inner.browserPrefix,
    browserName: inner.browserName,
    browserKemPublicKey: inner.browserKemPublicKey,
    browserSignPublicKey: inner.browserSignPublicKey,
    ts,
  });
  const sigBytes = decodeFixedBytes(inner.proofSignature, DSA_SIGNATURE_BYTES, "ML-DSA-87 signature");
  const pubBytes = decodeFixedBytes(
    inner.browserSignPublicKey,
    DSA_PUBLIC_KEY_BYTES,
    "ML-DSA-87 public key",
  );
  if (!ml_dsa87.verify(sigBytes, proofMsg, pubBytes)) {
    throw new Error("Invalid ML-DSA-87 proof signature in pair:ack");
  }

  return {
    browserPrefix: inner.browserPrefix,
    browserName: inner.browserName,
    browserKeyId: computedBrowserKeyId,
    browserKemPublicKey: inner.browserKemPublicKey,
    browserSignPublicKey: inner.browserSignPublicKey,
    ts,
  };
}

// -----------------------------------------------------------------------------
// 2. Post-Quantum Hybrid RPC Envelopes (ML-KEM-1024+P-384 + ML-DSA-87 + AES-256-GCM)
// -----------------------------------------------------------------------------

export interface SealedRpcRequestResult {
  envelope: EncryptedEnvelope;
  responseKey: CryptoKey;
  kemCiphertextHashB64u: string;
}

export async function sealRpcRequestEnvelope<T>(params: {
  envelopeId?: string;
  cliIdentity: CliIdentity;
  browserKeyId: string;
  browserKemPublicKey: string;
  senderDeviceId?: string;
  recipientDeviceId?: string;
  senderCert?: string;
  payload: T;
  now?: number;
}): Promise<SealedRpcRequestResult> {
  const envelopeId =
    params.envelopeId ?? `env_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

  const browserKemPubBytes = decodeFixedBytes(
    params.browserKemPublicKey,
    KEM_PUBLIC_KEY_BYTES,
    "ML-KEM-1024+P-384 public key",
  );
  const { cipherText: kemCiphertextBytes, sharedSecret } =
    ml_kem1024_p384.encapsulate(browserKemPubBytes);
  const kemCiphertextHashB64u = base64UrlEncode(await sha384(kemCiphertextBytes));

  const { requestKey, responseKey } = await deriveDirectionalKeys({
    ikm: sharedSecret,
    suite: PQ_RPC_SUITE,
    envelopeId,
    initiatorKeyId: params.cliIdentity.keyId,
    responderKeyId: params.browserKeyId,
    initiatorDeviceId: params.senderDeviceId,
    responderDeviceId: params.recipientDeviceId,
    bindingBytes: kemCiphertextBytes,
  });

  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const aad = buildAad({
    suite: PQ_RPC_SUITE,
    kind: "rpc:request",
    envelopeId,
    senderKeyId: params.cliIdentity.keyId,
    recipientKeyId: params.browserKeyId,
    senderDeviceId: params.senderDeviceId,
    recipientDeviceId: params.recipientDeviceId,
    kemCiphertextHashB64u,
  });

  const inner: TimestampedInner<T> = {
    ts: params.now ?? Date.now(),
    payload: params.payload,
  };
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      requestKey,
      toArrayBuffer(encoder.encode(JSON.stringify(inner))),
    ),
  );

  // Encrypt-then-Sign with ML-DSA-87 so unauthenticated frames are rejected before decapsulation.
  const signature = ml_dsa87.sign(
    buildSignatureInput(aad, iv, ciphertext),
    base64UrlDecode(params.cliIdentity.signSecretKey),
  );

  return {
    envelope: {
      v: E2EE_PROTOCOL_VERSION,
      suite: PQ_RPC_SUITE,
      kind: "rpc:request",
      envelopeId,
      senderKeyId: params.cliIdentity.keyId,
      ...(params.senderDeviceId ? { senderDeviceId: params.senderDeviceId } : {}),
      ...(params.recipientDeviceId ? { recipientDeviceId: params.recipientDeviceId } : {}),
      ...(params.senderCert ? { senderCert: params.senderCert } : {}),
      kemCiphertext: base64UrlEncode(kemCiphertextBytes),
      iv: base64UrlEncode(iv),
      ciphertext: base64UrlEncode(ciphertext),
      signature: base64UrlEncode(signature),
    },
    responseKey,
    kemCiphertextHashB64u,
  };
}

export async function openRpcRequestEnvelope<T>(params: {
  envelope: EncryptedEnvelope;
  browserIdentity: BrowserIdentity;
  cliSignPublicKey: string;
  expectedSenderKeyId: string;
  expectedSenderDeviceId?: string;
  expectedRecipientDeviceId?: string;
  now?: number;
  maxClockSkewMs?: number;
}): Promise<{
  payload: T;
  ts: number;
  responseKey: CryptoKey;
  kemCiphertextHashB64u: string;
}> {
  const { envelope } = params;
  if (envelope.kind !== "rpc:request" || envelope.suite !== PQ_RPC_SUITE) {
    throw new Error("Invalid rpc:request envelope kind or suite");
  }
  if (envelope.senderKeyId !== params.expectedSenderKeyId) {
    throw new Error("rpc:request senderKeyId mismatch");
  }
  if (
    params.expectedSenderDeviceId !== undefined &&
    envelope.senderDeviceId !== params.expectedSenderDeviceId
  ) {
    throw new Error("rpc:request senderDeviceId mismatch");
  }
  if (
    params.expectedRecipientDeviceId !== undefined &&
    envelope.recipientDeviceId !== params.expectedRecipientDeviceId
  ) {
    throw new Error("rpc:request recipientDeviceId mismatch");
  }
  if (!envelope.kemCiphertext || !envelope.signature) {
    throw new Error("rpc:request missing kemCiphertext or signature");
  }

  const kemCiphertextBytes = decodeFixedBytes(
    envelope.kemCiphertext,
    KEM_CIPHERTEXT_BYTES,
    "ML-KEM-1024+P-384 ciphertext",
  );
  const kemCiphertextHashB64u = base64UrlEncode(await sha384(kemCiphertextBytes));
  const iv = decodeFixedBytes(envelope.iv, AES_GCM_IV_BYTES, "AES-GCM IV");
  const ciphertext = base64UrlDecode(envelope.ciphertext);
  const sigBytes = decodeFixedBytes(envelope.signature, DSA_SIGNATURE_BYTES, "ML-DSA-87 signature");
  const cliSignPubBytes = decodeFixedBytes(
    params.cliSignPublicKey,
    DSA_PUBLIC_KEY_BYTES,
    "ML-DSA-87 public key",
  );

  const aad = buildAad({
    suite: PQ_RPC_SUITE,
    kind: "rpc:request",
    envelopeId: envelope.envelopeId,
    senderKeyId: envelope.senderKeyId,
    recipientKeyId: params.browserIdentity.keyId,
    senderDeviceId: envelope.senderDeviceId,
    recipientDeviceId: envelope.recipientDeviceId,
    kemCiphertextHashB64u,
  });

  // Verify ML-DSA-87 signature BEFORE decapsulation/decryption.
  if (!ml_dsa87.verify(sigBytes, buildSignatureInput(aad, iv, ciphertext), cliSignPubBytes)) {
    throw new Error("Invalid ML-DSA-87 signature on rpc:request");
  }

  const sharedSecret = ml_kem1024_p384.decapsulate(
    kemCiphertextBytes,
    base64UrlDecode(params.browserIdentity.kemSecretKey),
  );

  const { requestKey, responseKey } = await deriveDirectionalKeys({
    ikm: sharedSecret,
    suite: PQ_RPC_SUITE,
    envelopeId: envelope.envelopeId,
    initiatorKeyId: envelope.senderKeyId,
    responderKeyId: params.browserIdentity.keyId,
    initiatorDeviceId: envelope.senderDeviceId,
    responderDeviceId: envelope.recipientDeviceId,
    bindingBytes: kemCiphertextBytes,
  });

  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      requestKey,
      toArrayBuffer(ciphertext),
    ),
  );

  const parsed = JSON.parse(decoder.decode(plaintext)) as TimestampedInner<T>;
  const ts = assertClockSkew(
    parsed.ts,
    params.now ?? Date.now(),
    params.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );

  return {
    payload: parsed.payload,
    ts,
    responseKey,
    kemCiphertextHashB64u,
  };
}

export async function sealRpcResponseEnvelope<T>(params: {
  envelopeId: string;
  browserIdentity: BrowserIdentity;
  cliKeyId: string;
  senderDeviceId?: string;
  recipientDeviceId?: string;
  kemCiphertextHashB64u: string;
  responseKey: CryptoKey;
  payload: T;
  now?: number;
}): Promise<EncryptedEnvelope> {
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);

  const aad = buildAad({
    suite: PQ_RPC_SUITE,
    kind: "rpc:response",
    envelopeId: params.envelopeId,
    senderKeyId: params.browserIdentity.keyId,
    recipientKeyId: params.cliKeyId,
    senderDeviceId: params.senderDeviceId,
    recipientDeviceId: params.recipientDeviceId,
    kemCiphertextHashB64u: params.kemCiphertextHashB64u,
  });

  const inner: TimestampedInner<T> = {
    ts: params.now ?? Date.now(),
    payload: params.payload,
  };
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      params.responseKey,
      toArrayBuffer(encoder.encode(JSON.stringify(inner))),
    ),
  );

  const signature = ml_dsa87.sign(
    buildSignatureInput(aad, iv, ciphertext),
    base64UrlDecode(params.browserIdentity.signSecretKey),
  );

  return {
    v: E2EE_PROTOCOL_VERSION,
    suite: PQ_RPC_SUITE,
    kind: "rpc:response",
    envelopeId: params.envelopeId,
    senderKeyId: params.browserIdentity.keyId,
    ...(params.senderDeviceId ? { senderDeviceId: params.senderDeviceId } : {}),
    ...(params.recipientDeviceId ? { recipientDeviceId: params.recipientDeviceId } : {}),
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(ciphertext),
    signature: base64UrlEncode(signature),
  };
}

export async function openRpcResponseEnvelope<T>(params: {
  envelope: EncryptedEnvelope;
  expectedEnvelopeId: string;
  expectedBrowserKeyId: string;
  browserSignPublicKey: string;
  cliKeyId: string;
  expectedSenderDeviceId?: string;
  expectedRecipientDeviceId?: string;
  kemCiphertextHashB64u: string;
  responseKey: CryptoKey;
  now?: number;
  maxClockSkewMs?: number;
}): Promise<{ payload: T; ts: number }> {
  const { envelope } = params;
  if (envelope.kind !== "rpc:response" || envelope.suite !== PQ_RPC_SUITE) {
    throw new Error("Invalid rpc:response envelope kind or suite");
  }
  if (envelope.envelopeId !== params.expectedEnvelopeId) {
    throw new Error("rpc:response envelopeId mismatch");
  }
  if (envelope.senderKeyId !== params.expectedBrowserKeyId) {
    throw new Error("rpc:response senderKeyId mismatch");
  }
  if (
    params.expectedSenderDeviceId !== undefined &&
    envelope.senderDeviceId !== params.expectedSenderDeviceId
  ) {
    throw new Error("rpc:response senderDeviceId mismatch");
  }
  if (
    params.expectedRecipientDeviceId !== undefined &&
    envelope.recipientDeviceId !== params.expectedRecipientDeviceId
  ) {
    throw new Error("rpc:response recipientDeviceId mismatch");
  }
  if (!envelope.signature) {
    throw new Error("rpc:response missing ML-DSA-87 signature");
  }

  const iv = decodeFixedBytes(envelope.iv, AES_GCM_IV_BYTES, "AES-GCM IV");
  const ciphertext = base64UrlDecode(envelope.ciphertext);
  const sigBytes = decodeFixedBytes(envelope.signature, DSA_SIGNATURE_BYTES, "ML-DSA-87 signature");
  const browserSignPubBytes = decodeFixedBytes(
    params.browserSignPublicKey,
    DSA_PUBLIC_KEY_BYTES,
    "ML-DSA-87 public key",
  );

  const aad = buildAad({
    suite: PQ_RPC_SUITE,
    kind: "rpc:response",
    envelopeId: envelope.envelopeId,
    senderKeyId: params.expectedBrowserKeyId,
    recipientKeyId: params.cliKeyId,
    senderDeviceId: envelope.senderDeviceId,
    recipientDeviceId: envelope.recipientDeviceId,
    kemCiphertextHashB64u: params.kemCiphertextHashB64u,
  });

  if (!ml_dsa87.verify(sigBytes, buildSignatureInput(aad, iv, ciphertext), browserSignPubBytes)) {
    throw new Error("Invalid ML-DSA-87 signature on rpc:response");
  }

  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      params.responseKey,
      toArrayBuffer(ciphertext),
    ),
  );

  const parsed = JSON.parse(decoder.decode(plaintext)) as TimestampedInner<T>;
  const ts = assertClockSkew(
    parsed.ts,
    params.now ?? Date.now(),
    params.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );

  return { payload: parsed.payload, ts };
}
