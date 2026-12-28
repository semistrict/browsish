/**
 * Renders the built popup in headless Chromium against a stub `PopupHost`, so layout, theming,
 * and wiring are exercised as every host ships them.
 *
 * Set POPUP_SCREENSHOT_DIR to also save a PNG of every scenario.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentStateSnapshot } from "../src/agent-api";
import type { TabInfo } from "../src/platform";

const ORIGIN = "http://popup.test";
const BACKEND = "https://loopin.example.com";
const BROWSER_PREFIX = "k";
/** BROWSER_PREFIX + base32(ACTIVE_TAB.tabId = 11). */
const SHARE_ID = "kb";

const svgIcon = (fill: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="${fill}"/></svg>`,
  )}`;

const ACTIVE_TAB: TabInfo = {
  tabId: 11,
  windowId: 1,
  url: "https://app.acme.dev/dashboard",
  title: "Dashboard · Acme Analytics",
  favIconUrl: svgIcon("#6366f1"),
  status: "complete",
  active: true,
};

const STRIPE = {
  tabId: 12,
  windowId: 1,
  url: "https://dashboard.stripe.com/payments",
  title: "Payments – Stripe Dashboard",
  favIconUrl: svgIcon("#635bff"),
  activeTabGranted: true,
};

const FIGMA_BROKEN_ICON = {
  tabId: 13,
  windowId: 2,
  url: "https://www.figma.com/file/abc",
  title: "Onboarding flow – Figma",
  favIconUrl: "https://static.figma.com/missing.ico",
  activeTabGranted: false,
};

function snapshot(overrides: Partial<AgentStateSnapshot>): AgentStateSnapshot {
  return {
    connectionMode: "cloud",
    localRelayUrl: "http://127.0.0.1:47821",
    backendUrl: BACKEND,
    bouncerIssuer: "https://bouncer.example.com",
    browsishUrl: "https://browsish.example.com",
    browsishSignedIn: false,
    pendingBrowsishLogin: null,
    lastBrowsishHandoff: null,
    mcpUrl: `${BACKEND}/mcp`,
    browserName: "Chrome",
    tabAccess: "activeTab",
    tabSharing: "chosen",
    session: { expiresAt: Date.now() + 300_000 },
    pendingDeviceLogin: null,
    attachedTabs: [],
    browserPrefix: BROWSER_PREFIX,
    e2eeOnly: false,
    accessRemovals: [],
    pairedClients: [],
    knownCertifiedDevices: [],
    deviceCertified: true,
    browserFingerprint: "3f9a-1c07-b2e4-90dd-5a61",
    activePairing: null,
    wsStatus: "connected",
    lastError: null,
    upgradeRequired: null,
    ...overrides,
  };
}

interface Scenario {
  state: AgentStateSnapshot;
  activeTab: TabInfo;
  /** Signs the agent in with the host's account and mounts the popup in a shadow root, as Browsish does. */
  hostAccount?: true;
}

/**
 * Installed before the popup runs; records agent requests in `__requests`, shown tabs in `__shown`,
 * copied text in `__clipboard` and popup dismissals in `__closeCount`.
 */
function installHostStub(scenario: Scenario): void {
  const w = window as unknown as {
    __requests: unknown[];
    __shown: unknown[];
    __clipboard: string[];
    __closeCount: number;
    __popupHost: unknown;
  };
  w.__requests = [];
  w.__shown = [];
  w.__clipboard = [];
  w.__closeCount = 0;
  w.__popupHost = {
    brandIconUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
    request: async (request: { type: string }) => {
      w.__requests.push(request);
      return { ok: true, data: scenario.state };
    },
    getActiveTab: async () => scenario.activeTab,
    showTab: async (tabId: number, windowId?: number) => void w.__shown.push({ tabId, windowId }),
    copyText: async (text: string) => void w.__clipboard.push(text),
    close: async () => {
      w.__closeCount += 1;
    },
    onStateChanged: () => undefined,
    ...(scenario.hostAccount
      ? {
          directShareId: (tab: { tabId: number }) => `b${tab.tabId}`,
          hostAccount: {
            offer: () => ({
              title: "Share this browser",
              text: "Uses your Browsish sign-in.",
              actionLabel: "Turn on",
              act: async () => {
                scenario.state.session = { expiresAt: Date.now() + 3_600_000 };
              },
            }),
            turnOff: async () => {
              scenario.state.session = null;
            },
          },
        }
      : {}),
  };
  (window as unknown as { __popupInShadow: boolean }).__popupInShadow = scenario.hostAccount === true;
}

let outDir: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "loopin-popup-"));
  await build({
    root: resolve(import.meta.dirname, "fixtures/popup"),
    base: "./",
    configFile: false,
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

async function openPopup(
  scenario: Scenario,
  colorScheme: "light" | "dark",
  name: string,
  options?: { clockTime?: number },
): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 320, height: 200 }, colorScheme });
  if (options?.clockTime !== undefined) {
    await page.clock.install({ time: options.clockTime });
  }
  await page.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = join(outDir, path === "/" ? "index.html" : path);
    return route.fulfill({
      body: readFileSync(file),
      contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    });
  });
  await page.route("https://static.figma.com/**", (route) => route.abort());
  await page.addInitScript(installHostStub, scenario);
  await page.goto(`${ORIGIN}/index.html`);
  await page.locator("#view-signed-in:not(.hidden), #view-signed-out:not(.hidden)").waitFor();

  const dir = process.env.POPUP_SCREENSHOT_DIR;
  if (dir) await page.screenshot({ path: join(dir, `${name}-${colorScheme}.png`), fullPage: true });
  return page;
}

