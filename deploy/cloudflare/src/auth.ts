// Signed HttpOnly cookie helpers, CSRF checks, and user-scoped instance IDs.

import {
  fromBase64UrlText,
  toBase64Url,
  type BouncerUser,
} from "./bouncer.ts";

export const OAUTH_STATE_COOKIE = "browsish_oauth";
export const SESSION_COOKIE = "browsish_session";

export const OAUTH_STATE_TTL_SEC = 10 * 60; // 10 minutes
export const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
export const SESSION_REFRESH_INTERVAL_SEC = 60 * 60; // re-check Bouncer every 1 hour
export const RECORDING_DOWNLOAD_DEFAULT_TTL_SEC = 60 * 60; // 1 hour
export const RECORDING_DOWNLOAD_MAX_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

const OAUTH_DOMAIN_PREFIX = "browsish:oauth-state:v1:";
const SESSION_DOMAIN_PREFIX = "browsish:session:v1:";
const RECORDING_DOWNLOAD_DOMAIN_PREFIX = "browsish:recording-dl:v1:";

export interface RecordingDownloadPayload {
  recordingId: string;
  r2Key: string;
  contentType: string;
  filename: string;
  exp: number;
}

export interface OAuthStatePayload {
  state: string;
  codeVerifier: string;
  configId: string;
  returnTo: string;
  exp: number;
}

export interface SessionPayload {
  sub: string;
  role: string;
  roles: string[];
  isAdmin: boolean;
  waitlisted: boolean;
  name?: string;
  username?: string;
  iat: number;
  refreshAfter: number;
  exp: number;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return new Uint8Array(digest);
}

export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ha, hb);
  }
  if (ha.byteLength !== hb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ha.byteLength; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

async function signScopedPayload(
  secret: string,
  domainPrefix: string,
  payload: unknown,
): Promise<string> {
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${domainPrefix}${payloadB64}`),
    ),
  );
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function verifyScopedPayload<T extends { exp?: unknown }>(
  secret: string,
  domainPrefix: string,
  cookieValue: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<T | null> {
  if (!secret || !cookieValue) return null;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0 || dot !== cookieValue.lastIndexOf(".")) {
    return null;
  }
  const payloadB64 = cookieValue.slice(0, dot);
  const suppliedSig = cookieValue.slice(dot + 1);
  if (!payloadB64 || !suppliedSig) return null;

  const key = await importHmacKey(secret);
  const expectedSigBytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${domainPrefix}${payloadB64}`),
    ),
  );
  const expectedSig = toBase64Url(expectedSigBytes);
  if (!(await constantTimeEqual(suppliedSig, expectedSig))) {
    return null;
  }

  const decoded = fromBase64UrlText(payloadB64);
  if (!decoded) return null;
  let parsed: T;
  try {
    parsed = JSON.parse(decoded) as T;
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    nowSec > parsed.exp
  ) {
    return null;
  }
  return parsed;
}

export async function signOAuthStateCookie(
  secret: string,
  payload: OAuthStatePayload,
): Promise<string> {
  return signScopedPayload(secret, OAUTH_DOMAIN_PREFIX, payload);
}

export async function verifyOAuthStateCookie(
  secret: string,
  cookieValue: string,
  nowSec?: number,
): Promise<OAuthStatePayload | null> {
  const parsed = await verifyScopedPayload<OAuthStatePayload>(
    secret,
    OAUTH_DOMAIN_PREFIX,
    cookieValue,
    nowSec,
  );
  if (
    !parsed ||
    typeof parsed.state !== "string" ||
    typeof parsed.codeVerifier !== "string" ||
    typeof parsed.configId !== "string" ||
    typeof parsed.returnTo !== "string"
  ) {
    return null;
  }
  return parsed;
}

export function buildSessionPayload(
  user: BouncerUser,
  nowSec: number = Math.floor(Date.now() / 1000),
): SessionPayload {
  return {
    sub: user.sub,
    role: user.role,
    roles: user.roles,
    isAdmin: user.isAdmin,
    waitlisted: user.waitlisted,
    ...(user.name ? { name: user.name } : {}),
    ...(user.username ? { username: user.username } : {}),
    iat: nowSec,
    refreshAfter: nowSec + SESSION_REFRESH_INTERVAL_SEC,
    exp: nowSec + SESSION_TTL_SEC,
  };
}

