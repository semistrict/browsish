import { parseArgs } from "node:util";
import type { BrowsishMcpToolResult } from "./browsish-browser";
import type { LoopinRelayClient } from "./client";

export interface BrowsishCommandIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

function formatHelp(cmd: string): string {
  return `Manage your persistent Browsish cloud browser (uses your single Bouncer login):

Usage:
  ${cmd} browsish status                        Show running state, open tabs, and URLs
  ${cmd} browsish wake                          Boot the Browsish container if sleeping
  ${cmd} browsish sleep                         Save profile to R2 and stop the container
  ${cmd} browsish snapshot                      Capture a live profile checkpoint to R2
  ${cmd} browsish reset                         Stop and wipe the saved browser profile

  ${cmd} browsish record start [--format mp4|webm] [--fps <n>] [--quality <n>] [--max-duration <sec>]
  ${cmd} browsish record stop [--id <recId>] [--expires <sec>]
  ${cmd} browsish record list [--limit <n>]
  ${cmd} browsish record url <recId> [--expires <sec>] [--download]
  ${cmd} browsish record delete <recId>

  ${cmd} browsish tailscale status [--check-ip]
  ${cmd} browsish tailscale configure [--auth-key <tskey>] [--exit-node <node>] [--wake]
  ${cmd} browsish tailscale disconnect

  ${cmd} browsish tool <mcpToolName> [jsonArgs] Call any Browsish MCP tool directly`;
}

function printToolResult(result: BrowsishMcpToolResult, json: boolean, io: BrowsishCommandIo): number {
  if (json) {
    io.stdout(JSON.stringify(result, null, 2));
    return result.isError ? 1 : 0;
  }
  const text = result.content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n")
    .trim();
  if (result.isError) {
    io.stderr(text || "Browsish command failed");
    return 1;
  }
  if (text) io.stdout(text);
  return 0;
}

function parseOptionalInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${flag}: ${raw}`);
  return n;
}

export async function runBrowsishCommand(
  client: LoopinRelayClient,
  args: string[],
  options: { cmd: string; json: boolean; io: BrowsishCommandIo },
): Promise<number> {
  const { cmd, json, io } = options;
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    io.stdout(formatHelp(cmd));
    return 0;
  }

  const rest = args.slice(1);

  switch (sub) {
    case "status": {
      const res = await client.callBrowsishMcpTool("browsish_get_browser", { wake: false });
      return printToolResult(res, json, io);
    }

    case "wake": {
      const res = await client.callBrowsishMcpTool("browsish_get_browser", { wake: true });
      return printToolResult(res, json, io);
    }

    case "sleep": {
      const res = await client.callBrowsishMcpTool("browsish_sleep_browser", {});
      return printToolResult(res, json, io);
    }

    case "snapshot": {
      const res = await client.callBrowsishMcpTool("browsish_snapshot_browser", {});
      return printToolResult(res, json, io);
    }

    case "reset": {
      const res = await client.callBrowsishMcpTool("browsish_reset_browser", {});
      return printToolResult(res, json, io);
    }

    case "record": {
      const action = rest[0];
      const actionArgs = rest.slice(1);
      if (!action || action === "-h" || action === "--help") {
        io.stdout(formatHelp(cmd));
        return 0;
      }
      if (action === "start") {
        const parsed = parseArgs({
          args: actionArgs,
          options: {
            format: { type: "string" },
            fps: { type: "string" },
            quality: { type: "string" },
            "max-width": { type: "string" },
            "max-height": { type: "string" },
            "max-duration": { type: "string" },
          },
          strict: true,
        });
        const toolArgs: Record<string, unknown> = {};
        if (parsed.values.format) toolArgs.format = parsed.values.format;
        const fps = parseOptionalInt(parsed.values.fps, "fps");
        if (fps !== undefined) toolArgs.fps = fps;
        const quality = parseOptionalInt(parsed.values.quality, "quality");
        if (quality !== undefined) toolArgs.quality = quality;
        const maxWidth = parseOptionalInt(parsed.values["max-width"], "max-width");
        if (maxWidth !== undefined) toolArgs.max_width = maxWidth;
        const maxHeight = parseOptionalInt(parsed.values["max-height"], "max-height");
        if (maxHeight !== undefined) toolArgs.max_height = maxHeight;
        const maxDuration = parseOptionalInt(parsed.values["max-duration"], "max-duration");
        if (maxDuration !== undefined) toolArgs.max_duration_sec = maxDuration;
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_start_video_recording", toolArgs),
          json,
          io,
        );
      }
      if (action === "stop") {
        const parsed = parseArgs({
          args: actionArgs,
          options: {
            id: { type: "string" },
            expires: { type: "string" },
          },
          strict: true,
        });
        const toolArgs: Record<string, unknown> = {};
        if (parsed.values.id) toolArgs.recording_id = parsed.values.id;
        const expires = parseOptionalInt(parsed.values.expires, "expires");
        if (expires !== undefined) toolArgs.expires_in_seconds = expires;
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_stop_video_recording", toolArgs),
          json,
          io,
        );
      }
      if (action === "list") {
        const parsed = parseArgs({
          args: actionArgs,
          options: { limit: { type: "string" } },
          strict: true,
        });
        const limit = parseOptionalInt(parsed.values.limit, "limit");
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_list_recordings", limit !== undefined ? { limit } : {}),
          json,
          io,
        );
      }
      if (action === "url") {
        const parsed = parseArgs({
          args: actionArgs,
          options: {
            expires: { type: "string" },
            download: { type: "boolean", default: false },
          },
          allowPositionals: true,
          strict: true,
        });
        const recordingId = parsed.positionals[0];
        if (!recordingId) {
          io.stderr(`Usage: ${cmd} browsish record url <recId> [--expires <sec>] [--download]`);
          return 1;
        }
        const toolArgs: Record<string, unknown> = { recording_id: recordingId };
        const expires = parseOptionalInt(parsed.values.expires, "expires");
        if (expires !== undefined) toolArgs.expires_in_seconds = expires;
        if (parsed.values.download) toolArgs.download = true;
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_get_recording_url", toolArgs),
          json,
          io,
        );
      }
      if (action === "delete") {
        const recordingId = actionArgs[0];
        if (!recordingId) {
          io.stderr(`Usage: ${cmd} browsish record delete <recId>`);
          return 1;
        }
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_delete_recording", { recording_id: recordingId }),
          json,
          io,
        );
      }
      io.stderr(`Unknown record action: ${action}\n\n${formatHelp(cmd)}`);
      return 1;
    }

    case "tailscale": {
      const action = rest[0];
      const actionArgs = rest.slice(1);
      if (!action || action === "-h" || action === "--help") {
        io.stdout(formatHelp(cmd));
        return 0;
      }
      if (action === "status") {
        const parsed = parseArgs({
          args: actionArgs,
          options: { "check-ip": { type: "boolean", default: false } },
          strict: true,
        });
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_tailscale_status", {
            ...(parsed.values["check-ip"] ? { check_egress_ip: true } : {}),
          }),
          json,
          io,
        );
      }
      if (action === "configure") {
        const parsed = parseArgs({
          args: actionArgs,
          options: {
            "auth-key": { type: "string" },
            "exit-node": { type: "string" },
            wake: { type: "boolean", default: false },
          },
          strict: true,
        });
        const toolArgs: Record<string, unknown> = {};
        if (parsed.values["auth-key"] !== undefined) toolArgs.auth_key = parsed.values["auth-key"];
        if (parsed.values["exit-node"] !== undefined) toolArgs.exit_node = parsed.values["exit-node"];
        if (parsed.values.wake) toolArgs.wake_if_needed = true;
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_tailscale_configure", toolArgs),
          json,
          io,
        );
      }
      if (action === "disconnect") {
        return printToolResult(
          await client.callBrowsishMcpTool("browsish_tailscale_disconnect", {}),
          json,
          io,
        );
      }
      io.stderr(`Unknown tailscale action: ${action}\n\n${formatHelp(cmd)}`);
      return 1;
    }

    case "tool": {
      const toolName = rest[0];
      if (!toolName) {
        io.stderr(`Usage: ${cmd} browsish tool <mcpToolName> [jsonArgs]`);
        return 1;
      }
      let toolArgs: Record<string, unknown> = {};
      if (rest[1] !== undefined) {
        const parsed = JSON.parse(rest[1]) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Tool arguments must be a JSON object.");
        }
        toolArgs = parsed as Record<string, unknown>;
      }
      return printToolResult(await client.callBrowsishMcpTool(toolName, toolArgs), json, io);
    }

    default:
      io.stderr(`Unknown browsish command: ${sub}\n\n${formatHelp(cmd)}`);
      return 1;
  }
}
