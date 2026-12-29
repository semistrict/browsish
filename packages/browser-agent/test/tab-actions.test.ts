import type { PageCommand } from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_RUNTIME_VERSION, type ElementCapture } from "../src/page/runtime-api";
import type { TabAccessModel } from "../src/platform";
import { createPageRuntimeClient } from "../src/tabs/page-runtime-client";
import { createTabCommandExecutor, type TabActionOutcome } from "../src/tabs/tab-actions";
import type { CropToElement } from "../src/tabs/viewport-image";
import { FakeBrowser } from "./fake-browser";

const TAB = 42;
/** The tab the user is looking at while the agent works in `TAB`. */
const USER_TAB = 7;

function setup(tabAccess: TabAccessModel, url = "https://github.com/settings/profile") {
  const browser = new FakeBrowser(tabAccess, PAGE_RUNTIME_VERSION);
  const tab = browser.openTab(TAB, url, "GitHub Settings");
  // Cropping needs a real canvas: element-screenshot.browser.test.ts covers it in Chromium.
  const crops: Array<Parameters<CropToElement>> = [];
  const crop: CropToElement = async (...args) => {
    crops.push(args);
    return "Q1JPUA==";
  };
  const { execute } = createTabCommandExecutor(browser.platform, createPageRuntimeClient(browser.platform), crop);
  const executor = {
    /** Runs a command to its end on the fake clock. */
    async execute(tabId: number, command: PageCommand): Promise<TabActionOutcome> {
      const outcome = execute(tabId, command);
      await vi.runAllTimersAsync();
      return outcome;
    },
  };
  return { browser, tab, executor, execute, crops };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function expectSnapshotOf(outcome: TabActionOutcome, url: string): void {
  expect(outcome).toMatchObject({ ok: true, result: { type: "snapshot", url } });
}

function expectGrantRevoked(outcome: TabActionOutcome): void {
  expect(outcome).toMatchObject({ ok: true, result: { type: "navigated", activeTabGrantRevoked: true } });
  if (outcome.ok && outcome.result.type === "navigated") {
    expect(outcome.result.note).toContain("different origin");
  }
}

describe("tab commands on an activeTab host", () => {
  it("keeps access and returns a fresh snapshot on same-origin browser_navigate", async () => {
    const { executor } = setup("activeTab");
    const outcome = await executor.execute(TAB, {
      type: "browser_navigate",
      url: "https://github.com/settings/personal-access-tokens/new",
    });
    expectSnapshotOf(outcome, "https://github.com/settings/personal-access-tokens/new");
  });

  it("reports activeTabGrantRevoked when browser_navigate crosses origins", async () => {
    const { executor } = setup("activeTab");
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expectGrantRevoked(outcome);
    if (outcome.ok && outcome.result.type === "navigated") {
      expect(outcome.result.url).toBe("https://example.com/other");
    }
  });

  it("waits for a same-origin load after a click and returns the new page snapshot", async () => {
    const { browser, executor } = setup("activeTab", "https://github.com/settings/personal-access-tokens/new");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://github.com/settings/personal-access-tokens/123");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "Generate token", ref: "e1" });
    expectSnapshotOf(outcome, "https://github.com/settings/personal-access-tokens/123");
    // The new document got a fresh runtime that re-shows the click in its top pill.
    expect(browser.callsTo("syncRecent").at(-1)?.args.slice(0, 1)).toEqual(["mutation"]);
  });

  it("reports revocation when a click triggers a cross-origin navigation", async () => {
    const { browser, executor } = setup("activeTab");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://external.example.com/done");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "External link", ref: "e1" });
    expectGrantRevoked(outcome);
  });
});

describe("tab commands on a host with permanent tab access", () => {
  it("returns a fresh snapshot when browser_navigate crosses origins", async () => {
    const { executor } = setup("permanent");
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expectSnapshotOf(outcome, "https://example.com/other");
  });

  it("returns the new page snapshot when a click crosses origins", async () => {
    const { browser, executor } = setup("permanent");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://external.example.com/done");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "External link", ref: "e1" });
    expectSnapshotOf(outcome, "https://external.example.com/done");
  });

  it("never reports a revoked grant, even if the host refuses scripting", async () => {
    const { tab, executor } = setup("permanent");
    tab.granted = false;
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "ACTIVE_TAB_REQUIRED" } });
  });
});

