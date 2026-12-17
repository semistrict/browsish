import type { TabInfo } from "@loopin/browser-agent";
import type { TabInfo as HostTabInfo } from "./host-bridge";

/** A bridge tab as the agent sees it. The Mac app always reports `url` and `title` (permanent access). */
export function toTabInfo(tab: HostTabInfo): TabInfo {
  return {
    tabId: tab.tabId,
    windowId: tab.windowId,
    url: tab.url,
    title: tab.title,
    favIconUrl: tab.favIconUrl,
    status: tab.status,
    active: tab.active,
  };
}
