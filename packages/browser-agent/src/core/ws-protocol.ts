/**
 * The agent's side of the backend WebSocket's framing: the `/ws` URL it connects to, how it reads
 * server frames, and how it recognizes the backend's minimum-version ratchet ("upgrade required").
 */
import {
  ServerToExtensionMessageSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  type ServerToExtensionMessage,
  type UpgradeRequiredMessage,
} from "@loopin/protocol";
import type { HostDistribution } from "../platform";
import { isDelegatedSession, isDeviceSession, type AgentSession } from "../state/store";
import { AGENT_VERSION } from "../version";

/** The backend refuses this release; the user has to update loopin before it reconnects. */
export interface UpgradeRequiredInfo {
  minVersion: string;
  message: string;
  /** Where to get a newer build, or null when the host has no link to offer. */
  upgradeUrl: string | null;
}

export type ParsedServerFrame =
  | { kind: "pong" }
  | { kind: "message"; message: ServerToExtensionMessage }
  | { kind: "unsupported_command"; commandId: string; errorMessage: string }
  | { kind: "ignore" };

export function buildWsUrl(backendUrl: string, session: AgentSession, browserId: string): string {
  const url = new URL(`${backendUrl}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (isDeviceSession(session) || isDelegatedSession(session)) {
    url.searchParams.set("access_token", session.accessToken);
  } else {
    url.searchParams.set("session_token", session.token);
  }
  url.searchParams.set("browser", browserId);
  url.searchParams.set("v", AGENT_VERSION);
  return url.toString();
}

export function buildLocalWsUrl(
  localRelayUrl: string,
  browserId: string,
  preferredPrefix: string,
  wsToken?: string,
): string {
  const url = new URL(`${localRelayUrl.replace(/\/+$/, "")}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("browser", browserId);
  url.searchParams.set("prefix", preferredPrefix);
  url.searchParams.set("v", AGENT_VERSION);
  if (wsToken) {
    url.searchParams.set("access_token", wsToken);
  }
  return url.toString();
}

export function parseServerFrame(rawData: unknown, distribution: HostDistribution): ParsedServerFrame {
  if (typeof rawData !== "string") return { kind: "ignore" };
  if (rawData === "pong") return { kind: "pong" };

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawData);
  } catch {
    return { kind: "ignore" };
  }

  const parsed = ServerToExtensionMessageSchema.safeParse(parsedJson);
  if (parsed.success) {
    return { kind: "message", message: parsed.data };
  }

  // Forward-compat: if a newer backend dispatches a command this release does not recognize yet,
  // answer with an immediate error instead of letting the caller hang until timeout.
  const frame = parsedJson as { type?: unknown; commandId?: unknown } | null;
  if (
    frame &&
    typeof frame === "object" &&
    (frame.type === "command:dispatch" || frame.type === "browser:command") &&
    typeof frame.commandId === "string"
  ) {
    return {
      kind: "unsupported_command",
      commandId: frame.commandId,
      errorMessage: `This loopin ${distribution.productName} (v${AGENT_VERSION}) does not support this command. Please update the ${distribution.shortProductName}.`,
    };
  }

  return { kind: "ignore" };
}

/** The agent's own update prompt, for hosts the backend's wording does not describe. */
function hostUpgradePrompt(distribution: HostDistribution, minVersion: string | null): UpgradeRequiredInfo {
  const target = minVersion ? ` Update to v${minVersion} or newer to continue.` : " Please update it to continue.";
  return {
    minVersion: minVersion ?? "latest",
    message: `Your loopin ${distribution.productName} (v${AGENT_VERSION}) is out of date.${target}`,
    upgradeUrl: distribution.updateUrl,
  };
}

/** What to tell the user about the backend's `upgrade_required` frame. */
export function upgradeFromMessage(
  message: UpgradeRequiredMessage,
  distribution: HostDistribution,
): UpgradeRequiredInfo {
  if (!distribution.usesBackendUpgradePrompt) return hostUpgradePrompt(distribution, message.minVersion);
  return {
    minVersion: message.minVersion,
    message: message.message,
    upgradeUrl: message.upgradeUrl ?? distribution.updateUrl,
  };
}

/** The ratchet's close code (sent right after `upgrade_required`), or null for any other close. */
export function extractUpgradeFromClose(
  code: number,
  reason: string,
  distribution: HostDistribution,
): UpgradeRequiredInfo | null {
  if (code !== WS_CLOSE_UPGRADE_REQUIRED) return null;
  if (!distribution.usesBackendUpgradePrompt) return hostUpgradePrompt(distribution, null);
  return {
    minVersion: "latest",
    message: reason || `Your loopin ${distribution.productName} is out of date. Please update it to continue.`,
    upgradeUrl: distribution.updateUrl,
  };
}
