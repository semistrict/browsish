import {
  derivePreferredBrowserPrefix,
  localRelayPortFromUrl,
  type ExtensionToServerMessage,
  type ServerToExtensionMessage,
} from "@loopin/protocol";
import type { WsConnectionStatus } from "../agent-api";
import type { AgentSession } from "../state/store";
import type { AgentContext } from "./context";
import {
  buildLocalWsUrl,
  buildWsUrl,
  extractUpgradeFromClose,
  parseServerFrame,
  upgradeFromMessage,
  type UpgradeRequiredInfo,
} from "./ws-protocol";

const HEARTBEAT_INTERVAL_MS = 20_000;
/** Force-close and reconnect if the server stays silent across 2+ heartbeats (half-open socket). */
const PONG_TIMEOUT_MS = 45_000;
const HEALTH_PROBE_IDLE_MS = 5_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;
const LOCAL_RECONNECT_BASE_MS = 800;
const LOCAL_RECONNECT_MAX_MS = 3_000;

export interface ConnectionHooks {
  getValidSession(): Promise<AgentSession | null>;
  /** The socket opened; announce this browser and its shared tabs. */
  onOpen(): void;
  onMessage(message: ServerToExtensionMessage): void;
  /** Runs every heartbeat while connected. */
  onHeartbeat(): void;
  /** The connection status changed; refresh whatever displays it. */
  onStatusChange(): void;
  /** Asked after an unexpected close: whether to keep trying. */
  shouldReconnect(): Promise<boolean>;
}

/**
 * The agent's WebSocket to the loopin backend, with heartbeat and backoff reconnects. Once the
 * backend's minimum-version ratchet refuses this release it stops connecting until `disconnect()`
 * (sign-out) or a `connected` frame clears the requirement.
 */
export interface Connection {
  readonly status: WsConnectionStatus;
  /** Set while the backend refuses this release; the popup asks the user to update. */
  readonly upgradeRequired: UpgradeRequiredInfo | null;
  ensureConnected(): Promise<void>;
  /** Probes an apparently open socket and recovers immediately if it is half-open or stale. */
  checkHealth(): void;
  /** Closes the socket and forgets any upgrade requirement, so the next connect tries again. */
  disconnect(): void;
  /** Sends if open; returns whether it was sent. */
  send(message: ExtensionToServerMessage): boolean;
}

