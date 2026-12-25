/** The loopin agent's `BrowserPlatform` on Chrome MV3: `activeTab` + `scripting` + `storage`. */
import {
  invokePageRuntime,
  isPageRuntimeCurrent,
  STOP_EVENT_NAME,
  type AgentRequest,
  type AgentResponse,
  type BrowserPlatform,
  type BrowsishHandoffProgress,
  type BrowsishWebAuthResult,
  type DelegatedSession,
  type HostDistribution,
  type PageScripting,
  type TabDescriptor,
  type ToolbarIndicator,
} from "@loopin/browser-agent";
import {
  EXTENSION_STORE_URL,
  LocalBridgeInitResponseSchema,
  NATIVE_HOST_NAME,
} from "@loopin/protocol";
import { evaluateSnapshot } from "./evaluation/host";
import { detectBrowserName } from "./browser-name";
import { classifyChromeError, isTransientNavigationError } from "./chrome-errors";
import {
  BROWSISH_AUTH_HANDOFF_MESSAGE,
  BROWSISH_HANDOFF_PROGRESS_MESSAGE,
} from "./chrome-messages";
import { toTabChange, toTabInfo } from "./chrome-tabs";
import { captureChromeTabSession, claimPendingBrowsishHandoff } from "./session-export";
import { applyToolbarIcon } from "./toolbar-icon";

/** What the stop bridge sends from a tab's isolated world when the user presses Stop. */
const STOP_MESSAGE_TYPE = "tab_detach_self";
/** Periodic MV3 alarm that wakes a suspended service worker to reconcile tabs & reconnect. */
const KEEPALIVE_ALARM_NAME = "loopin_keepalive";
const KEEPALIVE_PERIOD_MINUTES = 1;
const SWITCHED_AWAY_MESSAGE = "Target tab switched away before screenshot completed. Retry the screenshot.";

/** Runs in the tab's isolated world, so the page cannot fake a Stop. Must stay self-contained. */
function installStopBridgeInPage(eventName: string, messageType: string): void {
  const w = window as Window & { __loopinStopBridgeInstalled?: boolean };
  if (w.__loopinStopBridgeInstalled) return;
  w.__loopinStopBridgeInstalled = true;
  window.addEventListener(eventName, () => {
    try {
      void chrome.runtime.sendMessage({ type: messageType });
    } catch {
      // Extension may have been reloaded
    }
  });
}

// Native hosts can run "evaluate" in their page runtime. Never put function
// source on Chrome's scripting channel, including when an older runtime is present.
function requirePackagedAction(method: string) {
  if (method === "evaluate") throw new Error("Chrome evaluation requires the sandbox.");
}

function createChromeScripting(installStopBridge: boolean): PageScripting {
  return {
    async ensureRuntime(tabId, version) {
      const [check] = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: isPageRuntimeCurrent,
        args: [version],
      });
      if (check?.result !== true) {
        await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["page-runtime.js"] });
      }
      if (installStopBridge) {
        // activeTab cannot register content scripts, so the Stop listener goes in with the runtime,
        // once per document (it is idempotent).
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "ISOLATED",
          func: installStopBridgeInPage,
          args: [STOP_EVENT_NAME, STOP_MESSAGE_TYPE],
        });
      }
    },

    async ensureAllFrames(tabId, version) {
      const checks = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: isPageRuntimeCurrent,
        args: [version],
      });
      const frameIds: number[] = [];
      const staleFrameIds: number[] = [];
      for (const entry of checks) {
        if (typeof entry.frameId !== "number") continue;
        if (!frameIds.includes(entry.frameId)) frameIds.push(entry.frameId);
        if (entry.result !== true && !staleFrameIds.includes(entry.frameId)) {
          staleFrameIds.push(entry.frameId);
        }
      }
      if (staleFrameIds.length > 0) {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: staleFrameIds },
          world: "MAIN",
          files: ["page-runtime.js"],
        });
      }
      if (installStopBridge) {
        // Stop overlay only lives on the top frame (frame 0).
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: "ISOLATED",
          func: installStopBridgeInPage,
          args: [STOP_EVENT_NAME, STOP_MESSAGE_TYPE],
        });
      }
      frameIds.sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : a - b));
      return frameIds.length > 0 ? frameIds : [0];
    },

    async callRuntime(tabId, method, args, whenMissing, frameId) {
      requirePackagedAction(method);
      const [res] = await chrome.scripting.executeScript({
        target: frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId },
        world: "MAIN",
        func: invokePageRuntime,
        args: [method, args, whenMissing],
      });
      return res?.result;
    },

    async callAllFramesIfPresent(tabId, method, args) {
      requirePackagedAction(method);
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: invokePageRuntime,
        args: [method, args, "skip"],
      });
      return results
        .filter((entry): entry is chrome.scripting.InjectionResult<unknown> & { frameId: number } =>
          typeof entry.frameId === "number",
        )
        .map((entry) => ({ frameId: entry.frameId, result: entry.result }));
    },
  };
}

