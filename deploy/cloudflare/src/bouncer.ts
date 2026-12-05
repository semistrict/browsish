// Bouncer (https://bouncer.semistrict.com) OpenID Connect 1.0 + PKCE S256 client
// supporting Post-Quantum NIST FIPS 204 ML-DSA-65 (IETF JOSE AKP) and legacy ES256.

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const DEFAULT_BOUNCER_ISSUER = "https://bouncer.semistrict.com";
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SEC = 60;
const ML_DSA_65_PUBLIC_KEY_LEN = 1952;
const ML_DSA_65_SIGNATURE_LEN = 3309;

type SupportedJwtAlg = "ML-DSA-65" | "ES256";

export type WaitlistMode = "bouncer" | "app";

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ALLOWED_DOMAINS?: string;
}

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

export interface BouncerUser {
  sub: string;
  role: string;
  roles: string[];
  permissions: string[];
  isAdmin: boolean;
  waitlisted: boolean;
  name?: string;
  username?: string;
}

export interface BouncerIdTokenClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  iat?: number;
  auth_time?: number;
  config_id?: string;
  policy_hash?: string;
  role?: string;
  roles?: string[];
  permissions?: string[];
  waitlisted?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
}

export interface BouncerAccessTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  client_id: string;
  scope?: string;
  exp: number;
  iat?: number;
  jti?: string;
  actor_type?: "user" | "agent";
  role?: string;
  roles?: string[];
  permissions?: string[];
  waitlisted?: boolean;
  org_id?: string;
  org_name?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  agent_name?: string;
  agent_kind?: string;
  config_id?: string;
  policy_hash?: string;
}

export interface VerifiedAccessToken {
  claims: BouncerAccessTokenClaims;
  user: BouncerUser;
  actorType: "user" | "agent";
  clientId: string;
  scopes: string[];
}

export interface BouncerAuthResult {
  user: BouncerUser;
  claims: BouncerIdTokenClaims;
  idToken: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
}

export class BouncerError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "BouncerError";
    this.code = code;
    this.status = status;
  }
}

interface JwkPublic {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  pub?: string;
  kid?: string;
  use?: string;
  alg?: string;
}

interface CachedJwks {
  fetchedAt: number;
  keys: JwkPublic[];
}

const configIdCache = new Map<string, string>();
const jwksCache = new Map<string, CachedJwks>();

