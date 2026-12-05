// Browsish glue around the official Bouncer (https://bouncer.semistrict.com)
// client SDK: Worker env parsing, per-isolate client reuse, and RFC 9728
// Protected Resource Metadata for the /mcp endpoint.

import { BouncerClient, DEFAULT_BOUNCER_ISSUER, type WaitlistMode } from "@bouncer/client";

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ALLOWED_DOMAINS?: string;
}

/**
 * Plain-data Bouncer settings for one deployment origin. Kept serializable so
 * it can cross Durable Object RPC boundaries; turn it into a client with
 * {@link getBouncerClient}.
 */
export interface BouncerConfig {
  issuer: string;
  origin: string;
  redirectUri: string;
  waitlist: boolean;
  waitlistMode: WaitlistMode;
  admins: string[];
  allowedDomains: string[];
  offlineAccess: boolean;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function parseBooleanDefault(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  const v = raw.trim().toLowerCase();
  if (!v) return fallback;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  return fallback;
}

export function resolveBouncerConfig(env: BouncerEnv, origin: string): BouncerConfig {
  const normalizedOrigin = new URL(origin).origin;
  const rawIssuer = (env.BOUNCER_ISSUER ?? "").trim() || DEFAULT_BOUNCER_ISSUER;
  const issuer = new URL(rawIssuer).origin;
  const waitlist = parseBooleanDefault(env.BOUNCER_WAITLIST, true);
  const waitlistMode: WaitlistMode =
    env.BOUNCER_WAITLIST_MODE?.trim().toLowerCase() === "app" ? "app" : "bouncer";
  const admins = parseList(env.BOUNCER_ADMINS);
  const allowedDomains = [
    ...new Set(
      parseList(env.BOUNCER_ALLOWED_DOMAINS)
        .map((raw) => raw.replace(/^@+/, ""))
        .filter(Boolean),
    ),
  ];
  return {
    issuer,
    origin: normalizedOrigin,
    redirectUri: `${normalizedOrigin}/auth/callback`,
    waitlist,
    waitlistMode,
    admins,
    allowedDomains,
    offlineAccess: true,
  };
}

export function createBouncerClient(
  config: BouncerConfig,
  fetchImpl?: typeof fetch,
): BouncerClient {
  return new BouncerClient({
    issuer: config.issuer,
    origin: config.origin,
    redirectUri: config.redirectUri,
    waitlist: config.waitlist,
    waitlistMode: config.waitlistMode,
    admins: config.admins,
    allowedDomains: config.allowedDomains,
    offlineAccess: config.offlineAccess,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

// One client per distinct config per isolate, so the registered `config_id`
// and the JWKS stay cached across requests.
const clients = new Map<string, BouncerClient>();

export function getBouncerClient(config: BouncerConfig): BouncerClient {
  const key = JSON.stringify(config);
  let client = clients.get(key);
  if (!client) {
    client = createBouncerClient(config);
    clients.set(key, client);
  }
  return client;
}

export function buildProtectedResourceMetadata(
  config: BouncerConfig,
  options: {
    resourcePath?: string;
    configId?: string | null;
    resourceName?: string;
  } = {},
): Record<string, unknown> {
  const path = options.resourcePath ?? "/mcp";
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const resource = `${config.origin}${normalizedPath === "/" ? "" : normalizedPath}`;
  const bouncerBlock: Record<string, unknown> = {
    waitlist: config.waitlist,
    waitlist_mode: config.waitlistMode,
  };
  if (options.configId) {
    bouncerBlock.config_id = options.configId;
  }
  return {
    resource,
    authorization_servers: [config.issuer],
    scopes_supported: config.offlineAccess ? ["openid", "offline_access"] : ["openid"],
    bearer_methods_supported: ["header"],
    resource_name: options.resourceName ?? "Browsish",
    bouncer: bouncerBlock,
  };
}