const closeCount = (page: Page) =>
  page.evaluate(() => (window as unknown as { __closeCount: number }).__closeCount);

const sharingWithOthers: Scenario = {
  activeTab: ACTIVE_TAB,
  state: snapshot({
    attachedTabs: [
      { tabId: 11, windowId: 1, url: ACTIVE_TAB.url, title: ACTIVE_TAB.title, activeTabGranted: true },
      STRIPE,
      FIGMA_BROKEN_ICON,
    ],
  }),
};

describe("popup of an agent its host signs in", () => {
  const scenario = (session: AgentStateSnapshot["session"]): Scenario => ({
    hostAccount: true,
    activeTab: ACTIVE_TAB,
    state: snapshot({
      browserName: "Browsish",
      tabAccess: "permanent",
      tabSharing: "everyTab",
      session,
      attachedTabs: [{ tabId: 11, windowId: 1, url: ACTIVE_TAB.url, title: ACTIVE_TAB.title, activeTabGranted: true }],
    }),
  });

  it("turns on and off with the host's account, offering no sign-in, local mode or encryption", async () => {
    const page = await openPopup(scenario(null), "light", "host-off");
    expect(await page.locator("#host-offer-title").textContent()).toBe("Share this browser");
    expect(await page.locator("#login-btn").isVisible()).toBe(false);
    expect(await page.locator("#local-btn").isVisible()).toBe(false);

    await page.locator("#host-offer-btn").click();
    await page.locator("#view-signed-in:not(.hidden)").waitFor();
    expect(await page.locator("#mode-switch").isVisible()).toBe(false);
    expect(await page.locator("#e2ee-section").isVisible()).toBe(false);
    expect(await page.locator("#current-hint").textContent()).toContain("Every Browsish tab is shared");

    expect(await page.locator("#logout-btn").textContent()).toBe("Turn off");
    await page.locator("#logout-btn").click();
    await page.locator("#host-offer").waitFor();
    await page.close();
  });

  it("keeps its styles in its shadow root and puts the direct tab ID in the link", async () => {
    const page = await openPopup(scenario({ expiresAt: Date.now() + 3_600_000 }), "dark", "host-on");
    const styles = await page.evaluate(() => ({
      page: getComputedStyle(document.body).backgroundColor,
      popup: getComputedStyle(document.querySelector("#popup")!).backgroundColor,
      width: document.querySelector("#popup")!.getBoundingClientRect().width,
    }));
    expect(styles).toEqual({ page: "rgba(0, 0, 0, 0)", popup: "rgb(27, 27, 29)", width: 320 });

    await page.locator("#copy-btn").click();
    await expect.poll(() => closeCount(page)).toBe(1);
    expect(await page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard)).toEqual([
      `[I have shared a tab with loopin: ${ACTIVE_TAB.title}](${BACKEND}/tab/${SHARE_ID}?browsish=b11)`,
    ]);
    await page.close();
  });
});

