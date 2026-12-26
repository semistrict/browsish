import type { WsConnectionStatus } from "../agent-api";
import {
  getGlobalVisualState,
  getTabVisualState,
  nextActivityExpiryDelayMs,
  type ActivityKind,
  type InFlightActivity,
  type ToolbarVisualState,
} from "../state/activity";
import type { LocalAttachedTab } from "../state/store";
import type { AgentContext } from "./context";

const PULSE_INTERVAL_MS = 450;
const MAX_EXPIRY_DELAY_MS = 24 * 60 * 60 * 1000;

/** Toolbar indicators for shared tabs: in-flight commands, recent activity, connection state. */
export interface ActivityIndicators {
  /** A command started on `tabId`. */
  begin(tabId: number, kind: ActivityKind, label: string): void;
  /** A command on `tabId` finished. */
  end(tabId: number): void;
  /** Drops in-flight tracking for a tab that is no longer shared. */
  forget(tabId: number): void;
  forgetAll(): void;
  /** Re-renders every shared tab's indicator and the browser-wide one. */
  refresh(): Promise<void>;
  /** Restores a tab's default indicator (it stopped being shared). Best-effort. */
  resetTab(tabId: number): Promise<void>;
  stop(): void;
}

export function createActivityIndicators(
  ctx: AgentContext,
  getConnectionStatus: () => WsConnectionStatus,
): ActivityIndicators {
  const { toolbar } = ctx.platform;
  const inFlightByTab = new Map<number, InFlightActivity>();
  let pulseTimer: ReturnType<typeof setInterval> | null = null;
  let pulsePhase = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let lastUpdate: Promise<unknown> = Promise.resolve();

  /** Runs updates one after another, so one that read the tabs earlier cannot paint over a later one. */
  const inOrder = (update: () => Promise<void>): Promise<void> => {
    const done = lastUpdate.then(update);
    lastUpdate = done.catch(() => {});
    return done;
  };

  const render = (tabId: number | null, state: ToolbarVisualState | null) =>
    toolbar.render(tabId, state && { ...state, pulsePhase });

  const clearExpiryTimer = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const stopPulse = () => {
    if (pulseTimer !== null) {
      clearInterval(pulseTimer);
      pulseTimer = null;
    }
  };

  const syncPulse = () => {
    if (inFlightByTab.size > 0 && !stopped) {
      if (pulseTimer === null) {
        pulseTimer = setInterval(() => {
          pulsePhase = (pulsePhase + 1) % 2;
          void refresh();
        }, PULSE_INTERVAL_MS);
      }
    } else {
      stopPulse();
      pulsePhase = 0;
    }
  };

  /** Re-renders when the earliest recent-activity window lapses. */
  const scheduleExpiry = (tabs: LocalAttachedTab[], now: number) => {
    clearExpiryTimer();
    const delayMs = nextActivityExpiryDelayMs(tabs, now);
    if (delayMs === null) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      void refresh();
    }, Math.min(delayMs + 100, MAX_EXPIRY_DELAY_MS));
  };

  const refresh = () => inOrder(renderAll);

  const renderAll = async (): Promise<void> => {
    if (stopped) return;
    const { attachedTabs } = await ctx.store.read();
    if (stopped) return;
    const now = Date.now();
    const status = getConnectionStatus();

    if (attachedTabs.length === 0) {
      clearExpiryTimer();
      await render(null, null);
      return;
    }

    const globalState = getGlobalVisualState(attachedTabs, status, inFlightByTab, now);
    if (globalState) await render(null, globalState);

    for (const tab of attachedTabs) {
      try {
        await render(tab.tabId, getTabVisualState(tab, status, inFlightByTab.get(tab.tabId), now));
      } catch {
        // Tab may no longer exist
      }
    }

    scheduleExpiry(attachedTabs, now);
  };

  return {
    begin(tabId, kind, label) {
      const existing = inFlightByTab.get(tabId);
      inFlightByTab.set(tabId, {
        count: (existing?.count ?? 0) + 1,
        kind: existing?.kind === "mutation" ? "mutation" : kind,
        label,
        startedAt: Date.now(),
      });
      syncPulse();
    },

    end(tabId) {
      const current = inFlightByTab.get(tabId);
      if (current) {
        if (current.count <= 1) inFlightByTab.delete(tabId);
        else inFlightByTab.set(tabId, { ...current, count: current.count - 1 });
      }
      syncPulse();
    },

    forget(tabId) {
      inFlightByTab.delete(tabId);
      syncPulse();
    },

    forgetAll() {
      inFlightByTab.clear();
      syncPulse();
    },

    refresh,

    resetTab: (tabId) =>
      inOrder(async () => {
        try {
          await render(tabId, null);
        } catch {
          // Tab may already be closed
        }
      }),

    stop() {
      stopped = true;
      stopPulse();
      clearExpiryTimer();
    },
  };
}
