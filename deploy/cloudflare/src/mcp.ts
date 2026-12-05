// Streamable HTTP Model Context Protocol (MCP) server for Browsish.
// Combines per-user browser instance management tools with the real
// @playwright/mcp browser automation & screenshot tools.

import {
  PLAYWRIGHT_MCP_TOOLS,
  PLAYWRIGHT_MCP_VERSION,
  PLAYWRIGHT_TOOL_NAMES,
  type McpToolDefinition,
} from "./playwright_tools.ts";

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
  "Browsish provides persistent cloud Chromium browser instances with full Playwright MCP automation, screenshot capture, R2 video recording, and account-wide Tailscale exit-node routing.",
  "Use browsish_list_instances, browsish_create_instance, browsish_select_instance, browsish_rename_instance, browsish_get_instance_status, browsish_snapshot_instance, browsish_sleep_instance, and browsish_delete_instance to manage the user's browser instances.",
  "Use browsish_start_video_recording and browsish_stop_video_recording to record browser activity as MP4/WebM directly to R2, and browsish_list_recordings, browsish_get_recording_url, and browsish_delete_recording to retrieve signed download URLs or manage saved recordings later.",
  "Use browsish_tailscale_status, browsish_tailscale_configure, and browsish_tailscale_disconnect to configure account-wide Tailscale and residential exit nodes across all of the user's browsers.",
  "Use the Playwright browser_* tools (e.g. browser_navigate, browser_snapshot, browser_click, browser_type, browser_take_screenshot, browser_tabs) to automate the currently selected browser instance (or pass the optional `instance` parameter with a slug or instanceId to target a specific browser directly).",
  "If the user has no browser instances yet, calling any Playwright browser_* tool automatically creates and boots a default browser instance.",
].join(" ");