describe("page runtime sequencing", () => {
  it("injects the runtime once, then reuses the current runtime", async () => {
    const { browser, executor } = setup("permanent");
    await executor.execute(TAB, { type: "browser_snapshot" });
    await executor.execute(TAB, { type: "browser_snapshot" });
    expect(browser.injections).toEqual([TAB]);
    expect(browser.callsTo("snapshot").map((c) => c.args)).toEqual([
      [false, null, true],
      [false, null, true],
    ]);
  });

  it("replaces a runtime left by an older loopin version", async () => {
    const { browser, tab, executor } = setup("permanent");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION - 1;
    await executor.execute(TAB, { type: "browser_snapshot" });
    expect(browser.injections).toEqual([TAB]);
    expect(tab.runtimeVersion).toBe(PAGE_RUNTIME_VERSION);
  });

  it("temporarily hides the overlay during screenshot capture and flashes the indicator afterward", async () => {
    const { browser, tab, executor } = setup("activeTab");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION;

    const outcome = await executor.execute(TAB, { type: "browser_take_screenshot" });

    expect(outcome).toEqual({ ok: true, result: { type: "screenshot", mimeType: "image/jpeg", base64: "AQID" } });
    expect(browser.screenshots).toEqual([{ tabId: TAB, format: "jpeg", quality: 50 }]);
    expect(browser.callsTo("setOverlayHidden").map((c) => c.args)).toEqual([[true], [false]]);
    expect(browser.callsTo("indicate").map((c) => c.args)).toEqual([["query", "Taking screenshot"]]);
  });

  it("refuses to capture a background tab rather than switch the user to it", async () => {
    const { browser, executor } = setup("activeTab");
    browser.openTab(USER_TAB, "https://user.test/");
    const before = [...browser.activations];

    for (const command of [
      { type: "browser_take_screenshot" },
      { type: "browser_take_screenshot", ref: "e7" },
    ] as const) {
      expect(await executor.execute(TAB, command)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("foreground: true") },
      });
    }

    expect(browser.activations).toEqual(before);
    expect(browser.screenshots).toEqual([]);
  });

  it("captures a background tab when told to use the foreground, then switches back", async () => {
    const { browser, executor } = setup("activeTab");
    browser.openTab(USER_TAB, "https://user.test/");
    const before = browser.activations.length;

    expect(await executor.execute(TAB, { type: "browser_take_screenshot", foreground: true })).toMatchObject({ ok: true });
    expect(browser.activations.slice(before)).toEqual([TAB, USER_TAB]);

    // Also when the capture fails.
    browser.runtime.prepareElementCapture = () => ({ ok: false, error: { code: "ELEMENT_NOT_FOUND", message: "gone" } });
    expect(await executor.execute(TAB, { type: "browser_take_screenshot", ref: "e1", foreground: true }))
      .toMatchObject({ ok: false });
    expect(browser.shownTab()).toBe(USER_TAB);
  });

  it("returns to the user's tab, not another agent's, when agents capture at the same time", async () => {
    const { browser, executor } = setup("activeTab");
    browser.openTab(43, "https://other-agent.test/");
    browser.openTab(USER_TAB, "https://user.test/");

    const command = { type: "browser_take_screenshot", foreground: true } as const;
    const outcomes = await Promise.all([executor.execute(TAB, command), executor.execute(43, command)]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(browser.shownTab()).toBe(USER_TAB);
  });

  it("does not inject a runtime just to hide an overlay that is not there", async () => {
    const { browser, executor } = setup("activeTab");
    await executor.execute(TAB, { type: "browser_take_screenshot", raw: true });
    expect(browser.screenshots).toEqual([{ tabId: TAB, format: "png", quality: undefined }]);
    expect(browser.callsTo("setOverlayHidden")).toEqual([]);
    // Only the post-capture indicator flash needs the runtime.
    expect(browser.injections).toEqual([TAB]);
  });

  it("captures an element losslessly, then crops it to the requested encoding", async () => {
    const { browser, tab, executor, crops } = setup("permanent");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION;
    const capture: ElementCapture = {
      clip: { x: 10, y: 20, width: 100, height: 50 },
      viewport: { width: 800, height: 600 },
      truncated: false,
    };
    browser.openTab(USER_TAB, "https://user.test/");
    // Showing a tab can change its layout (Chrome selects it to capture it): measure after that.
    let shownWhenMeasured: number | undefined;
    browser.runtime.prepareElementCapture = () => {
      shownWhenMeasured = browser.shownTab();
      return { ok: true, capture };
    };

    const outcome = await executor.execute(TAB, {
      type: "browser_take_screenshot",
      element: "Pricing table",
      ref: "e7",
      foreground: true,
    });

    expect(outcome).toEqual({
      ok: true,
      result: { type: "screenshot", mimeType: "image/jpeg", base64: "Q1JPUA==", ref: "e7" },
    });
    expect(browser.callsTo("prepareElementCapture").map((c) => c.args)).toEqual([["e7"]]);
    expect(shownWhenMeasured).toBe(TAB);
    expect(browser.screenshots).toEqual([{ tabId: TAB, format: "png", quality: undefined }]);
    expect(crops).toEqual([["AQID", capture, { format: "jpeg", quality: 50 }]]);
    // The element is measured with the overlay already hidden, right before the capture.
    expect(browser.runtimeCalls.map((c) => c.method)).toEqual([
      "setOverlayHidden",
      "prepareElementCapture",
      "setOverlayHidden",
      "indicate",
    ]);
    expect(browser.callsTo("setOverlayHidden").map((c) => c.args)).toEqual([[true], [false]]);
    expect(browser.callsTo("indicate").map((c) => c.args)).toEqual([["query", 'Capturing "Pricing table"']]);
  });

  it("says when an element screenshot shows only part of the element", async () => {
    const { browser, executor, crops } = setup("permanent");
    browser.runtime.prepareElementCapture = () => ({
      ok: true,
      capture: { clip: { x: 0, y: 0, width: 800, height: 600 }, viewport: { width: 800, height: 600 }, truncated: true },
    });

    const outcome = await executor.execute(TAB, { type: "browser_take_screenshot", ref: "e3", raw: true });

    expect(outcome).toMatchObject({
      ok: true,
      result: { type: "screenshot", mimeType: "image/png", note: expect.stringContaining("only its visible part") },
    });
    expect(crops.map(([, , output]) => output)).toEqual([{ format: "png" }]);
  });

  it("reports an element it cannot find without capturing anything", async () => {
    const { browser, tab, executor, crops } = setup("permanent");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION;
    browser.runtime.prepareElementCapture = () => ({
      ok: false,
      error: { code: "ELEMENT_NOT_FOUND", message: 'Ref "e9" not found' },
    });

    const outcome = await executor.execute(TAB, { type: "browser_take_screenshot", ref: "e9" });

    expect(outcome).toEqual({ ok: false, error: { code: "ELEMENT_NOT_FOUND", message: 'Ref "e9" not found' } });
    expect(browser.screenshots).toEqual([]);
    expect(crops).toEqual([]);
    expect(browser.callsTo("setOverlayHidden").map((c) => c.args)).toEqual([[true], [false]]);
  });

  it("reports a closed tab as TAB_NOT_FOUND", async () => {
    const { browser, executor } = setup("permanent");
    browser.closeTab(TAB);
    const outcome = await executor.execute(TAB, { type: "browser_hover", element: "Go", ref: "e1" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
  });
});

describe("reporting the page a navigation leads to", () => {
  const APP = "https://github.com/app";

  /** Draws the page in steps, each `[ms since the document loaded, title, content]`. */
  function drawInSteps(browser: FakeBrowser, steps: Array<[number, string, string]>): void {
    const loadedAt = new Map<string, number>();
    browser.runtime.snapshot = (tab) => {
      if (!loadedAt.has(tab.url)) loadedAt.set(tab.url, Date.now());
      const age = Date.now() - loadedAt.get(tab.url)!;
      const [, title, yaml] = steps.filter(([at]) => at <= age).at(-1)!;
      return { ok: true, result: { type: "snapshot", url: tab.url, title, yaml } };
    };
  }

  const clientRendered: Array<[number, string, string]> = [
    [0, "Loading | App", "- text: Loading"],
    [500, "Caches | App", "- heading \"Caches\""],
    [1_100, "Caches | App", "- button \"Auth Tokens\" [ref=e1]"],
  ];

  it("waits for a page that draws its title first and its content later", async () => {
    const { browser, executor } = setup("activeTab");
    drawInSteps(browser, clientRendered);
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP });
    expect(outcome).toEqual({
      ok: true,
      result: {
        type: "snapshot", url: APP, title: "Caches | App", yaml: '- button "Auth Tokens" [ref=e1]', grant: "temporary",
      },
    });
  });

  it("does the same after a click that navigates", async () => {
    const { browser, executor } = setup("activeTab");
    drawInSteps(browser, clientRendered);
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, APP);
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "App", ref: "e1" });
    expect(outcome).toMatchObject({ ok: true, result: { url: APP, yaml: expect.stringContaining("Auth Tokens") } });
  });

  it("does not hold up an action that stays on the page", async () => {
    const { browser, execute } = setup("activeTab");
    let ticks = 0;
    browser.runtime.snapshot = (tab) => ({
      ok: true,
      result: { type: "snapshot", url: tab.url, title: "Clock", yaml: `- text: ${ticks++}` },
    });
    const startedAt = Date.now();
    const outcome = execute(TAB, { type: "browser_click", element: "Go", ref: "e1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toMatchObject({ ok: true });
    expect(Date.now() - startedAt).toBe(100);
    expect(browser.callsTo("snapshot")).toHaveLength(1);
  });

  describe("with a text to wait for", () => {
    /** A page whose visible text is `textAt(ms since it was asked for first)`, with a snapshot to match. */
    function showText(browser: FakeBrowser, textAt: (age: number) => string): void {
      let since: number | undefined;
      const now = () => textAt(Date.now() - (since ??= Date.now()));
      browser.runtime.hasText = (_tab, [needle]) => now().includes(needle as string);
      browser.runtime.snapshot = (tab) => ({
        ok: true, result: { type: "snapshot", url: tab.url, title: "App", yaml: `- text: ${now()}` },
      });
    }

    it.each([
      { type: "browser_navigate", url: APP },
      { type: "browser_navigate_back" },
      { type: "browser_navigate_forward" },
      { type: "browser_click", element: "App", ref: "e1" },
    ] as const)("answers $type as soon as the page shows it, also after a long silence", async (command) => {
      const { browser, execute } = setup("activeTab");
      // Long enough without a change for the page to count as drawn.
      showText(browser, (age) => (age < 3_000 ? "Loading" : `Auth Tokens ${age}`));
      browser.runtime.click = browser.runtime.historyNav = (tab) => {
        browser.navigateTab(tab.tabId, APP);
        return { ok: true };
      };
      const startedAt = Date.now();
      const outcome = execute(TAB, { ...command, text: "Auth Tokens" });
      await vi.advanceTimersByTimeAsync(3_700);
      expect(await outcome).toMatchObject({
        ok: true, result: { type: "snapshot", url: APP, yaml: expect.stringContaining("Auth Tokens"), textMatched: true },
      });
      expect((await outcome) as object).not.toHaveProperty("result.note");
      expect(Date.now() - startedAt).toBeLessThan(4_000);
    });

    it("follows a click whose navigation starts late, and reports a click that stays as a change", async () => {
      const { browser, executor } = setup("activeTab");
      browser.runtime.hasText = (tab) => tab.url === APP;
      browser.runtime.click = (tab) => {
        setTimeout(() => browser.navigateTab(tab.tabId, APP), 2_000);
        return { ok: true };
      };
      const click: PageCommand = { type: "browser_click", element: "Save", ref: "e1", text: "Saved" };
      expectSnapshotOf(await executor.execute(TAB, click), APP);

      const lines = Array.from({ length: 30 }, (_, i) => `- text: Row ${i}`).join("\n");
      let saved = false;
      browser.runtime.snapshot = (tab) => ({
        ok: true,
        result: { type: "snapshot", url: tab.url, title: "App", yaml: saved ? `${lines}\n- text: Saved` : lines },
      });
      browser.runtime.hasText = () => saved;
      browser.runtime.click = () => {
        setTimeout(() => { saved = true; }, 2_000);
        return { ok: true };
      };
      await executor.execute(TAB, { type: "browser_snapshot" });
      const outcome = await executor.execute(TAB, click);
      expect(outcome).toMatchObject({ ok: true, result: { yaml: expect.stringContaining("Saved"), textMatched: true } });
      expect(JSON.stringify(outcome)).not.toContain("Row 10");
    });

    it("waits for a text to go that shows up only after the page loaded, then for what replaces it", async () => {
      const { browser, executor } = setup("activeTab");
      showText(browser, (age) =>
        age < 300 ? "" : age < 4_000 ? "Loading" : age < 4_400 ? "Caches" : "Caches, Auth Tokens");
      const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP, textGone: "Loading" });
      expect(outcome).toMatchObject({ ok: true, result: { yaml: "- text: Caches, Auth Tokens", textMatched: true } });
    });

    it.each([
      { wait: { text: "Never" }, ms: 8_000, note: 'Waited 8s without success for text to appear: "Never"' },
      { wait: { text: "Never", time: 3 }, ms: 3_000, note: "Waited 3s" },
      { wait: { textGone: "Loading", time: 2 }, ms: 2_000, note: 'for text to disappear: "Loading"' },
    ])("gives up after $ms ms, with the page as it is and a note", async ({ wait, ms, note }) => {
      const { browser, executor } = setup("activeTab");
      showText(browser, () => "Loading");
      const startedAt = Date.now();
      const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP, ...wait });
      expect(outcome).toMatchObject({
        ok: true, result: { yaml: "- text: Loading", textMatched: false, note: expect.stringContaining(note) },
      });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(ms);
      expect(Date.now() - startedAt).toBeLessThan(ms + 1_000);
    });

    it("holds the page to the time given, also once the text was gone for a moment", async () => {
      const { browser, executor } = setup("activeTab");
      showText(browser, (age) => (age < 300 ? "" : age < 1_500 ? "Loading" : "Ready"));
      const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP, textGone: "Loading", time: 1 });
      expect(outcome).toMatchObject({ ok: true, result: { textMatched: false, yaml: "- text: Loading" } });
    });

    it("wants both texts as asked on the same page", async () => {
      const { browser, executor } = setup("activeTab");
      showText(browser, (age) => (age < 1_000 ? "Start" : age < 3_000 ? "Loading, Ready" : "Ready"));
      const wait = { text: "Ready", textGone: "Loading" };
      const outcome = await executor.execute(TAB, { type: "browser_click", element: "Go", ref: "e1", ...wait });
      expect(outcome).toMatchObject({ ok: true, result: { textMatched: true, yaml: "- text: Ready" } });

      showText(browser, () => "Loading, Ready");
      const never = await executor.execute(TAB, { type: "browser_navigate", url: APP, ...wait });
      expect(never).toMatchObject({ ok: true, result: { textMatched: false } });
    });

    it("does not take the text of a page that is replaced while it is captured for that of the next", async () => {
      const { browser, executor } = setup("activeTab");
      const NEXT = `${APP}/signing-in`;
      browser.runtime.hasText = (tab) => tab.url === APP;
      browser.runtime.snapshot = (tab) => {
        if (tab.url === APP) browser.navigateTab(TAB, NEXT);
        return { ok: true, result: { type: "snapshot", url: tab.url, title: "App", yaml: "- text: Signing in" } };
      };
      const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP, text: "Ready" });
      expect(outcome).toMatchObject({ ok: true, result: { url: NEXT, textMatched: false } });
    });

    it.each(["browser_navigate", "browser_wait_for"] as const)("never takes a failure to ask for absence (%s)", async (type) => {
      const { browser, executor } = setup("activeTab");
      const askedAt = Date.now();
      browser.runtime.hasText = () =>
        Date.now() - askedAt < 1_000
          ? { ok: false, error: { code: "EXECUTION_FAILED", message: "runtime missing" } }
          : Date.now() - askedAt < 3_000;
      browser.platform.scripting.ensureAllFrames = async (tabId, version) => {
        await browser.platform.scripting.ensureRuntime(tabId, version);
        return [0];
      };
      browser.runtime.snapshotFrame = (tab) => ({ ok: false, error: { code: "EXECUTION_FAILED", message: tab.url } });
      await executor.execute(TAB, type === "browser_navigate" ? { type, url: APP, textGone: "Loading" } : { type, textGone: "Loading" });
      expect(Date.now() - askedAt).toBeGreaterThanOrEqual(3_000);
    });

    it("answers in time when a page that never finishes loading arrives during the wait", async () => {
      const { browser, tab, executor } = setup("activeTab");
      showText(browser, () => "Loading");
      browser.runtime.click = () => {
        setTimeout(() => {
          Object.assign(tab, { url: APP, status: "loading", runtimeVersion: null });
          browser.emitUpdated(tab, { status: "loading", url: APP });
        }, 12_000);
        return { ok: true };
      };
      const startedAt = Date.now();
      const outcome = await executor.execute(TAB, {
        type: "browser_click", element: "Pay", ref: "e1", text: "Paid", time: 15,
      });
      expect(outcome).toMatchObject({ ok: true, result: { url: APP, textMatched: false } });
      expect(Date.now() - startedAt).toBeLessThan(18_000);
    });

    it("ends a short wait on time when a page that never finishes loading arrives", async () => {
      const { browser, tab, executor } = setup("activeTab");
      showText(browser, () => "Loading");
      browser.runtime.click = () => {
        // After the click has stopped looking for a navigation, so that the wait itself meets the load.
        setTimeout(() => {
          Object.assign(tab, { url: APP, status: "loading", runtimeVersion: null });
          browser.emitUpdated(tab, { status: "loading", url: APP });
        }, 500);
        return { ok: true };
      };
      const startedAt = Date.now();
      const outcome = await executor.execute(TAB, {
        type: "browser_click", element: "Pay", ref: "e1", text: "Paid", time: 1,
      });
      expect(outcome).toMatchObject({
        ok: true, result: { url: APP, textMatched: false, note: expect.stringContaining("Waited 1s") },
      });
      expect(Date.now() - startedAt).toBeLessThan(2_500);
    });

    it("answers in time when a click on a tab that never finishes loading leads to another such page", async () => {
      const { browser, tab, executor } = setup("activeTab");
      showText(browser, () => "Loading");
      tab.status = "loading";
      browser.runtime.click = () => {
        Object.assign(tab, { url: APP, status: "loading", runtimeVersion: null });
        browser.emitUpdated(tab, { status: "loading", url: APP });
        return { ok: true };
      };
      const startedAt = Date.now();
      const outcome = await executor.execute(TAB, {
        type: "browser_click", element: "Pay", ref: "e1", text: "Paid", time: 15,
      });
      expect(outcome).toMatchObject({ ok: true, result: { url: APP, textMatched: false } });
      expect(Date.now() - startedAt).toBeLessThan(18_000);
    });

    it("answers within the relays' 20 s, however slow the page and long the wait", async () => {
      const { browser, tab, executor } = setup("activeTab");
      showText(browser, () => "Loading");
      browser.platform.tabs.navigate = async (tabId, url) => {
        tab.status = "loading";
        setTimeout(() => browser.navigateTab(tabId, url), 9_000);
      };
      const startedAt = Date.now();
      const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP, text: "Never", time: 15 });
      expect(outcome).toMatchObject({ ok: true, result: { textMatched: false } });
      expect(Date.now() - startedAt).toBeLessThan(17_000);
    });

    it("reports lost access when the page moves to another origin meanwhile", async () => {
      const { browser, executor } = setup("activeTab");
      showText(browser, () => "Redirecting");
      setTimeout(() => browser.navigateTab(TAB, "https://login.example.com/"), 1_000);
      expectGrantRevoked(await executor.execute(TAB, { type: "browser_navigate", url: APP, text: "Auth Tokens" }));
    });
  });

  it("returns a page that never stops changing, and says so", async () => {
    const { browser, executor } = setup("activeTab");
    browser.runtime.snapshot = (tab) => ({
      ok: true,
      result: { type: "snapshot", url: tab.url, title: "Clock", yaml: `- text: ${Date.now()}` },
    });
    const startedAt = Date.now();
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: APP });
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(outcome).toMatchObject({ ok: true, result: { url: APP, note: expect.stringContaining("still changing") } });
  });

  it("works with a page whose load never ends, waiting for that load only once", async () => {
    const { browser, tab, executor } = setup("activeTab");
    browser.platform.tabs.navigate = async (_tabId, url) => {
      Object.assign(tab, { url, status: "loading", runtimeVersion: null });
      browser.emitUpdated(tab, { status: "loading", url });
    };
    const startedAt = Date.now();
    expectSnapshotOf(await executor.execute(TAB, { type: "browser_navigate", url: APP }), APP);
    // The relays give a command 20 s.
    expect(Date.now() - startedAt).toBeLessThan(12_000);

    const nextAt = Date.now();
    expectSnapshotOf(await executor.execute(TAB, { type: "browser_snapshot" }), APP);
    expect(Date.now() - nextAt).toBe(0);

    // A new load of the tab is waited for again.
    browser.navigateTab(TAB, `${APP}/next`);
    expectSnapshotOf(await executor.execute(TAB, { type: "browser_snapshot" }), `${APP}/next`);
  });

  it("waits for a server that takes long to answer instead of reporting the previous page", async () => {
    const { browser, tab, executor } = setup("activeTab");
    browser.platform.tabs.navigate = async (tabId, url) => {
      // Chrome says the tab is loading at once, but announces the load when the new page commits.
      tab.status = "loading";
      setTimeout(() => browser.navigateTab(tabId, url), 13_000);
    };
    const startedAt = Date.now();
    expectSnapshotOf(await executor.execute(TAB, { type: "browser_navigate", url: APP }), APP);
    expect(Date.now() - startedAt).toBeLessThan(17_000);
  });

  it("reports lost access when the new page redirects to another origin while it settles", async () => {
    const { browser, executor } = setup("activeTab");
    let redirected = false;
    browser.runtime.snapshot = (tab) => {
      if (!redirected) {
        redirected = true;
        setTimeout(() => browser.navigateTab(TAB, "https://login.example.com/"), 100);
      }
      return { ok: true, result: { type: "snapshot", url: tab.url, title: "", yaml: "- text: Redirecting" } };
    };
    expectGrantRevoked(await executor.execute(TAB, { type: "browser_navigate", url: APP }));
  });
});

