// Device grants: how a device keeps a capability link (capability_link.ts) working after the
// link's opening window, the way an OAuth client keeps a session.
//
// A device that opens a link in time, or whose signed-in user owns the link's browser, becomes a
// device of the link and gets two credentials, both short tokens (short_token.ts) that name
// state kept in the browser's Durable Object (DeviceGrantStore):
//
// - An access token, which every request under the link carries: the `browsish_access` cookie,
//   or ?access_token= from clients that cannot set cookies (CDP and other WebSocket clients). It
//   lasts ACCESS_TTL_SEC, and stops working at once if the device is revoked.
// - A device grant: a refresh token, which buys a new access token and a new grant. Each grant
//   works once, so the device must keep the new one. A grant unused for GRANT_IDLE_TTL_SEC
//   expires: a device keeps the link as long as it keeps using it.
//
// Rotation is what makes a copied grant show: whichever holder refreshes second presents a
// replaced grant, and the device is revoked for both. Two allowances keep a device that is only
// in a hurry or unlucky from being revoked:
//
// - For REFRESH_GRACE_SEC after a refresh, the grant it replaced still refreshes, to the same
//   generation: requests already under way with it (several tabs, a page and its connections).
// - Until its replacement is used, a replaced grant stays good. A device whose response never
//   arrived (a page load abandoned, a connection dropped) tries again with it and gets a new
//   replacement; the lost one stops working.
//
// Browsers hold both as HttpOnly cookies. A page load refreshes an expired access token, and an
// open page refreshes before its token runs out (the injected snippet in index.ts). Other clients
// refresh at TOKEN_PATH (see agent_guide.ts).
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
// Earlier credentials keep working until LEGACY_GRANTS_ACCEPTED_UNTIL_SEC: the never-expiring
// grants from before refresh tokens (an HMAC of the link, traded for a device on a page load),
// and the signed grants and access tokens of the first refresh tokens (legacyGrant, legacyAccess).

import { base64UrlEncode } from "@bouncer/client";
import { constantTimeEqual, hmacSha256 } from "./auth.ts";
import { UNEXPIRING_LINKS_OPEN_UNTIL_SEC, type VerifiedLink } from "./capability_link.ts";
import { randomShortToken, SHORT_TOKEN_RE, tokenHash } from "./short_token.ts";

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
 * a cookie whose Path attribute browsers ignore (over 1024 bytes: a long legacy link) falls back
 * to the same default path, /i/<token>, as the page's.
 */
export const TOKEN_PATH = "/token";

const LINK_KEY_DOMAIN = "browsish:link-key:v1:";
const LEGACY_GRANT_DOMAIN = "browsish:device-grant:v1:";
const LEGACY_SIGNED_GRANT = { prefix: "g1", domain: "browsish:device-grant:v2:" };
const LEGACY_SIGNED_ACCESS = { prefix: "a1", domain: "browsish:link-access:v1:" };
const FAMILY_RE = /^[A-Za-z0-9_-]{22}$/;
const SIG_RE = /^[A-Za-z0-9_-]{43}$/;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------------------------
// Grant state, kept in the browser's Durable Object.

/** A device's credentials, freshly issued. */
export interface DeviceTokens {
  access: string;
  accessExpiresAt: number;
  grant: string;
  grantExpiresAt: number;
}

/** A device and the credentials just issued to it. */
export interface IssuedDevice {
  /** The device: one per opening, constant across refreshes. */
  family: string;
  tokens: DeviceTokens;
}

/** A grant as presented: a short token, or a legacy signed grant (already verified). */
export type GrantRef = { token: string } | { family: string; generation: number };

export type RefreshRefusal =
  /** No such grant for this link (never issued, or expired and forgotten). */
  | "unknown"
  | "expired"
  | "revoked"
  /** A replaced grant whose replacement was used: the device is now revoked. */
  | "reused"
  /** A spent grant from a Home Screen start URL, which every launch replays: ignored. */
  | "stale";

export type RefreshOutcome = { ok: true; device: IssuedDevice } | { ok: false; reason: RefreshRefusal };

