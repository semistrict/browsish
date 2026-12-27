/** Which host-permission patterns make up the access to one website, and what a pattern covers. */

/** Multi-part public suffixes where 2 labels are NOT a single site (never pair with `www.`). */
const SHARED_TWO_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz",
  "co.jp", "ne.jp", "or.jp", "co.kr", "com.br", "com.mx", "com.cn", "com.hk",
  "com.sg", "com.tw", "co.in", "co.za", "co.il", "com.tr", "com.ar", "com.pl",
  "com.es", "co.id", "com.my", "com.ph", "com.vn", "com.ua", "com.fr", "co.at",
  "github.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app",
  "herokuapp.com", "fly.dev", "onrender.com", "web.app", "firebaseapp.com",
  "appspot.com", "cloudfront.net",
]);

/** Browsers treat `example.com.` and `example.com` as one host for permissions. */
const canonicalHost = (host: string): string => host.toLowerCase().replace(/\.$/, "");

function isIpOrLocalhost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Computes narrow, redirect-resilient Chrome match patterns for a single website:
 * - Covers both `http://` and `https://` (`*://host/*`) so HTTP->HTTPS upgrades never strand a tab.
 * - Pairs apex domains (`example.com`) with `www.example.com` (and vice versa) so `apex <-> www`
 *   redirects work without over-reaching into unrelated subdomains (e.g. `mail.google.com`).
 * - Rejects wildcards or non-HTTP(S) schemes.
 */
export function siteAccessOriginsFor(
  rawUrl: string,
  options: { requireExactSiteString?: boolean } = {},
): { host: string; originPattern: string; origins: string[] } {
  const parsed = new URL(rawUrl);
  const { protocol, hostname } = parsed;
  if (
    (protocol !== "https:" && protocol !== "http:") ||
    hostname.includes("*") ||
    (options.requireExactSiteString && rawUrl !== `${protocol}//${hostname}`)
  ) {
    throw new Error("Choose a single website to allow access.");
  }
  const host = canonicalHost(hostname);
  const originPattern = `${parsed.origin}/*`;
  if (isIpOrLocalhost(host) || !host.includes(".")) {
    return { host, originPattern, origins: [`*://${host}/*`] };
  }
  if (host.startsWith("www.")) {
    const apex = host.slice(4);
    const apexLabels = apex.split(".");
    if (apexLabels.length === 2 && !SHARED_TWO_LABEL_SUFFIXES.has(apex)) {
      return { host, originPattern, origins: [`*://${host}/*`, `*://${apex}/*`] };
    }
  }
  const labels = host.split(".");
  if (labels.length === 2 && !SHARED_TWO_LABEL_SUFFIXES.has(host)) {
    return { host, originPattern, origins: [`*://${host}/*`, `*://www.${host}/*`] };
  }
  return { host, originPattern, origins: [`*://${host}/*`] };
}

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
  const host = canonicalHost(parsed.hostname);
  if (hostPattern?.startsWith("*.")) {
    const suffix = canonicalHost(hostPattern.slice(2));
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return hostPattern?.toLowerCase() === parsed.host.toLowerCase() || canonicalHost(hostPattern ?? "") === host;
}

/**
 * Splits the browser's saved grants by what they mean for the website at `rawUrl`: `own` are its
 * own, including those of the `www.` or apex host the popup saves with it, and `wider` also cover
 * other sites (`*://*.example.com/*`, or every site), so they cannot be removed for this one alone.
 */
export function grantsForSite(
  rawUrl: string,
  patterns: readonly string[],
): { hosts: string[]; own: string[]; wider: string[] } {
  const hosts = siteAccessOriginsFor(rawUrl).origins.map(patternHost);
  const own = patterns.filter((pattern) => hosts.includes(patternHost(pattern)));
  const wider = patterns.filter(
    (pattern) =>
      !own.includes(pattern) &&
      hosts.some((host) =>
        ["https", "http"].some((scheme) => originMatchesPattern(`${scheme}://${host}`, pattern))),
  );
  return { hosts, own, wider };
}

/** Parses a host or HTTP(S) URL into its primary host and paired apex/`www.` hosts, or null if invalid. */
export function siteHostsFor(site: string): { host: string; hosts: string[] } | null {
  const siteUrl = site.includes("://") ? site : `https://${site}`;
  try {
    const { hosts } = grantsForSite(siteUrl, []);
    return hosts[0] ? { host: hosts[0], hosts } : null;
  } catch {
    return null;
  }
}

/** The host a pattern names, without a port: Chrome ignores ports in host permissions. */
function patternHost(pattern: string): string {
  return canonicalHost((/^[^:]+:\/\/([^/]*)/.exec(pattern)?.[1] ?? "").replace(/:\d+$/, ""));
}

/** Whether a page's URL is on one of `hosts`, as `grantsForSite` gives them. */
export function isOnHosts(url: string | undefined, hosts: readonly string[]): boolean {
  return Boolean(url && URL.canParse(url) && hosts.includes(canonicalHost(new URL(url).hostname)));
}
