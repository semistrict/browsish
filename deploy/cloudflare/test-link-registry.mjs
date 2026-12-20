import assert from "node:assert/strict";
import test from "node:test";
import { LINK_TTL_SEC } from "@browsish/control-plane/capability_link";
import {
  LinkStore,
  mintShortLinkUrl,
  resolveShortLink,
  shardOfInstance,
  shardOfLink,
  UNOPENED_LINK_KEPT_SEC,
} from "@browsish/control-plane/link_registry";
import { lookupKey, lookupSpender, RateLimited } from "@browsish/control-plane/lookup_guard";
import { randomBase62 } from "@browsish/control-plane/short_token";
import { memorySql } from "./test-sql.mjs";

const NOW = 1_700_000_000;
const CAP = { mode: "rw", instanceId: "u-0123456789-browser", startUrl: "https://example.com/", tab: null, site: null };

/** The registry's shards, each a LinkStore, on a clock the test moves. */
function registry() {
  const clock = { now: NOW };
  const shards = new Map();
  const shard = (name) => {
    if (!shards.has(name)) shards.set(name, new LinkStore(memorySql()));
    return shards.get(name);
  };
  let gets = 0;
  return {
    clock,
    shards,
    get gets() {
      return gets;
    },
    mint: async (name, cap) => shard(name).mint(name, cap, clock.now),
    get: async (name, id) => (gets++, shard(name).get(id)),
    markOpened: async (name, id) => shard(name).markOpened(id),
  };
}

const free = async () => {};

test("a short link is 12 base62 characters, in its browser's shard, and opens what it was minted for", async () => {
  const r = registry();
  const url = await mintShortLinkUrl(r, "https://browsish.test", CAP);
  const id = /^https:\/\/browsish\.test\/i\/([0-9A-Za-z]{12})\/$/.exec(url)?.[1];
  assert.ok(id, url);
  assert.equal(shardOfLink(id), shardOfInstance(CAP.instanceId));
  assert.deepEqual(await resolveShortLink(r, id, free, NOW), { ...CAP, opensUntil: NOW + LINK_TTL_SEC, expired: false });
  assert.equal((await resolveShortLink(r, id, free, NOW + LINK_TTL_SEC + 1)).expired, true);
});

test("minting again while a link is open for half its window hands back the same one", async () => {
  const r = registry();
  const first = await mintShortLinkUrl(r, "https://x", CAP);
  r.clock.now += LINK_TTL_SEC / 2;
  assert.equal(await mintShortLinkUrl(r, "https://x", CAP), first);
  r.clock.now += 1;
  assert.notEqual(await mintShortLinkUrl(r, "https://x", CAP), first);
  // A different capability is a different link.
  assert.notEqual(await mintShortLinkUrl(r, "https://x", { ...CAP, mode: "r" }), first);
  const tab = { ...CAP, tab: "00000189abcdef01.7" };
  assert.notEqual(await mintShortLinkUrl(r, "https://x", tab), await mintShortLinkUrl(r, "https://x", CAP));
  // So is the same tab locked to a site, or to another one.
  const locked = await mintShortLinkUrl(r, "https://x", { ...tab, site: "github.com" });
  assert.notEqual(locked, await mintShortLinkUrl(r, "https://x", tab));
  assert.notEqual(locked, await mintShortLinkUrl(r, "https://x", { ...tab, site: "gitlab.com" }));
  assert.equal(locked, await mintShortLinkUrl(r, "https://x", { ...tab, site: "github.com" }));
});

test("a link locked to a site opens locked to it", async () => {
  const r = registry();
  const cap = { ...CAP, tab: "00000189abcdef01.7", site: "github.com" };
  const id = /\/i\/([0-9A-Za-z]{12})\/$/.exec(await mintShortLinkUrl(r, "https://x", cap))[1];
  assert.deepEqual(await resolveShortLink(r, id, free, NOW), { ...cap, opensUntil: NOW + LINK_TTL_SEC, expired: false });
});

test("a shard from before site locks gains the column and keeps its links", () => {
  const sql = memorySql();
  sql.exec(`CREATE TABLE links (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, mode TEXT NOT NULL, start_url TEXT, tab TEXT,
    opens_until INTEGER NOT NULL, opened INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  )`);
  sql.exec("INSERT INTO links VALUES ('aOldLink0000', ?, 'r', NULL, NULL, ?, 1, ?)", CAP.instanceId, NOW, NOW);
  const store = new LinkStore(sql);
  assert.equal(store.get("aOldLink0000").site, null);
  assert.equal(store.get(store.mint("a", { ...CAP, tab: "00000189abcdef01.7", site: "github.com" }, NOW)).site, "github.com");
});