async function setBadgeTextColorSafe(tabId: number | undefined, color: string): Promise<void> {
  if (typeof chrome.action.setBadgeTextColor !== "function") return;
  try {
    await chrome.action.setBadgeTextColor(tabId !== undefined ? { tabId, color } : { color });
  } catch {
    // Ignore unsupported or closed tab
  }
}

const chromeToolbar: ToolbarIndicator = {
  async render(tabIdOrNull, state) {
    const tabId = tabIdOrNull ?? undefined;
    const scope = tabId !== undefined ? { tabId } : {};
    if (!state) {
      await chrome.action.setBadgeText({ ...scope, text: "" });
      await chrome.action.setTitle({
        ...scope,
        title: chrome.runtime.getManifest().action?.default_title ?? "loopin",
      });
      await applyToolbarIcon(tabId, null, 0);
      return;
    }
    await chrome.action.setBadgeText({ ...scope, text: state.badgeText });
    await chrome.action.setBadgeBackgroundColor({ ...scope, color: state.badgeColor });
    await setBadgeTextColorSafe(tabId, "#ffffff");
    await chrome.action.setTitle({ ...scope, title: state.title });
    await applyToolbarIcon(tabId, state.dot, state.pulsePhase);
  },
};

type RuntimeMessage =
  | AgentRequest
  | { type: typeof STOP_MESSAGE_TYPE }
  | { type: typeof BROWSISH_HANDOFF_PROGRESS_MESSAGE; progress: BrowsishHandoffProgress };

/** `chrome.storage.session` lives until the browser quits, when Chrome reissues tab IDs. */
const BROWSER_SESSION_KEY = "loopin_browser_session";

async function browserSessionId(): Promise<string> {
  const stored = (await chrome.storage.session.get(BROWSER_SESSION_KEY))[BROWSER_SESSION_KEY];
  if (typeof stored === "string") return stored;
  const created = crypto.randomUUID();
  await chrome.storage.session.set({ [BROWSER_SESSION_KEY]: created });
  return created;
}

/** Published on the Chrome Web Store, whose listing the backend's update prompt links to. */
export const CHROME_WEB_STORE_DISTRIBUTION: HostDistribution = {
  productName: "Chrome extension",
  shortProductName: "extension",
  updateUrl: EXTENSION_STORE_URL,
  usesBackendUpgradePrompt: true,
};

/** Pre-installed inside Browsish's cloud Chromium container. */
export const BROWSISH_EMBEDDED_DISTRIBUTION: HostDistribution = {
  productName: "Browsish",
  shortProductName: "Browsish",
  updateUrl: "https://browsish.semistrict.com",
  usesBackendUpgradePrompt: false,
};

export const DEFAULT_BROWSISH_EXTERNAL_AUTH_URL = "http://127.0.0.1:4748/loopin-auth";

export interface ChromePlatformOptions {
  /** Built for and loaded inside Browsish's cloud Chromium container. */
  embeddedBrowsish?: boolean;
  /** Local container endpoint serving the user's delegated Loopin Bouncer token. */
  externalAuthUrl?: string;
}

