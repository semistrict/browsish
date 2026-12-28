// Edge multi-device session coordination for whole-browser read-write viewers.
//
// When the same user opens their browser on a second device while another device already holds
// an active whole-browser RW session, `session=ask` rejects the incoming socket with close code
// 4013 (`WS_CLOSE_SESSION_CONFLICT`) before it ever joins multiplayer or transforms the viewport.
// The user is then prompted to either take over the session (default: `session=takeover`, closing
// existing whole-browser sessions with 4014 `WS_CLOSE_SESSION_TAKEN_OVER`) or explicitly join as
// a sharing session (`session=share`).

import type { ViewportMetrics } from "./viewport_guard.ts";

/** Another device already holds an active session for this user; prompt to take over or share. */
export const WS_CLOSE_SESSION_CONFLICT = 4013;
export const WS_CLOSE_SESSION_CONFLICT_REASON = "browsish:session-conflict";

/** Another device took over this user's session; stay closed until the user acts. */
export const WS_CLOSE_SESSION_TAKEN_OVER = 4014;
export const WS_CLOSE_SESSION_TAKEN_OVER_REASON = "browsish:session-taken-over";

/** A peer can report a synthetic close (e.g. 1006 on connection loss).
 * Passing it to close() throws and leaves the other viewer connection open. */
export function safeCloseCode(code: number): number {
  return code >= 3000 && code <= 4999 ? code : 1000;
}

export type SessionJoinMode = "ask" | "takeover" | "share";

const VIEWER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function parseSessionJoinMode(raw: string | null): SessionJoinMode {
  switch (raw?.trim()) {
    case "ask":
      return "ask";
    case "takeover":
      return "takeover";
    case "share":
      return "share";
    default:
      // Backwards-compatible default for legacy clients / direct WS callers without `session=`.
      return "share";
  }
}

export function sanitizeViewerId(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return VIEWER_ID_RE.test(trimmed) ? trimmed : null;
}

export interface SessionConflictInfo {
  otherCount: number;
  otherViewport: { w: number; h: number } | null;
  reason: string;
}

export function formatSessionConflictReason(
  otherCount: number,
  otherViewport: { w: number; h: number } | null,
): string {
  const count = Math.max(1, Math.floor(otherCount));
  let out = `${WS_CLOSE_SESSION_CONFLICT_REASON};count=${count}`;
  if (otherViewport && otherViewport.w > 0 && otherViewport.h > 0) {
    out += `;vp=${Math.round(otherViewport.w)}x${Math.round(otherViewport.h)}`;
  }
  return out;
}

interface TrackedOwnerSession<T> {
  id: number;
  viewerId: string | null;
  viewerSub: string | null;
  viewport: ViewportMetrics | null;
  handle: T;
}

export type SessionAdmitResult<T> =
  | {
      admitted: false;
      conflict: SessionConflictInfo;
    }
  | {
      admitted: true;
      id: number;
      /** Stale sockets from the same tab/viewerId that were silently replaced. */
      replaced: T[];
      /** Active sockets on other devices of the same user evicted by `takeover`. */
      takenOver: T[];
    };

/**
 * Tracks active whole-browser read-write viewer sessions in `BrowsishContainer`.
 * Conflict detection and takeover eviction are scoped strictly to the same user (`viewerSub`),
 * leaving different users and tab-link guests untouched.
 */
export class OwnerSessionTracker<T> {
  private nextId = 1;
  private sessions = new Map<number, TrackedOwnerSession<T>>();

  checkConflict(params: {
    viewerId: string | null;
    viewerSub: string | null;
  }): SessionConflictInfo | null {
    let otherCount = 0;
    let otherViewport: { w: number; h: number } | null = null;
    for (const entry of this.sessions.values()) {
      if (entry.viewerSub !== params.viewerSub) continue;
      if (params.viewerId !== null && entry.viewerId === params.viewerId) continue;
      otherCount += 1;
      if (!otherViewport && entry.viewport) {
        otherViewport = {
          w: Math.round(entry.viewport.w),
          h: Math.round(entry.viewport.h),
        };
      }
    }
    if (otherCount === 0) return null;
    return {
      otherCount,
      otherViewport,
      reason: formatSessionConflictReason(otherCount, otherViewport),
    };
  }

  admit(params: {
    viewerId: string | null;
    viewerSub: string | null;
    mode: SessionJoinMode;
    handle: T;
  }): SessionAdmitResult<T> {
    if (params.mode === "ask") {
      const conflict = this.checkConflict({
        viewerId: params.viewerId,
        viewerSub: params.viewerSub,
      });
      if (conflict) {
        return { admitted: false, conflict };
      }
    }

    const replaced: T[] = [];
    const takenOver: T[] = [];
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.viewerSub !== params.viewerSub) continue;
      const sameViewer = params.viewerId !== null && entry.viewerId === params.viewerId;
      if (sameViewer) {
        this.sessions.delete(id);
        replaced.push(entry.handle);
      } else if (params.mode === "takeover") {
        this.sessions.delete(id);
        takenOver.push(entry.handle);
      }
    }

    const id = this.nextId++;
    this.sessions.set(id, {
      id,
      viewerId: params.viewerId,
      viewerSub: params.viewerSub,
      viewport: null,
      handle: params.handle,
    });
    return { admitted: true, id, replaced, takenOver };
  }

  updateViewport(id: number, vp: ViewportMetrics): void {
    const entry = this.sessions.get(id);
    if (entry) {
      entry.viewport = vp;
    }
  }

  unregister(id: number): void {
    this.sessions.delete(id);
  }

  size(): number {
    return this.sessions.size;
  }
}
