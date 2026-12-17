import type { BrowserTabs } from "../platform";

export const NAV_WAIT_TIMEOUT_MS = 10_000;
const NAV_START_SETTLE_MS = 380;

/** Follows one tab's load events from creation until disposed. */
export interface TabLoadWatcher {
  didStartLoading(): boolean;
  waitForNavigation(options?: { settleMs?: number; timeoutMs?: number }): Promise<void>;
  waitIfLoading(timeoutMs?: number): Promise<boolean>;
  dispose(): void;
}

export function createTabLoadWatcher(tabs: BrowserTabs, tabId: number): TabLoadWatcher {
  let sawLoading = false;
  let sawCompleteAfterLoading = false;
  let sawAnyComplete = false;
  let removed = false;
  const waiters: Array<() => void> = [];

  const notify = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  const unsubscribeUpdated = tabs.onUpdated((updatedTabId, change) => {
    if (updatedTabId !== tabId) return;
    if (change.status === "loading") {
      sawLoading = true;
      sawCompleteAfterLoading = false;
    } else if (change.status === "complete") {
      sawAnyComplete = true;
      if (sawLoading) sawCompleteAfterLoading = true;
      notify();
    }
  });

  const unsubscribeRemoved = tabs.onRemoved((removedTabId) => {
    if (removedTabId !== tabId) return;
    removed = true;
    notify();
  });

  const waitUntil = (predicate: () => boolean, timeoutMs: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const check = () => {
        if (predicate()) finish();
        else if (!done) waiters.push(check);
      };
      waiters.push(check);
    });
  };

  const loaded = () => removed || sawCompleteAfterLoading || sawAnyComplete;

  return {
    didStartLoading() {
      return sawLoading || sawAnyComplete;
    },

    async waitForNavigation(options) {
      const settleMs = options?.settleMs ?? NAV_START_SETTLE_MS;
      const timeoutMs = options?.timeoutMs ?? NAV_WAIT_TIMEOUT_MS;
      if (removed || sawCompleteAfterLoading) return;

      // Give the browser a moment to begin loading; handles SPA/hash-only updates without stalling.
      await waitUntil(loaded, settleMs);
      if (removed || sawCompleteAfterLoading) return;

      let tabLoading = sawLoading;
      if (!tabLoading) {
        try {
          tabLoading = (await tabs.get(tabId)).status === "loading";
        } catch {
          return;
        }
      }
      if (!tabLoading) return;

      await waitUntil(loaded, timeoutMs);
    },

    async waitIfLoading(timeoutMs = NAV_WAIT_TIMEOUT_MS) {
      if (removed) return false;
      if (sawCompleteAfterLoading) return true;

      let loading = sawLoading;
      if (!loading) {
        try {
          loading = (await tabs.get(tabId)).status === "loading";
          if (loading) sawLoading = true;
        } catch {
          return false;
        }
      }
      if (!loading) return false;

      await waitUntil(loaded, timeoutMs);
      return true;
    },

    dispose() {
      unsubscribeUpdated();
      unsubscribeRemoved();
      notify();
    },
  };
}

/** Resolves once the tab finishes its current load, or at once if it is not loading. */
export async function waitIfTabCurrentlyLoading(tabs: BrowserTabs, tabId: number): Promise<void> {
  try {
    if ((await tabs.get(tabId)).status !== "loading") return;
  } catch {
    return;
  }
  const watcher = createTabLoadWatcher(tabs, tabId);
  try {
    await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
  } finally {
    watcher.dispose();
  }
}
