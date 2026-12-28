import { DEFAULT_LOCAL_RELAY_PORT, localRelayPortFromUrl } from "@loopin/protocol";

export const TAB_SHARE_TITLE_MAX_CHARS = 100;

export interface TabShareLinkOptions {
  /** The tab's ID for CLIs that reach Browsish itself (see `PopupHost.directShareId`). */
  browsishShareId?: string;
  local?: boolean;
  localRelayUrl?: string;
  /** Whether the local relay is currently connected and serving `/tab/<shareId>` directly. */
  localRelayConnected?: boolean;
  /** Optional single-use `lp2` pairing token appended as `#pair=...` (never sent over HTTP). */
  pairingToken?: string;
}

export interface TabShareMessageOptions extends TabShareLinkOptions {
  /** Optional page title to include in the copied Markdown link text (capped at 100 chars). */
  title?: string;
}

function formatShareLinkTitle(title?: string): string {
  const clean = title?.replace(/\s+/g, " ").trim() ?? "";
  if (!clean) return "";
  const chars = Array.from(clean);
  const bounded =
    chars.length <= TAB_SHARE_TITLE_MAX_CHARS
      ? clean
      : `${chars.slice(0, TAB_SHARE_TITLE_MAX_CHARS - 1).join("").trimEnd()}…`;
  return bounded.replace(/[\\[\]]/g, "\\$&");
}

export function buildTabShareUrl(
  backendUrl: string,
  shareId: string,
  options: TabShareLinkOptions = {},
): string {
  if (!options.local) {
    const direct = options.browsishShareId ? `?browsish=${options.browsishShareId}` : "";
    return `${backendUrl.replace(/\/+$/, "")}/tab/${shareId}${direct}`;
  }

  const fragment = options.pairingToken ? `#pair=${options.pairingToken}` : "";
  const localOrigin = (options.localRelayUrl || `http://127.0.0.1:${DEFAULT_LOCAL_RELAY_PORT}`).replace(/\/+$/, "");

  // When the local relay is running, point directly at 127.0.0.1 — zero Cloudflare requests ever.
  if (options.localRelayConnected) {
    return `${localOrigin}/tab/${shareId}${fragment}`;
  }

  // Before the local relay is started (first-run Chrome bootstrap), point at the static local
  // instructions doc with `?local=...` and keep the one-time pairing token strictly in `#pair=...`
  // (URL fragments are never transmitted over HTTP).
  const port = localRelayPortFromUrl(localOrigin);
  const localParam = port === DEFAULT_LOCAL_RELAY_PORT ? "1" : String(port);
  return `${backendUrl.replace(/\/+$/, "")}/tab/${shareId}?local=${localParam}${fragment}`;
}

export function buildTabShareMessage(
  backendUrl: string,
  shareId: string,
  options: TabShareMessageOptions = {},
): string {
  const title = formatShareLinkTitle(options.title);
  const label = title ? `I have shared a tab with loopin: ${title}` : "I have shared a tab with loopin";
  return `[${label}](${buildTabShareUrl(backendUrl, shareId, options)})`;
}
