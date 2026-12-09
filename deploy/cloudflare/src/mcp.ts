// Streamable HTTP Model Context Protocol (MCP) server for Browsish.
// Combines per-user browser instance management tools with the real
// @playwright/mcp browser automation & screenshot tools.

import {
  CONTAINER_MCP_TOOLS,
  PLAYWRIGHT_MCP_VERSION,
  CONTAINER_TOOL_NAMES,
  type McpToolDefinition,
} from "./container_tools.ts";

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const MCP_SERVER_INFO = {
  name: "browsish",
  version: "1.0.0",
} as const;

export const MCP_INSTRUCTIONS = [
  "Browsish provides each user a single persistent cloud Chromium browser with full Playwright MCP automation, screenshot capture, R2 video recording, and Tailscale exit-node routing.",
  "Use browsish_get_browser, browsish_snapshot_browser, browsish_sleep_browser, and browsish_reset_browser to inspect, checkpoint, sleep, or reset the browser's data directory.",
  "Use browsish_start_video_recording and browsish_stop_video_recording to record browser activity as MP4/WebM directly to R2, and browsish_list_recordings, browsish_get_recording_url, and browsish_delete_recording to retrieve signed download URLs or manage saved recordings later.",
  "Use browsish_tailscale_status, browsish_tailscale_configure, and browsish_tailscale_disconnect to configure Tailscale and residential exit nodes for your browser.",
  "Use the Playwright browser_* tools (e.g. browser_navigate, browser_snapshot, browser_click, browser_type, browser_take_screenshot, browser_tabs) to automate your persistent cloud browser directly.",
  "Use browsish_get_collab, browsish_inspect_elements_at, and browsish_collab_action to read multiplayer page markup (comment pins, arrows, rectangles, pen/highlighter strokes, text labels) and tab chat, inspect exact shape dimensions and the live DOM elements underneath comment points or arrow tips, and reply to or resolve comments.",
].join(" ");

