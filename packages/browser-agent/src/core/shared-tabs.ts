import { closedTab, readInventory } from "./inventory";
import {
  formatTabShareId,
  isOnHosts,
  SANDBOX_API_ID,
  siteHostsFor,
  type BrowserInventoryResult,
  type CommandError,
  type ExtensionToServerMessage,
  type StoppedResult,
  type TabDetachReason,
} from "@loopin/protocol";
import type { TabChangeInfo, TabInfo } from "../platform";
import { createSerialQueue } from "../serial-queue";
import { getRecentActivityKind } from "../state/activity";
import { isAgentActive, type LocalAttachedTab, type TabDescriptor } from "../state/store";
import type { PageRuntimeClient } from "../tabs/page-runtime-client";
import { originMatchesPattern } from "../site-access";
import { readTabGrants } from "../tabs/tab-grants";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { ActivityIndicators } from "./indicators";

/**
 * The tabs the user shared: their records, what the server is told, and their lifecycle.
 *
 * On `"everyTab"` hosts (`BrowserPlatform.tabSharing`) every open tab is shared while the user is
 * signed in: tabs are added as they open and only leave when they close or the user signs out.
 */
export interface SharedTabs {
  inventory(): Promise<BrowserInventoryResult>;
  /** Ephemeral identity for encrypted clients following a continuous, same-origin share. */
  tracking(tabId: number): { shareEpoch: string; loadRevision: number };
  isCurrentShare(tabId: number, epoch: string): boolean;
  /** Applies `updater` to the stored record of `tabId`; null if that tab is not shared. */
  update(tabId: number, updater: (tab: LocalAttachedTab) => LocalAttachedTab): Promise<LocalAttachedTab | null>;
  /** Shares (or re-shares, restoring access to) a tab. */
  attach(tab: TabDescriptor): Promise<void>;
  /**
   * Opens and shares only the newly created tab, even when the browser has no shares. The user
   * stays on their own tab unless the agent asked for `foreground`.
   */
  open(tab: { url: string; foreground?: boolean }, agent?: string): Promise<LocalAttachedTab | null>;
  /** Closes a tab that `agent` opened; returns why not when it must stay open. */
  close(tabId: number, agent?: string): Promise<CommandError | null>;
  /**
   * Records in a shared tab that a command starts there. Returns the tab with its current share,
   * which aborts with a `CommandError` once the tab stops being shared (a paused tab stays shared),
   * or null when the tab is not shared.
   */
  startCommand(
    tabId: number,
    updater: (tab: LocalAttachedTab) => LocalAttachedTab,
  ): Promise<{ tab: LocalAttachedTab; share: AbortSignal } | null>;
  /** Stops sharing a tab, optionally removing its page overlay too, which can leave a `farewell`. */
  detach(tabId: number, options: DetachOptions): Promise<void>;
  /**
   * Runs `work`, during which nothing else can share, replace or detach a tab, or start a command in
   * one. Tabs can still navigate. `work` must use only `tabs`, since the other methods wait for it.
   */
  exclusively<T>(work: (tabs: ExclusiveTabs) => Promise<T>): Promise<T>;
  detachAll(reason?: TabDetachReason): Promise<void>;
  /**
   * On `"everyTab"` hosts, records every open tab that is not shared yet (at startup, and when
   * the connection opens, e.g. after sign-in) without telling the server: `announceAll` does, once
   * connected. Does nothing on `"chosen"` hosts or while signed out.
   */
  shareOpenTabs(): Promise<void>;
  /** Tells the server about every shared tab, or, in E2EE-only mode, to forget their metadata. */
  announceAll(): Promise<void>;
  /** Serialize privacy changes with tab events so queued updates cannot republish cleared tabs. */
  setE2eeOnly(enabled: boolean): Promise<void>;
  /** Forgets every shared tab locally and removes their overlays (the user signed out). */
  clear(): Promise<void>;
  handleTabUpdated(tabId: number, change: TabChangeInfo, tab: TabInfo): Promise<void>;
  /** Asks for site access once the user switches to a tab that waits for it. */
  handleTabActivated(tabId: number): Promise<void>;
  handleTabRemoved(tabId: number): Promise<void>;
  /** Migrates or detaches a shared tab whose ID was replaced by the browser (e.g. discard/prerender). */
  handleTabReplaced(addedTabId: number, removedTabId: number): Promise<void>;
  /** Updates the tab's local list of inaccessible cross-origin iframe origins from the latest snapshot. */
  setBlockedIframeOrigins(tabId: number, origins: readonly string[]): Promise<void>;
  /** Resume paused/pending tabs and clear iframe notices covered by a new site grant. */
  handleHostPermissionsAdded(patterns: readonly string[]): Promise<void>;
  /** Reconcile shared tabs when Chrome revokes a host permission. */
  handleHostPermissionsRemoved(patterns: readonly string[]): Promise<void>;
  /** Reconciles one shared tab's stored access flag against Chrome's live tab state. */
  reconcileTab(tabId: number, revokeReason?: string): Promise<LocalAttachedTab | null>;
  /**
   * Waits until `tabId` has live access, stops being shared, or `timeoutMs` elapses (one long-poll
   * slice). Driven directly by tab/permission events rather than polling.
   */
  waitForAccess(tabId: number, timeoutMs: number): Promise<AccessWaitOutcome>;
  /**
   * Stops interacting with one tab: destroys the on-page overlay and clears its badge immediately,
   * and unshares the tab on chosen-tab hosts while keeping saved site grants intact.
   */
  stopTab(tabId: number): Promise<StopOutcome>;
  /**
   * Stops interacting with every shared tab on `site`: destroys their overlays and clears their
   * badges immediately, and unshares them on chosen-tab hosts while keeping saved site grants.
   */
  stopSite(site: string): Promise<StopOutcome>;
  /** Forgets closed shared tabs and reconciles live access on every remaining share. */
  reconcileAll(revokeReason?: string): Promise<void>;
  /** Alias for `reconcileAll()` (forgets closed tabs and reconciles live access). */
  forgetClosed(): Promise<void>;
}

