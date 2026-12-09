// End-to-end test of Loopin <-> Browsish v1 encrypted session handoff against a real
// compiled full-Chrome browsish binary:
//   - WebCrypto P-256 ECDH + HKDF-SHA-256 + AES-256-GCM encryption -> Rust decryption
//   - Native CookieManager seeding (including HttpOnly cookies sent on the first request)
//   - Synthetic local seed document (zero remote requests for /__browsish_seed_*)
//   - localStorage, sessionStorage, and IndexedDB (all 13 $__t structured-clone types)
//   - Back history replacement (history.length === 1)
//   - 409 KEY_MISMATCH and named isolated context isolation.

import assert from "node:assert/strict";
import http from "node:http";
import { parseArgs } from "node:util";
import { cdpConnect, startBrowsish, waitFor } from "./harness.mjs";

const { values: cli } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "14847" },
    "cdp-port": { type: "string", default: "14822" },
  },
});

if (!cli.bin) {
  console.error("usage: node tests/e2e/test_handoff.mjs --bin <path-to-browsish-chrome>");
  process.exit(2);
}

const SUITE = "ECDH-P256+HKDF-SHA256+AES-256-GCM";
const enc = new TextEncoder();

function b64UrlEncode(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function b64UrlDecode(str) {
  return new Uint8Array(Buffer.from(str, "base64url"));
}

async function encryptHandoffPayload(pubkeyDoc, payload) {
  assert.equal(pubkeyDoc.v, 1);
  assert.equal(pubkeyDoc.suite, SUITE);
  const serverPubBytes = b64UrlDecode(pubkeyDoc.publicKey);
  assert.equal(serverPubBytes.byteLength, 65);
  assert.equal(serverPubBytes[0], 0x04);

  // Verify keyId derivation matches spec byte-for-byte
  const kidInput = new Uint8Array(enc.encode("browsish-handoff-v1:kid:").length + 65);
  kidInput.set(enc.encode("browsish-handoff-v1:kid:"), 0);
  kidInput.set(serverPubBytes, enc.encode("browsish-handoff-v1:kid:").length);
  const kidHash = new Uint8Array(await crypto.subtle.digest("SHA-256", kidInput));
  assert.equal(pubkeyDoc.keyId, b64UrlEncode(kidHash.slice(0, 16)));

  const serverPubKey = await crypto.subtle.importKey(
    "raw",
    serverPubBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const ephPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const ephPubBytes = new Uint8Array(await crypto.subtle.exportKey("raw", ephPair.publicKey));
  assert.equal(ephPubBytes.byteLength, 65);
  const ephPubB64 = b64UrlEncode(ephPubBytes);

  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: serverPubKey },
      ephPair.privateKey,
      256,
    ),
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const saltPrefix = enc.encode("browsish-handoff-v1:salt:");
  const saltInput = new Uint8Array(saltPrefix.length + 65 + 65 + 12);
  saltInput.set(saltPrefix, 0);
  saltInput.set(ephPubBytes, saltPrefix.length);
  saltInput.set(serverPubBytes, saltPrefix.length + 65);
  saltInput.set(iv, saltPrefix.length + 130);
  const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", saltInput));

  const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: enc.encode("browsish-handoff-v1:aes-256-gcm"),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );

  const aad = enc.encode(`browsish-handoff-v1:aad:${pubkeyDoc.keyId}:${ephPubB64}`);
  const plaintext = enc.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, aesKey, plaintext),
  );

  return {
    v: 1,
    suite: SUITE,
    keyId: pubkeyDoc.keyId,
    ephemeralPublicKey: ephPubB64,
    iv: b64UrlEncode(iv),
    ciphertext: b64UrlEncode(ciphertext),
  };
}

function startAppServer() {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({ url: req.url, cookie: req.headers.cookie ?? "" });
    if (req.url?.startsWith("/dashboard")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>App Dashboard</title></head>" +
          "<body><h1 id='ready'>Logged In Dashboard</h1></body></html>",
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, seenRequests })),
  );
}

const { server: appServer, seenRequests } = await startAppServer();
const appPort = appServer.address().port;
const appOrigin = `http://127.0.0.1:${appPort}`;
const dashboardUrl = `${appOrigin}/dashboard?from=loopin`;

const browsish = await startBrowsish({
  bin: cli.bin,
  port: Number(cli.port),
  cdpPort: Number(cli["cdp-port"]),
});

