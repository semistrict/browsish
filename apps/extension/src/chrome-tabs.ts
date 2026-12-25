import type { TabChangeInfo, TabInfo, TabLoadStatus } from "@loopin/browser-agent";

function toLoadStatus(status: string | undefined): TabLoadStatus {
  return status === "loading" ? "loading" : "complete";
}

/**
 * A Chrome tab as the agent sees it. With only `activeTab`, Chrome fills in `url`, `title` and
 * `favIconUrl` just while the grant is live, which is how the agent notices revocation.
 */
export function toTabInfo(tab: chrome.tabs.Tab & { id: number }): TabInfo {
  return {
    tabId: tab.id,
    index: tab.index,
    windowId: tab.windowId,
    url: tab.url,
    title: tab.title,
    favIconUrl: tab.favIconUrl,
    status: toLoadStatus(tab.status),
    active: tab.active,
  };
}

export function toTabChange(change: chrome.tabs.OnUpdatedInfo): TabChangeInfo {
  return {
    status: change.status === "loading" || change.status === "complete" ? change.status : undefined,
    url: change.url,
    title: change.title,
    favIconUrl: change.favIconUrl,
  };
}

/** The active tab of the window the extension UI was opened in, if it has an ID. */
export async function queryActiveTab(): Promise<TabInfo | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id === undefined ? null : toTabInfo({ ...tab, id: tab.id });
}
