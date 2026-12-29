import { agentColor, type PageCommand } from "@loopin/protocol";
import type { LocalAttachedTab } from "./store";

/**
 * - "query": the agent only looked (snapshot, screenshot, hover, wait).
 * - "mutation": it acted on the page (click, type, navigate, script…).
 * - "done": it told the user it has finished; any later command supersedes it.
 */
export type ActivityKind = "query" | "mutation" | "done";

export interface TabActivity {
  lastQueryAt?: number;
  lastMutationAt?: number;
  lastCommandAt?: number;
  lastCommandKind?: ActivityKind;
  lastCommandLabel?: string;
  /** The label describes an agent script and should remain readable after it runs. */
  hasScriptDescription?: boolean;
}

export interface InFlightActivity {
  count: number;
  kind: ActivityKind;
  label: string;
  startedAt: number;
}

export type BadgeConnectionStatus = "disconnected" | "connecting" | "connected";

export type VisualActivityMode =
  | "paused"
  | "connecting"
  | "active-mutation"
  | "active-query"
  | "recent-mutation"
  | "recent-query"
  | "done"
  | "idle";

export interface IconDotSpec {
  color: string;
  ringColor?: string;
  pulse: boolean;
}

export interface ToolbarVisualState {
  agent?: string;
  mode: VisualActivityMode;
  badgeText: string;
  badgeColor: string;
  title: string;
  dot: IconDotSpec | null;
}

/** Keep recent activity (and "done") visible in the toolbar and top pill for 3 minutes. */
export const RECENT_ACTIVITY_WINDOW_MS = 3 * 60 * 1000;

export const BADGE_COLORS = {
  idle: "#16a34a",
  paused: "#d97706",
  connecting: "#64748b",
  query: "#2563eb",
  mutation: "#7c3aed",
  done: "#059669",
} as const;

function truncateLabel(value: string, maxLen = 28): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function classifyCommand(command: PageCommand): { kind: ActivityKind; label: string } {
  switch (command.type) {
    case "browser_snapshot":
      return { kind: "query", label: "Reading page" };
    case "browser_take_screenshot":
      if (command.ref === undefined) return { kind: "query", label: "Taking screenshot" };
      return {
        kind: "query",
        label: command.element ? `Capturing "${truncateLabel(command.element, 20)}"` : "Capturing element",
      };
    case "browser_wait_for":
      if (command.access) return { kind: "query", label: "Waiting for access" };
      if (command.text) return { kind: "query", label: `Waiting for "${truncateLabel(command.text, 20)}"` };
      if (command.textGone) return { kind: "query", label: "Waiting for text to clear" };
      return { kind: "query", label: "Waiting" };
    case "browser_hover":
      return { kind: "query", label: `Hovering "${truncateLabel(command.element, 20)}"` };
    case "browser_click":
      return {
        kind: "mutation",
        label: `${command.doubleClick ? "Double-clicking" : "Clicking"} "${truncateLabel(command.element, 20)}"`,
      };
    case "browser_type":
      return { kind: "mutation", label: `Typing in "${truncateLabel(command.element, 20)}"` };
    case "browser_fill_form":
      return {
        kind: "mutation",
        label: `Filling ${command.fields.length} field${command.fields.length === 1 ? "" : "s"}`,
      };
    case "browser_batch":
      return {
        kind: "mutation",
        label: `Running ${command.steps.length} step${command.steps.length === 1 ? "" : "s"}`,
      };
    case "browser_select_option":
      return { kind: "mutation", label: `Selecting in "${truncateLabel(command.element, 20)}"` };
    case "browser_drag":
      return { kind: "mutation", label: `Dragging "${truncateLabel(command.startElement, 20)}"` };
    case "browser_press_key":
      return { kind: "mutation", label: `Pressing ${truncateLabel(command.key, 16)}` };
    case "browser_navigate":
      return { kind: "mutation", label: "Navigating" };
    case "browser_navigate_back":
      return { kind: "mutation", label: "Going back" };
    case "browser_navigate_forward":
      return { kind: "mutation", label: "Going forward" };
    case "browser_evaluate":
      return {
        kind: "mutation",
        label: command.description ?? (command.element ? `Evaluating "${truncateLabel(command.element, 20)}"` : "Running script"),
      };
    case "browser_done":
      return { kind: "done", label: command.message ? truncateLabel(command.message, 40) : "Done" };
  }
}

export function recordCommandActivity(
  prev: TabActivity | undefined,
  kind: ActivityKind,
  label: string,
  now: number,
  hasScriptDescription = false,
): TabActivity {
  return {
    lastQueryAt: kind === "query" ? now : prev?.lastQueryAt,
    lastMutationAt: kind === "mutation" ? now : prev?.lastMutationAt,
    lastCommandAt: now,
    lastCommandKind: kind,
    lastCommandLabel: label,
    ...(hasScriptDescription && { hasScriptDescription }),
  };
}

