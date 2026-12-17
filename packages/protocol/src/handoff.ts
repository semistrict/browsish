import { z } from "zod";
import { base64UrlDecode, base64UrlEncode } from "./e2ee";

/**
 * End-to-end encrypted session handoff protocol (Loopin -> Browsish, v1).
 *
 * - Key Agreement: Ephemeral-Static ECDH on NIST P-256 (65-byte uncompressed SEC1 points)
 * - Key Derivation: HKDF-SHA-256 over the 32-byte raw ECDH X-coordinate
 * - Authenticated Encryption: AES-256-GCM (12-byte nonce, 16-byte tag, AAD bound to keyId + ephPub)
 *
 * The Cloudflare Worker only authenticates the Bouncer user and forwards the opaque envelope;
 * only the user's running `browsish-server` container holds the ephemeral P-256 private key.
 */

export const HANDOFF_PROTOCOL_VERSION = 1 as const;
export const HANDOFF_CRYPTO_SUITE = "ECDH-P256+HKDF-SHA256+AES-256-GCM" as const;
export const DEFAULT_BROWSISH_URL = "https://browsish.semistrict.com" as const;

const KID_PREFIX = "browsish-handoff-v1:kid:";
const SALT_PREFIX = "browsish-handoff-v1:salt:";
const INFO_LABEL = "browsish-handoff-v1:aes-256-gcm";
const AAD_PREFIX = "browsish-handoff-v1:aad:";

const P256_UNCOMPRESSED_PUBKEY_BYTES = 65;
const HANDOFF_KEY_ID_BYTES = 16;
const AES_GCM_IV_BYTES = 12;
const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// -----------------------------------------------------------------------------
// Schemas
// -----------------------------------------------------------------------------

export const HandoffPubkeyResponseSchema = z.object({
  v: z.literal(HANDOFF_PROTOCOL_VERSION),
  suite: z.literal(HANDOFF_CRYPTO_SUITE),
  keyId: z.string().min(16).max(64),
  publicKey: z.string().min(80).max(128),
});

export type HandoffPubkeyResponse = z.infer<typeof HandoffPubkeyResponseSchema>;

export const HandoffEnvelopeSchema = z.object({
  v: z.literal(HANDOFF_PROTOCOL_VERSION),
  suite: z.literal(HANDOFF_CRYPTO_SUITE),
  keyId: z.string().min(16).max(64),
  ephemeralPublicKey: z.string().min(80).max(128),
  iv: z.string().min(14).max(32),
  ciphertext: z.string().min(20),
});

export type HandoffEnvelope = z.infer<typeof HandoffEnvelopeSchema>;

export const SessionHandoffSameSiteSchema = z.enum([
  "no_restriction",
  "lax",
  "strict",
  "unspecified",
]);

export type SessionHandoffSameSite = z.infer<typeof SessionHandoffSameSiteSchema>;

export const SessionHandoffCookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string().min(1),
  hostOnly: z.boolean(),
  path: z.string().min(1),
  secure: z.boolean(),
  httpOnly: z.boolean(),
  sameSite: SessionHandoffSameSiteSchema,
  session: z.boolean(),
  expirationDate: z.number().finite().optional(),
  partitionTopLevelSite: z.string().min(1).optional(),
  partitionHasCrossSiteAncestor: z.boolean().optional(),
});

export type SessionHandoffCookie = z.infer<typeof SessionHandoffCookieSchema>;

export const KeyPathSchema = z.union([z.string(), z.array(z.string())]);

export const SessionHandoffIdbIndexSchema = z.object({
  name: z.string(),
  keyPath: KeyPathSchema,
  unique: z.boolean(),
  multiEntry: z.boolean(),
});

export type SessionHandoffIdbIndex = z.infer<typeof SessionHandoffIdbIndexSchema>;

export type EncodedStructuredValue =
  | null
  | boolean
  | number
  | string
  | EncodedStructuredValue[]
  | { [key: string]: EncodedStructuredValue };

export const SessionHandoffIdbRecordSchema = z.object({
  key: z.unknown() as z.ZodType<EncodedStructuredValue>,
  value: z.unknown() as z.ZodType<EncodedStructuredValue>,
});

export type SessionHandoffIdbRecord = z.infer<typeof SessionHandoffIdbRecordSchema>;

