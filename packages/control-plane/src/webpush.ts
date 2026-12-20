// Zero-dependency RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push sender
// implemented purely with WebCrypto for Cloudflare Workers & iOS Safari Web Push.

export interface VapidKeys {
  publicKeyB64: string; // 65-byte uncompressed P-256 point, base64url
  privateJwk: JsonWebKey;
}

export type StoredPushSubscription = {
  endpoint: string;
  p256dh: string; // base64url 65-byte uncompressed P-256 point
  auth: string; // base64url 16-byte auth secret
};

export interface PushPayload {
  id?: string;
  title: string;
  body: string;
  origin?: string;
  url?: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

function asBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    asBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, asBuffer(data));
  return new Uint8Array(sig);
}

export async function generateVapidKeyPair(): Promise<VapidKeys> {
  const kp = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer,
  );
  const privateJwk = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as JsonWebKey;
  return {
    publicKeyB64: toBase64Url(rawPub),
    privateJwk,
  };
}

async function signVapidJwt(
  audience: string,
  subject: string,
  vapid: VapidKeys,
): Promise<string> {
  const header = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const privKey = await crypto.subtle.importKey(
    "jwk",
    vapid.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const rawSig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${toBase64Url(rawSig)}`;
}

async function encryptRfc8291(
  plaintext: Uint8Array,
  uaPublicBytes: Uint8Array,
  authSecret: Uint8Array,
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const asKeyPair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const asPublicBytes = new Uint8Array(
    (await crypto.subtle.exportKey("raw", asKeyPair.publicKey)) as ArrayBuffer,
  );
  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    asBuffer(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey } as Parameters<SubtleCrypto["deriveBits"]>[0],
      asKeyPair.privateKey,
      256,
    ),
  );

  // RFC 8291 Section 3.3: combine ECDH secret with auth secret
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concat(
    new TextEncoder().encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
    new Uint8Array([0x01]),
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  // RFC 8188 Section 2.2 / 2.3: derive CEK (16 bytes) and NONCE (12 bytes)
  const prk = await hmacSha256(salt, ikm);
  const cekFull = await hmacSha256(
    prk,
    concat(new TextEncoder().encode("Content-Encoding: aes128gcm\0"), new Uint8Array([0x01])),
  );
  const cek = cekFull.subarray(0, 16);

  const nonceFull = await hmacSha256(
    prk,
    concat(new TextEncoder().encode("Content-Encoding: nonce\0"), new Uint8Array([0x01])),
  );
  const nonce = nonceFull.subarray(0, 12);

  const aesKey = await crypto.subtle.importKey(
    "raw",
    asBuffer(cek),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  // Single final record delimiter 0x02
  const paddedPlaintext = concat(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: asBuffer(nonce), tagLength: 128 },
      aesKey,
      asBuffer(paddedPlaintext),
    ),
  );

  // Header: salt (16) || rs=4096 (4 BE) || idlen=65 (1) || as_public (65)
  const rsAndLen = new Uint8Array(5);
  new DataView(rsAndLen.buffer).setUint32(0, 4096, false);
  rsAndLen[4] = asPublicBytes.byteLength;

  return concat(salt, rsAndLen, asPublicBytes, ciphertext);
}

function isDisallowedPushHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // Reject IPv4 literals in private, loopback, link-local, unspecified, or CGNAT ranges
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  // Reject IPv6 literals (loopback, ULA, link-local, or any raw IPv6 endpoint)
  if (host.includes(":")) {
    return true;
  }
  return false;
}

export function validatePushSubscription(raw: {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown };
}): { ok: true; subscription: StoredPushSubscription } | { ok: false; error: string } {
  if (
    typeof raw.endpoint !== "string" ||
    typeof raw.keys?.p256dh !== "string" ||
    typeof raw.keys?.auth !== "string"
  ) {
    return { ok: false, error: "invalid PushSubscription" };
  }
  if (raw.endpoint.length === 0 || raw.endpoint.length > 2048) {
    return { ok: false, error: "invalid push endpoint length" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.endpoint);
  } catch {
    return { ok: false, error: "invalid push endpoint URL" };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return { ok: false, error: "push endpoint must be a plain https:// URL" };
  }
  if (isDisallowedPushHost(parsed.hostname)) {
    return { ok: false, error: "disallowed push endpoint host" };
  }
  try {
    const pub = fromBase64Url(raw.keys.p256dh);
    if (pub.byteLength !== 65 || pub[0] !== 0x04) {
      return { ok: false, error: "invalid p256dh key" };
    }
    const auth = fromBase64Url(raw.keys.auth);
    if (auth.byteLength !== 16) {
      return { ok: false, error: "invalid auth secret" };
    }
  } catch {
    return { ok: false, error: "invalid base64url push keys" };
  }
  return {
    ok: true,
    subscription: {
      endpoint: parsed.toString(),
      p256dh: raw.keys.p256dh,
      auth: raw.keys.auth,
    },
  };
}

export async function sendWebPush(
  sub: StoredPushSubscription,
  payload: PushPayload,
  vapid: VapidKeys,
  subject = "mailto:noreply@example.com",
): Promise<{ ok: boolean; status: number; gone: boolean }> {
  const endpointUrl = new URL(sub.endpoint);
  const jwt = await signVapidJwt(endpointUrl.origin, subject, vapid);
  const uaPub = fromBase64Url(sub.p256dh);
  const auth = fromBase64Url(sub.auth);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const body = await encryptRfc8291(plaintext, uaPub, auth);

  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKeyB64}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
      Urgency: "high",
    },
    body: asBuffer(body),
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  await res.body?.cancel();
  return {
    ok: res.ok,
    status: res.status,
    gone: res.status === 404 || res.status === 410,
  };
}
