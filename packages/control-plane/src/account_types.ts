// Shared per-user account record types used by both Cloudflare Durable Objects (BrowsishUser)
// and Google Cloud SQL PostgreSQL (deploy/gcp).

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

export function maskTailscaleKey(authKey: string): string | null {
  if (!authKey) return null;
  if (authKey.length <= 14) return `${authKey.slice(0, 6)}••••`;
  return `${authKey.slice(0, 12)}••••${authKey.slice(-4)}`;
}
