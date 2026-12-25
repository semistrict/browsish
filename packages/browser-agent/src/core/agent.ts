import { resolveAgentConfig, type AgentConfig } from "../config";
import type { BrowserPlatform, Unsubscribe } from "../platform";
import { createAccessRevocation } from "./access-revocation";
import { createAgentStore, isAgentActive, isDeviceSession } from "../state/store";
import { createPageRuntimeClient } from "../tabs/page-runtime-client";
import { createTabCommandExecutor } from "../tabs/tab-actions";
import { BrowsishHandoffCancelledError, createBrowsishHandoff } from "./browsish";
import { createCommandRunner } from "./commands";
import { createConnection } from "./connection";
import type { AgentContext } from "./context";
import { createDeviceLogin } from "./device-login";
import { createActivityIndicators } from "./indicators";
import { createRelayHandler } from "./relay";
import { createRequestHandler, type RequestHandler } from "./requests";
import { createSessionManager } from "./session";
import { createSharedTabs } from "./shared-tabs";

export interface Agent {
  /** Settles once the agent has rendered its indicators and, if needed, started connecting. */
  readonly ready: Promise<void>;
  /** Answers a popup request directly (hosts normally route requests through `AgentChannel`). */
  handleRequest: RequestHandler["handle"];
  /** Unsubscribes from the platform, closes the connection and clears every timer. */
  stop(): void;
}

/**
 * Boots the loopin agent on a host. Subscribes to every platform event synchronously, as an MV3
 * service worker requires, so call it at the top level of the host's background entry point.
 */
