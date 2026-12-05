// Per-user SQLite Durable Object managing a Bouncer user's browser instances
// and single-use rotating refresh tokens.

import { DurableObject } from "cloudflare:workers";
import {
  generateUserInstanceId,
  normalizeInstanceSlug,
} from "./auth.ts";
import { BouncerError, type BouncerUser } from "@bouncer/client";
import { getBouncerClient, type BouncerConfig } from "./bouncer.ts";
import type { TailscaleExitNode } from "./tailscale.ts";

export const MAX_INSTANCES_PER_USER = 20;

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

function maskTailscaleKey(authKey: string): string | null {
  if (!authKey) return null;
  if (authKey.length <= 14) return `${authKey.slice(0, 6)}••••`;
  return `${authKey.slice(0, 12)}••••${authKey.slice(-4)}`;
}

export type RotateSessionResult =
  | { status: "ok"; user: BouncerUser }
  | { status: "no_token" }
  | { status: "revoked"; reason: string }
  | { status: "transient_error"; message: string };

export class BrowsishUser extends DurableObject<Record<string, unknown>> {
  private refreshInFlight: Promise<RotateSessionResult> | null = null;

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
      `);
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

  async setRefreshToken(token: string | null): Promise<void> {
    if (token) {
      this.setAuthValue("refresh_token", token);
    } else {
      this.deleteAuthValue("refresh_token");
    }
  }

  async revokeAndClearRefreshToken(config: BouncerConfig): Promise<void> {
    const token = this.getAuthValue("refresh_token");
    this.deleteAuthValue("refresh_token");
    if (token) {
      await getBouncerClient(config).revokeToken(token);
    }
  }

  /**
   * Serializes single-use rotating refresh_token exchanges across concurrent
   * browser tabs/requests for the same user.
   */
  async rotateSession(config: BouncerConfig): Promise<RotateSessionResult> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const task = (async (): Promise<RotateSessionResult> => {
      const token = this.getAuthValue("refresh_token");
      if (!token) {
        return { status: "no_token" };
      }

      try {
        const next = await getBouncerClient(config).refresh({ refreshToken: token });
        if (next.refreshToken) {
          this.setAuthValue("refresh_token", next.refreshToken);
        }
        return { status: "ok", user: next.user };
      } catch (err) {
        if (err instanceof BouncerError) {
          if (
            err.code === "access_denied" ||
            err.code === "invalid_grant" ||
            err.code === "waitlist_pending" ||
            err.status === 400 ||
            err.status === 401 ||
            err.status === 403
          ) {
            this.deleteAuthValue("refresh_token");
            return { status: "revoked", reason: err.code };
          }
          return { status: "transient_error", message: err.message };
        }
        return {
          status: "transient_error",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    })();

    this.refreshInFlight = task.finally(() => {
      if (this.refreshInFlight === task) {
        this.refreshInFlight = null;
      }
    });

    return this.refreshInFlight;
  }

  async listInstances(): Promise<UserInstanceRecord[]> {
    return this.ctx.storage.sql
      .exec<UserInstanceRecord>(
        `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
         FROM user_instances
         ORDER BY last_opened_at DESC, created_at DESC`,
      )
      .toArray();
  }

  async getInstance(slug: string): Promise<UserInstanceRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<UserInstanceRecord>(
        `SELECT slug, instance_id, label, start_url, created_at, last_opened_at
         FROM user_instances
         WHERE slug = ?`,
        slug,
      )
      .toArray();
    return rows.length > 0 ? rows[0] : null;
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

  async resolveInstance(identifier: string): Promise<UserInstanceRecord | null> {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    const bySlug = await this.getInstance(trimmed);
    if (bySlug) return bySlug;
    return this.getInstanceById(trimmed);
  }

  async getMcpSelectedSlug(): Promise<string | null> {
    return this.getAuthValue("mcp_selected_slug");
  }

  async setMcpSelectedSlug(slug: string | null): Promise<void> {
    if (slug && slug.trim()) {
      this.setAuthValue("mcp_selected_slug", slug.trim());
    } else {
      this.deleteAuthValue("mcp_selected_slug");
    }
  }

  private allocateUniqueSlug(
    existingSlugs: Set<string>,
    baseSlug: string,
  ): string {
    let slug = baseSlug;
    let suffix = 2;
    while (existingSlugs.has(slug)) {
      const tag = `-${suffix++}`;
      slug = `${baseSlug.slice(0, 32 - tag.length)}${tag}`;
    }
    return slug;
  }

  async createInstance(params: {
    userSub: string;
    label?: string | null;
    startUrl?: string | null;
  }): Promise<
    { ok: true; instance: UserInstanceRecord } | { ok: false; error: string; status: number }
  > {
    const existing = await this.listInstances();
    if (existing.length >= MAX_INSTANCES_PER_USER) {
      return {
        ok: false,
        error: `Maximum of ${MAX_INSTANCES_PER_USER} browsers reached. Remove an existing browser first.`,
        status: 400,
      };
    }

    const existingSlugs = new Set(existing.map((r) => r.slug));
    const rawLabel = (params.label ?? "").trim().slice(0, 48);
    let slug: string;
    let label: string;

    if (rawLabel) {
      const baseSlug = normalizeInstanceSlug(rawLabel) || "browser";
      slug = this.allocateUniqueSlug(existingSlugs, baseSlug);
      label = rawLabel;
    } else {
      let num = 1;
      while (existingSlugs.has(`browser-${num}`)) {
        num++;
      }
      slug = `browser-${num}`;
      label = `Browser ${num}`;
    }

    const instanceId = await generateUserInstanceId(params.userSub, slug);
    const now = Date.now();
    const record: UserInstanceRecord = {
      slug,
      instance_id: instanceId,
      label,
      start_url: params.startUrl ?? null,
      created_at: now,
      last_opened_at: now,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO user_instances (slug, instance_id, label, start_url, created_at, last_opened_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      record.slug,
      record.instance_id,
      record.label,
      record.start_url,
      record.created_at,
      record.last_opened_at,
    );

    return { ok: true, instance: record };
  }

  async recordVisitedInstance(params: {
    instanceId: string;
    startUrl?: string | null;
  }): Promise<UserInstanceRecord | null> {
    const now = Date.now();
    const existing = await this.getInstanceById(params.instanceId);
    if (existing) {
      this.ctx.storage.sql.exec(
        "UPDATE user_instances SET last_opened_at = ? WHERE instance_id = ?",
        now,
        params.instanceId,
      );
      return { ...existing, last_opened_at: now };
    }

    const all = await this.listInstances();
    if (all.length >= MAX_INSTANCES_PER_USER) {
      return null;
    }

    const existingSlugs = new Set(all.map((r) => r.slug));
    // Derive a friendly display name from either u-<10hex>-<slug>-<6hex> or a raw instanceId.
    const scopedMatch = /^u-[0-9a-f]{10}-(.+)-[0-9a-f]{6}$/.exec(params.instanceId);
    const derivedRaw = scopedMatch ? scopedMatch[1] : params.instanceId;
    const baseSlug = normalizeInstanceSlug(derivedRaw) || "browser";
    const slug = this.allocateUniqueSlug(existingSlugs, baseSlug);
    const label = derivedRaw.slice(0, 48) || slug;

    const record: UserInstanceRecord = {
      slug,
      instance_id: params.instanceId,
      label,
      start_url: params.startUrl ?? null,
      created_at: now,
      last_opened_at: now,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO user_instances (slug, instance_id, label, start_url, created_at, last_opened_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      record.slug,
      record.instance_id,
      record.label,
      record.start_url,
      record.created_at,
      record.last_opened_at,
    );

    return record;
  }

  async renameInstance(
    slug: string,
    rawLabel: string,
  ): Promise<
    { ok: true; instance: UserInstanceRecord } | { ok: false; error: string; status: number }
  > {
    const label = rawLabel.trim().slice(0, 48);
    if (!label) {
      return { ok: false, error: "Browser name cannot be empty", status: 400 };
    }
    const existing = await this.getInstance(slug);
    if (!existing) {
      return { ok: false, error: "Browser not found", status: 404 };
    }
    this.ctx.storage.sql.exec(
      "UPDATE user_instances SET label = ? WHERE slug = ?",
      label,
      slug,
    );
    return { ok: true, instance: { ...existing, label } };
  }

  async touchInstance(slug: string): Promise<UserInstanceRecord | null> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE user_instances SET last_opened_at = ? WHERE slug = ?",
      now,
      slug,
    );
    return this.getInstance(slug);
  }

  async deleteInstance(slug: string): Promise<UserInstanceRecord | null> {
    const existing = await this.getInstance(slug);
    if (!existing) return null;
    this.ctx.storage.sql.exec("DELETE FROM user_instances WHERE slug = ?", slug);
    if (this.getAuthValue("mcp_selected_slug") === slug) {
      this.deleteAuthValue("mcp_selected_slug");
    }
    return existing;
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
