// Cloud Run HTTP + WebSocket entrypoint for Browsish on Google Cloud.
// Bridges Node 22 `http.Server` (with streaming bodies and `ws` upgrades) to GcpControlPlaneRouter.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadGcpConfig, type GcpConfig } from "./config.ts";
import { GceRestComputeApi, GceVmPoolManager, type ComputeApiClient } from "./compute/gce_pool.ts";
import { MemoryControlPlaneStore } from "./db/memory_store.ts";
import { PostgresStore, type ControlPlaneStore } from "./db/store.ts";
import { GcpInstanceManager } from "./runtime/instance_manager.ts";
import { GcpControlPlaneRouter } from "./runtime/router.ts";
import { GcpWebSocketProxy } from "./runtime/ws_proxy.ts";
import { GcsObjectStore } from "./storage/gcs.ts";
import { MemoryObjectStore, type ObjectStore } from "@browsish/control-plane/object_store";

function buildRequestUrl(req: IncomingMessage, fallbackOrigin: string): string {
  const protoHeader = (req.headers["x-forwarded-proto"] || "").toString().split(",")[0].trim();
  const proto = protoHeader === "https" || protoHeader === "http" ? protoHeader : fallbackOrigin.startsWith("https://") ? "https" : "http";
  const host = (req.headers["x-forwarded-host"] || req.headers.host || "localhost").toString().split(",")[0].trim();
  return `${proto}://${host}${req.url || "/"}`;
}

function incomingToWebRequest(req: IncomingMessage, fallbackOrigin: string): Request {
  const url = buildRequestUrl(req, fallbackOrigin);
  const method = req.method || "GET";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
  };
  if (hasBody) {
    init.body = Readable.toWeb(req) as unknown as BodyInit;
    init.duplex = "half";
  }
  return new Request(url, init);
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  const headersObj: Record<string, string | string[]> = {};
  const setCookies =
    typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];

  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    headersObj[key] = value;
  });
  if (setCookies.length > 0) {
    headersObj["set-cookie"] = setCookies;
  }

  res.writeHead(webRes.status, webRes.statusText, headersObj);
  if (!webRes.body) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(webRes.body as unknown as import("node:stream/web").ReadableStream);
  await pipeline(nodeStream, res).catch(() => {
    if (!res.writableEnded) res.end();
  });
}

export interface GcpServerHandle {
  server: http.Server;
  router: GcpControlPlaneRouter;
  instances: GcpInstanceManager;
  pool: GceVmPoolManager;
  wsProxy: GcpWebSocketProxy;
  store: ControlPlaneStore;
  bucket: ObjectStore;
  close(): Promise<void>;
}

export function createGcpServer(deps: {
  config: GcpConfig;
  store: ControlPlaneStore;
  bucket: ObjectStore;
  compute: ComputeApiClient;
  fetchFn?: typeof fetch;
}): GcpServerHandle {
  const pool = new GceVmPoolManager({
    config: deps.config,
    store: deps.store,
    compute: deps.compute,
  });
  const instances = new GcpInstanceManager({
    config: deps.config,
    store: deps.store,
    bucket: deps.bucket,
    pool,
    fetchFn: deps.fetchFn,
  });
  const wsProxy = new GcpWebSocketProxy(instances);
  const router = new GcpControlPlaneRouter({
    config: deps.config,
    store: deps.store,
    bucket: deps.bucket,
    instances,
    fetchFn: deps.fetchFn,
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const webReq = incomingToWebRequest(req, deps.config.publicOrigin);
        const webRes = await router.handleHttp(webReq);
        await writeWebResponse(res, webRes);
      } catch (err) {
        console.error("Unhandled HTTP error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        if (!res.writableEnded) {
          res.end("Internal server error\n");
        }
      }
    })();
  });

  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      try {
        const webReq = incomingToWebRequest(req, deps.config.publicOrigin);
        const auth = await router.authorizeWsUpgrade(webReq);
        if (!auth.ok) {
          wsProxy.rejectUpgrade(socket, auth.status, auth.message);
          return;
        }
        wsProxy.proxyToVm({
          req,
          socket,
          head,
          ...auth.target,
        });
      } catch (err) {
        console.error("Unhandled WS upgrade error:", err);
        wsProxy.rejectUpgrade(socket, 500, "Internal error");
      }
    })();
  });

  let reconcileTimer: NodeJS.Timeout | null = null;
  if (deps.config.reconcileIntervalMs > 0) {
    reconcileTimer = setInterval(() => {
      void instances.reconcileAll().catch((err) => {
        console.error("Background reconcileAll failed:", err);
      });
    }, deps.config.reconcileIntervalMs);
    reconcileTimer.unref();
  }

  return {
    server,
    router,
    instances,
    pool,
    wsProxy,
    store: deps.store,
    bucket: deps.bucket,
    async close() {
      if (reconcileTimer) clearInterval(reconcileTimer);
      wsProxy.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await deps.store.close();
    },
  };
}

async function main(): Promise<void> {
  const config = loadGcpConfig(process.env);
  const store: ControlPlaneStore = config.databaseUrl
    ? new PostgresStore(config.databaseUrl)
    : new MemoryControlPlaneStore();
  await store.migrate();

  const bucket: ObjectStore = config.gcsBucket
    ? new GcsObjectStore(config.gcsBucket)
    : new MemoryObjectStore();

  const compute = new GceRestComputeApi(config.gcpProject, config.gcpRegion);
  const handle = createGcpServer({ config, store, bucket, compute });

  await new Promise<void>((resolve) => {
    handle.server.listen(config.port, config.host, () => resolve());
  });
  console.log(
    `browsish-gcp control plane listening on http://${config.host}:${config.port} ` +
      `(project=${config.gcpProject || "local"} zone=${config.gcpZone} warmPool=${config.warmPoolSize})`,
  );

  // Trigger initial warm-pool check asynchronously on startup (non-blocking for Cloud Run readiness).
  if (config.gcpProject && config.warmPoolSize > 0) {
    handle.pool.triggerReplenish();
  }

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully…`);
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Fatal startup error:", err);
    process.exit(1);
  });
}
