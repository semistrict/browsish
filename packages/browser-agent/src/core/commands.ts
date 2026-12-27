import {
  ACCESS_WAIT_SLICE_MS,
  formatTabShareId,
  isPageCommand,
  needsPageAccess,
  type AccessRevokedResult,
  type BrowserCommand,
  type BrowserInventoryResult,
  type CommandError,
  type EncryptedRpcRequest,
  type EncryptedRpcResponse,
  type HostedCommand,
  type PageCommand,
  type StoppedResult,
  type TabCommand,
  type TabOpenedResult,
} from "@loopin/protocol";
import { classifyCommand, recordCommandActivity } from "../state/activity";
import type { LocalAttachedTab } from "../state/store";
import type { TabActionOutcome, TabCommandExecutor } from "../tabs/tab-actions";
import { readTabGrants } from "../tabs/tab-grants";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { ActivityIndicators } from "./indicators";
import type { AccessRevocation } from "./access-revocation";
import { SHARE_ENDED, type SharedTabs } from "./shared-tabs";

/** Runs commands on the browser and its shared tabs, for hosted MCP (plaintext) and for E2EE CLIs. */
export interface CommandRunner {
  handleHostedCommand(message: HostedCommand): Promise<void>;
  /** A decrypted RPC from a paired or certified CLI. */
  executeEncryptedRpc(rpc: EncryptedRpcRequest): Promise<EncryptedRpcResponse>;
}

