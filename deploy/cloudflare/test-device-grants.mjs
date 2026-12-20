import assert from "node:assert/strict";
import test from "node:test";
import { memorySql } from "./test-sql.mjs";
import { LINK_TTL_SEC, mintLinkToken, verifyLinkToken } from "@browsish/control-plane/capability_link";
import {
  ACCESS_TTL_SEC,
  admitLink,
  carriesDeviceCookies,
  DeviceGrantStore,
  GRANT_IDLE_TTL_SEC,
  homeScreenStartUrl,
  LEGACY_GRANTS_ACCEPTED_UNTIL_SEC,
  legacyDeviceGrant,
  linkKey,
  REFRESH_GRACE_SEC,
  signLegacyAccess,
  signLegacyGrant,
  withoutDeviceCredentials,
} from "@browsish/control-plane/device_grants";

const SECRET = "test-shared-secret";
const NOW = 1_700_000_000; // before LEGACY_GRANTS_ACCEPTED_UNTIL_SEC
const CAP = { mode: "rw", instanceId: "u-0123456789-browser", startUrl: null, tab: null, site: null };
const SHORT = /^[0-9A-Za-z]{12}$/;

/** A browser: its grant store and the Worker's view of it, on a clock the test moves. */
function browser() {
  const clock = { now: NOW };
  const store = new DeviceGrantStore(memorySql());
  const grants = {
    issue: (key) => store.issue(key, clock.now),
    refresh: (key, ref, by) => store.refresh(key, ref, by, clock.now),
    checkAccess: (key, access) => store.checkAccess(key, access, clock.now),
    homeScreenGrant: (key, parent, presented) => store.homeScreenGrant(key, parent, presented, clock.now),
  };
  return { clock, store, grants };
}

/** Everything about one link: a browser, the link, and a way to make requests under it. */
async function setup(cap = CAP) {
  const b = browser();
  const token = await mintLinkToken(SECRET, cap, NOW);
  const visit = async (over = {}) => {
    const link = await verifyLinkToken(SECRET, token, b.clock.now);
    return admitLink(
      { secret: SECRET, token, link, grants: b.grants, nowSec: b.clock.now },
      {
        kind: "other",
        cookieHeader: null,
        accessParam: null,
        grantParam: null,
        bodyGrant: null,
        directLaunch: true,
        ownedBySession: false,
        secure: true,
        ...over,
      },
    );
  };
  return { ...b, token, key: await linkKey(SECRET, token), visit };
}

/** The cookie header a browser sends after `setCookies`, replacing what they replace. */
function jar(previous, setCookies) {
  const cookies = new Map((previous ?? "").split("; ").filter(Boolean).map((p) => p.split(/=(.*)/s, 2)));
  for (const c of setCookies) {
    const [pair, ...attributes] = c.split("; ");
    const [name, value] = pair.split(/=(.*)/s, 2);
    if (attributes.includes("Max-Age=0")) cookies.delete(name);
    else cookies.set(name, value);
  }
  return [...cookies].map(([n, v]) => `${n}=${v}`).join("; ") || null;
}

const onlyAccess = (cookieHeader) =>
  cookieHeader.split("; ").filter((c) => c.startsWith("browsish_access=")).join("; ");
const withoutAccess = (cookieHeader) =>
  cookieHeader.split("; ").filter((c) => !c.startsWith("browsish_access=")).join("; ");
const grantOf = (outcome) => ({ token: outcome.device.tokens.grant });

test("credentials are short tokens: a grant works once, and the device keeps the new one", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  assert.match(issued.tokens.grant, SHORT);
  assert.match(issued.tokens.access, SHORT);
  assert.equal(issued.tokens.grantExpiresAt, NOW + GRANT_IDLE_TTL_SEC);
  assert.equal(issued.tokens.accessExpiresAt, NOW + ACCESS_TTL_SEC);
  const next = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW + 100);
  assert.equal(next.ok, true);
  assert.equal(next.device.family, issued.family);
  assert.notEqual(next.device.tokens.grant, issued.tokens.grant);
  assert.equal(next.device.tokens.grantExpiresAt, NOW + 100 + GRANT_IDLE_TTL_SEC);
  // A request already under way with the replaced grant gets a grant of the same generation.
  const inGrace = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW + 100 + REFRESH_GRACE_SEC - 1);
  assert.equal(inGrace.ok, true);
  // Either moves the device on, and once that replacement is used the other revokes.
  const g2 = await store.refresh("link", grantOf(inGrace), "device", NOW + 200);
  assert.equal((await store.refresh("link", grantOf(g2), "device", NOW + 300)).ok, true);
  assert.deepEqual(await store.refresh("link", grantOf(next), "device", NOW + 400), { ok: false, reason: "reused" });
});

