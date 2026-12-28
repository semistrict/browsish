import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  LINK_TTL_SEC,
  mintLinkToken,
  tabLinkReaches,
  UNEXPIRING_LINKS_OPEN_UNTIL_SEC,
  verifyLinkToken,
} from "@browsish/control-plane/capability_link";

const SECRET = "test-shared-secret";
const NOW = 1_800_000_000;
const CAP = { mode: "rw", instanceId: "u-0123456789-browser", startUrl: "https://example.com/", tab: null, site: null };
const TAB = "00000189abcdef01.7";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const hs256 = (payload) => {
  const input = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
};

test("a link opens for its first ten minutes, then verifies as expired", async () => {
  const token = await mintLinkToken(SECRET, CAP, NOW);
  assert.deepEqual(await verifyLinkToken(SECRET, token, NOW), { ...CAP, opensUntil: NOW + LINK_TTL_SEC, expired: false });
  assert.equal((await verifyLinkToken(SECRET, token, NOW + LINK_TTL_SEC)).expired, false);
  assert.deepEqual(await verifyLinkToken(SECRET, token, NOW + LINK_TTL_SEC + 1), {
    ...CAP,
    opensUntil: NOW + LINK_TTL_SEC,
    expired: true,
  });
});

test("a link minted elsewhere or tampered with does not verify", async () => {
  const token = await mintLinkToken(SECRET, CAP, NOW);
  assert.equal(await verifyLinkToken("another-secret", token, NOW), null);
  const [header, , sig] = token.split(".");
  const forged = b64url(JSON.stringify({ m: "rw", i: "u-0123456789-victim", exp: NOW + 60 }));
  assert.equal(await verifyLinkToken(SECRET, `${header}.${forged}.${sig}`, NOW), null);
  assert.equal(await verifyLinkToken(SECRET, "not-a-token", NOW), null);
  assert.equal(await verifyLinkToken("", token, NOW), null);
});

test("a read-only link stays read-only", async () => {
  const token = await mintLinkToken(SECRET, { ...CAP, mode: "r", startUrl: null }, NOW);
  assert.deepEqual(await verifyLinkToken(SECRET, token, NOW), {
    mode: "r",
    instanceId: CAP.instanceId,
    startUrl: null,
    tab: null,
    site: null,
    opensUntil: NOW + LINK_TTL_SEC,
    expired: false,
  });
});

test("a tab link names its tab, and a malformed tab claim is refused", async () => {
  const token = await mintLinkToken(SECRET, { ...CAP, tab: TAB }, NOW);
  assert.deepEqual(await verifyLinkToken(SECRET, token, NOW), { ...CAP, tab: TAB, opensUntil: NOW + LINK_TTL_SEC, expired: false });
  for (const t of ["7", "00000189abcdef01.0", "00000189abcdef01.x", "zz000189abcdef01.7", 7, undefined]) {
    assert.equal(await verifyLinkToken(SECRET, hs256({ m: "tr", i: CAP.instanceId, t, exp: NOW + 60 }), NOW), null, String(t));
  }
  // A whole-browser mode with a tab claim is malformed, and a tab link's mode is one a Worker
  // from before tab links refuses.
  assert.equal(await verifyLinkToken(SECRET, hs256({ m: "r", i: CAP.instanceId, t: TAB, exp: NOW + 60 }), NOW), null);
  const [, payload] = token.split(".");
  assert.equal(JSON.parse(Buffer.from(payload, "base64url")).m, "trw");
  const readOnly = await mintLinkToken(SECRET, { ...CAP, mode: "r", tab: TAB }, NOW);
  assert.equal((await verifyLinkToken(SECRET, readOnly, NOW)).mode, "r");
});

test("a tab link may be locked to a site; a whole-browser link may not, nor to a malformed one", async () => {
  for (const site of ["github.com", "my-app.herokuapp.com", "192.168.1.10", "[::1]", "xn--bcher-kva.example"]) {
    const token = await mintLinkToken(SECRET, { ...CAP, tab: TAB, site }, NOW);
    assert.equal((await verifyLinkToken(SECRET, token, NOW)).site, site);
  }
  assert.equal(await verifyLinkToken(SECRET, hs256({ m: "rw", i: CAP.instanceId, s: "github.com", exp: NOW + 60 }), NOW), null);
  for (const s of ["", "GitHub.com", "github.com/", "a b.com", "evil.com:443", 7, null, "x".repeat(254)]) {
    assert.equal(await verifyLinkToken(SECRET, hs256({ m: "tr", i: CAP.instanceId, t: TAB, s, exp: NOW + 60 }), NOW), null, String(s));
  }
});

