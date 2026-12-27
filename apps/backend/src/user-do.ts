import { DurableObject } from "cloudflare:workers";
import {
  ACCESS_WAIT_DEFAULT_SEC,
  BASE32_ALPHABET,
  commandRequirement,
  ExtensionToServerMessageSchema,
  LAST_UNVERSIONED_EXTENSION_VERSION,
  AgentCommandResultSchema,
  formatTabShareId,
  isPageCommand,
  isSemverAtLeast,
  needsPageAccess,
  parseTabShareId,
  AgentCommandSchema,
  selectBrowser,
  upgradeRequiredError,
  type AttachedTab,
  type CommandError,
  type CommandRecord,
  type ExecuteCommandRequest,
  type HostedCommand,
  type RecentTabDetach,
  type RelayPeerInfo,
  type RelaySendRequest,
  type RelaySendResponse,
  type ServerToExtensionMessage,
  type AgentCommand,
  type AgentCommandResult,
  type BrowserCommand,
  type ConnectedBrowser,
  type TabDetachReason,
  type TabGrant,
  type UserStatus,
} from "@loopin/protocol";

interface SocketAttachment {
  connectionId: string;
  userSub: string;
  browserPrefix: string;
  connectedAt: number;
  deviceCert?: string;
  /** Present only while this connection advertises hosted browser commands. */
  hostedName?: string;
  evaluationApi?: string;
  extensionVersion?: string;
  extensionVersionExplicit?: boolean;
}

/**
 * Returns true when the connected extension is definitely older than `required`, so a command
 * needing that release would be dropped or stripped by the extension's Zod schema (see
 * `commandRequirement`). Unknown versions get the benefit of the doubt.
 */
function isKnownOlderThan(att: SocketAttachment | null, required: string): boolean {
  if (!att?.extensionVersion) return false;
  if (att.extensionVersionExplicit) {
    return !isSemverAtLeast(att.extensionVersion, required);
  }
  // Unversioned connections are at most LAST_UNVERSIONED_EXTENSION_VERSION; `session_token` ones
  // without a Bouncer device cert are pre-0.6.0 (`0.3.0`–`0.5.1`).
  const predatesDeviceCerts = !isSemverAtLeast(att.extensionVersion, "0.6.0") && !att.deviceCert;
  return predatesDeviceCerts
    ? isSemverAtLeast(required, "0.6.0")
    : !isSemverAtLeast(LAST_UNVERSIONED_EXTENSION_VERSION, required);
}

interface BrowserConnection {
  ws: WebSocket;
  attachment: SocketAttachment;
}