function createBrowsishExternalAuth(
  authUrl: string,
): NonNullable<BrowserPlatform["externalAuth"]> {
  return {
    async fetchSession(): Promise<DelegatedSession | null> {
      try {
        const response = await fetch(authUrl, { cache: "no-store" });
        if (!response.ok || response.status === 204) return null;
        const body = (await response.json()) as {
          user?: unknown;
          accessToken?: unknown;
          expiresAt?: unknown;
        };
        if (
          !body ||
          typeof body.accessToken !== "string" ||
          !body.accessToken ||
          typeof body.expiresAt !== "number" ||
          body.expiresAt <= Date.now() + 5_000 ||
          !body.user ||
          typeof body.user !== "object"
        ) {
          return null;
        }
        const rawUser = body.user as Record<string, unknown>;
        const sub =
          typeof rawUser.sub === "string"
            ? rawUser.sub
            : typeof rawUser.id === "string"
              ? rawUser.id
              : "";
        if (!sub) return null;
        const roles = Array.isArray(rawUser.roles)
          ? rawUser.roles.filter((r): r is string => typeof r === "string")
          : ["member"];
        const permissions = Array.isArray(rawUser.permissions)
          ? rawUser.permissions.filter((p): p is string => typeof p === "string")
          : [];
        const appRole = rawUser.appRole === "admin" ? "admin" : "member";
        return {
          kind: "delegated",
          user: {
            sub,
            ...(typeof rawUser.email === "string" ? { email: rawUser.email } : {}),
            ...(typeof rawUser.name === "string" ? { name: rawUser.name } : {}),
            ...(typeof rawUser.avatarUrl === "string" ? { avatarUrl: rawUser.avatarUrl } : {}),
            role: typeof rawUser.role === "string" ? rawUser.role : "member",
            roles,
            permissions,
            appRole,
            isAdmin: rawUser.isAdmin === true || appRole === "admin",
            waitlisted: rawUser.waitlisted === true,
            act: null,
          },
          accessToken: body.accessToken,
          expiresAt: body.expiresAt,
        };
      } catch {
        return null;
      }
    },
  };
}

function storageArea(area: chrome.storage.StorageArea): BrowserPlatform["storage"] {
  return {
    get: (keys) => area.get([...keys]),
    set: (items) => area.set(items),
    remove: (keys) => area.remove([...keys]),
  };
}

/** How long a tab may take to close before it counts as held open by its page. */
const TAB_CLOSE_TIMEOUT_MS = 3_000;

/** Chrome settles `tabs.remove` once the tab is gone, so a page's "Leave site?" dialog holds it up. */
async function closeChromeTab(tabId: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heldOpen = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("The tab did not close. Its page may be asking the user to confirm leaving.")),
      TAB_CLOSE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([chrome.tabs.remove(tabId), heldOpen]);
  } finally {
    clearTimeout(timer);
  }
}