export const BROWSISH_INSTANCE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "browsish_get_browser",
    description:
      "Inspect the authenticated user's persistent Browsish browser, including running state, open tabs (when running), active viewer count, saved profile size, and fresh read/write + read-only URLs. A URL opens on a new device only within 10 minutes, then keeps working on the devices that opened it in time; call again for fresh ones.",
    inputSchema: {
      type: "object",
      properties: {
        wake: {
          type: "boolean",
          description: "Whether to boot the container immediately if it is sleeping (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Get browser status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_snapshot_browser",
    description:
      "Capture an immediate live profile checkpoint (cookies, tabs, storage) to R2 without stopping the running browser container.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Snapshot browser profile",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_sleep_browser",
    description:
      "Cleanly quiesce Chromium, save the browser profile to R2, and stop the container immediately to save resources.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Sleep browser",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_reset_browser",
    description:
      "Stop the browser container and permanently wipe its saved data directory (cookies, logins, localStorage, extensions, history, and open tabs) so the next start begins with a fresh Chromium profile.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Reset browser data directory",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_start_video_recording",
    description:
      "Start recording video (MP4 or WebM) of the active browser tab using Chrome DevTools screencast + ffmpeg. When finished, call browsish_stop_video_recording to upload the recording to R2 and get a signed download URL.",
    inputSchema: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["mp4", "webm"],
          description: "Output video container format (default: 'mp4', H.264/yuv420p faststart).",
        },
        fps: {
          type: "number",
          description: "Frames per second (5-30, default: 15).",
        },
        quality: {
          type: "number",
          description: "JPEG screencast capture quality (30-100, default: 80).",
        },
        max_width: {
          type: "number",
          description: "Optional maximum video width in pixels (320-3840).",
        },
        max_height: {
          type: "number",
          description: "Optional maximum video height in pixels (240-2160).",
        },
        max_duration_sec: {
          type: "number",
          description: "Safety auto-stop duration in seconds (5-900, default: 300).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Start video recording",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_stop_video_recording",
    description:
      "Stop the active video recording on the browser, finalize encoding, upload the video to R2, and return its recordingId and time-limited signed download URL.",
    inputSchema: {
      type: "object",
      properties: {
        recording_id: {
          type: "string",
          description: "Optional recordingId returned by browsish_start_video_recording to verify which recording is stopped.",
        },
        expires_in_seconds: {
          type: "number",
          description: "Signed download URL lifetime in seconds (60-604800, default: 3600 = 1 hour).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Stop video recording & upload to R2",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_list_recordings",
    description:
      "List the authenticated user's saved R2 video recordings (newest first) and any active recordings currently in progress.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum number of saved recordings to return (1-200, default: 20).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "List video recordings",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_get_recording_url",
    description:
      "Generate a fresh time-limited signed download/streaming URL for a previously captured video recording stored in R2.",
    inputSchema: {
      type: "object",
      properties: {
        recording_id: {
          type: "string",
          description: "The recordingId returned by browsish_stop_video_recording or browsish_list_recordings.",
        },
        expires_in_seconds: {
          type: "number",
          description: "Signed URL lifetime in seconds (60-604800, default: 3600 = 1 hour).",
        },
        download: {
          type: "boolean",
          description: "If true, sets Content-Disposition: attachment so browsers download the file instead of playing inline (default: false).",
        },
      },
      required: ["recording_id"],
      additionalProperties: false,
    },
    annotations: {
      title: "Get signed recording download URL",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_delete_recording",
    description:
      "Permanently delete a saved video recording from R2 and remove it from the user's recordings list.",
    inputSchema: {
      type: "object",
      properties: {
        recording_id: {
          type: "string",
          description: "The recordingId to delete.",
        },
      },
      required: ["recording_id"],
      additionalProperties: false,
    },
    annotations: {
      title: "Delete video recording",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_tailscale_status",
    description:
      "Inspect the user's account-wide Tailscale configuration, connected tailnet, selected exit node, discovered residential/exit nodes, and optionally the live egress IP.",
    inputSchema: {
      type: "object",
      properties: {
        check_egress_ip: {
          type: "boolean",
          description: "If true and a browser is running, also probe the live outbound egress IP address (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Get Tailscale status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_tailscale_configure",
    description:
      "Configure or update Tailscale for the user's Browsish browser using a reusable/ephemeral Tailscale auth key (tskey-auth-...) and/or select an exit node (or pass empty string '' for direct Cloudflare egress).",
    inputSchema: {
      type: "object",
      properties: {
        auth_key: {
          type: "string",
          description: "Reusable + ephemeral Tailscale auth key (starts with 'tskey-auth-'). Required on first setup; omit when only changing exit_node.",
        },
        exit_node: {
          type: "string",
          description: "Exit node IP, hostname, or MagicDNS name to route traffic through, or '' (empty string) for direct egress.",
        },
        wake_if_needed: {
          type: "boolean",
          description: "If true and the browser is currently sleeping, wake it so Tailscale connects and discovers available exit nodes immediately (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Configure Tailscale & exit node",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "browsish_tailscale_disconnect",
    description:
      "Disconnect Tailscale, clear the saved auth key, and switch the browser back to direct egress.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Disconnect Tailscale",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [
  ...BROWSISH_INSTANCE_TOOLS,
  ...CONTAINER_MCP_TOOLS,
];

export type McpContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: Record<string, unknown> };

export interface McpToolResult {
  content: McpContentItem[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/** Tools only some callers get (admins: mcp_reports.ts), with their own handler. */
export interface McpToolGroup {
  tools: readonly McpToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

/** What answers one caller's MCP requests. */
export interface McpServer {
  backend: McpBackend;
  extraTools?: McpToolGroup;
}

export interface McpInstanceSummary {
  slug: string;
  instanceId: string;
  label: string;
  startUrl: string | null;
  createdAt: number;
  lastOpenedAt: number;
  owned: boolean;
  selected: boolean;
  running: boolean;
  needsUpgrade: boolean;
  snapshotSizeBytes: number;
  activeClients: number;
  readWriteUrl: string;
  readUrl: string;
}

export interface McpRecordingSummary {
  recordingId: string;
  instanceId: string;
  instanceSlug: string;
  instanceLabel: string;
  format: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number;
  fps: number;
  createdAt: number;
}

export interface McpBackend {
  getBrowserStatus(params?: { wake?: boolean }): Promise<{
    browser: McpInstanceSummary;
    idleMs: number | null;
    tabs: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }>;
    activeTabId: number;
  }>;
  snapshotBrowser(): Promise<{
    browser: McpInstanceSummary;
    snapshot: { snapshot_id: string; size_bytes: number; updated_at: number };
  }>;
  sleepBrowser(): Promise<{
    browser: McpInstanceSummary;
    alreadyStopped?: boolean;
    snapshot?: { snapshot_id: string; size_bytes: number; updated_at: number } | null;
  }>;
  resetBrowser(): Promise<{
    browser: McpInstanceSummary;
    reset: boolean;
  }>;
  startVideoRecording(params: {
    format?: "mp4" | "webm";
    fps?: number;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    maxDurationSec?: number;
  }): Promise<{
    recordingId: string;
    instanceSlug: string;
    instanceId: string;
    format: string;
    contentType: string;
    fps: number;
    quality: number;
    maxDurationSec: number;
    startedAt: number;
    targetUrl: string;
    targetTitle: string;
  }>;
  stopVideoRecording(params: {
    recordingId?: string | null;
    expiresInSeconds?: number;
  }): Promise<{
    recording: McpRecordingSummary;
    downloadUrl: string;
    expiresAt: number;
    framesWritten: number;
    cdpFramesReceived: number;
  }>;
  listRecordings(params: { limit?: number }): Promise<{
    recordings: McpRecordingSummary[];
    activeRecordings: Array<{
      instanceSlug: string;
      instanceId: string;
      recordingId: string;
      format: string;
      fps: number;
      elapsedMs: number;
      framesWritten: number;
    }>;
  }>;
  getRecordingUrl(params: {
    recordingId: string;
    expiresInSeconds?: number;
    download?: boolean;
  }): Promise<{
    recording: McpRecordingSummary;
    downloadUrl: string;
    expiresAt: number;
  }>;
  deleteRecording(recordingId: string): Promise<{
    recordingId: string;
    deleted: boolean;
  }>;
  getTailscaleStatus(params: { checkEgressIp?: boolean }): Promise<Record<string, unknown>>;
  configureTailscale(params: {
    authKey?: string;
    exitNode?: string;
    wakeIfNeeded?: boolean;
  }): Promise<Record<string, unknown>>;
  disconnectTailscale(): Promise<Record<string, unknown>>;
  callContainerTool(params: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{
    instanceSlug: string;
    instanceLabel: string;
    result: McpToolResult;
  }>;
}

export function mcpCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
  };
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function textResult(data: unknown, isError = false): McpToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function asObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function optionalString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed || null;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  if (typeof val === "number" && Number.isFinite(val)) return val;
  return undefined;
}

async function executeToolCall(
  server: McpServer,
  name: string,
  rawArgs: unknown,
): Promise<McpToolResult> {
  const { backend, extraTools } = server;
  const args = asObject(rawArgs);

  try {
    if (extraTools?.tools.some((tool) => tool.name === name)) {
      return await extraTools.call(name, args);
    }
    switch (name) {
      case "browsish_get_browser": {
        const wake = typeof args.wake === "boolean" ? args.wake : false;
        const status = await backend.getBrowserStatus({ wake });
        return textResult(status);
      }

      case "browsish_snapshot_browser":
      case "browsish_snapshot_instance": {
        const res = await backend.snapshotBrowser();
        return textResult(res);
      }

      case "browsish_sleep_browser":
      case "browsish_sleep_instance": {
        const res = await backend.sleepBrowser();
        return textResult(res);
      }

      case "browsish_reset_browser": {
        const res = await backend.resetBrowser();
        return textResult(res);
      }

      // Legacy aliases for older desktop app binaries that still query multi-instance tool names.
      case "browsish_list_instances": {
        const status = await backend.getBrowserStatus({ wake: false });
        return textResult({
          selectedSlug: status.browser.slug,
          selectedInstanceId: status.browser.instanceId,
          instances: [status.browser],
        });
      }

      case "browsish_create_instance": {
        const wake = typeof args.wake === "boolean" ? args.wake : false;
        const status = await backend.getBrowserStatus({ wake });
        return textResult(status.browser);
      }

      case "browsish_get_instance_status": {
        const status = await backend.getBrowserStatus({ wake: false });
        return textResult({
          instance: status.browser,
          browser: status.browser,
          idleMs: status.idleMs,
          tabs: status.tabs,
          activeTabId: status.activeTabId,
        });
      }

      case "browsish_start_video_recording": {
        const format =
          args.format === "webm" ? "webm" : args.format === "mp4" || args.format === undefined ? "mp4" : null;
        if (!format) {
          return textResult("Invalid format: expected 'mp4' or 'webm'", true);
        }
        const res = await backend.startVideoRecording({
          format,
          fps: optionalNumber(args, "fps"),
          quality: optionalNumber(args, "quality"),
          maxWidth: optionalNumber(args, "max_width"),
          maxHeight: optionalNumber(args, "max_height"),
          maxDurationSec: optionalNumber(args, "max_duration_sec"),
        });
        return textResult(res);
      }

      case "browsish_stop_video_recording": {
        const recordingId = optionalString(args, "recording_id");
        const expiresInSeconds = optionalNumber(args, "expires_in_seconds");
        const res = await backend.stopVideoRecording({
          recordingId,
          expiresInSeconds,
        });
        return textResult(res);
      }

      case "browsish_list_recordings": {
        const limit = optionalNumber(args, "limit");
        const res = await backend.listRecordings({ limit });
        return textResult(res);
      }

      case "browsish_get_recording_url": {
        const recordingId = optionalString(args, "recording_id");
        if (!recordingId) {
          return textResult("Missing required argument: recording_id", true);
        }
        const expiresInSeconds = optionalNumber(args, "expires_in_seconds");
        const download = typeof args.download === "boolean" ? args.download : false;
        const res = await backend.getRecordingUrl({
          recordingId,
          expiresInSeconds,
          download,
        });
        return textResult(res);
      }

      case "browsish_delete_recording": {
        const recordingId = optionalString(args, "recording_id");
        if (!recordingId) {
          return textResult("Missing required argument: recording_id", true);
        }
        const res = await backend.deleteRecording(recordingId);
        return textResult(res);
      }

      case "browsish_tailscale_status": {
        const checkEgressIp = typeof args.check_egress_ip === "boolean" ? args.check_egress_ip : false;
        const res = await backend.getTailscaleStatus({ checkEgressIp });
        return textResult(res);
      }

      case "browsish_tailscale_configure": {
        const authKey = typeof args.auth_key === "string" ? args.auth_key.trim() : undefined;
        const exitNode = typeof args.exit_node === "string" ? args.exit_node.trim() : undefined;
        const wakeIfNeeded = typeof args.wake_if_needed === "boolean" ? args.wake_if_needed : false;
        const res = await backend.configureTailscale({
          authKey,
          exitNode,
          wakeIfNeeded,
        });
        return textResult(res);
      }

      case "browsish_tailscale_disconnect": {
        const res = await backend.disconnectTailscale();
        return textResult(res);
      }

      default: {
        if (!CONTAINER_TOOL_NAMES.has(name)) {
          return textResult(`Unknown tool: ${name}`, true);
        }
        const forwardedArgs: Record<string, unknown> = { ...args };
        delete forwardedArgs.instance;

        const { result } = await backend.callContainerTool({
          name,
          arguments: forwardedArgs,
        });

        if (!result || !Array.isArray(result.content)) {
          return textResult("Invalid response from Playwright MCP bridge", true);
        }
        return result;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return textResult(message, true);
  }
}

async function handleSingleRpcMessage(
  msg: JsonRpcRequest,
  server: McpServer,
): Promise<{ response: JsonRpcResponse | null; isInitialize: boolean }> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      response: jsonRpcError(
        typeof msg?.id === "string" || typeof msg?.id === "number" ? msg.id : null,
        -32600,
        "Invalid JSON-RPC 2.0 request",
      ),
      isInitialize: false,
    };
  }

  const hasId =
    Object.prototype.hasOwnProperty.call(msg, "id") &&
    (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null);
  const id = hasId ? (msg.id as string | number | null) : null;

  // JSON-RPC notifications have no id and expect no response payload.
  if (!hasId || msg.method.startsWith("notifications/")) {
    return { response: null, isInitialize: false };
  }

  switch (msg.method) {
    case "initialize": {
      const params = asObject(msg.params);
      const requestedVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (
        MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]
      ).includes(requestedVersion)
        ? requestedVersion
        : MCP_SUPPORTED_PROTOCOL_VERSIONS[0];

      return {
        isInitialize: true,
        response: jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            ...MCP_SERVER_INFO,
            playwrightMcpVersion: PLAYWRIGHT_MCP_VERSION,
          },
          instructions: MCP_INSTRUCTIONS,
        }),
      };
    }

    case "ping": {
      return { response: jsonRpcResult(id, {}), isInitialize: false };
    }

    case "tools/list": {
      return {
        response: jsonRpcResult(id, {
          tools: [...ALL_MCP_TOOLS, ...(server.extraTools?.tools ?? [])],
        }),
        isInitialize: false,
      };
    }

    case "tools/call": {
      const params = asObject(msg.params);
      const toolName = typeof params.name === "string" ? params.name.trim() : "";
      if (!toolName) {
        return {
          response: jsonRpcError(id, -32602, "tools/call requires a string `name`"),
          isInitialize: false,
        };
      }
      const toolResult = await executeToolCall(server, toolName, params.arguments);
      return {
        response: jsonRpcResult(id, toolResult),
        isInitialize: false,
      };
    }

    case "resources/list": {
      return { response: jsonRpcResult(id, { resources: [] }), isInitialize: false };
    }

    case "resources/templates/list": {
      return {
        response: jsonRpcResult(id, { resourceTemplates: [] }),
        isInitialize: false,
      };
    }

    case "prompts/list": {
      return { response: jsonRpcResult(id, { prompts: [] }), isInitialize: false };
    }

    default: {
      return {
        response: jsonRpcError(id, -32601, `Method not found: ${msg.method}`),
        isInitialize: false,
      };
    }
  }
}

export async function handleMcpHttpRequest(
  request: Request,
  server: McpServer,
): Promise<Response> {
  const cors = mcpCorsHeaders();

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }

  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: cors });
  }

  if (request.method === "GET") {
    return new Response(
      JSON.stringify({ error: "Server-initiated SSE stream not supported; use POST /mcp" }),
      {
        status: 405,
        headers: {
          ...cors,
          Allow: "POST, DELETE, OPTIONS",
          "Content-Type": "application/json; charset=utf-8",
        },
      },
    );
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: {
        ...cors,
        Allow: "POST, DELETE, OPTIONS",
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return new Response(JSON.stringify(jsonRpcError(null, -32700, "Parse error: invalid JSON")), {
      status: 400,
      headers: {
        ...cors,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  const existingSessionId = request.headers.get("mcp-session-id")?.trim() || null;
  let responseSessionId = existingSessionId;

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return new Response(
        JSON.stringify(jsonRpcError(null, -32600, "Invalid Request: empty batch")),
        {
          status: 400,
          headers: {
            ...cors,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        },
      );
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of parsed) {
      const { response, isInitialize } = await handleSingleRpcMessage(
        item as JsonRpcRequest,
        server,
      );
      if (isInitialize && !responseSessionId) {
        responseSessionId = crypto.randomUUID();
      }
      if (response) {
        responses.push(response);
      }
    }
    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: {
          ...cors,
          ...(responseSessionId ? { "Mcp-Session-Id": responseSessionId } : {}),
        },
      });
    }
    return new Response(JSON.stringify(responses), {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...(responseSessionId ? { "Mcp-Session-Id": responseSessionId } : {}),
      },
    });
  }

  const { response, isInitialize } = await handleSingleRpcMessage(
    parsed as JsonRpcRequest,
    server,
  );
  if (isInitialize && !responseSessionId) {
    responseSessionId = crypto.randomUUID();
  }
  if (!response) {
    return new Response(null, {
      status: 202,
      headers: {
        ...cors,
        ...(responseSessionId ? { "Mcp-Session-Id": responseSessionId } : {}),
      },
    });
  }

  return new Response(JSON.stringify(response), {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(responseSessionId ? { "Mcp-Session-Id": responseSessionId } : {}),
    },
  });
}
