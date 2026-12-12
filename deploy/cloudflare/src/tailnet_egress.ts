// Tailscale exit-node egress driver for Cloudflare Durable Objects (/do).
// Reuses the user's existing UserAccount Tailscale config (authKey + exitNode) with
// zero duplicate configuration, running ts2021 + DERP + WireGuard + smoltcp + rustls
// inside our compact pure-Rust WASM module over cloudflare:sockets TLS streams.

import { connect } from "cloudflare:sockets";
import type { AccountTailscaleInternalConfig } from "./user_account.ts";
import { sanitizeTailscaleHostname } from "./tailscale.ts";
import wasmModule from "./tailnet_wasm/browsish_tailnet_wasm_bg.wasm";
import { initSync, WasmTailnet } from "./tailnet_wasm/browsish_tailnet_wasm.js";

const CONTROL_HOST = "controlplane.tailscale.com";
const CONTROL_KEY_URL = `https://${CONTROL_HOST}/key?v=106`;
const CONFIG_REFRESH_MS = 10_000;
const TUNNEL_READY_TIMEOUT_MS = 15_000;
const ACTIVE_TICK_MS = 15;
const IDLE_TICK_MS = 5_000;
const META_KEYS_STORAGE = "tailscale_do_keys_v1";

let wasmInitialized = false;
let cachedControlPubMkey: string | null = null;

function ensureWasmInit(): void {
  if (wasmInitialized) return;
  initSync({ module: wasmModule });
  wasmInitialized = true;
}

