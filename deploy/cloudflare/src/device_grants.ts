// Device grants: how a device keeps a capability link (capability_link.ts) working after the
// link's opening window, the way an OAuth client keeps a session.
//
// A device that opens a link in time, or whose signed-in user owns the link's browser, becomes a
// device of the link and gets two credentials:
//
// - An access token, which every request under the link carries: the `browsish_access` cookie,
//   or ?access_token= from clients that cannot set cookies (CDP and other WebSocket clients). It
//   lasts ACCESS_TTL_SEC and is checked by signature alone.
// - A device grant: a refresh token, which buys a new access token and a new grant. Each grant
//   works once, so the device must keep the new one. A grant unused for GRANT_IDLE_TTL_SEC
//   expires: a device keeps the link as long as it keeps using it.
//
// Rotation is what makes a copied grant show: whichever holder refreshes second presents a
// replaced grant, and the device is revoked for both. Two allowances keep a device that is only
// in a hurry or unlucky from being revoked:
//
// - For REFRESH_GRACE_SEC after a refresh, the grant it replaced gets the same replacement:
//   requests already under way with it (several tabs, a page and its connections).
// - Until its replacement is used, a replaced grant stays good. A device whose response never
//   arrived (a page load abandoned, a connection dropped) tries again with it and gets a new
//   replacement; the lost one stops working.
//
// Browsers hold both as HttpOnly cookies. A page load refreshes an expired access token, and an
// open page refreshes before its token runs out (the injected snippet in index.ts). Other clients
// refresh at TOKEN_PATH (see agent_guide.ts). Grants are stored in the browser's Durable Object
// (DeviceGrantStore), where they stay until they expire.
//
// A Home Screen web app gets a grant of its own in its start URL (homeScreenStartUrl), redeemed
// on its first launch. iOS copies Safari's cookies into the app once, at install. Without its own
// grant, the app and Safari would both refresh one grant, and the second would revoke the first.
// Every launch opens the start URL, so a spent start URL grant is ignored rather than revoking.
//
// Cookies are set only for credentials that came from this client's own cookies, its first
// visit, or its own Home Screen launch. A grant in a request body (an agent's) or a link from
// another site never replaces a browser's cookies: else whoever holds a device could plant it in
// someone else's browser, then revoke it.
//
// The grants issued before refresh tokens never expired (an HMAC of the link). They keep working
// until LEGACY_GRANTS_ACCEPTED_UNTIL_SEC. A device that loads the page before then trades its
// legacy grant for a device grant.

import { base64UrlEncode } from "@bouncer/client";
import { constantTimeEqual, hmacSha256 } from "./auth.ts";
import { UNEXPIRING_LINKS_OPEN_UNTIL_SEC, type VerifiedLink } from "./capability_link.ts";

export const ACCESS_TTL_SEC = 60 * 60;
export const GRANT_IDLE_TTL_SEC = 30 * 24 * 60 * 60;
export const REFRESH_GRACE_SEC = 60;
/** An open page refreshes this long before its access token runs out. */
export const ACCESS_REFRESH_LEAD_SEC = 10 * 60;
export const LEGACY_GRANTS_ACCEPTED_UNTIL_SEC = UNEXPIRING_LINKS_OPEN_UNTIL_SEC;

export const ACCESS_COOKIE = "browsish_access";
export const GRANT_COOKIE = "browsish_grant";
export const ACCESS_TOKEN_PARAM = "access_token";
/** A Home Screen start URL's grant (or a legacy grant, from clients that saved one). */
export const DEVICE_GRANT_PARAM = "device_grant";
/**
 * Under a link's base path: trades a device grant for fresh credentials. One level deep, so that
 * a cookie whose Path attribute browsers ignore (over 1024 bytes: a link with a long start URL)
 * falls back to the same default path, /i/<token>, as the page's.
 */
export const TOKEN_PATH = "/token";

