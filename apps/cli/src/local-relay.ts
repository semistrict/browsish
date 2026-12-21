/**
 * Local loopback relay server for same-machine agents (zero Cloudflare proxy, zero Bouncer account).
 *
 * Implements the exact encrypted dumb-relay protocol used by `apps/backend` (`GET /ws`,
 * `GET /relay/peers`, `POST /relay/send`), plus local-mode agent instructions (`GET /tab/:shareId`,
 * `GET /skill.md`) and `GET /health`.
 *
 * Security boundaries:
 * - Binds strictly to `127.0.0.1` and validates the `Host` header against loopback (blocks DNS rebinding).
 * - `/relay/peers` and `/relay/send` require `Authorization: Bearer <token>` (0600 local secret).
 * - `/ws` requires either a valid local `token` or an explicit browser extension/app `Origin`
 *   (`chrome-extension://...` or `loopin://app`) so web pages cannot connect (blocks CSWSH).
 * - All browser commands/results still flow through post-quantum E2EE (`EncryptedEnvelope`).
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renderLoopinSkillMarkdown, renderTabInstructionsMarkdown } from "@loopin/mcp-tools";
import {
  BASE32_ALPHABET,
  DEFAULT_LOCAL_RELAY_PORT,
  ExtensionToServerMessageSchema,
  LOCAL_USER_SUB,
  RelaySendRequestSchema,
  derivePreferredBrowserPrefix,
  formatTabShareId,
  isBrowserPrefix,
  parseTabShareId,
  type RelayPeerInfo,
  type RelaySendRequest,
  type RelaySendResponse,
  type ServerToExtensionMessage,
} from "@loopin/protocol";
import { acceptWebSocketUpgrade, rejectUpgrade, type LocalWebSocket } from "./local-ws";

const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const BROWSER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LocalRelayServerOptions {
  /** TCP port on `127.0.0.1`. Pass `0` for an ephemeral port. Defaults to `DEFAULT_LOCAL_RELAY_PORT`. */
  port?: number;
  /** Shared bearer secret protecting `/relay/*` (and optional WS auth). Randomly generated if omitted. */
  token?: string;
  /** Optional idle auto-shutdown timeout in ms (only fires once zero browsers are connected). */
  idleTimeoutMs?: number;
  /** Called when the server shuts down due to idle timeout. */
  onIdleShutdown?: () => void;
}

export interface RunningLocalRelay {
  readonly port: number;
  readonly origin: string;
  readonly token: string;
  readonly server: Server;
  peerCount(): number;
  close(): Promise<void>;
}

interface ConnectedLocalBrowser {
  ws: LocalWebSocket;
  connectionId: string;
  browserId: string;
  browserPrefix: string;
  connectedAt: number;
  evaluationApi?: RelayPeerInfo["evaluationApi"];
}

interface PendingRelayWaiter {
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (response: RelaySendResponse) => void;
}

