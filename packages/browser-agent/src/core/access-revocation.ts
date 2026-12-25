import { formatTabShareId, type AccessRevokedResult, type CommandError } from "@loopin/protocol";
import { createSerialQueue } from "../serial-queue";
import { grantsForSite } from "../site-access";
import type { AccessRemoval } from "../state/store";
import type { AgentContext } from "./context";
import type { SharedTabs } from "./shared-tabs";

const MAX_REMEMBERED_REMOVALS = 5;

export type RevocationOutcome = { ok: true; result: AccessRevokedResult } | { ok: false; error: CommandError };

/**
 * Gives up access when the user asks an agent to. It only ever takes access away, from every agent
 * at once, and succeeds only when the browser itself no longer reports that access afterwards.
 */
export interface AccessRevocation {
  /** Removes the saved grant of a site (a host or URL) and stops sharing every tab on it. */
  revokeSite(site: string, agent?: string): Promise<RevocationOutcome>;
  /** Stops sharing one tab. A saved grant of its site stays. */
  unshareTab(tabId: number, agent?: string): Promise<RevocationOutcome>;
}

const refused = (message: string, code: CommandError["code"] = "EXECUTION_FAILED"): RevocationOutcome => ({
  ok: false,
  error: { code, message },
});

export function createAccessRevocation(
  { store, platform }: AgentContext,
  { sharedTabs }: { sharedTabs: SharedTabs },
): AccessRevocation {
  const savedGrants = async (): Promise<string[]> => (await platform.tabs.grantedOrigins?.()) ?? [];

  /** On such hosts sharing has no smaller unit than the browser, so nothing less can be taken away. */
  const refuseEveryTab = (): RevocationOutcome | null =>
    platform.tabSharing === "everyTab"
      ? refused(
          `${platform.browserName} shares every tab while the user is signed in to loopin, so access to ` +
            "one site or tab cannot be removed. The user can end all access by signing out in the loopin popup.",
        )
      : null;

  const unshare = (tabId: number, agent = "your agent"): Promise<void> =>
    sharedTabs.detach(tabId, {
      clearOverlay: true,
      reason: "agent_revoked",
      farewell: `No longer shared: access removed by ${agent}`,
    });

  const exclusive = createSerialQueue();
  const remember = (removal: Pick<AccessRemoval, "agent" | "site">): Promise<void> =>
    exclusive(async () => {
      const { accessRemovals } = await store.read();
      await store.saveAccessRemovals(
        [{ ...removal, removedAt: Date.now() }, ...accessRemovals].slice(0, MAX_REMEMBERED_REMOVALS),
      );
    });

  /** Reports what is gone and what is left, as the browser has it now. */
  const report = async (
    removed: Pick<AccessRevokedResult, "site" | "removedGrants"> & { tabIds: number[] },
  ): Promise<RevocationOutcome> => {
    const { attachedTabs, browserPrefix } = await store.read();
    const shareId = (tabId: number) => formatTabShareId(browserPrefix ?? "0", tabId);
    const { tabIds, ...rest } = removed;
    return {
      ok: true,
      result: {
        type: "access_revoked",
        ...rest,
        unsharedTabs: tabIds.map(shareId),
        remaining: {
          savedGrants: await savedGrants(),
          sharedTabs: attachedTabs.map((tab) => shareId(tab.tabId)),
        },
      },
    };
  };

  return {
    async revokeSite(site, agent) {
      const everyTab = refuseEveryTab();
      if (everyTab) return everyTab;

      const siteUrl = site.includes("://") ? site : `https://${site}`;
      let grants: ReturnType<typeof grantsForSite>;
      try {
        grants = grantsForSite(siteUrl, await savedGrants());
      } catch {
        return refused(`"${site}" is not a single website. Name one like app.example.com or https://app.example.com.`);
      }
      const { hosts, own, wider } = grants;
      const host = hosts[0]!;
      if (wider.length > 0) {
        return refused(
          `Access to ${host} comes from a saved grant that also covers other sites (${wider.join(", ")}), so it ` +
            "cannot be removed for this site alone. Nothing was changed. The user can narrow it in the browser's " +
            "extension settings for loopin. To stop sharing single tabs, use loopin unshare (browser_unshare_tab).",
        );
      }

      const isOnSite = (url?: string) => Boolean(url && URL.canParse(url) && hosts.includes(new URL(url).hostname));
      const { attachedTabs } = await store.read();
      const tabIds = attachedTabs
        .filter((tab) => isOnSite(tab.url) || isOnSite(tab.pendingSiteAccess?.site))
        .map((tab) => tab.tabId);
      // Sharing ends first, so that commands under way fail with the reason rather than for want of access.
      for (const tabId of tabIds) await unshare(tabId, agent);
      if (own.length > 0) {
        // The browser is asked below, whatever the removal itself says.
        await platform.tabs.removeGrantedOrigins?.(own).catch(() => undefined);
        const held = grantsForSite(siteUrl, await savedGrants());
        if (held.own.length > 0) {
          if (tabIds.length > 0) await remember({ agent });
          return refused(
            `The browser still holds the saved grant for ${host} (${held.own.join(", ")}). Its tabs are no longer ` +
              "shared, but ask the user to remove the grant in the browser's extension settings for loopin.",
          );
        }
      }
      if (tabIds.length > 0 || own.length > 0) await remember({ agent, site: host });
      return report({ site: host, removedGrants: own, tabIds });
    },

    async unshareTab(tabId, agent) {
      const everyTab = refuseEveryTab();
      if (everyTab) return everyTab;
      const isShared = async () => (await store.read()).attachedTabs.some((tab) => tab.tabId === tabId);
      if (!(await isShared())) return refused("The tab is not shared.", "TAB_NOT_FOUND");
      await unshare(tabId, agent);
      if (await isShared()) return refused("The tab is still shared. Ask the user to stop sharing it in the loopin popup.");
      await remember({ agent });
      return report({ removedGrants: [], tabIds: [tabId] });
    },
  };
}
