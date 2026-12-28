import { describe, expect, it } from "vitest";
import {
  BADGE_COLORS,
  RECENT_ACTIVITY_WINDOW_MS,
  classifyCommand,
  describeRecentActivity,
  getGlobalVisualState,
  getTabVisualState,
  nextActivityExpiryDelayMs,
  nextRelativeAgeChangeMs,
  recordCommandActivity,
  type InFlightActivity,
} from "../src/state/activity";
import type { LocalAttachedTab } from "../src/state/store";

const BASE_TIME = 1_700_000_000_000;

function makeTab(overrides: Partial<LocalAttachedTab> = {}): LocalAttachedTab {
  return {
    tabId: 10,
    windowId: 1,
    url: "https://github.com/settings/tokens",
    title: "Personal Access Tokens",
    activeTabGranted: true,
    ...overrides,
  };
}

describe("activity classification and toolbar state", () => {
  it("classifies read-only commands as query and action/navigation commands as mutation", () => {
    expect(classifyCommand({ type: "browser_snapshot" })).toEqual({
      kind: "query",
      label: "Reading page",
    });
    expect(classifyCommand({ type: "browser_take_screenshot" }).kind).toBe("query");
    expect(classifyCommand({ type: "browser_wait_for", time: 1 }).kind).toBe("query");
    expect(classifyCommand({ type: "browser_hover", element: "Menu", ref: "e1" })).toEqual({
      kind: "query",
      label: 'Hovering "Menu"',
    });

    expect(classifyCommand({ type: "browser_click", element: "Generate token", ref: "e2" })).toEqual({
      kind: "mutation",
      label: 'Clicking "Generate token"',
    });
    expect(
      classifyCommand({ type: "browser_type", element: "Note", ref: "e3", text: "hi" }).kind,
    ).toBe("mutation");
    expect(
      classifyCommand({ type: "browser_navigate", url: "https://github.com/settings" }).kind,
    ).toBe("mutation");
    expect(classifyCommand({ type: "browser_evaluate", function: "() => 1" }).kind).toBe("mutation");
  });

  it("uses the script purpose ahead of the target name and keeps existing fallbacks", () => {
    const command = { type: "browser_evaluate", function: "() => document.title" } as const;
    expect(classifyCommand(command).label).toBe("Running script");
    expect(classifyCommand({ ...command, element: "Title" }).label).toBe('Evaluating "Title"');
    expect(classifyCommand({ ...command, element: "Title", description: "Reading the title" }))
      .toEqual({ kind: "mutation", label: "Reading the title" });
  });

  it("shows blue QRY for active/recent queries and violet ACT for active/recent page interactions", () => {
    const idleTab = makeTab();
    expect(getTabVisualState(idleTab, "connected", undefined, BASE_TIME)).toMatchObject({
      mode: "idle",
      badgeText: "ON",
      badgeColor: BADGE_COLORS.idle,
      dot: null,
    });

    const inFlightQuery: InFlightActivity = {
      count: 1,
      kind: "query",
      label: "Reading page",
      startedAt: BASE_TIME,
    };
    expect(getTabVisualState(idleTab, "connected", inFlightQuery, BASE_TIME)).toMatchObject({
      mode: "active-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      dot: { pulse: true },
    });

    const inFlightMutation: InFlightActivity = {
      count: 1,
      kind: "mutation",
      label: 'Clicking "Save"',
      startedAt: BASE_TIME,
    };
    expect(getTabVisualState(idleTab, "connected", inFlightMutation, BASE_TIME)).toMatchObject({
      mode: "active-mutation",
      badgeText: "ACT",
      badgeColor: BADGE_COLORS.mutation,
      dot: { pulse: true },
    });

    // Recent query shows blue QRY within 3 minutes and reverts to ON after expiry
    const queriedTab = makeTab({
      activity: recordCommandActivity(undefined, "query", "Reading page", BASE_TIME),
    });
    expect(getTabVisualState(queriedTab, "connected", undefined, BASE_TIME + 30_000)).toMatchObject({
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      dot: { pulse: false },
    });
    expect(
      getTabVisualState(queriedTab, "connected", undefined, BASE_TIME + RECENT_ACTIVITY_WINDOW_MS),
    ).toMatchObject({
      mode: "idle",
      badgeText: "ON",
      badgeColor: BADGE_COLORS.idle,
      dot: null,
    });

    // A follow-up snapshot after a mutation still shows violet ACT during the 3-minute window
    let activity = recordCommandActivity(undefined, "mutation", 'Clicking "Save"', BASE_TIME);
    activity = recordCommandActivity(activity, "query", "Reading page", BASE_TIME + 5_000);
    const interactedTab = makeTab({ activity });
    expect(getTabVisualState(interactedTab, "connected", undefined, BASE_TIME + 20_000)).toMatchObject({
      mode: "recent-mutation",
      badgeText: "ACT",
      badgeColor: BADGE_COLORS.mutation,
      title: 'loopin — Agent interacted with this tab (20s ago · Reading page)',
      dot: { pulse: false },
    });
    // Once the mutation ages out, the newer query still shows blue QRY until it also expires
    expect(
      getTabVisualState(interactedTab, "connected", undefined, BASE_TIME + RECENT_ACTIVITY_WINDOW_MS + 1_000),
    ).toMatchObject({
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
    });
  });

  it("prioritizes paused > active > recent mutation > recent query > idle in the global badge", () => {
    const empty = new Map<number, InFlightActivity>();
    const tab1 = makeTab({
      tabId: 1,
      activity: recordCommandActivity(undefined, "query", "Reading page", BASE_TIME),
    });
    const tab2 = makeTab({
      tabId: 2,
      activity: recordCommandActivity(undefined, "mutation", 'Clicking "Generate"', BASE_TIME + 1_000),
    });

    expect(getGlobalVisualState([tab1, tab2], "connected", empty, BASE_TIME + 10_000)).toMatchObject({
      mode: "recent-mutation",
      badgeText: "ACT",
      badgeColor: BADGE_COLORS.mutation,
    });

    const paused = makeTab({ tabId: 3, activeTabGranted: false });
    expect(
      getGlobalVisualState([tab1, tab2, paused], "connected", empty, BASE_TIME + 10_000),
    ).toMatchObject({
      mode: "paused",
      badgeText: "!",
      badgeColor: BADGE_COLORS.paused,
    });

    expect(nextActivityExpiryDelayMs([tab1, tab2], BASE_TIME + 10_000)).toBe(
      RECENT_ACTIVITY_WINDOW_MS - 10_000,
    );
  });

  it("describes recent activity in plain language rather than query/mutation jargon", () => {
    expect(describeRecentActivity("mutation", 3_000)).toBe("Interacted just now");
    expect(describeRecentActivity("mutation", 15_000)).toBe("Interacted 15s ago");
    expect(describeRecentActivity("query", 125_000)).toBe("Viewed 2m ago");
  });

  it("schedules exact relative-age transitions across just-now, seconds, minutes, and expiry", () => {
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME)).toBe(10_000);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 9_250)).toBe(750);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 10_000)).toBe(1_000);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 32_400)).toBe(600);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 59_100)).toBe(900);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 60_000)).toBe(60_000);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 75_000)).toBe(45_000);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 120_000)).toBe(60_000);
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + RECENT_ACTIVITY_WINDOW_MS)).toBeNull();
    expect(nextRelativeAgeChangeMs(BASE_TIME, BASE_TIME + 2_000, 5_000)).toBe(3_000);
  });

  it("shows a green DONE once the agent marks itself done, until its next command", () => {
    let activity = recordCommandActivity(undefined, "mutation", 'Clicking "Generate"', BASE_TIME);
    activity = recordCommandActivity(activity, "done", "Token created", BASE_TIME + 2_000);
    const doneTab = makeTab({ activity });

    expect(classifyCommand({ type: "browser_done" })).toEqual({ kind: "done", label: "Done" });
    expect(classifyCommand({ type: "browser_done", message: "Token created" }).label).toBe("Token created");
    expect(getTabVisualState(doneTab, "connected", undefined, BASE_TIME + 20_000)).toEqual({
      mode: "done",
      badgeText: "DONE",
      badgeColor: BADGE_COLORS.done,
      title: "loopin — Agent finished with this tab (18s ago · Token created)",
      dot: { color: "#10b981", pulse: false },
    });
    expect(describeRecentActivity("done", 20_000)).toBe("Finished 20s ago");

    // The instantaneous done command never shows as in-flight work.
    const inFlightDone: InFlightActivity = { count: 1, kind: "done", label: "Done", startedAt: BASE_TIME };
    expect(getTabVisualState(doneTab, "connected", inFlightDone, BASE_TIME + 2_000).mode).toBe("done");

    // Any later command supersedes done; the earlier click still counts as recent interaction.
    const resumed = makeTab({
      activity: recordCommandActivity(activity, "query", "Reading page", BASE_TIME + 30_000),
    });
    expect(getTabVisualState(resumed, "connected", undefined, BASE_TIME + 31_000).mode).toBe("recent-mutation");

    // Globally, a tab still being worked on outranks one that is done.
    const empty = new Map<number, InFlightActivity>();
    const queried = makeTab({
      tabId: 2,
      activity: recordCommandActivity(undefined, "query", "Reading page", BASE_TIME + 1_000),
    });
    expect(getGlobalVisualState([doneTab, queried], "connected", empty, BASE_TIME + 5_000)).toMatchObject({
      mode: "recent-query",
    });
    expect(getGlobalVisualState([doneTab], "connected", empty, BASE_TIME + 5_000)).toMatchObject({
      mode: "done",
      badgeText: "DONE",
      title: "loopin — Agent finished with a shared tab (just now)",
    });
    expect(nextActivityExpiryDelayMs([doneTab], BASE_TIME + 5_000)).toBe(RECENT_ACTIVITY_WINDOW_MS - 5_000);
  });
});