function constantTimeTokenEquals(actual: string | null, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackHostHeader(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${expectedPort}` ||
    normalized === `localhost:${expectedPort}` ||
    normalized === `[::1]:${expectedPort}` ||
    (expectedPort === 80 && (normalized === "127.0.0.1" || normalized === "localhost"))
  );
}

function isAllowedWsOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  const origin = originHeader.trim().toLowerCase();
  if (origin === "loopin://app") return true;
  if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return true;
  return false;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return null;
  const match = auth.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text);
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function writeText(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export async function createLocalRelayServer(options: LocalRelayServerOptions = {}): Promise<RunningLocalRelay> {
  const token = options.token ?? randomBytes(32).toString("base64url");
  const requestedPort = options.port ?? DEFAULT_LOCAL_RELAY_PORT;

  /** Maps browserId -> assigned 1-char prefix for stability across reconnects. */
  const prefixByBrowserId = new Map<string, string>();
  /** Maps 1-char prefix -> live browser connection. */
  const browsersByPrefix = new Map<string, ConnectedLocalBrowser>();
  const pendingRelayWaiters = new Map<string, PendingRelayWaiter>();

  let boundPort = requestedPort;
  let boundOrigin = `http://127.0.0.1:${boundPort}`;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const resetIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!options.idleTimeoutMs || options.idleTimeoutMs <= 0) return;
    if (browsersByPrefix.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (browsersByPrefix.size > 0) return;
      void close().then(() => options.onIdleShutdown?.());
    }, options.idleTimeoutMs);
    idleTimer.unref?.();
  };

  const assignPrefix = (browserId: string, preferred?: string | null): string => {
    const existing = prefixByBrowserId.get(browserId);
    if (existing) return existing;

    const used = new Set(prefixByBrowserId.values());
    if (preferred && isBrowserPrefix(preferred) && !used.has(preferred)) {
      prefixByBrowserId.set(browserId, preferred);
      return preferred;
    }

    const derived = derivePreferredBrowserPrefix(browserId);
    if (!used.has(derived)) {
      prefixByBrowserId.set(browserId, derived);
      return derived;
    }

    for (const ch of BASE32_ALPHABET) {
      if (!used.has(ch)) {
        prefixByBrowserId.set(browserId, ch);
        return ch;
      }
    }
    // Reclaim an offline browser prefix if all 32 were ever assigned.
    for (const [oldId, oldPrefix] of prefixByBrowserId.entries()) {
      if (!browsersByPrefix.has(oldPrefix)) {
        prefixByBrowserId.delete(oldId);
        prefixByBrowserId.set(browserId, oldPrefix);
        return oldPrefix;
      }
    }
    return derived;
  };

  const sendToBrowser = (ws: LocalWebSocket, message: ServerToExtensionMessage): void => {
    if (!ws.isOpen) return;
    ws.sendText(JSON.stringify(message));
  };

  const failWaitersForConnection = (connectionId: string): void => {
    for (const [envelopeId, waiter] of pendingRelayWaiters.entries()) {
      if (waiter.connectionId !== connectionId) continue;
      clearTimeout(waiter.timer);
      pendingRelayWaiters.delete(envelopeId);
      waiter.resolve({
        ok: false,
        error: {
          code: "PEER_DISCONNECTED",
          message: "Browser disconnected while handling encrypted local relay request.",
        },
      });
    }
  };

  const handleBrowserMessage = (conn: ConnectedLocalBrowser, raw: string | Buffer): void => {
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text === "ping") {
      if (conn.ws.isOpen) conn.ws.sendText("pong");
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      sendToBrowser(conn.ws, { type: "error", message: "Invalid JSON payload" });
      return;
    }
    const parsed = ExtensionToServerMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      sendToBrowser(conn.ws, {
        type: "error",
        message: `Invalid extension message: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      });
      return;
    }

    const msg = parsed.data;
    switch (msg.type) {
      case "tabs:clear_plaintext":
        conn.evaluationApi = msg.evaluationApi;
        return;
      case "browser:announce":
        conn.evaluationApi = msg.evaluationApi;
        return;
      case "relay:response": {
        const waiter = pendingRelayWaiters.get(msg.envelope.envelopeId);
        if (!waiter || waiter.connectionId !== conn.connectionId) return;
        clearTimeout(waiter.timer);
        pendingRelayWaiters.delete(msg.envelope.envelopeId);
        waiter.resolve({ ok: true, envelope: msg.envelope });
        return;
      }
      case "relay:error": {
        const waiter = pendingRelayWaiters.get(msg.envelopeId);
        if (!waiter || waiter.connectionId !== conn.connectionId) return;
        clearTimeout(waiter.timer);
        pendingRelayWaiters.delete(msg.envelopeId);
        waiter.resolve({ ok: false, error: { code: msg.code, message: msg.message } });
        return;
      }
      default:
        // Local relay is strictly an encrypted dumb relay; ignore plaintext tab updates.
        return;
    }
  };

  const relayEnvelope = (request: RelaySendRequest): Promise<RelaySendResponse> => {
    if (request.envelope.kind !== "rpc:request" && request.envelope.kind !== "pair:hello") {
      return Promise.resolve({
        ok: false,
        error: {
          code: "INVALID_ENVELOPE",
          message: `Relay only forwards request envelopes, got ${request.envelope.kind}`,
        },
      });
    }

    const target = browsersByPrefix.get(request.browserPrefix);
    if (!target || !target.ws.isOpen) {
      return Promise.resolve({
        ok: false,
        error: {
          code: "PEER_OFFLINE",
          message: `Browser ${request.browserPrefix} is not connected to the local loopin relay.`,
        },
      });
    }

    const { envelopeId } = request.envelope;
    if (pendingRelayWaiters.has(envelopeId)) {
      return Promise.resolve({
        ok: false,
        error: { code: "INVALID_ENVELOPE", message: "Duplicate in-flight envelopeId" },
      });
    }

    const timeoutMs = request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    return new Promise<RelaySendResponse>((resolve) => {
      const timer = setTimeout(() => {
        pendingRelayWaiters.delete(envelopeId);
        resolve({
          ok: false,
          error: {
            code: "RELAY_TIMEOUT",
            message: `Local encrypted relay request timed out after ${timeoutMs}ms`,
          },
        });
      }, timeoutMs);

      pendingRelayWaiters.set(envelopeId, {
        connectionId: target.connectionId,
        timer,
        resolve,
      });

      try {
        sendToBrowser(target.ws, { type: "relay:request", envelope: request.envelope });
      } catch (err) {
        clearTimeout(timer);
        pendingRelayWaiters.delete(envelopeId);
        resolve({
          ok: false,
          error: {
            code: "PEER_DISCONNECTED",
            message:
              err instanceof Error
                ? `Failed to forward encrypted envelope: ${err.message}`
                : "Failed to forward encrypted envelope",
          },
        });
      }
    });
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (!isLoopbackHostHeader(req.headers.host, boundPort)) {
        writeJson(res, 403, { error: "forbidden_host", message: "Invalid Host header for local relay" });
        return;
      }

      const url = new URL(req.url ?? "/", boundOrigin);
      const { pathname } = url;
      const method = req.method ?? "GET";

      if ((method === "GET" || method === "HEAD") && pathname === "/health") {
        // Reject cross-origin browser probes so websites cannot fingerprint the local relay.
        if (req.headers.origin) {
          writeJson(res, 403, { error: "forbidden_origin", message: "Cross-origin requests are not allowed" });
          return;
        }
        const body = {
          ok: true,
          service: "loopin-local-relay",
          port: boundPort,
          origin: boundOrigin,
          peers: browsersByPrefix.size,
        };
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end();
        } else {
          writeJson(res, 200, body);
        }
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/skill.md") {
        if (req.headers.origin || req.headers["sec-fetch-site"] === "cross-site") {
          writeText(res, 403, "Cross-origin requests are not allowed.\n");
          return;
        }
        const body = renderLoopinSkillMarkdown(boundOrigin, { local: true, localPort: boundPort });
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
          res.end();
        } else {
          writeText(res, 200, body, "text/markdown; charset=utf-8");
        }
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname.startsWith("/tab/")) {
        if (req.headers.origin || req.headers["sec-fetch-site"] === "cross-site") {
          writeText(res, 403, "Cross-origin requests are not allowed.\n");
          return;
        }
        const rawId = pathname.slice("/tab/".length).replace(/\/+$/, "");
        const ref = parseTabShareId(rawId);
        if (!ref) {
          writeText(res, 404, "Invalid loopin tab ID.\n");
          return;
        }
        const shareId = formatTabShareId(ref.browserPrefix, ref.tabId);
        const body = renderTabInstructionsMarkdown(boundOrigin, shareId, {
          local: true,
          localPort: boundPort,
        });
        if (method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
          res.end();
        } else {
          writeText(res, 200, body, "text/markdown; charset=utf-8");
        }
        return;
      }

      if (method === "GET" && pathname === "/relay/peers") {
        if (!constantTimeTokenEquals(extractBearerToken(req), token)) {
          writeJson(res, 401, { error: "unauthorized", message: "Missing or invalid local relay token" });
          return;
        }
        const peers: RelayPeerInfo[] = Array.from(browsersByPrefix.values(), (conn) => ({
          browserPrefix: conn.browserPrefix,
          connectionId: conn.connectionId,
          ...(conn.evaluationApi ? { evaluationApi: conn.evaluationApi } : {}),
        }));
        writeJson(res, 200, { peers });
        return;
      }

      if (method === "POST" && pathname === "/relay/send") {
        if (!constantTimeTokenEquals(extractBearerToken(req), token)) {
          writeJson(res, 401, { error: "unauthorized", message: "Missing or invalid local relay token" });
          return;
        }
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch {
          writeJson(res, 400, { error: "invalid_json", message: "Invalid JSON body" });
          return;
        }
        const parsed = RelaySendRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          writeJson(res, 400, {
            error: "invalid_request",
            message: parsed.error.issues[0]?.message ?? "Invalid relay request",
          });
          return;
        }
        const result = await relayEnvelope(parsed.data);
        writeJson(res, 200, result);
        return;
      }

      writeJson(res, 404, { error: "not_found", message: "Route not found" });
    })().catch((err) => {
      writeJson(res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : "Internal server error",
      });
    });
  });

  server.on("upgrade", (req, socket, head) => {
    if (!isLoopbackHostHeader(req.headers.host, boundPort)) {
      rejectUpgrade(socket, 403, "Forbidden", "Invalid Host header");
      return;
    }
    const url = new URL(req.url ?? "/", boundOrigin);
    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found", "Unknown WebSocket path");
      return;
    }

    const queryToken = url.searchParams.get("access_token") ?? extractBearerToken(req);
    const tokenOk = constantTimeTokenEquals(queryToken, token);
    const originOk = isAllowedWsOrigin(req.headers.origin);
    if (!tokenOk && !originOk) {
      rejectUpgrade(socket, 403, "Forbidden", "Unauthorized WebSocket origin for local loopin relay");
      return;
    }

    const ws = acceptWebSocketUpgrade(req, socket, head);
    if (!ws) return;

    const rawBrowserId = url.searchParams.get("browser");
    const connectionId = randomUUID();
    const browserId =
      rawBrowserId && BROWSER_ID_PATTERN.test(rawBrowserId) ? rawBrowserId : `conn:${connectionId}`;
    const preferredPrefix = url.searchParams.get("prefix")?.trim().toLowerCase() ?? null;
    const browserPrefix = assignPrefix(browserId, preferredPrefix);

    const existing = browsersByPrefix.get(browserPrefix);
    if (existing && existing.connectionId !== connectionId) {
      existing.ws.close(1000, "Superseded by newer connection");
    }

    const conn: ConnectedLocalBrowser = {
      ws,
      connectionId,
      browserId,
      browserPrefix,
      connectedAt: Date.now(),
    };
    browsersByPrefix.set(browserPrefix, conn);
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    ws.on("message", (data: string | Buffer) => handleBrowserMessage(conn, data));
    ws.on("close", () => {
      if (browsersByPrefix.get(browserPrefix)?.connectionId === connectionId) {
        browsersByPrefix.delete(browserPrefix);
      }
      failWaitersForConnection(connectionId);
      resetIdleTimer();
    });

    sendToBrowser(ws, {
      type: "connected",
      connectionId,
      userSub: LOCAL_USER_SUB,
      browserPrefix,
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo;
      boundPort = addr.port;
      boundOrigin = `http://127.0.0.1:${boundPort}`;
      resolve();
    });
  });

  resetIdleTimer();

  const close = async (): Promise<void> => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    for (const conn of browsersByPrefix.values()) {
      conn.ws.close(1001, "Local relay shutting down");
    }
    browsersByPrefix.clear();
    for (const [envelopeId, waiter] of pendingRelayWaiters.entries()) {
      clearTimeout(waiter.timer);
      pendingRelayWaiters.delete(envelopeId);
      waiter.resolve({
        ok: false,
        error: { code: "PEER_DISCONNECTED", message: "Local relay shut down" },
      });
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    get port() {
      return boundPort;
    },
    get origin() {
      return boundOrigin;
    },
    token,
    server,
    peerCount: () => browsersByPrefix.size,
    close,
  };
}