const ACCESS_PREFIX = "a1";
const GRANT_PREFIX = "g1";
const ACCESS_DOMAIN = "browsish:link-access:v1:";
const GRANT_DOMAIN = "browsish:device-grant:v2:";
const LINK_KEY_DOMAIN = "browsish:link-key:v1:";
const LEGACY_GRANT_DOMAIN = "browsish:device-grant:v1:";
const FAMILY_RE = /^[A-Za-z0-9_-]{22}$/;
const SIG_RE = /^[A-Za-z0-9_-]{43}$/;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------------------------
// Grant state, kept in the browser's Durable Object.

/** One device's current grant. */
export interface GrantState {
  /** The device: one per opening, constant across refreshes. */
  family: string;
  /** Which of the device's grants is current; each refresh moves it on. */
  generation: number;
  /** When the grant expires unless refreshed (Unix seconds). */
  expiresAt: number;
}

export type RefreshRefusal =
  /** No such device for this link (never issued, or expired and forgotten). */
  | "unknown"
  | "expired"
  | "revoked"
  /** A replaced grant, presented after the grace period: the device is now revoked. */
  | "reused"
  /** A replaced grant from a Home Screen start URL, which every launch replays: ignored. */
  | "stale";

export type RefreshOutcome = { ok: true; grant: GrantState } | { ok: false; reason: RefreshRefusal };

/** Who presents a grant: the device holding it, or a Home Screen start URL replaying it. */
export type PresentedBy = "device" | "start-url";

/** The SQL a Durable Object's storage offers (SqlStorage), as DeviceGrantStore uses it. */
export interface SqlExec {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): unknown[] };
}

interface GrantRow {
  family: string;
  /** The current grant's generation: the one issued last. */
  generation: number;
  /** The generation the device last presented, which the current one replaced; -1 for none. */
  replaced: number;
  rotated_at: number;
  expires_at: number;
  revoked_at: number | null;
  /** The device is a Home Screen app's, made by homeScreenGrant. */
  home_screen: number;
  home_screen_family: string | null;
}