/** Activity younger than this reads as "just now". */
export const JUST_NOW_MS = 10_000;

export function formatRelativeAge(ageMs: number): string {
  if (ageMs < JUST_NOW_MS) return "just now";
  const seconds = Math.floor(ageMs / 1_000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}

/**
 * Milliseconds until `formatRelativeAge(now - at)` changes or the recent-activity window lapses,
 * or `null` once expired. Schedules exact transitions ("just now" → 10s, every second up to 59s,
 * every minute thereafter, then expiry) instead of polling on a coarse fixed interval.
 */
export function nextRelativeAgeChangeMs(
  at: number,
  now: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): number | null {
  const ageMs = now - at;
  if (ageMs >= windowMs) return null;
  const remaining = windowMs - ageMs;
  if (ageMs < JUST_NOW_MS) return Math.min(JUST_NOW_MS - ageMs, remaining);
  if (ageMs < 60_000) return Math.min(1_000 - (ageMs % 1_000), remaining);
  return Math.min(60_000 - (ageMs % 60_000), remaining);
}

/**
 * Plain-language wording and colors for each activity kind. "query"/"mutation" are internal
 * terms; users see "viewed" (the agent only looked), "interacted" (it clicked, typed, navigated or
 * ran a script) and "finished" (it said it is done).
 */
const ACTIVITY_STYLE = {
  query: {
    past: "Viewed",
    phrase: "viewed",
    working: "Agent viewing",
    badge: "QRY",
    badgeColor: BADGE_COLORS.query,
    dot: "#3b82f6",
    activeDot: { color: "#3b82f6", ringColor: "#bfdbfe" },
  },
  mutation: {
    past: "Interacted",
    phrase: "interacted with",
    working: "Agent acting",
    badge: "ACT",
    badgeColor: BADGE_COLORS.mutation,
    dot: "#8b5cf6",
    activeDot: { color: "#a855f7", ringColor: "#e9d5ff" },
  },
  done: {
    past: "Finished",
    phrase: "finished with",
    working: "Agent finishing",
    badge: "DONE",
    badgeColor: BADGE_COLORS.done,
    dot: "#10b981",
    activeDot: { color: "#10b981", ringColor: "#a7f3d0" },
  },
} as const satisfies Record<ActivityKind, unknown>;

const RECENT_MODE = {
  query: "recent-query",
  mutation: "recent-mutation",
  done: "done",
} as const satisfies Record<ActivityKind, VisualActivityMode>;

/** e.g. "Interacted 15s ago", "Viewed just now", "Finished 2m ago". */
export function describeRecentActivity(kind: ActivityKind, ageMs: number): string {
  return `${ACTIVITY_STYLE[kind].past} ${formatRelativeAge(ageMs)}`;
}

/**
 * The tab's most telling recent activity: "done" while it is the latest command, otherwise a
 * recent mutation outranks a recent query (acting on the page matters more than looking at it).
 */
export function getRecentActivityKind(
  activity: TabActivity | undefined,
  now: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): { kind: ActivityKind; at: number } | null {
  if (!activity) return null;
  const isRecent = (at: number | undefined): at is number => at !== undefined && now - at < windowMs;
  if (activity.lastCommandKind === "done" && isRecent(activity.lastCommandAt)) {
    return { kind: "done", at: activity.lastCommandAt };
  }
  if (isRecent(activity.lastMutationAt)) return { kind: "mutation", at: activity.lastMutationAt };
  if (isRecent(activity.lastQueryAt)) return { kind: "query", at: activity.lastQueryAt };
  return null;
}

const CONNECTING_STATE: ToolbarVisualState = {
  mode: "connecting",
  badgeText: "...",
  badgeColor: BADGE_COLORS.connecting,
  title: "loopin — Reconnecting to service…",
  dot: null,
};

function pausedState(title: string): ToolbarVisualState {
  return { mode: "paused", badgeText: "!", badgeColor: BADGE_COLORS.paused, title, dot: null };
}

/** A command still running; "done" is instantaneous and never shows as in flight. */
function isWorking(inFlight: InFlightActivity | undefined): inFlight is InFlightActivity {
  return inFlight !== undefined && inFlight.count > 0 && inFlight.kind !== "done";
}

function activeState(inFlight: InFlightActivity): ToolbarVisualState {
  const style = ACTIVITY_STYLE[inFlight.kind];
  return {
    mode: inFlight.kind === "mutation" ? "active-mutation" : "active-query",
    badgeText: style.badge,
    badgeColor: style.badgeColor,
    title: `loopin — ${style.working}: ${inFlight.label}`,
    dot: { ...style.activeDot, pulse: true },
  };
}

function recentState(kind: ActivityKind, ageMs: number, subject: string, detail?: string): ToolbarVisualState {
  const style = ACTIVITY_STYLE[kind];
  const suffix = detail ? ` · ${detail}` : "";
  return {
    mode: RECENT_MODE[kind],
    badgeText: style.badge,
    badgeColor: style.badgeColor,
    title: `loopin — Agent ${style.phrase} ${subject} (${formatRelativeAge(ageMs)}${suffix})`,
    dot: { color: style.dot, pulse: false },
  };
}

export function getTabVisualState(
  tab: LocalAttachedTab,
  wsStatus: BadgeConnectionStatus,
  inFlight: InFlightActivity | undefined,
  now: number,
): ToolbarVisualState {
  const state = tabVisualState(tab, wsStatus, inFlight, now);
  if (!tab.agent) return state;
  return {
    ...state,
    agent: tab.agent,
    title: `${tab.agent} · ${state.title}`,
    dot: { ...state.dot, color: agentColor(tab.agent), pulse: state.dot?.pulse ?? false },
  };
}

function tabVisualState(
  tab: LocalAttachedTab,
  wsStatus: BadgeConnectionStatus,
  inFlight: InFlightActivity | undefined,
  now: number,
): ToolbarVisualState {
  if (!tab.activeTabGranted) {
    if (tab.pendingSiteAccess) return pausedState("loopin — Click to allow access to this new tab");
    return pausedState("loopin — Access paused after switching sites (click to resume)");
  }
  if (wsStatus !== "connected") return CONNECTING_STATE;
  if (isWorking(inFlight)) return activeState(inFlight);

  const recent = getRecentActivityKind(tab.activity, now);
  if (recent) {
    return recentState(recent.kind, now - recent.at, "this tab", tab.activity?.lastCommandLabel);
  }

  return {
    mode: "idle",
    badgeText: "ON",
    badgeColor: BADGE_COLORS.idle,
    title: "loopin — Tab shared with agent (idle)",
    dot: null,
  };
}

/** Across tabs, the most urgent state wins: acting > looking > recently acted > looked > done. */
const GLOBAL_PRIORITY: readonly ActivityKind[] = ["mutation", "query", "done"];

export function getGlobalVisualState(
  tabs: LocalAttachedTab[],
  wsStatus: BadgeConnectionStatus,
  inFlightByTab: ReadonlyMap<number, InFlightActivity>,
  now: number,
): ToolbarVisualState | null {
  if (tabs.length === 0) return null;
  if (tabs.some((t) => !t.activeTabGranted)) {
    return pausedState("loopin — A shared tab needs a click to resume access");
  }
  if (wsStatus !== "connected") return CONNECTING_STATE;

  const working = tabs.map((tab) => inFlightByTab.get(tab.tabId)).filter(isWorking);
  for (const kind of GLOBAL_PRIORITY) {
    const active = working.find((inFlight) => inFlight.kind === kind);
    if (active) return activeState(active);
  }

  const latestAt = new Map<ActivityKind, number>();
  for (const tab of tabs) {
    const recent = getRecentActivityKind(tab.activity, now);
    if (recent) latestAt.set(recent.kind, Math.max(latestAt.get(recent.kind) ?? 0, recent.at));
  }
  for (const kind of GLOBAL_PRIORITY) {
    const at = latestAt.get(kind);
    if (at !== undefined) return recentState(kind, now - at, "a shared tab");
  }

  return {
    mode: "idle",
    badgeText: tabs.length > 1 ? String(tabs.length) : "ON",
    badgeColor: BADGE_COLORS.idle,
    title:
      tabs.length > 1
        ? `loopin — ${tabs.length} tabs shared (idle)`
        : "loopin — 1 tab shared (idle)",
    dot: null,
  };
}

/**
 * Returns milliseconds until the earliest recent-activity window expires (or null if none are active).
 */
export function nextActivityExpiryDelayMs(
  tabs: LocalAttachedTab[],
  now: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): number | null {
  let earliestRemaining: number | null = null;
  for (const tab of tabs) {
    const { lastMutationAt, lastQueryAt, lastCommandAt } = tab.activity ?? {};
    for (const ts of [lastMutationAt, lastQueryAt, lastCommandAt]) {
      if (ts === undefined) continue;
      const remaining = ts + windowMs - now;
      if (remaining > 0 && (earliestRemaining === null || remaining < earliestRemaining)) {
        earliestRemaining = remaining;
      }
    }
  }
  return earliestRemaining;
}