test("a tab link reaches its tab's page, stream and media, and nothing browser-wide", () => {
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/assets/index-abc.js"],
    ["GET", "/ws"],
    ["GET", "/media-stream"],
    ["GET", "/image-stream"],
    ["GET", "/link-probe"],
    ["GET", "/_browsish/share-links"],
  ]) {
    assert.equal(tabLinkReaches(method, path), true, `${method} ${path}`);
  }
  for (const [method, path] of [
    ["GET", "/api/tabs"],
    ["POST", "/api/tabs"],
    ["GET", "/api/tabs/3/cdp"],
    ["GET", "/api/cdp"],
    ["GET", "/api/tabs/3/devtools"],
    ["POST", "/api/tabs/3/devtools/node-at"],
    ["POST", "/api/tabs/3/devtools/fetch"],
    ["GET", "/api/devtools"],
    ["GET", "/devtools/devtools_app.html"],
    ["GET", "/api/extensions"],
    ["GET", "/api/events"],
    ["GET", "/api/prompts"],
    ["POST", "/api/upload"],
    ["GET", "/api/downloads/1"],
    ["GET", "/ws/surface"],
    ["GET", "/_browsish/exit-node/ws"],
    ["GET", "/_browsish/bridge/ws"],
    ["POST", "/_browsish/boot"],
    ["POST", "/_browsish/sleep"],
    ["POST", "/_browsish/update"],
    ["GET", "/manifest.webmanifest"],
    ["GET", "/sw.js"],
    ["POST", "/"],
    ["GET", "/api/wt-info"],
    ["GET", "/assets/../api/tabs"],
    ["GET", "/new-container-route"],
    ["GET", "/mcp"],
  ]) {
    assert.equal(tabLinkReaches(method, path), false, `${method} ${path}`);
  }
});

test("links minted before expiry existed open until the cutoff", async () => {
  const unexpiring = hs256({ m: "rw", i: CAP.instanceId });
  const before = UNEXPIRING_LINKS_OPEN_UNTIL_SEC - 1;
  const after = UNEXPIRING_LINKS_OPEN_UNTIL_SEC + 1;
  assert.equal((await verifyLinkToken(SECRET, unexpiring, before)).expired, false);
  assert.equal((await verifyLinkToken(SECRET, unexpiring, after)).expired, true);

  const legacySig = createHmac("sha256", SECRET)
    .update(`browsish:v1:r:${CAP.instanceId}`)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  const legacy = `r.${CAP.instanceId}.${legacySig}`;
  assert.deepEqual(await verifyLinkToken(SECRET, legacy, before), {
    mode: "r",
    instanceId: CAP.instanceId,
    startUrl: null,
    tab: null,
    site: null,
    opensUntil: UNEXPIRING_LINKS_OPEN_UNTIL_SEC,
    expired: false,
  });
  assert.equal((await verifyLinkToken(SECRET, legacy, after)).expired, true);
});

test("a malformed expiry or start URL is refused", async () => {
  assert.equal(await verifyLinkToken(SECRET, hs256({ m: "rw", i: CAP.instanceId, exp: "never" }), NOW), null);
  assert.equal(
    await verifyLinkToken(SECRET, hs256({ m: "rw", i: CAP.instanceId, u: "javascript:alert(1)" }), NOW),
    null,
  );
});

test("mint.mjs mints links the Worker accepts, opening for ten minutes", async () => {
  const out = execFileSync(
    process.execPath,
    ["./mint.mjs", CAP.instanceId, CAP.startUrl, "--origin", "https://browsish.test", "--secret", SECRET, "--json"],
    { cwd: import.meta.dirname, encoding: "utf8" },
  );
  const minted = JSON.parse(out);
  const now = Math.floor(Date.now() / 1000);
  const { opensUntil, ...verified } = await verifyLinkToken(SECRET, minted.readWriteId, now);
  assert.deepEqual(verified, { ...CAP, expired: false });
  assert.ok(Math.abs(opensUntil - (now + LINK_TTL_SEC)) <= 5);
  assert.equal((await verifyLinkToken(SECRET, minted.readId, now)).mode, "r");
  assert.equal((await verifyLinkToken(SECRET, minted.readWriteId, now + LINK_TTL_SEC + 5)).expired, true);
});