/** Who presents a grant: the device holding it, or a Home Screen start URL replaying it. */
export type PresentedBy = "device" | "start-url";

/** The SQL a Durable Object's storage offers (SqlStorage), as the stores here use it. */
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
  /** The Home Screen device waiting for its first launch, and its grant. */
  home_screen_family: string | null;
  home_screen_grant: string | null;
}

/** Fresh tokens, hashed ahead of the synchronous storage work that may use them. */
interface Fresh {
  grant: string;
  grantHash: string;
  access: string;
  accessHash: string;
}

async function fresh(): Promise<Fresh> {
  const grant = randomShortToken();
  const access = randomShortToken();
  return { grant, grantHash: await tokenHash(grant), access, accessHash: await tokenHash(access) };
}

function newFamily(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * The device grants of one browser's links, in its Durable Object's SQLite storage. Tokens are
 * kept as hashes. Each method hashes first and then does its storage work without awaiting, so
 * that no other request runs in between: a refresh is atomic.
 */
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
    // Added with short tokens.
    if (!this.hasColumn("device_grants", "home_screen_grant")) {
      sql.exec("ALTER TABLE device_grants ADD COLUMN home_screen_grant TEXT");
    }
    // Every grant token issued, to tell a replaced one (revoking) from one never issued.
    sql.exec(`CREATE TABLE IF NOT EXISTS device_grant_tokens (
      hash TEXT PRIMARY KEY,
      family TEXT NOT NULL,
      generation INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS device_grant_tokens_family ON device_grant_tokens (family)");
    sql.exec(`CREATE TABLE IF NOT EXISTS device_access_tokens (
      hash TEXT PRIMARY KEY,
      family TEXT NOT NULL,
      link_key TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    sql.exec(
      "CREATE INDEX IF NOT EXISTS device_access_tokens_family ON device_access_tokens (family)",
    );
  }

  private hasColumn(table: string, column: string): boolean {
    return (this.sql.exec(`PRAGMA table_info(${table})`).toArray() as { name: string }[]).some(
      (c) => c.name === column,
    );
  }

  private row(linkKey: string, family: string): GrantRow | null {
    const rows = this.sql
      .exec(
        `SELECT family, generation, replaced, rotated_at, expires_at, revoked_at, home_screen,
                home_screen_family, home_screen_grant
         FROM device_grants WHERE family = ? AND link_key = ?`,
        family,
        linkKey,
      )
      .toArray() as GrantRow[];
    return rows[0] ?? null;
  }

  /** The device and generation a grant token was issued for, if it was. */
  private grantToken(hash: string): { family: string; generation: number } | null {
    const rows = this.sql
      .exec("SELECT family, generation FROM device_grant_tokens WHERE hash = ?", hash)
      .toArray() as { family: string; generation: number }[];
    return rows[0] ?? null;
  }

  /** Issues tokens for the device's grant `generation` (and an access token, with `access`). */
  private mint(
    linkKey: string,
    family: string,
    generation: number,
    expiresAt: number,
    now: number,
    tokens: Fresh,
  ): IssuedDevice {
    this.sql.exec(
      "INSERT INTO device_grant_tokens (hash, family, generation) VALUES (?, ?, ?)",
      tokens.grantHash,
      family,
      generation,
    );
    const accessExpiresAt = now + ACCESS_TTL_SEC;
    this.sql.exec(
      "INSERT INTO device_access_tokens (hash, family, link_key, expires_at) VALUES (?, ?, ?, ?)",
      tokens.accessHash,
      family,
      linkKey,
      accessExpiresAt,
    );
    return {
      family,
      tokens: {
        access: tokens.access,
        accessExpiresAt,
        grant: tokens.grant,
        grantExpiresAt: expiresAt,
      },
    };
  }

  private insertDevice(linkKey: string, now: number, homeScreen: boolean): string {
    // Forget what has expired: devices, their grant tokens, and access tokens.
    this.sql.exec("DELETE FROM device_grants WHERE expires_at <= ?", now);
    this.sql.exec(
      "DELETE FROM device_grant_tokens WHERE family NOT IN (SELECT family FROM device_grants)",
    );
    this.sql.exec("DELETE FROM device_access_tokens WHERE expires_at <= ?", now);
    const family = newFamily();
    this.sql.exec(
      `INSERT INTO device_grants
         (family, link_key, generation, replaced, rotated_at, expires_at, home_screen)
       VALUES (?, ?, 0, -1, ?, ?, ?)`,
      family,
      linkKey,
      now,
      now + GRANT_IDLE_TTL_SEC,
      homeScreen ? 1 : 0,
    );
    return family;
  }

  /** Makes a new device of the link `linkKey`. */
  async issue(linkKey: string, now: number): Promise<IssuedDevice> {
    const tokens = await fresh();
    const family = this.insertDevice(linkKey, now, false);
    return this.mint(linkKey, family, 0, now + GRANT_IDLE_TTL_SEC, now, tokens);
  }

  /** Moves the device on to grant `next`, replacing the one it presented, `replaced`. */
  private rotate(
    linkKey: string,
    family: string,
    replaced: number,
    next: number,
    now: number,
    tokens: Fresh,
  ): RefreshOutcome {
    const expiresAt = now + GRANT_IDLE_TTL_SEC;
    this.sql.exec(
      `UPDATE device_grants SET generation = ?, replaced = ?, rotated_at = ?, expires_at = ?
       WHERE family = ?`,
      next,
      replaced,
      now,
      expiresAt,
      family,
    );
    return { ok: true, device: this.mint(linkKey, family, next, expiresAt, now, tokens) };
  }

  private revoke(family: string, now: number): RefreshOutcome {
    this.sql.exec("UPDATE device_grants SET revoked_at = ? WHERE family = ?", now, family);
    this.sql.exec("DELETE FROM device_access_tokens WHERE family = ?", family);
    return { ok: false, reason: "reused" };
  }

  /** Trades a grant for the device's next one (see the module comment). */
  async refresh(
    linkKey: string,
    presented: GrantRef,
    presentedBy: PresentedBy,
    now: number,
  ): Promise<RefreshOutcome> {
    const hash = "token" in presented ? await tokenHash(presented.token) : null;
    const tokens = await fresh();

    const ref = hash === null ? (presented as { family: string; generation: number }) : this.grantToken(hash);
    if (!ref) return { ok: false, reason: "unknown" };
    const { family, generation } = ref;
    const row = this.row(linkKey, family);
    if (!row || generation > row.generation) return { ok: false, reason: "unknown" };
    if (row.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (row.expires_at <= now) return { ok: false, reason: "expired" };
    const inGrace = now - row.rotated_at < REFRESH_GRACE_SEC;
    const current = (): RefreshOutcome => ({
      ok: true,
      device: this.mint(linkKey, family, row.generation, row.expires_at, now, tokens),
    });

    // A Home Screen app's start URL grant: redeemed by the first launch, replayed by every other.
    // Anything else in a start URL is held to the same rules as a device presenting it.
    if (presentedBy === "start-url" && row.home_screen && generation === 0) {
      if (row.generation === 0) return this.rotate(linkKey, family, 0, 1, now, tokens);
      if (row.replaced === 0 && inGrace) return current();
      return { ok: false, reason: "stale" };
    }

    if (generation === row.generation) {
      return this.rotate(linkKey, family, generation, generation + 1, now, tokens);
    }
    if (generation === row.replaced) {
      if (inGrace) return current();
      // The current grant never came back: its response was lost. Replace it in turn.
      return this.rotate(linkKey, family, generation, row.generation + 1, now, tokens);
    }
    return this.revoke(family, now);
  }

  /** The device an access token stands for, while it lasts and the device stands. */
  async checkAccess(
    linkKey: string,
    access: string,
    now: number,
  ): Promise<{ family: string; expiresAt: number } | null> {
    const hash = await tokenHash(access);
    const rows = this.sql
      .exec(
        `SELECT a.family AS family, a.expires_at AS expires_at
         FROM device_access_tokens a JOIN device_grants g ON g.family = a.family
         WHERE a.hash = ? AND a.link_key = ? AND a.expires_at > ? AND g.revoked_at IS NULL`,
        hash,
        linkKey,
        now,
      )
      .toArray() as { family: string; expires_at: number }[];
    return rows[0] ? { family: rows[0].family, expiresAt: rows[0].expires_at } : null;
  }

  /**
   * The grant a Home Screen web app installed from the device `parent` starts with: a new device,
   * not yet redeemed. Only for a request holding the parent's current (or just replaced) grant,
   * not merely its access token, which travels in URLs. A device has one such grant waiting at a
   * time, so the manifest (which browsers fetch on every page load) does not mint one per fetch.
   */
  async homeScreenGrant(
    linkKey: string,
    parent: string,
    presentedGrants: string[],
    now: number,
  ): Promise<string | null> {
    const hashes = await Promise.all(presentedGrants.map(tokenHash));
    const tokens = await fresh();

    const row = this.row(linkKey, parent);
    if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
    const holdsGrant = hashes.some((h) => {
      const t = this.grantToken(h);
      return t?.family === parent && (t.generation === row.generation || t.generation === row.replaced);
    });
    if (!holdsGrant) return null;
    if (row.home_screen_family && row.home_screen_grant) {
      const waiting = this.row(linkKey, row.home_screen_family);
      if (waiting && waiting.generation === 0 && waiting.revoked_at === null && waiting.expires_at > now) {
        return row.home_screen_grant;
      }
    }
    const family = this.insertDevice(linkKey, now, true);
    this.sql.exec(
      "INSERT INTO device_grant_tokens (hash, family, generation) VALUES (?, ?, 0)",
      tokens.grantHash,
      family,
    );
    // Kept as is (not hashed) until redeemed: the manifest hands out the same one each time.
    this.sql.exec(
      "UPDATE device_grants SET home_screen_family = ?, home_screen_grant = ? WHERE family = ?",
      family,
      tokens.grant,
      parent,
    );
    return tokens.grant;
  }
}

/** A browser's DeviceGrantStore, as the Worker reaches it (its Durable Object's RPC methods). */
export interface DeviceGrantBackend {
  issue(linkKey: string): Promise<IssuedDevice>;
  refresh(linkKey: string, presented: GrantRef, presentedBy: PresentedBy): Promise<RefreshOutcome>;
  checkAccess(linkKey: string, access: string): Promise<{ family: string; expiresAt: number } | null>;
  homeScreenGrant(linkKey: string, parent: string, presentedGrants: string[]): Promise<string | null>;
}

// ---------------------------------------------------------------------------------------------
// Link keys and legacy credentials.

/** How the Durable Object knows a link's devices, without keeping the link itself. */
export async function linkKey(secret: string, token: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, `${LINK_KEY_DOMAIN}${token}`));
}

