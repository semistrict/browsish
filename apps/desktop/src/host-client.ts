import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { TabChangeInfo, TabInfo } from "@loopin/browser-agent";

export type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };

export interface IndicatorState {
  agent?: string;
  dot: string | null;
  badgeText: string;
  badgeColor: string;
  title: string;
  pulsePhase: number;
}

export interface HostMethods {
  "tabs.sessionId": { params: Record<string, never>; result: string };
  "tabs.list": { params: Record<string, never>; result: TabInfo[] };
  "tabs.get": { params: { tabId: number }; result: TabInfo };
  "tabs.active": { params: Record<string, never>; result: TabInfo | null };
  "tabs.create": { params: { url: string; active?: boolean }; result: TabInfo };
  "tabs.navigate": { params: { tabId: number; url: string }; result: null };
  "tabs.activate": { params: { tabId: number }; result: null };
  "tabs.close": { params: { tabId: number }; result: null };
  "tabs.frames": { params: { tabId: number }; result: number[] };
  "tabs.evaluate": {
    params: { tabId: number; body: string; args: { [name: string]: JSONValue }; frameId?: number };
    result: JSONValue;
  };
  "tabs.screenshot": {
    params: { tabId: number; format: "png" | "jpeg"; quality?: number };
    result: { base64: string };
  };
  "indicator.set": { params: { tabId: number | null; state: IndicatorState | null }; result: null };
  "clipboard.writeText": { params: { text: string }; result: null };
  "popup.open": { params: Record<string, never>; result: null };
  "popup.close": { params: Record<string, never>; result: null };
  "popup.notifyStateChanged": { params: Record<string, never>; result: null };
  "debug.snapshotSurface": { params: { surface: "chrome" | "popup" }; result: { base64: string } };
  "host.quit": { params: Record<string, never>; result: null };
}

export type HostMethod = keyof HostMethods;

export interface HostEvents {
  "host.ready": { sessionId: string; tabs: TabInfo[]; platform: string };
  "tabs.updated": { tabId: number; changeInfo: TabChangeInfo; tab: TabInfo };
  "tabs.removed": { tabId: number };
  "host.closed": Record<string, never>;
}

export type HostEventName = keyof HostEvents;

export interface HostBridgeLike {
  call<M extends HostMethod>(
    method: M,
    ...args: HostMethods[M]["params"] extends Record<string, never> ? [] : [HostMethods[M]["params"]]
  ): Promise<HostMethods[M]["result"]>;
  on<E extends HostEventName>(event: E, listener: (payload: HostEvents[E]) => void): () => void;
  setRequestHandler(
    handler: ((method: string, params: unknown) => Promise<unknown>) | null,
  ): void;
}

export interface SpawnHostOptions {
  binaryPath: string;
  uiDir: string;
  profileDir: string;
  profileId?: string;
  initialUrls?: readonly string[];
  width?: number;
  height?: number;
  hidden?: boolean;
  stderr?: "inherit" | "pipe" | "ignore";
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

/**
 * Bidirectional NDJSON-RPC client over stdio to the native Rust `loopin-host` process.
 */
export class LoopinHostClient implements HostBridgeLike {
  readonly process: ChildProcess;
  readonly ready: Promise<HostEvents["host.ready"]>;
  readonly closed: Promise<number | null>;

  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private listeners = new Map<string, Set<(payload: unknown) => void>>();
  private requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
  private isClosed = false;

  constructor(options: SpawnHostOptions) {
    const args: string[] = [
      "--ui-dir",
      options.uiDir,
      "--profile-dir",
      options.profileDir,
    ];
    if (options.profileId) {
      args.push("--profile-id", options.profileId);
    }
    if (options.width) {
      args.push("--width", String(options.width));
    }
    if (options.height) {
      args.push("--height", String(options.height));
    }
    if (options.hidden) {
      args.push("--hidden");
    }
    for (const url of options.initialUrls ?? []) {
      args.push("--initial-url", url);
    }

    const child = spawn(options.binaryPath, args, {
      stdio: ["pipe", "pipe", options.stderr ?? "inherit"],
    });
    this.process = child;

    let resolveReady!: (payload: HostEvents["host.ready"]) => void;
    let rejectReady!: (err: Error) => void;
    this.ready = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    let resolveClosed!: (code: number | null) => void;
    this.closed = new Promise((res) => {
      resolveClosed = res;
    });

    let readySettled = false;

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      // Event from host
      if (typeof msg.event === "string") {
        if (msg.event === "host.ready" && !readySettled) {
          readySettled = true;
          resolveReady(msg.params as HostEvents["host.ready"]);
        }
        this.emit(msg.event, msg.params);
        return;
      }

      // Incoming RPC request from host (e.g. popup's `core.request`)
      if (typeof msg.method === "string" && typeof msg.id === "string") {
        void this.handleHostRequest(msg.id, msg.method, msg.params);
        return;
      }

      // Reply to a Node -> Host RPC call
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (typeof msg.error === "string") {
          slot.reject(new Error(msg.error));
        } else {
          slot.resolve(msg.result);
        }
      }
    });

    child.on("error", (err) => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(err);
      }
      this.failAllPending(err);
    });

    child.on("exit", (code, signal) => {
      this.isClosed = true;
      const err = new Error(
        `loopin-host exited before replying (${signal ? `signal ${signal}` : `code ${code}`})`,
      );
      if (!readySettled) {
        readySettled = true;
        rejectReady(err);
      }
      this.failAllPending(err);
      this.emit("host.closed", {});
      resolveClosed(code);
    });
  }

  setRequestHandler(
    handler: ((method: string, params: unknown) => Promise<unknown>) | null,
  ): void {
    this.requestHandler = handler;
  }

  call<M extends HostMethod>(
    method: M,
    ...args: HostMethods[M]["params"] extends Record<string, never> ? [] : [HostMethods[M]["params"]]
  ): Promise<HostMethods[M]["result"]> {
    if (this.isClosed || !this.process.stdin || this.process.stdin.destroyed) {
      return Promise.reject(new Error("loopin-host is not running"));
    }
    const id = this.nextId++;
    const params = args[0] ?? {};
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.writeLine({ id, method, params });
    });
  }

  on<E extends HostEventName>(event: E, listener: (payload: HostEvents[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  async quit(): Promise<void> {
    if (this.isClosed) return;
    try {
      await this.call("host.quit");
    } catch {
      // Fall through to process termination if pipe already closed.
    }
    const exited = await Promise.race([
      this.closed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    if (!exited && !this.isClosed) {
      this.process.kill("SIGTERM");
    }
  }

  private emit(event: string, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      fn(payload);
    }
  }

  private async handleHostRequest(id: string, method: string, params: unknown): Promise<void> {
    if (!this.requestHandler) {
      this.writeLine({ id, error: `No handler registered for ${method}` });
      return;
    }
    try {
      const result = await this.requestHandler(method, params);
      this.writeLine({ id, result: result ?? null });
    } catch (err) {
      this.writeLine({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private writeLine(payload: unknown): void {
    if (this.isClosed || !this.process.stdin || this.process.stdin.destroyed) return;
    this.process.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private failAllPending(err: Error): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const slot of all) {
      slot.reject(err);
    }
  }
}