export function clearBouncerCaches(): void {
  configIdCache.clear();
  jwksCache.clear();
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64UrlBytes(b64url: string): Uint8Array | null {
  try {
    const padded =
      b64url.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (b64url.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function fromBase64UrlText(b64url: string): string | null {
  const bytes = fromBase64UrlBytes(b64url);
  if (!bytes) return null;
  try {
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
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
  const allowedDomains: string[] = [];
  const seenDomains = new Set<string>();
  for (const raw of parseList(env.BOUNCER_ALLOWED_DOMAINS)) {
    const domain = raw.replace(/^@+/, "");
    if (domain && !seenDomains.has(domain)) {
      seenDomains.add(domain);
      allowedDomains.push(domain);
    }
  }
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

export function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function computeCodeChallenge(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  return toBase64Url(new Uint8Array(digest));
}

function buildConfigPayload(config: BouncerConfig): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    origin: config.origin,
    waitlist: config.waitlist,
  };
  if (config.waitlist) {
    payload.waitlist_mode = config.waitlistMode;
  }
  if (config.admins.length > 0) {
    payload.admins = config.admins;
  }
  if (config.allowedDomains.length > 0) {
    payload.allowed_domains = config.allowedDomains;
  }
  return payload;
}

export async function ensureConfigId(
  config: BouncerConfig,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string> {
  const payload = buildConfigPayload(config);
  const cacheKey = `${config.issuer}|${JSON.stringify(payload)}`;
  const cached = configIdCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const res = await fetchFn(`${config.issuer}/oauth/config`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new BouncerError(
      "config_registration_failed",
      `Bouncer /oauth/config returned ${res.status}: ${text.slice(0, 200)}`,
      res.status,
    );
  }

  const body = (await res.json()) as { config_id?: unknown };
  if (typeof body.config_id !== "string" || !body.config_id) {
    throw new BouncerError(
      "invalid_config_response",
      "Bouncer /oauth/config response missing config_id",
    );
  }

  configIdCache.set(cacheKey, body.config_id);
  return body.config_id;
}

export async function createAuthorizationUrl(
  config: BouncerConfig,
  options?: {
    state?: string;
    prompt?: "login";
    fetchFn?: typeof fetch;
  },
): Promise<{
  url: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  configId: string;
}> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const configId = await ensureConfigId(config, fetchFn);
  const state = options?.state ?? randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await computeCodeChallenge(codeVerifier);

  const authUrl = new URL(`${config.issuer}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", config.origin);
  authUrl.searchParams.set("redirect_uri", config.redirectUri);
  authUrl.searchParams.set(
    "scope",
    config.offlineAccess ? "openid offline_access" : "openid",
  );
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("config_id", configId);
  if (options?.prompt) {
    authUrl.searchParams.set("prompt", options.prompt);
  }

  return {
    url: authUrl.toString(),
    state,
    codeVerifier,
    codeChallenge,
    configId,
  };
}

async function fetchJwksKeys(
  issuer: string,
  forceRefresh: boolean,
  fetchFn: typeof fetch,
): Promise<JwkPublic[]> {
  const now = Date.now();
  const cached = jwksCache.get(issuer);
  if (!forceRefresh && cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }

  const res = await fetchFn(`${issuer}/.well-known/jwks.json`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new BouncerError(
      "jwks_fetch_failed",
      `Failed to fetch Bouncer JWKS (${res.status})`,
      res.status,
    );
  }
  const data = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(data.keys)) {
    throw new BouncerError("invalid_jwks", "Bouncer JWKS response missing keys array");
  }
  const keys = data.keys as JwkPublic[];
  jwksCache.set(issuer, { fetchedAt: now, keys });
  return keys;
}

function parseSupportedAlg(alg: unknown, tokenLabel: string): SupportedJwtAlg {
  if (alg === "ML-DSA-65" || alg === "ES256") {
    return alg;
  }
  throw new BouncerError(
    "unsupported_alg",
    `Unsupported ${tokenLabel} algorithm: ${String(alg)}`,
  );
}

function findMatchingKey(
  keys: JwkPublic[],
  alg: SupportedJwtAlg,
  kid: string | undefined,
): JwkPublic | null {
  const matchingAlgKeys =
    alg === "ML-DSA-65"
      ? keys.filter(
          (k) =>
            k.kty === "AKP" &&
            (k.alg === undefined || k.alg === "ML-DSA-65") &&
            typeof k.pub === "string" &&
            k.pub.length > 0,
        )
      : keys.filter(
          (k) =>
            k.kty === "EC" &&
            k.crv === "P-256" &&
            typeof k.x === "string" &&
            typeof k.y === "string",
        );
  if (kid) {
    return matchingAlgKeys.find((k) => k.kid === kid) ?? null;
  }
  return matchingAlgKeys.length === 1 ? matchingAlgKeys[0] : null;
}

async function verifyJwtSignature(
  alg: SupportedJwtAlg,
  jwk: JwkPublic,
  signingInput: Uint8Array,
  sigBytes: Uint8Array,
  tokenLabel: string,
): Promise<void> {
  if (alg === "ML-DSA-65") {
    const pubBytes = typeof jwk.pub === "string" ? fromBase64UrlBytes(jwk.pub) : null;
    if (
      !pubBytes ||
      pubBytes.byteLength !== ML_DSA_65_PUBLIC_KEY_LEN ||
      sigBytes.byteLength !== ML_DSA_65_SIGNATURE_LEN
    ) {
      throw new BouncerError(
        "invalid_signature",
        `Invalid ML-DSA-65 key or signature length on ${tokenLabel}`,
      );
    }
    const verified = ml_dsa65.verify(sigBytes, signingInput, pubBytes);
    if (!verified) {
      throw new BouncerError(
        "invalid_signature",
        `Invalid ML-DSA-65 signature on ${tokenLabel}`,
      );
    }
    return;
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: jwk.x,
      y: jwk.y,
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );

  const sigBuf = new Uint8Array(sigBytes.byteLength);
  sigBuf.set(sigBytes);
  const inputBuf = new Uint8Array(signingInput.byteLength);
  inputBuf.set(signingInput);
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    cryptoKey,
    sigBuf,
    inputBuf,
  );
  if (!verified) {
    throw new BouncerError("invalid_signature", `Invalid ES256 signature on ${tokenLabel}`);
  }
}

function claimsToUser(
  claims: Pick<
    BouncerIdTokenClaims,
    "sub" | "role" | "roles" | "permissions" | "waitlisted" | "name" | "preferred_username"
  >,
): BouncerUser {
  const roles = Array.isArray(claims.roles)
    ? claims.roles.filter((r): r is string => typeof r === "string")
    : typeof claims.role === "string" && claims.role
      ? [claims.role]
      : ["member"];
  const role =
    typeof claims.role === "string" && claims.role
      ? claims.role
      : roles[0] ?? "member";
  const permissions = Array.isArray(claims.permissions)
    ? claims.permissions.filter((p): p is string => typeof p === "string")
    : [];
  const isAdmin = role === "admin" || roles.includes("admin");
  return {
    sub: claims.sub,
    role,
    roles,
    permissions,
    isAdmin,
    waitlisted: Boolean(claims.waitlisted),
    ...(typeof claims.name === "string" && claims.name ? { name: claims.name } : {}),
    ...(typeof claims.preferred_username === "string" && claims.preferred_username
      ? { username: claims.preferred_username }
      : {}),
  };
}

export async function verifyIdToken(
  idToken: string,
  options: {
    issuer: string;
    audience: string;
    expectedConfigId?: string;
    nowSec?: number;
    fetchFn?: typeof fetch;
  },
): Promise<{ claims: BouncerIdTokenClaims; user: BouncerUser }> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new BouncerError("invalid_id_token", "Malformed JWT id_token");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const headerText = fromBase64UrlText(headerB64);
  const payloadText = fromBase64UrlText(payloadB64);
  const sigBytes = fromBase64UrlBytes(sigB64);
  if (!headerText || !payloadText || !sigBytes) {
    throw new BouncerError("invalid_id_token", "Failed to decode JWT id_token segments");
  }

  let header: { alg?: unknown; kid?: unknown };
  let claims: BouncerIdTokenClaims;
  try {
    header = JSON.parse(headerText) as { alg?: unknown; kid?: unknown };
    claims = JSON.parse(payloadText) as BouncerIdTokenClaims;
  } catch {
    throw new BouncerError("invalid_id_token", "Invalid JSON inside JWT id_token");
  }

  const alg = parseSupportedAlg(header.alg, "id_token");
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  let keys = await fetchJwksKeys(options.issuer, false, fetchFn);
  let jwk = findMatchingKey(keys, alg, kid);
  if (!jwk) {
    // Key rotation: refresh JWKS once on unknown kid.
    keys = await fetchJwksKeys(options.issuer, true, fetchFn);
    jwk = findMatchingKey(keys, alg, kid);
  }
  if (!jwk) {
    throw new BouncerError(
      "unknown_kid",
      `No matching ${alg} signing key found in Bouncer JWKS${kid ? ` for kid ${kid}` : ""}`,
    );
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  await verifyJwtSignature(alg, jwk, signingInput, sigBytes, "id_token");

  if (claims.iss !== options.issuer) {
    throw new BouncerError(
      "invalid_issuer",
      `Unexpected id_token issuer: ${String(claims.iss)}`,
    );
  }

  const audMatch = Array.isArray(claims.aud)
    ? claims.aud.includes(options.audience)
    : claims.aud === options.audience;
  if (!audMatch) {
    throw new BouncerError(
      "invalid_audience",
      `Unexpected id_token audience: ${JSON.stringify(claims.aud)}`,
    );
  }

  if (options.expectedConfigId && claims.config_id !== options.expectedConfigId) {
    throw new BouncerError(
      "policy_mismatch",
      `id_token config_id mismatch (expected ${options.expectedConfigId}, got ${String(claims.config_id)})`,
    );
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw new BouncerError("invalid_exp", "id_token missing numeric exp claim");
  }
  if (nowSec > claims.exp + CLOCK_SKEW_SEC) {
    throw new BouncerError("token_expired", "id_token has expired");
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new BouncerError("invalid_sub", "id_token missing sub claim");
  }

  return { claims, user: claimsToUser(claims) };
}

export async function verifyAccessToken(
  accessToken: string,
  options: {
    issuer: string;
    audience: string | string[];
    requiredScopes?: string[];
    nowSec?: number;
    fetchFn?: typeof fetch;
  },
): Promise<VerifiedAccessToken> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const parts = accessToken.split(".");
  if (parts.length !== 3) {
    throw new BouncerError("invalid_token", "Malformed JWT access token");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const headerText = fromBase64UrlText(headerB64);
  const payloadText = fromBase64UrlText(payloadB64);
  const sigBytes = fromBase64UrlBytes(sigB64);
  if (!headerText || !payloadText || !sigBytes) {
    throw new BouncerError("invalid_token", "Failed to decode JWT access token segments");
  }

  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  let claims: BouncerAccessTokenClaims;
  try {
    header = JSON.parse(headerText) as { alg?: unknown; typ?: unknown; kid?: unknown };
    claims = JSON.parse(payloadText) as BouncerAccessTokenClaims;
  } catch {
    throw new BouncerError("invalid_token", "Invalid JSON inside JWT access token");
  }

  const alg = parseSupportedAlg(header.alg, "access token");
  const normalizedTyp = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
  if (normalizedTyp !== "at+jwt" && normalizedTyp !== "application/at+jwt") {
    throw new BouncerError(
      "invalid_token",
      `Invalid access token typ: ${String(header.typ ?? "")}`,
    );
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  let keys = await fetchJwksKeys(options.issuer, false, fetchFn);
  let jwk = findMatchingKey(keys, alg, kid);
  if (!jwk) {
    keys = await fetchJwksKeys(options.issuer, true, fetchFn);
    jwk = findMatchingKey(keys, alg, kid);
  }
  if (!jwk) {
    throw new BouncerError(
      "unknown_kid",
      `No matching ${alg} signing key found in Bouncer JWKS${kid ? ` for kid ${kid}` : ""}`,
    );
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  await verifyJwtSignature(alg, jwk, signingInput, sigBytes, "access token");

  const normalizedIssuer = options.issuer.replace(/\/+$/, "");
  if (claims.iss !== normalizedIssuer) {
    throw new BouncerError(
      "invalid_issuer",
      `Unexpected access token issuer: ${String(claims.iss)}`,
    );
  }

  const expectedAudiences = (Array.isArray(options.audience) ? options.audience : [options.audience])
    .map((a) => a.trim())
    .filter(Boolean);
  const tokenAudiences = Array.isArray(claims.aud)
    ? claims.aud
    : typeof claims.aud === "string"
      ? [claims.aud]
      : [];
  const audMatch = expectedAudiences.some((expected) => tokenAudiences.includes(expected));
  if (!audMatch) {
    throw new BouncerError(
      "invalid_audience",
      `Unexpected access token audience: ${JSON.stringify(claims.aud)}`,
    );
  }

  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new BouncerError("invalid_sub", "Access token missing sub claim");
  }
  if (typeof claims.client_id !== "string" || claims.client_id.length === 0) {
    throw new BouncerError("invalid_token", "Access token missing client_id claim");
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw new BouncerError("invalid_exp", "Access token missing numeric exp claim");
  }
  if (nowSec > claims.exp + CLOCK_SKEW_SEC) {
    throw new BouncerError("token_expired", "Access token has expired");
  }
  if (typeof claims.iat === "number" && Number.isFinite(claims.iat) && claims.iat - CLOCK_SKEW_SEC > nowSec) {
    throw new BouncerError("invalid_token", "Access token issued in the future");
  }

  const scopes =
    typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  if (options.requiredScopes && options.requiredScopes.length > 0) {
    const granted = new Set(scopes);
    const missing = options.requiredScopes.filter((s) => !granted.has(s));
    if (missing.length > 0) {
      throw new BouncerError(
        "insufficient_scope",
        `Access token missing required scope(s): ${missing.join(", ")}`,
        403,
      );
    }
  }

  return {
    claims,
    user: claimsToUser(claims),
    actorType: claims.actor_type === "agent" ? "agent" : "user",
    clientId: claims.client_id,
    scopes,
  };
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

interface TokenEndpointResponse {
  access_token?: unknown;
  id_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
}

async function callTokenEndpoint(
  config: BouncerConfig,
  params: URLSearchParams,
  expectedConfigId: string,
  fetchFn: typeof fetch,
): Promise<BouncerAuthResult> {
  const res = await fetchFn(`${config.issuer}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.toString(),
  });

  let body: TokenEndpointResponse;
  try {
    body = (await res.json()) as TokenEndpointResponse;
  } catch {
    throw new BouncerError(
      "token_exchange_failed",
      `Bouncer /oauth/token returned non-JSON (${res.status})`,
      res.status,
    );
  }

  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : "token_exchange_failed";
    const desc =
      typeof body.error_description === "string"
        ? body.error_description
        : `Token endpoint failed (${res.status})`;
    throw new BouncerError(code, desc, res.status);
  }

  if (typeof body.id_token !== "string" || typeof body.access_token !== "string") {
    throw new BouncerError(
      "invalid_token_response",
      "Bouncer /oauth/token response missing id_token or access_token",
    );
  }

  const { claims, user } = await verifyIdToken(body.id_token, {
    issuer: config.issuer,
    audience: config.origin,
    expectedConfigId,
    fetchFn,
  });

  return {
    user,
    claims,
    idToken: body.id_token,
    accessToken: body.access_token,
    ...(typeof body.refresh_token === "string" && body.refresh_token
      ? { refreshToken: body.refresh_token }
      : {}),
    ...(typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
      ? { expiresIn: body.expires_in }
      : {}),
  };
}

export async function exchangeCode(
  config: BouncerConfig,
  params: {
    code: string;
    codeVerifier: string;
    configId: string;
    fetchFn?: typeof fetch;
  },
): Promise<BouncerAuthResult> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: config.redirectUri,
    client_id: config.origin,
    code_verifier: params.codeVerifier,
  });
  return callTokenEndpoint(config, form, params.configId, fetchFn);
}

export async function refreshSession(
  config: BouncerConfig,
  params: {
    refreshToken: string;
    fetchFn?: typeof fetch;
  },
): Promise<BouncerAuthResult> {
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const configId = await ensureConfigId(config, fetchFn);
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: config.origin,
    config_id: configId,
  });
  return callTokenEndpoint(config, form, configId, fetchFn);
}

export async function revokeToken(
  issuer: string,
  token: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const form = new URLSearchParams({ token });
  await fetchFn(`${issuer}/oauth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }).catch(() => {});
}
