// Capability links: /i/<token>/ URLs that open one browser read-only ("r") or read/write ("rw").
//
// A link is a bearer secret that gets pasted into chats and lands in histories, so it opens a
// browser only for LINK_TTL_SEC after it is minted. A device that opens it in time gets a device
// grant, an HttpOnly cookie scoped to the link's path, which keeps the link working on that device
// indefinitely. The same link opened anywhere else after the window is refused. A browser's
// signed-in owner can open its links anywhere.
//
// Clients that cannot keep the cookie send the grant as ?device_grant= on any request under the
// link instead: a Home Screen web app with a cookie jar of its own (iOS; the manifest's start URL
// carries it), and CDP or other WebSocket clients an agent drives (see agent_guide.ts).
//
// A tab link (the Share buttons') reaches one tab, named by `<boot id>.<tab id>` (see
// crates/browsish-server/src/tab_link.rs), and only the requests that tab needs (tabLinkReaches).
//
// Tokens are HS256 JWTs ({m, i, u?, t?, exp}) signed with SHARED_SECRET; mint.mjs mints the same
// format offline. A tab link's mode is "tr" or "trw" rather than "r" or "rw", so a Worker from
// before tab links refuses it instead of opening the whole browser. Legacy v1 tokens
// (<r|rw>.<instanceId>.<sig>) still verify.

import { base64UrlEncode, decodeBase64UrlJson } from "@bouncer/client";
import { constantTimeEqual, hmacSha256 } from "./auth.ts";

export type AccessMode = "r" | "rw";

export interface Capability {
  mode: AccessMode;
  instanceId: string;
  startUrl: string | null;
  /** The one tab a tab link reaches (`<boot id>.<tab id>`); null for the whole browser. */
  tab: string | null;
}

export interface VerifiedLink extends Capability {
  /** When the link stops opening on devices without its grant (Unix seconds). */
  opensUntil: number;
  /** Past its opening window: the link opens only on a device that holds its grant. */
  expired: boolean;
}

export const LINK_TTL_SEC = 10 * 60;

/**
 * Links minted before links expired carry no expiry. They keep opening until this moment so that
 * the devices using them meanwhile get a grant; afterwards they open only on those devices.
 */
export const UNEXPIRING_LINKS_OPEN_UNTIL_SEC = Date.UTC(2026, 11, 22) / 1000;

export const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LEGACY_TOKEN_RE = /^(r|rw)\.([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\.([A-Za-z0-9_-]{22})$/;
const JWT_TOKEN_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const LEGACY_SIG_BYTES = 16; // 128-bit truncated HMAC-SHA256
const JWT_HEADER_B64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"; // {"alg":"HS256","typ":"JWT"}
export const TAB_KEY_RE = /^[0-9a-f]{16}\.[1-9][0-9]{0,9}$/;
const TAB_MODES = { r: "tr", rw: "trw" } as const;
type TokenMode = AccessMode | (typeof TAB_MODES)[AccessMode];

const DEVICE_GRANT_COOKIE = "browsish_grant";
export const DEVICE_GRANT_PARAM = "device_grant";
const DEVICE_GRANT_DOMAIN = "browsish:device-grant:v1:";
/** Browsers cap cookie lifetimes at 400 days; every page load renews the grant. */
const DEVICE_GRANT_MAX_AGE_SEC = 400 * 24 * 60 * 60;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function sanitizeStartUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function jwtSignature(secret: string, signingInput: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, signingInput));
}

/** Mints a link token that opens `cap` for LINK_TTL_SEC from `nowSec`. */
export async function mintLinkToken(
  secret: string,
  cap: Capability,
  nowSec: number = nowSeconds(),
): Promise<string> {
  const payload: { m: TokenMode; i: string; u?: string; t?: string; exp: number } = {
    m: cap.tab ? TAB_MODES[cap.mode] : cap.mode,
    i: cap.instanceId,
    exp: nowSec + LINK_TTL_SEC,
  };
  if (cap.startUrl) payload.u = cap.startUrl;
  if (cap.tab) payload.t = cap.tab;
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  return `${signingInput}.${await jwtSignature(secret, signingInput)}`;
}

export function linkUrl(origin: string, token: string): string {
  return `${origin}/i/${token}/`;
}

export async function mintLinkUrl(
  secret: string,
  origin: string,
  cap: Capability,
  nowSec?: number,
): Promise<string> {
  return linkUrl(origin, await mintLinkToken(secret, cap, nowSec));
}

/**
 * Checks a link token's signature and shape. Returns null for a token this deployment did not
 * mint; an expired link still verifies, flagged `expired`, because a granted device may open it.
 */