export function createChromePlatform(options: ChromePlatformOptions = {}): BrowserPlatform {
  const embeddedBrowsish = options.embeddedBrowsish === true;
  const externalAuthUrl = options.externalAuthUrl ?? DEFAULT_BROWSISH_EXTERNAL_AUTH_URL;
  const chromeScripting = createChromeScripting(!embeddedBrowsish);

  return {
    browserName: embeddedBrowsish ? "Browsish" : detectBrowserName(),
    distribution: embeddedBrowsish
      ? BROWSISH_EMBEDDED_DISTRIBUTION
      : CHROME_WEB_STORE_DISTRIBUTION,
    tabAccess: embeddedBrowsish ? "permanent" : "activeTab",
    tabSharing: embeddedBrowsish ? "everyTab" : "chosen",
    evaluateSnapshot,
    ...(embeddedBrowsish ? { externalAuth: createBrowsishExternalAuth(externalAuthUrl) } : {}),

    storage: storageArea(chrome.storage.local),
    sessionStorage: storageArea(chrome.storage.session),

    tabs: {
      sessionId: browserSessionId,
      grantedOrigins: async () => (await chrome.permissions.getAll()).origins ?? [],
      ...(embeddedBrowsish
        ? {}
        : {
            async removeGrantedOrigins(patterns: readonly string[]) {
              await chrome.permissions.remove({ origins: [...patterns] });
            },
          }),
      async list() {
        const tabs = await chrome.tabs.query({});
        return tabs.flatMap((tab) => (tab.id === undefined || tab.incognito ? [] : [toTabInfo({ ...tab, id: tab.id })]));
      },
      async get(tabId) {
        const tab = await chrome.tabs.get(tabId);
        return toTabInfo({ ...tab, id: tabId });
      },
      async create(url, createOptions) {
        const background = createOptions?.background === true;
        const tab = await chrome.tabs.create({ url, active: !background });
        if (tab.id === undefined) throw new Error("Chrome did not return a new tab ID.");
        // Memory Saver would otherwise unload the page while the agent works in it unseen.
        if (background) await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
        return toTabInfo({ ...tab, id: tab.id });
      },
      ...(embeddedBrowsish
        ? {}
        : {
            // Chrome scopes this to the committed top origin and clears it on cross-origin navigation.
            async requestSiteAccess(tabId: number) {
              await chrome.permissions.addHostAccessRequest({ tabId });
            },
            async showSiteAccessPopup(tabId: number) {
              const tab = await chrome.tabs.get(tabId);
              if (tab.active && !tab.url) await chrome.action.openPopup({ windowId: tab.windowId });
            },
            async cancelSiteAccessRequest(tabId: number) {
              try {
                await chrome.permissions.removeHostAccessRequest({ tabId });
              } catch (err) {
                if (!(err instanceof Error && err.message.includes("doesn't exist"))) throw err;
              }
            },
          }),
      async navigate(tabId, url) {
        await chrome.tabs.update(tabId, { url });
      },
      close: closeChromeTab,
      onUpdated(listener) {
        const onUpdated = (tabId: number, change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) =>
          listener(tabId, toTabChange(change), toTabInfo({ ...tab, id: tabId }));
        chrome.tabs.onUpdated.addListener(onUpdated);
        return () => chrome.tabs.onUpdated.removeListener(onUpdated);
      },
      onRemoved(listener) {
        const onRemoved = (tabId: number) => listener(tabId);
        chrome.tabs.onRemoved.addListener(onRemoved);
        return () => chrome.tabs.onRemoved.removeListener(onRemoved);
      },
      onActivated(listener) {
        const onActivated = ({ tabId }: { tabId: number }) => listener(tabId);
        chrome.tabs.onActivated.addListener(onActivated);
        return () => chrome.tabs.onActivated.removeListener(onActivated);
      },
      onReplaced(listener) {
        if (!chrome.tabs.onReplaced) return () => undefined;
        const onReplaced = (addedTabId: number, removedTabId: number) => listener(addedTabId, removedTabId);
        chrome.tabs.onReplaced.addListener(onReplaced);
        return () => chrome.tabs.onReplaced.removeListener(onReplaced);
      },
    },

    scripting: chromeScripting,
    toolbar: chromeToolbar,

    localRelay: {
      async ensureReady(request) {
        if (typeof chrome.runtime?.sendNativeMessage !== "function") return null;
        try {
          const granted = await chrome.permissions.contains({ permissions: ["nativeMessaging"] });
          if (!granted) return null;
          const raw = (await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
            type: "ensure_relay",
            request,
          })) as { ok?: unknown; data?: unknown } | undefined;
          if (!raw || raw.ok !== true) return null;
          const parsed = LocalBridgeInitResponseSchema.safeParse(raw.data);
          return parsed.success ? parsed.data : null;
        } catch {
          return null;
        }
      },
    },

    channel: {
      onRequest(handler) {
        const onMessage = (
          message: RuntimeMessage,
          _sender: chrome.runtime.MessageSender,
          sendResponse: (response: AgentResponse) => void,
        ) => {
          if (
            message.type === STOP_MESSAGE_TYPE ||
            message.type === BROWSISH_HANDOFF_PROGRESS_MESSAGE
          ) {
            return false;
          }
          void handler(message).then(sendResponse);
          return true;
        };
        chrome.runtime.onMessage.addListener(onMessage);
        return () => chrome.runtime.onMessage.removeListener(onMessage);
      },
      ...(embeddedBrowsish
        ? {}
        : {
            onBrowsishAuthRequest(
              handler: (origin: string) => Promise<BrowsishWebAuthResult>,
            ) {
              if (!chrome.runtime?.onMessageExternal) return () => undefined;
              const onExternal = (
                message: unknown,
                sender: chrome.runtime.MessageSender,
                sendResponse: (response: BrowsishWebAuthResult) => void,
              ) => {
                if (
                  !message ||
                  typeof message !== "object" ||
                  (message as { type?: unknown }).type !== BROWSISH_AUTH_HANDOFF_MESSAGE
                ) {
                  return false;
                }
                if (sender.tab?.incognito) {
                  sendResponse({ ok: false, reason: "not_signed_in" });
                  return false;
                }
                if (sender.frameId !== undefined && sender.frameId !== 0) {
                  sendResponse({ ok: false, reason: "origin_mismatch" });
                  return false;
                }
                let senderOrigin: string | null = null;
                if (typeof sender.origin === "string" && sender.origin && sender.origin !== "null") {
                  senderOrigin = sender.origin;
                } else if (typeof sender.url === "string") {
                  try {
                    const parsed = new URL(sender.url).origin;
                    senderOrigin = parsed === "null" ? null : parsed;
                  } catch {
                    senderOrigin = null;
                  }
                }
                if (!senderOrigin) {
                  sendResponse({ ok: false, reason: "origin_mismatch" });
                  return false;
                }
                void handler(senderOrigin).then(
                  (result) => sendResponse(result),
                  () => sendResponse({ ok: false, reason: "error" }),
                );
                return true;
              };
              chrome.runtime.onMessageExternal.addListener(onExternal);
              return () => chrome.runtime.onMessageExternal.removeListener(onExternal);
            },
            onStopRequested(listener: (tabId: number) => void) {
              const onMessage = (
                message: RuntimeMessage,
                sender: chrome.runtime.MessageSender,
                sendResponse: (response: { ok: true }) => void,
              ) => {
                if (message.type !== STOP_MESSAGE_TYPE) return false;
                if (sender.tab?.id !== undefined) listener(sender.tab.id);
                sendResponse({ ok: true });
                return false;
              };
              chrome.runtime.onMessage.addListener(onMessage);
              return () => chrome.runtime.onMessage.removeListener(onMessage);
            },
            onBrowsishHandoffReady(listener: (tab: TabDescriptor, handoffId: string) => void) {
              if (!chrome.permissions?.onAdded) return () => undefined;
              const onAdded = () => {
                void claimPendingBrowsishHandoff({ requireGranted: true }).then((pending) => {
                  if (pending) listener(pending.tab, pending.handoffId);
                });
              };
              chrome.permissions.onAdded.addListener(onAdded);
              return () => chrome.permissions.onAdded.removeListener(onAdded);
            },
          }),
      onHostPermissionsAdded(listener) {
        if (!chrome.permissions?.onAdded) return () => undefined;
        const onAdded = (permissions: chrome.permissions.Permissions) => {
          if (permissions.origins && permissions.origins.length > 0) {
            listener(permissions.origins);
          }
        };
        chrome.permissions.onAdded.addListener(onAdded);
        return () => chrome.permissions.onAdded.removeListener(onAdded);
      },
      onHostPermissionsRemoved(listener) {
        if (!chrome.permissions?.onRemoved) return () => undefined;
        const onRemoved = (permissions: chrome.permissions.Permissions) => {
          if (permissions.origins && permissions.origins.length > 0) {
            listener(permissions.origins);
          }
        };
        chrome.permissions.onRemoved.addListener(onRemoved);
        return () => chrome.permissions.onRemoved.removeListener(onRemoved);
      },
      onWake(listener) {
        const cleanups: Array<() => void> = [];
        if (chrome.runtime?.onStartup) {
          const onStartup = () => listener();
          chrome.runtime.onStartup.addListener(onStartup);
          cleanups.push(() => chrome.runtime.onStartup.removeListener(onStartup));
        }
        if (chrome.runtime?.onInstalled) {
          const onInstalled = () => listener();
          chrome.runtime.onInstalled.addListener(onInstalled);
          cleanups.push(() => chrome.runtime.onInstalled.removeListener(onInstalled));
        }
        if (chrome.alarms?.onAlarm) {
          const onAlarm = (alarm: chrome.alarms.Alarm) => {
            if (alarm.name === KEEPALIVE_ALARM_NAME) listener();
          };
          chrome.alarms.onAlarm.addListener(onAlarm);
          cleanups.push(() => chrome.alarms.onAlarm.removeListener(onAlarm));
          try {
            void chrome.alarms.create(KEEPALIVE_ALARM_NAME, {
              periodInMinutes: KEEPALIVE_PERIOD_MINUTES,
            });
          } catch {
            // Ignore when alarms API is stubbed or unavailable
          }
        }
        return () => {
          for (const cleanup of cleanups) cleanup();
        };
      },
    },

    captureStage: {
      isShown: async (tabId) => (await chrome.tabs.get(tabId)).active,
      async show(tabId, signal) {
        const { windowId } = await chrome.tabs.get(tabId);
        const [previous] = await chrome.tabs.query({ active: true, windowId });
        signal?.throwIfAborted();
        await chrome.tabs.update(tabId, { active: true });
        return async () => {
          const shown = await chrome.tabs.get(tabId).catch(() => null);
          if (!shown?.active || previous?.id === undefined) return;
          // The user may have closed the tab they were on.
          await chrome.tabs.update(previous.id, { active: true }).catch(() => undefined);
        };
      },
    },

    async captureScreenshot(tabId, format, quality, signal) {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) throw new Error(SWITCHED_AWAY_MESSAGE);
      signal?.throwIfAborted();
      let dataUrl: string;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(
          tab.windowId,
          format === "png" ? { format } : { format, quality },
        );
      } catch (err) {
        const latest = await chrome.tabs.get(tabId).catch(() => null);
        if (latest && !latest.active) {
          throw new Error(SWITCHED_AWAY_MESSAGE);
        }
        throw err;
      }
      const commaIdx = dataUrl.indexOf(",");
      return commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    },

    ...(embeddedBrowsish
      ? {}
      : {
          captureTabSession: (tab: TabDescriptor) =>
            captureChromeTabSession(tab),

          async openBrowsishHandoffTab(
            handoffId: string,
            sourceTab?: TabDescriptor,
          ) {
            const url = chrome.runtime.getURL(`handoff.html?id=${encodeURIComponent(handoffId)}`);
            let index: number | undefined;
            let windowId = sourceTab?.windowId;
            if (sourceTab) {
              try {
                const live = await chrome.tabs.get(sourceTab.tabId);
                index = typeof live.index === "number" ? live.index + 1 : undefined;
                windowId = live.windowId;
              } catch {
                // Source tab metadata unavailable; open at default position
              }
            }
            const created = await chrome.tabs.create({
              url,
              active: true,
              ...(windowId !== undefined ? { windowId } : {}),
              ...(index !== undefined ? { index } : {}),
            });
            if (created?.id === undefined) return null;
            return { tabId: created.id, windowId: created.windowId };
          },

          notifyBrowsishHandoffProgress(progress: BrowsishHandoffProgress) {
            try {
              void chrome.runtime
                .sendMessage({ type: BROWSISH_HANDOFF_PROGRESS_MESSAGE, progress })
                .catch(() => undefined);
            } catch {
              // Ignore when no extension page is listening
            }
          },
        }),

    classifyError: classifyChromeError,
    isTransientNavigationError,
  };
}
