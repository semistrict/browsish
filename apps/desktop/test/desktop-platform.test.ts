import { describe, expect, it, vi } from "vitest";
import type { TabInfo } from "@loopin/browser-agent";
import { createDesktopPlatform } from "../src/desktop-platform";
import type { HostBridgeLike, HostEventName, HostEvents, HostMethod, HostMethods } from "../src/host-client";

function createFakeBridge() {
  const calls: Array<{ method: string; params: unknown }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
  const tab: TabInfo = {
    tabId: 1,
    windowId: 1,
    url: "https://example.com/",
    title: "Example",
    status: "complete",
    active: true,
  };

  const bridge: HostBridgeLike = {
    async call<M extends HostMethod>(method: M, ...args: unknown[]): Promise<HostMethods[M]["result"]> {
      const params = args[0] ?? {};
      calls.push({ method, params });
      switch (method) {
        case "tabs.sessionId":
          return "sess-1" as HostMethods[M]["result"];
        case "tabs.list":
          return [tab] as HostMethods[M]["result"];
        case "tabs.get":
        case "tabs.create":
          return tab as HostMethods[M]["result"];
        case "tabs.frames":
          return [0, 1] as HostMethods[M]["result"];
        case "tabs.evaluate":
          return { ok: true } as HostMethods[M]["result"];
        case "tabs.screenshot":
          return { base64: "iVBORw0KGgo=" } as HostMethods[M]["result"];
        default:
          return null as HostMethods[M]["result"];
      }
    },
    on<E extends HostEventName>(event: E, listener: (payload: HostEvents[E]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener as (p: unknown) => void);
      return () => set!.delete(listener as (p: unknown) => void);
    },
    setRequestHandler(handler) {
      requestHandler = handler;
    },
  };

  return {
    bridge,
    calls,
    emit<E extends HostEventName>(event: E, payload: HostEvents[E]) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    invokeRequest: (method: string, params: unknown) => requestHandler?.(method, params),
  };
}

describe("createDesktopPlatform", () => {
  it("closes tabs through the host bridge", async () => {
    const { bridge, calls } = createFakeBridge();
    const storage = { get: async () => ({}), set: async () => {}, remove: async () => {} };
    await createDesktopPlatform({ bridge, storage, loadPageRuntime: async () => "" }).tabs.close(4);
    expect(calls).toEqual([{ method: "tabs.close", params: { tabId: 4 } }]);
  });

  it("forwards tabs, indicator, screenshot, and core.request through the host bridge", async () => {
    const fake = createFakeBridge();
    const store = new Map<string, unknown>();
    const platform = createDesktopPlatform({
      bridge: fake.bridge,
      storage: {
        async get(keys) {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
        async remove(keys) {
          for (const k of keys) store.delete(k);
        },
      },
      loadPageRuntime: async () => "window.__loopin = {};",
    });

    expect(platform.tabAccess).toBe("permanent");
    expect(platform.tabSharing).toBe("everyTab");
    expect(await platform.tabs.sessionId()).toBe("sess-1");
    expect(await platform.tabs.list()).toHaveLength(1);
    expect(await platform.captureScreenshot(1, "jpeg", 80)).toBe("iVBORw0KGgo=");

    await platform.toolbar.render(1, {
      mode: "connecting",
      dot: { color: "#22c55e", pulse: true },
      badgeText: "2",
      badgeColor: "#111111",
      title: "Connected",
      pulsePhase: 1,
    });

    const onUpdated = vi.fn();
    platform.tabs.onUpdated(onUpdated);
    fake.emit("tabs.updated", {
      tabId: 1,
      changeInfo: { title: "Updated" },
      tab: { tabId: 1, windowId: 1, url: "https://example.com/", title: "Updated", status: "complete", active: true },
    });
    expect(onUpdated).toHaveBeenCalledOnce();

    platform.channel.onRequest(async () => ({ ok: true }) as never);
    expect(await fake.invokeRequest("core.request", { request: { type: "get_state" } })).toEqual({ ok: true });
  });
});
