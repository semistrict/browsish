import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LINK_TTL_SEC, mintLinkToken, verifyLinkToken } from "./src/capability_link.ts";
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
  signAccess,
  withoutDeviceCredentials,
} from "./src/device_grants.ts";

const SECRET = "test-shared-secret";
const NOW = 1_700_000_000; // before LEGACY_GRANTS_ACCEPTED_UNTIL_SEC
const CAP = { mode: "rw", instanceId: "u-0123456789-browser", startUrl: null, tab: null };

/** A Durable Object's SqlStorage, on node:sqlite. */
function memorySql() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query, ...bindings) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...bindings);
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

/** A browser: its grant store and the Worker's view of it, on a clock the test moves. */
function browser() {
  const clock = { now: NOW };
  const store = new DeviceGrantStore(memorySql());
  const grants = {
    issue: async (key) => store.issue(key, clock.now),
    refresh: async (key, family, generation, by) => store.refresh(key, family, generation, by, clock.now),
    homeScreenGrant: async (key, parent) => store.homeScreenGrant(key, parent, clock.now),
  };
  return { clock, store, grants };
}

/** Everything about one link: a browser, the link, and a client that keeps cookies. */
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

test("a grant works once: refreshing replaces it, and the device keeps the new one", () => {
  const { store } = browser();
  const issued = store.issue("link", NOW);
  assert.deepEqual(issued, { family: issued.family, generation: 0, expiresAt: NOW + GRANT_IDLE_TTL_SEC });
  const next = store.refresh("link", issued.family, 0, "device", NOW + 100);
  assert.deepEqual(next, { ok: true, grant: { family: issued.family, generation: 1, expiresAt: NOW + 100 + GRANT_IDLE_TTL_SEC } });
  // A request already under way with the replaced grant gets the same replacement.
  assert.deepEqual(store.refresh("link", issued.family, 0, "device", NOW + 100 + REFRESH_GRACE_SEC - 1), next);
  assert.equal(store.refresh("link", issued.family, 1, "device", NOW + 200).grant.generation, 2);
});

test("a device whose refresh response was lost tries again with its grant and gets a new one", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  const lost = store.refresh("link", family, 0, "device", NOW).grant;
  const retry = store.refresh("link", family, 0, "device", NOW + 3600);
  assert.equal(retry.grant.generation, 2);
  // The lost replacement stops working: whoever presents it holds a copy.
  assert.deepEqual(store.refresh("link", family, lost.generation, "device", NOW + 7200), { ok: false, reason: "reused" });
});

test("once its replacement is used, a replaced grant revokes the device", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  store.refresh("link", family, 0, "device", NOW);
  store.refresh("link", family, 1, "device", NOW + 3600);
  // A copy of grant 0 (a thief's, or the device's from before): the device is gone for both.
  assert.deepEqual(store.refresh("link", family, 0, "device", NOW + 3700), { ok: false, reason: "reused" });
  assert.deepEqual(store.refresh("link", family, 2, "device", NOW + 3701), { ok: false, reason: "revoked" });
});

test("a copied grant shows once both holders have refreshed", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  // The device refreshes, and later uses its new grant.
  store.refresh("link", family, 0, "device", NOW);
  store.refresh("link", family, 1, "device", NOW + 3600);
  // A thief who copied grant 1 before that refreshes with it: revoked.
  assert.equal(store.refresh("link", family, 1, "device", NOW + 3700).ok, true, "within the replaced-grant allowance");
  assert.deepEqual(store.refresh("link", family, 2, "device", NOW + 7300), { ok: false, reason: "reused" });
});

test("a grant unused for its idle lifetime expires; using it extends it", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  const day = 24 * 60 * 60;
  assert.equal(store.refresh("link", family, 0, "device", NOW + 29 * day).ok, true);
  assert.equal(store.refresh("link", family, 1, "device", NOW + 58 * day).ok, true);
  assert.deepEqual(store.refresh("link", family, 2, "device", NOW + 88 * day), { ok: false, reason: "expired" });
  // Expired devices are forgotten when the next one is issued.
  store.issue("link", NOW + 88 * day);
  assert.deepEqual(store.refresh("link", family, 2, "device", NOW + 88 * day), { ok: false, reason: "unknown" });
});

