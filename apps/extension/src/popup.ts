import { mountPopup, type AgentResponse } from "@loopin/browser-agent/popup";
import { BROWSISH_HANDOFF_PROGRESS_MESSAGE } from "./chrome-messages";
import { queryActiveTab } from "./chrome-tabs";
import {
  checkChromeCookiePermission,
  clearPendingBrowsishHandoff,
  stagePendingBrowsishHandoff,
} from "./session-export";

mountPopup({
  brandIconUrl: "icons/icon-48.png",
  request: (request) => chrome.runtime.sendMessage<typeof request, AgentResponse>(request),
  getActiveTab: queryActiveTab,
  async requestSiteAccess(site) {
    const { protocol, hostname } = new URL(site);
    if (
      (protocol !== "https:" && protocol !== "http:") ||
      hostname.includes("*") ||
      site !== `${protocol}//${hostname}`
    ) {
      throw new Error("Choose a single website to allow access.");
    }
    return chrome.permissions.request({ origins: [`${site}/*`] });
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
  browsishHandoff: {
    checkPermission: checkChromeCookiePermission,
    stagePendingHandoff: (handoffId, tab, pattern, siteDomain) =>
      stagePendingBrowsishHandoff({ handoffId, tab, pattern, siteDomain, stagedAt: Date.now() }),
    clearPendingHandoff: clearPendingBrowsishHandoff,
    requestPermission: (pattern) => chrome.permissions.request({ origins: [pattern] }),
  },
  iframePermissions: {
    async checkOrigins(origins) {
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
    requestOrigin: (pattern) => chrome.permissions.request({ origins: [pattern] }),
  },
});