async function signature(secret: string, domain: string, token: string, family: string, n: number) {
  return base64UrlEncode(await hmacSha256(secret, `${domain}${token}:${family}:${n}`));
}

/** Signs a credential in the legacy `<prefix>.<family>.<n>.<sig>` format (for tests). */
async function signLegacy(
  secret: string,
  kind: { prefix: string; domain: string },
  token: string,
  family: string,
  n: number,
): Promise<string> {
  return `${kind.prefix}.${family}.${n}.${await signature(secret, kind.domain, token, family, n)}`;
}

async function verifyLegacy(
  secret: string,
  kind: { prefix: string; domain: string },
  token: string,
  raw: string,
): Promise<{ family: string; n: number } | null> {
  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== kind.prefix) return null;
  const [, family, digits, sig] = parts;
  if (!FAMILY_RE.test(family) || !/^(0|[1-9][0-9]{0,11})$/.test(digits) || !SIG_RE.test(sig)) {
    return null;
  }
  const n = Number(digits);
  if (!(await constantTimeEqual(sig, await signature(secret, kind.domain, token, family, n)))) {
    return null;
  }
  return { family, n };
}

/** A signed grant of the first refresh tokens (`g1.…`), for the link `token`. */
export async function legacyGrant(
  secret: string,
  token: string,
  raw: string,
): Promise<{ family: string; generation: number } | null> {
  const parsed = await verifyLegacy(secret, LEGACY_SIGNED_GRANT, token, raw);
  return parsed && { family: parsed.family, generation: parsed.n };
}

