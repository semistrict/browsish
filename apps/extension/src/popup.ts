import type { TabDescriptor } from "@loopin/browser-agent";
import { mountPopup, siteAccessOriginsFor, type AgentResponse } from "@loopin/browser-agent/popup";
import { BROWSISH_HANDOFF_PROGRESS_MESSAGE } from "./chrome-messages";
import { queryActiveTab } from "./chrome-tabs";
import {
  checkChromeCookiePermission,
  clearPendingBrowsishHandoff,
  stagePendingBrowsishHandoff,
} from "./session-export";

const embeddedBrowsish = import.meta.env.VITE_LOOPIN_EMBEDDED_BROWSISH === "1";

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