export function createCommandRunner(
  ctx: AgentContext,
  deps: {
    connection: Connection;
    indicators: ActivityIndicators;
    sharedTabs: SharedTabs;
    revocation: AccessRevocation;
    executor: TabCommandExecutor;
  },
): CommandRunner {
  const { store, platform } = ctx;
  const { connection, indicators, sharedTabs, revocation, executor } = deps;

  const runBrowser = async (command: BrowserCommand, agent?: string): Promise<
    | { ok: true; result: TabOpenedResult | BrowserInventoryResult | AccessRevokedResult | StoppedResult }
    | { ok: false; error: CommandError }
  > => {
    try {
      if (command.type === "browser_inventory") return { ok: true, result: await sharedTabs.inventory() };
      if (command.type === "browser_revoke_site") return await revocation.revokeSite(command.site, agent);
      if (command.type === "browser_stop_site") return await sharedTabs.stopSite(command.site);
      const tab = await sharedTabs.open(command, agent);
      if (!tab) {
        return {
          ok: false,
          error: { code: "TAB_NOT_FOUND", message: "The new tab was closed or sharing stopped." },
        };
      }
      const { browserPrefix } = await store.read();
      const pending = tab.pendingSiteAccess;
      const note = !pending
        ? "Ready for a snapshot."
        : pending.stage === "loading"
          ? "The page is still loading. Run `loopin wait --access` (browser_wait_for with access=true) to wait for access before taking a snapshot."
          : (command.foreground ? "" : "The tab opened in the background: ask the user to switch to it. ") +
            "Wait for the user to choose Allow this site in the loopin popup and confirm in Chrome. " +
            "If the popup is missing, click the loopin icon under Extensions (puzzle piece) for temporary access. " +
            "Run `loopin wait --access` (browser_wait_for with access=true) to wait until access is granted.";
      return {
        ok: true,
        result: {
          type: "tab_opened",
          tabId: tab.tabId,
          shareId: formatTabShareId(browserPrefix ?? "0", tab.tabId),
          activeTabGranted: tab.activeTabGranted,
          note,
        },
      };
    } catch (err) {
      return { ok: false, error: platform.classifyError(err) };
    }
  };

  const closeTab = async (tabId: number, agent?: string): Promise<TabActionOutcome> => {
    try {
      const { browserPrefix } = await store.read();
      const error = await sharedTabs.close(tabId, agent);
      if (error) return { ok: false, error };
      return { ok: true, result: { type: "tab_closed", shareId: formatTabShareId(browserPrefix ?? "0", tabId) } };
    } catch (err) {
      return { ok: false, error: platform.classifyError(err) };
    }
  };

  /** Runs a page command while showing it as in flight. */
  const runTracked = async (
    tabId: number, command: PageCommand, agent?: string, validateShare?: () => CommandError | undefined,
  ): Promise<TabActionOutcome> => {
    if (command.type === "browser_evaluate" && platform.evaluateSnapshot && !validateShare) {
      const { shareEpoch } = sharedTabs.tracking(tabId);
      validateShare = () => sharedTabs.isCurrentShare(tabId, shareEpoch) ? undefined : {
        code: "TAB_NOT_FOUND", message: "The original tab share ended or changed origin.",
      };
    }
    const { kind, label } = classifyCommand(command);
    indicators.begin(tabId, kind, label);
    try {
      return await runRecorded(tabId, command, agent, validateShare);
    } finally {
      indicators.end(tabId);
      await indicators.refresh();
    }
  };

  /** Executes a page command under the tab's current share, and records in the tab what it did. */
  const runRecorded = async (
    tabId: number, command: PageCommand, agent?: string, validateShare?: () => CommandError | undefined,
  ): Promise<TabActionOutcome> => {
    const { kind, label } = classifyCommand(command);
    const described = command.type === "browser_evaluate" && !!command.description;
    const startedAt = Date.now();
    const started = await sharedTabs.startCommand(tabId, (tab) => ({
      ...tab,
      agent,
      activity: recordCommandActivity(tab.activity, kind, label, startedAt, described),
    }));
    await indicators.refresh();
    if (!started) return { ok: false, error: { code: "TAB_NOT_FOUND", message: "The tab is no longer shared." } };

    const { tab: current, share } = started;
    const error = validateShare?.();
    const outcome: TabActionOutcome = error
      ? { ok: false, error }
      : await executor.execute(tabId, command, { share, validateShare });
    // What the command found is about its own share. If that is over, or ends while this waits for
    // its turn, neither the tab's next share nor the agent gets to see it.
    const record = (updater: (tab: LocalAttachedTab) => LocalAttachedTab): Promise<LocalAttachedTab | null> =>
      sharedTabs.update(tabId, (tab) => (share.aborted ? tab : updater(tab)));
    const completedAt = Date.now();
    const withActivity = (t: LocalAttachedTab): LocalAttachedTab => ({
      ...t,
      activity: recordCommandActivity(t.activity, kind, label, completedAt, described),
    });

    if (outcome.ok) {
      const { result } = outcome;
      if (result.type === "navigated") {
        // Only `activeTab` hosts answer with `navigated`: the navigation revoked access.
        await record((t) => ({
          ...withActivity(t),
          url: result.url ?? t.url,
          activeTabGranted: false,
        }));
      } else if (result.type === "snapshot") {
        const wasGranted = current.activeTabGranted;
        const updated = await record((t) => ({
          ...withActivity(t),
          url: result.url,
          title: result.title,
          activeTabGranted: true,
          pendingSiteAccess: undefined,
        }));
        if (updated && !share.aborted && !wasGranted && !(await store.read()).e2eeOnly) {
          connection.send({
            type: "tab:attached",
            tab: {
              tabId: updated.tabId,
              browserName: platform.browserName,
              windowId: updated.windowId,
              url: updated.url,
              title: updated.title,
              activeTabGranted: true,
              ...(result.grant ? { grant: result.grant } : {}),
            },
          });
        }
      } else {
        await record(withActivity);
      }
    } else if (
      outcome.error.code === "ACTIVE_TAB_REQUIRED" &&
      platform.tabAccess === "activeTab" &&
      command.type !== "browser_take_screenshot"
    ) {
      // Only pause the tab if Chrome actually revoked access on this tab; a screenshot
      // captureVisibleTab failure must not poison a live per-site share.
      const live = await platform.tabs.get(tabId).catch(() => null);
      if (!live?.url || !/^https?:\/\//i.test(live.url)) {
        await record((t) => ({
          ...t,
          activeTabGranted: false,
          blockedIframeOrigins: undefined,
        }));
        if (!(await store.read()).e2eeOnly) {
          connection.send({ type: "tab:grant_revoked", tabId, reason: "cross_origin_navigation" });
        }
      }
    }

    return share.aborted ? { ok: false, error: share.reason as CommandError } : outcome;
  };

  const runOnTab = (
    tabId: number, command: TabCommand, agent?: string, validateShare?: () => CommandError | undefined,
  ): Promise<TabActionOutcome> => {
    if (isPageCommand(command)) return runTracked(tabId, command, agent, validateShare);
    if (command.type === "browser_close_tab") return closeTab(tabId, agent);
    if (command.type === "browser_stop_tab") return sharedTabs.stopTab(tabId);
    return revocation.unshareTab(tabId, agent);
  };

  /** The tab an encrypted RPC addresses: by ID, by URL, or the first accessible shared tab. */
  const resolveRpcTarget = (
    rpc: { tabId?: number; tabUrl?: string },
    attachedTabs: LocalAttachedTab[],
    preferPaused = false,
  ): LocalAttachedTab | undefined => {
    if (rpc.tabId !== undefined) return attachedTabs.find((t) => t.tabId === rpc.tabId);
    if (rpc.tabUrl !== undefined) {
      return (
        attachedTabs.find((t) => t.url === rpc.tabUrl && t.activeTabGranted) ??
        attachedTabs.find((t) => t.url === rpc.tabUrl)
      );
    }
    if (preferPaused) {
      return attachedTabs.find((t) => !t.activeTabGranted) ?? attachedTabs[0];
    }
    return attachedTabs.find((t) => t.activeTabGranted) ?? attachedTabs[0];
  };

  return {
    async handleHostedCommand(message) {
      const { commandId } = message;
      const refuseHosted = () => {
        connection.send({
          type: "command:error",
          commandId,
          ok: false,
          error: {
            code: "E2EE_REQUIRED",
            message:
              "Encrypted CLI only is on. Use loopin login and the CLI or its local stdio server (loopin mcp).",
          },
        });
      };
      const isHostedBlocked = async () => {
        const s = await store.read();
        return s.connectionMode === "local" || s.e2eeOnly;
      };
      if (await isHostedBlocked()) return refuseHosted();

      const outcome = message.type === "browser:command"
        ? await runBrowser(message.command)
        : await runOnTab(message.tabId, message.command);
      // A long-running command may finish after the user has disabled hosted access.
      if (await isHostedBlocked()) return refuseHosted();
      if (outcome.ok) {
        connection.send({ type: "command:response", commandId, ok: true, result: outcome.result });
      } else {
        connection.send({ type: "command:error", commandId, ok: false, error: outcome.error });
      }
    },

    async executeEncryptedRpc(rpc) {
      const browserSessionId = await store.tabSession();
      if (rpc.type === "browser:command") {
        const outcome = await runBrowser(rpc.command, rpc.agent);
        if (!outcome.ok) return { type: "browser:command:error", error: outcome.error };
        const { result } = outcome;
        return result.type === "tab_opened" ? { ...result, browserSessionId } : result;
      }

      const { attachedTabs, browserPrefix: storedPrefix } = await store.read();
      const browserPrefix = storedPrefix ?? "0";

      if (rpc.type === "tabs:list") {
        const grantOf = await readTabGrants(platform);
        return {
          type: "tabs:list",
          browserSessionId,
          browserPrefix,
          browserName: platform.browserName,
          tabs: attachedTabs.map((tab) => ({
            tabId: tab.tabId,
            agent: tab.agent,
            ...sharedTabs.tracking(tab.tabId),
            shareId: formatTabShareId(browserPrefix, tab.tabId),
            windowId: tab.windowId,
            url: tab.url,
            title: tab.title,
            activeTabGranted: tab.activeTabGranted,
            grant: tab.activeTabGranted ? grantOf(tab.url) : undefined,
          })),
        };
      }

      if (rpc.type === "tab:wait_access") {
        if (rpc.browserSessionId !== undefined && rpc.browserSessionId !== browserSessionId) {
          return {
            type: "tab:command:error",
            error: {
              code: "TAB_NOT_FOUND",
              message: "Browser restarted. Explicitly select a tab again.",
            },
          };
        }
        const target = resolveRpcTarget(rpc, attachedTabs, true);
        if (!target) {
          return {
            type: "tab:command:error",
            tabId: rpc.tabId,
            error: {
              code: "TAB_NOT_FOUND",
              message:
                rpc.tabId !== undefined
                  ? `Tab ${formatTabShareId(browserPrefix, rpc.tabId)} is not shared in this browser.`
                  : `No tab is shared in ${platform.browserName}. Use browser_open_tab to open a page.`,
            },
          };
        }
        const waited = await sharedTabs.waitForAccess(target.tabId, rpc.timeoutMs ?? ACCESS_WAIT_SLICE_MS);
        const shareId = formatTabShareId(browserPrefix, target.tabId);
        if (waited.status === "not_found") {
          return {
            type: "tab:command:error",
            tabId: target.tabId,
            error: { code: "TAB_NOT_FOUND", message: `Tab ${shareId} is not shared in this browser.` },
          };
        }
        if (waited.status === "gone") {
          return {
            type: "tab:command:error",
            tabId: target.tabId,
            error: { code: "TAB_NOT_FOUND", message: SHARE_ENDED[waited.reason] },
          };
        }
        if (waited.status === "pending") {
          return {
            type: "tab:wait_access:result",
            browserSessionId,
            tabId: target.tabId,
            shareId,
            granted: false,
          };
        }
        const grantOf = await readTabGrants(platform);
        return {
          type: "tab:wait_access:result",
          browserSessionId,
          tabId: waited.tab.tabId,
          shareId,
          granted: true,
          url: waited.tab.url,
          title: waited.tab.title,
          grant: grantOf(waited.tab.url),
        };
      }

      if (rpc.browserSessionId !== undefined && rpc.browserSessionId !== browserSessionId) {
        return { type: "tab:command:error", error: {
          code: "TAB_NOT_FOUND", message: "Browser restarted. Explicitly select a tab again.",
        } };
      }
      const target = resolveRpcTarget(rpc, attachedTabs);
      if (!target) {
        const error: CommandError = {
          code: "TAB_NOT_FOUND",
          message:
            rpc.tabId !== undefined
              ? `Tab ${formatTabShareId(browserPrefix, rpc.tabId)} is not shared in this browser.`
              : `No tab is shared in ${platform.browserName}. Use browser_open_tab to open a page.`,
        };
        return { type: "tab:command:error", tabId: rpc.tabId, error };
      }

      const epoch = rpc.shareEpoch;
      const validateShare = epoch === undefined ? undefined : (): CommandError | undefined =>
        sharedTabs.isCurrentShare(target.tabId, epoch) ? undefined : {
          code: "TAB_NOT_FOUND", message: "The original tab share ended or changed origin.",
        };
      const error = validateShare?.();
      if (error) return { type: "tab:command:error", tabId: target.tabId, error };

      if (needsPageAccess(rpc.command) && !target.activeTabGranted) {
        const reconciled = await sharedTabs.reconcileTab(target.tabId);
        if (!reconciled) {
          return {
            type: "tab:command:error",
            tabId: target.tabId,
            error: {
              code: "TAB_NOT_FOUND",
              message: `Tab ${formatTabShareId(browserPrefix, target.tabId)} is no longer open.`,
            },
          };
        }
        if (!reconciled.activeTabGranted) {
          return {
            type: "tab:command:error",
            tabId: target.tabId,
            error: {
              code: "ACTIVE_TAB_REQUIRED",
              message:
                "Tab access is paused. Ask the user to approve the loopin popup or click Extensions (puzzle piece) → loopin on this tab for temporary access, then run `loopin wait --access` (browser_wait_for with access=true).",
            },
          };
        }
      }

      const outcome = await runOnTab(target.tabId, rpc.command, rpc.agent, validateShare);
      if (outcome.ok) {
        const { tabId } = target;
        return {
          type: "tab:command:result",
          browserSessionId,
          tabId,
          shareId: formatTabShareId(browserPrefix, tabId),
          result: outcome.result,
        };
      }
      return { type: "tab:command:error", tabId: target.tabId, error: outcome.error };
    },
  };
}
