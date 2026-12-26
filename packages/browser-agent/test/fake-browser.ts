/**
 * An in-memory `BrowserPlatform`: tabs with origins and load events, a scripted page runtime,
 * either sharing model, and either access model. `activeTab` mode mimics Chrome: a cross-origin navigation revokes access,
 * after which tab URLs are withheld and scripting throws.
 */
import type { CommandError } from "@loopin/protocol";
import type { AgentRequest, AgentResponse } from "../src/agent-api";
import type {
  BrowserPlatform,
  HostDistribution,
  KeyValueStorage,
  ScreenshotFormat,
  TabAccessModel,
  TabChangeInfo,
  TabSharingModel,
  TabInfo,
  ToolbarIndicatorState,
} from "../src/platform";

const NO_ACCESS_MESSAGE = "Cannot access contents of the page.";

export interface FakeTab {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  status: "loading" | "complete";
  /** Whether loopin may script the tab (always true under `permanent` access). */
  granted: boolean;
  runtimeVersion: number | null;
}

export type RuntimeBehavior = (tab: FakeTab, args: unknown[]) => unknown;

type UpdatedListener = (tabId: number, change: TabChangeInfo, tab: TabInfo) => void;

/** A host published where the backend's own update prompt applies (like the Chrome extension). */
export const STORE_DISTRIBUTION: HostDistribution = {
  productName: "Fake extension",
  shortProductName: "extension",
  updateUrl: "https://store.example.com/loopin",
  usesBackendUpgradePrompt: true,
};

function memoryStorage(data: Map<string, unknown>): KeyValueStorage {
  return {
    get: async (keys) =>
      Object.fromEntries(keys.filter((key) => data.has(key)).map((key) => [key, structuredClone(data.get(key))])),
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    remove: async (keys) => {
      for (const key of keys) data.delete(key);
    },
  };
}

export class FakeBrowser {
  readonly storageData = new Map<string, unknown>();
  readonly tabsById = new Map<number, FakeTab>();
  readonly runtimeCalls: Array<{ tabId: number; method: string; args: unknown[] }> = [];
  readonly injections: number[] = [];
  readonly toolbarRenders: Array<{ tabId: number | null; state: ToolbarIndicatorState | null }> = [];
  readonly createdTabs: string[] = [];
  readonly siteRequests = new Set<number>();
  readonly grantedOrigins = new Set<string>();
  /** Saved grants the browser refuses to remove, as Chrome does with those its policy or a manifest sets. */
  readonly fixedGrants = new Set<string>();
  /** What `tabs.sessionId()` answers; change it to simulate a browser restart. */
  sessionId = "session-1";
  readonly screenshots: Array<{ tabId: number; format: ScreenshotFormat; quality?: number }> = [];
  /** Tabs their window switched to, latest last. */
  readonly activations: number[] = [];
  /** Per-method page runtime overrides; unlisted methods answer `{ ok: true }`. */
  readonly runtime: Record<string, RuntimeBehavior> = {
    snapshot: (tab) => ({
      ok: true,
      result: { type: "snapshot", url: tab.url, title: tab.title, yaml: '- button "Go" [ref=e1]' },
    }),
  };

  private readonly updatedListeners = new Set<UpdatedListener>();
  private readonly removedListeners = new Set<(tabId: number) => void>();
  private readonly activatedListeners = new Set<(tabId: number) => void>();
  private readonly replacedListeners = new Set<(addedTabId: number, removedTabId: number) => void>();
  private requestHandler: ((request: AgentRequest) => Promise<AgentResponse>) | null = null;
  private readonly stopListeners = new Set<(tabId: number) => void>();
  private readonly hostPermissionsAddedListeners = new Set<(origins: string[]) => void>();
  private readonly hostPermissionsRemovedListeners = new Set<(origins: string[]) => void>();
  private readonly wakeListeners = new Set<() => void>();

  readonly tabAccess: TabAccessModel;
  readonly runtimeVersion: number;
  readonly platform: BrowserPlatform;

  readonly distribution: HostDistribution;
  readonly tabSharing: TabSharingModel;
  readonly hostAccount: boolean;
  /** What the host keeps in memory only; there for `hostAccount` browsers. */
  readonly sessionData = new Map<string, unknown>();

  constructor(
    tabAccess: TabAccessModel,
    runtimeVersion: number,
    options: {
      distribution?: HostDistribution;
      tabSharing?: TabSharingModel;
      hostAccount?: boolean;
    } = {},
  ) {
    this.tabAccess = tabAccess;
    this.runtimeVersion = runtimeVersion;
    this.distribution = options.distribution ?? STORE_DISTRIBUTION;
    this.tabSharing = options.tabSharing ?? "chosen";
    this.hostAccount = options.hostAccount ?? false;
    this.platform = this.createPlatform();
  }

