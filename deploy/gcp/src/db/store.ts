// PostgreSQL persistence layer for Browsish on Google Cloud (Cloud SQL for PostgreSQL).
// Replaces Cloudflare's per-user, link-registry, and per-instance Durable Object SQLite stores
// with a single transactional Postgres database, adding GCE VM pool tracking and distributed
// rate limiting across horizontally scaled Cloud Run instances.

import crypto from "node:crypto";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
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
  type AccessMode,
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
import { POSTGRES_SCHEMA_SQL } from "./schema.ts";

export type GceVmState = "provisioning" | "warm" | "assigned" | "stopping" | "deleting";

export interface GceVmRecord {
  vmName: string;
  zone: string;
  internalIp: string | null;
  externalIp: string | null;
  state: GceVmState;
  instanceId: string | null;
  imageRef: string | null;
  bootId: string | null;
  createdAt: number;
  assignedAt: number | null;
  lastHeartbeatAt: number;
}

export interface ControlPlaneStore {
  migrate(): Promise<void>;
  close(): Promise<void>;

  // Per-user instances
  getBrowser(userSub: string): Promise<UserInstanceRecord | null>;
  getInstanceById(userSub: string, instanceId: string): Promise<UserInstanceRecord | null>;
  listInstances(userSub: string): Promise<UserInstanceRecord[]>;
  ensureBrowser(params: {
    userSub: string;
    label?: string;
    startUrl?: string | null;
  }): Promise<{ record: UserInstanceRecord; created: boolean }>;
  renameInstance(userSub: string, slug: string, label: string): Promise<UserInstanceRecord | null>;
  touchInstanceOpened(userSub: string, instanceId: string): Promise<void>;
  deleteInstance(userSub: string, slug: string): Promise<UserInstanceRecord | null>;

  // Quota & usage leases
  ensureQuota(params: {
    userSub: string;
    isAdmin: boolean;
    newUserLimitMinutes: number;
  }): Promise<UserQuotaSummary>;
  getQuotaSummary(userSub: string): Promise<UserQuotaSummary>;
  checkAndStartLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }>;
  heartbeatLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }>;
  endLease(userSub: string, instanceId: string): Promise<UserQuotaSummary>;

  // Account Tailscale & ISP Egress config
  getTailscaleInternalConfig(userSub: string): Promise<AccountTailscaleInternalConfig>;
  getTailscalePublicConfig(userSub: string): Promise<AccountTailscalePublicConfig>;
  setTailscaleConfig(
    userSub: string,
    params: { authKey?: string; exitNode?: string; tailnetName?: string | null; exitNodes?: TailscaleExitNode[] },
  ): Promise<AccountTailscalePublicConfig>;
  clearTailscaleConfig(userSub: string): Promise<AccountTailscalePublicConfig>;
  getIspEgressConfig(userSub: string): Promise<AccountIspEgressConfig>;
  setIspEgressConfig(userSub: string, mode: string): Promise<AccountIspEgressConfig>;

  // Recordings
  addRecording(userSub: string, rec: UserRecordingRecord): Promise<void>;
  listRecordings(userSub: string, instanceId?: string): Promise<UserRecordingRecord[]>;
  getRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null>;
  deleteRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null>;

  // Short link registry + device grants
  linkRegistry(): LinkRegistry;
  collectExpiredLinks(nowSec?: number): Promise<void>;
  deviceGrantsFor(instanceId: string): DeviceGrantBackend;

  // Per-instance KV state, atomic placement tokens, hourly buckets, and push subscriptions
  getInstanceState(instanceId: string, key: string): Promise<string | null>;
  getInstanceStateMap(instanceId: string): Promise<Record<string, string>>;
  setInstanceState(instanceId: string, key: string, value: string): Promise<void>;
  deleteInstanceState(instanceId: string, key: string): Promise<void>;
  allocatePlacementToken(instanceId: string): Promise<number>;
  clearInstanceAllState(instanceId: string): Promise<void>;
  listPushSubscriptions(instanceId: string): Promise<StoredPushSubscription[]>;
  upsertPushSubscription(instanceId: string, sub: StoredPushSubscription, maxCount?: number): Promise<void>;
  deletePushSubscription(instanceId: string, endpoint: string): Promise<void>;

  // Distributed rate limiter (for LOOKUP_LIMITER and hourly report/freeze quotas)
  lookupLimiter(limit?: number, periodSec?: number): RateLimiter;
  consumeRateLimit(key: string, limit: number, periodSec: number): Promise<boolean>;

  // GCE VM pool tracking + distributed per-instance lock
  insertVm(vm: Omit<GceVmRecord, "createdAt" | "lastHeartbeatAt"> & { createdAt?: number }): Promise<GceVmRecord>;
  claimWarmVm(instanceId: string, imageRef?: string | null): Promise<GceVmRecord | null>;
  getVmByName(vmName: string): Promise<GceVmRecord | null>;
  getVmForInstance(instanceId: string): Promise<GceVmRecord | null>;
  listVms(states?: GceVmState[]): Promise<GceVmRecord[]>;
  updateVm(
    vmName: string,
    patch: Partial<Pick<GceVmRecord, "state" | "internalIp" | "externalIp" | "instanceId" | "imageRef" | "bootId" | "assignedAt" | "lastHeartbeatAt">>,
  ): Promise<GceVmRecord | null>;
  deleteVmRecord(vmName: string): Promise<void>;
  withInstanceLock<T>(instanceId: string, fn: () => Promise<T>): Promise<T>;
}

const BOOT_ID_RE = /^[0-9a-f]{16}$/;