export type AccessWaitOutcome =
  | { status: "granted"; tab: LocalAttachedTab }
  | { status: "pending"; tab: LocalAttachedTab }
  | { status: "gone"; reason: TabDetachReason }
  | { status: "not_found" };

export type StopOutcome = { ok: true; result: StoppedResult } | { ok: false; error: CommandError };

export interface ExclusiveTabs {
  /** The shared tabs, with the page each shows now. The browser may withhold it: not `readable`. */
  list(): Promise<Array<LocalAttachedTab & { readable: boolean }>>;
  detach(tabIds: readonly number[], options: DetachOptions): Promise<DetachResult>;
  /** Fails commands under way in tabs that embed a frame on one of `hosts`. The tabs stay shared. */
  interruptOn(hosts: readonly string[]): Promise<void>;
  /** Forgets what the tabs showed so far. To be called once access to a site is removed. */
  forgetSnapshots(): void;
}

export interface DetachResult {
  /** The tabs that were shared until now. */
  detached: number[];
  /** Those for which the browser may still show its own request for access. */
  stillAsking: number[];
}

export interface DetachOptions {
  clearOverlay: boolean;
  reason?: TabDetachReason;
  farewell?: string;
}

/** Why commands still under way in a tab fail once it is no longer shared. */
export const SHARE_ENDED: Record<TabDetachReason, string> = {
  user_stopped: "The user stopped sharing this tab.",
  agent_revoked: "An agent removed access to this tab at the user's request. Only the user can share it again.",
  agent_stopped: "An agent finished working in this tab and stopped sharing it.",
  tab_closed: "The tab was closed.",
  tab_replaced: "The browser replaced this tab. List the shared tabs to find it again.",
  extension_reloaded: "The loopin extension was reloaded.",
  signed_out: "The user signed out of loopin.",
  e2ee_only: "The user turned on Encrypted CLI only.",
};

/** How long to wait for a page to answer: long enough for any live one, without waiting for a hung one. */
const PAGE_ANSWER_MS = 500;

function answerWithin<T>(answer: Promise<T>, otherwise: T): Promise<T> {
  return Promise.race([
    answer,
    new Promise<T>((resolve) => setTimeout(() => resolve(otherwise), PAGE_ANSWER_MS)),
  ]);
}

const describeTab = (tab: TabInfo): TabDescriptor => ({
  tabId: tab.tabId,
  windowId: tab.windowId,
  url: tab.url,
  title: tab.title,
  favIconUrl: tab.favIconUrl,
});

function sameOrigin(a?: string, b?: string): boolean {
  try {
    return new URL(a ?? "").origin === new URL(b ?? "").origin;
  } catch {
    return false;
  }
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const left = a ?? [];
  if (left.length !== b.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== b[i]) return false;
  }
  return true;
}