  /** Switches the tab's window to it, as the user does by clicking it. */
  selectTab(tabId: number): void {
    this.requireTab(tabId);
    this.activations.push(tabId);
    for (const listener of this.activatedListeners) listener(tabId);
  }

  /** The tab the window shows: the open one it switched to last. */
  shownTab(windowId = 1): number | undefined {
    return this.activations.findLast((id) => this.tabsById.get(id)?.windowId === windowId);
  }

  /** Adds a tab that is already open and loaded, without announcing it. Its window shows it unless `background`. */
  openTab(tabId: number, url: string, title = "Page", { background = false } = {}): FakeTab {
    const tab: FakeTab = {
      tabId,
      windowId: 1,
      url,
      title,
      status: "complete",
      granted: true,
      runtimeVersion: null,
    };
    this.tabsById.set(tabId, tab);
    if (!background) this.selectTab(tabId);
    return tab;
  }

  /** Opens a tab the way a browser does: it reports loading `url`, then completion. */
  createTab(tabId: number, url: string, title = "New page", options?: { background: boolean }): FakeTab {
    const tab = this.openTab(tabId, url, title, options);
    tab.status = "loading";
    this.emitUpdated(tab, { status: "loading", url });
    setTimeout(() => {
      tab.status = "complete";
      this.emitUpdated(tab, { status: "complete", title });
    }, 5);
    return tab;
  }

  /** Starts loading `url`; completes after the current macrotask, as a real navigation would. */
  navigateTab(tabId: number, url: string, title = "Navigated page"): void {
    const tab = this.requireTab(tabId);
    const crossOrigin = new URL(url).origin !== new URL(tab.url).origin;
    tab.url = url;
    tab.status = "loading";
    tab.runtimeVersion = null;
    this.emitUpdated(tab, { status: "loading" });
    setTimeout(() => {
      if (crossOrigin && this.tabAccess === "activeTab") tab.granted = false;
      tab.title = title;
      tab.status = "complete";
      this.emitUpdated(tab, { status: "complete" });
    }, 5);
  }

  closeTab(tabId: number): void {
    this.tabsById.delete(tabId);
    for (const listener of this.removedListeners) listener(tabId);
  }

  replaceTab(removedTabId: number, addedTabId: number, options: { granted?: boolean } = {}): void {
    const old = this.tabsById.get(removedTabId);
    this.tabsById.delete(removedTabId);
    if (old) {
      this.tabsById.set(addedTabId, {
        ...old,
        tabId: addedTabId,
        granted: options.granted ?? (this.tabAccess === "permanent"),
        runtimeVersion: null,
      });
    }
    for (const listener of this.replacedListeners) listener(addedTabId, removedTabId);
  }

  emitHostPermissionsAdded(origins: string[]): void {
    for (const listener of this.hostPermissionsAddedListeners) listener(origins);
  }

  emitHostPermissionsRemoved(origins: string[]): void {
    for (const listener of this.hostPermissionsRemovedListeners) listener(origins);
  }

  emitWake(): void {
    for (const listener of this.wakeListeners) listener();
  }

  pressStop(tabId: number): void {
    for (const listener of this.stopListeners) listener(tabId);
  }

  request(request: AgentRequest): Promise<AgentResponse> {
    if (!this.requestHandler) throw new Error("No agent is listening");
    return this.requestHandler(request);
  }

  callsTo(method: string): Array<{ tabId: number; args: unknown[] }> {
    return this.runtimeCalls.filter((c) => c.method === method);
  }

  lastRender(tabId: number | null): ToolbarIndicatorState | null | undefined {
    return this.toolbarRenders.filter((r) => r.tabId === tabId).at(-1)?.state;
  }

  private requireTab(tabId: number): FakeTab {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return tab;
  }

  private scriptableTab(tabId: number): FakeTab {
    const tab = this.requireTab(tabId);
    if (!tab.granted) throw new Error(NO_ACCESS_MESSAGE);
    return tab;
  }

  private info(tab: FakeTab): TabInfo {
    const visible = tab.granted;
    return {
      tabId: tab.tabId,
      windowId: tab.windowId,
      url: visible ? tab.url : undefined,
      title: visible ? tab.title : undefined,
      status: tab.status,
      active: this.shownTab(tab.windowId) === tab.tabId,
    };
  }

  emitUpdated(tab: FakeTab, change: TabChangeInfo): void {
    for (const listener of this.updatedListeners) listener(tab.tabId, change, this.info(tab));
  }

  /** Emits an arbitrary update, e.g. a completed load the host reports without a URL. */
  emitRawUpdate(tabId: number, change: TabChangeInfo, tab: TabInfo): void {
    for (const listener of this.updatedListeners) listener(tabId, change, tab);
  }