/** A signed access token of the first refresh tokens (`a1.…`), while it lasts. */
export async function legacyAccess(
  secret: string,
  token: string,
  raw: string,
  now: number,
): Promise<{ family: string; expiresAt: number } | null> {
  const parsed = await verifyLegacy(secret, LEGACY_SIGNED_ACCESS, token, raw);
  return parsed && parsed.n > now ? { family: parsed.family, expiresAt: parsed.n } : null;
}

export function signLegacyGrant(secret: string, token: string, family: string, generation: number) {
  return signLegacy(secret, LEGACY_SIGNED_GRANT, token, family, generation);
}

export function signLegacyAccess(secret: string, token: string, family: string, expiresAt: number) {
  return signLegacy(secret, LEGACY_SIGNED_ACCESS, token, family, expiresAt);
}

/** The grant every device of the link `token` got before refresh tokens: it never expired. */
export async function legacyDeviceGrant(secret: string, token: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(secret, `${LEGACY_GRANT_DOMAIN}${token}`));
}

// ---------------------------------------------------------------------------------------------
// Cookies.

function cookieAttributes(token: string, maxAgeSec: number, secure: boolean): string {
  const attributes = [
    // Without a trailing slash the path matches /i/<token> and everything under /i/<token>/.
    // Browsers ignore a Path over 1024 bytes (a long legacy link) and fall back to the default
    // path, which for the page and TOKEN_PATH is the same /i/<token>.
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

/** The values of a request's cookies named `name`. */
export function cookieValues(cookieHeader: string | null, name: string): string[] {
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

/** Whether a request carries any of the link's credential cookies. */
export function carriesDeviceCookies(cookieHeader: string | null): boolean {
  return cookiePairs(cookieHeader).some(
    (p) => p.startsWith(`${ACCESS_COOKIE}=`) || p.startsWith(`${GRANT_COOKIE}=`),
  );
}

// ---------------------------------------------------------------------------------------------
// Admission: whether a request under a link opens it, and with which credentials.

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
  /** When the device's current access token runs out (Unix seconds), if known. */
  accessExpiresAt: number | null;
  /** Credentials issued for this request (in `setCookies` too, unless they came in its body). */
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

/** Errors that must reach the caller rather than count as "storage unavailable". */
export function isPassThroughError(err: unknown): boolean {
  return err instanceof Error && err.name === "RateLimited";
}

/**
 * Decides whether a request under a link opens: with a device's access token or grant, within the
 * link's window, or for its browser's owner. In order:
 *
 * 1. A Home Screen launch's start URL grant, redeemed on the app's first launch. It is tried
 *    before cookies because the app may start with Safari's cookies (see the module comment).
 * 2. An access token.
 * 3. A device grant (page loads and TOKEN_PATH), refreshed.
 * 4. A legacy never-expiring grant, until LEGACY_GRANTS_ACCEPTED_UNTIL_SEC.
 * 5. The link's window, or the owner's session.
 *
 * Page loads and TOKEN_PATH admitted by 4 or 5 make the client a new device.
 */
export async function admitLink(devices: LinkDevices, visit: LinkVisit): Promise<Admission> {
  const { secret, token, link, grants } = devices;
  const now = devices.nowSec ?? nowSeconds();
  const legacyAccepted = now <= LEGACY_GRANTS_ACCEPTED_UNTIL_SEC;
  const key = await linkKey(secret, token);
  const setCookies: string[] = [];
  const renews = visit.kind !== "other";
  let unavailable = false;

  const cookieGrants = cookieValues(visit.cookieHeader, GRANT_COOKIE);
  const admitted = (device: string | null, accessExpiresAt: number | null): Admitted => ({
    admitted: true,
    device,
    accessExpiresAt,
    tokens: null,
    source: null,
    setCookies,
  });
  const admitWith = (issued: IssuedDevice, source: CredentialSource): Admitted => {
    // A grant from a request's body is an agent's: its credentials go back in the body only.
    if (source !== "body") setCookies.push(...credentialCookies(token, issued.tokens, now, visit.secure));
    return { ...admitted(issued.family, issued.tokens.accessExpiresAt), tokens: issued.tokens, source };
  };
  // Storage trouble refuses nothing outright: it only means the caller should try again.
  const stored = async <T>(what: string, call: () => Promise<T>): Promise<T | null> => {
    try {
      return await call();
    } catch (err) {
      if (isPassThroughError(err)) throw err;
      console.error(`Could not ${what}:`, err);
      unavailable = true;
      return null;
    }
  };
  const grantRef = async (raw: string): Promise<GrantRef | null> => {
    if (SHORT_TOKEN_RE.test(raw)) return { token: raw };
    return legacyAccepted ? legacyGrant(secret, token, raw) : null;
  };
  const refresh = async (raw: string, presentedBy: PresentedBy): Promise<RefreshOutcome | null> => {
    const ref = await grantRef(raw);
    return ref ? stored("refresh a device grant", () => grants.refresh(key, ref, presentedBy)) : null;
  };
  const checkAccess = async (raw: string) => {
    if (SHORT_TOKEN_RE.test(raw)) return stored("check an access token", () => grants.checkAccess(key, raw));
    return legacyAccepted ? legacyAccess(secret, token, raw, now) : null;
  };
  // Opening the link does not depend on storage: without it, the client gets no credentials.
  const admitAsNewDevice = async (source: CredentialSource): Promise<Admitted> => {
    if (!renews) return admitted(null, null);
    try {
      return admitWith(await grants.issue(key), source);
    } catch (err) {
      if (isPassThroughError(err)) throw err;
      console.error("Could not issue a device grant:", err);
      return admitted(null, null);
    }
  };

  if (visit.kind === "page" && visit.grantParam && visit.directLaunch) {
    const outcome = await refresh(visit.grantParam, "start-url");
    if (outcome?.ok) return admitWith(outcome.device, "query");
  }

  if (visit.kind !== "token") {
    for (const raw of [visit.accessParam, ...cookieValues(visit.cookieHeader, ACCESS_COOKIE)]) {
      const access = raw ? await checkAccess(raw) : null;
      if (access) return admitted(access.family, access.expiresAt);
    }
  }

  if (renews) {
    const presented: [string, CredentialSource][] = cookieGrants.map((g) => [g, "cookie"]);
    if (visit.kind === "token" && visit.bodyGrant) presented.unshift([visit.bodyGrant, "body"]);
    for (const [raw, source] of presented) {
      const outcome = await refresh(raw, "device");
      if (outcome?.ok) return admitWith(outcome.device, source);
      if (outcome && source === "cookie") setCookies.push(clearedGrantCookie(token, visit.secure));
    }
  }

  if (legacyAccepted) {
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
 * grant of the app's own (redeemed by admitLink step 1), when the request holds the device's
 * grant (`cookieHeader`). Otherwise the bare link page.
 */
export async function homeScreenStartUrl(
  secret: string,
  token: string,
  grants: DeviceGrantBackend,
  device: string | null,
  cookieHeader: string | null,
): Promise<string> {
  const page = `/i/${token}/`;
  const presented = cookieValues(cookieHeader, GRANT_COOKIE).filter((g) => SHORT_TOKEN_RE.test(g));
  if (!device || presented.length === 0) return page;
  try {
    const grant = await grants.homeScreenGrant(await linkKey(secret, token), device, presented);
    return grant ? `${page}?${DEVICE_GRANT_PARAM}=${grant}` : page;
  } catch (err) {
    console.error("Could not make a Home Screen grant:", err);
    return page;
  }
}