describe("popup", () => {
  it.each(["light", "dark"] as const)("follows the %s color scheme", async (scheme) => {
    const page = await openPopup(sharingWithOthers, scheme, "sharing");
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe(scheme === "light" ? "rgb(242, 242, 245)" : "rgb(27, 27, 29)");
    await page.close();
  });

  it("identifies agents on the current tab and other tabs while keeping the sharing status visible", async () => {
    const page = await openPopup({
      activeTab: ACTIVE_TAB,
      state: snapshot({ attachedTabs: [
        { ...ACTIVE_TAB, activeTabGranted: true, agent: "frontend" },
        { ...FIGMA_BROKEN_ICON, agent: "research" },
      ] }),
    }, "dark", "workspaces");
    expect(await page.locator("#current-sub").textContent()).toBe("Live · frontend · app.acme.dev");
    await page.locator("#others-label").click();
    expect(await page.locator("#others-list .row-sub").textContent()).toContain("Paused · research");
    const colors = await page.locator(".agent-name").evaluateAll((nodes) =>
      nodes.map((node) => getComputedStyle(node, "::before").backgroundColor));
    expect(new Set(colors).size).toBe(2);
    await page.close();
  });

  it("shows the shared current tab with its favicon, share link, and other shared tabs", async () => {
    const page = await openPopup(sharingWithOthers, "light", "sharing-detail");

    expect(await page.locator("#current-title").textContent()).toBe("Dashboard · Acme Analytics");
    expect(await page.locator("#current-sub").textContent()).toBe("Live · app.acme.dev");
    expect(await page.locator("#current-icon img").getAttribute("src")).toBe(ACTIVE_TAB.favIconUrl);
    expect(await page.locator("#current-switch").getAttribute("aria-checked")).toBe("true");
    expect(await page.locator("#share-url").textContent()).toBe(`loopin.example.com/tab/${SHARE_ID}`);
    expect(await page.locator("#conn-label").textContent()).toBe("Connected");
    expect(await page.locator("#e2ee-section").getAttribute("open")).toBeNull();
    expect(await page.locator("#e2ee-switch").isVisible()).toBe(false);
    expect(await page.locator("#others").getAttribute("open")).toBeNull();
    expect(await page.locator("#others-list").isVisible()).toBe(false);

    expect(await page.locator("#others-label").textContent()).toBe("Other shared tabs · 2");
    expect(await page.locator("#e2ee-summary-tag").textContent()).toBe("Hosted MCP on");
    expect(await page.locator("#hosted-endpoint").textContent()).toBe(`${BACKEND}/mcp`);
    expect(await page.locator("#e2ee-switch").getAttribute("aria-checked")).toBe("false");

    // Clicking "Stop all" inside the summary triggers detach_all without expanding #others
    await page.locator("#stop-all-btn").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({ type: "tab_detach_all" });
    expect(await page.locator("#others").getAttribute("open")).toBeNull();

    // Expanding #others reveals the other shared tabs
    await page.locator("#others-label").click();
    expect(await page.locator("#others").getAttribute("open")).not.toBeNull();
    expect(await page.locator("#others-list").isVisible()).toBe(true);

    const rows = page.locator("#others-list .row");
    expect(await rows.locator(".row-title").allTextContents()).toEqual([
      "Payments – Stripe Dashboard",
      "Onboarding flow – Figma",
    ]);
    expect(await rows.locator(".row-sub").allTextContents()).toEqual([
      "Live · dashboard.stripe.com",
      "Paused · www.figma.com",
    ]);
    expect(await rows.nth(0).locator(".tab-icon img").getAttribute("src")).toBe(STRIPE.favIconUrl);
    await expect.poll(() => rows.nth(1).locator(".tab-icon.monogram").textContent()).toBe("F");
    expect(await rows.nth(1).locator(".switch").getAttribute("data-paused")).toBe("");

    await page.locator("#copy-btn").click();
    await expect.poll(() => page.locator("#copy-btn").textContent()).toBe("Copied");
    expect(await page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard)).toEqual([
      `[I have shared a tab with loopin: ${ACTIVE_TAB.title}](${BACKEND}/tab/${SHARE_ID})`,
    ]);
    // Copying the link dismisses the popup so the user can paste it into their agent.
    expect(await closeCount(page)).toBe(1);

    await rows.nth(1).locator(".switch").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({ type: "tab_detach", tabId: 13 });
    await page.close();
  });

  it("waits for the server-assigned browser prefix before offering the link", async () => {
    const page = await openPopup(
      { ...sharingWithOthers, state: { ...sharingWithOthers.state, browserPrefix: null } },
      "light",
      "awaiting-prefix",
    );

    expect(await page.locator("#share-url").textContent()).toBe("Connecting…");
    expect(await page.locator("#copy-btn").isDisabled()).toBe(true);
    await page.close();
  });

  it.each(["light", "dark"] as const)("offers to share an unshared tab (%s)", async (scheme) => {
    const page = await openPopup({ activeTab: ACTIVE_TAB, state: snapshot({}) }, scheme, "idle");

    expect(await page.locator("#current-sub").textContent()).toBe("app.acme.dev");
    expect(await page.locator("#current-switch").getAttribute("aria-checked")).toBe("false");
    expect(await page.locator("#share-row").isHidden()).toBe(true);
    expect(await page.locator("#others").isHidden()).toBe(true);

    await page.locator("#current-switch").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({
        type: "tab_attach",
        tab: {
          tabId: 11,
          windowId: 1,
          url: ACTIVE_TAB.url,
          title: ACTIVE_TAB.title,
          favIconUrl: ACTIVE_TAB.favIconUrl,
        },
      });
    await page.close();
  });

  it("disables sharing on browser pages and falls back to a monogram", async () => {
    const page = await openPopup(
      {
        activeTab: {
          ...ACTIVE_TAB,
          tabId: 14,
          url: "chrome://extensions/",
          title: "Extensions",
          favIconUrl: "chrome://favicon/x",
        },
        state: snapshot({ attachedTabs: [STRIPE] }),
      },
      "dark",
      "restricted",
    );

    expect(await page.locator("#current-switch").isDisabled()).toBe(true);
    expect(await page.locator("#current-sub").textContent()).toBe("chrome");
    expect(await page.locator("#current-icon").textContent()).toBe("C");
    expect(await page.locator("#others-label").textContent()).toBe("Shared tabs · 1");
    await page.close();
  });

  it.each(["light", "dark"] as const)("shows the sign-in prompt when signed out (%s)", async (scheme) => {
    const page = await openPopup(
      { activeTab: ACTIVE_TAB, state: snapshot({ session: null, wsStatus: "disconnected", e2eeOnly: true }) },
      scheme,
      "signed-out",
    );

    expect(await page.locator("#welcome-text").textContent()).toContain("loopin login for end-to-end encrypted access");
    expect(await page.locator("#setup-link").getAttribute("href")).toBe(`${BACKEND}/#connect`);
    expect(await page.locator("#welcome-state h1").textContent()).toBe("Share tabs with your AI agent");
    expect(await page.locator("#conn").isHidden()).toBe(true);
    await page.close();
  });

  it("supports encrypted-only mode, CLI pairing command display, and revoking paired CLIs", async () => {
    const page = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          e2eeOnly: true,
          attachedTabs: [
            { tabId: 11, windowId: 1, url: ACTIVE_TAB.url, title: ACTIVE_TAB.title, activeTabGranted: true },
          ],
          activePairing: {
            token: "lp2.k.testkeyid.testsecret",
            command: "loopin pair lp2.k.testkeyid.testsecret",
            expiresAt: Date.now() + 300_000,
          },
          pairedClients: [
            {
              keyId: "cli_key_1",
              signPublicKey: "pub_1",
              name: "macbook-pro",
              fingerprint: "1122-3344-5566-7788",
              pairedAt: Date.now(),
            },
          ],
        }),
      },
      "dark",
      "e2ee-mode",
    );

    expect(await page.locator("#share-url").textContent()).toBe(`loopin.example.com/tab/${SHARE_ID}`);
    expect(await page.locator("#current-hint").textContent()).toBe(
      "Paste the link into your agent. End-to-end encrypted via CLI; stays active on this site.",
    );
    expect(await page.locator("#e2ee-section").getAttribute("open")).toBeNull();
    expect(await page.locator("#e2ee-summary-tag").textContent()).toBe("CLI only · PQ");
    expect(await page.locator("#e2ee-switch").isVisible()).toBe(false);

    await page.locator("#copy-btn").click();
    await expect.poll(() => closeCount(page)).toBe(1);
    expect(await page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard)).toEqual([
      `[I have shared a tab with loopin: ${ACTIVE_TAB.title}](${BACKEND}/tab/${SHARE_ID})`,
    ]);

    await page.locator("#e2ee-summary").click();
    expect(await page.locator("#e2ee-section").getAttribute("open")).not.toBeNull();
    expect(await page.locator("#e2ee-switch").isVisible()).toBe(true);
    expect(await page.locator("#e2ee-switch").getAttribute("aria-checked")).toBe("true");
    expect(await page.locator("#e2ee-sub").textContent()).toContain("Hosted MCP can then read");
    expect(await page.locator("#hosted-endpoint").isHidden()).toBe(true);
    expect(await page.locator("#pair-cmd").textContent()).toBe("loopin pair lp2.k.testkeyid.testsecret");
    expect(await page.locator("#pair-sub").textContent()).toBe("1 manually paired CLI");
    expect(await page.locator("#cert-sub").textContent()).toBe("Certified · 3f9a-1c07-b2e4-90dd-5a61");
    expect(await page.locator("#paired-list .row-title").textContent()).toBe("macbook-pro");
    expect(await page.locator("#paired-list .paired-fp").textContent()).toBe("1122-3344-5566-7788");

    await page.locator("#pair-copy-btn").click();
    expect(
      await page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard.at(-1)),
    ).toBe("loopin pair lp2.k.testkeyid.testsecret");

    await page.locator("#paired-list button").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({ type: "pair_revoke", keyId: "cli_key_1" });

    await page.locator("#e2ee-switch").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({ type: "set_e2ee_only", enabled: false });

    await page.close();
  });

  it("shows recent activity in tab subtitles in plain language", async () => {
    const now = Date.now();
    const page = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          attachedTabs: [
            {
              tabId: 11,
              windowId: 1,
              url: ACTIVE_TAB.url,
              title: ACTIVE_TAB.title,
              activeTabGranted: true,
              activity: {
                lastMutationAt: now - 15_000,
                lastCommandAt: now - 15_000,
                lastCommandKind: "mutation",
                lastCommandLabel: 'Clicking "Generate token"',
              },
            },
            {
              ...STRIPE,
              activity: {
                lastQueryAt: now - 5_000,
                lastCommandAt: now - 5_000,
                lastCommandKind: "query",
                lastCommandLabel: "Reading page",
              },
            },
          ],
        }),
      },
      "light",
      "activity",
    );

    expect(await page.locator("#current-sub").textContent()).toMatch(/^Interacted \d+s ago · app\.acme\.dev$/);
    expect(await page.locator("#current-sub .status-mutation").count()).toBe(1);
    expect(await page.locator("#others-list .row-sub").first().textContent()).toBe(
      "Viewed just now · dashboard.stripe.com",
    );
    expect(await page.locator("#others-list .status-query").count()).toBe(1);
    await page.close();
  });

  it("refreshes relative activity ages live while the popup stays open", async () => {
    const baseTime = 1_700_000_000_000;
    const page = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          attachedTabs: [
            {
              tabId: 11,
              windowId: 1,
              url: ACTIVE_TAB.url,
              title: ACTIVE_TAB.title,
              activeTabGranted: true,
              activity: {
                lastMutationAt: baseTime - 32_000,
                lastCommandAt: baseTime - 32_000,
                lastCommandKind: "mutation",
                lastCommandLabel: 'Clicking "Send"',
              },
            },
            {
              ...STRIPE,
              activity: {
                lastQueryAt: baseTime - 8_000,
                lastCommandAt: baseTime - 8_000,
                lastCommandKind: "query",
                lastCommandLabel: "Reading page",
              },
            },
          ],
        }),
      },
      "light",
      "activity-live-age",
      { clockTime: baseTime },
    );

    expect(await page.locator("#current-sub").textContent()).toBe("Interacted 32s ago · app.acme.dev");
    expect(await page.locator("#others-list .row-sub").first().textContent()).toBe(
      "Viewed just now · dashboard.stripe.com",
    );

    await page.clock.runFor(1_000);
    expect(await page.locator("#current-sub").textContent()).toBe("Interacted 33s ago · app.acme.dev");
    expect(await page.locator("#others-list .row-sub").first().textContent()).toBe(
      "Viewed just now · dashboard.stripe.com",
    );

    await page.clock.runFor(1_000);
    expect(await page.locator("#current-sub").textContent()).toBe("Interacted 34s ago · app.acme.dev");
    expect(await page.locator("#others-list .row-sub").first().textContent()).toBe(
      "Viewed 10s ago · dashboard.stripe.com",
    );

    await page.clock.runFor(146_000);
    expect(await page.locator("#current-sub").textContent()).toBe("Live · app.acme.dev");
    expect(await page.locator("#others-list .row-sub").first().textContent()).toBe(
      "Viewed 2m ago · dashboard.stripe.com",
    );

    await page.close();
  });

  it("shows the latest script description as text for current and other live tabs", async () => {
    const description = "Checking <strong>headings</strong> for missing links";
    const now = Date.now();
    const activity = {
      lastMutationAt: now, lastCommandAt: now, lastCommandKind: "mutation" as const,
      lastCommandLabel: description, hasScriptDescription: true,
    };
    const page = await openPopup({
      activeTab: ACTIVE_TAB,
      state: snapshot({ attachedTabs: [
        { ...ACTIVE_TAB, activeTabGranted: true, activity },
        { ...STRIPE, activity },
        { ...STRIPE, tabId: 99, activity, activeTabGranted: false },
      ] }),
    }, "light", "script-description");
    expect(await page.locator("#current-sub .script-description").textContent()).toBe(`Script · ${description}`);
    expect(await page.locator("#others-list .script-description").allTextContents()).toEqual([`Script · ${description}`]);
    expect(await page.locator(".script-description strong").count()).toBe(0);
    await page.close();
  });

  it("shows device fingerprint during login and new Bouncer-certified device notices", async () => {
    const loginPage = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          session: null,
          wsStatus: "disconnected",
          pendingDeviceLogin: {
            deviceCode: "dc_1",
            userCode: "ABCD-EFGH",
            verificationUri: "https://bouncer.example.com/device",
            verificationUriComplete: "https://bouncer.example.com/device?code=ABCD-EFGH",
            expiresIn: 600,
            interval: 5,
            deviceFingerprint: "3f9a-1c07-b2e4-90dd-5a61",
            startedAt: Date.now(),
          },
        }),
      },
      "light",
      "device-login-fp",
    );
    expect(await loginPage.locator("#device-code").textContent()).toBe("ABCD-EFGH");
    expect(await loginPage.locator("#device-fingerprint").textContent()).toBe(
      "3f9a-1c07-b2e4-90dd-5a61",
    );
    await loginPage.close();

    const noticePage = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          knownCertifiedDevices: [
            {
              deviceId: "dev_cli_new",
              name: "dev-vps",
              fingerprint: "aaaa-bbbb-cccc-dddd-eeee",
              firstSeenAt: Date.now(),
              lastSeenAt: Date.now(),
              unseen: true,
            },
          ],
        }),
      },
      "dark",
      "new-device-notice",
    );
    expect(await noticePage.locator("#new-device-banner").isVisible()).toBe(true);
    expect(await noticePage.locator("#new-device-text").textContent()).toBe(
      "New device connected: dev-vps (aaaa-bbbb-cccc-dddd-eeee)",
    );
    await noticePage.locator("#dismiss-device-btn").click();
    await expect
      .poll(() =>
        noticePage.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)),
      )
      .toEqual({ type: "dismiss_device_notices" });
    await noticePage.close();
  });

  it("tells the user which agent gave up access to what, until they dismiss it", async () => {
    const page = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          accessRemovals: [
            { agent: "frontend", site: "app.example.com", removedAt: Date.now() },
            { removedAt: Date.now() },
          ],
        }),
      },
      "light",
      "access-removed-notice",
    );
    expect(await page.locator("#access-removed-text > div").allTextContents()).toEqual([
      "frontend removed loopin's access to app.example.com",
      "Your agent removed loopin's access to a tab",
    ]);
    await page.locator("#dismiss-access-removed-btn").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __requests: unknown[] }).__requests.at(-1)))
      .toEqual({ type: "dismiss_access_removals" });
    await page.close();

    const quiet = await openPopup({ activeTab: ACTIVE_TAB, state: snapshot({}) }, "light", "no-access-removed-notice");
    expect(await quiet.locator("#access-removed-banner").isVisible()).toBe(false);
    await quiet.close();
  });

  it("brings another shared tab to the front through the host", async () => {
    const page = await openPopup(sharingWithOthers, "light", "show-tab");
    await page.locator("#others-summary").click();
    await page.locator("#others-list .row-text").first().click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __shown: unknown[] }).__shown))
      .toEqual([{ tabId: STRIPE.tabId, windowId: STRIPE.windowId }]);
    await page.close();
  });

  it("explains activeTab hosts pause access when the tab switches sites", async () => {
    const page = await openPopup(sharingWithOthers, "light", "hint-active-tab");
    expect(await page.locator("#current-hint").textContent()).toBe(
      "Paste the link into your agent. Stays active on this site; switching sites pauses access.",
    );
    await page.close();
  });

  it("tells users of hosts with permanent tab access that sharing lasts until switched off", async () => {
    const shared = await openPopup(
      { ...sharingWithOthers, state: { ...sharingWithOthers.state, tabAccess: "permanent" } },
      "light",
      "hint-permanent",
    );
    expect(await shared.locator("#current-hint").textContent()).toBe(
      "Paste the link into your agent. Stays active until you switch it off.",
    );
    await shared.close();

    const idle = await openPopup(
      { activeTab: ACTIVE_TAB, state: snapshot({ tabAccess: "permanent" }) },
      "light",
      "hint-permanent-idle",
    );
    expect(await idle.locator("#current-hint").textContent()).toBe(
      "Switch on to let your agent see and use this tab.",
    );
    await idle.close();

    const encrypted = await openPopup(
      { ...sharingWithOthers, state: { ...sharingWithOthers.state, tabAccess: "permanent", e2eeOnly: true } },
      "light",
      "hint-permanent-e2ee",
    );
    expect(await encrypted.locator("#current-hint").textContent()).toBe(
      "Paste the link into your agent. End-to-end encrypted via CLI; stays active until you switch it off.",
    );
    await encrypted.close();
  });

  it("offers nothing to switch off where every tab is shared", async () => {
    const everyTab = (state: Partial<AgentStateSnapshot>): Scenario => ({
      activeTab: ACTIVE_TAB,
      state: {
        ...sharingWithOthers.state,
        browserName: "Loopin",
        tabAccess: "permanent",
        tabSharing: "everyTab",
        attachedTabs: sharingWithOthers.state.attachedTabs.map((t) => ({ ...t, activeTabGranted: true })),
        ...state,
      },
    });

    const page = await openPopup(everyTab({}), "light", "every-tab");
    expect(await page.locator("#current-switch").isVisible()).toBe(false);
    expect(await page.locator("#share-url").textContent()).toBe(`loopin.example.com/tab/${SHARE_ID}`);
    expect(await page.locator("#current-hint").textContent()).toBe(
      "Every Loopin tab is shared with your agent. Paste the link to point your agent at this one.",
    );
    expect(await page.locator("#stop-all-btn").isVisible()).toBe(false);
    await page.locator("#others-label").click();
    expect(await page.locator("#others-list .row").count()).toBe(2);
    expect(await page.locator("#others-list .switch").count()).toBe(0);
    await page.close();

    const encrypted = await openPopup(everyTab({ e2eeOnly: true }), "light", "every-tab-e2ee");
    expect(await encrypted.locator("#share-url").textContent()).toBe(`loopin.example.com/tab/${SHARE_ID}`);
    expect(await encrypted.locator("#current-hint").textContent()).toBe(
      "Every Loopin tab is shared with your agent, end-to-end encrypted via CLI. Paste the link to point your agent at this one.",
    );
    await encrypted.close();
  });

  it("marks a tab the agent has finished with in the popup", async () => {
    const now = Date.now();
    const page = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          attachedTabs: [
            {
              tabId: 11,
              windowId: 1,
              url: ACTIVE_TAB.url,
              title: ACTIVE_TAB.title,
              activeTabGranted: true,
              activity: {
                lastMutationAt: now - 20_000,
                lastCommandAt: now - 2_000,
                lastCommandKind: "done",
                lastCommandLabel: "Token created",
              },
            },
          ],
        }),
      },
      "light",
      "done",
    );
    expect(await page.locator("#current-sub").textContent()).toBe("Finished just now · app.acme.dev");
    expect(await page.locator("#current-sub .status-done").count()).toBe(1);
    await page.close();
  });

  it.each(["light", "dark"] as const)(
    "displays the upgrade-required banner and Chrome Web Store link (%s)",
    async (scheme) => {
      const page = await openPopup(
        {
          activeTab: ACTIVE_TAB,
          state: snapshot({
            wsStatus: "disconnected",
            upgradeRequired: {
              minVersion: "0.8.0",
              message:
                "Your loopin Chrome extension (v0.7.0) is out of date. Update to v0.8.0 or newer in Chrome to continue.",
              upgradeUrl: "https://chromewebstore.google.com/detail/bckkdkglbcghhkppcpdigcpgjccdggig",
            },
          }),
        },
        scheme,
        "upgrade-required",
      );

      expect(await page.locator("#upgrade-banner").isVisible()).toBe(true);
      expect(await page.locator("#upgrade-text").textContent()).toContain("v0.8.0");
      expect(await page.locator("#upgrade-link").getAttribute("href")).toBe(
        "https://chromewebstore.google.com/detail/bckkdkglbcghhkppcpdigcpgjccdggig",
      );
      expect(await page.locator("#conn-label").textContent()).toBe("Update required");
      await page.close();
    },
  );

  it("offers same-machine local mode on the signed-out screen and hides cloud controls when active", async () => {
    const signedOut = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({ session: null, connectionMode: "cloud" }),
      },
      "light",
      "local-signed-out",
    );
    expect(await signedOut.locator("#local-btn").textContent()).toBe("Use locally (same machine)");
    expect(await signedOut.locator("#welcome-state").textContent()).toContain("agents on this machine only");
    await signedOut.close();

    const localActive = await openPopup(
      {
        activeTab: ACTIVE_TAB,
        state: snapshot({
          session: null,
          connectionMode: "local",
          localRelayUrl: "http://127.0.0.1:47821",
          wsStatus: "connected",
          attachedTabs: [
            {
              tabId: 11,
              windowId: 1,
              url: ACTIVE_TAB.url,
              title: ACTIVE_TAB.title,
              activeTabGranted: true,
            },
          ],
        }),
      },
      "light",
      "local-active",
    );
    expect(await localActive.locator("#conn-label").textContent()).toBe("Local");
    expect(await localActive.locator("#browser-label").textContent()).toBe("Local · Chrome");
    expect(await localActive.locator("#logout-btn").textContent()).toBe("Disconnect");
    expect(await localActive.locator("#mode-local-btn").getAttribute("aria-pressed")).toBe("true");
    expect(await localActive.locator("#mode-cloud-btn").textContent()).toBe("Another computer · Sign in");
    expect(await localActive.locator("#share-url").textContent()).toBe("127.0.0.1:47821/tab/kb");
    expect(await localActive.locator("#current-hint").textContent()).toContain("same machine only");
    await localActive.locator("#e2ee-summary").click();
    expect(await localActive.locator("#e2ee-row").isHidden()).toBe(true);
    expect(await localActive.locator("#cert-row").isHidden()).toBe(true);
    expect(await localActive.locator("#local-relay-row").isVisible()).toBe(true);
    expect(await localActive.locator("#local-relay-sub").textContent()).toContain("agents on this machine only");
    await localActive.close();
  });
});