test("a device whose refresh response was lost tries again with its grant and gets a new one", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const lost = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW);
  const retry = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW + 3600);
  assert.equal(retry.ok, true);
  // The lost replacement stops working: whoever presents it holds a copy.
  assert.deepEqual(await store.refresh("link", grantOf(lost), "device", NOW + 7200), { ok: false, reason: "reused" });
});

test("once its replacement is used, a replaced grant revokes the device, access tokens too", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const g1 = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW);
  const g2 = await store.refresh("link", grantOf(g1), "device", NOW + 3600);
  assert.ok(await store.checkAccess("link", g2.device.tokens.access, NOW + 3650));
  // A copy of the first grant (a thief's, or the device's from before): the device is gone for both.
  assert.deepEqual(await store.refresh("link", { token: issued.tokens.grant }, "device", NOW + 3700), { ok: false, reason: "reused" });
  assert.deepEqual(await store.refresh("link", grantOf(g2), "device", NOW + 3701), { ok: false, reason: "revoked" });
  assert.equal(await store.checkAccess("link", g2.device.tokens.access, NOW + 3702), null);
});

test("a copied grant shows once both holders have refreshed", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const g1 = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW);
  const g2 = await store.refresh("link", grantOf(g1), "device", NOW + 3600);
  // A thief who copied g1 refreshes with it: it looks like a lost response, and gets g3...
  assert.equal((await store.refresh("link", grantOf(g1), "device", NOW + 3700)).ok, true);
  // ...so the device's own g2 is now a replaced grant, and revokes it for both.
  assert.deepEqual(await store.refresh("link", grantOf(g2), "device", NOW + 7300), { ok: false, reason: "reused" });
});

test("an access token lasts an hour, for its own link only", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  assert.deepEqual(await store.checkAccess("link", issued.tokens.access, NOW + 10), {
    family: issued.family,
    expiresAt: NOW + ACCESS_TTL_SEC,
  });
  assert.equal(await store.checkAccess("other-link", issued.tokens.access, NOW + 10), null);
  assert.equal(await store.checkAccess("link", issued.tokens.access, NOW + ACCESS_TTL_SEC), null);
  assert.equal(await store.checkAccess("link", "AAAAAAAAAAAA", NOW), null);
});

test("a grant unused for its idle lifetime expires; using it extends it", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const day = 24 * 60 * 60;
  const g1 = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW + 29 * day);
  const g2 = await store.refresh("link", grantOf(g1), "device", NOW + 58 * day);
  assert.equal(g2.ok, true);
  assert.deepEqual(await store.refresh("link", grantOf(g2), "device", NOW + 88 * day), { ok: false, reason: "expired" });
  // Expired devices are forgotten when the next one is issued, and their grants with them.
  await store.issue("link", NOW + 88 * day);
  assert.deepEqual(await store.refresh("link", grantOf(g2), "device", NOW + 88 * day), { ok: false, reason: "unknown" });
});

test("a grant belongs to one link, and a token never issued is unknown", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  assert.deepEqual(await store.refresh("other-link", { token: issued.tokens.grant }, "device", NOW), { ok: false, reason: "unknown" });
  assert.deepEqual(await store.refresh("link", { token: "zzzzzzzzzzzz" }, "device", NOW), { ok: false, reason: "unknown" });
});

test("a legacy signed grant refreshes its device into short tokens", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const fromLegacy = await store.refresh("link", { family: issued.family, generation: 0 }, "device", NOW);
  assert.equal(fromLegacy.device.family, issued.family);
  assert.match(fromLegacy.device.tokens.grant, SHORT);
});

