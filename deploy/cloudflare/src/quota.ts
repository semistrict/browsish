// Per-user trial browser-minute quota helpers (pure, unit-tested).

export const DEFAULT_NEW_USER_LIMIT_MINUTES = 10;
export const MAX_TRIAL_INSTANCES_PER_USER = 3;
export const MAX_LEASE_GAP_MS = 5 * 60 * 1000;
export const TRIAL_ALARM_INTERVAL_MS = 30 * 1000;

export type QuotaTier = "unlimited" | "trial";

export type UserQuotaSummary = {
  tier: QuotaTier;
  limitMs: number | null;
  usedMs: number;
  remainingMs: number | null;
  exhausted: boolean;
};

export type ActiveLeaseRow = {
  instance_id: string;
  started_at: number;
  last_billed_at: number;
};

export function parseNewUserLimitMinutes(raw: string | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_NEW_USER_LIMIT_MINUTES;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_NEW_USER_LIMIT_MINUTES;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_NEW_USER_LIMIT_MINUTES;
  return Math.floor(n);
}

export function isPrivilegedQuotaUser(params: {
  isAdmin?: boolean;
  roles?: string[];
  permissions?: string[];
}): boolean {
  if (params.isAdmin) return true;
  if (params.roles?.some((r) => r === "admin" || r === "unlimited")) return true;
  if (params.permissions?.includes("unlimited")) return true;
  return false;
}

/**
 * Decide initial quota tier the first time a user is evaluated:
 * - Privileged users (admins / allowed domains) -> unlimited
 * - Existing users who already created instances before open-signup metering -> grandfathered unlimited
 * - Brand new signups when limitMinutes > 0 -> trial with `limitMinutes * 60_000` ms
 */
export function resolveInitialQuotaTier(params: {
  isPrivileged: boolean;
  existingInstanceCount: number;
  newUserLimitMinutes: number;
}): { tier: QuotaTier; limitMs: number | null } {
  if (params.isPrivileged || params.existingInstanceCount > 0 || params.newUserLimitMinutes <= 0) {
    return { tier: "unlimited", limitMs: null };
  }
  return {
    tier: "trial",
    limitMs: params.newUserLimitMinutes * 60_000,
  };
}

export function computeBillableDeltaMs(lastBilledAt: number, nowMs: number): number {
  if (!Number.isFinite(lastBilledAt) || !Number.isFinite(nowMs)) return 0;
  const raw = Math.max(0, nowMs - lastBilledAt);
  return Math.min(raw, MAX_LEASE_GAP_MS);
}

export function summarizeQuota(params: {
  tier: QuotaTier;
  limitMs: number | null;
  storedUsedMs: number;
  activeLeases: ActiveLeaseRow[];
  nowMs: number;
}): UserQuotaSummary {
  let inflightMs = 0;
  for (const lease of params.activeLeases) {
    inflightMs += computeBillableDeltaMs(lease.last_billed_at, params.nowMs);
  }
  const usedMs = Math.max(0, Math.floor(params.storedUsedMs + inflightMs));
  if (params.tier === "unlimited" || params.limitMs === null) {
    return {
      tier: "unlimited",
      limitMs: null,
      usedMs,
      remainingMs: null,
      exhausted: false,
    };
  }
  const remainingMs = Math.max(0, params.limitMs - usedMs);
  return {
    tier: "trial",
    limitMs: params.limitMs,
    usedMs,
    remainingMs,
    exhausted: remainingMs <= 0,
  };
}

export function formatRemainingDuration(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) return `${secs}s`;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}
