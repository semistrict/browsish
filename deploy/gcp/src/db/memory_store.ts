// In-memory ControlPlaneStore implementation for unit/integration tests and local dev.

import crypto from "node:crypto";
import { base64UrlEncode } from "@bouncer/client";
import {
  computeDefaultUserInstanceId,
  computeUserInstancePrefix,
} from "@browsish/control-plane/auth";
import {
  maskTailscaleKey,
  type AccountIspEgressConfig,
  type AccountTailscaleInternalConfig,
  type AccountTailscalePublicConfig,
  type UserInstanceRecord,
  type UserRecordingRecord,
} from "@browsish/control-plane/account_types";
import {
  INSTANCE_ID_RE,
  isWellFormedTarget,
  LINK_TTL_SEC,
  type Capability,
} from "@browsish/control-plane/capability_link";
import {
  ACCESS_TTL_SEC,
  GRANT_IDLE_TTL_SEC,
  REFRESH_GRACE_SEC,
  type DeviceGrantBackend,
  type GrantRef,
  type IssuedDevice,
  type PresentedBy,
  type RefreshOutcome,
} from "@browsish/control-plane/device_grants";
import {
  UNOPENED_LINK_KEPT_SEC,
  type LinkRecord,
  type LinkRegistry,
  type SharedTabLinkSummary,
} from "@browsish/control-plane/link_registry";
import type { RateLimiter } from "@browsish/control-plane/lookup_guard";
import {
  computeBillableDeltaMs,
  resolveInitialQuotaTier,
  summarizeQuota,
  type ActiveLeaseRow,
  type QuotaTier,
  type UserQuotaSummary,
} from "@browsish/control-plane/quota";
import { randomShortToken, tokenHash } from "@browsish/control-plane/short_token";
import type { TailscaleExitNode } from "@browsish/control-plane/tailscale";
import type { StoredPushSubscription } from "@browsish/control-plane/webpush";
import type { ControlPlaneStore, GceVmRecord, GceVmState } from "./store.ts";

interface GrantRow {
  family: string;
  instanceId: string;
  linkKey: string;
  generation: number;
  replaced: number;
  rotatedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  homeScreen: boolean;
  homeScreenFamily: string | null;
  homeScreenGrant: string | null;
}

export class MemoryControlPlaneStore implements ControlPlaneStore {
  private readonly instances = new Map<string, Map<string, UserInstanceRecord>>();
  private readonly userKv = new Map<string, Map<string, string>>();
  private readonly recordings = new Map<string, Map<string, UserRecordingRecord>>();
  private readonly leases = new Map<string, Map<string, ActiveLeaseRow>>();
  private readonly links = new Map<string, LinkRecord & { opened: boolean; createdAt: number }>();
  private readonly grants = new Map<string, GrantRow>();
  private readonly grantTokens = new Map<string, { family: string; generation: number }>();
  private readonly accessTokens = new Map<
    string,
    { family: string; instanceId: string; linkKey: string; expiresAt: number }
  >();
  private readonly instanceState = new Map<string, Map<string, string>>();
  private readonly pushSubs = new Map<string, Map<string, StoredPushSubscription & { createdAt: number }>>();
  private readonly vms = new Map<string, GceVmRecord>();
  private readonly rateLimits = new Map<string, { windowStart: number; count: number }>();
  private readonly locks = new Map<string, Promise<unknown>>();

  async migrate(): Promise<void> {}
  async close(): Promise<void> {}

  private kvOf(userSub: string): Map<string, string> {
    let m = this.userKv.get(userSub);
    if (!m) {
      m = new Map();
      this.userKv.set(userSub, m);
    }
    return m;
  }

  private instancesOf(userSub: string): Map<string, UserInstanceRecord> {
    let m = this.instances.get(userSub);
    if (!m) {
      m = new Map();
      this.instances.set(userSub, m);
    }
    return m;
  }

  async getBrowser(userSub: string): Promise<UserInstanceRecord | null> {
    const prefix = await computeUserInstancePrefix(userSub);
    const list = await this.listInstances(userSub);
    return list.find((r) => r.instance_id.startsWith(prefix)) ?? null;
  }