export const BROWSISH_INSTANCE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "browsish_list_instances",
    description:
      "List all of the authenticated user's persistent Browsish browser instances, including running status, share URLs, and which instance is currently selected for Playwright tools.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "List browser instances",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_create_instance",
    description:
      "Create a new persistent cloud Chromium browser instance for the authenticated user. Optionally select it as the active MCP browser and/or boot it immediately.",
    inputSchema: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description: "Optional human-readable name for the browser instance (e.g. 'Work', 'Research').",
        },
        start_url: {
          type: "string",
          description: "Optional initial http:// or https:// URL to open when the browser first boots.",
        },
        select: {
          type: "boolean",
          description: "Whether to select this new instance as the active browser for Playwright tools (default: true).",
        },
        wake: {
          type: "boolean",
          description: "Whether to boot the container immediately instead of waiting for the first browser tool call (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Create browser instance",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_select_instance",
    description:
      "Select which of the user's browser instances subsequent Playwright browser_* tools will control.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The slug (e.g. 'browser-1') or instanceId of the browser instance to select.",
        },
      },
      required: ["instance"],
      additionalProperties: false,
    },
    annotations: {
      title: "Select active browser instance",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_get_instance_status",
    description:
      "Inspect detailed status for a browser instance, including running state, open tabs (when running), active viewer count, saved profile size, and read/write + read-only URLs.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "Optional browser slug or instanceId. Omit to inspect the currently selected browser instance.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Get browser instance status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_rename_instance",
    description: "Rename one of the user's browser instances.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The slug or instanceId of the browser instance to rename.",
        },
        label: {
          type: "string",
          description: "New display name for the browser instance (1-48 characters).",
        },
      },
      required: ["instance", "label"],
      additionalProperties: false,
    },
    annotations: {
      title: "Rename browser instance",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_snapshot_instance",
    description:
      "Capture an immediate live profile checkpoint (cookies, tabs, storage) to R2 without stopping the running browser container.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "Optional browser slug or instanceId. Omit to snapshot the currently selected browser instance.",
        },
      },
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
    name: "browsish_sleep_instance",
    description:
      "Cleanly quiesce Chromium, save the browser profile to R2, and stop the container immediately to save resources.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "Optional browser slug or instanceId. Omit to sleep the currently selected browser instance.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Sleep browser instance",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "browsish_delete_instance",
    description:
      "Permanently delete a browser instance from the user's account, stopping its container and deleting its saved profile if owned by the user.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The slug or instanceId of the browser instance to delete.",
        },
      },
      required: ["instance"],
      additionalProperties: false,
    },
    annotations: {
      title: "Delete browser instance",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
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
        instance: {
          type: "string",
          description: "Optional browser slug or instanceId. Omit to record the currently selected browser instance.",
        },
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
      "Stop the active video recording on a browser instance, finalize encoding, upload the video to R2, and return its recordingId and time-limited signed download URL.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "Optional browser slug or instanceId. Omit to stop recording on the currently selected browser instance.",
        },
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
      "Configure or update account-wide Tailscale across all of the user's Browsish browsers using a reusable/ephemeral Tailscale auth key (tskey-auth-...) and/or select an exit node (or pass empty string '' for direct Cloudflare egress).",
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
          description: "If true and no browser is currently running, wake the selected browser (creating one if needed) so Tailscale connects and discovers available exit nodes immediately (default: false).",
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
      "Disconnect account-wide Tailscale, clear the saved auth key, and switch all running browsers back to direct egress.",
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
  ...PLAYWRIGHT_MCP_TOOLS,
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
  listInstances(): Promise<{
    selectedSlug: string | null;
    instances: McpInstanceSummary[];
  }>;
  createInstance(params: {
    label?: string | null;
    startUrl?: string | null;
    select?: boolean;
    wake?: boolean;
  }): Promise<McpInstanceSummary>;
  selectInstance(identifier: string): Promise<McpInstanceSummary>;
  getInstanceStatus(identifier?: string | null): Promise<{
    instance: McpInstanceSummary;
    idleMs: number | null;
    tabs: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }>;
    activeTabId: number;
  }>;
  renameInstance(identifier: string, label: string): Promise<McpInstanceSummary>;
  snapshotInstance(identifier?: string | null): Promise<{
    instance: McpInstanceSummary;
    snapshot: { snapshot_id: string; size_bytes: number; updated_at: number };
  }>;
  sleepInstance(identifier?: string | null): Promise<{
    instance: McpInstanceSummary;
    alreadyStopped?: boolean;
    snapshot?: { snapshot_id: string; size_bytes: number; updated_at: number } | null;
  }>;
  deleteInstance(identifier: string): Promise<{
    slug: string;
    instanceId: string;
    label: string;
    destroyed: boolean;
  }>;
  startVideoRecording(params: {
    instance?: string | null;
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
    instance?: string | null;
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
  callPlaywrightTool(params: {
    instance?: string | null;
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

export function buildWwwAuthenticateHeader(
  origin: string,
  options?: { error?: string; errorDescription?: string },
): string {
  const metadataUrl = `${origin.replace(/\/+$/, "")}/.well-known/oauth-protected-resource/mcp`;
  const parts = [
    `Bearer realm="browsish"`,
    `resource_metadata="${metadataUrl}"`,
  ];
  if (options?.error) {
    parts.push(`error="${options.error.replace(/"/g, "")}"`);
  }
  if (options?.errorDescription) {
    parts.push(
      `error_description="${options.errorDescription.replace(/["\r\n]/g, " ").slice(0, 200)}"`,
    );
  }
  return parts.join(", ");
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() || null : null;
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
  backend: McpBackend,
  name: string,
  rawArgs: unknown,
): Promise<McpToolResult> {
  const args = asObject(rawArgs);

  try {
    switch (name) {
      case "browsish_list_instances": {
        const res = await backend.listInstances();
        return textResult(res);
      }

      case "browsish_create_instance": {
        const label = optionalString(args, "label");
        const startUrl = optionalString(args, "start_url");
        const select = typeof args.select === "boolean" ? args.select : true;
        const wake = typeof args.wake === "boolean" ? args.wake : false;
        const created = await backend.createInstance({ label, startUrl, select, wake });
        return textResult(created);
      }

      case "browsish_select_instance": {
        const instance = optionalString(args, "instance");
        if (!instance) {
          return textResult("Missing required argument: instance", true);
        }
        const selected = await backend.selectInstance(instance);
        return textResult(selected);
      }

      case "browsish_get_instance_status": {
        const instance = optionalString(args, "instance");
        const status = await backend.getInstanceStatus(instance);
        return textResult(status);
      }

      case "browsish_rename_instance": {
        const instance = optionalString(args, "instance");
        const label = optionalString(args, "label");
        if (!instance) {
          return textResult("Missing required argument: instance", true);
        }
        if (!label) {
          return textResult("Missing required argument: label", true);
        }
        const renamed = await backend.renameInstance(instance, label);
        return textResult(renamed);
      }

      case "browsish_snapshot_instance": {
        const instance = optionalString(args, "instance");
        const res = await backend.snapshotInstance(instance);
        return textResult(res);
      }

      case "browsish_sleep_instance": {
        const instance = optionalString(args, "instance");
        const res = await backend.sleepInstance(instance);
        return textResult(res);
      }

      case "browsish_delete_instance": {
        const instance = optionalString(args, "instance");
        if (!instance) {
          return textResult("Missing required argument: instance", true);
        }
        const res = await backend.deleteInstance(instance);
        return textResult(res);
      }

      case "browsish_start_video_recording": {
        const instance = optionalString(args, "instance");
        const format =
          args.format === "webm" ? "webm" : args.format === "mp4" || args.format === undefined ? "mp4" : null;
        if (!format) {
          return textResult("Invalid format: expected 'mp4' or 'webm'", true);
        }
        const res = await backend.startVideoRecording({
          instance,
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
        const instance = optionalString(args, "instance");
        const recordingId = optionalString(args, "recording_id");
        const expiresInSeconds = optionalNumber(args, "expires_in_seconds");
        const res = await backend.stopVideoRecording({
          instance,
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
        if (!PLAYWRIGHT_TOOL_NAMES.has(name)) {
          return textResult(`Unknown tool: ${name}`, true);
        }
        const targetInstance = optionalString(args, "instance");
        const forwardedArgs: Record<string, unknown> = { ...args };
        delete forwardedArgs.instance;

        const { result } = await backend.callPlaywrightTool({
          instance: targetInstance,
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
  backend: McpBackend,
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
        response: jsonRpcResult(id, { tools: ALL_MCP_TOOLS }),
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
      const toolResult = await executeToolCall(backend, toolName, params.arguments);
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
  options: { backend: McpBackend },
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
        options.backend,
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
    options.backend,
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
