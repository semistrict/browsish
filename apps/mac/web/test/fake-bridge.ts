/**
 * An in-memory stand-in for the app's native bridge, following its contract in host-bridge.ts:
 * JSON storage, tabs whose page worlds are plain objects, evaluation with `callAsyncJavaScript`
 * semantics, and the native error messages.
 */
import type {
  HostBridge,
  HostEvent,
  HostEvents,
  HostMethod,
  HostParams,
  HostResult,
  IndicatorState,
  JSONValue,
  TabInfo,
} from "../src/host-bridge";

export interface FakeTab extends TabInfo {
  /** The tab's main-frame page world: what `window` is for evaluated code. */
  world: Record<string, unknown>;
  /** Optional subframe page worlds keyed by non-zero frameId. */
  subframes?: Map<number, Record<string, unknown>>;
}

export class FakeBridge implements HostBridge {
  readonly storage = new Map<string, JSONValue>();
  readonly tabs = new Map<number, FakeTab>();
  readonly calls: Array<{ method: HostMethod; params: unknown }> = [];
  readonly indicators = new Map<number | null, IndicatorState | null>();
  readonly clipboard: string[] = [];
  sessionId = "launch-1";
  activeTabId: number | null = null;
  popupClosed = 0;
  /** What the agent page's `__loopinCore` answers `core.request` with, when the test wires one. */
  core: ((request: JSONValue) => Promise<JSONValue>) | null = null;
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();

  openTab(tabId: number, url: string, title = "Page"): FakeTab {
    const tab: FakeTab = { tabId, windowId: 1, url, title, status: "complete", active: false, world: {} };
    this.tabs.set(tabId, tab);
    return tab;
  }

  emit<E extends HostEvent>(event: E, payload: HostEvents[E]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  readonly on: HostBridge["on"] = (event, listener) => {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (payload: unknown) => void);
    return () => set.delete(listener as (payload: unknown) => void);
  };

  readonly call: HostBridge["call"] = async (method, ...[params]) => {
    this.calls.push({ method, params });
    // Params cross the real bridge as JSON.
    return this.handle(method, JSON.parse(JSON.stringify(params ?? {}))) as never;
  };

  callsTo<M extends HostMethod>(method: M): Array<HostParams<M>> {
    return this.calls.filter((c) => c.method === method).map((c) => c.params as HostParams<M>);
  }

  private requireTab(tabId: number): FakeTab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`No tab with id ${tabId}`);
    return tab;
  }

  private info(tab: FakeTab): TabInfo {
    const { world: _world, subframes: _subframes, ...info } = tab;
    return { ...info, active: tab.tabId === this.activeTabId };
  }

  private async handle(method: HostMethod, params: any): Promise<HostResult<HostMethod>> {
    switch (method) {
      case "storage.get":
        return Object.fromEntries(
          (params.keys as string[]).filter((k) => this.storage.has(k)).map((k) => [k, this.storage.get(k)!]),
        );
      case "storage.set":
        for (const [k, v] of Object.entries(params.items as Record<string, JSONValue>)) this.storage.set(k, v);
        this.emit("storage.changed", { keys: Object.keys(params.items) });
        return null;
      case "storage.remove":
        for (const k of params.keys as string[]) this.storage.delete(k);
        this.emit("storage.changed", { keys: params.keys });
        return null;
      case "tabs.sessionId":
        return this.sessionId;
      case "tabs.list":
        return [...this.tabs.values()].map((t) => this.info(t));
      case "tabs.get":
        return this.info(this.requireTab(params.tabId));
      case "tabs.active":
        return this.activeTabId === null ? null : this.info(this.requireTab(this.activeTabId));
      case "tabs.create": {
        const tab = this.openTab(Math.max(0, ...this.tabs.keys()) + 1, params.url);
        if (params.active !== false) this.activeTabId = tab.tabId;
        return this.info(tab);
      }
      case "tabs.navigate":
        this.requireTab(params.tabId).url = params.url;
        return null;
      case "tabs.activate":
        this.requireTab(params.tabId);
        this.activeTabId = params.tabId;
        return null;
      case "tabs.frames": {
        const tab = this.requireTab(params.tabId);
        return [0, ...(tab.subframes ? [...tab.subframes.keys()].sort((a, b) => a - b) : [])];
      }
      case "tabs.evaluate": {
        const tab = this.requireTab(params.tabId);
        const frameId: number = params.frameId ?? 0;
        const world = frameId === 0 ? tab.world : tab.subframes?.get(frameId);
        if (!world) throw new Error(`The frame targeted in tab ${tab.tabId} no longer exists`);
        const names = Object.keys(params.args);
        const run = new Function("window", ...names, `return (async () => {\n${params.body}\n})();`);
        try {
          return JSON.parse(JSON.stringify((await run(world, ...names.map((n) => params.args[n]))) ?? null));
        } catch (error) {
          throw new Error(`JavaScript exception in tab ${tab.tabId}: ${(error as Error).message}`);
        }
      }
      case "tabs.screenshot":
        this.requireTab(params.tabId);
        return { base64: `${params.format}:${params.quality ?? "-"}` };
      case "indicator.set":
        if (params.tabId !== null) this.requireTab(params.tabId);
        this.indicators.set(params.tabId, params.state);
        return null;
      case "core.request":
        if (!this.core) throw new Error("The agent core is not ready");
        return this.core(params.request);
      case "clipboard.writeText":
        this.clipboard.push(params.text);
        return null;
      case "popup.close":
        this.popupClosed += 1;
        return null;
    }
  }
}
