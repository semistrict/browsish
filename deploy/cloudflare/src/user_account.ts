// Per-user SQLite Durable Object (one per Bouncer `sub`) managing a user's
// single persistent browser, recordings, quota, and Tailscale config.
// Bouncer sessions themselves live in the SDK's sealed session cookie.

import { DurableObject } from "cloudflare:workers";
import {
  computeDefaultUserInstanceId,
  computeUserInstancePrefix,
} from "./auth.ts";
import {
  computeBillableDeltaMs,
  resolveInitialQuotaTier,
  summarizeQuota,
  type ActiveLeaseRow,
  type QuotaTier,
  type UserQuotaSummary,
} from "./quota.ts";
import type { TailscaleExitNode } from "./tailscale.ts";

export const MAX_INSTANCES_PER_USER = 1;

export type UserInstanceRecord = {
  slug: string;
  instance_id: string;
  label: string;
  start_url: string | null;
  created_at: number;
  last_opened_at: number;
};

export type UserRecordingRecord = {
  recording_id: string;
  instance_id: string;
  instance_slug: string;
  instance_label: string;
  r2_key: string;
  format: string;
  content_type: string;
  size_bytes: number;
  duration_ms: number;
  fps: number;
  created_at: number;
};

export type AccountTailscaleInternalConfig = {
  configured: boolean;
  authKey: string;
  exitNode: string;
  version: number;
  tailnetName: string | null;
  exitNodes: TailscaleExitNode[];
  updatedAt: number;
};

export type AccountTailscalePublicConfig = {
  configured: boolean;
  keyHint: string | null;
  exitNode: string;
  version: number;
  tailnetName: string | null;
  exitNodes: TailscaleExitNode[];
  updatedAt: number;
};

export type AccountIspEgressConfig = {
  mode: string;
  version: number;
  updatedAt: number;
};

function maskTailscaleKey(authKey: string): string | null {
  if (!authKey) return null;
  if (authKey.length <= 14) return `${authKey.slice(0, 6)}••••`;
  return `${authKey.slice(0, 12)}••••${authKey.slice(-4)}`;
}

/** auth_state key that held the user's Bouncer refresh token before the SDK session layer. */
const LEGACY_REFRESH_TOKEN_KEY = "refresh_token";