export function createSharedTabs(
  ctx: AgentContext,
  deps: {
    connection: Connection;
    indicators: ActivityIndicators;
    runtime: PageRuntimeClient;
    onTabForgotten?: (tabId: number) => void;
    /** Access to a site ended, which any tab may have embedded. */
    onSiteAccessRemoved?: () => void;
  },
): SharedTabs {
  const { store, platform } = ctx;
  const { connection, indicators, runtime, onTabForgotten, onSiteAccessRemoved } = deps;
  const sharesEveryTab = platform.tabSharing === "everyTab";

  // A worker restart invalidates watches. Never resume a watch across a gap in tab events.
  const tracked = new Map<number, { shareEpoch: string; loadRevision: number }>();
  const tracking: SharedTabs["tracking"] = (tabId) => {
    let state = tracked.get(tabId);
    if (!state) {
      state = { shareEpoch: crypto.randomUUID(), loadRevision: 0 };
      tracked.set(tabId, state);
    }
    return state;
  };

  /**
   * Runs read-modify-write sequences on the stored tabs one at a time. Tab events arrive in bursts
   * (an opening tab reports loading, URL, title and completion), and on `"everyTab"` hosts each may
   * share the tab: interleaved, two of them would both find it unshared and store it twice.
   */
  const exclusive = createSerialQueue();

  /** The share of each tab that something runs in. Sharing a tab again makes a new one. */
  const shares = new Map<number, AbortController>();
  type AccessWaitEvent = { status: "granted"; tab: LocalAttachedTab } | { status: "gone"; reason: TabDetachReason };
  const accessWaiters = new Map<number, Set<(event: AccessWaitEvent) => void>>();
  const notifyAccessWaiters = (tabId: number, event: AccessWaitEvent): void => {
    const waiters = accessWaiters.get(tabId);
    if (!waiters) return;
    accessWaiters.delete(tabId);
    for (const wake of waiters) wake(event);
  };
  const notifyAllAccessWaiters = (reason: TabDetachReason): void => {
    for (const tabId of [...accessWaiters.keys()]) {
      notifyAccessWaiters(tabId, { status: "gone", reason });
    }
  };
  const currentShare = (tabId: number): AbortSignal => {
    const share = shares.get(tabId) ?? new AbortController();
    shares.set(tabId, share);
    return share.signal;
  };
  /** Fails the commands under way in a tab, and stops what they are doing in the page right away. */
  const interrupt = async (tabId: number, reason: CommandError): Promise<void> => {
    const share = shares.get(tabId);
    if (!share) return;
    shares.delete(tabId);
    share.abort(reason);
    await runtime.stopActions(tabId, reason);
  };
  const endShare = (tabId: number, reason: TabDetachReason): void => {
    void interrupt(tabId, { code: "TAB_NOT_FOUND", message: SHARE_ENDED[reason] });
  };

  /** Tells the server about shared tabs, and what gives loopin access to each. */
  const announce = async (...tabs: LocalAttachedTab[]): Promise<void> => {
    const grantOf = await readTabGrants(platform);
    for (const tab of tabs) {
      const { tabId, windowId, url, title, activeTabGranted } = tab;
      const { browserName } = platform;
      const grant = activeTabGranted ? grantOf(url) : undefined;
      connection.send({
        type: "tab:attached",
        tab: { tabId, browserName, windowId, url, title, activeTabGranted, ...(grant ? { grant } : {}) },
      });
    }
  };

  /** Re-announces the tabs in reach of saved grants that changed: what gives access to them may have too. */
  const announceGrantChange = async (patterns: readonly string[]): Promise<void> => {
    const { attachedTabs, connectionMode, e2eeOnly } = await store.read();
    if (connectionMode === "local" || e2eeOnly) return;
    await announce(...attachedTabs.filter(({ url, activeTabGranted }) =>
      activeTabGranted && url && patterns.some((pattern) => originMatchesPattern(url, pattern))));
  };

  const detachedMessage = (
    tab: Pick<LocalAttachedTab, "tabId" | "url" | "title">,
    reason: TabDetachReason,
  ): ExtensionToServerMessage => ({
    type: "tab:detached",
    tabId: tab.tabId,
    reason,
    browserName: platform.browserName,
    ...(tab.url ? { url: tab.url } : {}),
    ...(tab.title ? { title: tab.title } : {}),
  });

  // The helpers below assume they run inside `exclusive`; the returned methods take it.

  const hasLiveAccess = (tab: TabInfo): boolean =>
    platform.tabAccess === "permanent" || Boolean(tab.url && /^https?:\/\//i.test(tab.url));

  const update: SharedTabs["update"] = async (tabId, updater) => {
    const { attachedTabs } = await store.read();
    let updated: LocalAttachedTab | null = null;
    const next = attachedTabs.map((t) => {
      if (t.tabId !== tabId) return t;
      updated = updater(t);
      if (t.pendingSiteAccess && !updated.pendingSiteAccess) void cancelRequest(t);
      if (!updated.activeTabGranted || (updated.url !== t.url && !sameOrigin(t.url, updated.url))) tracked.delete(tabId);
      return updated;
    });
    if (updated) await store.saveAttachedTabs(next);
    return updated;
  };

  /** Withdraws the browser's own request for access to a tab; returns whether it surely is gone. */
  const cancelRequest = async (tab: LocalAttachedTab): Promise<boolean> => {
    if (tab.pendingSiteAccess?.stage !== "requested") return true;
    try {
      await platform.tabs.cancelSiteAccessRequest?.(tab.tabId);
      return true;
    } catch {
      return false;
    }
  };

  const attach = async (
    tab: TabDescriptor,
    pendingSiteAccess?: LocalAttachedTab["pendingSiteAccess"],
    openedBy?: LocalAttachedTab["openedBy"],
  ): Promise<LocalAttachedTab> => {
    const state = await store.read();
    const { attachedTabs } = state;
    const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
    const existingIdx = attachedTabs.findIndex((t) => t.tabId === tab.tabId);
    const existing = existingIdx >= 0 ? attachedTabs[existingIdx] : undefined;
    if (existing) void cancelRequest(existing);
    tracked.delete(tab.tabId);
    const sameUrl = existing?.url && tab.url && existing.url === tab.url;
    const attached: LocalAttachedTab = {
      ...tab,
      activeTabGranted: !pendingSiteAccess,
      ...(pendingSiteAccess ? { pendingSiteAccess } : {}),
      activity: existing?.activity,
      agent: openedBy?.agent ?? existing?.agent,
      openedBy: openedBy ?? existing?.openedBy,
      ...(sameUrl && existing?.blockedIframeOrigins?.length
        ? { blockedIframeOrigins: existing.blockedIframeOrigins }
        : {}),
    };
    await store.saveAttachedTabs(
      existingIdx >= 0
        ? attachedTabs.map((t, i) => (i === existingIdx ? attached : t))
        : [...attachedTabs, attached],
    );
    await connection.ensureConnected();
    if (!e2eeOnly) await announce(attached);
    await indicators.refresh();
    if (attached.activeTabGranted) notifyAccessWaiters(attached.tabId, { status: "granted", tab: attached });
    return attached;
  };

  // Chrome reveals an already-granted destination after redirects. Otherwise the popup
  // can only offer the original site. A grant resumes the tab after a live URL check.
  const attachOpened = async (
    tab: TabInfo,
    site?: string,
    openedBy?: LocalAttachedTab["openedBy"],
  ): Promise<LocalAttachedTab> => {
    if (platform.tabAccess === "permanent") return attach(describeTab(tab), undefined, openedBy);
    if (tab.status === "loading") return attach(describeTab(tab), { stage: "loading", site }, openedBy);
    if (tab.url && /^https?:\/\//i.test(tab.url)) return attach(describeTab(tab), undefined, openedBy);

    let stage: "toolbar" | "requested" = "toolbar";
    if (platform.tabs.requestSiteAccess) {
      try {
        await platform.tabs.requestSiteAccess(tab.tabId);
        stage = "requested";
      } catch {
        // Chrome can still show our popup when the native toolbar request is unavailable.
      }
    }
    const paused = await attach(describeTab(tab), { stage, site }, openedBy);
    // Persist first so the popup can identify the tab immediately.
    if (tab.active) promptForSiteAccess(paused);
    return paused;
  };

  /**
   * Opens the approval popup for a tab the user is looking at, once: after that they use the
   * toolbar icon. Runs on its own, since a blocked popup must neither fail the open command nor
   * cause a second tab to be created.
   */
  const promptForSiteAccess = ({ tabId, pendingSiteAccess }: LocalAttachedTab) => {
    const { showSiteAccessPopup } = platform.tabs;
    if (!showSiteAccessPopup || !pendingSiteAccess?.site) return;
    if (pendingSiteAccess.stage === "loading" || pendingSiteAccess.prompted) return;
    void showSiteAccessPopup(tabId).then(
      () =>
        exclusive(() =>
          update(tabId, (tab) =>
            tab.pendingSiteAccess
              ? { ...tab, pendingSiteAccess: { ...tab.pendingSiteAccess, prompted: true } }
              : tab,
          ),
        ),
      () => undefined,
    );
  };

  /**
   * Forgets a tab that closed or that the user stopped sharing. Returns null if it was not shared,
   * and otherwise whether the browser may still ask the user for access to it.
   */
  const forget = async (tabId: number, reason: TabDetachReason): Promise<{ stillAsking: boolean } | null> => {
    tracked.delete(tabId);
    indicators.forget(tabId);
    onTabForgotten?.(tabId);
    const state = await store.read();
    const { attachedTabs } = state;
    const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
    const existing = attachedTabs.find((t) => t.tabId === tabId);
    if (!existing) return null;
    endShare(tabId, reason);
    notifyAccessWaiters(tabId, { status: "gone", reason });
    await store.saveAttachedTabs(attachedTabs.filter((t) => t.tabId !== tabId));
    if (!e2eeOnly) connection.send(detachedMessage(existing, reason));
    if (reason === "tab_closed") {
      await store.recordClosed(closedTab(existing));
      return { stillAsking: false };
    }
    return { stillAsking: !(await cancelRequest(existing)) };
  };

  /** Stops sharing tabs. */
  const detach = async (
    tabIds: readonly number[],
    { clearOverlay, reason = "user_stopped", farewell }: DetachOptions,
  ): Promise<DetachResult> => {
    // Before any cleanup, which takes a while: nothing may act on any of these pages any more.
    for (const tabId of tabIds) endShare(tabId, reason);
    const detached: number[] = [];
    const stillAsking: number[] = [];
    for (const tabId of tabIds) {
      const forgotten = await forget(tabId, reason);
      if (!forgotten) continue;
      detached.push(tabId);
      if (forgotten.stillAsking) stillAsking.push(tabId);
    }
    if (clearOverlay) {
      const cleared = Promise.all(tabIds.map((tabId) => runtime.destroyOverlay(tabId, farewell)));
      await answerWithin(cleared, []);
    }
    for (const tabId of tabIds) await indicators.resetTab(tabId);
    await indicators.refresh();
    return { detached, stillAsking };
  };

  const interruptOn: ExclusiveTabs["interruptOn"] = async (hosts) => {
    await Promise.all([...shares.keys()].map(async (tabId) => {
      if (!(await answerWithin(runtime.hasFrameOn(tabId, hosts), true))) return;
      await answerWithin(interrupt(tabId, {
        code: "EXECUTION_FAILED",
        message:
          `Interrupted: access to ${hosts[0]}, which this page embeds, was removed at the user's request. ` +
          "What the command was doing may be half done, so take a fresh snapshot before you go on.",
      }), undefined);
    }));
  };

  /** The shared tabs with the page each shows now, which the store may not have heard of yet. */
  const listLive: ExclusiveTabs["list"] = async () => {
    const { attachedTabs } = await store.read();
    return Promise.all(attachedTabs.map(async (tab) => {
      const live = await platform.tabs.get(tab.tabId).catch(() => null);
      return live?.url ? { ...tab, url: live.url, readable: true } : { ...tab, readable: false };
    }));
  };

  /** Why `agent` may not close `tabId`, or null when it may. */
  const refuseClose = async (tabId: number, agent?: string): Promise<CommandError | null> => {
    const { attachedTabs } = await store.read();
    const tab = attachedTabs.find((t) => t.tabId === tabId);
    if (!tab) return { code: "TAB_NOT_FOUND", message: "The tab is no longer shared." };
    if (!tab.openedBy) {
      return { code: "TAB_NOT_OWNED", message: "You did not open this tab, so only the user can close it. Leave it open." };
    }
    if (tab.openedBy.agent !== agent) {
      return { code: "TAB_NOT_OWNED", message: "Another agent opened this tab. Leave it open." };
    }
    // Closing a window's last tab closes the window, which quits some browsers.
    const open = await platform.tabs.list();
    const windowId = open.find((t) => t.tabId === tabId)?.windowId;
    if (!open.some((t) => t.tabId !== tabId && t.windowId === windowId)) {
      return { code: "EXECUTION_FAILED", message: "This is the last tab in its window. Leave it open." };
    }
    return null;
  };

  /** On `activeTab` hosts, losing `tab.url` means Chrome revoked access to the tab. */
  const revokeAccess = async (
    tabId: number,
    e2eeOnly: boolean,
    reason = "cross_origin_navigation",
  ): Promise<LocalAttachedTab | null> => {
    const updated = await update(tabId, (t) => ({
      ...t,
      activeTabGranted: false,
      blockedIframeOrigins: undefined,
    }));
    if (updated && !e2eeOnly) {
      connection.send({ type: "tab:grant_revoked", tabId, reason });
    }
    await indicators.refresh();
    return updated;
  };

  /** Reconciles one stored share against Chrome's live tab state. */
  const reconcileOne = async (
    tab: LocalAttachedTab,
    e2eeOnly: boolean,
    revokeReason = "cross_origin_navigation",
  ): Promise<LocalAttachedTab | null> => {
    const live = await platform.tabs.get(tab.tabId).catch(() => null);
    if (!live) {
      await forget(tab.tabId, "tab_closed");
      return null;
    }
    if (tab.pendingSiteAccess) {
      if (hasLiveAccess(live)) {
        return attach(describeTab(live));
      }
      if (tab.pendingSiteAccess.stage === "loading" && live.status === "complete") {
        return attachOpened(live, tab.pendingSiteAccess.site);
      }
      return tab;
    }
    if (platform.tabAccess === "activeTab") {
      const accessible = hasLiveAccess(live);
      if (!tab.activeTabGranted && accessible) {
        return attach(describeTab(live));
      }
      if (tab.activeTabGranted && !accessible) {
        return revokeAccess(tab.tabId, e2eeOnly, revokeReason);
      }
    }
    return tab;
  };

  const handleTabUpdated: SharedTabs["handleTabUpdated"] = async (tabId, change, tab) => {
    const state = await store.read();
    const { attachedTabs } = state;
    const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
    const target = attachedTabs.find((t) => t.tabId === tabId);
    if (!target) {
      // A tab opened (or the agent missed it): on `"everyTab"` hosts, share it.
      if (sharesEveryTab && isAgentActive(state)) await attach(describeTab(tab));
      return;
    }
    if (target.pendingSiteAccess?.stage === "loading") {
      if (change.status === "complete") {
        const live = await platform.tabs.get(tabId).catch(() => null);
        if (live) await attachOpened(live, target.pendingSiteAccess.site);
      }
      return;
    }
    if (!target.activeTabGranted) {
      // Auto-recover paused shares on a completed load where Chrome reveals the tab URL again
      // (e.g. returning to a permanently allowed site after an OAuth/external bounce or reload).
      if (change.status === "complete" && platform.tabAccess === "activeTab" && hasLiveAccess(tab)) {
        await attach(describeTab(tab));
      }
      return;
    }

    const trackedState = tracked.get(tabId);
    if (trackedState && change.status === "complete") trackedState.loadRevision++;

    if (
      platform.tabAccess === "activeTab" &&
      !tab.url &&
      (change.status === "complete" || change.status === "loading")
    ) {
      // Chrome keeps `activeTab` across same-origin navigations and revokes it as soon as a
      // cross-origin document (or browser page) commits, withholding `tab.url`.
      await revokeAccess(tabId, e2eeOnly);
      return;
    }

    if (change.status === "complete") {
      const recent = getRecentActivityKind(target.activity, Date.now());
      if (recent) {
        void runtime.during(currentShare(tabId)).syncRecentActivity(tabId, recent.kind, recent.at, target.activity?.lastCommandLabel, target.activity?.hasScriptDescription);
      }
    }

    if (
      tab.url &&
      (change.url !== undefined ||
        change.title !== undefined ||
        change.favIconUrl !== undefined ||
        change.status === "complete")
    ) {
      const nextUrl = tab.url;
      const nextTitle = tab.title ?? target.title;
      const nextFavIcon = tab.favIconUrl ?? target.favIconUrl;
      if (nextUrl !== target.url || nextTitle !== target.title || nextFavIcon !== target.favIconUrl) {
        const urlChanged = nextUrl !== target.url;
        const updated = await update(tabId, (t) => ({
          ...t,
          url: nextUrl,
          title: nextTitle,
          favIconUrl: nextFavIcon,
          ...(urlChanged ? { blockedIframeOrigins: undefined } : {}),
        }));
        if (updated && !e2eeOnly) await announce(updated);
      }
    }
  };

  const handleTabReplaced: SharedTabs["handleTabReplaced"] = async (addedTabId, removedTabId) => {
    const state = await store.read();
    const { attachedTabs } = state;
    const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
    const existing = attachedTabs.find((t) => t.tabId === removedTabId);
    if (!existing) return;

    tracked.delete(removedTabId);
    tracked.delete(addedTabId);
    indicators.forget(removedTabId);
    onTabForgotten?.(removedTabId);
    endShare(removedTabId, "tab_replaced");
    notifyAccessWaiters(removedTabId, { status: "gone", reason: "tab_replaced" });

    const replacement = await platform.tabs.get(addedTabId).catch(() => null);
    if (!replacement) {
      await store.saveAttachedTabs(attachedTabs.filter((t) => t.tabId !== removedTabId));
      if (!e2eeOnly) connection.send(detachedMessage(existing, "tab_replaced"));
      await indicators.refresh();
      return;
    }

    // Migrate the shared tab to its new ID. On activeTab hosts, if Chrome withheld the URL
    // (e.g. after Memory Saver discarded the tab), keep it listed as paused so the user can resume.
    const activeTabGranted = platform.tabAccess === "permanent" || Boolean(replacement.url);
    const migrated: LocalAttachedTab = {
      ...existing,
      tabId: addedTabId,
      windowId: replacement.windowId,
      url: replacement.url ?? existing.url,
      title: replacement.title ?? existing.title,
      favIconUrl: replacement.favIconUrl ?? existing.favIconUrl,
      activeTabGranted,
      pendingSiteAccess: undefined,
      blockedIframeOrigins: undefined,
    };
    const next = attachedTabs
      .filter((t) => t.tabId !== removedTabId && t.tabId !== addedTabId)
      .concat(migrated);
    await store.saveAttachedTabs(next);
    if (!e2eeOnly) {
      connection.send(detachedMessage(existing, "tab_replaced"));
      await announce(migrated);
    }
    await indicators.refresh();
  };

  const shareOpenTabs = async () => {
    if (!sharesEveryTab) return;
    const state = await store.read();
    const { attachedTabs } = state;
    if (!isAgentActive(state)) return;
    const shared = new Set(attachedTabs.map((t) => t.tabId));
    const opened = (await platform.tabs.list())
      .filter((tab) => !shared.has(tab.tabId))
      .map((tab): LocalAttachedTab => ({ ...describeTab(tab), activeTabGranted: true }));
    if (opened.length === 0) return;
    await store.saveAttachedTabs([...attachedTabs, ...opened]);
    await indicators.refresh();
  };

  return {
    inventory: () => exclusive(() => readInventory(ctx)),
    tracking,
    isCurrentShare: (tabId, epoch) => tracked.get(tabId)?.shareEpoch === epoch,
    update: (tabId, updater) => exclusive(() => update(tabId, updater)),

    attach: (tab) =>
      exclusive(async () => {
        await attach(tab);
      }),

    async open({ url, foreground = false }, agent) {
      // Register the tab before releasing the queue so Stop works even during its first load.
      const opened = await exclusive(async () => {
        if (!isAgentActive(await store.read())) return null;
        const { protocol, hostname } = new URL(url);
        // Match patterns cover all ports. Never turn a user-supplied wildcard into a host grant.
        const site = hostname.includes("*") ? undefined : `${protocol}//${hostname}`;
        const tab = await platform.tabs.create(url, { background: !foreground });
        return attachOpened(tab, site, { agent });
      });
      if (opened?.pendingSiteAccess?.stage !== "loading") return opened;

      await runtime.loads.waitIfLoading(opened.tabId);
      return exclusive(async () => {
        const { attachedTabs } = await store.read();
        const tab = attachedTabs.find((t) => t.tabId === opened.tabId);
        if (tab?.pendingSiteAccess?.stage !== "loading") return tab ?? null;
        // A fast load may have finished before we subscribed. A slow load can still
        // complete later through handleTabUpdated.
        const live = await platform.tabs.get(tab.tabId);
        return live.status === "complete" ? attachOpened(live, tab.pendingSiteAccess.site) : tab;
      });
    },

    close: (tabId, agent) =>
      exclusive(async () => {
        const refusal = await refuseClose(tabId, agent);
        if (refusal) return refusal;
        await platform.tabs.close(tabId);
        // The host also reports the removal, which then finds the tab already forgotten.
        await forget(tabId, "tab_closed");
        await indicators.refresh();
        return null;
      }),

    startCommand: (tabId, updater) =>
      exclusive(async () => {
        const tab = await update(tabId, updater);
        return tab && { tab, share: currentShare(tabId) };
      }),

    detach(tabId, options) {
      // Commands stop at once, even if others are waiting for the queue.
      endShare(tabId, options.reason ?? "user_stopped");
      return exclusive(async () => {
        await detach([tabId], options);
      });
    },

    exclusively: (work) => exclusive(() => work({ list: listLive, detach, interruptOn, forgetSnapshots: () => onSiteAccessRemoved?.() })),

    detachAll: (reason = "user_stopped") =>
      exclusive(async () => {
        tracked.clear();
        indicators.forgetAll();
        const state = await store.read();
        const { attachedTabs } = state;
        const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
        for (const tab of attachedTabs) {
          void cancelRequest(tab);
          onTabForgotten?.(tab.tabId);
          endShare(tab.tabId, reason);
          if (!e2eeOnly) connection.send(detachedMessage(tab, reason));
          void runtime.destroyOverlay(tab.tabId);
          await indicators.resetTab(tab.tabId);
        }
        notifyAllAccessWaiters(reason);
        await store.saveAttachedTabs([]);
        await indicators.refresh();
      }),

    shareOpenTabs: () => exclusive(shareOpenTabs),

    setE2eeOnly: (enabled) => exclusive(() => store.saveE2eeOnly(enabled)),

    announceAll: () => exclusive(async () => {
      await shareOpenTabs();
      const state = await store.read();
      const { attachedTabs } = state;
      const e2eeOnly = state.connectionMode === "local" || state.e2eeOnly;
      const resetTabs = store.consumeSessionResetTabs();
      const evaluationApi = platform.evaluateSnapshot ? SANDBOX_API_ID : "native";
      if (e2eeOnly) {
        // Strict E2EE-only mode: never send plaintext tab metadata to Cloudflare.
        connection.send({ type: "tabs:clear_plaintext", evaluationApi });
        return;
      }
      connection.send({ type: "browser:announce", browserName: platform.browserName, evaluationApi });
      for (const tab of resetTabs) {
        connection.send(detachedMessage(tab, "extension_reloaded"));
      }
      await announce(...attachedTabs);
    }),

    clear: () =>
      exclusive(async () => {
        tracked.clear();
        indicators.forgetAll();
        const { attachedTabs } = await store.read();
        for (const tab of attachedTabs) {
          void cancelRequest(tab);
          onTabForgotten?.(tab.tabId);
          endShare(tab.tabId, "signed_out");
          void runtime.destroyOverlay(tab.tabId);
          await indicators.resetTab(tab.tabId);
        }
        notifyAllAccessWaiters("signed_out");
        await store.saveAttachedTabs([]);
      }),

    handleTabUpdated: (tabId, change, tab) => exclusive(() => handleTabUpdated(tabId, change, tab)),

    handleTabActivated: (tabId) =>
      exclusive(async () => {
        const { attachedTabs } = await store.read();
        const tab = attachedTabs.find((t) => t.tabId === tabId);
        if (tab) promptForSiteAccess(tab);
      }),

    handleTabRemoved: (tabId) =>
      exclusive(async () => {
        if (await forget(tabId, "tab_closed")) await indicators.refresh();
      }),

    handleTabReplaced: (addedTabId, removedTabId) =>
      exclusive(() => handleTabReplaced(addedTabId, removedTabId)),

    setBlockedIframeOrigins: (tabId, origins) =>
      exclusive(async () => {
        const { attachedTabs } = await store.read();
        const target = attachedTabs.find((t) => t.tabId === tabId);
        if (!target) return;
        if (sameStringList(target.blockedIframeOrigins, origins)) return;
        await update(tabId, (t) => ({
          ...t,
          blockedIframeOrigins: origins.length > 0 ? [...origins] : undefined,
        }));
      }),

    handleHostPermissionsAdded: (patterns) =>
      exclusive(async () => {
        if (patterns.length === 0) return;
        const { attachedTabs } = await store.read();
        let changed = false;
        const next = attachedTabs.map((tab) => {
          if (!tab.blockedIframeOrigins?.length) return tab;
          const remaining = tab.blockedIframeOrigins.filter(
            (origin) => !patterns.some((pattern) => originMatchesPattern(origin, pattern)),
          );
          if (remaining.length === tab.blockedIframeOrigins.length) return tab;
          changed = true;
          return {
            ...tab,
            blockedIframeOrigins: remaining.length > 0 ? remaining : undefined,
          };
        });
        if (changed) await store.saveAttachedTabs(next);
        await announceGrantChange(patterns);

        for (const tab of next) {
          if (tab.activeTabGranted) continue;
          const live = await platform.tabs.get(tab.tabId).catch(() => null);
          const url = live?.url;
          if (live && url && patterns.some((pattern) => originMatchesPattern(url, pattern))) {
            await attach(describeTab(live));
          }
        }
      }),

    handleHostPermissionsRemoved: (patterns) =>
      exclusive(async () => {
        if (patterns.length === 0) return;
        onSiteAccessRemoved?.();
        const { attachedTabs, e2eeOnly } = await store.read();
        for (const tab of attachedTabs) {
          await reconcileOne(tab, e2eeOnly, "permission_removed");
        }
        await announceGrantChange(patterns);
      }),

    reconcileTab: (tabId, revokeReason) =>
      exclusive(async () => {
        const { attachedTabs, e2eeOnly } = await store.read();
        const target = attachedTabs.find((t) => t.tabId === tabId);
        if (!target) return null;
        return reconcileOne(target, e2eeOnly, revokeReason);
      }),

    waitForAccess: async (tabId, timeoutMs) => {
      // Reconcile and register the waiter atomically inside `exclusive` so no event can slip between.
      let waiterPromise: Promise<AccessWaitOutcome> | null = null;
      const immediate = await exclusive(async (): Promise<AccessWaitOutcome | null> => {
        const { attachedTabs, e2eeOnly } = await store.read();
        const target = attachedTabs.find((t) => t.tabId === tabId);
        if (!target) return { status: "not_found" };
        const reconciled = await reconcileOne(target, e2eeOnly);
        if (!reconciled) return { status: "gone", reason: "tab_closed" };
        if (reconciled.activeTabGranted) return { status: "granted", tab: reconciled };
        if (timeoutMs <= 0) return { status: "pending", tab: reconciled };

        waiterPromise = new Promise<AccessWaitOutcome>((resolve) => {
          const onEvent = (event: AccessWaitEvent) => {
            clearTimeout(timer);
            resolve(event);
          };
          const timer = setTimeout(() => {
            const set = accessWaiters.get(tabId);
            set?.delete(onEvent);
            if (set?.size === 0) accessWaiters.delete(tabId);
            resolve({ status: "pending", tab: reconciled });
          }, timeoutMs);
          let set = accessWaiters.get(tabId);
          if (!set) {
            set = new Set();
            accessWaiters.set(tabId, set);
          }
          set.add(onEvent);
        });
        return null;
      });
      return immediate ?? (await waiterPromise!);
    },

    stopTab: (tabId) =>
      exclusive(async (): Promise<StopOutcome> => {
        const { attachedTabs, browserPrefix } = await store.read();
        const shareId = formatTabShareId(browserPrefix ?? "0", tabId);
        if (!attachedTabs.some((t) => t.tabId === tabId)) {
          return {
            ok: false,
            error: {
              code: "TAB_NOT_FOUND",
              message: "No tab with this ID is shared any more. List the shared tabs to see what is left.",
            },
          };
        }
        if (sharesEveryTab) {
          await update(tabId, (t) => ({ ...t, activity: undefined, agent: undefined }));
          indicators.forget(tabId);
          await answerWithin(runtime.destroyOverlay(tabId), undefined);
          await indicators.refresh();
          return { ok: true, result: { type: "stopped", stoppedTabs: [shareId], unsharedTabs: [] } };
        }
        const { detached, stillAsking } = await detach([tabId], { clearOverlay: true, reason: "agent_stopped" });
        if (detached.length === 0) {
          return {
            ok: false,
            error: {
              code: "TAB_NOT_FOUND",
              message: "No tab with this ID is shared any more. List the shared tabs to see what is left.",
            },
          };
        }
        if (stillAsking.length > 0) {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message:
                "Stopped sharing this tab, but the browser did not confirm that it withdrew its own request " +
                "to the user for access. Ask the user to dismiss the request in the toolbar.",
            },
          };
        }
        return { ok: true, result: { type: "stopped", stoppedTabs: [shareId], unsharedTabs: [shareId] } };
      }),

    stopSite: (site) =>
      exclusive(async (): Promise<StopOutcome> => {
        const parsed = siteHostsFor(site);
        if (!parsed) {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: `"${site}" is not a single website. Name one like app.example.com or https://app.example.com.`,
            },
          };
        }
        const { host, hosts } = parsed;
        const { browserPrefix } = await store.read();
        const toShareId = (tabId: number) => formatTabShareId(browserPrefix ?? "0", tabId);
        const isOnSite = (tab: LocalAttachedTab) =>
          isOnHosts(tab.url, hosts) || isOnHosts(tab.pendingSiteAccess?.site, hosts);
        const matching = (await listLive()).filter(isOnSite);
        if (matching.length === 0) {
          return { ok: true, result: { type: "stopped", site: host, stoppedTabs: [], unsharedTabs: [] } };
        }
        const tabIds = matching.map((tab) => tab.tabId);
        if (sharesEveryTab) {
          for (const tabId of tabIds) {
            await update(tabId, (t) => ({ ...t, activity: undefined, agent: undefined }));
            indicators.forget(tabId);
          }
          await answerWithin(Promise.all(tabIds.map((tabId) => runtime.destroyOverlay(tabId))), []);
          await indicators.refresh();
          return {
            ok: true,
            result: { type: "stopped", site: host, stoppedTabs: tabIds.map(toShareId), unsharedTabs: [] },
          };
        }
        const { detached, stillAsking } = await detach(tabIds, { clearOverlay: true, reason: "agent_stopped" });
        if (stillAsking.length > 0) {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message:
                `Stopped sharing tabs on ${host}, but the browser did not confirm that it withdrew its own ` +
                "request to the user for access. Ask the user to dismiss the request in the toolbar.",
            },
          };
        }
        const shareIds = detached.map(toShareId);
        return {
          ok: true,
          result: { type: "stopped", site: host, stoppedTabs: shareIds, unsharedTabs: shareIds },
        };
      }),

    reconcileAll: (revokeReason) =>
      exclusive(async () => {
        const { attachedTabs, e2eeOnly } = await store.read();
        for (const tab of attachedTabs) {
          await reconcileOne(tab, e2eeOnly, revokeReason);
        }
      }),

    forgetClosed: () =>
      exclusive(async () => {
        const { attachedTabs, e2eeOnly } = await store.read();
        for (const tab of attachedTabs) {
          await reconcileOne(tab, e2eeOnly);
        }
      }),
  };
}
