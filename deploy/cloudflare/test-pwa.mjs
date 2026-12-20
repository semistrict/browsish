import assert from "node:assert/strict";
import {
  renderAppIconPng,
  renderManifest,
  renderServiceWorker,
} from "@browsish/control-plane/pwa";
import { generateVapidKeyPair, sendWebPush } from "@browsish/control-plane/webpush";

// 1. Verify PNG icon generation (180, 192, 512)
for (const size of [180, 192, 512]) {
  const png = await renderAppIconPng(size);
  assert.deepEqual(
    Array.from(png.subarray(0, 8)),
    [137, 80, 78, 71, 13, 10, 26, 10],
    "PNG signature",
  );
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert.equal(dv.getUint32(16, false), size, "PNG width");
  assert.equal(dv.getUint32(20, false), size, "PNG height");
}

// 2. Verify manifest & service worker
const manifest = JSON.parse(renderManifest("/i/tok123/", "my-iphone", "/i/tok123/?device_grant=g"));
assert.equal(manifest.start_url, "/i/tok123/?device_grant=g");
assert.equal(manifest.scope, "/i/tok123/");
assert.equal(manifest.display, "standalone");
assert.equal(manifest.icons.length, 2);

const sw = renderServiceWorker("/i/tok123/");
assert.ok(sw.includes('BASE_PATH = "/i/tok123/"'));
assert.ok(sw.includes("showNotification"));
assert.ok(sw.includes("notificationclick"));

const ownerManifest = JSON.parse(renderManifest("/b/", "owner-inst", "/b/"));
assert.equal(ownerManifest.start_url, "/b/");
assert.equal(ownerManifest.scope, "/b/");
const ownerSw = renderServiceWorker("/b/");
assert.ok(ownerSw.includes('BASE_PATH = "/b/"'));

// 3. Verify VAPID ES256 JWT + RFC 8291 aes128gcm roundtrip encryption/decryption
const vapid = await generateVapidKeyPair();
assert.ok(vapid.publicKeyB64.length >= 86);

const uaKp = await crypto.subtle.generateKey(
  { name: "ECDH", namedCurve: "P-256" },
  true,
  ["deriveBits"],
);
const uaPubRaw = new Uint8Array(
  await crypto.subtle.exportKey("raw", uaKp.publicKey),
);
const authRaw = crypto.getRandomValues(new Uint8Array(16));
const toB64Url = (b) => Buffer.from(b).toString("base64url");

let captured = null;
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  captured = { url, headers: init.headers, body: new Uint8Array(init.body) };
  return new Response("", { status: 201 });
};
try {
  const res = await sendWebPush(
    {
      endpoint: "https://web.push.apple.com/test-sub-123",
      p256dh: toB64Url(uaPubRaw),
      auth: toB64Url(authRaw),
    },
    {
      id: "n42",
      title: "Slack",
      body: "Deploy ready!",
      origin: "https://app.slack.com",
      url: "/i/tok123/",
    },
    vapid,
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
} finally {
  globalThis.fetch = origFetch;
}

const m = /^vapid t=([^,]+), k=(.+)$/.exec(captured.headers.Authorization);
assert.ok(m, "vapid header format");
const [hdrB64, payB64, sigB64] = m[1].split(".");
const vapidPubKey = await crypto.subtle.importKey(
  "raw",
  Buffer.from(m[2], "base64url"),
  { name: "ECDSA", namedCurve: "P-256" },
  false,
  ["verify"],
);
const sigValid = await crypto.subtle.verify(
  { name: "ECDSA", hash: "SHA-256" },
  vapidPubKey,
  Buffer.from(sigB64, "base64url"),
  new TextEncoder().encode(`${hdrB64}.${payB64}`),
);
assert.equal(sigValid, true, "VAPID ES256 signature must verify");
const claims = JSON.parse(Buffer.from(payB64, "base64url").toString("utf8"));
assert.equal(claims.aud, "https://web.push.apple.com");

const body = captured.body;
const salt = body.subarray(0, 16);
const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
assert.equal(rs, 4096);
assert.equal(body[20], 65);
const asPubBytes = body.subarray(21, 86);
const ciphertext = body.subarray(86);

const asPubKey = await crypto.subtle.importKey(
  "raw",
  asPubBytes,
  { name: "ECDH", namedCurve: "P-256" },
  false,
  [],
);
const shared = new Uint8Array(
  await crypto.subtle.deriveBits(
    { name: "ECDH", public: asPubKey },
    uaKp.privateKey,
    256,
  ),
);
const hmac = async (k, d) => {
  const key = await crypto.subtle.importKey(
    "raw",
    k,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, d));
};
const prkKey = await hmac(authRaw, shared);
const ikm = await hmac(
  prkKey,
  Buffer.concat([
    Buffer.from("WebPush: info\0"),
    uaPubRaw,
    asPubBytes,
    Buffer.from([1]),
  ]),
);
const prk = await hmac(salt, ikm);
const cek = (
  await hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])]),
  )
).subarray(0, 16);
const nonce = (
  await hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])]),
  )
).subarray(0, 12);
const aesKey = await crypto.subtle.importKey(
  "raw",
  cek,
  { name: "AES-GCM" },
  false,
  ["decrypt"],
);
const decrypted = new Uint8Array(
  await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 },
    aesKey,
    ciphertext,
  ),
);
assert.equal(decrypted[decrypted.length - 1], 0x02);
const parsed = JSON.parse(
  new TextDecoder().decode(decrypted.subarray(0, decrypted.length - 1)),
);
assert.equal(parsed.title, "Slack");
assert.equal(parsed.body, "Deploy ready!");
console.log("ALL PWA + RFC 8291 WebPush tests passed!");
