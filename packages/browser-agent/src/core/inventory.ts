import { formatTabShareId, type BrowserInventoryResult, type ClosedTab } from "@loopin/protocol";
import type { LocalAttachedTab } from "../state/store";
import type { AgentContext } from "./context";

export function closedTab(tab: LocalAttachedTab): ClosedTab {
  const record: ClosedTab = { closedAt: Date.now(), agent: tab.agent };
  if (!tab.activeTabGranted) return record;
  record.title = tab.title;
  if (tab.url && URL.canParse(tab.url)) {
    const url = new URL(tab.url);
    if (url.protocol === "https:" || url.protocol === "http:") record.url = url.origin + url.pathname;
  }
  return record;
}

export async function readInventory({ platform, store }: AgentContext): Promise<BrowserInventoryResult> {
  const [{ attachedTabs, browserPrefix }, tabs, origins, recentlyClosed] = await Promise.all([
    store.read(), platform.tabs.list(), platform.tabs.grantedOrigins?.(), store.recentlyClosed(),
  ]);
  const shares = new Map(attachedTabs.map((tab) => [tab.tabId, tab]));
  const positions = new Map<number, number>();
  const permanent = platform.tabAccess === "permanent";
  return {
    type: "browser_inventory",
    siteAccess: permanent ? "permanent" : "per-site",
    grantedOrigins: origins ? [...new Set(origins)].sort() : null,
    recentlyClosed,
    openTabs: tabs.map(({ windowId, index, active, tabId, url, title }) => {
      const position = (index ?? positions.get(windowId) ?? 0) + 1;
      positions.set(windowId, position);
      const location = { windowId, position, active };
      // Chrome can supply a URL even for unshared tabs on a previously granted site.
      const tab = shares.get(tabId);
      if (!tab) return { ...location, access: "unshared" };
      const shared = { ...location, shareId: formatTabShareId(browserPrefix ?? "0", tabId), agent: tab.agent };
      if (!tab.activeTabGranted || (!permanent && !url)) {
        return { ...shared, access: "paused", requestedSite: tab.pendingSiteAccess?.site };
      }
      return { ...shared, access: "live", url, title };
    }),
  };
}