export const SessionHandoffIdbStoreSchema = z.object({
  name: z.string(),
  keyPath: KeyPathSchema.nullable(),
  autoIncrement: z.boolean(),
  indexes: z.array(SessionHandoffIdbIndexSchema),
  records: z.array(SessionHandoffIdbRecordSchema),
});

export type SessionHandoffIdbStore = z.infer<typeof SessionHandoffIdbStoreSchema>;

export const SessionHandoffIdbDatabaseSchema = z.object({
  name: z.string(),
  version: z.number().int().positive(),
  stores: z.array(SessionHandoffIdbStoreSchema),
});

export type SessionHandoffIdbDatabase = z.infer<typeof SessionHandoffIdbDatabaseSchema>;

export const SessionHandoffPayloadSchema = z.object({
  v: z.literal(HANDOFF_PROTOCOL_VERSION),
  ts: z.number().finite(),
  url: z.string().url().refine((u) => /^https?:\/\//i.test(u), "URL must be http or https"),
  origin: z.string().url().refine((u) => /^https?:\/\//i.test(u), "Origin must be http or https"),
  title: z.string().optional(),
  cookies: z.array(SessionHandoffCookieSchema),
  localStorage: z.array(z.tuple([z.string(), z.string()])),
  sessionStorage: z.array(z.tuple([z.string(), z.string()])),
  indexedDb: z.array(SessionHandoffIdbDatabaseSchema),
  warnings: z.array(z.string()).optional(),
});

export type SessionHandoffPayload = z.infer<typeof SessionHandoffPayloadSchema>;

export const HandoffSessionResponseSchema = z.object({
  ok: z.literal(true),
  tabId: z.number().int().nonnegative(),
  url: z.string(),
  openUrl: z.string().url(),
  seeded: z.object({
    cookies: z.number().int().nonnegative(),
    localStorage: z.number().int().nonnegative(),
    sessionStorage: z.number().int().nonnegative(),
    indexedDbDatabases: z.number().int().nonnegative(),
  }),
});

export type HandoffSessionResponse = z.infer<typeof HandoffSessionResponseSchema>;

// -----------------------------------------------------------------------------
// Byte & Crypto Helpers
// -----------------------------------------------------------------------------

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

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes)));
}

function assertUncompressedP256Point(bytes: Uint8Array, label: string): void {
  if (bytes.length !== P256_UNCOMPRESSED_PUBKEY_BYTES || bytes[0] !== 0x04) {
    throw new Error(`Expected 65-byte uncompressed P-256 ${label}`);
  }
}

export async function computeHandoffKeyId(publicKeyBytes: Uint8Array): Promise<string> {
  assertUncompressedP256Point(publicKeyBytes, "public key");
  const digest = await sha256(concatBytes(encoder.encode(KID_PREFIX), publicKeyBytes));
  return base64UrlEncode(digest.subarray(0, HANDOFF_KEY_ID_BYTES));
}

export interface HandoffKeyPair {
  keyId: string;
  publicKey: string;
  publicKeyBytes: Uint8Array;
  privateKey: CryptoKey;
}

export async function generateHandoffKeyPair(): Promise<HandoffKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicKeyBytes = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const keyId = await computeHandoffKeyId(publicKeyBytes);
  return {
    keyId,
    publicKey: base64UrlEncode(publicKeyBytes),
    publicKeyBytes,
    privateKey: pair.privateKey,
  };
}