function newFamily(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

/** The device grants of one browser's links, in its Durable Object's SQLite storage. */
export class DeviceGrantStore {
  private readonly sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS device_grants (
      family TEXT PRIMARY KEY,
      link_key TEXT NOT NULL,
      generation INTEGER NOT NULL,
      replaced INTEGER NOT NULL,
      rotated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      home_screen INTEGER NOT NULL,
      home_screen_family TEXT
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS device_grants_expiry ON device_grants (expires_at)");
  }

  private row(linkKey: string, family: string): GrantRow | null {
    const rows = this.sql
      .exec(
        `SELECT family, generation, replaced, rotated_at, expires_at, revoked_at, home_screen,
                home_screen_family
         FROM device_grants WHERE family = ? AND link_key = ?`,
        family,
        linkKey,
      )
      .toArray() as GrantRow[];
    return rows[0] ?? null;
  }

  /** Makes a new device of the link `linkKey`, and forgets expired ones. */
  issue(linkKey: string, now: number, homeScreen = false): GrantState {
    this.sql.exec("DELETE FROM device_grants WHERE expires_at <= ?", now);
    const grant = { family: newFamily(), generation: 0, expiresAt: now + GRANT_IDLE_TTL_SEC };
    this.sql.exec(
      `INSERT INTO device_grants
         (family, link_key, generation, replaced, rotated_at, expires_at, home_screen)
       VALUES (?, ?, 0, -1, ?, ?, ?)`,
      grant.family,
      linkKey,
      now,
      grant.expiresAt,
      homeScreen ? 1 : 0,
    );
    return grant;
  }

  /** Issues the device's next grant, replacing the one it presented, `replaced`. */
  private rotate(family: string, replaced: number, next: number, now: number): RefreshOutcome {
    const grant = { family, generation: next, expiresAt: now + GRANT_IDLE_TTL_SEC };
    this.sql.exec(
      `UPDATE device_grants SET generation = ?, replaced = ?, rotated_at = ?, expires_at = ?
       WHERE family = ?`,
      next,
      replaced,
      now,
      grant.expiresAt,
      family,
    );
    return { ok: true, grant };
  }

  /** Trades the device's grant `generation` for the next one (see the module comment). */
  refresh(
    linkKey: string,
    family: string,
    generation: number,
    presentedBy: PresentedBy,
    now: number,
  ): RefreshOutcome {
    const row = this.row(linkKey, family);
    if (!row || generation > row.generation) return { ok: false, reason: "unknown" };
    if (row.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (row.expires_at <= now) return { ok: false, reason: "expired" };
    const current = { ok: true as const, grant: { family, generation: row.generation, expiresAt: row.expires_at } };
    const inGrace = now - row.rotated_at < REFRESH_GRACE_SEC;

    // A Home Screen app's start URL grant: redeemed by the first launch, replayed by every other.
    // Anything else in a start URL is held to the same rules as a device presenting it.
    if (presentedBy === "start-url" && row.home_screen && generation === 0) {
      if (row.generation === 0) return this.rotate(family, 0, 1, now);
      if (row.replaced === 0 && inGrace) return current;
      return { ok: false, reason: "stale" };
    }

    if (generation === row.generation) return this.rotate(family, generation, generation + 1, now);
    if (generation === row.replaced) {
      if (inGrace) return current;
      // The current grant never came back: its response was lost. Replace it in turn.
      return this.rotate(family, generation, row.generation + 1, now);
    }
    this.sql.exec("UPDATE device_grants SET revoked_at = ? WHERE family = ?", now, family);
    return { ok: false, reason: "reused" };
  }

  /**
   * The grant a Home Screen web app installed from the device `parent` starts with: a new device,
   * not yet redeemed. A device has one such grant waiting at a time, so the manifest (which
   * browsers fetch on every page load) does not mint a device per fetch.
   */
  homeScreenGrant(linkKey: string, parent: string, now: number): GrantState | null {
    const row = this.row(linkKey, parent);
    if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
    if (row.home_screen_family) {
      const waiting = this.row(linkKey, row.home_screen_family);
      if (waiting && waiting.generation === 0 && waiting.revoked_at === null && waiting.expires_at > now) {
        return { family: waiting.family, generation: 0, expiresAt: waiting.expires_at };
      }
    }
    const grant = this.issue(linkKey, now, true);
    this.sql.exec(
      "UPDATE device_grants SET home_screen_family = ? WHERE family = ?",
      grant.family,
      parent,
    );
    return grant;
  }
}

/** A browser's DeviceGrantStore, as the Worker reaches it (its Durable Object's RPC methods). */
export interface DeviceGrantBackend {
  issue(linkKey: string): Promise<GrantState>;
  refresh(
    linkKey: string,
    family: string,
    generation: number,
    presentedBy: PresentedBy,
  ): Promise<RefreshOutcome>;
  homeScreenGrant(linkKey: string, parent: string): Promise<GrantState | null>;
}

// ---------------------------------------------------------------------------------------------
// Tokens. Both are bound to their link: a credential for one link opens no other.

/** How the Durable Object knows a link's devices, without keeping the link itself. */
export async function linkKey(secret: string, token: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, `${LINK_KEY_DOMAIN}${token}`));
}

async function signature(secret: string, domain: string, token: string, family: string, n: number) {
  return base64UrlEncode(await hmacSha256(secret, `${domain}${token}:${family}:${n}`));
}

async function signed(
  secret: string,
  prefix: string,
  domain: string,
  token: string,
  family: string,
  n: number,
): Promise<string> {
  return `${prefix}.${family}.${n}.${await signature(secret, domain, token, family, n)}`;
}

/** Parses and checks a token minted by `signed`; null when it is not one, for this link. */
async function verifySigned(
  secret: string,
  prefix: string,
  domain: string,
  token: string,
  raw: string,
): Promise<{ family: string; n: number } | null> {
  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== prefix) return null;
  const [, family, digits, sig] = parts;
  if (!FAMILY_RE.test(family) || !/^(0|[1-9][0-9]{0,11})$/.test(digits) || !SIG_RE.test(sig)) {
    return null;
  }
  const n = Number(digits);
  if (!(await constantTimeEqual(sig, await signature(secret, domain, token, family, n)))) return null;
  return { family, n };
}

