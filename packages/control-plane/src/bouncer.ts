// Browsish glue around the official Bouncer (https://bouncer.semistrict.com)
// client SDK: Worker env parsing into the app's identity (origin key), policy
// and web-layer options. The SDK serves everything else: /.well-known/bouncer.json
// (policy sealed to Bouncer), the /mcp protected resource metadata, the /auth/*
// sign-in routes, sessions, and /mcp bearer verification.

import {
  BouncerClient,
  DEFAULT_BOUNCER_ISSUER,
  type BouncerAvatarConfig,
  type BouncerClientConfig,
  type WaitlistMode,
} from "@bouncer/client";

export type BouncerAppearance = NonNullable<BouncerClientConfig["appearance"]>;

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  /**
   * Origin of the Loopin backend allowed to exchange user sessions into Browsish via Bouncer
   * cross-app delegation (`trusted_clients`). Defaults to `https://loopin.semistrict.com`.
   */
  LOOPIN_ORIGIN?: string;
  /**
   * ML-DSA-65 origin key seed (`bqs_...`). Secret. Its public key is published in
   * `/.well-known/bouncer.json`, and it signs the client assertion on every token request.
   */
  BOUNCER_ORIGIN_SEED?: string;
}

export const DEFAULT_LOOPIN_ORIGIN = "https://loopin.semistrict.com";

/** Plain, structured-cloneable client config (what `BouncerClient.toConfig()` returns). */
export type BouncerConfig = Omit<BouncerClientConfig, "fetch">;

export const BROWSISH_AVATAR_CONFIG: BouncerAvatarConfig = {
  style: "critter",
  styles: ["critter", "pixel", "bubbles"],
  shape: "circle",
};

export const MCP_RESOURCE_PATH = "/mcp";
export const APP_NAME = "Browsish";
/** Public same-origin raster PNG served by the Worker (`renderAppIconPng(192)`). */
export const APP_ICON_PATH = "/icon-192.png";
/** The SDK web layer's route prefix (its default `web.basePath`). */
const AUTH_BASE_PATH = "/auth";
/**
 * Where Bouncer's device approval page links back to after the desktop app's sign-in (its
 * "Return to Browsish" button): the macOS app's URL scheme, declared in the sealed policy.
 */
export const DESKTOP_APP_RETURN_URI = "browsish://signed-in";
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
 * Whether `origin` is a private app: one Bouncer cannot fetch `bouncer.json` from (local dev on
 * `http://localhost:8787`, a LAN or tailnet name), i.e. anything but https on port 443. Bouncer
 * knows a private app by its origin and key (`urn:bouncer:private:...`), so it owns no resource
 * URL: no `/mcp` protected resource metadata, and its tokens are for its `client_id`.
 */
function isPrivateOrigin(origin: URL): boolean {
  return origin.protocol !== "https:" || origin.port !== "";
}

/**
 * Browsish brand theme for Bouncer's login and consent screens: matches `ui.ts` and
 * `client/index.html` (deep-slate dark mode + cool-slate light counterpart, Sky-600/400
 * accents, clean rounded cards, subtle gradient backdrop, Inter + JetBrains Mono, and
 * Browsish's same-origin PNG icon for public origins).
 */
export function resolveBrowsishAppearance(
  normalizedOrigin: string,
  privateApp: boolean,
): BouncerAppearance {
  return {
    style: "clean",
    radius: "lg",
    colorScheme: "auto",
    backgroundStyle: "gradient",
    fonts: {
      display: "Inter",
      sans: "Inter",
      mono: "JetBrains Mono",
    },
    light: {
      background: "#f8fafc",
      card: "#ffffff",
      primary: "#0284c7",
      accent: "#0369a1",
      border: "#cbd5e1",
    },
    dark: {
      background: "#070b14",
      card: "#0d1424",
      primary: "#0284c7",
      accent: "#38bdf8",
      border: "#1e293b",
    },
    ...(privateApp ? {} : { iconUrl: `${normalizedOrigin}${APP_ICON_PATH}` }),
  };
}

/**
 * The Bouncer client config for `origin`. Without `BOUNCER_ORIGIN_SEED` the client has no origin
 * key: the SDK then refuses every Bouncer route and session read loudly, while routes that need
 * no Bouncer (signed instance URLs) keep working.
 */
const DISABLED_LOOPIN_VALUES = new Set(["none", "off", "false", "disabled"]);

