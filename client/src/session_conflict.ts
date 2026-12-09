// Helpers for multi-device session conflict / takeover coordination on the client.

export type SessionJoinMode = "ask" | "takeover" | "share";

export const VIEWER_ID_STORAGE_KEY = "browsish.viewer_id";
const VIEWER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface ParsedSessionConflict {
  otherCount: number;
  otherViewport: string | null;
}

/**
 * Parses a server `WS_CLOSE_SESSION_CONFLICT` (4013) close reason such as
 * `"browsish:session-conflict;count=1;vp=1440x900"`.
 */
export function parseSessionConflictReason(reason: string): ParsedSessionConflict {
  let otherCount = 1;
  let otherViewport: string | null = null;
  if (reason) {
    for (const part of reason.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith("count=")) {
        const n = Number.parseInt(trimmed.slice(6), 10);
        if (Number.isFinite(n) && n >= 1) otherCount = n;
      } else if (trimmed.startsWith("vp=")) {
        const m = /^(\d{2,5})x(\d{2,5})$/i.exec(trimmed.slice(3));
        if (m) otherViewport = `${m[1]}×${m[2]}`;
      }
    }
  }
  return { otherCount, otherViewport };
}

/** Formats user-facing copy for the multi-device session choice prompt. */
export function formatSessionConflictCopy(info: ParsedSessionConflict): {
  title: string;
  body: string;
} {
  if (info.otherCount > 1) {
    return {
      title: "Already open on other devices",
      body:
        `Your browser is currently active on ${info.otherCount} other devices. ` +
        "Take over to disconnect them and start a fresh session sized to this screen, " +
        "or join as a sharing session (which transforms the viewport to fit every screen and can break some sites).",
    };
  }
  const vpNote = info.otherViewport ? ` (${info.otherViewport})` : "";
  return {
    title: "Already open on another device",
    body:
      `Your browser is currently active on another device${vpNote}. ` +
      "Take over to disconnect the other device and start a fresh session sized to this screen, " +
      "or join as a sharing session (which transforms the viewport to fit both screens and can break some sites).",
  };
}

/** Returns a stable per-tab viewer ID persisted in `sessionStorage` across reloads. */
export function getOrCreateViewerId(
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof sessionStorage !== "undefined"
    ? sessionStorage
    : null,
): string {
  if (storage) {
    try {
      const existing = storage.getItem(VIEWER_ID_STORAGE_KEY);
      if (existing && VIEWER_ID_RE.test(existing)) return existing;
    } catch {
      // storage blocked
    }
  }
  const fresh =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  if (storage) {
    try {
      storage.setItem(VIEWER_ID_STORAGE_KEY, fresh);
    } catch {
      // storage blocked
    }
  }
  return fresh;
}

/** Updates or removes the `session=` query parameter on a BVS WebSocket URL. */
export function withSessionModeParam(rawWsUrl: string, mode: SessionJoinMode | null): string {
  try {
    const parsed = new URL(rawWsUrl);
    if (mode === null) {
      parsed.searchParams.delete("session");
    } else {
      parsed.searchParams.set("session", mode);
    }
    return parsed.toString();
  } catch {
    return rawWsUrl;
  }
}

/** Reads an explicit `session=` query parameter from a BVS WebSocket URL, if present. */
export function readSessionModeParam(rawWsUrl: string): SessionJoinMode | null {
  try {
    const raw = new URL(rawWsUrl).searchParams.get("session");
    if (raw === "ask" || raw === "takeover" || raw === "share") return raw;
    return null;
  } catch {
    return null;
  }
}

/** Appends `viewer_id` and initial `session` mode query params to a page WebSocket URL. */
export function withViewerSessionParams(
  rawWsUrl: string,
  viewerId: string,
  mode: SessionJoinMode,
): string {
  try {
    const parsed = new URL(rawWsUrl);
    parsed.searchParams.set("viewer_id", viewerId);
    parsed.searchParams.set("session", mode);
    return parsed.toString();
  } catch {
    return rawWsUrl;
  }
}