export function startAgent(platform: BrowserPlatform, config: Partial<AgentConfig> = {}): Agent {
  const store = createAgentStore(platform.storage, () => platform.tabs.sessionId(), platform.sessionStorage);
  const ctx: AgentContext = { platform, config: resolveAgentConfig(config), store, lastError: null };

  const runtime = createPageRuntimeClient(platform);
  let sharedTabsRef: ReturnType<typeof createSharedTabs> | null = null;
  const executor = createTabCommandExecutor(platform, runtime, {
    onBlockedIframes(tabId, origins) {
      void sharedTabsRef?.setBlockedIframeOrigins(tabId, origins);
    },
  });

  const session = createSessionManager(ctx, (refreshed) => {
    connection.send({ type: "peer:announce", deviceCert: refreshed.deviceCert });
  });

  const connection = createConnection(ctx, {
    getValidSession: () => session.getValidSession(),
    onOpen() {
      void (async () => {
        const state = await store.read();
        if (state.connectionMode === "cloud" && state.session && isDeviceSession(state.session)) {
          connection.send({ type: "peer:announce", deviceCert: state.session.deviceCert });
        }
        await sharedTabs.announceAll();
        await indicators.refresh();
      })();
    },
    onMessage(message) {
      if (message.type === "connected") {
        void store.saveBrowserPrefix(message.browserPrefix);
      } else if (message.type === "command:dispatch" || message.type === "browser:command") {
        void commands.handleHostedCommand(message);
      } else if (message.type === "relay:request") {
        void relay.handleRelayRequest(message.envelope);
      }
    },
    onHeartbeat() {
      void (async () => {
        await indicators.refresh();
        const state = await store.read();
        if (state.connectionMode === "cloud") {
          await session.refreshIfDue();
        }
      })();
    },
    onStatusChange() {
      void indicators.refresh();
    },
    shouldReconnect: async () => {
      if (isAgentActive(await store.read())) return true;
      if (platform.externalAuth) startExternalAuthPoll();
      return false;
    },
  });

  const indicators = createActivityIndicators(ctx, () => connection.status);
  const sharedTabs = createSharedTabs(ctx, {
    connection,
    indicators,
    runtime,
    onTabForgotten: (tabId) => executor.forgetTab?.(tabId),
    onSiteAccessRemoved: () => executor.forgetSnapshots?.(),
  });
  sharedTabsRef = sharedTabs;
  const revocation = createAccessRevocation(ctx, { sharedTabs });
  const commands = createCommandRunner(ctx, { connection, indicators, sharedTabs, revocation, executor });
  const relay = createRelayHandler(ctx, { connection, commands, deviceBouncer: session.deviceBouncer });
  const deviceLogin = createDeviceLogin(ctx, {
    deviceBouncer: session.deviceBouncer,
    onApproved: async () => {
      await sharedTabs.shareOpenTabs();
      await indicators.refresh();
      await connection.ensureConnected();
    },
  });
  const browsish = createBrowsishHandoff(ctx, { session, deviceLogin });
  const requests = createRequestHandler(ctx, {
    connection,
    session,
    deviceLogin,
    browsish,
    indicators,
    sharedTabs,
  });

  const wakeConnection = async (): Promise<void> => {
    const state = await store.read();
    if (isAgentActive(state)) {
      if (connection.status === "disconnected") await connection.ensureConnected();
      else connection.checkHealth();
    } else if (platform.externalAuth) {
      await syncExternalAuth();
    }
  };

  const subscriptions: Unsubscribe[] = [
    platform.tabs.onRemoved((tabId) => {
      browsish.handleTabRemoved(tabId);
      void sharedTabs.handleTabRemoved(tabId);
    }),
    platform.tabs.onUpdated((tabId, change, tab) => {
      void sharedTabs.handleTabUpdated(tabId, change, tab);
      if (connection.status === "disconnected" && !connection.upgradeRequired) {
        void wakeConnection();
      }
    }),
    platform.channel.onRequest((request) => requests.handle(request)),
  ];
  if (platform.channel.onBrowsishAuthRequest) {
    subscriptions.push(
      platform.channel.onBrowsishAuthRequest((origin) => browsish.createWebHandoffCode(origin)),
    );
  }
  if (platform.tabs.onActivated) {
    subscriptions.push(platform.tabs.onActivated((tabId) => void sharedTabs.handleTabActivated(tabId)));
  }
  if (platform.tabs.onReplaced) {
    subscriptions.push(
      platform.tabs.onReplaced((addedTabId, removedTabId) => void sharedTabs.handleTabReplaced(addedTabId, removedTabId)),
    );
  }
  if (platform.channel.onStopRequested) {
    subscriptions.push(
      // The page already removed its overlay when the user pressed Stop.
      platform.channel.onStopRequested((tabId) =>
        void sharedTabs.detach(tabId, { clearOverlay: false, reason: "user_stopped" }),
      ),
    );
  }
  if (platform.channel.onBrowsishHandoffReady) {
    subscriptions.push(
      platform.channel.onBrowsishHandoffReady((tab, handoffId) => {
        void browsish.handoffTab(tab, handoffId).catch((err: unknown) => {
          if (err instanceof BrowsishHandoffCancelledError) return;
          ctx.lastError = err instanceof Error ? err.message : String(err);
        });
      }),
    );
  }
  if (platform.channel.onHostPermissionsAdded) {
    subscriptions.push(
      platform.channel.onHostPermissionsAdded((origins) => {
        void sharedTabs.handleHostPermissionsAdded(origins);
      }),
    );
  }
  if (platform.channel.onHostPermissionsRemoved) {
    subscriptions.push(
      platform.channel.onHostPermissionsRemoved((origins) => {
        void sharedTabs.handleHostPermissionsRemoved(origins);
      }),
    );
  }
  if (platform.channel.onWake) {
    subscriptions.push(
      platform.channel.onWake(() => {
        void (async () => {
          await sharedTabs.reconcileAll();
          await wakeConnection();
          await indicators.refresh();
        })();
      }),
    );
  }

  let externalAuthPollTimer: ReturnType<typeof setInterval> | null = null;
  const clearExternalAuthPoll = () => {
    if (externalAuthPollTimer !== null) {
      clearInterval(externalAuthPollTimer);
      externalAuthPollTimer = null;
    }
  };

  const startExternalAuthPoll = () => {
    if (!platform.externalAuth || externalAuthPollTimer !== null) return;
    externalAuthPollTimer = setInterval(() => {
      void syncExternalAuth();
    }, 5_000);
  };

  const syncExternalAuth = async (): Promise<boolean> => {
    if (!platform.externalAuth) return false;
    const valid = await session.getValidSession();
    if (!valid) return false;
    clearExternalAuthPoll();
    await sharedTabs.shareOpenTabs();
    await indicators.refresh();
    await connection.ensureConnected();
    return true;
  };

  const ready = (async () => {
    await sharedTabs.forgetClosed();
    if (platform.externalAuth) {
      await session.getValidSession();
    }
    await sharedTabs.shareOpenTabs();
    const state = await store.read();
    await indicators.refresh();
    if (isAgentActive(state)) {
      await connection.ensureConnected();
    } else if (platform.externalAuth) {
      startExternalAuthPoll();
    } else if (platform.autoLoginOnStart) {
      try {
        await deviceLogin.start();
      } catch (err) {
        ctx.lastError = err instanceof Error ? err.message : "Could not start sign-in.";
      }
      await indicators.refresh();
    }
  })();

  return {
    ready,
    handleRequest: requests.handle,
    stop() {
      clearExternalAuthPoll();
      for (const unsubscribe of subscriptions) unsubscribe();
      deviceLogin.stop();
      browsish.stop();
      connection.disconnect();
      indicators.stop();
    },
  };
}