  async getInstanceById(userSub: string, instanceId: string): Promise<UserInstanceRecord | null> {
    for (const rec of this.instancesOf(userSub).values()) {
      if (rec.instance_id === instanceId) return { ...rec };
    }
    return null;
  }

  async listInstances(userSub: string): Promise<UserInstanceRecord[]> {
    return [...this.instancesOf(userSub).values()]
      .sort((a, b) => b.last_opened_at - a.last_opened_at || b.created_at - a.created_at)
      .map((r) => ({ ...r }));
  }

  async ensureBrowser(params: {
    userSub: string;
    label?: string;
    startUrl?: string | null;
  }): Promise<{ record: UserInstanceRecord; created: boolean }> {
    const existing = await this.getBrowser(params.userSub);
    if (existing) return { record: existing, created: false };
    const now = Date.now();
    const record: UserInstanceRecord = {
      slug: "default",
      instance_id: await computeDefaultUserInstanceId(params.userSub),
      label: (params.label || "Browser").trim().slice(0, 64) || "Browser",
      start_url: params.startUrl ?? null,
      created_at: now,
      last_opened_at: now,
    };
    this.instancesOf(params.userSub).set(record.slug, record);
    return { record: { ...record }, created: true };
  }

  async renameInstance(userSub: string, slug: string, label: string): Promise<UserInstanceRecord | null> {
    const rec = this.instancesOf(userSub).get(slug);
    if (!rec) return null;
    rec.label = label.trim().slice(0, 64) || "Browser";
    return { ...rec };
  }

  async touchInstanceOpened(userSub: string, instanceId: string): Promise<void> {
    for (const rec of this.instancesOf(userSub).values()) {
      if (rec.instance_id === instanceId) rec.last_opened_at = Date.now();
    }
  }

  async deleteInstance(userSub: string, slug: string): Promise<UserInstanceRecord | null> {
    const m = this.instancesOf(userSub);
    const rec = m.get(slug);
    if (!rec) return null;
    m.delete(slug);
    return { ...rec };
  }

  private readQuota(userSub: string): {
    initialized: boolean;
    tier: QuotaTier;
    limitMs: number | null;
    usedMs: number;
  } {
    const kv = this.kvOf(userSub);
    const rawTier = kv.get("quota_tier");
    if (!rawTier) return { initialized: false, tier: "unlimited", limitMs: null, usedMs: 0 };
    const tier: QuotaTier = rawTier === "trial" ? "trial" : "unlimited";
    const rawLimit = kv.get("quota_limit_ms");
    const limitMs = tier === "trial" && rawLimit !== undefined ? Math.max(0, Number(rawLimit) || 0) : null;
    const usedMs = Math.max(0, Number(kv.get("quota_used_ms") ?? "0") || 0);
    return { initialized: true, tier, limitMs, usedMs };
  }

  private leasesOf(userSub: string): Map<string, ActiveLeaseRow> {
    let m = this.leases.get(userSub);
    if (!m) {
      m = new Map();
      this.leases.set(userSub, m);
    }
    return m;
  }

  private settle(userSub: string, nowMs: number): void {
    let delta = 0;
    for (const lease of this.leasesOf(userSub).values()) {
      delta += computeBillableDeltaMs(lease.last_billed_at, nowMs);
      lease.last_billed_at = nowMs;
    }
    if (delta > 0) {
      const q = this.readQuota(userSub);
      this.kvOf(userSub).set("quota_used_ms", String(q.usedMs + delta));
    }
  }

  private summarize(userSub: string, nowMs: number): UserQuotaSummary {
    const q = this.readQuota(userSub);
    return summarizeQuota({
      tier: q.tier,
      limitMs: q.limitMs,
      storedUsedMs: q.usedMs,
      activeLeases: [...this.leasesOf(userSub).values()],
      nowMs,
    });
  }

