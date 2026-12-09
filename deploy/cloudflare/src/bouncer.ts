// Browsish glue around the official Bouncer (https://bouncer.semistrict.com)
// client SDK: Worker env parsing into the app's identity (origin key), policy
// and web-layer options. The SDK serves everything else: /.well-known/bouncer.json
// (policy sealed to Bouncer), the /mcp protected resource metadata, the /auth/*
// sign-in routes, sessions, and /mcp bearer verification.

import {
  BouncerClient,
  DEFAULT_BOUNCER_ISSUER,
  WELL_KNOWN_BOUNCER_PATH,
  findPolicyEncryptionKey,
  sealPolicy,
  type BouncerClientConfig,
  type BouncerPolicy,
  type BouncerWellKnownDocument,
  type SealedPolicy,
  type WaitlistMode,
} from "@bouncer/client";

export interface BouncerEnv {
  BOUNCER_ISSUER?: string;
  BOUNCER_WAITLIST?: string;
  BOUNCER_WAITLIST_MODE?: string;
  BOUNCER_ADMINS?: string;
  /**
   * ML-DSA-65 origin key seed (`bqs_...`). Secret. Its public key is published in
   * `/.well-known/bouncer.json`, and it signs the client assertion on every token request.
   */
  BOUNCER_ORIGIN_SEED?: string;
}

/**
 * Bouncer per-app login & consent UI appearance schema (`BouncerClientConfig.appearance`).
 * Defined locally until `@bouncer/client` (currently 0.16.0) exports it and serializes it
 * into the sealed `/.well-known/bouncer.json` policy.
 */
export interface BouncerAppearanceColors {
  background?: string;
  card?: string;
  primary?: string;
  accent?: string;
  border?: string;
}

export interface BouncerAppearanceFonts {
  display?: string;
  sans?: string;
  mono?: string;
}

export interface BouncerAppearance {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  colorScheme?: "auto" | "light" | "dark";
  backgroundStyle?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearanceColors;
  dark?: BouncerAppearanceColors;
  iconUrl?: string;
  backgroundImageUrl?: string;
}

/** Plain, structured-cloneable client config (what `BouncerClient.toConfig()` returns). */
export type BouncerConfig = Omit<BouncerClientConfig, "fetch"> & {
  appearance?: BouncerAppearance;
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
export function resolveBouncerConfig(env: BouncerEnv, origin: string): BouncerConfig {
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  const url = new URL(origin);
  const normalizedOrigin = url.origin;
  const privateApp = isPrivateOrigin(url);
  const waitlistMode: WaitlistMode =
    env.BOUNCER_WAITLIST_MODE?.trim().toLowerCase() === "app" ? "app" : "bouncer";
  return {
    issuer: resolveIssuer(env),
    origin: normalizedOrigin,
    privateApp,
    ...(seed ? { originKey: { seed } } : {}),
    redirectUri: `${normalizedOrigin}${AUTH_BASE_PATH}/callback`,
    name: APP_NAME,
    appearance: resolveBrowsishAppearance(normalizedOrigin, privateApp),
    waitlist: parseBooleanDefault(env.BOUNCER_WAITLIST, false),
    waitlistMode,
    admins: parseList(env.BOUNCER_ADMINS),
    requestName: true,
    offlineAccess: true,
    // The desktop app signs its web view in with a device code approved in the user's own browser
    // (see DEVICE_SIGN_IN_SCRIPT in ui.ts); Bouncer allows device login only for native clients.
    nativeClients: true,
    deviceReturnUris: [DESKTOP_APP_RETURN_URI],
    web: {
      basePath: AUTH_BASE_PATH,
      errorPath: SIGN_IN_ERROR_PATH,
      deviceLogin: true,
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

/** Wire-format `appearance` object inside Bouncer's sealed `bouncer.json` policy. */
export interface BouncerPolicyAppearance {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  color_scheme?: "auto" | "light" | "dark";
  background_style?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearanceColors;
  dark?: BouncerAppearanceColors;
  icon_url?: string;
  background_image_url?: string;
}

export function appearanceToPolicy(appearance: BouncerAppearance): BouncerPolicyAppearance {
  const out: BouncerPolicyAppearance = {};
  if (appearance.style) out.style = appearance.style;
  if (appearance.radius) out.radius = appearance.radius;
  if (appearance.colorScheme) out.color_scheme = appearance.colorScheme;
  if (appearance.backgroundStyle) out.background_style = appearance.backgroundStyle;
  if (appearance.fonts) out.fonts = { ...appearance.fonts };
  if (appearance.light) out.light = { ...appearance.light };
  if (appearance.dark) out.dark = { ...appearance.dark };
  if (appearance.iconUrl) out.icon_url = appearance.iconUrl;
  if (appearance.backgroundImageUrl) out.background_image_url = appearance.backgroundImageUrl;
  return out;
}

const SEALED_APPEARANCE_CACHE = new Map<string, SealedPolicy>();

/**
 * Delegates to `bouncer.handleRequest(request)`. While `@bouncer/client` (0.16.0) does not yet
 * serialize `config.appearance` into `bouncer.policy`, re-seals `/.well-known/bouncer.json`'s
 * policy with `appearance` included using the SDK's own `sealPolicy` + `findPolicyEncryptionKey`.
 * Once `@bouncer/client` adds native `appearance` support, `"appearance" in bouncer.policy` is
 * true and this shim becomes a no-op.
 */
export async function handleBouncerRequest(
  bouncer: BouncerClient,
  request: Request,
): Promise<Response | null> {
  const handled = await bouncer.handleRequest(request);
  if (!handled) return null;

  const url = new URL(request.url);
  if (
    url.pathname !== WELL_KNOWN_BOUNCER_PATH ||
    (request.method !== "GET" && request.method !== "HEAD") ||
    handled.status !== 200 ||
    "appearance" in bouncer.policy
  ) {
    return handled;
  }

  const appearance = (bouncer.toConfig() as BouncerConfig).appearance;
  if (!appearance) return handled;

  const [jwks, clientId] = await Promise.all([bouncer.getJwks(), bouncer.getClientId()]);
  const encryptionKey = findPolicyEncryptionKey(jwks);
  if (!encryptionKey) return handled;

  const policyWithAppearance = {
    ...bouncer.policy,
    appearance: appearanceToPolicy(appearance),
  } as BouncerPolicy & { appearance: BouncerPolicyAppearance };

  const cacheKey = `${bouncer.issuer} ${clientId} ${encryptionKey.kid} ${JSON.stringify(policyWithAppearance)}`;
  let sealed = SEALED_APPEARANCE_CACHE.get(cacheKey);
  if (!sealed) {
    sealed = await sealPolicy({
      clientId,
      policy: policyWithAppearance,
      key: encryptionKey,
    });
    if (SEALED_APPEARANCE_CACHE.size >= 32) SEALED_APPEARANCE_CACHE.clear();
    SEALED_APPEARANCE_CACHE.set(cacheKey, sealed);
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: handled.headers });
  }

  const doc = (await handled.json()) as BouncerWellKnownDocument;
  const updated: BouncerWellKnownDocument = { ...doc, policy: sealed };
  return new Response(JSON.stringify(updated), {
    status: 200,
    headers: handled.headers,
  });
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