test("a Home Screen start URL replaying its spent grant is ignored, not revoked", async () => {
  const { store } = browser();
  const parent = await store.issue("link", NOW);
  const install = await store.homeScreenGrant("link", parent.family, [parent.tokens.grant], NOW);
  const launched = await store.refresh("link", { token: install }, "start-url", NOW);
  assert.equal(launched.ok, true);
  const used = await store.refresh("link", grantOf(launched), "device", NOW + 3600);
  assert.deepEqual(await store.refresh("link", { token: install }, "start-url", NOW + 7200), { ok: false, reason: "stale" });
  assert.equal((await store.refresh("link", grantOf(used), "device", NOW + 7200)).ok, true);
});

test("only a Home Screen grant gets a start URL's leniency", async () => {
  const { store } = browser();
  const issued = await store.issue("link", NOW);
  const g1 = await store.refresh("link", { token: issued.tokens.grant }, "device", NOW);
  await store.refresh("link", grantOf(g1), "device", NOW + 3600);
  assert.deepEqual(await store.refresh("link", { token: issued.tokens.grant }, "start-url", NOW + 7200), { ok: false, reason: "reused" });
});

test("a device holding its grant has one Home Screen grant waiting at a time", async () => {
  const { store } = browser();
  const parent = await store.issue("link", NOW);
  // The access token alone (it travels in URLs) does not make a Home Screen device.
  assert.equal(await store.homeScreenGrant("link", parent.family, [parent.tokens.access], NOW), null);
  assert.equal(await store.homeScreenGrant("link", parent.family, [], NOW), null);
  const waiting = await store.homeScreenGrant("link", parent.family, [parent.tokens.grant], NOW);
  assert.match(waiting, SHORT);
  assert.equal(await store.homeScreenGrant("link", parent.family, [parent.tokens.grant], NOW + 10), waiting);
  await store.refresh("link", { token: waiting }, "start-url", NOW + 20);
  const nextInstall = await store.homeScreenGrant("link", parent.family, [parent.tokens.grant], NOW + 30);
  assert.notEqual(nextInstall, waiting);
  assert.equal(await store.homeScreenGrant("other-link", parent.family, [parent.tokens.grant], NOW), null);
});

test("a device that opens a link in time keeps it, with an access token and a grant", async () => {
  const { clock, token, visit } = await setup();
  const first = await visit({ kind: "page" });
  assert.equal(first.admitted, true);
  assert.equal(first.source, "window");
  const escaped = token.replace(/\./g, "\\.");
  assert.match(first.setCookies[0], new RegExp(`^browsish_access=[0-9A-Za-z]{12}; Path=/i/${escaped}; Max-Age=${ACCESS_TTL_SEC}; HttpOnly; SameSite=Lax; Secure$`));
  assert.match(first.setCookies[1], new RegExp(`^browsish_grant=[0-9A-Za-z]{12}; Path=/i/${escaped}; Max-Age=${GRANT_IDLE_TTL_SEC}; HttpOnly; SameSite=Lax; Secure$`));
  assert.equal(first.accessExpiresAt, NOW + ACCESS_TTL_SEC);
  const cookies = jar("bouncer_session=abc", first.setCookies);

  clock.now += LINK_TTL_SEC + 1;
  assert.equal((await visit()).admitted, false);
  // The access token opens every request under the link while it lasts.
  assert.deepEqual(await visit({ cookieHeader: cookies }), {
    admitted: true,
    device: first.device,
    accessExpiresAt: NOW + ACCESS_TTL_SEC,
    tokens: null,
    source: null,
    setCookies: [],
  });
  assert.equal((await visit({ accessParam: first.tokens.access })).admitted, true);

  // Once it runs out, a request needs a fresh one: a page load refreshes the grant for it.
  clock.now = NOW + ACCESS_TTL_SEC + 1;
  assert.equal((await visit({ cookieHeader: onlyAccess(cookies) })).admitted, false);
  assert.equal((await visit({ cookieHeader: cookies })).admitted, false);
  const page = await visit({ kind: "page", cookieHeader: cookies });
  assert.equal(page.source, "cookie");
  assert.equal(page.device, first.device);
  assert.notEqual(page.tokens.grant, first.tokens.grant);
  assert.equal((await visit({ cookieHeader: jar(cookies, page.setCookies) })).admitted, true);
});