export class BrowsishUser extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS user_instances (
          slug TEXT PRIMARY KEY,
          instance_id TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL,
          start_url TEXT,
          created_at INTEGER NOT NULL,
          last_opened_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS user_recordings (
          recording_id TEXT PRIMARY KEY,
          instance_id TEXT NOT NULL,
          instance_slug TEXT NOT NULL,
          instance_label TEXT NOT NULL,
          r2_key TEXT NOT NULL,
          format TEXT NOT NULL,
          content_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          fps INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS browser_usage_leases (
          instance_id TEXT PRIMARY KEY,
          started_at INTEGER NOT NULL,
          last_billed_at INTEGER NOT NULL
        );
      `);
      // Drop the refresh token stored by the pre-SDK session code, so no dead secret lingers.
      this.ctx.storage.sql.exec("DELETE FROM auth_state WHERE key = ?", LEGACY_REFRESH_TOKEN_KEY);
    });
  }

  private getAuthValue(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM auth_state WHERE key = ?", key)
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setAuthValue(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO auth_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  private deleteAuthValue(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM auth_state WHERE key = ?", key);
  }

  async getBrowser(userSub: string): Promise<UserInstanceRecord | null> {
    const prefix = await computeUserInstancePrefix(userSub);
    const rows = this.ctx.storage.sql
      .exec<UserInstanceRecord>(
        `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
         FROM user_instances
         ORDER BY last_opened_at DESC, created_at DESC`,
      )
      .toArray();
    return rows.find((r) => r.instance_id.startsWith(prefix)) ?? null;
  }

  async getInstanceById(instanceId: string): Promise<UserInstanceRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<UserInstanceRecord>(
        `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
         FROM user_instances
         WHERE instance_id = ?`,
        instanceId,
      )
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private listActiveLeases(): ActiveLeaseRow[] {
    return this.ctx.storage.sql
      .exec<ActiveLeaseRow>(
        "SELECT instance_id, started_at, last_billed_at FROM browser_usage_leases",
      )
      .toArray();
  }

  private readQuotaState(): {
    initialized: boolean;
    tier: QuotaTier;
    limitMs: number | null;
    usedMs: number;
  } {
    const rawTier = this.getAuthValue("quota_tier");
    if (!rawTier) {
      return { initialized: false, tier: "unlimited", limitMs: null, usedMs: 0 };
    }
    const tier: QuotaTier = rawTier === "trial" ? "trial" : "unlimited";
    const rawLimit = this.getAuthValue("quota_limit_ms");
    const limitMs =
      tier === "trial" && rawLimit !== null ? Math.max(0, Number(rawLimit) || 0) : null;
    const usedMs = Math.max(0, Number(this.getAuthValue("quota_used_ms") ?? "0") || 0);
    return { initialized: true, tier, limitMs, usedMs };
  }

  private settleAllLeases(nowMs: number): void {
    const leases = this.listActiveLeases();
    if (leases.length === 0) return;
    let deltaTotal = 0;
    for (const lease of leases) {
      deltaTotal += computeBillableDeltaMs(lease.last_billed_at, nowMs);
      this.ctx.storage.sql.exec(
        "UPDATE browser_usage_leases SET last_billed_at = ? WHERE instance_id = ?",
        nowMs,
        lease.instance_id,
      );
    }
    if (deltaTotal > 0) {
      const prev = Math.max(0, Number(this.getAuthValue("quota_used_ms") ?? "0") || 0);
      this.setAuthValue("quota_used_ms", String(prev + deltaTotal));
    }
  }

  async ensureQuota(params: {
    isPrivileged: boolean;
    newUserLimitMinutes: number;
    nowMs?: number;
  }): Promise<UserQuotaSummary> {
    const nowMs = params.nowMs ?? Date.now();
    const state = this.readQuotaState();
    if (params.isPrivileged) {
      if (!state.initialized || state.tier !== "unlimited") {
        this.setAuthValue("quota_tier", "unlimited");
        this.deleteAuthValue("quota_limit_ms");
      }
      return this.getQuotaSummary(nowMs);
    }
    if (!state.initialized) {
      const existingRows = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM user_instances")
        .toArray();
      const existingCount = existingRows[0]?.c ?? 0;
      const resolved = resolveInitialQuotaTier({
        isPrivileged: false,
        existingInstanceCount: existingCount,
        newUserLimitMinutes: params.newUserLimitMinutes,
      });
      this.setAuthValue("quota_tier", resolved.tier);
      if (resolved.limitMs !== null) {
        this.setAuthValue("quota_limit_ms", String(resolved.limitMs));
      } else {
        this.deleteAuthValue("quota_limit_ms");
      }
      if (this.getAuthValue("quota_used_ms") === null) {
        this.setAuthValue("quota_used_ms", "0");
      }
    }
    return this.getQuotaSummary(nowMs);
  }

  async getQuotaSummary(nowMs = Date.now()): Promise<UserQuotaSummary> {
    const state = this.readQuotaState();
    return summarizeQuota({
      tier: state.tier,
      limitMs: state.limitMs,
      storedUsedMs: state.usedMs,
      activeLeases: this.listActiveLeases(),
      nowMs,
    });
  }

  async checkAndStartLease(
    instanceId: string,
    nowMs = Date.now(),
  ): Promise<{ allowed: boolean; quota: UserQuotaSummary }> {
    this.settleAllLeases(nowMs);
    const quota = await this.getQuotaSummary(nowMs);
    if (quota.tier === "trial" && quota.exhausted) {
      return { allowed: false, quota };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO browser_usage_leases (instance_id, started_at, last_billed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(instance_id) DO UPDATE SET last_billed_at = excluded.last_billed_at`,
      instanceId,
      nowMs,
      nowMs,
    );
    return { allowed: true, quota };
  }

  async heartbeatLease(
    instanceId: string,
    nowMs = Date.now(),
  ): Promise<{ allowed: boolean; quota: UserQuotaSummary }> {
    const rows = this.ctx.storage.sql
      .exec<ActiveLeaseRow>(
        "SELECT instance_id, started_at, last_billed_at FROM browser_usage_leases WHERE instance_id = ?",
        instanceId,
      )
      .toArray();
    if (rows.length > 0) {
      const delta = computeBillableDeltaMs(rows[0].last_billed_at, nowMs);
      if (delta > 0) {
        const prev = Math.max(0, Number(this.getAuthValue("quota_used_ms") ?? "0") || 0);
        this.setAuthValue("quota_used_ms", String(prev + delta));
      }
      this.ctx.storage.sql.exec(
        "UPDATE browser_usage_leases SET last_billed_at = ? WHERE instance_id = ?",
        nowMs,
        instanceId,
      );
    } else {
      this.ctx.storage.sql.exec(
        "INSERT INTO browser_usage_leases (instance_id, started_at, last_billed_at) VALUES (?, ?, ?)",
        instanceId,
        nowMs,
        nowMs,
      );
    }
    const quota = await this.getQuotaSummary(nowMs);
    return { allowed: !(quota.tier === "trial" && quota.exhausted), quota };
  }

  async endLease(instanceId: string, nowMs = Date.now()): Promise<UserQuotaSummary> {
    const rows = this.ctx.storage.sql
      .exec<ActiveLeaseRow>(
        "SELECT instance_id, started_at, last_billed_at FROM browser_usage_leases WHERE instance_id = ?",
        instanceId,
      )
      .toArray();
    if (rows.length > 0) {
      const delta = computeBillableDeltaMs(rows[0].last_billed_at, nowMs);
      if (delta > 0) {
        const prev = Math.max(0, Number(this.getAuthValue("quota_used_ms") ?? "0") || 0);
        this.setAuthValue("quota_used_ms", String(prev + delta));
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM browser_usage_leases WHERE instance_id = ?",
        instanceId,
      );
    }
    return this.getQuotaSummary(nowMs);
  }

  async ensureBrowser(params: {
    userSub: string;
    startUrl?: string | null;
  }): Promise<
    { ok: true; instance: UserInstanceRecord; created: boolean } | { ok: false; error: string; status: number }
  > {
    const existing = await this.getBrowser(params.userSub);
    if (existing) {
      return { ok: true, instance: existing, created: false };
    }

    const quota = await this.getQuotaSummary();
    if (quota.tier === "trial" && quota.exhausted) {
      const mins = Math.round((quota.limitMs ?? 600_000) / 60_000);
      return {
        ok: false,
        error: `Free trial limit reached (${mins} browser minutes used).`,
        status: 403,
      };
    }

    const instanceId = await computeDefaultUserInstanceId(params.userSub);
    const now = Date.now();
    const record: UserInstanceRecord = {
      slug: "default",
      instance_id: instanceId,
      label: "Browser",
      start_url: params.startUrl ?? null,
      created_at: now,
      last_opened_at: now,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO user_instances (slug, instance_id, label, start_url, created_at, last_opened_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET
         instance_id = excluded.instance_id,
         label = excluded.label,
         start_url = excluded.start_url,
         last_opened_at = excluded.last_opened_at`,
      record.slug,
      record.instance_id,
      record.label,
      record.start_url,
      record.created_at,
      record.last_opened_at,
    );

    return { ok: true, instance: record, created: true };
  }

  async touchBrowser(userSub: string): Promise<UserInstanceRecord | null> {
    const existing = await this.getBrowser(userSub);
    if (!existing) return null;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE user_instances SET last_opened_at = ? WHERE instance_id = ?",
      now,
      existing.instance_id,
    );
    return { ...existing, last_opened_at: now };
  }

  async recordBrowserVisit(params: {
    userSub: string;
    instanceId: string;
  }): Promise<UserInstanceRecord | null> {
    const primary = await this.getBrowser(params.userSub);
    if (!primary || primary.instance_id !== params.instanceId) {
      return null;
    }
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE user_instances SET last_opened_at = ? WHERE instance_id = ?",
      now,
      primary.instance_id,
    );
    return { ...primary, last_opened_at: now };
  }

  private readAccountTailscale(): AccountTailscaleInternalConfig {
    const raw = this.getAuthValue("tailscale_config");
    if (!raw) {
      return {
        configured: false,
        authKey: "",
        exitNode: "",
        version: 0,
        tailnetName: null,
        exitNodes: [],
        updatedAt: 0,
      };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<AccountTailscaleInternalConfig>;
      const authKey = typeof parsed.authKey === "string" ? parsed.authKey : "";
      return {
        configured: Boolean(authKey),
        authKey,
        exitNode: typeof parsed.exitNode === "string" ? parsed.exitNode : "",
        version: typeof parsed.version === "number" && Number.isFinite(parsed.version) ? parsed.version : 0,
        tailnetName: typeof parsed.tailnetName === "string" ? parsed.tailnetName : null,
        exitNodes: Array.isArray(parsed.exitNodes) ? parsed.exitNodes : [],
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return {
        configured: false,
        authKey: "",
        exitNode: "",
        version: 0,
        tailnetName: null,
        exitNodes: [],
        updatedAt: 0,
      };
    }
  }

  private toPublicTailscale(cfg: AccountTailscaleInternalConfig): AccountTailscalePublicConfig {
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

  async getTailscaleConfig(): Promise<AccountTailscalePublicConfig> {
    return this.toPublicTailscale(this.readAccountTailscale());
  }

  async getTailscaleInternalConfig(): Promise<AccountTailscaleInternalConfig> {
    return this.readAccountTailscale();
  }

  async setTailscaleConfig(params: {
    authKey?: string;
    exitNode?: string;
  }): Promise<AccountTailscalePublicConfig> {
    const current = this.readAccountTailscale();
    const nextAuthKey =
      params.authKey !== undefined && params.authKey.length > 0
        ? params.authKey
        : current.authKey;
    const nextExitNode =
      params.exitNode !== undefined ? params.exitNode : current.exitNode;
    const next: AccountTailscaleInternalConfig = {
      configured: Boolean(nextAuthKey),
      authKey: nextAuthKey,
      exitNode: nextExitNode,
      version: current.version + 1,
      tailnetName:
        params.authKey && params.authKey !== current.authKey ? null : current.tailnetName,
      exitNodes:
        params.authKey && params.authKey !== current.authKey ? [] : current.exitNodes,
      updatedAt: Date.now(),
    };
    this.setAuthValue("tailscale_config", JSON.stringify(next));
    return this.toPublicTailscale(next);
  }

  async updateCachedTailscaleInfo(params: {
    tailnetName?: string | null;
    exitNodes?: TailscaleExitNode[];
    exitNode?: string;
  }): Promise<AccountTailscalePublicConfig> {
    const current = this.readAccountTailscale();
    if (!current.configured) {
      return this.toPublicTailscale(current);
    }
    const next: AccountTailscaleInternalConfig = {
      ...current,
      tailnetName:
        params.tailnetName !== undefined ? params.tailnetName : current.tailnetName,
      exitNodes: params.exitNodes !== undefined ? params.exitNodes : current.exitNodes,
      exitNode: params.exitNode !== undefined ? params.exitNode : current.exitNode,
    };
    this.setAuthValue("tailscale_config", JSON.stringify(next));
    return this.toPublicTailscale(next);
  }

  async clearTailscaleConfig(): Promise<AccountTailscalePublicConfig> {
    const current = this.readAccountTailscale();
    const next: AccountTailscaleInternalConfig = {
      configured: false,
      authKey: "",
      exitNode: "",
      version: current.version + 1,
      tailnetName: null,
      exitNodes: [],
      updatedAt: Date.now(),
    };
    this.setAuthValue("tailscale_config", JSON.stringify(next));
    return this.toPublicTailscale(next);
  }

  async getIspEgressConfig(): Promise<AccountIspEgressConfig> {
    const raw = this.getAuthValue("isp_egress_config");
    if (!raw) {
      return { mode: "auto", version: 0, updatedAt: 0 };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<AccountIspEgressConfig>;
      const mode = typeof parsed.mode === "string" && parsed.mode.trim() ? parsed.mode.trim() : "auto";
      const version =
        typeof parsed.version === "number" && Number.isFinite(parsed.version)
          ? Math.max(0, Math.floor(parsed.version))
          : 0;
      const updatedAt =
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0;
      return { mode, version, updatedAt };
    } catch {
      return { mode: "auto", version: 0, updatedAt: 0 };
    }
  }

  async setIspEgressConfig(mode: string): Promise<AccountIspEgressConfig> {
    const current = await this.getIspEgressConfig();
    const cleaned = mode.trim() || "auto";
    const next: AccountIspEgressConfig = {
      mode: cleaned,
      version: current.version + 1,
      updatedAt: Date.now(),
    };
    this.setAuthValue("isp_egress_config", JSON.stringify(next));
    return next;
  }

  async saveRecording(record: UserRecordingRecord): Promise<UserRecordingRecord> {
    this.ctx.storage.sql.exec(
      `INSERT INTO user_recordings (
         recording_id, instance_id, instance_slug, instance_label,
         r2_key, format, content_type, size_bytes, duration_ms, fps, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(recording_id) DO UPDATE SET
         instance_id = excluded.instance_id,
         instance_slug = excluded.instance_slug,
         instance_label = excluded.instance_label,
         r2_key = excluded.r2_key,
         format = excluded.format,
         content_type = excluded.content_type,
         size_bytes = excluded.size_bytes,
         duration_ms = excluded.duration_ms,
         fps = excluded.fps,
         created_at = excluded.created_at`,
      record.recording_id,
      record.instance_id,
      record.instance_slug,
      record.instance_label,
      record.r2_key,
      record.format,
      record.content_type,
      record.size_bytes,
      record.duration_ms,
      record.fps,
      record.created_at,
    );
    return record;
  }

  async listRecordings(limit = 50): Promise<UserRecordingRecord[]> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.ctx.storage.sql
      .exec<UserRecordingRecord>(
        `SELECT recording_id, instance_id, instance_slug, instance_label,
                r2_key, format, content_type, size_bytes, duration_ms, fps, created_at
         FROM user_recordings
         ORDER BY created_at DESC
         LIMIT ?`,
        capped,
      )
      .toArray();
  }

  async getRecording(recordingId: string): Promise<UserRecordingRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<UserRecordingRecord>(
        `SELECT recording_id, instance_id, instance_slug, instance_label,
                r2_key, format, content_type, size_bytes, duration_ms, fps, created_at
         FROM user_recordings
         WHERE recording_id = ?`,
        recordingId,
      )
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  async deleteRecording(recordingId: string): Promise<UserRecordingRecord | null> {
    const existing = await this.getRecording(recordingId);
    if (!existing) return null;
    this.ctx.storage.sql.exec(
      "DELETE FROM user_recordings WHERE recording_id = ?",
      recordingId,
    );
    return existing;
  }
}
