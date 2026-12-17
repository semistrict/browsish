import {
  BouncerClient,
  BouncerError,
  WELL_KNOWN_BOUNCER_PATH,
  bouncerJwksUri,
  fetchJwks,
  findPolicyEncryptionKey,
  generateOriginKeyPair,
  sealPolicy,
  type BouncerClientCache,
  type BouncerPolicy,
  type BouncerWellKnownDocument,
} from "@bouncer/client";

export interface BouncerAppearancePalette {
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

/**
 * Bouncer per-app login & consent UI `appearance` configuration (`BouncerClientConfig.appearance`).
 * Kept locally until `@bouncer/client` publishes native `appearance` support in its SDK types and
 * policy serializer.
 */
export interface BouncerAppearance {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  colorScheme?: "auto" | "light" | "dark";
  backgroundStyle?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearancePalette;
  dark?: BouncerAppearancePalette;
  iconUrl?: string;
  backgroundImageUrl?: string;
}

/** Wire format of `appearance` inside the sealed `/.well-known/bouncer.json` policy. */
export interface BouncerAppearancePolicy {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  color_scheme?: "auto" | "light" | "dark";
  background_style?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearancePalette;
  dark?: BouncerAppearancePalette;
  icon_url?: string;
  background_image_url?: string;
}

export function mcpResourceUri(env: Env): string {
  return `${env.BOUNCER_ORIGIN.replace(/\/+$/, "")}/mcp`;
}

function configuredAdmins(env: Env): string[] {
  const raw = (env as { BOUNCER_ADMINS?: string }).BOUNCER_ADMINS;
  if (!raw) return [];
  const seen = new Set<string>();
  const admins: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase();
    if (email && !seen.has(email)) {
      seen.add(email);
      admins.push(email);
    }
  }
  return admins;
}

/**
 * Loopin's Bouncer login & consent appearance: matches the site's dark obsidian/blue/green brand
 * (`src/site/page.ts`, `Bricolage Grotesque` + `JetBrains Mono` + ambient blue/green mesh) and the
 * browser extension popup's clean light/dark surfaces (`Inter`, `#f2f2f5`/`#ffffff` in light mode).
 */
export function loopinBouncerAppearance(origin: string): BouncerAppearance {
  const baseOrigin = origin.replace(/\/+$/, "");
  return {
    style: "clean",
    radius: "lg",
    colorScheme: "auto",
    backgroundStyle: "mesh",
    fonts: {
      display: "Bricolage Grotesque",
      sans: "Inter",
      mono: "JetBrains Mono",
    },
    light: {
      background: "#f2f2f5",
      card: "#ffffff",
      primary: "#2563eb",
      accent: "#16a34a",
      border: "#dcdce2",
    },
    dark: {
      background: "#0a0b0e",
      card: "#13151b",
      primary: "#3b82f6",
      accent: "#22c55e",
      border: "#262a35",
    },
    iconUrl: `${baseOrigin}/icon.png`,
  };
}

function serializeAppearancePolicy(appearance: BouncerAppearance): BouncerAppearancePolicy {
  const wire: BouncerAppearancePolicy = {};
  if (appearance.style !== undefined) wire.style = appearance.style;
  if (appearance.radius !== undefined) wire.radius = appearance.radius;
  if (appearance.colorScheme !== undefined) wire.color_scheme = appearance.colorScheme;
  if (appearance.backgroundStyle !== undefined) wire.background_style = appearance.backgroundStyle;
  if (appearance.fonts !== undefined) wire.fonts = appearance.fonts;
  if (appearance.light !== undefined) wire.light = appearance.light;
  if (appearance.dark !== undefined) wire.dark = appearance.dark;
  if (appearance.iconUrl !== undefined) wire.icon_url = appearance.iconUrl;
  if (appearance.backgroundImageUrl !== undefined) wire.background_image_url = appearance.backgroundImageUrl;
  return wire;
}

/**
 * Serves `/.well-known/bouncer.json` with Loopin's `appearance` included in the sealed policy.
 * Once `@bouncer/client` publishes `BouncerClientConfig.appearance`, remove this wrapper and pass
 * `appearance: loopinBouncerAppearance(env.BOUNCER_ORIGIN)` directly to `new BouncerClient(...)`.
 */
export async function handleWellKnownBouncerRequest(
  request: Request,
  env: Env,
  options: { fetch?: typeof fetch; cache?: BouncerClientCache } = {},
): Promise<Response | null> {
  if (new URL(request.url).pathname !== WELL_KNOWN_BOUNCER_PATH) return null;

  const origin = env.BOUNCER_ORIGIN.replace(/\/+$/, "");
  const issuer = env.BOUNCER_ISSUER.replace(/\/+$/, "");
  if (!env.BOUNCER_ORIGIN_SEED) {
    throw new BouncerError("invalid_config", "ML-DSA-65 seed must be exactly 32 bytes");
  }
  const originKey = await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED });

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const jwks = await fetchJwks(bouncerJwksUri(issuer), {
    fetch: options.fetch,
    cache: options.cache?.jwks,
  });
  const encryptionKey = findPolicyEncryptionKey(jwks);
  if (!encryptionKey) {
    throw new BouncerError("jwks_error", "Bouncer JWKS does not publish an ML-KEM-768 policy encryption key");
  }

  const admins = configuredAdmins(env);
  const policy: BouncerPolicy & { appearance: BouncerAppearancePolicy } = {
    v: 1,
    name: "loopin",
    ...(admins.length > 0 ? { admins } : {}),
    native_clients: true,
    appearance: serializeAppearancePolicy(loopinBouncerAppearance(origin)),
  };

  const cacheKey = [
    issuer,
    origin,
    originKey.kid,
    originKey.wellKnownKey.public_key,
    encryptionKey.kid,
    JSON.stringify(policy),
  ].join(" ");

  let document = options.cache?.wellKnown.get(cacheKey);
  if (!document) {
    const sealed = await sealPolicy({ clientId: origin, policy, key: encryptionKey });
    document = { origin, keys: [originKey.wellKnownKey], policy: sealed };
    options.cache?.wellKnown.set(cacheKey, document);
  }

  return new Response(request.method === "HEAD" ? null : JSON.stringify(document), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
    },
  });
}

/**
 * loopin's Bouncer client. Holding the origin key makes it the web app: `handleRequest` serves
 * `/.well-known/bouncer.json` (loopin's policy sealed to Bouncer), the MCP protected resource
 * metadata, browser cookie sign-in for `/admin/reports`, and the extension's token-mode device
 * login, refresh, and logout routes under `/auth`. `nativeClients` lets device login run under
 * loopin's origin as `client_id`.
 */
export function createBouncerClient(
  env: Env,
  options: { fetch?: typeof fetch; cache?: BouncerClientCache } = {},
): BouncerClient {
  const admins = configuredAdmins(env);
  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER,
    origin: env.BOUNCER_ORIGIN,
    originKey: { seed: env.BOUNCER_ORIGIN_SEED },
    name: "loopin",
    ...(admins.length > 0 ? { admins } : {}),
    nativeClients: true,
    web: {
      cookieSessions: true,
      deviceLogin: true,
      corsOrigins: env.EXTENSION_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
      protectedResource: { resource: mcpResourceUri(env), scopesSupported: ["openid"] },
    },
    fetch: options.fetch,
    cache: options.cache,
  });
}