async function deriveHandoffAesKey(params: {
  sharedSecret: Uint8Array;
  ephemeralPublicKeyBytes: Uint8Array;
  serverPublicKeyBytes: Uint8Array;
  iv: Uint8Array;
}): Promise<CryptoKey> {
  const salt = await sha256(
    concatBytes(
      encoder.encode(SALT_PREFIX),
      params.ephemeralPublicKeyBytes,
      params.serverPublicKeyBytes,
      params.iv,
    ),
  );
  const hkdfBase = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(params.sharedSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(encoder.encode(INFO_LABEL)),
    },
    hkdfBase,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function buildHandoffAad(keyId: string, ephemeralPublicKeyB64u: string): Uint8Array {
  return encoder.encode(`${AAD_PREFIX}${keyId}:${ephemeralPublicKeyB64u}`);
}

/**
 * Encrypts a `SessionHandoffPayload` for a Browsish container's ephemeral P-256 public key.
 * Verifies that `serverKeyId` matches `SHA-256("browsish-handoff-v1:kid:" || serverPublicKey)`.
 */
export async function sealSessionHandoffEnvelope(params: {
  payload: SessionHandoffPayload;
  serverKeyId: string;
  serverPublicKey: string;
}): Promise<HandoffEnvelope> {
  const serverPubBytes = base64UrlDecode(params.serverPublicKey);
  assertUncompressedP256Point(serverPubBytes, "server public key");
  const expectedKeyId = await computeHandoffKeyId(serverPubBytes);
  if (expectedKeyId !== params.serverKeyId) {
    throw new Error("Server handoff keyId does not match server public key");
  }

  const serverPubKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(serverPubBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const ephPubBytes = new Uint8Array(
    (await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer,
  );
  const ephemeralPublicKey = base64UrlEncode(ephPubBytes);

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: serverPubKey } as Parameters<SubtleCrypto["deriveBits"]>[0],
      ephemeral.privateKey,
      256,
    ),
  );

  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);

  const aesKey = await deriveHandoffAesKey({
    sharedSecret,
    ephemeralPublicKeyBytes: ephPubBytes,
    serverPublicKeyBytes: serverPubBytes,
    iv,
  });

  const aad = buildHandoffAad(params.serverKeyId, ephemeralPublicKey);
  const plaintext = encoder.encode(JSON.stringify(params.payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      aesKey,
      toArrayBuffer(plaintext),
    ),
  );

  return {
    v: HANDOFF_PROTOCOL_VERSION,
    suite: HANDOFF_CRYPTO_SUITE,
    keyId: params.serverKeyId,
    ephemeralPublicKey,
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(ciphertext),
  };
}

/** Decrypts and validates a `HandoffEnvelope` using the container's P-256 private key. */
export async function openSessionHandoffEnvelope(params: {
  envelope: HandoffEnvelope;
  serverKeyId: string;
  serverPublicKeyBytes: Uint8Array;
  serverPrivateKey: CryptoKey;
  now?: number;
  maxClockSkewMs?: number;
}): Promise<SessionHandoffPayload> {
  const { envelope } = params;
  if (envelope.v !== HANDOFF_PROTOCOL_VERSION || envelope.suite !== HANDOFF_CRYPTO_SUITE) {
    throw new Error("Unsupported handoff envelope version or suite");
  }
  if (envelope.keyId !== params.serverKeyId) {
    throw new Error("KEY_MISMATCH");
  }

  const ephPubBytes = base64UrlDecode(envelope.ephemeralPublicKey);
  assertUncompressedP256Point(ephPubBytes, "ephemeral public key");
  assertUncompressedP256Point(params.serverPublicKeyBytes, "server public key");

  const iv = base64UrlDecode(envelope.iv);
  if (iv.length !== AES_GCM_IV_BYTES) {
    throw new Error(`Expected ${AES_GCM_IV_BYTES}-byte AES-GCM IV, got ${iv.length}`);
  }
  const ciphertext = base64UrlDecode(envelope.ciphertext);
  if (ciphertext.length < 16) {
    throw new Error("Ciphertext too short");
  }

  const ephPubKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(ephPubBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: ephPubKey } as Parameters<SubtleCrypto["deriveBits"]>[0],
      params.serverPrivateKey,
      256,
    ),
  );

  const aesKey = await deriveHandoffAesKey({
    sharedSecret,
    ephemeralPublicKeyBytes: ephPubBytes,
    serverPublicKeyBytes: params.serverPublicKeyBytes,
    iv,
  });

  const aad = buildHandoffAad(envelope.keyId, envelope.ephemeralPublicKey);
  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      aesKey,
      toArrayBuffer(ciphertext),
    ),
  );

  const payload = SessionHandoffPayloadSchema.parse(JSON.parse(decoder.decode(plaintext)));
  const now = params.now ?? Date.now();
  const maxSkew = params.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  if (Math.abs(now - payload.ts) > maxSkew) {
    throw new Error("Handoff payload timestamp outside allowed clock skew");
  }
  return payload;
}

// -----------------------------------------------------------------------------
// Tagged Structured-Clone Codec (for IndexedDB keys & values)
// -----------------------------------------------------------------------------

const TAG_KEY = "$__t";

function stdBase64Encode(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}

function stdBase64Decode(input: string): Uint8Array {
  const binary = atob(input);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

const TYPED_ARRAY_CTORS = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
} as const;

type TypedArrayCtorName = keyof typeof TYPED_ARRAY_CTORS;

