// Browsish glue around the official Bouncer (https://bouncer.semistrict.com)
// client SDK: Worker env parsing, per-isolate client reuse, the app's
// `/.well-known/bouncer.json` origin-key document, and the RFC 9728 Protected
// Resource Metadata for the /mcp endpoint.

import {
  BouncerClient,
  DEFAULT_BOUNCER_ISSUER,
  type BouncerAccessTokenClaims,
  type BouncerClientConfig,
  type WaitlistMode,
} from "@bouncer/client";

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ALLOWED_DOMAINS?: string;
  /** ML-DSA-65 origin key seed (`bqs_...`), published via `/.well-known/bouncer.json`. Secret. */
  BOUNCER_ORIGIN_SEED?: string;
}

/** Plain, structured-cloneable client config (what `BouncerClient.toConfig()` returns). */
export type BouncerConfig = Omit<BouncerClientConfig, "fetch">;

export const MCP_RESOURCE_PATH = "/mcp";
export const WELL_KNOWN_BOUNCER_PATH = "/.well-known/bouncer.json";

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
  const waitlistMode: WaitlistMode =
    env.BOUNCER_WAITLIST_MODE?.trim().toLowerCase() === "app" ? "app" : "bouncer";
  const allowedDomains = [
    ...new Set(
      parseList(env.BOUNCER_ALLOWED_DOMAINS)
        .map((raw) => raw.replace(/^@+/, ""))
        .filter(Boolean),
    ),
  ];
  const originSeed = env.BOUNCER_ORIGIN_SEED?.trim();
  return {
    issuer: new URL(rawIssuer).origin,
    origin: normalizedOrigin,
    redirectUri: `${normalizedOrigin}/auth/callback`,
    waitlist: parseBooleanDefault(env.BOUNCER_WAITLIST, true),
    waitlistMode,
    admins: parseList(env.BOUNCER_ADMINS),
    allowedDomains,
    offlineAccess: true,
    ...(originSeed ? { originKey: { seed: originSeed } } : {}),
  };
}

// One client per distinct config per isolate, so the registered `config_id`
// and the JWKS stay cached across requests and Durable Object RPC calls.
const clients = new Map<string, BouncerClient>();

export function getBouncerClient(config: BouncerConfig): BouncerClient {
  const key = JSON.stringify(config);
  let client = clients.get(key);
  if (!client) {
    client = new BouncerClient(config);
    clients.set(key, client);
  }
  return client;
}

/**
 * The client for `origin` under this Worker's env. Durable Objects call this with their own env
 * rather than receiving a config over RPC, so the origin seed never crosses an RPC boundary.
 */
export function bouncerClientFor(env: BouncerEnv, origin: string): BouncerClient {
  return getBouncerClient(resolveBouncerConfig(env, origin));
}

/**
 * Verifies a `/mcp` Bearer access token. Whoever starts a grant chooses its config, so the
 * token's policy verdicts (`waitlisted`, `role`, `admin_hash`) count only under our own
 * `config_id`.
 */
export async function verifyMcpAccessToken(
  client: BouncerClient,
  token: string,
): Promise<BouncerAccessTokenClaims> {
  return client.verifyAccessToken(token, {
    audience: [`${client.origin}${MCP_RESOURCE_PATH}`, client.origin],
    expectedConfigId: await client.getConfigId(),
  });
}

/**
 * Serves `GET /.well-known/bouncer.json`: this origin's ML-DSA-65 public key(s) plus its
 * non-sensitive policy fields. Public, unauthenticated, never redirected. Answers 503 when no
 * origin key is configured, since a document without keys lets Bouncer verify nothing.
 */
export async function serveWellKnownBouncerJson(
  request: Request,
  client: BouncerClient,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET" } });
  }
  if (!client.originKey) {
    console.error("BOUNCER_ORIGIN_SEED is not configured; cannot serve bouncer.json");
    return Response.json(
      {
        error: "temporarily_unavailable",
        error_description: "This deployment has no Bouncer origin key configured",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return Response.json(await client.getWellKnownBouncerJson(), {
    headers: { "Cache-Control": "public, max-age=300" },
  });
}

/** RFC 9728 metadata advertising Bouncer as the authorization server for `/mcp`. */
export async function getMcpResourceMetadata(
  client: BouncerClient,
): Promise<Record<string, unknown>> {
  const metadata = await client.getProtectedResourceMetadata({
    resource: `${client.origin}${MCP_RESOURCE_PATH}`,
    scopesSupported: client.offlineAccess ? ["openid", "offline_access"] : ["openid"],
  });
  return { ...metadata, resource_name: "Browsish" };
}
