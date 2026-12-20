// Runtime configuration for the Google Cloud (Cloud Run + Cloud SQL + GCS + GCE) control plane.

import { DEFAULT_BOUNCER_ISSUER } from "@bouncer/client";
import type { BouncerEnv } from "@browsish/control-plane/bouncer";
import type { ProfileVolumeEnv } from "@browsish/control-plane/profile_volume";
import type { PrivacyPolicyEnv } from "@browsish/control-plane/privacy_page";

export interface GcpConfig extends BouncerEnv, ProfileVolumeEnv, PrivacyPolicyEnv {
  port: number;
  host: string;
  publicOrigin: string;

  /** PostgreSQL connection string (Cloud SQL Unix socket or private VPC TCP URL). */
  databaseUrl: string;

  /** GCS bucket holding cladefs cells (`cladefs/`), recordings (`recordings/`), reports, and diagnostics. */
  gcsBucket: string;

  /** Secret for signing capability links, download tokens, and internal notify webhooks. */
  sharedSecret: string;

  /** Bearer token authenticating Cloud Run -> GCE `browsish-vm-agent` calls. */
  vmAgentToken: string;
  vmAgentPort: number;

  /** Optional token protecting `/internal/cron/reconcile` (in addition to Cloud Scheduler OIDC). */
  cronSecret: string;

  /** GCE Compute configuration for per-browser VMs. */
  gcpProject: string;
  gcpRegion: string;
  gcpZone: string;
  gceMachineType: string;
  gceImageFamily: string;
  gceNetwork: string;
  gceSubnetwork: string;
  gceServiceAccount: string;
  gceDiskSizeGb: number;
  gceAssignPublicIp: boolean;
  /** Default container image ref run inside each GCE VM (`browsish-chrome`). */
  browsishChromeImage: string;
  /** Number of idle warm standby GCE VMs kept ready for fast launch (default 1; 0 = cold boot on demand). */
  warmPoolSize: number;
  /** Optional hard cap on concurrent GCE VMs across the deployment (0 = unlimited). */
  maxTotalVms: number;
  /** Optional in-process reconcile interval ms (default 120_000; 0 disables in-process loop when using Cloud Scheduler). */
  reconcileIntervalMs: number;

  /** Trial quota, egress, handoff, privacy, and Bouncer settings (matching Cloudflare Worker env). */
  newUserLimitMinutes: number;
  ispEgressPool?: string;
  handoffCorsOrigins?: string;
  defaultStartUrl: string;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

export function loadGcpConfig(env: NodeJS.ProcessEnv = process.env): GcpConfig {
  const gcsBucket = (env.GCS_BUCKET || env.BROWSISH_GCS_BUCKET || "").trim();
  const gcpProject = (env.GCP_PROJECT || env.GOOGLE_CLOUD_PROJECT || "").trim();
  const gcpRegion = (env.GCP_REGION || "us-central1").trim();
  const gcpZone = (env.GCP_ZONE || `${gcpRegion}-a`).trim();
  const cladefsBucketUrl =
    (env.CLADEFS_BUCKET_URL || "").trim() || (gcsBucket ? `gs://${gcsBucket}/cladefs` : "");
  const cladefsEndpoint = (env.CLADEFS_S3_ENDPOINT || "").trim() || undefined;

  return {
    port: intEnv(env, "PORT", 8080, 1),
    host: (env.HOST || "0.0.0.0").trim(),
    publicOrigin: (env.BROWSISH_PUBLIC_ORIGIN || "").trim().replace(/\/+$/, ""),

    databaseUrl: (env.DATABASE_URL || "").trim(),
    gcsBucket,
    sharedSecret: (env.SHARED_SECRET || "").trim(),
    vmAgentToken: (env.VM_AGENT_TOKEN || "").trim(),
    vmAgentPort: intEnv(env, "VM_AGENT_PORT", 4751, 1),
    cronSecret: (env.CRON_SECRET || "").trim(),

    gcpProject,
    gcpRegion,
    gcpZone,
    gceMachineType: (env.GCE_MACHINE_TYPE || "e2-standard-4").trim(),
    gceImageFamily: (env.GCE_IMAGE_FAMILY || "browsish-browser").trim(),
    gceNetwork: (env.GCE_NETWORK || "browsish-vpc").trim(),
    gceSubnetwork: (env.GCE_SUBNETWORK || `browsish-subnet-${gcpRegion}`).trim(),
    gceServiceAccount: (env.GCE_SERVICE_ACCOUNT || "").trim(),
    gceDiskSizeGb: intEnv(env, "GCE_DISK_SIZE_GB", 30, 15),
    gceAssignPublicIp: boolEnv(env, "GCE_ASSIGN_PUBLIC_IP", false),
    browsishChromeImage: (env.BROWSISH_CHROME_IMAGE || "").trim(),
    warmPoolSize: intEnv(env, "WARM_POOL_SIZE", 1, 0),
    maxTotalVms: intEnv(env, "MAX_TOTAL_VMS", 0, 0),
    reconcileIntervalMs: intEnv(env, "RECONCILE_INTERVAL_MS", 120_000, 0),

    // BouncerEnv
    BOUNCER_ORIGIN_SEED: env.BOUNCER_ORIGIN_SEED?.trim(),
    BOUNCER_ISSUER: env.BOUNCER_ISSUER?.trim() || DEFAULT_BOUNCER_ISSUER,
    BOUNCER_WAITLIST: env.BOUNCER_WAITLIST?.trim() || "false",
    BOUNCER_WAITLIST_MODE: env.BOUNCER_WAITLIST_MODE?.trim() || "bouncer",
    BOUNCER_ADMINS: env.BOUNCER_ADMINS?.trim() || "",
    // Standalone GCP deployments are not listed in loopin.semistrict.com's trusted_clients by default.
    // Set LOOPIN_ORIGIN explicitly only when paired with a Loopin backend that trusts this deployment's origin.
    LOOPIN_ORIGIN: env.LOOPIN_ORIGIN?.trim() || "none",

    // ProfileVolumeEnv (native gs:// GCS or S3-compatible cladefs)
    CLADEFS_BUCKET_URL: cladefsBucketUrl || undefined,
    CLADEFS_S3_ENDPOINT: cladefsEndpoint,
    CLADEFS_AWS_REGION: env.CLADEFS_AWS_REGION?.trim() || "auto",
    CLADEFS_AWS_ACCESS_KEY_ID: env.CLADEFS_AWS_ACCESS_KEY_ID?.trim(),
    CLADEFS_AWS_SECRET_ACCESS_KEY: env.CLADEFS_AWS_SECRET_ACCESS_KEY?.trim(),
    CLADEFS_GCP_SERVICE_ACCOUNT_KEY: env.CLADEFS_GCP_SERVICE_ACCOUNT_KEY?.trim(),
    CLADEFS_MASTER_KEY: env.CLADEFS_MASTER_KEY?.trim(),

    // PrivacyPolicyEnv
    PRIVACY_OPERATOR: env.PRIVACY_OPERATOR?.trim(),
    PRIVACY_EMAIL: env.PRIVACY_EMAIL?.trim(),

    newUserLimitMinutes: intEnv(env, "BROWSISH_NEW_USER_LIMIT_MINUTES", 10, 0),
    ispEgressPool: env.ISP_EGRESS_POOL?.trim() || undefined,
    handoffCorsOrigins: env.HANDOFF_CORS_ORIGINS?.trim() || undefined,
    defaultStartUrl: (env.BROWSISH_DEFAULT_URL || "https://news.ycombinator.com").trim(),
  };
}
