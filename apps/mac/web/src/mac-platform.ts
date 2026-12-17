/** The loopin agent's `BrowserPlatform` in the Mac browser, over the native bridge. */
import {
  createEvaluatePageScripting,
  type AgentRequest,
  type BrowserPlatform,
  type HostDistribution,
} from "@loopin/browser-agent";
import type { HostBridge, JSONValue, LoopinCore } from "./host-bridge";
import { classifyMacError, isTransientMacNavigationError } from "./mac-errors";
import { toTabInfo } from "./tab-info";

/** The name this browser goes by with the backend, Bouncer and CLIs. */
export const MAC_BROWSER_NAME = "Loopin";

/**
 * Built from this repository; there is no update channel to link. The backend's update prompt
 * names the Chrome extension and links its store listing, so the agent words its own.
 */
export const MAC_DISTRIBUTION: HostDistribution = {
  productName: "Mac app",
  shortProductName: "app",
  updateUrl: null,
  usesBackendUpgradePrompt: false,
};

/** Values as `chrome.storage` would store them: JSON, with `undefined` members dropped. */
const toJSON = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value)) as JSONValue;

export interface MacPlatformOptions {
  bridge: HostBridge;
  /** Where the app looks for `__loopinCore` (the agent page's `window`). */
  coreSlot: { __loopinCore?: LoopinCore };
  /** Source of the built `page-runtime.js`. */
  loadPageRuntime(): Promise<string>;
}

export function createMacPlatform({ bridge, coreSlot, loadPageRuntime }: MacPlatformOptions): BrowserPlatform {
  const { call, on } = bridge;

  let runtimeSource: Promise<string> | null = null;
  const pageRuntime = (): Promise<string> => {
    runtimeSource ??= loadPageRuntime().catch((err: unknown) => {
      runtimeSource = null;
      throw err;
    });
    return runtimeSource;
  };

  return {
    browserName: MAC_BROWSER_NAME,
    distribution: MAC_DISTRIBUTION,
    tabAccess: "permanent",
    tabSharing: "everyTab",

    storage: {
      get: (keys) => call("storage.get", { keys: [...keys] }),
      async set(items) {
        await call("storage.set", { items: toJSON(items) as { [key: string]: JSONValue } });
      },
      async remove(keys) {
        await call("storage.remove", { keys: [...keys] });
      },
    },

    tabs: {
      sessionId: () => call("tabs.sessionId"),
      list: async () => (await call("tabs.list")).map(toTabInfo),
      get: async (tabId) => toTabInfo(await call("tabs.get", { tabId })),
      async create(url, options) {
        return toTabInfo(await call("tabs.create", options?.background ? { url, active: false } : { url }));
      },
      async navigate(tabId, url) {
        await call("tabs.navigate", { tabId, url });
      },
      onUpdated: (listener) =>
        on("tabs.updated", ({ tabId, changeInfo, tab }) => listener(tabId, changeInfo, toTabInfo(tab))),
      onRemoved: (listener) => on("tabs.removed", ({ tabId }) => listener(tabId)),
    },

    scripting: createEvaluatePageScripting({
      evaluate: (tabId, body, args, frameId) =>
        call("tabs.evaluate", {
          tabId,
          body,
          args: toJSON(args) as never,
          ...(frameId !== undefined ? { frameId } : {}),
        }),
      listFrames: (tabId) => call("tabs.frames", { tabId }),
      runtimeSource: pageRuntime,
    }),

    toolbar: {
      async render(tabId, state) {
        await call("indicator.set", {
          tabId,
          state: state && {
            ...(state.agent && { agent: state.agent }),
            dot: state.dot?.color ?? null,
            badgeText: state.badgeText,
            badgeColor: state.badgeColor,
            title: state.title,
            pulsePhase: state.pulsePhase,
          },
        });
      },
    },

    channel: {
      onRequest(handler) {
        // The bridge carries untyped JSON; the popup sends `AgentRequest`s and reads `AgentResponse`s.
        const core: LoopinCore = {
          handleRequest: async (request) => toJSON(await handler(request as unknown as AgentRequest)),
        };
        coreSlot.__loopinCore = core;
        return () => {
          if (coreSlot.__loopinCore === core) delete coreSlot.__loopinCore;
        };
      },
      // Every tab is shared (`tabSharing`), so the page overlay has no Stop button to report.
    },

    async captureScreenshot(tabId, format, quality) {
      const { base64 } = await call("tabs.screenshot", format === "jpeg" ? { tabId, format, quality } : { tabId, format });
      return base64;
    },

    classifyError: classifyMacError,
    isTransientNavigationError: isTransientMacNavigationError,
  };
}
