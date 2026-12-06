// Browsish glue around the official Bouncer (https://bouncer.semistrict.com)
// client SDK: Worker env parsing into the app's identity (origin key), policy
// and web-layer options. The SDK serves everything else: /.well-known/bouncer.json
// (policy sealed to Bouncer), the /mcp protected resource metadata, the /auth/*
// sign-in routes, sessions, and /mcp bearer verification.

import {
  BouncerClient,
  DEFAULT_BOUNCER_ISSUER,
  type BouncerClientConfig,
  type WaitlistMode,
} from "@bouncer/client";

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ALLOWED_DOMAINS?: string;
  /**
   * ML-DSA-65 origin key seed (`bqs_...`). Secret. Its public key is published in
   * `/.well-known/bouncer.json`, and it signs the client assertion on every token request.
   */
  BOUNCER_ORIGIN_SEED?: string;
}

/** Plain, structured-cloneable client config (what `BouncerClient.toConfig()` returns). */
export type BouncerConfig = Omit<BouncerClientConfig, "fetch">;

export const MCP_RESOURCE_PATH = "/mcp";
export const APP_NAME = "Browsish";
/** The SDK web layer's route prefix (its default `web.basePath`). */
const AUTH_BASE_PATH = "/auth";
/** Where a failed sign-in lands (with `bouncer_error` and `return_to`): the login page. */
const SIGN_IN_ERROR_PATH = "/";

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

/** The Bouncer issuer origin (`BOUNCER_ISSUER`, default `https://bouncer.semistrict.com`). */
function resolveIssuer(env: BouncerEnv): string {
  return new URL((env.BOUNCER_ISSUER ?? "").trim() || DEFAULT_BOUNCER_ISSUER).origin;
}

/**
 * The Bouncer client config for `origin`. Without `BOUNCER_ORIGIN_SEED` the client has no origin
 * key: the SDK then refuses every Bouncer route and session read loudly, while routes that need
 * no Bouncer (signed instance URLs) keep working.
 */
export function resolveBouncerConfig(env: BouncerEnv, origin: string): BouncerConfig {
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  const normalizedOrigin = new URL(origin).origin;
  const waitlistMode: WaitlistMode =
    env.BOUNCER_WAITLIST_MODE?.trim().toLowerCase() === "app" ? "app" : "bouncer";
  const allowedDomains = [
    ...new Set(
      parseList(env.BOUNCER_ALLOWED_DOMAINS)
        .map((raw) => raw.replace(/^@+/, ""))
        .filter(Boolean),
    ),
  ];
  return {
    issuer: resolveIssuer(env),
    origin: normalizedOrigin,
    ...(seed ? { originKey: { seed } } : {}),
    redirectUri: `${normalizedOrigin}${AUTH_BASE_PATH}/callback`,
    name: APP_NAME,
    waitlist: parseBooleanDefault(env.BOUNCER_WAITLIST, true),
    waitlistMode,
    admins: parseList(env.BOUNCER_ADMINS),
    allowedDomains,
    offlineAccess: true,
    web: {
      basePath: AUTH_BASE_PATH,
      errorPath: SIGN_IN_ERROR_PATH,
      protectedResource: {
        resource: `${normalizedOrigin}${MCP_RESOURCE_PATH}`,
        scopesSupported: ["openid", "offline_access"],
        resourceName: APP_NAME,
      },
    },
  };
}

/**
 * The client for `origin` under this Worker's env (the SDK caches the derived key, sealed
 * bouncer.json, JWKS and app token isolate-wide, so building one per request is cheap).
 */
export function bouncerClientFor(env: BouncerEnv, origin: string): BouncerClient {
  return new BouncerClient(resolveBouncerConfig(env, origin));
}