/**
 * Encodes an IndexedDB structured-cloneable JS value into JSON-safe `EncodedStructuredValue`.
 * Uses the reserved `"$__t"` tag matching Browsish's native importer.
 */
export async function encodeStructuredValue(
  value: unknown,
  options: { warnings?: string[]; path?: string } = {},
): Promise<EncodedStructuredValue> {
  const path = options.path ?? "value";
  if (value === null) return null;
  if (value === undefined) return { [TAG_KEY]: "undef" };
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG_KEY]: "num", v: "NaN" };
    if (value === Infinity) return { [TAG_KEY]: "num", v: "Inf" };
    if (value === -Infinity) return { [TAG_KEY]: "num", v: "-Inf" };
    if (Object.is(value, -0)) return { [TAG_KEY]: "num", v: "-0" };
    return value;
  }
  if (typeof value === "bigint") {
    return { [TAG_KEY]: "bigint", v: value.toString() };
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return { [TAG_KEY]: "date", v: Number.isNaN(ms) ? null : ms };
  }
  if (value instanceof RegExp) {
    return { [TAG_KEY]: "regexp", s: value.source, f: value.flags };
  }
  if (value instanceof ArrayBuffer) {
    return { [TAG_KEY]: "ab", b64: stdBase64Encode(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    const ctor = value.constructor.name;
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { [TAG_KEY]: "ta", ctor, b64: stdBase64Encode(bytes) };
  }
  if (typeof File !== "undefined" && value instanceof File) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    return {
      [TAG_KEY]: "file",
      name: value.name,
      type: value.type,
      lastModified: value.lastModified,
      b64: stdBase64Encode(bytes),
    };
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    return { [TAG_KEY]: "blob", type: value.type, b64: stdBase64Encode(bytes) };
  }
  if (value instanceof Map) {
    const entries: EncodedStructuredValue[] = [];
    for (const [k, v] of value.entries()) {
      entries.push([
        await encodeStructuredValue(k, options),
        await encodeStructuredValue(v, options),
      ]);
    }
    return { [TAG_KEY]: "map", entries };
  }
  if (value instanceof Set) {
    const values: EncodedStructuredValue[] = [];
    for (const item of value.values()) {
      values.push(await encodeStructuredValue(item, options));
    }
    return { [TAG_KEY]: "set", values };
  }
  if (value instanceof Error) {
    return {
      [TAG_KEY]: "error",
      name: value.name,
      message: value.message,
      ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
    };
  }
  if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) {
    options.warnings?.push(`Skipped non-transferable CryptoKey at ${path}`);
    return { [TAG_KEY]: "undef" };
  }
  if (Array.isArray(value)) {
    const arr: EncodedStructuredValue[] = [];
    for (let i = 0; i < value.length; i++) {
      arr.push(await encodeStructuredValue(value[i], { ...options, path: `${path}[${i}]` }));
    }
    return arr;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (Object.prototype.hasOwnProperty.call(record, TAG_KEY)) {
      const entries: EncodedStructuredValue[] = [];
      for (const k of keys) {
        entries.push([k, await encodeStructuredValue(record[k], { ...options, path: `${path}.${k}` })]);
      }
      return { [TAG_KEY]: "obj", entries };
    }
    const out: Record<string, EncodedStructuredValue> = {};
    for (const k of keys) {
      out[k] = await encodeStructuredValue(record[k], { ...options, path: `${path}.${k}` });
    }
    return out;
  }

  options.warnings?.push(`Skipped unsupported value (${typeof value}) at ${path}`);
  return { [TAG_KEY]: "undef" };
}