test("within the window, only page loads and the token endpoint make a device", async () => {
  const { visit } = await setup();
  assert.deepEqual(await visit(), { admitted: true, device: null, accessExpiresAt: null, tokens: null, source: null, setCookies: [] });
  assert.equal((await visit({ kind: "token" })).source, "window");
});

test("an agent refreshes with the grant in the token endpoint's body, and gets no cookies", async () => {
  const { clock, visit } = await setup();
  const first = await visit({ kind: "page" });
  clock.now += 2 * ACCESS_TTL_SEC;
  const refreshed = await visit({ kind: "token", bodyGrant: first.tokens.grant });
  assert.equal(refreshed.source, "body");
  assert.equal(refreshed.device, first.device);
  assert.deepEqual(refreshed.setCookies, []);
  assert.equal((await visit({ accessParam: refreshed.tokens.access })).admitted, true);
  // The token endpoint takes no access token: it would make one credential out of two.
  assert.equal((await visit({ kind: "token", accessParam: refreshed.tokens.access })).admitted, false);
  // Once the new grant is used, the old one revokes the agent's device.
  const again = await visit({ kind: "token", bodyGrant: refreshed.tokens.grant });
  clock.now += REFRESH_GRACE_SEC;
  assert.equal((await visit({ kind: "token", bodyGrant: first.tokens.grant })).admitted, false);
  assert.equal((await visit({ kind: "token", bodyGrant: again.tokens.grant })).admitted, false);
  assert.equal((await visit({ accessParam: again.tokens.access })).admitted, false);
});

test("a revoked grant cookie is cleared", async () => {
  const { clock, token, visit } = await setup();
  const first = await visit({ kind: "page" });
  const stale = jar(null, first.setCookies);
  clock.now += LINK_TTL_SEC + 1;
  const second = await visit({ kind: "token", cookieHeader: stale });
  await visit({ kind: "token", cookieHeader: jar(stale, second.setCookies) });
  clock.now += REFRESH_GRACE_SEC;
  assert.deepEqual(await visit({ kind: "page", cookieHeader: withoutAccess(stale) }), {
    admitted: false,
    unavailable: false,
    setCookies: [`browsish_grant=; Path=/i/${token}; Max-Age=0; HttpOnly; SameSite=Lax; Secure`],
  });
});

test("grant storage out of reach is unavailable, not a refusal; a rate limit passes through", async () => {
  const { clock, grants, visit } = await setup();
  const first = await visit({ kind: "page" });
  clock.now += 2 * ACCESS_TTL_SEC;
  grants.refresh = async () => {
    throw new Error("Durable Object reset");
  };
  assert.deepEqual(await visit({ kind: "token", cookieHeader: jar(null, first.setCookies) }), {
    admitted: false,
    unavailable: true,
    setCookies: [],
  });
  grants.refresh = async () => {
    throw Object.assign(new Error("limited"), { name: "RateLimited" });
  };
  await assert.rejects(visit({ kind: "token", cookieHeader: jar(null, first.setCookies) }), { name: "RateLimited" });
});

test("credentials for one link open no other, and malformed ones are never looked up", async () => {
  const a = await setup();
  const b = await setup({ ...CAP, mode: "r" });
  const first = await a.visit({ kind: "page" });
  a.clock.now = b.clock.now = NOW + LINK_TTL_SEC + 1;
  const cookies = jar(null, first.setCookies);
  assert.equal((await b.visit({ cookieHeader: cookies })).admitted, false);
  assert.equal((await b.visit({ kind: "page", cookieHeader: cookies })).admitted, false);
  let lookups = 0;
  a.grants.checkAccess = async () => (lookups++, null);
  assert.equal((await a.visit({ accessParam: "not-a-short-token" })).admitted, false);
  assert.equal(lookups, 0);
});

test("the browser's signed-in owner opens its expired links and becomes a device", async () => {
  const { clock, visit } = await setup();
  clock.now += LINK_TTL_SEC + 1;
  const owner = await visit({ kind: "page", ownedBySession: true });
  assert.equal(owner.source, "window");
  assert.ok(owner.tokens);
});

