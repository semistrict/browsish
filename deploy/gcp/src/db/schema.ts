// Idempotent PostgreSQL DDL schema for the Browsish Google Cloud control plane.
// Consolidates Cloudflare's per-object SQLite tables (BrowsishUser, BrowsishLinks,
// BrowsishContainer, DeviceGrantStore) plus GCE VM pool state and distributed rate limiting.

export const POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_instances (
  user_sub TEXT NOT NULL,
  slug TEXT NOT NULL,
  instance_id TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  start_url TEXT,
  created_at BIGINT NOT NULL,
  last_opened_at BIGINT NOT NULL,
  PRIMARY KEY (user_sub, slug)
);
CREATE INDEX IF NOT EXISTS user_instances_sub_opened_idx
  ON user_instances (user_sub, last_opened_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS user_kv (
  user_sub TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_sub, key)
);

CREATE TABLE IF NOT EXISTS user_recordings (
  recording_id TEXT PRIMARY KEY,
  user_sub TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  instance_slug TEXT NOT NULL,
  instance_label TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  format TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  duration_ms BIGINT NOT NULL,
  fps INTEGER NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS user_recordings_sub_created_idx
  ON user_recordings (user_sub, created_at DESC);

CREATE TABLE IF NOT EXISTS browser_usage_leases (
  user_sub TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  last_billed_at BIGINT NOT NULL,
  PRIMARY KEY (user_sub, instance_id)
);

CREATE TABLE IF NOT EXISTS short_links (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  start_url TEXT,
  tab TEXT,
  site TEXT,
  opens_until BIGINT NOT NULL,
  opened BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS short_links_instance_idx
  ON short_links (instance_id, opens_until);
CREATE INDEX IF NOT EXISTS short_links_unopened_idx
  ON short_links (opened, opens_until);

CREATE TABLE IF NOT EXISTS device_grants (
  family TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  link_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  replaced INTEGER NOT NULL,
  rotated_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  home_screen BOOLEAN NOT NULL DEFAULT FALSE,
  home_screen_family TEXT,
  home_screen_grant TEXT
);
CREATE INDEX IF NOT EXISTS device_grants_instance_link_idx
  ON device_grants (instance_id, link_key);
CREATE INDEX IF NOT EXISTS device_grants_expiry_idx
  ON device_grants (expires_at);

CREATE TABLE IF NOT EXISTS device_grant_tokens (
  hash TEXT PRIMARY KEY,
  family TEXT NOT NULL REFERENCES device_grants(family) ON DELETE CASCADE,
  generation INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS device_grant_tokens_family_idx
  ON device_grant_tokens (family);

CREATE TABLE IF NOT EXISTS device_access_tokens (
  hash TEXT PRIMARY KEY,
  family TEXT NOT NULL REFERENCES device_grants(family) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  link_key TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS device_access_tokens_family_idx
  ON device_access_tokens (family);
CREATE INDEX IF NOT EXISTS device_access_tokens_expiry_idx
  ON device_access_tokens (expires_at);

CREATE TABLE IF NOT EXISTS instance_state (
  instance_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (instance_id, key)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  instance_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (instance_id, endpoint)
);

CREATE TABLE IF NOT EXISTS gce_vms (
  vm_name TEXT PRIMARY KEY,
  zone TEXT NOT NULL,
  internal_ip TEXT,
  external_ip TEXT,
  state TEXT NOT NULL, -- provisioning | warm | assigned | stopping | deleting
  instance_id TEXT UNIQUE,
  image_ref TEXT,
  boot_id TEXT,
  created_at BIGINT NOT NULL,
  assigned_at BIGINT,
  last_heartbeat_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS gce_vms_state_idx
  ON gce_vms (state, created_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start BIGINT NOT NULL,
  count INTEGER NOT NULL
);
`;