function newFamily(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

function hashAdvisoryKey(name: string): bigint {
  const digest = crypto.createHash("sha256").update(name).digest();
  return digest.readBigInt64BE(0);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toInstanceRecord(row: QueryResultRow): UserInstanceRecord {
  return {
    slug: String(row.slug),
    instance_id: String(row.instance_id),
    label: String(row.label),
    start_url: row.start_url === null ? null : String(row.start_url),
    created_at: num(row.created_at),
    last_opened_at: num(row.last_opened_at),
  };
}

function toRecordingRecord(row: QueryResultRow): UserRecordingRecord {
  return {
    recording_id: String(row.recording_id),
    instance_id: String(row.instance_id),
    instance_slug: String(row.instance_slug),
    instance_label: String(row.instance_label),
    r2_key: String(row.r2_key),
    format: String(row.format),
    content_type: String(row.content_type),
    size_bytes: num(row.size_bytes),
    duration_ms: num(row.duration_ms),
    fps: num(row.fps),
    created_at: num(row.created_at),
  };
}

function toVmRecord(row: QueryResultRow): GceVmRecord {
  return {
    vmName: String(row.vm_name),
    zone: String(row.zone),
    internalIp: row.internal_ip === null ? null : String(row.internal_ip),
    externalIp: row.external_ip === null ? null : String(row.external_ip),
    state: String(row.state) as GceVmState,
    instanceId: row.instance_id === null ? null : String(row.instance_id),
    imageRef: row.image_ref === null ? null : String(row.image_ref),
    bootId: row.boot_id === null ? null : String(row.boot_id),
    createdAt: num(row.created_at),
    assignedAt: row.assigned_at === null ? null : num(row.assigned_at),
    lastHeartbeatAt: num(row.last_heartbeat_at),
  };
}

export class PostgresStore implements ControlPlaneStore {
  private readonly pool: Pool;

  constructor(databaseUrlOrPool: string | Pool) {
    this.pool =
      typeof databaseUrlOrPool === "string"
        ? new Pool({
            connectionString: databaseUrlOrPool,
            max: 20,
            idleTimeoutMillis: 30_000,
            connectionTimeoutMillis: 10_000,
          })
        : databaseUrlOrPool;
  }

  async migrate(): Promise<void> {
    await this.pool.query(POSTGRES_SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async getUserKv(client: Pool | PoolClient, userSub: string, key: string): Promise<string | null> {
    const res = await client.query(
      "SELECT value FROM user_kv WHERE user_sub = $1 AND key = $2",
      [userSub, key],
    );
    return res.rows[0] ? String(res.rows[0].value) : null;
  }

  private async setUserKv(client: Pool | PoolClient, userSub: string, key: string, value: string): Promise<void> {
    await client.query(
      `INSERT INTO user_kv (user_sub, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (user_sub, key) DO UPDATE SET value = EXCLUDED.value`,
      [userSub, key, value],
    );
  }

  private async deleteUserKv(client: Pool | PoolClient, userSub: string, key: string): Promise<void> {
    await client.query("DELETE FROM user_kv WHERE user_sub = $1 AND key = $2", [userSub, key]);
  }

  // ---------------------------------------------------------------------------
  // Per-user instances
  // ---------------------------------------------------------------------------

  async getBrowser(userSub: string): Promise<UserInstanceRecord | null> {
    const prefix = await computeUserInstancePrefix(userSub);
    const res = await this.pool.query(
      `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
       FROM user_instances
       WHERE user_sub = $1
       ORDER BY last_opened_at DESC, created_at DESC`,
      [userSub],
    );
    for (const row of res.rows) {
      const rec = toInstanceRecord(row);
      if (rec.instance_id.startsWith(prefix)) return rec;
    }
    return null;
  }

  async getInstanceById(userSub: string, instanceId: string): Promise<UserInstanceRecord | null> {
    const res = await this.pool.query(
      `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
       FROM user_instances
       WHERE user_sub = $1 AND instance_id = $2`,
      [userSub, instanceId],
    );
    return res.rows[0] ? toInstanceRecord(res.rows[0]) : null;
  }

  async listInstances(userSub: string): Promise<UserInstanceRecord[]> {
    const res = await this.pool.query(
      `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
       FROM user_instances
       WHERE user_sub = $1
       ORDER BY last_opened_at DESC, created_at DESC`,
      [userSub],
    );
    return res.rows.map(toInstanceRecord);
  }

  async ensureBrowser(params: {
    userSub: string;
    label?: string;
    startUrl?: string | null;
  }): Promise<{ record: UserInstanceRecord; created: boolean }> {
    const existing = await this.getBrowser(params.userSub);
    if (existing) {
      return { record: existing, created: false };
    }
    const now = Date.now();
    const instanceId = await computeDefaultUserInstanceId(params.userSub);
    const slug = "default";
    const label = (params.label || "Browser").trim().slice(0, 64) || "Browser";
    const startUrl = params.startUrl ?? null;
    await this.pool.query(
      `INSERT INTO user_instances (user_sub, slug, instance_id, label, start_url, created_at, last_opened_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_sub, slug) DO NOTHING`,
      [params.userSub, slug, instanceId, label, startUrl, now, now],
    );
    const record = (await this.getBrowser(params.userSub)) ?? {
      slug,
      instance_id: instanceId,
      label,
      start_url: startUrl,
      created_at: now,
      last_opened_at: now,
    };
    return { record, created: record.created_at === now };
  }

  async renameInstance(userSub: string, slug: string, label: string): Promise<UserInstanceRecord | null> {
    const clean = label.trim().slice(0, 64) || "Browser";
    const res = await this.pool.query(
      `UPDATE user_instances SET label = $3
       WHERE user_sub = $1 AND slug = $2
       RETURNING slug, instance_id, label, start_url, created_at, last_opened_at`,
      [userSub, slug, clean],
    );
    return res.rows[0] ? toInstanceRecord(res.rows[0]) : null;
  }

  async touchInstanceOpened(userSub: string, instanceId: string): Promise<void> {
    await this.pool.query(
      "UPDATE user_instances SET last_opened_at = $3 WHERE user_sub = $1 AND instance_id = $2",
      [userSub, instanceId, Date.now()],
    );
  }

  async deleteInstance(userSub: string, slug: string): Promise<UserInstanceRecord | null> {
    const res = await this.pool.query(
      `DELETE FROM user_instances
       WHERE user_sub = $1 AND slug = $2
       RETURNING slug, instance_id, label, start_url, created_at, last_opened_at`,
      [userSub, slug],
    );
    return res.rows[0] ? toInstanceRecord(res.rows[0]) : null;
  }

  // ---------------------------------------------------------------------------
  // Quota & usage leases
  // ---------------------------------------------------------------------------

  private async readQuotaTx(client: PoolClient, userSub: string): Promise<{
    initialized: boolean;
    tier: QuotaTier;
    limitMs: number | null;
    usedMs: number;
  }> {
    const rawTier = await this.getUserKv(client, userSub, "quota_tier");
    if (!rawTier) {
      return { initialized: false, tier: "unlimited", limitMs: null, usedMs: 0 };
    }
    const tier: QuotaTier = rawTier === "trial" ? "trial" : "unlimited";
    const rawLimit = await this.getUserKv(client, userSub, "quota_limit_ms");
    const limitMs =
      tier === "trial" && rawLimit !== null ? Math.max(0, Number(rawLimit) || 0) : null;
    const usedMs = Math.max(0, Number((await this.getUserKv(client, userSub, "quota_used_ms")) ?? "0") || 0);
    return { initialized: true, tier, limitMs, usedMs };
  }

  private async listLeasesTx(client: PoolClient, userSub: string): Promise<ActiveLeaseRow[]> {
    const res = await client.query(
      "SELECT instance_id, started_at, last_billed_at FROM browser_usage_leases WHERE user_sub = $1",
      [userSub],
    );
    return res.rows.map((r) => ({
      instance_id: String(r.instance_id),
      started_at: num(r.started_at),
      last_billed_at: num(r.last_billed_at),
    }));
  }

  private async settleLeasesTx(client: PoolClient, userSub: string, nowMs: number): Promise<void> {
    const leases = await this.listLeasesTx(client, userSub);
    if (leases.length === 0) return;
    let deltaTotal = 0;
    for (const lease of leases) {
      deltaTotal += computeBillableDeltaMs(lease.last_billed_at, nowMs);
      await client.query(
        "UPDATE browser_usage_leases SET last_billed_at = $3 WHERE user_sub = $1 AND instance_id = $2",
        [userSub, lease.instance_id, nowMs],
      );
    }
    if (deltaTotal > 0) {
      const state = await this.readQuotaTx(client, userSub);
      await this.setUserKv(client, userSub, "quota_used_ms", String(state.usedMs + deltaTotal));
    }
  }

  private async buildQuotaSummaryTx(client: PoolClient, userSub: string, nowMs: number): Promise<UserQuotaSummary> {
    const state = await this.readQuotaTx(client, userSub);
    const leases = await this.listLeasesTx(client, userSub);
    return summarizeQuota({
      tier: state.tier,
      limitMs: state.limitMs,
      storedUsedMs: state.usedMs,
      activeLeases: leases,
      nowMs,
    });
  }

  async ensureQuota(params: {
    userSub: string;
    isAdmin: boolean;
    newUserLimitMinutes: number;
  }): Promise<UserQuotaSummary> {
    return this.inTransaction(async (client) => {
      const now = Date.now();
      const state = await this.readQuotaTx(client, params.userSub);
      if (params.isAdmin) {
        if (!state.initialized || state.tier !== "unlimited") {
          await this.setUserKv(client, params.userSub, "quota_tier", "unlimited");
          await this.deleteUserKv(client, params.userSub, "quota_limit_ms");
        }
        return this.buildQuotaSummaryTx(client, params.userSub, now);
      }
      if (!state.initialized) {
        const instRes = await client.query(
          "SELECT 1 FROM user_instances WHERE user_sub = $1 LIMIT 1",
          [params.userSub],
        );
        const init = resolveInitialQuotaTier({
          isPrivileged: params.isAdmin,
          existingInstanceCount: instRes.rows.length,
          newUserLimitMinutes: params.newUserLimitMinutes,
        });
        await this.setUserKv(client, params.userSub, "quota_tier", init.tier);
        if (init.limitMs !== null) {
          await this.setUserKv(client, params.userSub, "quota_limit_ms", String(init.limitMs));
        }
        await this.setUserKv(client, params.userSub, "quota_used_ms", "0");
      }
      return this.buildQuotaSummaryTx(client, params.userSub, now);
    });
  }

  async getQuotaSummary(userSub: string): Promise<UserQuotaSummary> {
    return this.inTransaction((client) => this.buildQuotaSummaryTx(client, userSub, Date.now()));
  }

  async checkAndStartLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }> {
    return this.inTransaction(async (client) => {
      const now = Date.now();
      await this.settleLeasesTx(client, userSub, now);
      const before = await this.buildQuotaSummaryTx(client, userSub, now);
      if (before.exhausted) {
        return { allowed: false, summary: before };
      }
      await client.query(
        `INSERT INTO browser_usage_leases (user_sub, instance_id, started_at, last_billed_at)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (user_sub, instance_id) DO UPDATE SET last_billed_at = EXCLUDED.last_billed_at`,
        [userSub, instanceId, now],
      );
      const after = await this.buildQuotaSummaryTx(client, userSub, now);
      return { allowed: true, summary: after };
    });
  }

  async heartbeatLease(
    userSub: string,
    instanceId: string,
  ): Promise<{ allowed: boolean; summary: UserQuotaSummary }> {
    return this.inTransaction(async (client) => {
      const now = Date.now();
      await this.settleLeasesTx(client, userSub, now);
      const summary = await this.buildQuotaSummaryTx(client, userSub, now);
      if (summary.exhausted) {
        await client.query(
          "DELETE FROM browser_usage_leases WHERE user_sub = $1 AND instance_id = $2",
          [userSub, instanceId],
        );
        return { allowed: false, summary: await this.buildQuotaSummaryTx(client, userSub, now) };
      }
      return { allowed: true, summary };
    });
  }

  async endLease(userSub: string, instanceId: string): Promise<UserQuotaSummary> {
    return this.inTransaction(async (client) => {
      const now = Date.now();
      await this.settleLeasesTx(client, userSub, now);
      await client.query(
        "DELETE FROM browser_usage_leases WHERE user_sub = $1 AND instance_id = $2",
        [userSub, instanceId],
      );
      return this.buildQuotaSummaryTx(client, userSub, now);
    });
  }

  // ---------------------------------------------------------------------------
  // Account Tailscale & ISP Egress config
  // ---------------------------------------------------------------------------

  async getTailscaleInternalConfig(userSub: string): Promise<AccountTailscaleInternalConfig> {
    const raw = await this.getUserKv(this.pool, userSub, "tailscale_config");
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
      return {
        configured: Boolean(parsed.authKey),
        authKey: parsed.authKey ?? "",
        exitNode: parsed.exitNode ?? "",
        version: Number(parsed.version ?? 0) || 0,
        tailnetName: parsed.tailnetName ?? null,
        exitNodes: Array.isArray(parsed.exitNodes) ? parsed.exitNodes : [],
        updatedAt: Number(parsed.updatedAt ?? 0) || 0,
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
    await this.setUserKv(this.pool, userSub, "tailscale_config", JSON.stringify(next));
    return {
      configured: next.configured,
      keyHint: maskTailscaleKey(next.authKey),
      exitNode: next.exitNode,
      version: next.version,
      tailnetName: next.tailnetName,
      exitNodes: next.exitNodes,
      updatedAt: next.updatedAt,
    };
  }

  async clearTailscaleConfig(userSub: string): Promise<AccountTailscalePublicConfig> {
    const cur = await this.getTailscaleInternalConfig(userSub);
    const next: AccountTailscaleInternalConfig = {
      configured: false,
      authKey: "",
      exitNode: "",
      version: cur.version + 1,
      tailnetName: null,
      exitNodes: [],
      updatedAt: Date.now(),
    };
    await this.setUserKv(this.pool, userSub, "tailscale_config", JSON.stringify(next));
    return {
      configured: false,
      keyHint: null,
      exitNode: "",
      version: next.version,
      tailnetName: null,
      exitNodes: [],
      updatedAt: next.updatedAt,
    };
  }

  async getIspEgressConfig(userSub: string): Promise<AccountIspEgressConfig> {
    const raw = await this.getUserKv(this.pool, userSub, "isp_egress_config");
    if (!raw) return { mode: "auto", version: 0, updatedAt: 0 };
    try {
      const parsed = JSON.parse(raw) as Partial<AccountIspEgressConfig>;
      return {
        mode: typeof parsed.mode === "string" && parsed.mode ? parsed.mode : "auto",
        version: Number(parsed.version ?? 0) || 0,
        updatedAt: Number(parsed.updatedAt ?? 0) || 0,
      };
    } catch {
      return { mode: "auto", version: 0, updatedAt: 0 };
    }
  }

  async setIspEgressConfig(userSub: string, mode: string): Promise<AccountIspEgressConfig> {
    const cur = await this.getIspEgressConfig(userSub);
    const next: AccountIspEgressConfig = {
      mode,
      version: cur.version + 1,
      updatedAt: Date.now(),
    };
    await this.setUserKv(this.pool, userSub, "isp_egress_config", JSON.stringify(next));
    return next;
  }

  // ---------------------------------------------------------------------------
  // Recordings
  // ---------------------------------------------------------------------------

  async addRecording(userSub: string, rec: UserRecordingRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_recordings
         (recording_id, user_sub, instance_id, instance_slug, instance_label, r2_key,
          format, content_type, size_bytes, duration_ms, fps, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (recording_id) DO UPDATE SET
         size_bytes = EXCLUDED.size_bytes, duration_ms = EXCLUDED.duration_ms`,
      [
        rec.recording_id,
        userSub,
        rec.instance_id,
        rec.instance_slug,
        rec.instance_label,
        rec.r2_key,
        rec.format,
        rec.content_type,
        rec.size_bytes,
        rec.duration_ms,
        rec.fps,
        rec.created_at,
      ],
    );
  }

  async listRecordings(userSub: string, instanceId?: string): Promise<UserRecordingRecord[]> {
    const res = instanceId
      ? await this.pool.query(
          `SELECT * FROM user_recordings WHERE user_sub = $1 AND instance_id = $2
           ORDER BY created_at DESC`,
          [userSub, instanceId],
        )
      : await this.pool.query(
          `SELECT * FROM user_recordings WHERE user_sub = $1 ORDER BY created_at DESC`,
          [userSub],
        );
    return res.rows.map(toRecordingRecord);
  }

  async getRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM user_recordings WHERE user_sub = $1 AND recording_id = $2",
      [userSub, recordingId],
    );
    return res.rows[0] ? toRecordingRecord(res.rows[0]) : null;
  }

  async deleteRecording(userSub: string, recordingId: string): Promise<UserRecordingRecord | null> {
    const res = await this.pool.query(
      "DELETE FROM user_recordings WHERE user_sub = $1 AND recording_id = $2 RETURNING *",
      [userSub, recordingId],
    );
    return res.rows[0] ? toRecordingRecord(res.rows[0]) : null;
  }

  // ---------------------------------------------------------------------------
  // Short link registry
  // ---------------------------------------------------------------------------

  linkRegistry(): LinkRegistry {
    return {
      mint: async (shard: string, cap: Capability): Promise<string> => {
        if (!INSTANCE_ID_RE.test(cap.instanceId) || !isWellFormedTarget(cap)) {
          throw new Error("Malformed link capability");
        }
        const now = Math.floor(Date.now() / 1000);
        const existing = await this.pool.query(
          `SELECT id FROM short_links
           WHERE instance_id = $1 AND mode = $2
             AND start_url IS NOT DISTINCT FROM $3
             AND tab IS NOT DISTINCT FROM $4
             AND site IS NOT DISTINCT FROM $5
             AND opens_until >= $6
           ORDER BY opens_until DESC LIMIT 1`,
          [cap.instanceId, cap.mode, cap.startUrl, cap.tab, cap.site, now + LINK_TTL_SEC / 2],
        );
        if (existing.rows[0]) return String(existing.rows[0].id);

        for (let attempt = 0; attempt < 8; attempt++) {
          const id = randomShortToken(shard);
          const inserted = await this.pool.query(
            `INSERT INTO short_links (id, instance_id, mode, start_url, tab, site, opens_until, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO NOTHING
             RETURNING id`,
            [id, cap.instanceId, cap.mode, cap.startUrl, cap.tab, cap.site, now + LINK_TTL_SEC, now],
          );
          if (inserted.rows[0]) return id;
        }
        throw new Error("Failed to allocate unique short link ID");
      },

      get: async (_shard: string, id: string): Promise<LinkRecord | null> => {
        const res = await this.pool.query(
          "SELECT id, instance_id, mode, start_url, tab, site, opens_until FROM short_links WHERE id = $1",
          [id],
        );
        const row = res.rows[0];
        if (!row) return null;
        return {
          mode: String(row.mode) as AccessMode,
          instanceId: String(row.instance_id),
          startUrl: row.start_url === null ? null : String(row.start_url),
          tab: row.tab === null ? null : String(row.tab),
          site: row.site === null ? null : String(row.site),
          opensUntil: num(row.opens_until),
        };
      },

      markOpened: async (_shard: string, id: string): Promise<void> => {
        await this.pool.query("UPDATE short_links SET opened = TRUE WHERE id = $1 AND NOT opened", [id]);
      },

      listSharedTabs: async (
        _shard: string,
        instanceId: string,
        bootId: string,
      ): Promise<SharedTabLinkSummary[]> => {
        if (!INSTANCE_ID_RE.test(instanceId) || !BOOT_ID_RE.test(bootId)) return [];
        const now = Math.floor(Date.now() / 1000);
        const prefix = `${bootId}.`;
        const res = await this.pool.query(
          `SELECT tab, mode, site, opened FROM short_links
           WHERE instance_id = $1 AND tab LIKE $2 AND (opened = TRUE OR opens_until >= $3)`,
          [instanceId, `${prefix}%`, now],
        );
        const byTab = new Map<
          number,
          { canView: boolean; canControl: boolean; sites: Set<string>; unlocked: boolean; opened: boolean }
        >();
        for (const row of res.rows) {
          const tab = row.tab === null ? "" : String(row.tab);
          if (!tab.startsWith(prefix)) continue;
          const rawId = tab.slice(prefix.length);
          if (!/^[1-9][0-9]{0,9}$/.test(rawId)) continue;
          const tabId = Number(rawId);
          let entry = byTab.get(tabId);
          if (!entry) {
            entry = { canView: false, canControl: false, sites: new Set(), unlocked: false, opened: false };
            byTab.set(tabId, entry);
          }
          if (row.mode === "rw") {
            entry.canControl = true;
            entry.canView = true;
          } else {
            entry.canView = true;
          }
          if (row.site) entry.sites.add(String(row.site));
          else entry.unlocked = true;
          if (row.opened) entry.opened = true;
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
    await this.pool.query(
      "DELETE FROM short_links WHERE opened = FALSE AND opens_until < $1",
      [nowSec - UNOPENED_LINK_KEPT_SEC],
    );
  }

  // ---------------------------------------------------------------------------
  // Device grants (transactional OAuth-style rotating refresh tokens)
  // ---------------------------------------------------------------------------

  deviceGrantsFor(instanceId: string): DeviceGrantBackend {
    const mintTx = async (
      client: PoolClient,
      linkKey: string,
      family: string,
      generation: number,
      expiresAt: number,
      now: number,
      grant: string,
      grantHash: string,
      access: string,
      accessHash: string,
    ): Promise<IssuedDevice> => {
      const accessExpiresAt = now + ACCESS_TTL_SEC;
      await client.query(
        `INSERT INTO device_grant_tokens (hash, family, generation) VALUES ($1, $2, $3)
         ON CONFLICT (hash) DO UPDATE SET family = EXCLUDED.family, generation = EXCLUDED.generation`,
        [grantHash, family, generation],
      );
      await client.query(
        `INSERT INTO device_access_tokens (hash, family, instance_id, link_key, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [accessHash, family, instanceId, linkKey, accessExpiresAt],
      );
      return {
        family,
        tokens: {
          access,
          accessExpiresAt,
          grant,
          grantExpiresAt: expiresAt,
        },
      };
    };

    const insertDeviceTx = async (
      client: PoolClient,
      linkKey: string,
      now: number,
      homeScreen: boolean,
    ): Promise<string> => {
      await client.query("DELETE FROM device_grants WHERE expires_at <= $1", [now]);
      await client.query("DELETE FROM device_access_tokens WHERE expires_at <= $1", [now]);
      const family = newFamily();
      await client.query(
        `INSERT INTO device_grants
           (family, instance_id, link_key, generation, replaced, rotated_at, expires_at, home_screen)
         VALUES ($1, $2, $3, 0, -1, $4, $5, $6)`,
        [family, instanceId, linkKey, now, now + GRANT_IDLE_TTL_SEC, homeScreen],
      );
      return family;
    };

    return {
      issue: async (linkKey: string): Promise<IssuedDevice> => {
        const now = Math.floor(Date.now() / 1000);
        const grant = randomShortToken();
        const access = randomShortToken();
        const [grantHash, accessHash] = await Promise.all([tokenHash(grant), tokenHash(access)]);
        return this.inTransaction(async (client) => {
          const family = await insertDeviceTx(client, linkKey, now, false);
          return mintTx(
            client,
            linkKey,
            family,
            0,
            now + GRANT_IDLE_TTL_SEC,
            now,
            grant,
            grantHash,
            access,
            accessHash,
          );
        });
      },

      refresh: async (
        linkKey: string,
        presented: GrantRef,
        presentedBy: PresentedBy,
      ): Promise<RefreshOutcome> => {
        const now = Math.floor(Date.now() / 1000);
        const presentedHash = "token" in presented ? await tokenHash(presented.token) : null;
        const nextGrant = randomShortToken();
        const nextAccess = randomShortToken();
        const [nextGrantHash, nextAccessHash] = await Promise.all([
          tokenHash(nextGrant),
          tokenHash(nextAccess),
        ]);

        return this.inTransaction(async (client) => {
          let ref: { family: string; generation: number } | null;
          if (presentedHash === null) {
            ref = presented as { family: string; generation: number };
          } else {
            const tRes = await client.query(
              "SELECT family, generation FROM device_grant_tokens WHERE hash = $1",
              [presentedHash],
            );
            ref = tRes.rows[0]
              ? { family: String(tRes.rows[0].family), generation: num(tRes.rows[0].generation) }
              : null;
          }
          if (!ref) return { ok: false, reason: "unknown" };

          const rowRes = await client.query(
            `SELECT family, generation, replaced, rotated_at, expires_at, revoked_at,
                    home_screen, home_screen_family, home_screen_grant
             FROM device_grants
             WHERE family = $1 AND instance_id = $2 AND link_key = $3
             FOR UPDATE`,
            [ref.family, instanceId, linkKey],
          );
          const row = rowRes.rows[0];
          if (!row || ref.generation > num(row.generation)) return { ok: false, reason: "unknown" };
          if (row.revoked_at !== null) return { ok: false, reason: "revoked" };
          if (num(row.expires_at) <= now) return { ok: false, reason: "expired" };

          const currentGen = num(row.generation);
          const replacedGen = num(row.replaced);
          const inGrace = now - num(row.rotated_at) < REFRESH_GRACE_SEC;

          const rotateTo = async (replaced: number, nextGen: number): Promise<RefreshOutcome> => {
            const expiresAt = now + GRANT_IDLE_TTL_SEC;
            await client.query(
              `UPDATE device_grants SET generation = $2, replaced = $3, rotated_at = $4, expires_at = $5
               WHERE family = $1`,
              [ref!.family, nextGen, replaced, now, expiresAt],
            );
            return {
              ok: true,
              device: await mintTx(
                client,
                linkKey,
                ref!.family,
                nextGen,
                expiresAt,
                now,
                nextGrant,
                nextGrantHash,
                nextAccess,
                nextAccessHash,
              ),
            };
          };

          const keepCurrent = async (): Promise<RefreshOutcome> => ({
            ok: true,
            device: await mintTx(
              client,
              linkKey,
              ref!.family,
              currentGen,
              num(row.expires_at),
              now,
              nextGrant,
              nextGrantHash,
              nextAccess,
              nextAccessHash,
            ),
          });

          if (presentedBy === "start-url" && Boolean(row.home_screen) && ref.generation === 0) {
            if (currentGen === 0) return rotateTo(0, 1);
            if (replacedGen === 0 && inGrace) return keepCurrent();
            return { ok: false, reason: "stale" };
          }
          if (ref.generation === currentGen) {
            return rotateTo(ref.generation, currentGen + 1);
          }
          if (ref.generation === replacedGen) {
            if (inGrace) return keepCurrent();
            return rotateTo(ref.generation, currentGen + 1);
          }

          await client.query("UPDATE device_grants SET revoked_at = $2 WHERE family = $1", [ref.family, now]);
          await client.query("DELETE FROM device_access_tokens WHERE family = $1", [ref.family]);
          return { ok: false, reason: "reused" };
        });
      },

      checkAccess: async (
        linkKey: string,
        access: string,
      ): Promise<{ family: string; expiresAt: number } | null> => {
        const now = Math.floor(Date.now() / 1000);
        const hash = await tokenHash(access);
        const res = await this.pool.query(
          `SELECT a.family AS family, a.expires_at AS expires_at
           FROM device_access_tokens a
           JOIN device_grants g ON g.family = a.family
           WHERE a.hash = $1 AND a.instance_id = $2 AND a.link_key = $3
             AND a.expires_at > $4 AND g.revoked_at IS NULL`,
          [hash, instanceId, linkKey, now],
        );
        return res.rows[0]
          ? { family: String(res.rows[0].family), expiresAt: num(res.rows[0].expires_at) }
          : null;
      },

      homeScreenGrant: async (
        linkKey: string,
        parent: string,
        presentedGrants: string[],
      ): Promise<string | null> => {
        const now = Math.floor(Date.now() / 1000);
        const hashes = await Promise.all(presentedGrants.map(tokenHash));
        const nextGrant = randomShortToken();
        const nextGrantHash = await tokenHash(nextGrant);

        return this.inTransaction(async (client) => {
          const rowRes = await client.query(
            `SELECT family, generation, replaced, expires_at, revoked_at, home_screen_family, home_screen_grant
             FROM device_grants
             WHERE family = $1 AND instance_id = $2 AND link_key = $3
             FOR UPDATE`,
            [parent, instanceId, linkKey],
          );
          const row = rowRes.rows[0];
          if (!row || row.revoked_at !== null || num(row.expires_at) <= now) return null;

          if (hashes.length === 0) return null;
          const tokRes = await client.query(
            "SELECT family, generation FROM device_grant_tokens WHERE hash = ANY($1::text[])",
            [hashes],
          );
          const holdsGrant = tokRes.rows.some(
            (t) =>
              String(t.family) === parent &&
              (num(t.generation) === num(row.generation) || num(t.generation) === num(row.replaced)),
          );
          if (!holdsGrant) return null;

          if (row.home_screen_family && row.home_screen_grant) {
            const wRes = await client.query(
              `SELECT generation, revoked_at, expires_at FROM device_grants
               WHERE family = $1 AND instance_id = $2 AND link_key = $3`,
              [String(row.home_screen_family), instanceId, linkKey],
            );
            const w = wRes.rows[0];
            if (w && num(w.generation) === 0 && w.revoked_at === null && num(w.expires_at) > now) {
              return String(row.home_screen_grant);
            }
          }

          const family = await insertDeviceTx(client, linkKey, now, true);
          await client.query(
            "INSERT INTO device_grant_tokens (hash, family, generation) VALUES ($1, $2, 0)",
            [nextGrantHash, family],
          );
          await client.query(
            "UPDATE device_grants SET home_screen_family = $2, home_screen_grant = $3 WHERE family = $1",
            [parent, family, nextGrant],
          );
          return nextGrant;
        });
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Per-instance KV state, atomic placement token & push subscriptions
  // ---------------------------------------------------------------------------

  async getInstanceState(instanceId: string, key: string): Promise<string | null> {
    const res = await this.pool.query(
      "SELECT value FROM instance_state WHERE instance_id = $1 AND key = $2",
      [instanceId, key],
    );
    return res.rows[0] ? String(res.rows[0].value) : null;
  }

  async getInstanceStateMap(instanceId: string): Promise<Record<string, string>> {
    const res = await this.pool.query(
      "SELECT key, value FROM instance_state WHERE instance_id = $1",
      [instanceId],
    );
    const map: Record<string, string> = {};
    for (const row of res.rows) {
      map[String(row.key)] = String(row.value);
    }
    return map;
  }

  async setInstanceState(instanceId: string, key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO instance_state (instance_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (instance_id, key) DO UPDATE SET value = EXCLUDED.value`,
      [instanceId, key, value],
    );
  }

  async deleteInstanceState(instanceId: string, key: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM instance_state WHERE instance_id = $1 AND key = $2",
      [instanceId, key],
    );
  }

  async allocatePlacementToken(instanceId: string): Promise<number> {
    const res = await this.pool.query(
      `INSERT INTO instance_state (instance_id, key, value)
       VALUES ($1, 'volume_placement_token', '1')
       ON CONFLICT (instance_id, key)
       DO UPDATE SET value = ((instance_state.value::BIGINT) + 1)::TEXT
       RETURNING value`,
      [instanceId],
    );
    return num(res.rows[0]?.value, 1);
  }

  async clearInstanceAllState(instanceId: string): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query("DELETE FROM instance_state WHERE instance_id = $1", [instanceId]);
      await client.query("DELETE FROM push_subscriptions WHERE instance_id = $1", [instanceId]);
      await client.query("DELETE FROM device_grants WHERE instance_id = $1", [instanceId]);
      await client.query("DELETE FROM short_links WHERE instance_id = $1", [instanceId]);
    });
  }

  async listPushSubscriptions(instanceId: string): Promise<StoredPushSubscription[]> {
    const res = await this.pool.query(
      "SELECT endpoint, p256dh, auth, created_at FROM push_subscriptions WHERE instance_id = $1 ORDER BY created_at DESC",
      [instanceId],
    );
    return res.rows.map((r) => ({
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
    }));
  }

  async upsertPushSubscription(
    instanceId: string,
    sub: StoredPushSubscription,
    maxCount = 16,
  ): Promise<void> {
    const now = Date.now();
    await this.inTransaction(async (client) => {
      await client.query(
        `INSERT INTO push_subscriptions (instance_id, endpoint, p256dh, auth, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (instance_id, endpoint)
         DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = EXCLUDED.created_at`,
        [instanceId, sub.endpoint, sub.p256dh, sub.auth, now],
      );
      await client.query(
        `DELETE FROM push_subscriptions
         WHERE instance_id = $1
           AND endpoint NOT IN (
             SELECT endpoint FROM push_subscriptions
             WHERE instance_id = $1
             ORDER BY created_at DESC
             LIMIT $2
           )`,
        [instanceId, maxCount],
      );
    });
  }

  async deletePushSubscription(instanceId: string, endpoint: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM push_subscriptions WHERE instance_id = $1 AND endpoint = $2",
      [instanceId, endpoint],
    );
  }

  // ---------------------------------------------------------------------------
  // Distributed Rate Limiter
  // ---------------------------------------------------------------------------

  async consumeRateLimit(key: string, limit: number, periodSec: number): Promise<boolean> {
    const nowSec = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(nowSec / periodSec) * periodSec;
    const res = await this.pool.query(
      `INSERT INTO rate_limits (bucket_key, window_start, count)
       VALUES ($1, $2, 1)
       ON CONFLICT (bucket_key) DO UPDATE SET
         count = CASE
           WHEN rate_limits.window_start = EXCLUDED.window_start THEN rate_limits.count + 1
           ELSE 1
         END,
         window_start = EXCLUDED.window_start
       RETURNING count`,
      [key, windowStart],
    );
    return num(res.rows[0]?.count, 1) <= limit;
  }

  lookupLimiter(limit = 100, periodSec = 60): RateLimiter {
    return {
      limit: async ({ key }) => ({
        success: await this.consumeRateLimit(`lookup:${key}`, limit, periodSec),
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // GCE VM pool tracking & distributed per-instance lock
  // ---------------------------------------------------------------------------

  async insertVm(
    vm: Omit<GceVmRecord, "createdAt" | "lastHeartbeatAt"> & { createdAt?: number },
  ): Promise<GceVmRecord> {
    const now = vm.createdAt ?? Date.now();
    const res = await this.pool.query(
      `INSERT INTO gce_vms
         (vm_name, zone, internal_ip, external_ip, state, instance_id, image_ref, boot_id,
          created_at, assigned_at, last_heartbeat_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        vm.vmName,
        vm.zone,
        vm.internalIp,
        vm.externalIp,
        vm.state,
        vm.instanceId,
        vm.imageRef,
        vm.bootId,
        now,
        vm.assignedAt,
        now,
      ],
    );
    return toVmRecord(res.rows[0]);
  }

  async claimWarmVm(instanceId: string, imageRef?: string | null): Promise<GceVmRecord | null> {
    return this.inTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM gce_vms
         WHERE state = 'warm'
           AND instance_id IS NULL
           AND internal_ip IS NOT NULL
           AND ($1::text IS NULL OR image_ref IS NULL OR image_ref = $1)
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [imageRef ?? null],
      );
      if (!res.rows[0]) return null;
      const vmName = String(res.rows[0].vm_name);
      const now = Date.now();
      const updated = await client.query(
        `UPDATE gce_vms
         SET state = 'assigned', instance_id = $2, assigned_at = $3, last_heartbeat_at = $3
         WHERE vm_name = $1
         RETURNING *`,
        [vmName, instanceId, now],
      );
      return updated.rows[0] ? toVmRecord(updated.rows[0]) : null;
    });
  }

  async getVmByName(vmName: string): Promise<GceVmRecord | null> {
    const res = await this.pool.query("SELECT * FROM gce_vms WHERE vm_name = $1", [vmName]);
    return res.rows[0] ? toVmRecord(res.rows[0]) : null;
  }

  async getVmForInstance(instanceId: string): Promise<GceVmRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM gce_vms WHERE instance_id = $1 AND state IN ('provisioning', 'assigned', 'stopping') LIMIT 1",
      [instanceId],
    );
    return res.rows[0] ? toVmRecord(res.rows[0]) : null;
  }

  async listVms(states?: GceVmState[]): Promise<GceVmRecord[]> {
    const res = states && states.length > 0
      ? await this.pool.query(
          "SELECT * FROM gce_vms WHERE state = ANY($1::text[]) ORDER BY created_at ASC",
          [states],
        )
      : await this.pool.query("SELECT * FROM gce_vms ORDER BY created_at ASC");
    return res.rows.map(toVmRecord);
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
    const sets: string[] = [];
    const vals: unknown[] = [vmName];
    const add = (col: string, val: unknown) => {
      vals.push(val);
      sets.push(`${col} = $${vals.length}`);
    };
    if (patch.state !== undefined) add("state", patch.state);
    if (patch.internalIp !== undefined) add("internal_ip", patch.internalIp);
    if (patch.externalIp !== undefined) add("external_ip", patch.externalIp);
    if (patch.instanceId !== undefined) add("instance_id", patch.instanceId);
    if (patch.imageRef !== undefined) add("image_ref", patch.imageRef);
    if (patch.bootId !== undefined) add("boot_id", patch.bootId);
    if (patch.assignedAt !== undefined) add("assigned_at", patch.assignedAt);
    if (patch.lastHeartbeatAt !== undefined) add("last_heartbeat_at", patch.lastHeartbeatAt);
    if (sets.length === 0) return this.getVmByName(vmName);

    const res = await this.pool.query(
      `UPDATE gce_vms SET ${sets.join(", ")} WHERE vm_name = $1 RETURNING *`,
      vals,
    );
    return res.rows[0] ? toVmRecord(res.rows[0]) : null;
  }

  async deleteVmRecord(vmName: string): Promise<void> {
    await this.pool.query("DELETE FROM gce_vms WHERE vm_name = $1", [vmName]);
  }

  async withInstanceLock<T>(instanceId: string, fn: () => Promise<T>): Promise<T> {
    const lockId = hashAdvisoryKey(`browsish:instance:${instanceId}`);
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1)", [lockId.toString()]);
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [lockId.toString()]).catch(() => {});
      client.release();
    }
  }
}
