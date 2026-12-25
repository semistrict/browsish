import type { BrowserTabs, TabLoadStatus, Unsubscribe } from "../platform";

/** How long one page load may take before loopin works with the page as it is. */
export const LOAD_TIMEOUT_MS = 10_000;
/** How long a browser may take to report a load that a command started (hash changes never do). */
const NAVIGATION_START_MS = 380;
/** The same for an action on a stalled page, whose status says "loading" with or without a new load. */
const STALLED_NAVIGATION_START_MS = 1_000;

/** Follows one tab's load events from creation until disposed. */
export interface TabLoadWatcher {
  /** Whether the tab navigated, also within its document (`history.pushState`), while watched. */
  didNavigate(): boolean;
  /** Waits for a navigation that was just started to load. */
  waitForNavigation(): Promise<void>;
  /** Waits out a load in progress, if there is one. */
  waitIfLoading(): Promise<void>;
  dispose(): void;
}

/**
 * Waits for the loads of a browser's tabs. A page can keep "loading" for good (an image or stream
 * that never ends), so a load that outlives `LOAD_TIMEOUT_MS` counts as stalled: nothing waits for
 * it again until the tab reports another load.
 */
export interface TabLoads {
  watch(tabId: number): TabLoadWatcher;
  waitIfLoading(tabId: number): Promise<void>;
  /** The same loads, for work that has to go on with a page as it is from `deadline` on. */
  until(deadline: number): TabLoads;
}

export function createTabLoads(tabs: BrowserTabs): TabLoads {
  const stalled = new Set<number>();

  /** Calls the listeners for one tab only. */
  const follow = (
    tabId: number,
    onStatus: (status: TabLoadStatus) => void,
    onRemoved: () => void,
  ): Unsubscribe => {
    const unsubscribeUpdated = tabs.onUpdated((updatedTabId, { status }) => {
      if (updatedTabId === tabId && status) onStatus(status);
    });
    const unsubscribeRemoved = tabs.onRemoved((removedTabId) => {
      if (removedTabId === tabId) onRemoved();
    });
    return () => {
      unsubscribeUpdated();
      unsubscribeRemoved();
    };
  };

  const markStalled = (tabId: number): void => {
    if (stalled.has(tabId)) return;
    stalled.add(tabId);
    const clear = () => {
      stalled.delete(tabId);
      unfollow();
    };
    const unfollow = follow(tabId, clear, clear);
  };

  const isLoading = async (tabId: number): Promise<boolean> => {
    try {
      return (await tabs.get(tabId)).status === "loading";
    } catch {
      return false;
    }
  };

  const watch = (tabId: number, deadline: number): TabLoadWatcher => {
    const withinDeadline = (timeoutMs: number) => Math.max(0, Math.min(timeoutMs, deadline - Date.now()));
    /** The last status reported while watching. Chrome reports "loading" once the new page commits. */
    let status: TabLoadStatus | null = null;
    let navigated = false;
    let removed = false;
    const checks = new Set<() => void>();

    const unfollow = follow(
      tabId,
      (reported) => {
        status = reported;
        navigated = true;
        for (const check of checks) check();
      },
      () => {
        removed = true;
        for (const check of checks) check();
      },
    );

    /** Resolves with whether `condition` came to hold within `timeoutMs`. */
    const waitUntil = (condition: () => boolean, timeoutMs: number): Promise<boolean> => {
      if (condition()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const finish = (held: boolean) => {
          clearTimeout(timer);
          checks.delete(check);
          resolve(held);
        };
        const check = () => {
          if (condition()) finish(true);
        };
        const timer = setTimeout(() => finish(false), withinDeadline(timeoutMs));
        checks.add(check);
      });
    };

    const loaded = () => removed || status === "complete";

    const waitForLoad = async (): Promise<void> => {
      const cutShort = withinDeadline(LOAD_TIMEOUT_MS) < LOAD_TIMEOUT_MS;
      if (await waitUntil(loaded, LOAD_TIMEOUT_MS)) return;
      // Without a commit, the tab still shows the previous page: the new one is late, not stalled.
      if (status === "loading" && !cutShort) markStalled(tabId);
    };

    return {
      didNavigate: () => navigated,

      async waitForNavigation() {
        if (await waitUntil(loaded, NAVIGATION_START_MS)) return;
        if (status === "loading" || (await isLoading(tabId))) await waitForLoad();
      },

      async waitIfLoading() {
        if (status === null) {
          if (!(await isLoading(tabId))) return;
          if (
            stalled.has(tabId) &&
            !(await waitUntil(() => removed || status !== null, STALLED_NAVIGATION_START_MS))
          ) {
            return;
          }
          navigated = true;
        }
        await waitForLoad();
      },

      dispose: unfollow,
    };
  };

  const loadsUntil = (deadline: number): TabLoads => ({
    watch: (tabId) => watch(tabId, deadline),

    async waitIfLoading(tabId) {
      const remaining = deadline - Date.now();
      if (stalled.has(tabId) || remaining <= 0) return;
      const watcher = watch(tabId, deadline);
      try {
        await watcher.waitIfLoading();
        if (remaining < LOAD_TIMEOUT_MS) return;
        // Whatever the tab shows by now is the page to work with, even if a new one is still due.
        if (watcher.didNavigate() && (await isLoading(tabId))) markStalled(tabId);
      } finally {
        watcher.dispose();
      }
    },

    until: loadsUntil,
  });
  return loadsUntil(Infinity);
}