export async function verifyLinkToken(
  secret: string,
  token: string,
  nowSec: number = nowSeconds(),
): Promise<VerifiedLink | null> {
  if (!secret) return null;

  const legacy = LEGACY_TOKEN_RE.exec(token);
  if (legacy) {
    const [, mode, instanceId, suppliedSig] = legacy;
    const full = await hmacSha256(secret, `browsish:v1:${mode}:${instanceId}`);
    const expectedSig = base64UrlEncode(full.subarray(0, LEGACY_SIG_BYTES));
    if (!(await constantTimeEqual(suppliedSig, expectedSig))) return null;
    return {
      mode: mode as AccessMode,
      instanceId,
      startUrl: null,
      tab: null,
      opensUntil: UNEXPIRING_LINKS_OPEN_UNTIL_SEC,
      expired: nowSec > UNEXPIRING_LINKS_OPEN_UNTIL_SEC,
    };
  }

  const jwt = JWT_TOKEN_RE.exec(token);
  if (!jwt) return null;
  const [, headerB64, payloadB64, suppliedSig] = jwt;
  const expectedSig = await jwtSignature(secret, `${headerB64}.${payloadB64}`);
  if (!(await constantTimeEqual(suppliedSig, expectedSig))) return null;

  let header: { alg?: unknown };
  let payload: { m?: unknown; i?: unknown; u?: unknown; t?: unknown; exp?: unknown };
  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    return null;
  }
  if (header?.alg !== "HS256" || !payload) return null;
  const tabLink = payload.m === "tr" || payload.m === "trw";
  if (!tabLink && payload.m !== "r" && payload.m !== "rw") return null;
  const mode: AccessMode = payload.m === "rw" || payload.m === "trw" ? "rw" : "r";
  if (typeof payload.i !== "string" || !INSTANCE_ID_RE.test(payload.i)) return null;

  let opensUntil = UNEXPIRING_LINKS_OPEN_UNTIL_SEC;
  if (payload.exp !== undefined) {
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    opensUntil = payload.exp;
  }

  let startUrl: string | null = null;
  if (payload.u !== undefined && payload.u !== null) {
    startUrl = sanitizeStartUrl(payload.u);
    if (!startUrl) return null;
  }

  // A tab link names its tab; a whole-browser link names none.
  if (tabLink !== (payload.t !== undefined)) return null;
  if (tabLink && (typeof payload.t !== "string" || !TAB_KEY_RE.test(payload.t))) return null;
  const tab = tabLink ? (payload.t as string) : null;

  return {
    mode,
    instanceId: payload.i,
    startUrl,
    tab,
    opensUntil,
    expired: nowSec > opensUntil,
  };
}

/**
 * Whether a tab link may make this request (under its link): the page and its built files, its
 * stream and media, and fresh Share links, nothing else. Everything browser-wide stays out of
 * reach: the tab list and other tabs, extensions, notifications, prompts and uploads, downloads,
 * DevTools, the exit node and device bridge, the browser's controls and Home Screen install.
 */
export function tabLinkReaches(method: string, innerPath: string): boolean {
  if (innerPath === "/ws" || innerPath === "/media-stream") return true;
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    innerPath === "/" ||
    innerPath === "/_browsish/share-links" ||
    /^\/assets\/[A-Za-z0-9._-]+$/.test(innerPath)
  );
}

/** The device grant of the link `token`: what a device keeps to go on opening it. */
export async function deviceGrant(secret: string, token: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, `${DEVICE_GRANT_DOMAIN}${token}`));
}

/** The Set-Cookie value that lets this device keep opening the link `token`. */
async function deviceGrantCookie(
  secret: string,
  token: string,
  secure: boolean,
): Promise<string> {
  const attributes = [
    `${DEVICE_GRANT_COOKIE}=${await deviceGrant(secret, token)}`,
    // Without a trailing slash the path matches /i/<token> and everything under /i/<token>/.
    // Browsers ignore a Path over 1024 bytes (a token with a very long start URL) and fall back
    // to the default path, which for the page load at /i/<token>/ is the same /i/<token>.
    `Path=/i/${token}`,
    `Max-Age=${DEVICE_GRANT_MAX_AGE_SEC}`,
    "HttpOnly",
    // Lax, so the grant still comes along when the link is clicked from another site.
    "SameSite=Lax",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

async function isDeviceGrant(secret: string, token: string, values: string[]): Promise<boolean> {
  if (values.length === 0) return false;
  const expected = await deviceGrant(secret, token);
  for (const value of values) {
    if (await constantTimeEqual(value, expected)) return true;
  }
  return false;
}

function cookiePairs(cookieHeader: string | null): string[] {
  return (cookieHeader ?? "").split(";").map((pair) => pair.trim()).filter(Boolean);
}

/** A request's Cookie header without device grants, for forwarding past the Worker. */
export function withoutDeviceGrants(cookieHeader: string | null): string | null {
  const kept = cookiePairs(cookieHeader).filter((p) => !p.startsWith(`${DEVICE_GRANT_COOKIE}=`));
  return kept.length > 0 ? kept.join("; ") : null;
}

/** The Home Screen start URL for the link `token`: it carries the device's grant. */
export async function grantedStartUrl(secret: string, token: string): Promise<string> {
  const grant = await deviceGrant(secret, token);
  return `/i/${token}/?${DEVICE_GRANT_PARAM}=${encodeURIComponent(grant)}`;
}

export interface LinkRequest {
  cookieHeader: string | null;
  /** The request's ?device_grant=, from a client that cannot keep the cookie. */
  offeredGrant: string | null;
  /** The signed-in user owns the link's browser. */
  ownedBySession: boolean;
  /** A page load, which renews the grant. */
  renewGrant: boolean;
  secure: boolean;
}

/**
 * Decides whether a request under the link `token` opens: within the link's window, on a device
 * holding its grant, or for its browser's owner. Returns null when it does not open, otherwise
 * the Set-Cookie value granting this device the link (null when the device holds it already and
 * nothing renews it).
 */
export async function admitLink(
  secret: string,
  token: string,
  link: VerifiedLink,
  request: LinkRequest,
): Promise<{ grantCookie: string | null } | null> {
  const prefix = `${DEVICE_GRANT_COOKIE}=`;
  const cookieGrants = cookiePairs(request.cookieHeader)
    .filter((pair) => pair.startsWith(prefix))
    .map((pair) => pair.slice(prefix.length));
  const holdsCookie = await isDeviceGrant(secret, token, cookieGrants);
  const granted =
    holdsCookie ||
    (request.offeredGrant !== null && (await isDeviceGrant(secret, token, [request.offeredGrant])));
  if (link.expired && !granted && !request.ownedBySession) return null;
  return {
    grantCookie:
      holdsCookie && !request.renewGrant
        ? null
        : await deviceGrantCookie(secret, token, request.secure),
  };
}
