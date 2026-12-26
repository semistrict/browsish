import type { AgentResponse } from "@loopin/browser-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoopinHost } from "../src/browsish-host";

const SESSION = { accessToken: "delegated", expiresAt: 1_900_000_000_000 };

function createAgent() {
  return {
    ready: Promise.resolve(),
    handleRequest: vi.fn(async () => ({ ok: true, data: { wsStatus: "connected" } }) as unknown as AgentResponse),
    setHostSession: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  const stored: Record<string, unknown> = {};
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (key: string) => (key in stored ? { [key]: stored[key] } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(stored, items),
      },
    },
    debugger: {
      getTargets: async () => [
        { id: "PAGE", type: "page", tabId: 7 },
        { id: "WORKER", type: "worker" },
      ],
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("the built-in Loopin's host interface", () => {
  it("is off until turned on, and ignores sessions while off", async () => {
    const agent = createAgent();
    const host = createLoopinHost(agent);
    expect(await host.read()).toEqual({ enabled: false, state: { wsStatus: "connected" }, tabIds: { PAGE: 7 } });
    expect(await host.update({ session: SESSION })).toMatchObject({ enabled: false });
    expect(agent.setHostSession).not.toHaveBeenCalled();
  });

  it("signs the agent in once on, and out when turned off", async () => {
    const agent = createAgent();
    const host = createLoopinHost(agent);
    expect(await host.update({ enabled: true })).toMatchObject({ enabled: true });
    await host.update({ session: SESSION });
    expect(agent.setHostSession).toHaveBeenLastCalledWith({ kind: "delegated", ...SESSION });
    expect(await host.update({ enabled: false })).toMatchObject({ enabled: false });
    expect(agent.setHostSession).toHaveBeenLastCalledWith(null);
  });
});
