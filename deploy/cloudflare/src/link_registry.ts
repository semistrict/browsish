// The link registry: what a short link (/i/<12 characters>/) opens. The link ID is a short token
// (short_token.ts) naming a record, so agents can copy it; the record lives in a Durable Object
// (BrowsishLinks, link_registry_do.ts) and is readable the moment it is minted, wherever the link
// is opened next.
//
// Records are spread over LINK_SHARDS objects. A link's first character names its shard, and a
// browser's links all go to the shard its instance ID hashes to. Minting the same link again
// while one is open for at least half its window (a dashboard rendered again, Share clicked
// twice) hands back that one rather than piling up records. Links nobody opened are forgotten a
// day after their window closes; opened ones stay, as their devices go on using them.
//
// A record never changes, so the Worker caches it (resolveShortLink), and an ID it does not know
// costs a rate-limited lookup (lookup_guard.ts): guessing IDs is held back by that, not length.

import {
  type AccessMode,
  type Capability,
  INSTANCE_ID_RE,
  isWellFormedTarget,
  LINK_TTL_SEC,
  type VerifiedLink,
} from "./capability_link.ts";
import type { SqlExec } from "./device_grants.ts";
import { BASE62, randomShortToken, SHORT_TOKEN_RE } from "./short_token.ts";

export const SHORT_LINK_RE = SHORT_TOKEN_RE;
/** How long after its window closes a link nobody opened is forgotten. */
export const UNOPENED_LINK_KEPT_SEC = 24 * 60 * 60;

/** A short link's record. */
export interface LinkRecord extends Capability {
  /** When the link stops opening on new devices (Unix seconds). */
  opensUntil: number;
}

/** Active share-link summary for one tab of the current browser boot. */
export interface SharedTabLinkSummary {
  tabId: number;
  canView: boolean;
  canControl: boolean;
  lockedSites: string[];
  unlocked: boolean;
  opened: boolean;
}

const BOOT_ID_RE = /^[0-9a-f]{16}$/;

/** The shard (one of BASE62's characters) holding a link. */
export function shardOfLink(id: string): string {
  return id[0];
}

/** The shard holding a browser's links: FNV-1a of its instance ID. */
export function shardOfInstance(instanceId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < instanceId.length; i++) {
    hash ^= instanceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return BASE62[hash % BASE62.length];
}

interface LinkRow {
  id: string;
  instance_id: string;
  mode: string;
  start_url: string | null;
  tab: string | null;
  site: string | null;
  opens_until: number;
}

function toRecord(row: LinkRow): LinkRecord {
  return {
    mode: row.mode as AccessMode,
    instanceId: row.instance_id,
    startUrl: row.start_url,
    tab: row.tab,
    site: row.site,
    opensUntil: row.opens_until,
  };
}

