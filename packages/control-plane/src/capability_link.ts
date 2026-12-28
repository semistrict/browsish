// Capability links: /i/<token>/ URLs that open one browser read-only ("r") or read/write ("rw").
//
// A link is a bearer secret that gets pasted into chats and lands in histories, so it opens a
// browser only for LINK_TTL_SEC after it is minted. A device that opens it in time becomes a
// device of the link, which keeps it working there for as long as the device keeps using it (see
// device_grants.ts). The same link opened anywhere else after the window is refused. A browser's
// signed-in owner can open its links anywhere.
//
// A tab link (the Share buttons') reaches one tab, named by `<boot id>.<tab id>` (see
// crates/browsish-server/src/tab_link.rs), and only the requests that tab needs (tabLinkReaches).
// Share locks it to the exact host (with leading `www.` normalized) its tab showed unless asked
// not to: Chrome's NavigationThrottle blocks off-site navigations, redirects, and popups, and the
// container shows and drives the tab only while it is on that host.
//
// The Worker mints short links: /i/<12 characters>/, an ID naming a record in the link registry
// (link_registry.ts), short enough for an agent to copy. Before those, and still from mint.mjs
// (which mints offline, with no registry to write to), tokens are HS256 JWTs ({m, i, u?, t?,
// s?, exp}) signed with SHARED_SECRET; both kinds open the same way. A tab link's mode is "tr" or "trw" rather than "r" or "rw", so a Worker from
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
  /**
   * The exact normalized host (as tab_link.rs `site_of` names it) a tab link is locked to;
   * null for one that reaches the tab on any site, and for the whole browser.
   */
  site: string | null;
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
/** A site as the container names one: a lowercase ASCII host, or a bracketed IPv6 address. */
export const SITE_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;
const MAX_SITE_LENGTH = 253;

export function isSite(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SITE_LENGTH && SITE_RE.test(value);
}

/** Whether `cap` names its tab and site well: a site only on a tab link. */
export function isWellFormedTarget(cap: Pick<Capability, "tab" | "site">): boolean {
  if (cap.tab === null) return cap.site === null;
  return TAB_KEY_RE.test(cap.tab) && (cap.site === null || isSite(cap.site));
}
const TAB_MODES = { r: "tr", rw: "trw" } as const;
type TokenMode = AccessMode | (typeof TAB_MODES)[AccessMode];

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
  const payload: { m: TokenMode; i: string; u?: string; t?: string; s?: string; exp: number } = {
    m: cap.tab ? TAB_MODES[cap.mode] : cap.mode,
    i: cap.instanceId,
    exp: nowSec + LINK_TTL_SEC,
  };
  if (cap.startUrl) payload.u = cap.startUrl;
  if (cap.tab) payload.t = cap.tab;
  if (cap.site) payload.s = cap.site;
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
      site: null,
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
  let payload: { m?: unknown; i?: unknown; u?: unknown; t?: unknown; s?: unknown; exp?: unknown };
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

  // A tab link names its tab, and maybe the site it is locked to; a whole-browser link neither.
  if (tabLink !== (payload.t !== undefined)) return null;
  if (tabLink && (typeof payload.t !== "string" || !TAB_KEY_RE.test(payload.t))) return null;
  const tab = tabLink ? (payload.t as string) : null;
  let site: string | null = null;
  if (payload.s !== undefined) {
    if (!tabLink || !isSite(payload.s)) return null;
    site = payload.s;
  }

  return {
    mode,
    instanceId: payload.i,
    startUrl,
    tab,
    site,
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
  if (["/ws", "/media-stream", "/image-stream"].includes(innerPath)) return true;
  // "Report a problem" (reports.ts) works from any viewer.
  if (method === "POST" && innerPath === "/api/reports") return true;
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    innerPath === "/" ||
    innerPath === "/link-probe" ||
    innerPath === "/_browsish/share-links" ||
    /^\/assets\/[A-Za-z0-9._-]+$/.test(innerPath)
  );
}