describe("browser_batch and snapshot --delta", () => {
  it("runs multiple actions in one round-trip and returns a single post-action delta", async () => {
    const { browser, executor } = setup("activeTab");
    let count = 0;
    browser.runtime.snapshot = (tab) => ({
      ok: true,
      result: {
        type: "snapshot",
        url: tab.url,
        title: tab.title,
        yaml: [
          '- heading "Settings"',
          '- textbox "Name" [ref=e1]',
          `- button "Save (${count})" [ref=e2]`,
          ...Array.from({ length: 20 }, (_, i) => `- paragraph: Static section ${i}`),
        ].join("\n"),
      },
    });
    browser.runtime.click = () => {
      count += 1;
      return { ok: true };
    };

    const initial = await executor.execute(TAB, { type: "browser_snapshot" });
    expect(initial.ok).toBe(true);

    const batched = await executor.execute(TAB, {
      type: "browser_batch",
      steps: [
        { action: "type", ref: "e1", text: "Ada" },
        { action: "click", ref: "e2", element: "Save" },
      ],
    });
    expect(batched.ok).toBe(true);
    if (batched.ok && batched.result.type === "snapshot") {
      expect(batched.result.yaml).toContain('button "Save (1)" [ref=e2]');
      expect(batched.result.yaml).not.toContain("Static section 10");
    }
    expect(browser.callsTo("type")).toHaveLength(1);
    expect(browser.callsTo("click")).toHaveLength(1);
    // One initial snapshot + one final post-batch snapshot
    expect(browser.callsTo("snapshot")).toHaveLength(2);
  });

  it("stops on the first failing batch step when bail is enabled (default)", async () => {
    const { browser, executor } = setup("activeTab");
    browser.runtime.type = () => ({
      ok: false,
      error: { code: "ELEMENT_NOT_FOUND", message: 'Ref "e99" not found.' },
    });
    const res = await executor.execute(TAB, {
      type: "browser_batch",
      steps: [
        { action: "type", ref: "e99", text: "Ada" },
        { action: "click", ref: "e2" },
      ],
    });
    expect(res).toMatchObject({
      ok: false,
      error: { code: "ELEMENT_NOT_FOUND", message: expect.stringContaining("Step 1 (type) failed") },
    });
    expect(browser.callsTo("click")).toHaveLength(0);
  });

  it("supports snapshot --delta to return unchanged or multi-hunk diffs against the previous baseline", async () => {
    const { browser, executor } = setup("activeTab");
    let status = "Idle";
    browser.runtime.snapshot = (tab) => ({
      ok: true,
      result: {
        type: "snapshot",
        url: tab.url,
        title: tab.title,
        yaml: [
          `- status: ${status}`,
          ...Array.from({ length: 20 }, (_, i) => `- paragraph: Item ${i}`),
        ].join("\n"),
      },
    });

    await executor.execute(TAB, { type: "browser_snapshot" });
    const unchanged = await executor.execute(TAB, { type: "browser_snapshot", delta: true });
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok && unchanged.result.type === "snapshot") {
      expect(unchanged.result.yaml).toContain("no page changes");
    }

    status = "Saved";
    const changed = await executor.execute(TAB, { type: "browser_snapshot", delta: true });
    expect(changed.ok).toBe(true);
    if (changed.ok && changed.result.type === "snapshot") {
      expect(changed.result.yaml).toContain("- - status: Idle");
      expect(changed.result.yaml).toContain("+ - status: Saved");
      expect(changed.result.yaml).not.toContain("Item 10");
    }
  });
});