test("a Home Screen app redeems its own grant, even starting with Safari's cookies", async () => {
  const { clock, token, grants, visit } = await setup();
  const safari = await visit({ kind: "page" });
  const safariCookies = jar(null, safari.setCookies);
  const startUrl = new URL(await homeScreenStartUrl(SECRET, token, grants, safari.device, safariCookies), "https://browsish.test");
  assert.equal(startUrl.pathname, `/i/${token}/`);
  const grantParam = startUrl.searchParams.get("device_grant");
  assert.match(grantParam, SHORT);

  // iOS copies Safari's cookies into the app at install; its first launch still becomes a device.
  clock.now += LINK_TTL_SEC + 1;
  const firstLaunch = await visit({ kind: "page", cookieHeader: safariCookies, grantParam });
  assert.equal(firstLaunch.source, "query");
  assert.notEqual(firstLaunch.device, safari.device);
  const appCookies = jar(safariCookies, firstLaunch.setCookies);

  // Every later launch replays the spent start URL grant: ignored, the app's cookies open it.
  clock.now += 2 * ACCESS_TTL_SEC;
  const later = await visit({ kind: "page", cookieHeader: appCookies, grantParam });
  assert.equal(later.source, "cookie");
  assert.equal(later.device, firstLaunch.device);
  // Safari keeps its own device.
  assert.equal((await visit({ kind: "page", cookieHeader: safariCookies })).device, safari.device);
  // Without the device's grant cookie (an access token in a URL), the start URL is the bare page.
  assert.equal(await homeScreenStartUrl(SECRET, token, grants, safari.device, onlyAccess(safariCookies)), `/i/${token}/`);
  assert.equal(await homeScreenStartUrl(SECRET, token, grants, null, safariCookies), `/i/${token}/`);
});

test("a start URL grant from another site is not redeemed", async () => {
  const { clock, token, grants, visit } = await setup();
  const holder = await visit({ kind: "page" });
  const grantParam = new URL(
    await homeScreenStartUrl(SECRET, token, grants, holder.device, jar(null, holder.setCookies)),
    "https://x",
  ).searchParams.get("device_grant");
  clock.now += LINK_TTL_SEC + 1;
  // Someone else's browser, sent the start URL by a page elsewhere: it must not become that device.
  assert.equal((await visit({ kind: "page", grantParam, directLaunch: false })).admitted, false);
  // The holder's own launch still redeems it.
  assert.equal((await visit({ kind: "page", grantParam })).source, "query");
});

test("legacy credentials keep working until the cutoff", async () => {
  const { clock, token, store, key, visit } = await setup();
  const legacy = await legacyDeviceGrant(SECRET, token);
  clock.now += LINK_TTL_SEC + 1;
  // The never-expiring grant: opens requests, and a page load trades it for a device.
  const asset = await visit({ cookieHeader: `browsish_grant=${legacy}` });
  assert.deepEqual([asset.admitted, asset.tokens], [true, null]);
  assert.equal((await visit({ grantParam: legacy })).admitted, true);
  const page = await visit({ kind: "page", cookieHeader: `browsish_grant=${legacy}` });
  assert.equal(page.source, "cookie");
  assert.match(page.tokens.grant, SHORT);

  // The first refresh tokens' signed credentials.
  const device = await store.issue(key, clock.now);
  const signedAccess = await signLegacyAccess(SECRET, token, device.family, clock.now + 100);
  assert.equal((await visit({ accessParam: signedAccess })).device, device.family);
  const signedGrant = await signLegacyGrant(SECRET, token, device.family, 0);
  const traded = await visit({ kind: "page", cookieHeader: `browsish_grant=${signedGrant}` });
  assert.equal(traded.device, device.family);
  assert.match(traded.tokens.grant, SHORT);

  clock.now = LEGACY_GRANTS_ACCEPTED_UNTIL_SEC + 1;
  assert.equal((await visit({ kind: "page", cookieHeader: `browsish_grant=${legacy}` })).admitted, false);
});

test("the link's credentials are stripped before a request reaches the browser", () => {
  assert.equal(withoutDeviceCredentials("a=1; browsish_grant=x; browsish_access=y; b=2"), "a=1; b=2");
  assert.equal(withoutDeviceCredentials("browsish_grant=x"), null);
  assert.equal(withoutDeviceCredentials(null), null);
  assert.equal(carriesDeviceCookies("a=1;browsish_access=y"), true);
  assert.equal(carriesDeviceCookies("a=1;b=2"), false);
  assert.equal(carriesDeviceCookies(null), false);
});
