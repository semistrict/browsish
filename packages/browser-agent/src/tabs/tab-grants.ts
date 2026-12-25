import type { TabGrant } from "@loopin/protocol";
import type { BrowserPlatform } from "../platform";

// Whether a Chrome host-permission pattern (e.g. `https://support.cloud.google.com/*` or `*://*/*`) covers `origin`.
export function originMatchesPattern(origin: string, pattern: string): boolean {
  if (pattern === "<all_urls>" || pattern === "*://*/*") return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const match = /^(\*|https?):\/\/(\*|\*\.[^/]+|[^/]+)\//.exec(pattern);
  if (!match) return false;
  const [, scheme, hostPattern] = match;
  if (scheme !== "*" && `${scheme}:` !== parsed.protocol) return false;
  if (hostPattern === "*") return true;
  if (hostPattern?.startsWith("*.")) {
    const suffix = hostPattern.slice(2).toLowerCase();
    const host = parsed.hostname.toLowerCase();
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return hostPattern?.toLowerCase() === parsed.host.toLowerCase() || hostPattern?.toLowerCase() === parsed.hostname.toLowerCase();
}

/**
 * Reads the browser's saved grants, and returns what lets loopin into a page at a given URL. Ask
 * only about pages loopin can read now. The answer is `undefined` where the host cannot tell.
 */
export async function readTabGrants(
  platform: Pick<BrowserPlatform, "tabAccess" | "tabs">,
): Promise<(url: string | undefined) => TabGrant | undefined> {
  if (platform.tabAccess === "permanent") return () => "permanent";
  const patterns = await platform.tabs.grantedOrigins?.();
  return (url) => {
    if (!patterns || !url) return undefined;
    return patterns.some((pattern) => originMatchesPattern(url, pattern)) ? "saved" : "temporary";
  };
}