async function sha256HexPrefix(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchControlPublicKey(): Promise<string> {
  if (cachedControlPubMkey) return cachedControlPubMkey;
  const resp = await fetch(CONTROL_KEY_URL, {
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`tailscale /key HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { publicKey?: string };
  if (!data.publicKey || !data.publicKey.startsWith("mkey:")) {
    throw new Error("tailscale /key missing mkey publicKey");
  }
  cachedControlPubMkey = data.publicKey;
  return data.publicKey;
}

interface StoredDeviceKeys {
  authKeyHash: string;
  machineKeyHex: string;
  nodeKeyHex: string;
  discoKeyHex: string;
}

interface PendingRequestEntry {
  resolve: (resp: Response) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

interface HttpResponseMeta {
  id: number;
  ok: boolean;
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  error?: string | null;
}

export interface TailnetEgressStatus {
  enabled: boolean;
  configured: boolean;
  exitNode: string;
  tunnelReady: boolean;
  engine?: Record<string, unknown> | null;
  error?: string | null;
}

export interface TailnetEgressDeps {
  hostnameSeed: string;
  getAccountConfig: () => Promise<AccountTailscaleInternalConfig | null>;
  readMeta: (key: string) => string | null;
  writeMeta: (key: string, value: string) => void;
  waitUntil: (p: Promise<unknown>) => void;
}

export class TailnetEgressManager {
  private readonly deps: TailnetEgressDeps;
  private cachedCfg: AccountTailscaleInternalConfig | null = null;
  private cfgFetchedAt = 0;

  private engine: WasmTailnet | null = null;
  private activeAuthKey = "";
  private activeExitNode = "";
  private generation = 0;

  private controlSocket: Socket | null = null;
  private controlWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private derpSocket: Socket | null = null;
  private derpWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private derpRegion = 0;
  private derpHost = "";

  private bootPromise: Promise<void> | null = null;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private pending = new Map<number, PendingRequestEntry>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private tickMode: "none" | "active" | "idle" = "none";
  private lastError: string | null = null;

  constructor(deps: TailnetEgressDeps) {
    this.deps = deps;
  }

  /** Refreshes the user's shared Account Tailscale config from UserAccount DO. */
  async refreshConfig(force = false): Promise<AccountTailscaleInternalConfig | null> {
    const now = Date.now();
    if (!force && this.cfgFetchedAt > 0 && now - this.cfgFetchedAt < CONFIG_REFRESH_MS) {
      return this.cachedCfg;
    }
    try {
      const cfg = await this.deps.getAccountConfig();
      this.cachedCfg = cfg;
      this.cfgFetchedAt = now;
    } catch (err) {
      console.warn("[browsish-do-ts] failed to read UserAccount Tailscale config:", err);
      this.cfgFetchedAt = now;
    }
    return this.cachedCfg;
  }

  /** Returns live Tailscale status for /do/api/status. */
  getStatus(): TailnetEgressStatus {
    const cfg = this.cachedCfg;
    let engineStatus: Record<string, unknown> | null = null;
    let tunnelReady = false;
    if (this.engine) {
      try {
        engineStatus = JSON.parse(this.engine.status_json()) as Record<string, unknown>;
        tunnelReady = this.engine.is_tunnel_ready();
      } catch {}
    }
    const configured = Boolean(cfg?.configured && cfg.authKey);
    const exitNode = cfg?.exitNode ?? "";
    return {
      enabled: configured && Boolean(exitNode),
      configured,
      exitNode,
      tunnelReady,
      engine: engineStatus,
      error: this.lastError,
    };
  }

  /**
   * Kitesurf ExternalOutbound fetch hook.
   * Transparently routes through the user's configured Tailscale exit node when enabled,
   * or falls back to direct Cloudflare Worker fetch when Tailscale / exit node is not set.
   */
  async fetch(request: Request): Promise<Response> {
    // WebSocket upgrades stay on native fetch for now.
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      return fetch(request);
    }
    const urlObj = new URL(request.url);
    // Never tunnel local/loopback fixture fetches through Tailscale.
    if (
      urlObj.hostname === "127.0.0.1" ||
      urlObj.hostname === "localhost" ||
      urlObj.hostname === "[::1]"
    ) {
      return fetch(request);
    }

    const cfg = await this.refreshConfig(false);
    if (!cfg || !cfg.configured || !cfg.authKey || !cfg.exitNode) {
      if (this.engine) {
        this.teardown("tailscale exit node disabled");
      }
      return fetch(request);
    }

    await this.ensureTunnelReady(cfg);
    return this.executeOverTunnel(request);
  }

  private async ensureTunnelReady(cfg: AccountTailscaleInternalConfig): Promise<void> {
    if (
      this.engine &&
      this.activeAuthKey === cfg.authKey &&
      this.controlSocket !== null
    ) {
      if (this.activeExitNode !== cfg.exitNode) {
        this.activeExitNode = cfg.exitNode;
        this.engine.set_exit_node(cfg.exitNode);
        this.maybeConnectDesiredDerp(this.generation);
      }
      if (this.engine.is_tunnel_ready()) {
        return;
      }
      return this.waitForReady(TUNNEL_READY_TIMEOUT_MS);
    }

    if (this.bootPromise) {
      await this.bootPromise;
      if (this.engine?.is_tunnel_ready()) return;
      return this.waitForReady(TUNNEL_READY_TIMEOUT_MS);
    }

    this.bootPromise = this.startTunnel(cfg).finally(() => {
      this.bootPromise = null;
    });
    await this.bootPromise;
    if (this.engine?.is_tunnel_ready()) return;
    return this.waitForReady(TUNNEL_READY_TIMEOUT_MS);
  }

  private waitForReady(timeoutMs: number): Promise<void> {
    if (this.engine?.is_tunnel_ready()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        const st = this.engine ? this.engine.status_json() : "no-engine";
        reject(new Error(`tailscale exit-node tunnel timed out after ${timeoutMs}ms (${st})`));
      }, timeoutMs);
      const onResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      const onReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.readyWaiters.push({ resolve: onResolve, reject: onReject });
    });
  }

  private resolveReadyWaiters(): void {
    if (this.readyWaiters.length === 0) return;
    const list = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const w of list) w.resolve();
  }

  private rejectReadyWaiters(err: Error): void {
    if (this.readyWaiters.length === 0) return;
    const list = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const w of list) w.reject(err);
  }

  private loadDeviceKeys(authKeyHash: string): StoredDeviceKeys | null {
    const raw = this.deps.readMeta(META_KEYS_STORAGE);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredDeviceKeys>;
      if (
        parsed.authKeyHash === authKeyHash &&
        typeof parsed.machineKeyHex === "string" &&
        typeof parsed.nodeKeyHex === "string" &&
        typeof parsed.discoKeyHex === "string"
      ) {
        return parsed as StoredDeviceKeys;
      }
    } catch {}
    return null;
  }

  private async startTunnel(cfg: AccountTailscaleInternalConfig): Promise<void> {
    this.teardown("restarting tailscale tunnel");
    ensureWasmInit();

    const gen = ++this.generation;
    this.activeAuthKey = cfg.authKey;
    this.activeExitNode = cfg.exitNode;
    this.lastError = null;

    const [controlPubMkey, authKeyHash] = await Promise.all([
      fetchControlPublicKey(),
      sha256HexPrefix(cfg.authKey),
    ]);
    if (gen !== this.generation) return;

    const saved = this.loadDeviceKeys(authKeyHash);
    const hostname = sanitizeTailscaleHostname(`do-${this.deps.hostnameSeed}`);
    const engine = new WasmTailnet(
      JSON.stringify({
        machineKeyHex: saved?.machineKeyHex ?? "",
        nodeKeyHex: saved?.nodeKeyHex ?? "",
        discoKeyHex: saved?.discoKeyHex ?? "",
        hostname,
        authKey: cfg.authKey,
        controlPubMkey,
        exitNode: cfg.exitNode,
        nowMs: Date.now(),
      }),
    );
    if (!saved) {
      const exported = JSON.parse(engine.export_keys_json()) as Omit<
        StoredDeviceKeys,
        "authKeyHash"
      >;
      this.deps.writeMeta(
        META_KEYS_STORAGE,
        JSON.stringify({ authKeyHash, ...exported }),
      );
    }

    this.engine = engine;
    engine.start_control(CONTROL_HOST);

    const sock = connect(
      { hostname: CONTROL_HOST, port: 443 },
      { secureTransport: "on", allowHalfOpen: false },
    );
    this.controlSocket = sock;
    this.controlWriter = sock.writable.getWriter();
    this.flushControlOutput(gen);
    this.updateTickTimer();

    this.deps.waitUntil(this.pumpControlReader(gen, sock));
  }

  private async pumpControlReader(gen: number, sock: Socket): Promise<void> {
    const reader = sock.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (gen !== this.generation || !this.engine) break;
        if (done) {
          this.handleFatalTunnelError(gen, new Error("tailscale control stream closed"));
          break;
        }
        if (value && value.byteLength > 0) {
          this.engine.feed_control(value);
          this.flushControlOutput(gen);
          this.maybeConnectDesiredDerp(gen);
          this.tickAndFlush(gen);
        }
      }
    } catch (err) {
      if (gen === this.generation) {
        this.handleFatalTunnelError(
          gen,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }

  private maybeConnectDesiredDerp(gen: number): void {
    if (gen !== this.generation || !this.engine) return;
    const raw = this.engine.desired_derp_json();
    if (!raw) return;
    let target: { regionId: number; host: string; port: number };
    try {
      target = JSON.parse(raw);
    } catch {
      return;
    }
    if (
      this.derpSocket &&
      this.derpRegion === target.regionId &&
      this.derpHost === target.host
    ) {
      return;
    }

    // Close any prior DERP socket.
    this.closeDerpSocket();
    this.derpRegion = target.regionId;
    this.derpHost = target.host;

    this.engine.start_derp(target.regionId, target.host, target.port, Date.now());
    this.flushControlOutput(gen); // sends PreferredDERP lite map update

    const sock = connect(
      { hostname: target.host, port: target.port },
      { secureTransport: "on", allowHalfOpen: false },
    );
    this.derpSocket = sock;
    this.derpWriter = sock.writable.getWriter();
    this.flushDerpOutput(gen);
    this.deps.waitUntil(this.pumpDerpReader(gen, sock));
  }

  private async pumpDerpReader(gen: number, sock: Socket): Promise<void> {
    const reader = sock.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (gen !== this.generation || !this.engine || this.derpSocket !== sock) break;
        if (done) {
          this.closeDerpSocket();
          this.handleFatalTunnelError(gen, new Error("tailscale DERP connection closed"));
          break;
        }
        if (value && value.byteLength > 0) {
          this.engine.feed_derp(value, Date.now());
          this.tickAndFlush(gen);
        }
      }
    } catch (err) {
      if (gen === this.generation && this.derpSocket === sock) {
        this.closeDerpSocket();
        this.handleFatalTunnelError(
          gen,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }

  private flushControlOutput(gen: number): void {
    if (gen !== this.generation || !this.engine || !this.controlWriter) return;
    const out = this.engine.take_control_output();
    if (out.byteLength === 0) return;
    this.controlWriter.write(out).catch((err) => {
      if (gen === this.generation) {
        this.handleFatalTunnelError(
          gen,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
  }

  private flushDerpOutput(gen: number): void {
    if (gen !== this.generation || !this.engine || !this.derpWriter) return;
    const out = this.engine.take_derp_output();
    if (out.byteLength === 0) return;
    this.derpWriter.write(out).catch((err) => {
      if (gen === this.generation) {
        this.handleFatalTunnelError(
          gen,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
  }

  private tickAndFlush(gen: number): void {
    if (gen !== this.generation || !this.engine) return;
    this.engine.tick(Date.now());
    this.flushControlOutput(gen);
    this.flushDerpOutput(gen);

    if (this.engine.is_tunnel_ready()) {
      this.resolveReadyWaiters();
    }

    for (;;) {
      const metaJson = this.engine.poll_completed_meta_json();
      if (!metaJson) break;
      const meta = JSON.parse(metaJson) as HttpResponseMeta;
      const body = this.engine.take_completed_body(meta.id);
      const entry = this.pending.get(meta.id);
      if (!entry) continue;
      this.pending.delete(meta.id);
      entry.cleanupAbort?.();
      if (!meta.ok) {
        entry.reject(new Error(meta.error || "tailscale HTTP request failed"));
      } else {
        entry.resolve(buildWebResponse(meta, body));
      }
    }

    this.updateTickTimer();
  }

  private updateTickTimer(): void {
    const needsFastTick =
      this.engine !== null &&
      (this.pending.size > 0 || !this.engine.is_tunnel_ready());
    const desiredMode: "none" | "active" | "idle" = !this.engine
      ? "none"
      : needsFastTick
        ? "active"
        : "idle";
    if (desiredMode === this.tickMode) return;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.tickMode = desiredMode;
    if (desiredMode === "none") return;
    const gen = this.generation;
    const interval = desiredMode === "active" ? ACTIVE_TICK_MS : IDLE_TICK_MS;
    this.tickTimer = setInterval(() => {
      if (gen !== this.generation || !this.engine) return;
      this.tickAndFlush(gen);
    }, interval);
  }

  private async executeOverTunnel(request: Request): Promise<Response> {
    const engine = this.engine;
    const gen = this.generation;
    if (!engine) {
      throw new Error("tailscale tunnel unavailable");
    }

    const headers: Array<[string, string]> = [];
    request.headers.forEach((v, k) => {
      headers.push([k, v]);
    });

    let bodyBytes: Uint8Array = new Uint8Array(0);
    if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
      bodyBytes = new Uint8Array(await request.arrayBuffer());
    }
    if (gen !== this.generation || this.engine !== engine) {
      throw new Error("tailscale tunnel reset while preparing request");
    }

    const reqId = engine.start_request(
      JSON.stringify({
        url: request.url,
        method: request.method,
        headers,
        timeoutMs: 25_000,
      }),
      bodyBytes,
      Date.now(),
    );

    const responsePromise = new Promise<Response>((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      if (request.signal) {
        if (request.signal.aborted) {
          engine.cancel_request(reqId);
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        const onAbort = () => {
          this.pending.delete(reqId);
          if (this.engine === engine) {
            engine.cancel_request(reqId);
          }
          reject(new DOMException("The operation was aborted.", "AbortError"));
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => request.signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(reqId, { resolve, reject, cleanupAbort });
    });

    this.tickAndFlush(gen);
    return responsePromise;
  }

  private handleFatalTunnelError(gen: number, err: Error): void {
    if (gen !== this.generation) return;
    console.warn("[browsish-do-ts] tunnel error:", err.message);
    this.lastError = err.message;
    this.teardown(err.message);
  }

  private closeDerpSocket(): void {
    const w = this.derpWriter;
    this.derpWriter = null;
    if (w) {
      w.close().catch(() => {});
      try {
        w.releaseLock();
      } catch {}
    }
    const s = this.derpSocket;
    this.derpSocket = null;
    if (s) {
      s.close().catch(() => {});
    }
    this.derpRegion = 0;
    this.derpHost = "";
  }

  private teardown(reason: string): void {
    this.generation += 1;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.tickMode = "none";

    this.closeDerpSocket();
    const cw = this.controlWriter;
    this.controlWriter = null;
    if (cw) {
      cw.close().catch(() => {});
      try {
        cw.releaseLock();
      } catch {}
    }
    const cs = this.controlSocket;
    this.controlSocket = null;
    if (cs) {
      cs.close().catch(() => {});
    }

    if (this.engine) {
      try {
        this.engine.free();
      } catch {}
      this.engine = null;
    }
    this.activeAuthKey = "";
    this.activeExitNode = "";

    const err = new Error(reason);
    this.rejectReadyWaiters(err);
    for (const [, entry] of this.pending) {
      entry.cleanupAbort?.();
      entry.reject(err);
    }
    this.pending.clear();
  }
}

function buildWebResponse(meta: HttpResponseMeta, rawBody: Uint8Array): Response {
  const headers = new Headers();
  let contentEncoding = "";
  for (const [k, v] of meta.headers) {
    if (k.toLowerCase() === "content-encoding") {
      contentEncoding = v.trim().toLowerCase();
      continue;
    }
    try {
      headers.append(k, v);
    } catch {}
  }

  // Null-body statuses must pass null body to Web Response constructor.
  if (
    meta.status === 101 ||
    meta.status === 204 ||
    meta.status === 205 ||
    meta.status === 304
  ) {
    return new Response(null, {
      status: meta.status,
      statusText: meta.statusText,
      headers,
    });
  }

  if (
    (contentEncoding === "gzip" || contentEncoding === "x-gzip") &&
    rawBody.byteLength > 0 &&
    typeof DecompressionStream === "function"
  ) {
    headers.delete("content-length");
    const stream = new Response(rawBody as BodyInit).body!.pipeThrough(
      new DecompressionStream("gzip"),
    );
    return new Response(stream, {
      status: meta.status,
      statusText: meta.statusText,
      headers,
    });
  }

  if (contentEncoding && contentEncoding !== "identity") {
    headers.set("content-encoding", contentEncoding);
  }
  return new Response(rawBody as BodyInit, {
    status: meta.status,
    statusText: meta.statusText,
    headers,
  });
}
