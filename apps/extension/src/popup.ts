import type { TabDescriptor } from "@loopin/browser-agent";
import { mountPopup, type AgentResponse } from "@loopin/browser-agent/popup";
import { BROWSISH_HANDOFF_PROGRESS_MESSAGE } from "./chrome-messages";
import { queryActiveTab } from "./chrome-tabs";
import {
  checkChromeCookiePermission,
  clearPendingBrowsishHandoff,
  stagePendingBrowsishHandoff,
} from "./session-export";

const embeddedBrowsish = import.meta.env.VITE_LOOPIN_EMBEDDED_BROWSISH === "1";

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
  const host = hostname.toLowerCase();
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

mountPopup({
  brandIconUrl: "icons/icon-48.png",
  request: (request) => chrome.runtime.sendMessage<typeof request, AgentResponse>(request),
  getActiveTab: queryActiveTab,
  async requestSiteAccess(site) {
    const { origins } = siteAccessOriginsFor(site, { requireExactSiteString: true });
    return chrome.permissions.request({ origins });
  },
  async showTab(tabId, windowId) {
    await chrome.tabs.update(tabId, { active: true });
    if (windowId !== undefined) await chrome.windows.update(windowId, { focused: true });
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  async close() {
    window.close();
  },
  // The agent persists every state change (tabs, connection prefix, session) and pushes live
  // Browsish handoff stage updates over runtime messages.
  onStateChanged: (listener) => {
    chrome.storage.local.onChanged.addListener(listener);
    chrome.runtime.onMessage?.addListener((message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === BROWSISH_HANDOFF_PROGRESS_MESSAGE
      ) {
        listener();
      }
    });
  },
  ...(embeddedBrowsish
    ? {}
    : {
        sitePermissions: {
          async check(url: string) {
            const { host, originPattern, origins } = siteAccessOriginsFor(url);
            const granted = await chrome.permissions.contains({ origins: [originPattern] });
            return { host, origins, granted };
          },
          request: (origins: readonly string[]) =>
            chrome.permissions.request({ origins: [...origins] }),
          async remove(origins: readonly string[]) {
            const toRemove = new Set(origins);
            for (const pattern of origins) {
              if (pattern.startsWith("*://")) {
                const rest = pattern.slice(4);
                toRemove.add(`https://${rest}`);
                toRemove.add(`http://${rest}`);
              }
            }
            return chrome.permissions.remove({ origins: [...toRemove] });
          },
        },
        browsishHandoff: {
          checkPermission: checkChromeCookiePermission,
          stagePendingHandoff: (
            handoffId: string,
            tab: TabDescriptor,
            pattern: string,
            siteDomain: string,
          ) =>
            stagePendingBrowsishHandoff({
              handoffId,
              tab,
              pattern,
              siteDomain,
              stagedAt: Date.now(),
            }),
          clearPendingHandoff: clearPendingBrowsishHandoff,
          requestPermission: (pattern: string) => chrome.permissions.request({ origins: [pattern] }),
        },
        iframePermissions: {
          async checkOrigins(origins: readonly string[]) {
            return Promise.all(
              origins.map(async (origin) => {
                const pattern = `${origin}/*`;
                let host = origin;
                try {
                  host = new URL(origin).host;
                } catch {
                  // keep origin string
                }
                const granted = await chrome.permissions.contains({ origins: [pattern] });
                return { origin, pattern, host, granted };
              }),
            );
          },
          requestOrigin: (pattern: string) => chrome.permissions.request({ origins: [pattern] }),
        },
      }),
});