export function signGrant(secret: string, token: string, grant: GrantState): Promise<string> {
  return signed(secret, GRANT_PREFIX, GRANT_DOMAIN, token, grant.family, grant.generation);
}

export async function verifyGrant(
  secret: string,
  token: string,
  raw: string,
): Promise<{ family: string; generation: number } | null> {
  const parsed = await verifySigned(secret, GRANT_PREFIX, GRANT_DOMAIN, token, raw);
  return parsed && { family: parsed.family, generation: parsed.n };
}

export function signAccess(
  secret: string,
  token: string,
  family: string,
  expiresAt: number,
): Promise<string> {
  return signed(secret, ACCESS_PREFIX, ACCESS_DOMAIN, token, family, expiresAt);
}

/** The device an access token stands for, while it lasts. */
export async function verifyAccess(
  secret: string,
  token: string,
  raw: string,
  now: number = nowSeconds(),
): Promise<{ family: string; expiresAt: number } | null> {
  const parsed = await verifySigned(secret, ACCESS_PREFIX, ACCESS_DOMAIN, token, raw);
  if (!parsed || parsed.n <= now) return null;
  return { family: parsed.family, expiresAt: parsed.n };
}

/** The grant every device of the link `token` got before refresh tokens: it never expired. */
export async function legacyDeviceGrant(secret: string, token: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, `${LEGACY_GRANT_DOMAIN}${token}`));
}

/** A device's credentials, freshly minted. */
export interface DeviceTokens {
  access: string;
  accessExpiresAt: number;
  grant: string;
  grantExpiresAt: number;
}