export function createConnection(ctx: AgentContext, hooks: ConnectionHooks): Connection {
  let ws: WebSocket | null = null;
  let status: WsConnectionStatus = "disconnected";
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let lastActivityAt = 0;
  let lastWasLocal = false;
  let upgradeRequired: UpgradeRequiredInfo | null = null;
  const { distribution } = ctx.platform;

  const setStatus = (next: WsConnectionStatus) => {
    status = next;
    hooks.onStatusChange();
  };

  const clearTimers = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const disconnect = () => {
    clearTimers();
    reconnectAttempt = 0;
    lastActivityAt = 0;
    upgradeRequired = null;
    if (ws) {
      const old = ws;
      ws = null;
      try {
        old.close(1000, "Client disconnect");
      } catch {
        // ignore close errors
      }
    }
    setStatus("disconnected");
  };

  const scheduleReconnect = (local: boolean) => {
    if (reconnectTimer !== null) return;
    const base = local ? LOCAL_RECONNECT_BASE_MS : RECONNECT_BASE_MS;
    const max = local ? LOCAL_RECONNECT_MAX_MS : RECONNECT_MAX_MS;
    const delay = Math.min(max, base * 2 ** reconnectAttempt);
    reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureConnected();
    }, delay);
  };

  const forceReconnectZombie = (socket: WebSocket) => {
    if (ws !== socket) return;
    ws = null;
    clearTimers();
    try {
      socket.close(4000, "Heartbeat timeout");
    } catch {
      // ignore close errors on a dead socket
    }
    setStatus("disconnected");
    void hooks.shouldReconnect().then((reconnect) => {
      if (reconnect) scheduleReconnect(lastWasLocal);
    });
  };

  const checkHealth = () => {
    if (upgradeRequired) return;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      const idleMs = Date.now() - lastActivityAt;
      if (lastActivityAt > 0 && idleMs > PONG_TIMEOUT_MS) {
        forceReconnectZombie(ws);
        return;
      }
      if (idleMs > HEALTH_PROBE_IDLE_MS) {
        try {
          ws.send("ping");
        } catch {
          forceReconnectZombie(ws);
        }
      }
      return;
    }
    if (ws.readyState !== WebSocket.CONNECTING) {
      forceReconnectZombie(ws);
    }
  };

  const ensureConnected = async (): Promise<void> => {
    if (upgradeRequired) return;
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) {
        if (lastActivityAt > 0 && Date.now() - lastActivityAt > PONG_TIMEOUT_MS) {
          const dead = ws;
          ws = null;
          clearTimers();
          try {
            dead.close(4000, "Heartbeat timeout");
          } catch {
            // ignore close errors
          }
        } else {
          return;
        }
      } else if (ws.readyState === WebSocket.CONNECTING) {
        return;
      } else {
        ws = null;
        clearTimers();
      }
    }

    const state = await ctx.store.read();
    const isLocal = state.connectionMode === "local";
    lastWasLocal = isLocal;
    const browserId = await ctx.store.getOrCreateBrowserId();

    let wsUrl: string;
    if (isLocal) {
      let localOrigin = state.localRelayUrl;
      let wsToken: string | undefined;
      const preferredPrefix = state.browserPrefix ?? derivePreferredBrowserPrefix(browserId);

      if (ctx.platform.localRelay) {
        try {
          const identity = await ctx.store.getOrCreateBrowserIdentity();
          const bridge = await ctx.platform.localRelay.ensureReady({
            browserId,
            preferredPrefix,
            browserName: ctx.platform.browserName,
            browserKeyId: identity.keyId,
            browserKemPublicKey: identity.kemPublicKey,
            browserSignPublicKey: identity.signPublicKey,
            port: localRelayPortFromUrl(localOrigin),
          });
          if (bridge) {
            localOrigin = bridge.origin;
            wsToken = bridge.wsToken;
            if (bridge.origin !== state.localRelayUrl) {
              await ctx.store.saveLocalRelayUrl(bridge.origin);
            }
            const latest = await ctx.store.read();
            const existingIdx = latest.pairedClients.findIndex((c) => c.keyId === bridge.cliClient.keyId);
            const nextClient = {
              keyId: bridge.cliClient.keyId,
              signPublicKey: bridge.cliClient.signPublicKey,
              name: bridge.cliClient.name,
              fingerprint: bridge.cliClient.fingerprint,
              pairedAt: existingIdx >= 0 ? latest.pairedClients[existingIdx]!.pairedAt : Date.now(),
            };
            if (
              existingIdx < 0 ||
              latest.pairedClients[existingIdx]!.signPublicKey !== nextClient.signPublicKey ||
              latest.pairedClients[existingIdx]!.name !== nextClient.name
            ) {
              await ctx.store.savePairedClients(
                existingIdx >= 0
                  ? latest.pairedClients.map((c, i) => (i === existingIdx ? nextClient : c))
                  : [...latest.pairedClients, nextClient],
              );
            }
          }
        } catch {
          // Best-effort native auto-start; still attempt direct loopback WebSocket connection.
        }
      }

      wsUrl = buildLocalWsUrl(localOrigin, browserId, preferredPrefix, wsToken);
    } else {
      if (!state.session && !ctx.platform.externalAuth) {
        disconnect();
        return;
      }

      const validSession = await hooks.getValidSession();
      if (!validSession) {
        // Keep retrying on transient network/5xx refresh errors (e.g. waking from sleep before Wi-Fi
        // reconnects). Only stop when the session was actually cleared (signed out or refused).
        const stillHasSession = Boolean((await ctx.store.read()).session);
        if (stillHasSession || ctx.platform.externalAuth) {
          setStatus("disconnected");
          scheduleReconnect(false);
        } else {
          disconnect();
        }
        return;
      }
      wsUrl = buildWsUrl(ctx.config.backendUrl, validSession, browserId);
    }

    ctx.lastError = null;
    setStatus("connecting");

    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      status = "connected";
      reconnectAttempt = 0;
      lastActivityAt = Date.now();
      ctx.lastError = null;

      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws !== socket) return;
        if (lastActivityAt > 0 && Date.now() - lastActivityAt > PONG_TIMEOUT_MS) {
          forceReconnectZombie(socket);
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.send("ping");
          } catch {
            forceReconnectZombie(socket);
            return;
          }
        }
        hooks.onHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);

      hooks.onOpen();
    });

    socket.addEventListener("message", (event) => {
      if (ws !== socket) return;
      lastActivityAt = Date.now();
      const frame = parseServerFrame(event.data, distribution);
      if (frame.kind === "pong" || frame.kind === "ignore") return;

      if (frame.kind === "unsupported_command") {
        send({
          type: "command:error",
          commandId: frame.commandId,
          ok: false,
          error: { code: "INVALID_COMMAND", message: frame.errorMessage },
        });
        return;
      }

      const { message } = frame;
      if (message.type === "connected") {
        upgradeRequired = null;
      } else if (message.type === "upgrade_required") {
        upgradeRequired = upgradeFromMessage(message, distribution);
        ctx.lastError = null;
        clearTimers();
      }
      hooks.onMessage(message);
    });

    socket.addEventListener("close", (event) => {
      if (ws !== socket) return;
      ws = null;
      clearTimers();

      const closeUpgrade = extractUpgradeFromClose(event.code, event.reason, distribution);
      if (closeUpgrade) {
        upgradeRequired ??= closeUpgrade;
        ctx.lastError = null;
      }
      setStatus("disconnected");
      if (upgradeRequired) return;

      void hooks.shouldReconnect().then((reconnect) => {
        if (reconnect) scheduleReconnect(isLocal);
      });
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      if (!isLocal) {
        ctx.lastError = "Unable to connect to loopin service.";
      }
    });
  };

  function send(message: ExtensionToServerMessage): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  return {
    get status() {
      return status;
    },
    get upgradeRequired() {
      return upgradeRequired;
    },
    ensureConnected,
    checkHealth,
    disconnect,
    send,
  };
}