function newCommandId(): string {
  return `cmd_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

interface PendingWaiter {
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (record: CommandRecord) => void;
}

interface PendingRelayWaiter {
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (response: RelaySendResponse) => void;
}

type AccessWaitEvent =
  | { status: "granted"; url?: string; title?: string; grant?: TabGrant }
  | { status: "detached"; reason?: TabDetachReason }
  | { status: "disconnected" };

interface PendingAccessWaiter {
  connectionId: string;
  resolve: (event: AccessWaitEvent) => void;
}

interface AttachedTabRow {
  tab_key: string;
  tab_id: number;
  browser_prefix: string;
  connection_id: string;
  browser_name: string | null;
  window_id: number | null;
  url: string | null;
  title: string | null;
  active_tab_granted: number;
  tab_grant: TabGrant | null;
  attached_at: number;
  updated_at: number;
  [key: string]: SqlStorageValue;
}

interface CommandRow {
  id: string;
  tab_key: string | null;
  tab_id: number | null;
  command_json: string;
  status: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  completed_at: number | null;
  [key: string]: SqlStorageValue;
}

const TAB_COLUMNS =
  "tab_key, tab_id, browser_prefix, connection_id, browser_name, window_id, url, title, active_tab_granted, tab_grant, attached_at, updated_at";

const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const MAX_COMMAND_HISTORY = 100;
const MAX_RECENT_DETACHES = 5;
const RECENT_DETACH_TTL_MS = 30 * 60_000;

interface RecentDetachRow {
  tab_id: number;
  share_id: string | null;
  browser_name: string | null;
  url: string | null;
  title: string | null;
  reason: string;
  detached_at: number;
  [key: string]: SqlStorageValue;
}

function makeTabKey(connectionId: string, tabId: number): string {
  return `${connectionId}:${tabId}`;
}

export class UserDO extends DurableObject<Env> {
  private readonly pendingWaiters = new Map<string, PendingWaiter>();
  private readonly pendingRelayWaiters = new Map<string, PendingRelayWaiter>();
  private readonly pendingAccessWaiters = new Map<string, Set<PendingAccessWaiter>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Keep MV3 extension WebSocket connections alive without waking the DO from hibernation.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS commands (
          id TEXT PRIMARY KEY,
          tab_key TEXT,
          tab_id INTEGER,
          command_json TEXT NOT NULL,
          status TEXT NOT NULL,
          result_json TEXT,
          error_code TEXT,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          completed_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_commands_created_at
          ON commands (created_at DESC);
      `);

      // attached_tabs is a cache of live connections that extensions re-send on reconnect,
      // so older layouts are dropped rather than migrated.
      const tabCols = this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(attached_tabs)`)
        .toArray();
      if (tabCols.length > 0 && !tabCols.some((c) => c.name === "browser_prefix")) {
        this.ctx.storage.sql.exec(`DROP TABLE attached_tabs`);
      }

      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS browsers (
          browser_id TEXT PRIMARY KEY,
          prefix TEXT NOT NULL UNIQUE,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS attached_tabs (
          tab_key TEXT PRIMARY KEY,
          tab_id INTEGER NOT NULL,
          browser_prefix TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          browser_name TEXT,
          window_id INTEGER,
          url TEXT,
          title TEXT,
          active_tab_granted INTEGER NOT NULL DEFAULT 1,
          tab_grant TEXT,
          attached_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS recent_detaches (
          id TEXT PRIMARY KEY,
          tab_id INTEGER NOT NULL,
          share_id TEXT,
          browser_name TEXT,
          url TEXT,
          title TEXT,
          reason TEXT NOT NULL,
          detached_at INTEGER NOT NULL
        );
      `);

      // Extensions re-send the grant when they reconnect, so older rows can start without one.
      if (tabCols.some((c) => c.name === "browser_prefix") && !tabCols.some((c) => c.name === "tab_grant")) {
        this.ctx.storage.sql.exec(`ALTER TABLE attached_tabs ADD COLUMN tab_grant TEXT`);
      }

      // Migrate older commands table if tab_key column is missing.
      const cmdCols = this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(commands)`)
        .toArray();
      if (!cmdCols.some((c) => c.name === "tab_key")) {
        this.ctx.storage.sql.exec(`ALTER TABLE commands ADD COLUMN tab_key TEXT`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Extension WebSocket Upgrade (Hibernation API — supports multiple browsers)
  // ---------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: "upgrade_required", message: "Expected WebSocket upgrade" },
        { status: 426 },
      );
    }

    const userSub = request.headers.get("x-loopin-user-sub");
    if (!userSub) {
      return Response.json(
        { error: "invalid_upgrade_headers", message: "Missing authenticated user header" },
        { status: 400 },
      );
    }

    this.setUserSub(userSub);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const connectionId = crypto.randomUUID();
    const now = Date.now();
    // Extensions predating browser IDs get a prefix per connection.
    const browserId = request.headers.get("x-loopin-browser-id") ?? `conn:${connectionId}`;
    const extensionVersion = request.headers.get("x-loopin-extension-version") ?? undefined;
    const extensionVersionExplicit =
      request.headers.get("x-loopin-extension-version-explicit") === "1";
    const browserPrefix = this.assignBrowserPrefix(browserId, now);
    const previous = this.connectedBrowsers().get(browserPrefix);
    const attachment: SocketAttachment = {
      connectionId,
      userSub,
      browserPrefix,
      // A reconnect can land in the same millisecond as the socket it supersedes.
      connectedAt: previous ? Math.max(now, previous.attachment.connectedAt + 1) : now,
      ...(extensionVersion ? { extensionVersion, extensionVersionExplicit } : {}),
    };

    this.ctx.acceptWebSocket(server, ["extension", `conn:${connectionId}`]);
    server.serializeAttachment(attachment);

    this.sendToSocket(server, {
      type: "connected",
      connectionId,
      userSub,
      browserPrefix: attachment.browserPrefix,
    } satisfies ServerToExtensionMessage);

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment) {
      ws.close(1008, "Missing socket metadata");
      return;
    }

    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      this.sendToSocket(ws, { type: "error", message: "Invalid JSON payload" });
      return;
    }

    this.handleExtensionMessage(ws, attachment, rawJson);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleSocketDisconnect(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.handleSocketDisconnect(ws);
  }

  // ---------------------------------------------------------------------------
  // Workers RPC Methods (called by the MCP handler in the Worker entrypoint)
  // ---------------------------------------------------------------------------

  async getStatus(userSub: string): Promise<UserStatus> {
    this.setUserSub(userSub);
    this.pruneStaleTabs();
    const extensionConnections = this.connectedBrowsers().size;
    const tabs = this.readAttachedTabs();
    const currentTabKey = this.resolveCurrentTabKey(tabs);
    const recentDetaches = this.readRecentDetaches();
    return {
      userSub,
      extensionConnected: extensionConnections > 0,
      extensionConnections,
      currentTabKey,
      tabs,
      ...(recentDetaches.length > 0 ? { recentDetaches } : {}),
    };
  }

  async selectTab(
    userSub: string,
    index: number,
  ): Promise<{ ok: true; status: UserStatus } | { ok: false; message: string }> {
    this.setUserSub(userSub);
    this.pruneStaleTabs();
    const tabs = this.readAttachedTabs();
    const chosen = tabs[index];
    if (!chosen) {
      return {
        ok: false,
        message:
          tabs.length === 0
            ? "No shared tabs available."
            : `Tab index ${index} out of range (0..${tabs.length - 1}).`,
      };
    }
    this.setCurrentTabKey(chosen.tabKey);
    const extensionConnections = this.connectedBrowsers().size;
    return {
      ok: true,
      status: {
        userSub,
        extensionConnected: extensionConnections > 0,
        extensionConnections,
        currentTabKey: chosen.tabKey,
        tabs,
      },
    };
  }

  async listTabs(): Promise<AttachedTab[]> {
    this.pruneStaleTabs();
    return this.readAttachedTabs();
  }

  // ---------------------------------------------------------------------------
  // End-to-End Encrypted Dumb Relay (Zero Inspection / Zero SQLite Persistence)
  // ---------------------------------------------------------------------------

  async listRelayPeers(): Promise<RelayPeerInfo[]> {
    return Array.from(this.connectedBrowsers().values(), ({ attachment }) => ({
      browserPrefix: attachment.browserPrefix,
      connectionId: attachment.connectionId,
      ...(attachment.deviceCert ? { deviceCert: attachment.deviceCert } : {}),
      ...(attachment.evaluationApi && { evaluationApi: attachment.evaluationApi }),
    }));
  }

  async relayEnvelope(request: RelaySendRequest): Promise<RelaySendResponse> {
    if (request.envelope.kind !== "rpc:request" && request.envelope.kind !== "pair:hello") {
      return {
        ok: false,
        error: {
          code: "INVALID_ENVELOPE",
          message: `Relay only forwards request envelopes, got ${request.envelope.kind}`,
        },
      };
    }

    const target = this.connectedBrowsers().get(request.browserPrefix);
    if (!target) {
      return {
        ok: false,
        error: {
          code: "PEER_OFFLINE",
          message: `Browser ${request.browserPrefix} is not connected to loopin.`,
        },
      };
    }

    const { envelopeId } = request.envelope;
    if (this.pendingRelayWaiters.has(envelopeId)) {
      return {
        ok: false,
        error: {
          code: "INVALID_ENVELOPE",
          message: "Duplicate in-flight envelopeId",
        },
      };
    }

    const timeoutMs = request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

    return new Promise<RelaySendResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRelayWaiters.delete(envelopeId);
        resolve({
          ok: false,
          error: {
            code: "RELAY_TIMEOUT",
            message: `Encrypted relay request timed out after ${timeoutMs}ms`,
          },
        });
      }, timeoutMs);

      this.pendingRelayWaiters.set(envelopeId, {
        connectionId: target.attachment.connectionId,
        timer,
        resolve,
      });

      const wireMsg: ServerToExtensionMessage = {
        type: "relay:request",
        envelope: request.envelope,
      };

      try {
        target.ws.send(JSON.stringify(wireMsg));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRelayWaiters.delete(envelopeId);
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
  }

  private hostedBrowsers(connections: Map<string, BrowserConnection>): ConnectedBrowser[] {
    return Array.from(connections.values()).flatMap(({ attachment: { browserPrefix, hostedName, evaluationApi } }) =>
      hostedName ? [{ browserPrefix, browserName: hostedName, evaluationApi }] : [],
    );
  }

  async listBrowsers(): Promise<ConnectedBrowser[]> {
    return this.hostedBrowsers(this.connectedBrowsers());
  }

  async executeBrowserCommand(command: BrowserCommand, browserPrefix?: string): Promise<CommandRecord> {
    const commandId = newCommandId();
    const connections = this.connectedBrowsers();
    const selected = selectBrowser(this.hostedBrowsers(connections), browserPrefix);
    if (!selected.ok) {
      // Older releases cannot announce browser commands. Explain how to enable them
      // when the named (or only) connected browser predates this command.
      const candidate = browserPrefix === undefined
        ? (connections.size === 1 ? connections.values().next().value : undefined)
        : connections.get(browserPrefix);
      const requirement = commandRequirement(command);
      const error = candidate && requirement && isKnownOlderThan(candidate.attachment, requirement.version)
        ? upgradeRequiredError(requirement)
        : selected.error;
      return this.persistImmediateFailure(commandId, null, null, command, error, Date.now());
    }
    const { ws, attachment } = connections.get(selected.browser.browserPrefix)!;
    return this.dispatch(ws, attachment.connectionId, { type: "browser:command", commandId, command });
  }

  async executeCommand(request: ExecuteCommandRequest): Promise<CommandRecord> {
    if (request.command.type === "browser_wait_for" && request.command.access === true) {
      return this.waitForAccess({
        tabKey: request.tabKey,
        timeoutMs: (request.command.time ?? ACCESS_WAIT_DEFAULT_SEC) * 1_000,
      });
    }

    this.pruneStaleTabs();

    const now = Date.now();
    const commandId = newCommandId();
    // Closing, unsharing, or stopping another tab must not redirect the agent's next command.
    const targetTab =
      !isPageCommand(request.command) && request.tabKey
        ? this.findTab(request.tabKey)
        : this.selectTargetTab(request.tabKey);

    if (!targetTab) {
      const hasExtension = this.ctx.getWebSockets("extension").length > 0;
      const error: CommandError = hasExtension
        ? {
            code: "TAB_NOT_FOUND",
            message: request.tabKey
              ? `Tab ${request.tabKey} is not shared in this user session`
              : "No tab is shared. Open a new tab with browser_open_tab or ask the user to share an existing tab.",
          }
        : {
            code: "EXTENSION_OFFLINE",
            message: "The loopin Chrome extension is not connected for this user.",
          };
      return this.persistImmediateFailure(
        commandId,
        request.tabKey ?? null,
        null,
        request.command,
        error,
        now,
      );
    }

    if (needsPageAccess(request.command) && targetTab.active_tab_granted !== 1) {
      return this.persistImmediateFailure(
        commandId,
        targetTab.tab_key,
        targetTab.tab_id,
        request.command,
        {
          code: "ACTIVE_TAB_REQUIRED",
          message:
            "Tab access is paused. Ask the user to approve the loopin popup or click Extensions (puzzle piece) → loopin on this tab for temporary access, then run `loopin wait --access` (browser_wait_for with access=true).",
        },
        now,
      );
    }

    const extensionSocket = this.findSocketByConnectionId(targetTab.connection_id);
    if (!extensionSocket) {
      this.ctx.storage.sql.exec(
        `DELETE FROM attached_tabs WHERE connection_id = ?`,
        targetTab.connection_id,
      );
      return this.persistImmediateFailure(
        commandId,
        targetTab.tab_key,
        targetTab.tab_id,
        request.command,
        {
          code: "EXTENSION_OFFLINE",
          message: "The browser connection owning this tab is offline.",
        },
        now,
      );
    }

    return this.dispatch(
      extensionSocket,
      targetTab.connection_id,
      { type: "command:dispatch", commandId, tabId: targetTab.tab_id, command: request.command },
      request.timeoutMs,
    );
  }

  async waitForAccess(request: { tabKey?: string; timeoutMs?: number }): Promise<CommandRecord> {
    this.pruneStaleTabs();
    const now = Date.now();
    const commandId = newCommandId();
    const timeoutMs = Math.max(0, Math.min(request.timeoutMs ?? ACCESS_WAIT_DEFAULT_SEC * 1_000, 600_000));
    const command: AgentCommand = {
      type: "browser_wait_for",
      access: true,
      time: Math.round(timeoutMs / 1_000),
    };

    const targetTab = this.selectTargetTab(request.tabKey);
    if (!targetTab) {
      const hasExtension = this.ctx.getWebSockets("extension").length > 0;
      const error: CommandError = hasExtension
        ? {
            code: "TAB_NOT_FOUND",
            message: request.tabKey
              ? `Tab ${request.tabKey} is not shared in this user session`
              : "No tab is shared. Open a new tab with browser_open_tab or ask the user to share an existing tab.",
          }
        : {
            code: "EXTENSION_OFFLINE",
            message: "The loopin Chrome extension is not connected for this user.",
          };
      return this.persistImmediateFailure(commandId, request.tabKey ?? null, null, command, error, now);
    }

    const shareId = formatTabShareId(targetTab.browser_prefix, targetTab.tab_id);
    const snapshotAfterGrant = async (info: { url?: string; title?: string; grant?: TabGrant }): Promise<CommandRecord> => {
      const snap = await this.executeCommand({
        tabKey: targetTab.tab_key,
        command: { type: "browser_snapshot" },
      });
      if (snap.status === "completed" && snap.result?.type === "snapshot") {
        return {
          ...snap,
          result: snap.result.note ? snap.result : { ...snap.result, note: "Access granted." },
        };
      }
      if (snap.error?.code === "TAB_NOT_FOUND" || snap.error?.code === "RESTRICTED_URL") {
        return snap;
      }
      return {
        id: commandId,
        tabKey: targetTab.tab_key,
        tabId: targetTab.tab_id,
        command,
        status: "completed",
        result: {
          type: "access_granted",
          shareId,
          ...(info.url ? { url: info.url } : {}),
          ...(info.title ? { title: info.title } : {}),
          ...(info.grant ? { grant: info.grant } : {}),
          ...(snap.error ? { note: `Access granted, but capturing a snapshot failed: ${snap.error.message}` } : {}),
        },
        error: null,
        createdAt: now,
        completedAt: Date.now(),
      };
    };

    if (targetTab.active_tab_granted === 1) {
      return snapshotAfterGrant({
        url: targetTab.url ?? undefined,
        title: targetTab.title ?? undefined,
        grant: targetTab.tab_grant ?? undefined,
      });
    }

    if (timeoutMs === 0) {
      return this.persistImmediateFailure(
        commandId,
        targetTab.tab_key,
        targetTab.tab_id,
        command,
        {
          code: "COMMAND_TIMEOUT",
          message: `Tab ${shareId} is still waiting for user access approval.`,
        },
        now,
      );
    }

    const event = await new Promise<AccessWaitEvent | { status: "timeout" }>((resolve) => {
      const waiter: PendingAccessWaiter = {
        connectionId: targetTab.connection_id,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      };
      const timer = setTimeout(() => {
        const set = this.pendingAccessWaiters.get(targetTab.tab_key);
        set?.delete(waiter);
        if (set?.size === 0) this.pendingAccessWaiters.delete(targetTab.tab_key);
        resolve({ status: "timeout" });
      }, timeoutMs);
      let set = this.pendingAccessWaiters.get(targetTab.tab_key);
      if (!set) {
        set = new Set();
        this.pendingAccessWaiters.set(targetTab.tab_key, set);
      }
      set.add(waiter);
    });

    if (event.status === "granted") {
      return snapshotAfterGrant(event);
    }
    if (event.status === "detached") {
      return this.persistImmediateFailure(
        commandId,
        targetTab.tab_key,
        targetTab.tab_id,
        command,
        {
          code: "TAB_NOT_FOUND",
          message:
            event.reason === "tab_closed"
              ? `Tab ${shareId} was closed while waiting for access.`
              : `Tab ${shareId} stopped being shared while waiting for access.`,
        },
        Date.now(),
      );
    }
    if (event.status === "disconnected") {
      return this.persistImmediateFailure(
        commandId,
        targetTab.tab_key,
        targetTab.tab_id,
        command,
        {
          code: "EXTENSION_DISCONNECTED",
          message: "Browser extension disconnected while waiting for tab access.",
        },
        Date.now(),
      );
    }
    return this.persistImmediateFailure(
      commandId,
      targetTab.tab_key,
      targetTab.tab_id,
      command,
      {
        code: "COMMAND_TIMEOUT",
        message:
          `Timed out after ${Math.round(timeoutMs / 1_000)}s waiting for the user to grant access to tab ${shareId}. ` +
          "Ask the user to choose Allow this site in the loopin popup (or click Extensions → loopin for temporary access) and retry.",
      },
      Date.now(),
    );
  }

  private notifyAccessWaiters(tabKey: string, event: AccessWaitEvent): void {
    const set = this.pendingAccessWaiters.get(tabKey);
    if (!set) return;
    this.pendingAccessWaiters.delete(tabKey);
    for (const waiter of set) waiter.resolve(event);
  }

  private notifyAccessWaitersForConnection(connectionId: string, event: AccessWaitEvent): void {
    for (const [tabKey, set] of this.pendingAccessWaiters.entries()) {
      for (const waiter of [...set]) {
        if (waiter.connectionId !== connectionId) continue;
        set.delete(waiter);
        waiter.resolve(event);
      }
      if (set.size === 0) this.pendingAccessWaiters.delete(tabKey);
    }
  }

  private async dispatch(
    extensionSocket: WebSocket,
    connectionId: string,
    dispatch: HostedCommand,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<CommandRecord> {
    const { commandId, command } = dispatch;
    const tabId = dispatch.type === "command:dispatch" ? dispatch.tabId : null;
    const tabKey = tabId === null ? null : makeTabKey(connectionId, tabId);
    const now = Date.now();
    const socketAttachment = extensionSocket.deserializeAttachment() as SocketAttachment | null;
    const requirement = commandRequirement(command);
    if (requirement && isKnownOlderThan(socketAttachment, requirement.version)) {
      return this.persistImmediateFailure(commandId, tabKey, tabId, command, upgradeRequiredError(requirement), now);
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO commands (id, tab_key, tab_id, command_json, status, result_json, error_code, error_message, created_at, completed_at)
       VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, NULL)`,
      commandId,
      tabKey,
      tabId,
      JSON.stringify(command),
      now,
    );
    this.trimCommandHistory();

    return new Promise<CommandRecord>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingWaiters.delete(commandId);
        const completedAt = Date.now();
        const error: CommandError = {
          code: "COMMAND_TIMEOUT",
          message: `Command timed out after ${timeoutMs}ms`,
        };
        this.ctx.storage.sql.exec(
          `UPDATE commands
           SET status = 'timeout', error_code = ?, error_message = ?, completed_at = ?
           WHERE id = ? AND status = 'pending'`,
          error.code,
          error.message,
          completedAt,
          commandId,
        );
        resolve({
          id: commandId,
          tabKey,
          tabId,
          command,
          status: "timeout",
          result: null,
          error,
          createdAt: now,
          completedAt,
        });
      }, timeoutMs);

      this.pendingWaiters.set(commandId, {
        connectionId,
        timer,
        resolve,
      });

      try {
        extensionSocket.send(JSON.stringify(dispatch));
      } catch (err) {
        clearTimeout(timer);
        this.pendingWaiters.delete(commandId);
        const completedAt = Date.now();
        const error: CommandError = {
          code: "EXTENSION_DISCONNECTED",
          message:
            err instanceof Error
              ? `Failed to dispatch command to extension: ${err.message}`
              : "Failed to dispatch command to extension",
        };
        this.ctx.storage.sql.exec(
          `UPDATE commands
           SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?
           WHERE id = ?`,
          error.code,
          error.message,
          completedAt,
          commandId,
        );
        resolve({
          id: commandId,
          tabKey,
          tabId,
          command,
          status: "failed",
          result: null,
          error,
          createdAt: now,
          completedAt,
        });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Internal Message & State Helpers
  // ---------------------------------------------------------------------------

  private handleExtensionMessage(
    ws: WebSocket,
    attachment: SocketAttachment,
    rawJson: unknown,
  ): void {
    const parsed = ExtensionToServerMessageSchema.safeParse(rawJson);
    if (!parsed.success) {
      this.sendToSocket(ws, {
        type: "error",
        message: `Invalid extension message: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      });
      return;
    }

    const msg = parsed.data;
    const now = Date.now();

    switch (msg.type) {
      case "browser:announce": {
        attachment.hostedName = msg.browserName;
        attachment.evaluationApi = msg.evaluationApi;
        ws.serializeAttachment(attachment);
        return;
      }

      case "tab:attached": {
        const tabKey = makeTabKey(attachment.connectionId, msg.tab.tabId);
        this.ctx.storage.sql.exec(
          `INSERT INTO attached_tabs (${TAB_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tab_key) DO UPDATE SET
             browser_name = COALESCE(excluded.browser_name, attached_tabs.browser_name),
             window_id = excluded.window_id,
             url = excluded.url,
             title = excluded.title,
             active_tab_granted = excluded.active_tab_granted,
             tab_grant = excluded.tab_grant,
             updated_at = excluded.updated_at`,
          tabKey,
          msg.tab.tabId,
          attachment.browserPrefix,
          attachment.connectionId,
          msg.tab.browserName ?? null,
          msg.tab.windowId ?? null,
          msg.tab.url ?? null,
          msg.tab.title ?? null,
          msg.tab.activeTabGranted ? 1 : 0,
          msg.tab.grant ?? null,
          now,
          now,
        );
        // Clear any prior detach notice for this share ID now that the tab is shared again.
        const shareId = formatTabShareId(attachment.browserPrefix, msg.tab.tabId);
        this.ctx.storage.sql.exec(`DELETE FROM recent_detaches WHERE share_id = ?`, shareId);
        // Set as current tab if none is selected yet (or when user newly shares a tab).
        if (!this.getCurrentTabKey()) {
          this.setCurrentTabKey(tabKey);
        }
        if (msg.tab.activeTabGranted) {
          this.notifyAccessWaiters(tabKey, {
            status: "granted",
            url: msg.tab.url,
            title: msg.tab.title,
            grant: msg.tab.grant,
          });
        }
        return;
      }

      case "tab:grant_revoked": {
        const tabKey = makeTabKey(attachment.connectionId, msg.tabId);
        this.ctx.storage.sql.exec(
          `UPDATE attached_tabs
           SET active_tab_granted = 0, tab_grant = NULL, updated_at = ?
           WHERE tab_key = ?`,
          now,
          tabKey,
        );
        return;
      }

      case "tab:detached": {
        const tabKey = makeTabKey(attachment.connectionId, msg.tabId);
        const existing = this.queryTab(`WHERE tab_key = ?`, tabKey);
        this.ctx.storage.sql.exec(`DELETE FROM attached_tabs WHERE tab_key = ?`, tabKey);
        if (this.getCurrentTabKey() === tabKey) {
          this.clearCurrentTabKey();
        }
        this.notifyAccessWaiters(tabKey, { status: "detached", reason: msg.reason });
        if (msg.reason) {
          this.recordRecentDetach({
            tabId: msg.tabId,
            shareId: formatTabShareId(attachment.browserPrefix, msg.tabId),
            browserName: msg.browserName ?? existing?.browser_name ?? undefined,
            url: msg.url ?? existing?.url ?? undefined,
            title: msg.title ?? existing?.title ?? undefined,
            reason: msg.reason,
            detachedAt: now,
          });
        }
        return;
      }

      case "command:response": {
        if (this.pendingWaiters.get(msg.commandId)?.connectionId !== attachment.connectionId) return;
        if (msg.result.type === "tab_opened") {
          const key = makeTabKey(attachment.connectionId, msg.result.tabId);
          if (this.queryTab("WHERE tab_key = ?", key)) this.setCurrentTabKey(key);
        }
        this.completePendingCommand(msg.commandId, msg.result, null);
        return;
      }

      case "command:error": {
        if (this.pendingWaiters.get(msg.commandId)?.connectionId !== attachment.connectionId) return;
        this.completePendingCommand(msg.commandId, null, msg.error);
        return;
      }

      case "tabs:clear_plaintext": {
        delete attachment.hostedName;
        attachment.evaluationApi = msg.evaluationApi;
        ws.serializeAttachment(attachment);
        this.ctx.storage.sql.exec(
          `DELETE FROM attached_tabs WHERE connection_id = ?`,
          attachment.connectionId,
        );
        this.ctx.storage.sql.exec(`DELETE FROM recent_detaches`);
        const currentKey = this.getCurrentTabKey();
        if (currentKey?.startsWith(`${attachment.connectionId}:`)) {
          this.clearCurrentTabKey();
        }
        this.notifyAccessWaitersForConnection(attachment.connectionId, {
          status: "detached",
          reason: "e2ee_only",
        });
        return;
      }

      case "peer:announce": {
        attachment.deviceCert = msg.deviceCert;
        ws.serializeAttachment(attachment);
        return;
      }

      case "relay:response": {
        const waiter = this.pendingRelayWaiters.get(msg.envelope.envelopeId);
        if (!waiter || waiter.connectionId !== attachment.connectionId) return;
        clearTimeout(waiter.timer);
        this.pendingRelayWaiters.delete(msg.envelope.envelopeId);
        waiter.resolve({ ok: true, envelope: msg.envelope });
        return;
      }

      case "relay:error": {
        const waiter = this.pendingRelayWaiters.get(msg.envelopeId);
        if (!waiter || waiter.connectionId !== attachment.connectionId) return;
        clearTimeout(waiter.timer);
        this.pendingRelayWaiters.delete(msg.envelopeId);
        waiter.resolve({
          ok: false,
          error: { code: msg.code, message: msg.message },
        });
        return;
      }
    }
  }

  private completePendingCommand(
    commandId: string,
    result: AgentCommandResult | null,
    error: CommandError | null,
  ): void {
    const completedAt = Date.now();
    const row = this.ctx.storage.sql
      .exec<CommandRow>(
        `SELECT id, tab_key, tab_id, command_json, status, result_json, error_code, error_message, created_at, completed_at
         FROM commands
         WHERE id = ?`,
        commandId,
      )
      .toArray()[0];

    if (!row) return;

    if (result) {
      this.ctx.storage.sql.exec(
        `UPDATE commands
         SET status = 'completed', result_json = ?, error_code = NULL, error_message = NULL, completed_at = ?
         WHERE id = ?`,
        // Return live grants and recent tabs only to the caller, never persist the inventory.
        result.type === "browser_inventory" ? null : JSON.stringify(result),
        completedAt,
        commandId,
      );

      if (result.type === "navigated" && row.tab_key) {
        this.ctx.storage.sql.exec(
          `UPDATE attached_tabs
           SET active_tab_granted = 0, tab_grant = NULL, url = COALESCE(?, url), updated_at = ?
           WHERE tab_key = ?`,
          result.url ?? null,
          completedAt,
          row.tab_key,
        );
      } else if (result.type === "snapshot" && row.tab_key) {
        this.ctx.storage.sql.exec(
          `UPDATE attached_tabs SET active_tab_granted = 1, tab_grant = ?, url = ?, title = ?, updated_at = ? WHERE tab_key = ?`,
          result.grant ?? null,
          result.url,
          result.title,
          completedAt,
          row.tab_key,
        );
      }
    } else if (error) {
      this.ctx.storage.sql.exec(
        `UPDATE commands
         SET status = 'failed', result_json = NULL, error_code = ?, error_message = ?, completed_at = ?
         WHERE id = ?`,
        error.code,
        error.message,
        completedAt,
        commandId,
      );

      if (error.code === "ACTIVE_TAB_REQUIRED" && row.tab_key) {
        this.ctx.storage.sql.exec(
          `UPDATE attached_tabs SET active_tab_granted = 0, tab_grant = NULL, updated_at = ? WHERE tab_key = ?`,
          completedAt,
          row.tab_key,
        );
      }
    }

    const waiter = this.pendingWaiters.get(commandId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pendingWaiters.delete(commandId);
      const updated = this.ctx.storage.sql
        .exec<CommandRow>(
          `SELECT id, tab_key, tab_id, command_json, status, result_json, error_code, error_message, created_at, completed_at
           FROM commands
           WHERE id = ?`,
          commandId,
        )
        .toArray()[0];
      if (updated) {
        waiter.resolve({ ...this.rowToCommandRecord(updated), result });
      }
    }
  }

  private handleSocketDisconnect(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment) return;

    this.ctx.storage.sql.exec(
      `DELETE FROM attached_tabs WHERE connection_id = ?`,
      attachment.connectionId,
    );

    const currentKey = this.getCurrentTabKey();
    if (currentKey?.startsWith(`${attachment.connectionId}:`)) {
      this.clearCurrentTabKey();
    }

    const now = Date.now();
    for (const [commandId, waiter] of this.pendingWaiters.entries()) {
      if (waiter.connectionId !== attachment.connectionId) continue;
      clearTimeout(waiter.timer);
      this.pendingWaiters.delete(commandId);

      const error: CommandError = {
        code: "EXTENSION_DISCONNECTED",
        message: "Chrome extension disconnected before completing the command",
      };
      this.ctx.storage.sql.exec(
        `UPDATE commands
         SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?
         WHERE id = ? AND status = 'pending'`,
        error.code,
        error.message,
        now,
        commandId,
      );

      const row = this.ctx.storage.sql
        .exec<CommandRow>(
          `SELECT id, tab_key, tab_id, command_json, status, result_json, error_code, error_message, created_at, completed_at
           FROM commands
           WHERE id = ?`,
          commandId,
        )
        .toArray()[0];
      if (row) {
        waiter.resolve(this.rowToCommandRecord(row));
      }
    }

    for (const [envelopeId, waiter] of this.pendingRelayWaiters.entries()) {
      if (waiter.connectionId !== attachment.connectionId) continue;
      clearTimeout(waiter.timer);
      this.pendingRelayWaiters.delete(envelopeId);
      waiter.resolve({
        ok: false,
        error: {
          code: "PEER_DISCONNECTED",
          message: "Browser extension disconnected before returning an encrypted response",
        },
      });
    }

    this.notifyAccessWaitersForConnection(attachment.connectionId, { status: "disconnected" });
  }

  private persistImmediateFailure(
    commandId: string,
    tabKey: string | null,
    tabId: number | null,
    command: AgentCommand,
    error: CommandError,
    now: number,
  ): CommandRecord {
    this.ctx.storage.sql.exec(
      `INSERT INTO commands (id, tab_key, tab_id, command_json, status, result_json, error_code, error_message, created_at, completed_at)
       VALUES (?, ?, ?, ?, 'failed', NULL, ?, ?, ?, ?)`,
      commandId,
      tabKey,
      tabId,
      JSON.stringify(command),
      error.code,
      error.message,
      now,
      now,
    );
    this.trimCommandHistory();

    return {
      id: commandId,
      tabKey,
      tabId,
      command,
      status: "failed",
      result: null,
      error,
      createdAt: now,
      completedAt: now,
    };
  }

  private queryTab(where: string, ...params: SqlStorageValue[]): AttachedTabRow | null {
    return (
      this.ctx.storage.sql
        .exec<AttachedTabRow>(`SELECT ${TAB_COLUMNS} FROM attached_tabs ${where} LIMIT 1`, ...params)
        .toArray()[0] ?? null
    );
  }

  /** Resolves a tab by tabKey, share ID, or URL. */
  private findTab(target: string): AttachedTabRow | null {
    const key = target.trim();
    const byKey = this.queryTab(`WHERE tab_key = ?`, key);
    if (byKey) return byKey;

    const ref = parseTabShareId(key);
    if (ref) {
      const byShareId = this.queryTab(
        `WHERE browser_prefix = ? AND tab_id = ?`,
        ref.browserPrefix,
        ref.tabId,
      );
      if (byShareId) return byShareId;
    }

    return this.queryTab(
      `WHERE url = ? ORDER BY active_tab_granted DESC, updated_at DESC`,
      key,
    );
  }

  private selectTargetTab(target?: string): AttachedTabRow | null {
    if (target) {
      const matched = this.findTab(target);
      if (matched) {
        this.setCurrentTabKey(matched.tab_key);
      }
      return matched;
    }

    const currentKey = this.getCurrentTabKey();
    if (currentKey) {
      const current = this.queryTab(`WHERE tab_key = ?`, currentKey);
      if (current) return current;
    }

    const fallback = this.queryTab(`ORDER BY active_tab_granted DESC, attached_at ASC`);
    if (fallback) {
      this.setCurrentTabKey(fallback.tab_key);
    }
    return fallback;
  }

  /**
   * Returns the browser's share ID prefix, assigning one on first sight. With all 32
   * prefixes taken, reclaims the one from the least recently seen offline browser.
   */
  private assignBrowserPrefix(browserId: string, now: number): string {
    const sql = this.ctx.storage.sql;
    const known = sql
      .exec<{ prefix: string }>(`SELECT prefix FROM browsers WHERE browser_id = ?`, browserId)
      .toArray()[0];
    if (known) {
      sql.exec(`UPDATE browsers SET last_seen_at = ? WHERE browser_id = ?`, now, browserId);
      return known.prefix;
    }

    const taken = sql
      .exec<{ browser_id: string; prefix: string }>(
        `SELECT browser_id, prefix FROM browsers ORDER BY last_seen_at ASC`,
      )
      .toArray();
    const takenPrefixes = new Set(taken.map((b) => b.prefix));
    const free = [...BASE32_ALPHABET].filter((p) => !takenPrefixes.has(p));
    // Keep "b" free for Browsish whenever other prefixes are available.
    const preferredFree = free.filter((p) => p !== "b");
    const pool = preferredFree.length > 0 ? preferredFree : free;

    let prefix = pool[Math.floor(Math.random() * pool.length)];
    if (prefix === undefined) {
      const online = new Set(
        this.ctx
          .getWebSockets("extension")
          .map((ws) => (ws.deserializeAttachment() as SocketAttachment | null)?.browserPrefix),
      );
      const reclaimed = taken.find((b) => !online.has(b.prefix));
      if (!reclaimed) throw new Error("All browser prefixes are in use by connected browsers");
      sql.exec(`DELETE FROM browsers WHERE browser_id = ?`, reclaimed.browser_id);
      prefix = reclaimed.prefix;
    }

    sql.exec(
      `INSERT INTO browsers (browser_id, prefix, last_seen_at) VALUES (?, ?, ?)`,
      browserId,
      prefix,
      now,
    );
    return prefix;
  }

  private pruneStaleTabs(): void {
    const activeConnectionIds = new Set<string>();
    for (const ws of this.ctx.getWebSockets("extension")) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.connectionId) {
        activeConnectionIds.add(att.connectionId);
      }
    }

    const rows = this.ctx.storage.sql
      .exec<{ tab_key: string; connection_id: string }>(
        `SELECT tab_key, connection_id FROM attached_tabs`,
      )
      .toArray();

    for (const row of rows) {
      if (!activeConnectionIds.has(row.connection_id)) {
        this.ctx.storage.sql.exec(`DELETE FROM attached_tabs WHERE tab_key = ?`, row.tab_key);
      }
    }
  }

  private recordRecentDetach(detach: RecentTabDetach): void {
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO recent_detaches (id, tab_id, share_id, browser_name, url, title, reason, detached_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      detach.tabId,
      detach.shareId ?? null,
      detach.browserName ?? null,
      detach.url ?? null,
      detach.title ?? null,
      detach.reason,
      detach.detachedAt,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM recent_detaches
       WHERE id NOT IN (
         SELECT id FROM recent_detaches ORDER BY detached_at DESC LIMIT ?
       )`,
      MAX_RECENT_DETACHES,
    );
  }

  private readRecentDetaches(): RecentTabDetach[] {
    const cutoff = Date.now() - RECENT_DETACH_TTL_MS;
    this.ctx.storage.sql.exec(`DELETE FROM recent_detaches WHERE detached_at < ?`, cutoff);
    const rows = this.ctx.storage.sql
      .exec<RecentDetachRow>(
        `SELECT tab_id, share_id, browser_name, url, title, reason, detached_at
         FROM recent_detaches
         ORDER BY detached_at DESC
         LIMIT ?`,
        MAX_RECENT_DETACHES,
      )
      .toArray();

    return rows.map((row) => ({
      tabId: row.tab_id,
      ...(row.share_id ? { shareId: row.share_id } : {}),
      ...(row.browser_name ? { browserName: row.browser_name } : {}),
      ...(row.url ? { url: row.url } : {}),
      ...(row.title ? { title: row.title } : {}),
      reason: row.reason as TabDetachReason,
      detachedAt: row.detached_at,
    }));
  }

  private readAttachedTabs(): AttachedTab[] {
    const rows = this.ctx.storage.sql
      .exec<AttachedTabRow>(`SELECT ${TAB_COLUMNS} FROM attached_tabs ORDER BY attached_at ASC`)
      .toArray();

    return rows.map((row) => ({
      tabKey: row.tab_key,
      tabId: row.tab_id,
      shareId: formatTabShareId(row.browser_prefix, row.tab_id),
      browserName: row.browser_name ?? undefined,
      windowId: row.window_id ?? undefined,
      url: row.url ?? undefined,
      title: row.title ?? undefined,
      activeTabGranted: row.active_tab_granted === 1,
      grant: row.tab_grant ?? undefined,
      attachedAt: row.attached_at,
      updatedAt: row.updated_at,
    }));
  }

  private getCurrentTabKey(): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(`SELECT value FROM meta WHERE key = 'current_tab_key'`)
      .toArray()[0];
    return row?.value || null;
  }

  private setCurrentTabKey(tabKey: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO meta (key, value) VALUES ('current_tab_key', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      tabKey,
    );
  }

  private clearCurrentTabKey(): void {
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE key = 'current_tab_key'`);
  }

  private resolveCurrentTabKey(tabs: AttachedTab[]): string | null {
    if (tabs.length === 0) return null;
    const stored = this.getCurrentTabKey();
    if (stored && tabs.some((t) => t.tabKey === stored)) {
      return stored;
    }
    const fallback = tabs.find((t) => t.activeTabGranted) ?? tabs[0]!;
    this.setCurrentTabKey(fallback.tabKey);
    return fallback.tabKey;
  }

  private findSocketByConnectionId(connectionId: string): WebSocket | null {
    const sockets = this.ctx.getWebSockets(`conn:${connectionId}`);
    return sockets[0] ?? null;
  }

  /** A reconnect can overlap the old socket. Discovery and both transports use the same winner. */
  private connectedBrowsers(): Map<string, BrowserConnection> {
    const newest = new Map<string, BrowserConnection>();
    for (const ws of this.ctx.getWebSockets("extension")) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (!attachment?.browserPrefix || !attachment.connectionId) continue;
      const previous = newest.get(attachment.browserPrefix);
      if (!previous || attachment.connectedAt >= previous.attachment.connectedAt) {
        newest.set(attachment.browserPrefix, { ws, attachment });
      }
    }
    return new Map([...newest].sort(([a], [b]) => a.localeCompare(b)));
  }

  private sendToSocket(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send failure on closing socket
    }
  }

  private setUserSub(userSub: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO meta (key, value) VALUES ('user_sub', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      userSub,
    );
  }

  private trimCommandHistory(): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM commands
       WHERE id NOT IN (
         SELECT id FROM commands ORDER BY created_at DESC LIMIT ?
       )`,
      MAX_COMMAND_HISTORY,
    );
  }

  private rowToCommandRecord(row: CommandRow): CommandRecord {
    const parsedCommand = AgentCommandSchema.parse(JSON.parse(row.command_json));
    const parsedResult = row.result_json
      ? AgentCommandResultSchema.parse(JSON.parse(row.result_json))
      : null;

    const error: CommandError | null =
      row.error_code && row.error_message
        ? {
            code: row.error_code as CommandError["code"],
            message: row.error_message,
          }
        : null;

    return {
      id: row.id,
      tabKey: row.tab_key,
      tabId: row.tab_id,
      command: parsedCommand,
      status: row.status as CommandRecord["status"],
      result: parsedResult,
      error,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    };
  }
}
