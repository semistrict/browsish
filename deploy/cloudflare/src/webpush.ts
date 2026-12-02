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

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, data);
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
    uaPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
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
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  // Single final record delimiter 0x02
  const paddedPlaintext = concat(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      aesKey,
      paddedPlaintext,
    ),
  );

  // Header: salt (16) || rs=4096 (4 BE) || idlen=65 (1) || as_public (65)
  const rsAndLen = new Uint8Array(5);
  new DataView(rsAndLen.buffer).setUint32(0, 4096, false);
  rsAndLen[4] = asPublicBytes.byteLength;

  return concat(salt, rsAndLen, asPublicBytes, ciphertext);
}

export async function sendWebPush(
  sub: StoredPushSubscription,
  payload: PushPayload,
  vapid: VapidKeys,
  subject = "mailto:browsish@semistrict.com",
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
    body,
  });
  await res.body?.cancel();
  return {
    ok: res.ok,
    status: res.status,
    gone: res.status === 404 || res.status === 410,
  };
}