export async function signSessionCookie(
  secret: string,
  payload: SessionPayload,
): Promise<string> {
  return signScopedPayload(secret, SESSION_DOMAIN_PREFIX, payload);
}

export async function verifySessionCookie(
  secret: string,
  cookieValue: string,
  nowSec?: number,
): Promise<SessionPayload | null> {
  const parsed = await verifyScopedPayload<SessionPayload>(
    secret,
    SESSION_DOMAIN_PREFIX,
    cookieValue,
    nowSec,
  );
  if (
    !parsed ||
    typeof parsed.sub !== "string" ||
    !parsed.sub ||
    typeof parsed.role !== "string" ||
    !Array.isArray(parsed.roles) ||
    typeof parsed.isAdmin !== "boolean" ||
    typeof parsed.waitlisted !== "boolean" ||
    typeof parsed.refreshAfter !== "number"
  ) {
    return null;
  }
  return parsed;
}

export async function signRecordingDownloadToken(
  secret: string,
  payload: RecordingDownloadPayload,
): Promise<string> {
  return signScopedPayload(secret, RECORDING_DOWNLOAD_DOMAIN_PREFIX, payload);
}

export async function verifyRecordingDownloadToken(
  secret: string,
  token: string,
  nowSec?: number,
): Promise<RecordingDownloadPayload | null> {
  const parsed = await verifyScopedPayload<RecordingDownloadPayload>(
    secret,
    RECORDING_DOWNLOAD_DOMAIN_PREFIX,
    token,
    nowSec,
  );
  if (
    !parsed ||
    typeof parsed.recordingId !== "string" ||
    !parsed.recordingId ||
    typeof parsed.r2Key !== "string" ||
    !parsed.r2Key.startsWith("recordings/") ||
    typeof parsed.contentType !== "string" ||
    !parsed.contentType ||
    typeof parsed.filename !== "string" ||
    !parsed.filename
  ) {
    return null;
  }
  return parsed;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export function serializeCookie(
  name: string,
  value: string,
  options: {
    path?: string;
    maxAge?: number;
    secure?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    httpOnly?: boolean;
  } = {},
): string {
  const parts = [`${name}=${value}`];
  parts.push(`Path=${options.path ?? "/"}`);
  if (typeof options.maxAge === "number") {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function clearCookieHeader(
  name: string,
  options: { path?: string; secure?: boolean } = {},
): string {
  return serializeCookie(name, "", {
    path: options.path ?? "/",
    maxAge: 0,
    secure: options.secure,
    sameSite: "Lax",
    httpOnly: true,
  });
}

export function sanitizeReturnTo(raw: string | null | undefined): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  // Reject control characters or embedded schemes.
  if (/[\r\n\0\\]/.test(trimmed)) {
    return "/";
  }
  return trimmed;
}

export function isSameOriginMutation(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin && origin !== "null") {
    return origin === url.origin;
  }
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite) {
    return secFetchSite === "same-origin" || secFetchSite === "none";
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

export function normalizeInstanceSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 32);
  return cleaned;
}

export async function computeUserInstancePrefix(userSub: string): Promise<string> {
  const hashBytes = await sha256Bytes(`browsish:user-inst:v1:${userSub}`);
  let userHex = "";
  for (let i = 0; i < 5; i++) {
    userHex += hashBytes[i].toString(16).padStart(2, "0");
  }
  return `u-${userHex}-`;
}

export async function isOwnedUserInstanceId(
  userSub: string,
  instanceId: string,
): Promise<boolean> {
  const prefix = await computeUserInstancePrefix(userSub);
  return instanceId.startsWith(prefix);
}

export async function generateUserInstanceId(
  userSub: string,
  slug: string,
): Promise<string> {
  const prefix = await computeUserInstancePrefix(userSub);
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  let randHex = "";
  for (let i = 0; i < 3; i++) {
    randHex += randBytes[i].toString(16).padStart(2, "0");
  }
  const safeSlug = normalizeInstanceSlug(slug) || "browser";
  // Format: u-<10 hex>-<slug up to 32>-<6 hex> -> max 52 chars, always matches INSTANCE_ID_RE
  return `${prefix}${safeSlug}-${randHex}`;
}
