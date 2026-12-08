import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  admitLink,
  grantedStartUrl,
  LINK_TTL_SEC,
  mintLinkToken,
  tabLinkReaches,
  UNEXPIRING_LINKS_OPEN_UNTIL_SEC,
  verifyLinkToken,
  withoutDeviceGrants,
} from "./src/capability_link.ts";

const SECRET = "test-shared-secret";
const NOW = 1_800_000_000;
const CAP = { mode: "rw", instanceId: "u-0123456789-browser", startUrl: "https://example.com/", tab: null };
const TAB = "00000189abcdef01.7";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const hs256 = (payload) => {
  const input = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
};
const grantFrom = (setCookie) => setCookie.split(";")[0];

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

test("a tab link reaches its tab's page, stream and media, and nothing browser-wide", () => {
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/assets/index-abc.js"],
    ["GET", "/ws"],
    ["GET", "/media-stream"],
    ["GET", "/_browsish/share-links"],
  ]) {
    assert.equal(tabLinkReaches(method, path), true, `${method} ${path}`);
  }
  for (const [method, path] of [
    ["GET", "/api/tabs"],
    ["POST", "/api/tabs"],
    ["GET", "/api/tabs/3/cdp"],
    ["GET", "/api/cdp"],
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

const visit = (over = {}) => ({
  cookieHeader: null,
  offeredGrant: null,
  ownedBySession: false,
  renewGrant: false,
  secure: true,
  ...over,
});

test("a device that opens a link in time keeps it after the window, and only that link", async () => {
  const token = await mintLinkToken(SECRET, CAP, NOW);
  const other = await mintLinkToken(SECRET, { ...CAP, mode: "r" }, NOW);
  const fresh = await verifyLinkToken(SECRET, token, NOW);
  const expired = await verifyLinkToken(SECRET, token, NOW + LINK_TTL_SEC + 1);
  const otherExpired = await verifyLinkToken(SECRET, other, NOW + LINK_TTL_SEC + 1);

  const first = await admitLink(SECRET, token, fresh, visit({ renewGrant: true }));
  assert.match(first.grantCookie, new RegExp(`^browsish_grant=[^;]+; Path=/i/${token.replace(/\./g, "\\.")}; Max-Age=34560000; HttpOnly; SameSite=Lax; Secure$`));
  const cookie = `bouncer_session=abc; ${grantFrom(first.grantCookie)}`;

  assert.equal(await admitLink(SECRET, token, expired, visit()), null);
  assert.deepEqual(await admitLink(SECRET, token, expired, visit({ cookieHeader: cookie })), {
    grantCookie: null,
  });
  assert.match(
    (await admitLink(SECRET, token, expired, visit({ cookieHeader: cookie, renewGrant: true }))).grantCookie,
    /^browsish_grant=/,
  );
  assert.equal(await admitLink(SECRET, other, otherExpired, visit({ cookieHeader: cookie })), null);
  assert.equal(await admitLink("another-secret", token, expired, visit({ cookieHeader: cookie })), null);
  assert.equal(
    await admitLink(SECRET, token, expired, visit({ cookieHeader: "browsish_grant=forged" })),
    null,
  );
  assert.doesNotMatch(
    (await admitLink(SECRET, token, fresh, visit({ secure: false }))).grantCookie,
    /Secure/,
  );
});

test("the browser's signed-in owner opens its expired links and gets a grant", async () => {
  const token = await mintLinkToken(SECRET, CAP, NOW);
  const expired = await verifyLinkToken(SECRET, token, NOW + LINK_TTL_SEC + 1);
  const admitted = await admitLink(SECRET, token, expired, visit({ ownedBySession: true }));
  assert.match(admitted.grantCookie, /^browsish_grant=/);
});

test("a Home Screen launch carries the grant in its start URL", async () => {
  const token = await mintLinkToken(SECRET, CAP, NOW);
  const other = await mintLinkToken(SECRET, { ...CAP, mode: "r" }, NOW);
  const expired = await verifyLinkToken(SECRET, token, NOW + LINK_TTL_SEC + 1);
  const startUrl = new URL(await grantedStartUrl(SECRET, token), "https://browsish.test");
  assert.equal(startUrl.pathname, `/i/${token}/`);
  const offeredGrant = startUrl.searchParams.get("device_grant");
  const admitted = await admitLink(SECRET, token, expired, visit({ offeredGrant, renewGrant: true }));
  assert.match(admitted.grantCookie, /^browsish_grant=/);

  const otherGrant = new URL(await grantedStartUrl(SECRET, other), "https://x").searchParams.get("device_grant");
  assert.equal(await admitLink(SECRET, token, expired, visit({ offeredGrant: otherGrant })), null);
});

test("grants are stripped before a request reaches the browser", () => {
  assert.equal(withoutDeviceGrants("a=1; browsish_grant=x; b=2"), "a=1; b=2");
  assert.equal(withoutDeviceGrants("browsish_grant=x"), null);
  assert.equal(withoutDeviceGrants(null), null);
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
