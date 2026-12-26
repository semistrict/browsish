/**
 * The built-in Loopin's side of its panel in the Browsish client. Browsish's container bridge
 * (`deploy/cloudflare/container/mcp/loopin.mjs`) calls `globalThis.loopinHost` in this service
 * worker over DevTools, so no page or other extension can reach it.
 */
import type { Agent, AgentStateSnapshot } from "@loopin/browser-agent";

/** Whether the user turned Loopin on for this browser; kept with its profile. */
const ENABLED_KEY = "loopin_browsish_enabled";

export interface LoopinHostReading {
  enabled: boolean;
  state: AgentStateSnapshot;
  /** Chrome's tab IDs, which Loopin uses, by DevTools target ID, which Browsish knows too. */
  tabIds: Record<string, number>;
}

export interface LoopinHostUpdate {
  enabled?: boolean;
  /** A session for the user's Loopin account, got from their Browsish sign-in. */
  session?: { accessToken: string; expiresAt: number };
}

export interface LoopinHost {
  read(): Promise<LoopinHostReading>;
  update(change: LoopinHostUpdate): Promise<LoopinHostReading>;
}

async function isEnabled(): Promise<boolean> {
  return (await chrome.storage.local.get(ENABLED_KEY))[ENABLED_KEY] === true;
}

async function tabIdsByTarget(): Promise<Record<string, number>> {
  const targets = await chrome.debugger.getTargets();
  return Object.fromEntries(targets.flatMap((t) => (t.tabId === undefined ? [] : [[t.id, t.tabId]])));
}

export function createLoopinHost(agent: Pick<Agent, "ready" | "handleRequest" | "setHostSession">): LoopinHost {
  const read = async (): Promise<LoopinHostReading> => {
    await agent.ready;
    const [enabled, response, tabIds] = await Promise.all([
      isEnabled(),
      agent.handleRequest({ type: "get_state" }),
      tabIdsByTarget(),
    ]);
    if (!response.ok) throw new Error(response.error);
    return { enabled, state: response.data, tabIds };
  };

  return {
    read,
    async update({ enabled, session }) {
      if (enabled !== undefined) {
        await chrome.storage.local.set({ [ENABLED_KEY]: enabled });
        if (!enabled) await agent.setHostSession(null);
      }
      // A session on its way when the user turned Loopin off must not turn it on again.
      if (session && (await isEnabled())) await agent.setHostSession({ kind: "delegated", ...session });
      return read();
    },
  };
}
