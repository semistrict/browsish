/**
 * The extension's dedicated Browsish handoff page as built: exercises live progress transitions,
 * cold-start reassurance, cancel, error/retry, and auth recovery in real headless Chromium.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { AgentStateSnapshot, BrowsishHandoffProgress } from "@loopin/browser-agent";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BROWSISH_HANDOFF_PROGRESS_MESSAGE } from "../src/chrome-messages";

const ORIGIN = "http://handoff.test";

const BASE_STATE: AgentStateSnapshot = {
  connectionMode: "cloud",
  localRelayUrl: "http://127.0.0.1:47821",
  backendUrl: "https://loopin.example.com",
  bouncerIssuer: "https://bouncer.example.com",
  browsishUrl: "https://browsish.example.com",
  browsishSignedIn: true,
  pendingBrowsishLogin: null,
  lastBrowsishHandoff: null,
  activeBrowsishHandoff: null,
  mcpUrl: "https://loopin.example.com/mcp",
  browserName: "Chrome",
  tabAccess: "activeTab",
  tabSharing: "chosen",
  session: null,
  pendingDeviceLogin: null,
  attachedTabs: [],
  browserPrefix: "k",
  e2eeOnly: false,
  accessRemovals: [],
  pairedClients: [],
  knownCertifiedDevices: [],
  deviceCertified: false,
  browserFingerprint: null,
  activePairing: null,
  wsStatus: "connected",
  lastError: null,
  upgradeRequired: null,
};

function installChromeStub({
  initialProgress,
  state,
  progressEventType,
}: {
  initialProgress: BrowsishHandoffProgress | null;
  state: AgentStateSnapshot;
  progressEventType: string;
}): void {
  const w = window as unknown as {
    __calls: unknown[];
    __currentProgress: BrowsishHandoffProgress | null;
    __messageListeners: Array<(msg: unknown) => void>;
    __pushProgress: (progress: BrowsishHandoffProgress) => void;
    chrome: unknown;
  };
  w.__calls = [];
  w.__currentProgress = initialProgress;
  w.__messageListeners = [];
  w.__pushProgress = (progress: BrowsishHandoffProgress) => {
    w.__currentProgress = progress;
    for (const listener of w.__messageListeners) {
      listener({ type: progressEventType, progress });
    }
  };
  window.close = () => void w.__calls.push(["window.close"]);
  w.chrome = {
    runtime: {
      sendMessage: async (request: { type?: string }) => {
        w.__calls.push(["sendMessage", request]);
        if (request?.type === "browsish_handoff_retry" && w.__currentProgress) {
          w.__currentProgress = {
            ...w.__currentProgress,
            stage: "capturing",
            error: undefined,
            needsAuth: false,
            updatedAt: Date.now(),
            stageStartedAt: Date.now(),
          };
        }
        return {
          ok: true,
          data: {
            ...state,
            browsishHandoff: w.__currentProgress,
          },
        };
      },
      onMessage: {
        addListener: (listener: (msg: unknown) => void) => void w.__messageListeners.push(listener),
        removeListener: (listener: (msg: unknown) => void) => {
          const idx = w.__messageListeners.indexOf(listener);
          if (idx >= 0) w.__messageListeners.splice(idx, 1);
        },
      },
    },
  };
}

let outDir: string;
let browser: Browser;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  outDir = mkdtempSync(join(tmpdir(), "loopin-ext-handoff-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir, emptyOutDir: true, sourcemap: false },
  });
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  rmSync(outDir, { recursive: true, force: true });
});

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
};

async function openHandoffPage(
  initialProgress: BrowsishHandoffProgress | null,
  handoffId = "h-1",
): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 800, height: 640 } });
  await page.route(`${ORIGIN}/**`, (route) => {
    const file = join(outDir, new URL(route.request().url()).pathname);
    return route.fulfill({
      body: readFileSync(file),
      contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    });
  });
  await page.addInitScript(installChromeStub, {
    initialProgress,
    state: BASE_STATE,
    progressEventType: BROWSISH_HANDOFF_PROGRESS_MESSAGE,
  });
  await page.goto(`${ORIGIN}/handoff.html?id=${encodeURIComponent(handoffId)}`);
  await page.locator("#site-title").waitFor();
  return page;
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls);
const pushProgress = (page: Page, progress: BrowsishHandoffProgress) =>
  page.evaluate(
    (p) => (window as unknown as { __pushProgress: (v: BrowsishHandoffProgress) => void }).__pushProgress(p),
    progress,
  );

describe("extension handoff page in Chromium", () => {
  it("renders live stage progression, captured counts, cold-start note, and completion link", async () => {
    const now = Date.now();
    const initial: BrowsishHandoffProgress = {
      handoffId: "h-1",
      stage: "capturing",
      startedAt: now,
      stageStartedAt: now,
      updatedAt: now,
      sourceTab: {
        tabId: 11,
        windowId: 1,
        url: "https://app.acme.dev/inbox",
        title: "Inbox · Acme",
      },
      handoffTabId: 99,
    };

    const page = await openHandoffPage(initial, "h-1");
    expect(await page.locator("#site-title").textContent()).toBe("Inbox · Acme");
    expect(await page.locator("#site-host").textContent()).toBe("app.acme.dev");
    expect(await page.locator('.step[data-step="capturing"]').getAttribute("data-status")).toBe("active");
    expect(await page.locator("#slow-note").isVisible()).toBe(false);

    const cardBoxInitial = await page.locator(".handoff-card").boundingBox();
    const stepsBoxInitial = await page.locator("#steps").boundingBox();
    expect(cardBoxInitial).not.toBeNull();
    expect(stepsBoxInitial).not.toBeNull();

    // Move to connecting with a 5-second stage duration -> cold-start note appears with zero layout shift!
    await pushProgress(page, {
      ...initial,
      stage: "connecting",
      stageStartedAt: now - 5_000,
      updatedAt: now,
      captured: { cookies: 14, localStorage: 5, sessionStorage: 2, indexedDbDatabases: 1 },
    });
    expect(await page.locator('.step[data-step="capturing"]').getAttribute("data-status")).toBe("done");
    expect(await page.locator('.step[data-step="capturing"] .step-sub').textContent()).toBe(
      "14 cookies · 7 storage · 1 database",
    );
    expect(await page.locator('.step[data-step="connecting"]').getAttribute("data-status")).toBe("active");
    expect(await page.locator("#slow-note").isVisible()).toBe(true);
    expect(await page.locator("#slow-note").textContent()).toContain("cold starts usually take 15–30 seconds");
    expect(await page.title()).toContain("Starting Browsish");
    expect(await page.locator(".handoff-card").boundingBox()).toEqual(cardBoxInitial);
    expect(await page.locator("#steps").boundingBox()).toEqual(stepsBoxInitial);

    // Move to uploading -> connecting becomes done, slow-note hides with zero layout shift
    await pushProgress(page, {
      ...initial,
      stage: "uploading",
      stageStartedAt: now,
      updatedAt: now,
      captured: { cookies: 14, localStorage: 5, sessionStorage: 2, indexedDbDatabases: 1 },
    });
    expect(await page.locator('.step[data-step="connecting"]').getAttribute("data-status")).toBe("done");
    expect(await page.locator('.step[data-step="uploading"]').getAttribute("data-status")).toBe("active");
    expect(await page.locator(".handoff-card").boundingBox()).toEqual(cardBoxInitial);
    expect(await page.locator("#steps").boundingBox()).toEqual(stepsBoxInitial);

    // Move to opening -> open link is populated with zero layout shift
    await pushProgress(page, {
      ...initial,
      stage: "opening",
      stageStartedAt: now,
      updatedAt: now,
      openUrl: "https://browsish.example.com/i/tok_ok/",
      seeded: { cookies: 14, localStorage: 5, sessionStorage: 2, indexedDbDatabases: 1 },
    });
    expect(await page.locator("#done-panel").isVisible()).toBe(true);
    expect(await page.locator("#open-link").getAttribute("href")).toBe("https://browsish.example.com/i/tok_ok/");
    expect(await page.locator(".handoff-card").boundingBox()).toEqual(cardBoxInitial);
    expect(await page.locator("#steps").boundingBox()).toEqual(stepsBoxInitial);
    await page.close();
  });

  it("shows error recovery with Try again, auth recovery with Connect Browsish, and Cancel", async () => {
    const now = Date.now();
    const errored: BrowsishHandoffProgress = {
      handoffId: "h-err",
      stage: "error",
      startedAt: now - 4_000,
      stageStartedAt: now,
      updatedAt: now,
      sourceTab: { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme" },
      error: "Container timed out",
      needsAuth: false,
    };

    const page = await openHandoffPage(errored, "h-err");
    expect(await page.locator("#error-panel").isVisible()).toBe(true);
    expect(await page.locator("#error-message").textContent()).toBe("Container timed out");
    expect(await page.locator("#retry-btn").isVisible()).toBe(true);
    expect(await page.locator("#connect-btn").isVisible()).toBe(false);

    // Clicking Try again sends browsish_handoff_retry and returns to active capturing state
    await page.locator("#retry-btn").click();
    await expect.poll(() => calls(page)).toContainEqual([
      "sendMessage",
      { type: "browsish_handoff_retry", handoffId: "h-err" },
    ]);
    expect(await page.locator("#error-panel").isVisible()).toBe(false);
    expect(await page.locator('.step[data-step="capturing"]').getAttribute("data-status")).toBe("active");

    // Clicking Cancel sends browsish_handoff_cancel and closes the tab
    await page.locator("#cancel-btn").click();
    await expect.poll(() => calls(page)).toContainEqual([
      "sendMessage",
      { type: "browsish_handoff_cancel", handoffId: "h-err" },
    ]);
    await expect.poll(() => calls(page)).toContainEqual(["window.close"]);

    // Auth-expired error shows Connect Browsish instead of Try again
    await pushProgress(page, {
      ...errored,
      error: "Your Browsish session expired. Click Connect to sign in again.",
      needsAuth: true,
    });
    expect(await page.locator("#connect-btn").isVisible()).toBe(true);
    expect(await page.locator("#retry-btn").isVisible()).toBe(false);
    await page.locator("#connect-btn").click();
    await expect.poll(() => calls(page)).toContainEqual(["sendMessage", { type: "browsish_auth_start" }]);
    await page.close();
  });
});