  private createPlatform(): BrowserPlatform {
    return {
      browserName: "FakeBrowser",
      distribution: this.distribution,
      tabAccess: this.tabAccess,
      tabSharing: this.tabSharing,
      ...(this.hostAccount ? { hostAccount: true, sessionStorage: memoryStorage(this.sessionData) } : {}),
      storage: memoryStorage(this.storageData),
      tabs: {
        sessionId: async () => this.sessionId,
        grantedOrigins: async () => [...this.grantedOrigins].map((origin) => `${origin}/*`),
        removeGrantedOrigins: async (patterns) => {
          const origins = patterns.map((pattern) => pattern.replace(/\/\*$/, ""));
          if (origins.some((origin) => this.fixedGrants.has(origin))) throw new Error("You cannot remove required permissions.");
          for (const origin of origins) this.grantedOrigins.delete(origin);
          this.emitHostPermissionsRemoved([...patterns]);
        },
        list: async () => [...this.tabsById.values()].map((tab) => this.info(tab)),
        get: async (tabId) => this.info(this.requireTab(tabId)),
        create: async (url, options) => {
          this.createdTabs.push(url);
          const tab = this.createTab(Math.max(0, ...this.tabsById.keys()) + 1, url, undefined, options);
          tab.granted = this.tabAccess === "permanent" || this.grantedOrigins.has(new URL(url).origin);
          return this.info(tab);
        },
        requestSiteAccess: async (id) => { this.siteRequests.add(id); },
        cancelSiteAccessRequest: async (id) => { this.siteRequests.delete(id); },
        navigate: async (tabId, url) => this.navigateTab(tabId, url),
        close: async (tabId) => {
          this.requireTab(tabId);
          this.closeTab(tabId);
        },
        onUpdated: (listener) => {
          this.updatedListeners.add(listener);
          return () => this.updatedListeners.delete(listener);
        },
        onRemoved: (listener) => {
          this.removedListeners.add(listener);
          return () => this.removedListeners.delete(listener);
        },
        onActivated: (listener) => {
          this.activatedListeners.add(listener);
          return () => this.activatedListeners.delete(listener);
        },
        onReplaced: (listener) => {
          this.replacedListeners.add(listener);
          return () => this.replacedListeners.delete(listener);
        },
      },
      scripting: {
        ensureRuntime: async (tabId, version) => {
          const tab = this.scriptableTab(tabId);
          if (tab.runtimeVersion === version) return;
          tab.runtimeVersion = this.runtimeVersion;
          this.injections.push(tabId);
        },
        callRuntime: async (tabId, method, args, whenMissing) => {
          const tab = this.scriptableTab(tabId);
          if (tab.runtimeVersion === null) {
            return whenMissing === "skip"
              ? undefined
              : { ok: false, error: { code: "EXECUTION_FAILED", message: "runtime missing" } };
          }
          this.runtimeCalls.push({ tabId, method, args });
          return this.runtime[method]?.(tab, args) ?? { ok: true };
        },
      },
      toolbar: {
        render: async (tabId, state) => {
          if (tabId !== null) this.requireTab(tabId);
          this.toolbarRenders.push({ tabId, state });
        },
      },
      channel: {
        onRequest: (handler) => {
          this.requestHandler = handler;
          return () => {
            this.requestHandler = null;
          };
        },
        // Like the hosts: only `"chosen"` hosts have a Stop button to report.
        ...(this.tabSharing === "chosen" && {
          onStopRequested: (listener: (tabId: number) => void) => {
            this.stopListeners.add(listener);
            return () => this.stopListeners.delete(listener);
          },
        }),
        onHostPermissionsAdded: (listener: (origins: string[]) => void) => {
          this.hostPermissionsAddedListeners.add(listener);
          return () => this.hostPermissionsAddedListeners.delete(listener);
        },
        onHostPermissionsRemoved: (listener: (origins: string[]) => void) => {
          this.hostPermissionsRemovedListeners.add(listener);
          return () => this.hostPermissionsRemovedListeners.delete(listener);
        },
        onWake: (listener: () => void) => {
          this.wakeListeners.add(listener);
          return () => this.wakeListeners.delete(listener);
        },
      },
      captureStage: {
        isShown: async (tabId) => this.info(this.requireTab(tabId)).active,
        show: async (tabId) => {
          const { windowId } = this.requireTab(tabId);
          const previous = this.shownTab(windowId);
          this.selectTab(tabId);
          return async () => {
            if (previous !== undefined && this.shownTab(windowId) === tabId) this.selectTab(previous);
          };
        },
      },
      captureScreenshot: async (tabId, format, quality) => {
        if (!this.info(this.scriptableTab(tabId)).active) throw new Error("Tab is not shown");
        this.screenshots.push({ tabId, format, quality });
        return "AQID";
      },
      classifyError: (err): CommandError => {
        const message = err instanceof Error ? err.message : String(err);
        if (message === NO_ACCESS_MESSAGE) return { code: "ACTIVE_TAB_REQUIRED", message };
        if (message.startsWith("No tab with id")) return { code: "TAB_NOT_FOUND", message };
        return { code: "EXECUTION_FAILED", message };
      },
      isTransientNavigationError: () => false,
    };
  }
}