test("a grant belongs to one link, and a generation never issued is unknown", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  assert.deepEqual(store.refresh("other-link", family, 0, "device", NOW), { ok: false, reason: "unknown" });
  assert.deepEqual(store.refresh("link", family, 5, "device", NOW), { ok: false, reason: "unknown" });
});

test("a Home Screen start URL replaying its spent grant is ignored, not revoked", () => {
  const { store } = browser();
  const parent = store.issue("link", NOW);
  const { family } = store.homeScreenGrant("link", parent.family, NOW);
  assert.equal(store.refresh("link", family, 0, "start-url", NOW).grant.generation, 1);
  store.refresh("link", family, 1, "device", NOW + 3600);
  assert.deepEqual(store.refresh("link", family, 0, "start-url", NOW + 7200), { ok: false, reason: "stale" });
  assert.equal(store.refresh("link", family, 2, "device", NOW + 7200).ok, true);
});

test("only a Home Screen grant gets a start URL's leniency", () => {
  const { store } = browser();
  const { family } = store.issue("link", NOW);
  store.refresh("link", family, 0, "device", NOW);
  store.refresh("link", family, 1, "device", NOW + 3600);
  assert.deepEqual(store.refresh("link", family, 0, "start-url", NOW + 7200), { ok: false, reason: "reused" });
});

test("a device has one Home Screen grant waiting at a time", () => {
  const { store } = browser();
  const parent = store.issue("link", NOW);
  const waiting = store.homeScreenGrant("link", parent.family, NOW);
  assert.notEqual(waiting.family, parent.family);
  assert.deepEqual(store.homeScreenGrant("link", parent.family, NOW + 10), waiting);
  store.refresh("link", waiting.family, 0, "start-url", NOW + 20);
  const nextInstall = store.homeScreenGrant("link", parent.family, NOW + 30);
  assert.notEqual(nextInstall.family, waiting.family);
  assert.equal(store.homeScreenGrant("other-link", parent.family, NOW), null);
});

test("a device that opens a link in time keeps it, with an access token and a grant", async () => {
  const { clock, token, visit } = await setup();
  const first = await visit({ kind: "page" });
  assert.equal(first.admitted, true);
  assert.equal(first.source, "window");
  assert.equal(first.holdsGrant, true);
  const escaped = token.replace(/\./g, "\\.");
  assert.match(first.setCookies[0], new RegExp(`^browsish_access=a1\\.[^;]+; Path=/i/${escaped}; Max-Age=${ACCESS_TTL_SEC}; HttpOnly; SameSite=Lax; Secure$`));
  assert.match(first.setCookies[1], new RegExp(`^browsish_grant=g1\\.[^;]+; Path=/i/${escaped}; Max-Age=${GRANT_IDLE_TTL_SEC}; HttpOnly; SameSite=Lax; Secure$`));
  assert.equal(first.accessExpiresAt, NOW + ACCESS_TTL_SEC);
  const cookies = jar("bouncer_session=abc", first.setCookies);

  clock.now += LINK_TTL_SEC + 1;
  assert.equal((await visit()).admitted, false);
  // The access token opens every request under the link while it lasts, by signature alone.
  const access = await visit({ cookieHeader: cookies });
  assert.deepEqual(access, {
    admitted: true,
    device: first.device,
    holdsGrant: true,
    accessExpiresAt: NOW + ACCESS_TTL_SEC,
    tokens: null,
    source: null,
    setCookies: [],
  });
  // In a URL it opens requests too, but does not show the device's grant.
  const viaUrl = await visit({ accessParam: first.tokens.access });
  assert.deepEqual([viaUrl.admitted, viaUrl.holdsGrant], [true, false]);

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
  const asset = await visit();
  assert.deepEqual(asset, { admitted: true, device: null, holdsGrant: false, accessExpiresAt: null, tokens: null, source: null, setCookies: [] });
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
  const viaAccess = await visit({ kind: "token", accessParam: refreshed.tokens.access });
  assert.equal(viaAccess.admitted, false);
  // Once the new grant is used, the old one revokes the agent's device.
  const again = await visit({ kind: "token", bodyGrant: refreshed.tokens.grant });
  clock.now += REFRESH_GRACE_SEC;
  assert.equal((await visit({ kind: "token", bodyGrant: first.tokens.grant })).admitted, false);
  assert.equal((await visit({ kind: "token", bodyGrant: again.tokens.grant })).admitted, false);
});

