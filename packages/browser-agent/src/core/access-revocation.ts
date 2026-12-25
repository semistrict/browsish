import { formatTabShareId, type AccessRevokedResult, type CommandError } from "@loopin/protocol";
import { grantsForSite, isOnHosts } from "../site-access";
import type { AccessRemoval, LocalAttachedTab } from "../state/store";
import type { AgentContext } from "./context";
import type { DetachOptions, DetachResult, SharedTabs } from "./shared-tabs";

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

const onBehalfOf = (agent = "your agent"): DetachOptions => ({
  clearOverlay: true,
  reason: "agent_revoked",
  farewell: `No longer shared: access removed by ${agent}`,
});

export function createAccessRevocation(
  { store, platform }: AgentContext,
  { sharedTabs }: { sharedTabs: SharedTabs },
): AccessRevocation {
  const savedGrants = async (): Promise<string[]> => (await platform.tabs.grantedOrigins?.()) ?? [];

  /** Leaves a notice in the popup. Failing to must not make a removal look as if it had failed. */
  const remember = async (removal: Pick<AccessRemoval, "agent" | "site">): Promise<void> => {
    try {
      const { accessRemovals } = await store.read();
      await store.saveAccessRemovals(
        [{ ...removal, removedAt: Date.now() }, ...accessRemovals].slice(0, MAX_REMEMBERED_REMOVALS),
      );
    } catch {
      // The page has told the user already, where it could.
    }
  };

  const removed = async (
    what: Pick<AccessRevokedResult, "site" | "removedGrants">,
    { detached, stillAsking }: DetachResult,
    grantsLeft: string[],
    tabsLeft: readonly LocalAttachedTab[],
  ): Promise<RevocationOutcome> => {
    if (stillAsking.length > 0) {
      return refused(
        "Access is removed, but the browser did not confirm that it withdrew its own request to the user for " +
          "access, and accepting that would save a grant. Ask the user to dismiss the request in the toolbar.",
      );
    }
    const { browserPrefix } = await store.read();
    const shareId = (tabId: number) => formatTabShareId(browserPrefix ?? "0", tabId);
    return {
      ok: true,
      result: {
        type: "access_revoked",
        ...what,
        unsharedTabs: detached.map(shareId),
        remaining: { savedGrants: grantsLeft, sharedTabs: tabsLeft.map((tab) => shareId(tab.tabId)) },
      },
    };
  };

  /** Runs `revoke` unless sharing has no smaller unit than the browser, so nothing less can be taken away. */
  const unlessEveryTab = async (revoke: () => Promise<RevocationOutcome>): Promise<RevocationOutcome> => {
    if (platform.tabSharing === "everyTab") {
      return refused(
        `${platform.browserName} shares every tab while the user is signed in to loopin, so access to ` +
          "one site or tab cannot be removed. The user can end all access by signing out in the loopin popup.",
      );
    }
    try {
      return await revoke();
    } catch (err) {
      return { ok: false, error: platform.classifyError(err) };
    }
  };

  return {
    revokeSite: (site, agent) =>
      unlessEveryTab(async () => {
        const siteUrl = site.includes("://") ? site : `https://${site}`;
        let before: ReturnType<typeof grantsForSite>;
        const grants = await savedGrants();
        try {
          before = grantsForSite(siteUrl, grants);
        } catch {
          return refused(`"${site}" is not a single website. Name one like app.example.com or https://app.example.com.`);
        }
        const { hosts, wider } = before;
        const host = hosts[0]!;
        if (wider.length > 0) {
          return refused(
            `Access to ${host} comes from a saved grant that also covers other sites (${wider.join(", ")}), so it ` +
              "cannot be removed for this site alone. Nothing was changed. The user can narrow it in the browser's " +
              "extension settings for loopin. To stop sharing single tabs, use loopin unshare (browser_unshare_tab).",
          );
        }

        const isOnSite = (tab: LocalAttachedTab) =>
          isOnHosts(tab.url, hosts) || isOnHosts(tab.pendingSiteAccess?.site, hosts);
        return sharedTabs.exclusively(async (tabs) => {
          const gone: DetachResult = { detached: [], stillAsking: [] };
          const detach = async (found: LocalAttachedTab[]) => {
            const { detached, stillAsking } = await tabs.detach(found.map((tab) => tab.tabId), onBehalfOf(agent));
            gone.detached.push(...detached);
            gone.stillAsking.push(...stillAsking);
          };

          // Sharing ends first, so that commands under way fail with the reason rather than for want
          // of access. Another tab may get to the site meanwhile, so this goes on until none is left.
          let others = await tabs.list();
          while (others.some(isOnSite)) {
            await detach(others.filter(isOnSite));
            others = await tabs.list();
          }

          // The user may have answered a request for the site by now, so the grants are read again.
          const { own } = grantsForSite(siteUrl, await savedGrants());
          if (own.length > 0) {
            await tabs.interruptOn(hosts);
            // The browser is asked below, whatever the removal itself says.
            await platform.tabs.removeGrantedOrigins?.(own).catch(() => undefined);
            tabs.forgetSnapshots();
            // A tab whose page the browser withholds only now may have got to the site just before.
            const readable = new Set(others.filter((tab) => tab.readable).map((tab) => tab.tabId));
            const arrived = (await tabs.list()).filter(
              (tab) => isOnSite(tab) || (!tab.readable && readable.has(tab.tabId)),
            );
            if (arrived.length > 0) await detach(arrived);
          }

          const left = await savedGrants();
          const after = grantsForSite(siteUrl, left);
          const held = [...after.own, ...after.wider];
          if (held.length > 0) {
            if (gone.detached.length > 0) await remember({ agent });
            return refused(
              `The browser still holds a saved grant for ${host} (${held.join(", ")}). No tab on it is shared any ` +
                "more, but ask the user to remove the grant in the browser's extension settings for loopin.",
            );
          }
          if (gone.detached.length > 0 || own.length > 0) await remember({ agent, site: host });
          return removed({ site: host, removedGrants: own }, gone, left, await tabs.list());
        });
      }),

    unshareTab: (tabId, agent) =>
      unlessEveryTab(() =>
        sharedTabs.exclusively(async (tabs) => {
          const gone = await tabs.detach([tabId], onBehalfOf(agent));
          if (gone.detached.length === 0) {
            return refused("No tab with this ID is shared any more. List the shared tabs to see what is left.", "TAB_NOT_FOUND");
          }
          await remember({ agent });
          return removed({ removedGrants: [] }, gone, await savedGrants(), await tabs.list());
        })),
  };
}