try {
  // 1. Fetch container's ephemeral P-256 pubkey
  const pkRes = await fetch(`${browsish.base}/api/handoff/pubkey`);
  assert.equal(pkRes.status, 200);
  assert.equal(pkRes.headers.get("cache-control"), "no-store");
  const pubkeyDoc = await pkRes.json();

  // 2. Verify 409 KEY_MISMATCH on wrong keyId
  const badEnvelope = await encryptHandoffPayload(pubkeyDoc, {
    v: 1,
    ts: Date.now(),
    url: dashboardUrl,
    origin: appOrigin,
    cookies: [],
    localStorage: [],
    sessionStorage: [],
    indexedDb: [],
  });
  badEnvelope.keyId = "wrong-key-id-0000000000";
  const mismatchRes = await fetch(`${browsish.base}/api/handoff/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envelope: badEnvelope, context: "default" }),
  });
  assert.equal(mismatchRes.status, 409);
  const mismatchJson = await mismatchRes.json();
  assert.equal(mismatchJson.code, "KEY_MISMATCH");

  // 3. Full encrypted session handoff (cookies + localStorage + sessionStorage + IndexedDB)
  const payload = {
    v: 1,
    ts: Date.now(),
    url: dashboardUrl,
    origin: appOrigin,
    title: "App Dashboard",
    cookies: [
      {
        name: "sid_http_only",
        value: "top-secret-session-cookie",
        domain: "127.0.0.1",
        hostOnly: true,
        path: "/",
        secure: false,
        httpOnly: true,
        sameSite: "lax",
        session: false,
        expirationDate: Math.floor(Date.now() / 1000) + 3600,
      },
      {
        name: "ui_pref",
        value: "compact",
        domain: "127.0.0.1",
        hostOnly: true,
        path: "/",
        secure: false,
        httpOnly: false,
        sameSite: "lax",
        session: true,
      },
    ],
    localStorage: [
      ["auth_user", "alice@example.com"],
      ["theme", "dark"],
    ],
    sessionStorage: [["draft_id", "draft-99"]],
    indexedDb: [
      {
        name: "loopin_test_db",
        version: 3,
        stores: [
          {
            name: "inline_items",
            keyPath: "id",
            autoIncrement: false,
            indexes: [
              { name: "by_tag", keyPath: "tag", unique: false, multiEntry: false },
            ],
            records: [
              {
                key: "rec-1",
                value: {
                  id: "rec-1",
                  tag: "alpha",
                  undefField: { $__t: "undef" },
                  nanField: { $__t: "num", v: "NaN" },
                  infField: { $__t: "num", v: "Inf" },
                  negInfField: { $__t: "num", v: "-Inf" },
                  negZeroField: { $__t: "num", v: "-0" },
                  big: { $__t: "bigint", v: "90071992547409931234" },
                  when: { $__t: "date", v: 1700000000000 },
                  re: { $__t: "regexp", s: "foo\\d+", f: "gi" },
                  ab: { $__t: "ab", b64: Buffer.from([1, 2, 3, 4]).toString("base64") },
                  ta: {
                    $__t: "ta",
                    ctor: "Uint16Array",
                    b64: Buffer.from(new Uint16Array([258, 515]).buffer).toString("base64"),
                  },
                  dv: {
                    $__t: "ta",
                    ctor: "DataView",
                    b64: Buffer.from([0xde, 0xad]).toString("base64"),
                  },
                  blob: {
                    $__t: "blob",
                    type: "text/plain",
                    b64: Buffer.from("hello blob").toString("base64"),
                  },
                  file: {
                    $__t: "file",
                    name: "note.txt",
                    type: "text/plain",
                    lastModified: 1700000001234,
                    b64: Buffer.from("hello file").toString("base64"),
                  },
                  map: { $__t: "map", entries: [["k1", { $__t: "bigint", v: "42" }]] },
                  set: { $__t: "set", values: ["a", "b"] },
                  err: { $__t: "error", name: "TypeError", message: "boom", stack: "fake-stack" },
                  literalTagged: { $__t: "obj", entries: [["$__t", "not-a-tag"], ["x", 7]] },
                },
              },
            ],
          },
          {
            name: "out_of_line",
            keyPath: null,
            autoIncrement: false,
            indexes: [],
            records: [
              { key: "k-ext", value: "plain-string-value" },
            ],
          },
        ],
      },
    ],
  };

  const envelope = await encryptHandoffPayload(pubkeyDoc, payload);
  const handoffRes = await fetch(`${browsish.base}/api/handoff/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envelope, context: "default" }),
  });
  const handoffBody = await handoffRes.json();
  assert.equal(handoffRes.status, 200, JSON.stringify(handoffBody));
  assert.equal(handoffBody.ok, true);
  assert.equal(handoffBody.url, dashboardUrl);
  assert.ok(typeof handoffBody.tabId === "number" && handoffBody.tabId > 0);
  assert.deepEqual(handoffBody.seeded, {
    cookies: 2,
    localStorage: 2,
    sessionStorage: 1,
    indexedDbDatabases: 1,
  });

  // Wait for /dashboard to load on the origin server
  await waitFor(
    "origin server received /dashboard request with seeded cookies",
    async () => seenRequests.find((r) => r.url === "/dashboard?from=loopin"),
    15_000,
  );

  // Zero synthetic seed requests may ever hit the remote origin server!
  const seedLeaks = seenRequests.filter((r) => r.url?.includes("__browsish_seed"));
  assert.deepEqual(seedLeaks, [], "synthetic seed URL leaked to remote server!");

  // Verify HttpOnly + regular cookies arrived on the very first HTTP request to /dashboard!
  const dashReq = seenRequests.find((r) => r.url === "/dashboard?from=loopin");
  assert.match(dashReq.cookie, /sid_http_only=top-secret-session-cookie/);
  assert.match(dashReq.cookie, /ui_pref=compact/);

  // Inspect the opened tab via CDP to verify localStorage, sessionStorage, IndexedDB, history.length
  const target = await waitFor(
    "CDP target at /dashboard",
    async () => {
      const targets = await (await fetch(`${browsish.cdp}/json/list`)).json();
      return targets.find((t) => t.type === "page" && t.url === dashboardUrl);
    },
    15_000,
  );

  const client = await cdpConnect(target.webSocketDebuggerUrl);
  try {
    const evalRes = await client.send("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open("loopin_test_db");
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const tx = db.transaction(["inline_items", "out_of_line"], "readonly");
        const rec = await new Promise((resolve, reject) => {
          const r = tx.objectStore("inline_items").get("rec-1");
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const ext = await new Promise((resolve, reject) => {
          const r = tx.objectStore("out_of_line").get("k-ext");
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const version = db.version;
        const blobText = await rec.blob.text();
        const fileText = await rec.file.text();
        db.close();
        return {
          historyLength: history.length,
          documentCookie: document.cookie,
          lsAuth: localStorage.getItem("auth_user"),
          lsTheme: localStorage.getItem("theme"),
          ssDraft: sessionStorage.getItem("draft_id"),
          idbVersion: version,
          extVal: ext,
          undefOk: "undefField" in rec && rec.undefField === undefined,
          nanOk: Number.isNaN(rec.nanField),
          infOk: rec.infField === Infinity,
          negInfOk: rec.negInfField === -Infinity,
          negZeroOk: Object.is(rec.negZeroField, -0),
          bigOk: typeof rec.big === "bigint" && rec.big.toString() === "90071992547409931234",
          dateOk: rec.when instanceof Date && rec.when.getTime() === 1700000000000,
          reOk: rec.re instanceof RegExp && rec.re.source === "foo\\\\d+" && rec.re.flags === "gi",
          abOk: rec.ab instanceof ArrayBuffer && Array.from(new Uint8Array(rec.ab)).join(",") === "1,2,3,4",
          taOk: rec.ta instanceof Uint16Array && Array.from(rec.ta).join(",") === "258,515",
          dvOk: rec.dv instanceof DataView && rec.dv.getUint16(0) === 0xdead,
          blobOk: rec.blob instanceof Blob && rec.blob.type === "text/plain" && blobText === "hello blob",
          fileOk: rec.file instanceof File && rec.file.name === "note.txt" && rec.file.lastModified === 1700000001234 && fileText === "hello file",
          mapOk: rec.map instanceof Map && rec.map.get("k1") === 42n,
          setOk: rec.set instanceof Set && rec.set.has("a") && rec.set.has("b") && rec.set.size === 2,
          errOk: rec.err instanceof TypeError && rec.err.message === "boom",
          literalTaggedOk: rec.literalTagged.$__t === "not-a-tag" && rec.literalTagged.x === 7,
        };
      })()`,
    });
    const v = evalRes.result.value;
    assert.equal(v.historyLength, 1, "synthetic seed URL must not appear in Back history");
    assert.match(v.documentCookie, /ui_pref=compact/);
    assert.doesNotMatch(v.documentCookie, /sid_http_only/, "HttpOnly cookie must not leak to document.cookie");
    assert.equal(v.lsAuth, "alice@example.com");
    assert.equal(v.lsTheme, "dark");
    assert.equal(v.ssDraft, "draft-99");
    assert.equal(v.idbVersion, 3);
    assert.equal(v.extVal, "plain-string-value");
    for (const [k, ok] of Object.entries(v)) {
      if (k.endsWith("Ok")) assert.equal(ok, true, `Structured-clone check failed: ${k}`);
    }
  } finally {
    client.close();
  }

  // 4. Verify isolated named context does not see default context's cookies or localStorage
  const isoUrl = `${appOrigin}/dashboard?ctx=isolated`;
  const isoEnv = await encryptHandoffPayload(pubkeyDoc, {
    v: 1,
    ts: Date.now(),
    url: isoUrl,
    origin: appOrigin,
    cookies: [],
    localStorage: [["iso_only", "yes"]],
    sessionStorage: [],
    indexedDb: [],
  });
  const isoRes = await fetch(`${browsish.base}/api/handoff/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envelope: isoEnv, context: "isolated-work" }),
  });
  assert.equal(isoRes.status, 200);
  const isoReq = await waitFor(
    "isolated context request to /dashboard?ctx=isolated",
    async () => seenRequests.find((r) => r.url === "/dashboard?ctx=isolated"),
    15_000,
  );
  assert.doesNotMatch(isoReq.cookie, /sid_http_only/, "default cookie must not leak into isolated context");

  console.log("ALL encrypted session handoff E2E checks passed!");
} finally {
  await browsish.stop();
  appServer.close();
}
