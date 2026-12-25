import {
  createEvaluatePageScripting,
  type AgentRequest,
  type AgentResponse,
  type BrowserPlatform,
  type HostDistribution,
  type KeyValueStorage,
  type LocalRelayHost,
  type PendingDeviceLogin,
} from "@loopin/browser-agent";
import { classifyDesktopError, isTransientDesktopNavigationError } from "./desktop-errors";
import type { HostBridgeLike, JSONValue } from "./host-client";

export const DESKTOP_BROWSER_NAME = "Loopin";

export const DESKTOP_DISTRIBUTION: HostDistribution = {
  productName: "Loopin browser",
  shortProductName: "CLI",
  updateUrl: null,
  usesBackendUpgradePrompt: false,
};

const toJSON = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value)) as JSONValue;

export interface DesktopPlatformOptions {
  bridge: HostBridgeLike;
  storage: KeyValueStorage;
  loadPageRuntime(): Promise<string>;
  /** Opens auth/external URLs in the user's real OS default browser (never inside Loopin Browser). */
  openExternalUrl?(url: string): Promise<void> | void;
  /** Automatically starts device login on startup when not signed in. */
  autoLoginOnStart?: boolean;
  /** Called whenever a device login begins so the CLI can print the URL/code/fingerprint. */
  onDeviceLoginStarted?(pending: PendingDeviceLogin): void;
  /** Optional trusted local-relay bootstrapper (auto-starts 127.0.0.1 relay & pairs this browser). */
  localRelay?: LocalRelayHost;
}

/**
 * Implements `@loopin/browser-agent`'s `BrowserPlatform` directly in Node over `loopin-host`.
 */
export function createDesktopPlatform({
  bridge,
  storage,
  loadPageRuntime,
  openExternalUrl,
  autoLoginOnStart,
  onDeviceLoginStarted,
  localRelay,
}: DesktopPlatformOptions): BrowserPlatform {
  let runtimeSource: Promise<string> | null = null;
  const pageRuntime = (): Promise<string> => {
    runtimeSource ??= loadPageRuntime().catch((err: unknown) => {
      runtimeSource = null;
      throw err;
    });
    return runtimeSource;
  };

  return {
    browserName: DESKTOP_BROWSER_NAME,
    distribution: DESKTOP_DISTRIBUTION,
    tabAccess: "permanent",
    tabSharing: "everyTab",
    storage,

    tabs: {
      sessionId: () => bridge.call("tabs.sessionId"),
      list: () => bridge.call("tabs.list"),
      get: (tabId) => bridge.call("tabs.get", { tabId }),
      create: (url, options) =>
        bridge.call("tabs.create", options?.background ? { url, active: false } : { url }),
      async navigate(tabId, url) {
        await bridge.call("tabs.navigate", { tabId, url });
      },
      async close(tabId) {
        await bridge.call("tabs.close", { tabId });
      },
      onUpdated: (listener) =>
        bridge.on("tabs.updated", ({ tabId, changeInfo, tab }) =>
          listener(tabId, changeInfo, tab),
        ),
      onRemoved: (listener) => bridge.on("tabs.removed", ({ tabId }) => listener(tabId)),
    },

    scripting: createEvaluatePageScripting({
      evaluate: (tabId, body, args, frameId) =>
        bridge.call("tabs.evaluate", {
          tabId,
          body,
          args: toJSON(args) as { [name: string]: JSONValue },
          ...(frameId !== undefined ? { frameId } : {}),
        }),
      listFrames: (tabId) => bridge.call("tabs.frames", { tabId }),
      runtimeSource: pageRuntime,
    }),

    toolbar: {
      async render(tabId, state) {
        await bridge.call("indicator.set", {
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
        bridge.setRequestHandler(async (method, params) => {
          if (method !== "core.request") {
            throw new Error(`Unsupported host request: ${method}`);
          }
          const req = (params as { request: AgentRequest }).request;
          const res: AgentResponse = await handler(req);
          return toJSON(res);
        });
        return () => {
          bridge.setRequestHandler(null);
        };
      },
    },

    async captureScreenshot(tabId, format, quality) {
      const { base64 } = await bridge.call(
        "tabs.screenshot",
        format === "jpeg" ? { tabId, format, quality } : { tabId, format },
      );
      return base64;
    },

    ...(openExternalUrl ? { openExternalUrl } : {}),
    ...(autoLoginOnStart !== undefined ? { autoLoginOnStart } : {}),
    ...(onDeviceLoginStarted ? { onDeviceLoginStarted } : {}),
    ...(localRelay ? { localRelay } : {}),

    classifyError: classifyDesktopError,
    isTransientNavigationError: isTransientDesktopNavigationError,
  };
}
