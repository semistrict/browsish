import type { ExtensionToServerMessage, ServerToExtensionMessage } from "@loopin/protocol";
import type { WsConnectionStatus } from "../agent-api";
import type { AgentSession } from "../state/store";
import type { AgentContext } from "./context";
import {
  buildWsUrl,
  extractUpgradeFromClose,
  parseServerFrame,
  upgradeFromMessage,
  type UpgradeRequiredInfo,
} from "./ws-protocol";

const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;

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

  const scheduleReconnect = () => {
    if (reconnectTimer !== null) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt);
    reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureConnected();
    }, delay);
  };

  const ensureConnected = async (): Promise<void> => {
    if (upgradeRequired) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const { session } = await ctx.store.read();
    if (!session && !ctx.platform.externalAuth) {
      disconnect();
      return;
    }

    const validSession = await hooks.getValidSession();
    if (!validSession) {
      disconnect();
      return;
    }

    const browserId = await ctx.store.getOrCreateBrowserId();

    ctx.lastError = null;
    setStatus("connecting");

    const socket = new WebSocket(buildWsUrl(ctx.config.backendUrl, validSession, browserId));
    ws = socket;

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      status = "connected";
      reconnectAttempt = 0;
      ctx.lastError = null;

      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send("ping");
        }
        hooks.onHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);

      hooks.onOpen();
    });

    socket.addEventListener("message", (event) => {
      if (ws !== socket) return;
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
        if (reconnect) scheduleReconnect();
      });
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      ctx.lastError = "Unable to connect to loopin service.";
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
    disconnect,
    send,
  };
}
