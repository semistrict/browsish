import {
  BouncerClient,
  type BouncerClientCache,
  type BouncerClientConfig,
} from "@bouncer/client";
import { DEFAULT_BROWSISH_URL, delegationResourcesFor } from "@loopin/protocol";

export type BouncerAppearance = NonNullable<BouncerClientConfig["appearance"]>;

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

function configuredTrustedClients(env: Env): string[] {
  const browsishOrigin =
    (env as { BROWSISH_ORIGIN?: string }).BROWSISH_ORIGIN?.trim() || DEFAULT_BROWSISH_URL;
  return delegationResourcesFor(env.BOUNCER_ORIGIN, browsishOrigin);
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

/**
 * loopin's Bouncer client. Holding the origin key makes it the web app: `handleRequest` serves
 * `/.well-known/bouncer.json` (loopin's policy sealed to Bouncer, including `appearance` and
 * `trusted_clients` for Browsish cross-app delegation), the MCP protected resource metadata,
 * browser cookie sign-in for `/admin/reports`, and the extension's token-mode device login,
 * refresh, and logout routes under `/auth`.
 */
export function createBouncerClient(
  env: Env,
  options: { fetch?: typeof fetch; cache?: BouncerClientCache } = {},
): BouncerClient {
  const admins = configuredAdmins(env);
  const trustedClients = configuredTrustedClients(env);
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER,
    origin: env.BOUNCER_ORIGIN,
    ...(seed ? { originKey: { seed } } : {}),
    name: "loopin",
    appearance: loopinBouncerAppearance(env.BOUNCER_ORIGIN),
    ...(admins.length > 0 ? { admins } : {}),
    ...(trustedClients.length > 0 ? { trustedClients } : {}),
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