test("links nobody opened are forgotten a day after their window; opened ones stay", async () => {
  const store = new LinkStore(memorySql());
  const unopened = store.mint("a", CAP, NOW);
  const opened = store.mint("a", { ...CAP, mode: "r" }, NOW);
  store.markOpened(opened);
  store.collect(NOW + LINK_TTL_SEC + UNOPENED_LINK_KEPT_SEC);
  assert.ok(store.get(unopened));
  store.collect(NOW + LINK_TTL_SEC + UNOPENED_LINK_KEPT_SEC + 1);
  assert.equal(store.get(unopened), null);
  assert.ok(store.get(opened));
});

test("a malformed capability is never stored", () => {
  const store = new LinkStore(memorySql());
  assert.throws(() => store.mint("a", { ...CAP, instanceId: "../x" }, NOW));
  assert.throws(() => store.mint("a", { ...CAP, tab: "7" }, NOW));
  assert.throws(() => store.mint("a", { ...CAP, site: "github.com" }, NOW), "a site without a tab");
  assert.throws(() => store.mint("a", { ...CAP, tab: "00000189abcdef01.7", site: "Git Hub" }, NOW));
});

test("an unknown link costs a lookup; a known one is cached and costs nothing", async () => {
  const r = registry();
  const url = await mintShortLinkUrl(r, "https://x", CAP);
  const id = url.split("/")[4];
  let spent = 0;
  const spend = async () => void spent++;
  await resolveShortLink(r, id, spend, NOW);
  await resolveShortLink(r, id, spend, NOW);
  assert.equal(spent, 1);
  assert.equal(await resolveShortLink(r, `${shardOfLink(id)}${randomBase62(11)}`, spend, NOW), null);
  assert.equal(spent, 2);
  // Not a short token at all: refused without a lookup.
  assert.equal(await resolveShortLink(r, "eyJ.header.sig", spend, NOW), null);
  assert.equal(spent, 2);
  // Out of budget: the lookup is refused before the registry is asked.
  const gets = r.gets;
  await assert.rejects(
    resolveShortLink(r, randomBase62(12), async () => {
      throw new RateLimited();
    }, NOW),
    RateLimited,
  );
  assert.equal(r.gets, gets);
});

test("lookups are charged per IPv4 address, or per IPv6 /64", async () => {
  const req = (ip) => new Request("https://x/", { headers: { "cf-connecting-ip": ip } });
  assert.equal(lookupKey(req("203.0.113.9")), "203.0.113.9");
  assert.equal(lookupKey(req("2001:db8:1:2:3:4:5:6")), "2001:db8:1:2::/64");
  assert.equal(lookupKey(req("2001:db8:1:2::9")), "2001:db8:1:2::/64");
  assert.equal(lookupKey(req("2001:db8::1")), "2001:db8:0:0::/64");
  assert.equal(lookupKey(req("2001:0DB8:0001:0002::")), "2001:db8:1:2::/64");

  const keys = [];
  let allow = true;
  const limiter = { limit: async ({ key }) => (keys.push(key), { success: allow }) };
  const spend = lookupSpender(limiter, req("203.0.113.9"));
  await spend();
  allow = false;
  await assert.rejects(spend(), RateLimited);
  assert.deepEqual(keys, ["203.0.113.9", "203.0.113.9"]);
  // Without a limiter (local tests), lookups are free.
  await lookupSpender(undefined, req("203.0.113.9"))();
});

test("listSharedTabs reports active and opened tab links for the current boot only", () => {
  const store = new LinkStore(memorySql());
  const boot = "00000189abcdef01";
  const otherBoot = "00000189abcdef02";

  // Whole-browser link and other boot's tab link must be excluded.
  store.mint("a", CAP, NOW);
  store.mint("a", { ...CAP, tab: `${otherBoot}.1`, site: "example.com" }, NOW);

  // Tab 2: locked view-only link, still inside open window.
  const t2View = store.mint("a", { ...CAP, mode: "r", tab: `${boot}.2`, site: "ycombinator.com" }, NOW);
  // Tab 5: unlocked control link, opened by a device (stays active even after window closes).
  const t5Ctrl = store.mint("a", { ...CAP, mode: "rw", tab: `${boot}.5`, site: null }, NOW);
  store.markOpened(t5Ctrl);

  assert.deepEqual(store.listSharedTabs(CAP.instanceId, boot, NOW), [
    {
      tabId: 2,
      canView: true,
      canControl: false,
      lockedSites: ["ycombinator.com"],
      unlocked: false,
      opened: false,
    },
    {
      tabId: 5,
      canView: true,
      canControl: true,
      lockedSites: [],
      unlocked: true,
      opened: true,
    },
  ]);

  // After the open window closes, unopened Tab 2 disappears while opened Tab 5 remains shared.
  assert.deepEqual(store.listSharedTabs(CAP.instanceId, boot, NOW + LINK_TTL_SEC + 1), [
    {
      tabId: 5,
      canView: true,
      canControl: true,
      lockedSites: [],
      unlocked: true,
      opened: true,
    },
  ]);
  assert.ok(t2View);
});