async function deviceTokens(
  secret: string,
  token: string,
  grant: GrantState,
  now: number,
): Promise<DeviceTokens> {
  const accessExpiresAt = now + ACCESS_TTL_SEC;
  return {
    access: await signAccess(secret, token, grant.family, accessExpiresAt),
    accessExpiresAt,
    grant: await signGrant(secret, token, grant),
    grantExpiresAt: grant.expiresAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Cookies.

function cookieAttributes(token: string, maxAgeSec: number, secure: boolean): string {
  const attributes = [
    // Without a trailing slash the path matches /i/<token> and everything under /i/<token>/.
    // Browsers ignore a Path over 1024 bytes (a token with a very long start URL) and fall back
    // to the default path, which for the page load at /i/<token>/ is the same /i/<token>.
    `Path=/i/${token}`,
    `Max-Age=${Math.max(0, maxAgeSec)}`,
    "HttpOnly",
    // Lax, so the cookies still come along when the link is clicked from another site (and
    // stay off other sites' POSTs to TOKEN_PATH).
    "SameSite=Lax",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

function credentialCookies(token: string, tokens: DeviceTokens, now: number, secure: boolean) {
  return [
    `${ACCESS_COOKIE}=${tokens.access}; ${cookieAttributes(token, tokens.accessExpiresAt - now, secure)}`,
    `${GRANT_COOKIE}=${tokens.grant}; ${cookieAttributes(token, tokens.grantExpiresAt - now, secure)}`,
  ];
}

function clearedGrantCookie(token: string, secure: boolean): string {
  return `${GRANT_COOKIE}=; ${cookieAttributes(token, 0, secure)}`;
}

function cookiePairs(cookieHeader: string | null): string[] {
  return (cookieHeader ?? "").split(";").map((pair) => pair.trim()).filter(Boolean);
}

function cookieValues(cookieHeader: string | null, name: string): string[] {
  const prefix = `${name}=`;
  return cookiePairs(cookieHeader)
    .filter((pair) => pair.startsWith(prefix))
    .map((pair) => pair.slice(prefix.length))
    .filter(Boolean);
}

/** A request's Cookie header without the link's credentials, for forwarding past the Worker. */
export function withoutDeviceCredentials(cookieHeader: string | null): string | null {
  const kept = cookiePairs(cookieHeader).filter(
    (p) => !p.startsWith(`${ACCESS_COOKIE}=`) && !p.startsWith(`${GRANT_COOKIE}=`),
  );
  return kept.length > 0 ? kept.join("; ") : null;
}

// ---------------------------------------------------------------------------------------------
// Admission: whether a request under a link opens it, and with which credentials.

/** Whether a request carries any of the link's credential cookies. */
export function carriesDeviceCookies(cookieHeader: string | null): boolean {
  return cookiePairs(cookieHeader).some(
    (p) => p.startsWith(`${ACCESS_COOKIE}=`) || p.startsWith(`${GRANT_COOKIE}=`),
  );
}

export interface LinkVisit {
  /**
   * What the request is. A page load may refresh the device's grant, or make the client a device;
   * TOKEN_PATH does nothing else; other requests only check access.
   */
  kind: "page" | "token" | "other";
  cookieHeader: string | null;
  /** ?access_token= */
  accessParam: string | null;
  /** ?device_grant= */
  grantParam: string | null;
  /** The grant in TOKEN_PATH's body. */
  bodyGrant: string | null;
  /**
   * The user opened the page directly (a Home Screen launch, the address bar, a bookmark), not
   * from another site: only then is a start URL grant redeemed (Sec-Fetch-Site).
   */
  directLaunch: boolean;
  /** The signed-in user owns the link's browser. */
  ownedBySession: boolean;
  secure: boolean;
}

/** Where the credential that admitted a request came from, when it earned new credentials. */
export type CredentialSource = "cookie" | "query" | "body" | "window";

export type Admission = Admitted | Refused;

export interface Admitted {
  admitted: true;
  /** The device admitted, if the request is a device's. */
  device: string | null;
  /**
   * The request carries the device's own grant (a cookie of the same device), not just an access
   * token: what lets it make a Home Screen app a device (homeScreenStartUrl). An access token
   * travels in URLs; a grant cookie does not.
   */
  holdsGrant: boolean;
  /** When the device's current access token runs out (Unix seconds), if known. */
  accessExpiresAt: number | null;
  /** Credentials minted for this request (in `setCookies` too, unless they came in its body). */
  tokens: DeviceTokens | null;
  source: CredentialSource | null;
  setCookies: string[];
}

export interface Refused {
  admitted: false;
  /** Grant storage could not be reached: try again, nothing is lost. */
  unavailable: boolean;
  setCookies: string[];
}

export interface LinkDevices {
  secret: string;
  token: string;
  link: VerifiedLink;
  grants: DeviceGrantBackend;
  nowSec?: number;
}

/**
 * Decides whether a request under a link opens: with a device's access token or grant, within the
 * link's window, or for its browser's owner. In order:
 *
 * 1. A Home Screen launch's start URL grant, redeemed on the app's first launch. It is tried
 *    before cookies because the app may start with Safari's cookies (see the module comment).
 * 2. An access token.
 * 3. A device grant (page loads and TOKEN_PATH), refreshed.
 * 4. A legacy grant, until LEGACY_GRANTS_ACCEPTED_UNTIL_SEC.
 * 5. The link's window, or the owner's session.
 *
 * Page loads and TOKEN_PATH admitted by 4 or 5 make the client a new device.
 */
export async function admitLink(devices: LinkDevices, visit: LinkVisit): Promise<Admission> {
  const { secret, token, link, grants } = devices;
  const now = devices.nowSec ?? nowSeconds();
  const key = await linkKey(secret, token);
  const setCookies: string[] = [];
  const renews = visit.kind !== "other";
  let unavailable = false;

  const cookieGrants = cookieValues(visit.cookieHeader, GRANT_COOKIE);
  const admitted = (device: string | null, accessExpiresAt: number | null): Admitted => ({
    admitted: true,
    device,
    holdsGrant: false,
    accessExpiresAt,
    tokens: null,
    source: null,
    setCookies,
  });
  const admitWith = async (grant: GrantState, source: CredentialSource): Promise<Admitted> => {
    const tokens = await deviceTokens(secret, token, grant, now);
    // A grant from a request's body is an agent's: its credentials go back in the body only.
    const toCookies = source !== "body";
    if (toCookies) setCookies.push(...credentialCookies(token, tokens, now, visit.secure));
    return {
      ...admitted(grant.family, tokens.accessExpiresAt),
      holdsGrant: toCookies,
      tokens,
      source,
    };
  };
  const refresh = async (raw: string, presentedBy: PresentedBy): Promise<RefreshOutcome | null> => {
    const parsed = await verifyGrant(secret, token, raw);
    if (!parsed) return null;
    try {
      return await grants.refresh(key, parsed.family, parsed.generation, presentedBy);
    } catch (err) {
      console.error("Could not refresh a device grant:", err);
      unavailable = true;
      return null;
    }
  };
  // Opening the link does not depend on storage: without it, the client gets no credentials.
  const admitAsNewDevice = async (source: CredentialSource): Promise<Admitted> => {
    if (!renews) return admitted(null, null);
    try {
      return await admitWith(await grants.issue(key), source);
    } catch (err) {
      console.error("Could not issue a device grant:", err);
      return admitted(null, null);
    }
  };

  if (visit.kind === "page" && visit.grantParam && visit.directLaunch) {
    const outcome = await refresh(visit.grantParam, "start-url");
    if (outcome?.ok) return admitWith(outcome.grant, "query");
  }

  if (visit.kind !== "token") {
    for (const raw of [visit.accessParam, ...cookieValues(visit.cookieHeader, ACCESS_COOKIE)]) {
      const access = raw ? await verifyAccess(secret, token, raw, now) : null;
      if (!access) continue;
      let holdsGrant = false;
      for (const g of cookieGrants) {
        if ((await verifyGrant(secret, token, g))?.family === access.family) holdsGrant = true;
      }
      return { ...admitted(access.family, access.expiresAt), holdsGrant };
    }
  }

  if (renews) {
    const presented: [string, CredentialSource][] = cookieGrants.map((g) => [g, "cookie"]);
    if (visit.kind === "token" && visit.bodyGrant) presented.unshift([visit.bodyGrant, "body"]);
    for (const [raw, source] of presented) {
      const outcome = await refresh(raw, "device");
      if (outcome?.ok) return admitWith(outcome.grant, source);
      if (outcome && source === "cookie") setCookies.push(clearedGrantCookie(token, visit.secure));
    }
  }

  if (now <= LEGACY_GRANTS_ACCEPTED_UNTIL_SEC) {
    const legacy = await legacyDeviceGrant(secret, token);
    const offered: [string | null, CredentialSource][] = [
      [visit.grantParam, "query"],
      [visit.kind === "token" ? visit.bodyGrant : null, "body"],
      ...cookieGrants.map((g): [string, CredentialSource] => [g, "cookie"]),
    ];
    for (const [raw, source] of offered) {
      if (raw && (await constantTimeEqual(raw, legacy))) return admitAsNewDevice(source);
    }
  }

  if (!link.expired || visit.ownedBySession) return admitAsNewDevice("window");
  return { admitted: false, unavailable, setCookies };
}

/**
 * Where a Home Screen web app installed from the device `device` opens: the link page, with a
 * grant of the app's own (redeemed by admitLink step 1). Without a device, the bare link page.
 */
export async function homeScreenStartUrl(
  secret: string,
  token: string,
  grants: DeviceGrantBackend,
  device: string | null,
): Promise<string> {
  const page = `/i/${token}/`;
  if (!device) return page;
  try {
    const grant = await grants.homeScreenGrant(await linkKey(secret, token), device);
    if (!grant) return page;
    return `${page}?${DEVICE_GRANT_PARAM}=${encodeURIComponent(await signGrant(secret, token, grant))}`;
  } catch (err) {
    console.error("Could not make a Home Screen grant:", err);
    return page;
  }
}