/** The links of one shard, in its Durable Object's SQLite storage. */
export class LinkStore {
  private readonly sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS links (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      start_url TEXT,
      tab TEXT,
      site TEXT,
      opens_until INTEGER NOT NULL,
      opened INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    // Shards made before links were locked to sites.
    const columns = sql.exec("PRAGMA table_info(links)").toArray() as { name: string }[];
    if (!columns.some((c) => c.name === "site")) {
      sql.exec("ALTER TABLE links ADD COLUMN site TEXT");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS links_instance ON links (instance_id, opens_until)");
    sql.exec("CREATE INDEX IF NOT EXISTS links_unopened ON links (opened, opens_until)");
  }

  /**
   * A link to `cap`, open for LINK_TTL_SEC: one still open for half that, or a new one whose ID
   * starts with this store's `shard`.
   */
  mint(shard: string, cap: Capability, now: number): string {
    if (!INSTANCE_ID_RE.test(cap.instanceId) || !isWellFormedTarget(cap)) {
      throw new Error("Malformed link capability");
    }
    const open = this.sql
      .exec(
        `SELECT id FROM links
         WHERE instance_id = ? AND mode = ? AND start_url IS ? AND tab IS ? AND site IS ?
           AND opens_until >= ?
         ORDER BY opens_until DESC LIMIT 1`,
        cap.instanceId,
        cap.mode,
        cap.startUrl,
        cap.tab,
        cap.site,
        now + LINK_TTL_SEC / 2,
      )
      .toArray() as { id: string }[];
    if (open[0]) return open[0].id;
    for (;;) {
      const id = randomShortToken(shard);
      const taken = this.sql.exec("SELECT 1 FROM links WHERE id = ?", id).toArray().length > 0;
      if (taken) continue;
      this.sql.exec(
        `INSERT INTO links (id, instance_id, mode, start_url, tab, site, opens_until, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        cap.instanceId,
        cap.mode,
        cap.startUrl,
        cap.tab,
        cap.site,
        now + LINK_TTL_SEC,
        now,
      );
      return id;
    }
  }

  get(id: string): LinkRecord | null {
    const rows = this.sql
      .exec(
        "SELECT id, instance_id, mode, start_url, tab, site, opens_until FROM links WHERE id = ?",
        id,
      )
      .toArray() as LinkRow[];
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Records that the link made a device, so it is kept once its window closes. */
  markOpened(id: string): void {
    this.sql.exec("UPDATE links SET opened = 1 WHERE id = ? AND opened = 0", id);
  }

  /** Forgets links nobody opened whose window closed over UNOPENED_LINK_KEPT_SEC ago. */
  collect(now: number): void {
    this.sql.exec(
      "DELETE FROM links WHERE opened = 0 AND opens_until < ?",
      now - UNOPENED_LINK_KEPT_SEC,
    );
  }

  /**
   * Tabs of `instanceId` in `bootId` that currently have at least one active share link
   * (either still inside its open window or already opened by a device).
   */
  listSharedTabs(instanceId: string, bootId: string, now: number): SharedTabLinkSummary[] {
    if (!INSTANCE_ID_RE.test(instanceId) || !BOOT_ID_RE.test(bootId)) {
      return [];
    }
    const prefix = `${bootId}.`;
    const rows = this.sql
      .exec(
        `SELECT tab, mode, site, opened FROM links
         WHERE instance_id = ? AND tab LIKE ? AND (opened = 1 OR opens_until >= ?)`,
        instanceId,
        `${prefix}%`,
        now,
      )
      .toArray() as { tab: string; mode: string; site: string | null; opened: number }[];

    const byTab = new Map<
      number,
      { canView: boolean; canControl: boolean; sites: Set<string>; unlocked: boolean; opened: boolean }
    >();
    for (const row of rows) {
      if (!row.tab?.startsWith(prefix)) continue;
      const rawId = row.tab.slice(prefix.length);
      if (!/^[1-9][0-9]{0,9}$/.test(rawId)) continue;
      const tabId = Number(rawId);
      let entry = byTab.get(tabId);
      if (!entry) {
        entry = {
          canView: false,
          canControl: false,
          sites: new Set<string>(),
          unlocked: false,
          opened: false,
        };
        byTab.set(tabId, entry);
      }
      if (row.mode === "rw") {
        entry.canControl = true;
        entry.canView = true;
      } else {
        entry.canView = true;
      }
      if (row.site) {
        entry.sites.add(row.site);
      } else {
        entry.unlocked = true;
      }
      if (row.opened) {
        entry.opened = true;
      }
    }

    return Array.from(byTab.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([tabId, entry]) => ({
        tabId,
        canView: entry.canView,
        canControl: entry.canControl,
        lockedSites: Array.from(entry.sites).sort(),
        unlocked: entry.unlocked,
        opened: entry.opened,
      }));
  }
}

/** The registry as the Worker reaches it (BrowsishLinks' RPC methods, by shard). */
export interface LinkRegistry {
  mint(shard: string, cap: Capability): Promise<string>;
  get(shard: string, id: string): Promise<LinkRecord | null>;
  markOpened(shard: string, id: string): Promise<void>;
  listSharedTabs?(shard: string, instanceId: string, bootId: string): Promise<SharedTabLinkSummary[]>;
}

/** Mints a short link to `cap` and returns its URL. */
export async function mintShortLinkUrl(
  registry: LinkRegistry,
  origin: string,
  cap: Capability,
): Promise<string> {
  return `${origin}/i/${await registry.mint(shardOfInstance(cap.instanceId), cap)}/`;
}

// Records never change, so an isolate keeps the ones it has looked up (most recent last).
const MAX_CACHED_LINKS = 4096;
const cachedLinks = new Map<string, LinkRecord>();

/**
 * What the short link `id` opens, if it exists. A link this isolate has not seen costs
 * `spendLookup` (the rate limit on unknown lookups) before the registry is asked.
 */
export async function resolveShortLink(
  registry: LinkRegistry,
  id: string,
  spendLookup: () => Promise<void>,
  now: number = Math.floor(Date.now() / 1000),
): Promise<VerifiedLink | null> {
  if (!SHORT_LINK_RE.test(id)) return null;
  let record = cachedLinks.get(id);
  if (record) {
    cachedLinks.delete(id);
  } else {
    await spendLookup();
    record = (await registry.get(shardOfLink(id), id)) ?? undefined;
    if (!record) return null;
    if (cachedLinks.size >= MAX_CACHED_LINKS) {
      cachedLinks.delete(cachedLinks.keys().next().value as string);
    }
  }
  cachedLinks.set(id, record);
  return { ...record, expired: now > record.opensUntil };
}