/** Decodes an `EncodedStructuredValue` back into native JS structured-clone types. */
export function decodeStructuredValue(encoded: EncodedStructuredValue): unknown {
  if (encoded === null || typeof encoded !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(decodeStructuredValue);

  if (Object.prototype.hasOwnProperty.call(encoded, TAG_KEY)) {
    const tag = encoded[TAG_KEY];
    switch (tag) {
      case "undef":
        return undefined;
      case "num": {
        const v = encoded.v;
        if (v === "NaN") return NaN;
        if (v === "Inf") return Infinity;
        if (v === "-Inf") return -Infinity;
        if (v === "-0") return -0;
        return Number(v);
      }
      case "bigint":
        return BigInt(String(encoded.v));
      case "date":
        return new Date(encoded.v === null ? NaN : Number(encoded.v));
      case "regexp":
        return new RegExp(String(encoded.s), String(encoded.f ?? ""));
      case "ab": {
        const bytes = stdBase64Decode(String(encoded.b64));
        return toArrayBuffer(bytes);
      }
      case "ta": {
        const bytes = stdBase64Decode(String(encoded.b64));
        const buf = toArrayBuffer(bytes);
        const ctorName = String(encoded.ctor);
        if (ctorName === "DataView") return new DataView(buf);
        const Ctor = TYPED_ARRAY_CTORS[ctorName as TypedArrayCtorName];
        if (!Ctor) return new Uint8Array(buf);
        return new Ctor(buf);
      }
      case "blob": {
        const bytes = stdBase64Decode(String(encoded.b64));
        return new Blob([toArrayBuffer(bytes)], { type: String(encoded.type ?? "") });
      }
      case "file": {
        const bytes = stdBase64Decode(String(encoded.b64));
        return new File([toArrayBuffer(bytes)], String(encoded.name ?? "file"), {
          type: String(encoded.type ?? ""),
          lastModified: typeof encoded.lastModified === "number" ? encoded.lastModified : Date.now(),
        });
      }
      case "map": {
        const map = new Map();
        const entries = Array.isArray(encoded.entries) ? encoded.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2) {
            map.set(
              decodeStructuredValue(pair[0] as EncodedStructuredValue),
              decodeStructuredValue(pair[1] as EncodedStructuredValue),
            );
          }
        }
        return map;
      }
      case "set": {
        const set = new Set();
        const values = Array.isArray(encoded.values) ? encoded.values : [];
        for (const item of values) {
          set.add(decodeStructuredValue(item as EncodedStructuredValue));
        }
        return set;
      }
      case "error": {
        const err = new Error(String(encoded.message ?? ""));
        if (typeof encoded.name === "string") err.name = encoded.name;
        if (typeof encoded.stack === "string") err.stack = encoded.stack;
        return err;
      }
      case "obj": {
        const out: Record<string, unknown> = {};
        const entries = Array.isArray(encoded.entries) ? encoded.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2) {
            out[String(pair[0])] = decodeStructuredValue(pair[1] as EncodedStructuredValue);
          }
        }
        return out;
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(encoded)) {
    out[k] = decodeStructuredValue(v);
  }
  return out;
}

// -----------------------------------------------------------------------------
// Cookie Origin Match-Pattern Helper (eTLD+1)
// -----------------------------------------------------------------------------

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "net.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "co.jp",
  "or.jp",
  "ne.jp",
  "ac.jp",
  "go.jp",
  "com.br",
  "net.br",
  "org.br",
  "gov.br",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "co.nz",
  "org.nz",
  "net.nz",
  "co.kr",
  "or.kr",
  "co.in",
  "org.in",
  "net.in",
  "gov.in",
  "com.mx",
  "org.mx",
  "com.sg",
  "com.hk",
  "com.tw",
  "co.za",
  "co.il",
  "com.tr",
  "com.ar",
  "com.pl",
  "com.es",
  "co.id",
  "com.my",
  "com.ph",
  "com.vn",
  "com.ua",
  "appspot.com",
  "cloudfront.net",
  "github.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "fly.dev",
  "onrender.com",
  "web.app",
  "firebaseapp.com",
]);

function isIpOrLocalhost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  return false;
}

/**
 * Computes the minimal Chrome match pattern covering both host-only and parent-domain cookies
 * (both `http:` and `https:` so non-`Secure` cookies aren't silently dropped by Chromium's
 * `GetURLFromCanonicalCookie` check).
 */
export function buildCookieOriginPattern(rawUrl: string): {
  origin: string;
  pattern: string;
  siteDomain: string;
} {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// pages can be opened in Browsish.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (isIpOrLocalhost(hostname) || !hostname.includes(".")) {
    return {
      origin: parsed.origin,
      pattern: `*://${hostname}/*`,
      siteDomain: hostname,
    };
  }
  const parts = hostname.split(".");
  let siteDomain: string;
  if (parts.length >= 3 && MULTI_PART_PUBLIC_SUFFIXES.has(parts.slice(-2).join("."))) {
    siteDomain = parts.slice(-3).join(".");
  } else {
    siteDomain = parts.slice(-2).join(".");
  }
  return {
    origin: parsed.origin,
    pattern: `*://*.${siteDomain}/*`,
    siteDomain,
  };
}