  async ensureQuota(params: {
    userSub: string;
    isAdmin: boolean;
    newUserLimitMinutes: number;
  }): Promise<UserQuotaSummary> {
    const kv = this.kvOf(params.userSub);
    const q = this.readQuota(params.userSub);
    if (params.isAdmin) {
      kv.set("quota_tier", "unlimited");
      kv.delete("quota_limit_ms");
    } else if (!q.initialized) {
      const init = resolveInitialQuotaTier({
        isPrivileged: false,
        existingInstanceCount: this.instancesOf(params.userSub).size,
        newUserLimitMinutes: params.newUserLimitMinutes,
      });
      kv.set("quota_tier", init.tier);
      if (init.limitMs !== null) kv.set("quota_limit_ms", String(init.limitMs));
      kv.set("quota_used_ms", "0");
    }
    return this.summarize(params.userSub, Date.now());
  }

  async getQuotaSummary(userSub: string): Promise<UserQuotaSummary> {
    return this.summarize(userSub, Date.now());
  }

  async checkAndStartLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }> {
    const now = Date.now();
    this.settle(userSub, now);
    const before = this.summarize(userSub, now);
    if (before.exhausted) return { allowed: false, summary: before };
    const m = this.leasesOf(userSub);
    const cur = m.get(instanceId);
    m.set(instanceId, { instance_id: instanceId, started_at: cur?.started_at ?? now, last_billed_at: now });
    return { allowed: true, summary: this.summarize(userSub, now) };
  }

  async heartbeatLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }> {
    const now = Date.now();
    this.settle(userSub, now);
    const summary = this.summarize(userSub, now);
    if (summary.exhausted) {
      this.leasesOf(userSub).delete(instanceId);
      return { allowed: false, summary: this.summarize(userSub, now) };
    }
    return { allowed: true, summary };
  }

  async endLease(userSub: string, instanceId: string): Promise<UserQuotaSummary> {
    const now = Date.now();
    this.settle(userSub, now);
    this.leasesOf(userSub).delete(instanceId);
    return this.summarize(userSub, now);
  }

  async getTailscaleInternalConfig(userSub: string): Promise<AccountTailscaleInternalConfig> {
    const raw = this.kvOf(userSub).get("tailscale_config");
    if (!raw) {
      return { configured: false, authKey: "", exitNode: "", version: 0, tailnetName: null, exitNodes: [], updatedAt: 0 };
    }
    const p = JSON.parse(raw) as Partial<AccountTailscaleInternalConfig>;
    return {
      configured: Boolean(p.authKey),
      authKey: p.authKey ?? "",
      exitNode: p.exitNode ?? "",
      version: Number(p.version ?? 0) || 0,
      tailnetName: p.tailnetName ?? null,
      exitNodes: Array.isArray(p.exitNodes) ? p.exitNodes : [],
      updatedAt: Number(p.updatedAt ?? 0) || 0,
    };
  }

  async getTailscalePublicConfig(userSub: string): Promise<AccountTailscalePublicConfig> {
    const cfg = await this.getTailscaleInternalConfig(userSub);
    return {
      configured: cfg.configured,
      keyHint: maskTailscaleKey(cfg.authKey),
      exitNode: cfg.exitNode,
      version: cfg.version,
      tailnetName: cfg.tailnetName,
      exitNodes: cfg.exitNodes,
      updatedAt: cfg.updatedAt,
    };
  }

  async setTailscaleConfig(
    userSub: string,
    params: { authKey?: string; exitNode?: string; tailnetName?: string | null; exitNodes?: TailscaleExitNode[] },
  ): Promise<AccountTailscalePublicConfig> {
    const cur = await this.getTailscaleInternalConfig(userSub);
    const next: AccountTailscaleInternalConfig = {
      configured: Boolean(params.authKey !== undefined ? params.authKey : cur.authKey),
      authKey: params.authKey !== undefined ? params.authKey : cur.authKey,
      exitNode: params.exitNode !== undefined ? params.exitNode : cur.exitNode,
      version: cur.version + 1,
      tailnetName: params.tailnetName !== undefined ? params.tailnetName : cur.tailnetName,
      exitNodes: params.exitNodes !== undefined ? params.exitNodes : cur.exitNodes,
      updatedAt: Date.now(),
    };
    this.kvOf(userSub).set("tailscale_config", JSON.stringify(next));
    return this.getTailscalePublicConfig(userSub);
  }

  async clearTailscaleConfig(userSub: string): Promise<AccountTailscalePublicConfig> {
    return this.setTailscaleConfig(userSub, { authKey: "", exitNode: "", tailnetName: null, exitNodes: [] });
  }

  async getIspEgressConfig(userSub: string): Promise<AccountIspEgressConfig> {
    const raw = this.kvOf(userSub).get("isp_egress_config");
    if (!raw) return { mode: "auto", version: 0, updatedAt: 0 };
    return JSON.parse(raw) as AccountIspEgressConfig;
  }

  async setIspEgressConfig(userSub: string, mode: string): Promise<AccountIspEgressConfig> {
    const cur = await this.getIspEgressConfig(userSub);
    const next: AccountIspEgressConfig = { mode, version: cur.version + 1, updatedAt: Date.now() };
    this.kvOf(userSub).set("isp_egress_config", JSON.stringify(next));
    return next;
  }

  private recsOf(userSub: string): Map<string, UserRecordingRecord> {
    let m = this.recordings.get(userSub);
    if (!m) {
      m = new Map();
      this.recordings.set(userSub, m);
    }
    return m;
  }

  async addRecording(userSub: string, rec: UserRecordingRecord): Promise<void> {
    this.recsOf(userSub).set(rec.recording_id, { ...rec });
  }

  async listRecordings(userSub: string, instanceId?: string): Promise<UserRecordingRecord[]> {
    return [...this.recsOf(userSub).values()]
      .filter((r) => !instanceId || r.instance_id === instanceId)
      .sort((a, b) => b.created_at - a.created_at);
  }

  async getRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null> {
    const r = this.recsOf(userSub).get(recordingId);
    return r ? { ...r } : null;
  }

  async deleteRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null> {
    const m = this.recsOf(userSub);
    const r = m.get(recordingId);
    if (!r) return null;
    m.delete(recordingId);
    return { ...r };
  }

  linkRegistry(): LinkRegistry {
    return {
      mint: async (shard: string, cap: Capability): Promise<string> => {
        if (!INSTANCE_ID_RE.test(cap.instanceId) || !isWellFormedTarget(cap)) {
          throw new Error("Malformed link capability");
        }
        const now = Math.floor(Date.now() / 1000);
        for (const [id, rec] of this.links.entries()) {
          if (
            rec.instanceId === cap.instanceId &&
            rec.mode === cap.mode &&
            rec.startUrl === cap.startUrl &&
            rec.tab === cap.tab &&
            rec.site === cap.site &&
            rec.opensUntil >= now + LINK_TTL_SEC / 2
          ) {
            return id;
          }
        }
        let id = randomShortToken(shard);
        while (this.links.has(id)) id = randomShortToken(shard);
        this.links.set(id, { ...cap, opensUntil: now + LINK_TTL_SEC, opened: false, createdAt: now });
        return id;
      },
      get: async (_shard: string, id: string): Promise<LinkRecord | null> => {
        const rec = this.links.get(id);
        if (!rec) return null;
        return {
          mode: rec.mode,
          instanceId: rec.instanceId,
          startUrl: rec.startUrl,
          tab: rec.tab,
          site: rec.site,
          opensUntil: rec.opensUntil,
        };
      },
      markOpened: async (_shard: string, id: string): Promise<void> => {
        const rec = this.links.get(id);
        if (rec) rec.opened = true;
      },
      listSharedTabs: async (_shard: string, instanceId: string, bootId: string): Promise<SharedTabLinkSummary[]> => {
        const now = Math.floor(Date.now() / 1000);
        const prefix = `${bootId}.`;
        const byTab = new Map<
          number,
          { canView: boolean; canControl: boolean; sites: Set<string>; unlocked: boolean; opened: boolean }
        >();
        for (const rec of this.links.values()) {
          if (rec.instanceId !== instanceId || !rec.tab?.startsWith(prefix)) continue;
          if (!rec.opened && rec.opensUntil < now) continue;
          const tabId = Number(rec.tab.slice(prefix.length));
          if (!Number.isInteger(tabId) || tabId <= 0) continue;
          let entry = byTab.get(tabId);
          if (!entry) {
            entry = { canView: false, canControl: false, sites: new Set(), unlocked: false, opened: false };
            byTab.set(tabId, entry);
          }
          entry.canView = true;
          if (rec.mode === "rw") entry.canControl = true;
          if (rec.site) entry.sites.add(rec.site);
          else entry.unlocked = true;
          if (rec.opened) entry.opened = true;
        }
        return Array.from(byTab.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([tabId, e]) => ({
            tabId,
            canView: e.canView,
            canControl: e.canControl,
            lockedSites: Array.from(e.sites).sort(),
            unlocked: e.unlocked,
            opened: e.opened,
          }));
      },
    };
  }

  async collectExpiredLinks(nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
    for (const [id, rec] of this.links.entries()) {
      if (!rec.opened && rec.opensUntil < nowSec - UNOPENED_LINK_KEPT_SEC) {
        this.links.delete(id);
      }
    }
  }

  deviceGrantsFor(instanceId: string): DeviceGrantBackend {
    const mint = async (
      linkKey: string,
      family: string,
      generation: number,
      expiresAt: number,
      now: number,
    ): Promise<IssuedDevice> => {
      const grant = randomShortToken();
      const access = randomShortToken();
      const [gHash, aHash] = await Promise.all([tokenHash(grant), tokenHash(access)]);
      const accessExpiresAt = now + ACCESS_TTL_SEC;
      this.grantTokens.set(gHash, { family, generation });
      this.accessTokens.set(aHash, { family, instanceId, linkKey, expiresAt: accessExpiresAt });
      return { family, tokens: { access, accessExpiresAt, grant, grantExpiresAt: expiresAt } };
    };

    const makeRow = (linkKey: string, now: number, homeScreen: boolean): GrantRow => {
      const family = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
      const row: GrantRow = {
        family,
        instanceId,
        linkKey,
        generation: 0,
        replaced: -1,
        rotatedAt: now,
        expiresAt: now + GRANT_IDLE_TTL_SEC,
        revokedAt: null,
        homeScreen,
        homeScreenFamily: null,
        homeScreenGrant: null,
      };
      this.grants.set(family, row);
      return row;
    };

    return {
      issue: async (linkKey: string): Promise<IssuedDevice> => {
        const now = Math.floor(Date.now() / 1000);
        const row = makeRow(linkKey, now, false);
        return mint(linkKey, row.family, 0, row.expiresAt, now);
      },
      refresh: async (linkKey: string, presented: GrantRef, presentedBy: PresentedBy): Promise<RefreshOutcome> => {
        const now = Math.floor(Date.now() / 1000);
        const ref =
          "token" in presented
            ? this.grantTokens.get(await tokenHash(presented.token)) ?? null
            : presented;
        if (!ref) return { ok: false, reason: "unknown" };
        const row = this.grants.get(ref.family);
        if (!row || row.instanceId !== instanceId || row.linkKey !== linkKey || ref.generation > row.generation) {
          return { ok: false, reason: "unknown" };
        }
        if (row.revokedAt !== null) return { ok: false, reason: "revoked" };
        if (row.expiresAt <= now) return { ok: false, reason: "expired" };
        const inGrace = now - row.rotatedAt < REFRESH_GRACE_SEC;

        const rotate = async (replaced: number, nextGen: number): Promise<RefreshOutcome> => {
          row.generation = nextGen;
          row.replaced = replaced;
          row.rotatedAt = now;
          row.expiresAt = now + GRANT_IDLE_TTL_SEC;
          return { ok: true, device: await mint(linkKey, row.family, nextGen, row.expiresAt, now) };
        };
        const current = async (): Promise<RefreshOutcome> => ({
          ok: true,
          device: await mint(linkKey, row.family, row.generation, row.expiresAt, now),
        });

        if (presentedBy === "start-url" && row.homeScreen && ref.generation === 0) {
          if (row.generation === 0) return rotate(0, 1);
          if (row.replaced === 0 && inGrace) return current();
          return { ok: false, reason: "stale" };
        }
        if (ref.generation === row.generation) return rotate(ref.generation, row.generation + 1);
        if (ref.generation === row.replaced) {
          return inGrace ? current() : rotate(ref.generation, row.generation + 1);
        }
        row.revokedAt = now;
        for (const [h, a] of this.accessTokens.entries()) {
          if (a.family === row.family) this.accessTokens.delete(h);
        }
        return { ok: false, reason: "reused" };
      },
      checkAccess: async (linkKey: string, access: string) => {
        const now = Math.floor(Date.now() / 1000);
        const entry = this.accessTokens.get(await tokenHash(access));
        if (!entry || entry.instanceId !== instanceId || entry.linkKey !== linkKey || entry.expiresAt <= now) {
          return null;
        }
        const row = this.grants.get(entry.family);
        if (!row || row.revokedAt !== null) return null;
        return { family: entry.family, expiresAt: entry.expiresAt };
      },
      homeScreenGrant: async (linkKey: string, parent: string, presentedGrants: string[]) => {
        const now = Math.floor(Date.now() / 1000);
        const row = this.grants.get(parent);
        if (!row || row.instanceId !== instanceId || row.linkKey !== linkKey || row.revokedAt !== null || row.expiresAt <= now) {
          return null;
        }
        const hashes = await Promise.all(presentedGrants.map(tokenHash));
        const holds = hashes.some((h) => {
          const t = this.grantTokens.get(h);
          return t?.family === parent && (t.generation === row.generation || t.generation === row.replaced);
        });
        if (!holds) return null;
        if (row.homeScreenFamily && row.homeScreenGrant) {
          const w = this.grants.get(row.homeScreenFamily);
          if (w && w.generation === 0 && w.revokedAt === null && w.expiresAt > now) {
            return row.homeScreenGrant;
          }
        }
        const child = makeRow(linkKey, now, true);
        const grant = randomShortToken();
        this.grantTokens.set(await tokenHash(grant), { family: child.family, generation: 0 });
        row.homeScreenFamily = child.family;
        row.homeScreenGrant = grant;
        return grant;
      },
    };
  }

  private stateMapOf(instanceId: string): Map<string, string> {
    let m = this.instanceState.get(instanceId);
    if (!m) {
      m = new Map();
      this.instanceState.set(instanceId, m);
    }
    return m;
  }

  async getInstanceState(instanceId: string, key: string): Promise<string | null> {
    return this.stateMapOf(instanceId).get(key) ?? null;
  }

  async getInstanceStateMap(instanceId: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.stateMapOf(instanceId).entries());
  }

  async setInstanceState(instanceId: string, key: string, value: string): Promise<void> {
    this.stateMapOf(instanceId).set(key, value);
  }

  async deleteInstanceState(instanceId: string, key: string): Promise<void> {
    this.stateMapOf(instanceId).delete(key);
  }

  async allocatePlacementToken(instanceId: string): Promise<number> {
    const m = this.stateMapOf(instanceId);
    const next = (Number(m.get("volume_placement_token") ?? "0") || 0) + 1;
    m.set("volume_placement_token", String(next));
    return next;
  }

  async clearInstanceAllState(instanceId: string): Promise<void> {
    this.instanceState.delete(instanceId);
    this.pushSubs.delete(instanceId);
    for (const [id, l] of this.links.entries()) {
      if (l.instanceId === instanceId) this.links.delete(id);
    }
    for (const [f, g] of this.grants.entries()) {
      if (g.instanceId === instanceId) this.grants.delete(f);
    }
  }

  async listPushSubscriptions(instanceId: string): Promise<StoredPushSubscription[]> {
    const m = this.pushSubs.get(instanceId);
    if (!m) return [];
    return [...m.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ endpoint, p256dh, auth }) => ({ endpoint, p256dh, auth }));
  }

  async upsertPushSubscription(
    instanceId: string,
    sub: StoredPushSubscription,
    maxCount = 16,
  ): Promise<void> {
    let m = this.pushSubs.get(instanceId);
    if (!m) {
      m = new Map();
      this.pushSubs.set(instanceId, m);
    }
    m.set(sub.endpoint, { ...sub, createdAt: Date.now() });
    const sorted = [...m.values()].sort((a, b) => b.createdAt - a.createdAt);
    for (const extra of sorted.slice(maxCount)) m.delete(extra.endpoint);
  }

  async deletePushSubscription(instanceId: string, endpoint: string): Promise<void> {
    this.pushSubs.get(instanceId)?.delete(endpoint);
  }

  async consumeRateLimit(key: string, limit: number, periodSec: number): Promise<boolean> {
    const nowSec = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(nowSec / periodSec) * periodSec;
    const cur = this.rateLimits.get(key);
    const nextCount = cur && cur.windowStart === windowStart ? cur.count + 1 : 1;
    this.rateLimits.set(key, { windowStart, count: nextCount });
    return nextCount <= limit;
  }

  lookupLimiter(limit = 100, periodSec = 60): RateLimiter {
    return {
      limit: async ({ key }) => ({
        success: await this.consumeRateLimit(`lookup:${key}`, limit, periodSec),
      }),
    };
  }

  async insertVm(
    vm: Omit<GceVmRecord, "createdAt" | "lastHeartbeatAt"> & { createdAt?: number },
  ): Promise<GceVmRecord> {
    const now = vm.createdAt ?? Date.now();
    const rec: GceVmRecord = { ...vm, createdAt: now, lastHeartbeatAt: now };
    this.vms.set(rec.vmName, rec);
    return { ...rec };
  }

  async claimWarmVm(instanceId: string, imageRef?: string | null): Promise<GceVmRecord | null> {
    const candidates = [...this.vms.values()]
      .filter(
        (v) =>
          v.state === "warm" &&
          v.instanceId === null &&
          v.internalIp !== null &&
          (!imageRef || !v.imageRef || v.imageRef === imageRef),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    const chosen = candidates[0];
    if (!chosen) return null;
    chosen.state = "assigned";
    chosen.instanceId = instanceId;
    chosen.assignedAt = Date.now();
    chosen.lastHeartbeatAt = Date.now();
    return { ...chosen };
  }

  async getVmByName(vmName: string): Promise<GceVmRecord | null> {
    const v = this.vms.get(vmName);
    return v ? { ...v } : null;
  }

  async getVmForInstance(instanceId: string): Promise<GceVmRecord | null> {
    for (const v of this.vms.values()) {
      if (v.instanceId === instanceId && ["provisioning", "assigned", "stopping"].includes(v.state)) {
        return { ...v };
      }
    }
    return null;
  }

  async listVms(states?: GceVmState[]): Promise<GceVmRecord[]> {
    return [...this.vms.values()]
      .filter((v) => !states || states.length === 0 || states.includes(v.state))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((v) => ({ ...v }));
  }

  async updateVm(
    vmName: string,
    patch: Partial<
      Pick<
        GceVmRecord,
        "state" | "internalIp" | "externalIp" | "instanceId" | "imageRef" | "bootId" | "assignedAt" | "lastHeartbeatAt"
      >
    >,
  ): Promise<GceVmRecord | null> {
    const v = this.vms.get(vmName);
    if (!v) return null;
    Object.assign(v, patch);
    return { ...v };
  }

  async deleteVmRecord(vmName: string): Promise<void> {
    this.vms.delete(vmName);
  }

  async withInstanceLock<T>(instanceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(instanceId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(instanceId, next.catch(() => {}));
    return next;
  }
}
