// Per-user SQLite Durable Object managing a Bouncer user's browser instances
// and single-use rotating refresh tokens.

import { DurableObject } from "cloudflare:workers";
import {
  generateUserInstanceId,
  normalizeInstanceSlug,
} from "./auth.ts";
import {
  BouncerError,
  refreshSession,
  revokeToken,
  type BouncerConfig,
  type BouncerUser,
} from "./bouncer.ts";

export const MAX_INSTANCES_PER_USER = 20;

export type UserInstanceRecord = {
  slug: string;
  instance_id: string;
  label: string;
  start_url: string | null;
  created_at: number;
  last_opened_at: number;
};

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

  async revokeAndClearRefreshToken(issuer: string): Promise<void> {
    const token = this.getAuthValue("refresh_token");
    this.deleteAuthValue("refresh_token");
    if (token) {
      await revokeToken(issuer, token);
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
        const next = await refreshSession(config, { refreshToken: token });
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
    return existing;
  }
}