test("a revoked grant cookie is cleared", async () => {
  const { clock, token, visit } = await setup();
  const first = await visit({ kind: "page" });
  const stale = jar(null, first.setCookies);
  clock.now += LINK_TTL_SEC + 1;
  const second = await visit({ kind: "token", cookieHeader: stale });
  await visit({ kind: "token", cookieHeader: jar(stale, second.setCookies) });
  clock.now += REFRESH_GRACE_SEC;
  const refused = await visit({ kind: "page", cookieHeader: withoutAccess(stale) });
  assert.deepEqual(refused, {
    admitted: false,
    unavailable: false,
    setCookies: [`browsish_grant=; Path=/i/${token}; Max-Age=0; HttpOnly; SameSite=Lax; Secure`],
  });
});

test("grant storage out of reach is unavailable, not a refusal", async () => {
  const { clock, grants, visit } = await setup();
  const first = await visit({ kind: "page" });
  clock.now += 2 * ACCESS_TTL_SEC;
  grants.refresh = async () => {
    throw new Error("Durable Object reset");
  };
  const refused = await visit({ kind: "token", cookieHeader: jar(null, first.setCookies) });
  assert.deepEqual(refused, { admitted: false, unavailable: true, setCookies: [] });
});

test("credentials for one link open no other, and forged ones open nothing", async () => {
  const a = await setup();
  const b = await setup({ ...CAP, mode: "r" });
  const first = await a.visit({ kind: "page" });
  a.clock.now = b.clock.now = NOW + LINK_TTL_SEC + 1;
  const cookies = jar(null, first.setCookies);
  assert.equal((await b.visit({ cookieHeader: cookies })).admitted, false);
  assert.equal((await b.visit({ kind: "page", cookieHeader: cookies })).admitted, false);
  const forged = `a1.${first.device}.${NOW + 10 * ACCESS_TTL_SEC}.${"A".repeat(43)}`;
  assert.equal((await a.visit({ accessParam: forged })).admitted, false);
  const otherSecret = await signAccess("another-secret", a.token, first.device, NOW + ACCESS_TTL_SEC);
  assert.equal((await a.visit({ accessParam: otherSecret })).admitted, false);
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
  const startUrl = new URL(await homeScreenStartUrl(SECRET, token, grants, safari.device), "https://browsish.test");
  assert.equal(startUrl.pathname, `/i/${token}/`);
  const grantParam = startUrl.searchParams.get("device_grant");
  assert.match(grantParam, /^g1\./);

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
  // Without a device, the start URL is the bare link page.
  assert.equal(await homeScreenStartUrl(SECRET, token, grants, null), `/i/${token}/`);
});

test("a start URL grant from another site is not redeemed", async () => {
  const { clock, token, grants, visit } = await setup();
  const holder = await visit({ kind: "page" });
  const grantParam = new URL(await homeScreenStartUrl(SECRET, token, grants, holder.device), "https://x")
    .searchParams.get("device_grant");
  clock.now += LINK_TTL_SEC + 1;
  // Someone else's browser, sent the start URL by a page elsewhere: it must not become that device.
  assert.equal((await visit({ kind: "page", grantParam, directLaunch: false })).admitted, false);
  // The holder's own launch still redeems it.
  assert.equal((await visit({ kind: "page", grantParam })).source, "query");
});

test("a legacy grant keeps working until the cutoff, and a page load trades it in", async () => {
  const { clock, token, visit } = await setup();
  const legacy = await legacyDeviceGrant(SECRET, token);
  clock.now += LINK_TTL_SEC + 1;
  const asset = await visit({ cookieHeader: `browsish_grant=${legacy}` });
  assert.deepEqual([asset.admitted, asset.tokens], [true, null]);
  assert.equal((await visit({ grantParam: legacy })).admitted, true);
  const page = await visit({ kind: "page", cookieHeader: `browsish_grant=${legacy}` });
  assert.equal(page.source, "cookie");
  assert.match(page.tokens.grant, /^g1\./);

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
