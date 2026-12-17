/**
 * Canonical Browsish cloud-browser MCP tool definitions shared between:
 * - `browsish.semistrict.com/mcp` (`deploy/cloudflare/src/mcp.ts`)
 * - `loopin mcp` local stdio MCP (`apps/cli/src/mcp-stdio.ts`)
 * - `loopin browsish` CLI subcommands (`apps/cli/src/browsish-commands.ts`)
 *
 * Kept dependency-free so both bundled workers and Node's native TypeScript runner can import it directly.
 */

export interface BrowsishMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export const BROWSISH_INSTANCE_TOOLS: readonly BrowsishMcpToolDefinition[] = [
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