/**
 * The Loopin origin Browsish delegates to and trusts (`LOOPIN_ORIGIN`, default
 * `https://loopin.semistrict.com`), or `null` when explicitly disabled (`none`/`off`/`false`),
 * for private apps, or for invalid/self origins.
 */
export function resolveLoopinOrigin(
  env: BouncerEnv,
  normalizedOrigin: string,
  privateApp: boolean,
): string | null {
  if (privateApp) return null;
  const trimmed = env.LOOPIN_ORIGIN?.trim();
  if (trimmed && DISABLED_LOOPIN_VALUES.has(trimmed.toLowerCase())) {
    return null;
  }
  const raw = trimmed || DEFAULT_LOOPIN_ORIGIN;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.origin === normalizedOrigin) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveBouncerConfig(env: BouncerEnv, origin: string): BouncerConfig {
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  const url = new URL(origin);
  const normalizedOrigin = url.origin;
  const privateApp = isPrivateOrigin(url);
  const waitlistMode: WaitlistMode =
    env.BOUNCER_WAITLIST_MODE?.trim().toLowerCase() === "app" ? "app" : "bouncer";
  const loopinOrigin = resolveLoopinOrigin(env, normalizedOrigin, privateApp);
  const trustedClients = loopinOrigin ? [loopinOrigin] : [];
  return {
    issuer: resolveIssuer(env),
    origin: normalizedOrigin,
    privateApp,
    ...(seed ? { originKey: { seed } } : {}),
    redirectUri: `${normalizedOrigin}${AUTH_BASE_PATH}/callback`,
    name: APP_NAME,
    appearance: resolveBrowsishAppearance(normalizedOrigin, privateApp),
    avatar: BROWSISH_AVATAR_CONFIG,
    waitlist: parseBooleanDefault(env.BOUNCER_WAITLIST, false),
    waitlistMode,
    admins: parseList(env.BOUNCER_ADMINS),
    requestName: true,
    offlineAccess: true,
    // The desktop app signs its web view in with a device code approved in the user's own browser
    // (see DEVICE_SIGN_IN_SCRIPT in ui.ts); Bouncer allows device login only for native clients.
    nativeClients: true,
    deviceReturnUris: [DESKTOP_APP_RETURN_URI],
    ...(trustedClients.length > 0 ? { trustedClients } : {}),
    web: {
      basePath: AUTH_BASE_PATH,
      errorPath: SIGN_IN_ERROR_PATH,
      afterLogoutPath: "/?signed_out=1",
      deviceLogin: true,
      ...(trustedClients.length > 0 ? { additionalResources: trustedClients } : {}),
      ...(privateApp
        ? {}
        : {
            protectedResource: {
              resource: `${normalizedOrigin}${MCP_RESOURCE_PATH}`,
              scopesSupported: ["openid", "offline_access"],
              resourceName: APP_NAME,
            },
          }),
    },
  };
}

/**
 * The resource `/mcp` bearer tokens must be for: the public app's `/mcp` URL, or none for a
 * private app (the SDK then accepts only tokens for its `client_id`).
 */
export function mcpBearerResource(client: BouncerClient): string | undefined {
  return client.privateApp ? undefined : `${client.origin}${MCP_RESOURCE_PATH}`;
}

/** Delegates Bouncer protocol and auth routes to the SDK (`/.well-known/bouncer.json`, `/auth/*`, PRM). */
export async function handleBouncerRequest(
  bouncer: BouncerClient,
  request: Request,
): Promise<Response | null> {
  return bouncer.handleRequest(request);
}

/**
 * Formats a human-readable display name from a Bouncer session user, preferring
 * `given_name + " " + family_name` (requested via `requestName: true`), then `name`,
 * then `username`.
 */
export function formatBouncerDisplayName(user: {
  name?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  username?: string | null;
}): string {
  const parts = [user.given_name, user.family_name]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);
  const full = parts.join(" ");
  const chosen = full || (user.name ?? "").trim() || (user.username ?? "").trim();
  return chosen.replace(/\s+/g, " ").slice(0, 36).trim();
}

/**
 * The client for `origin` under this Worker's env (the SDK caches the derived key, sealed
 * bouncer.json, JWKS and app token isolate-wide, so building one per request is cheap).
 */
export function bouncerClientFor(env: BouncerEnv, origin: string): BouncerClient {
  return new BouncerClient(resolveBouncerConfig(env, origin));
}
