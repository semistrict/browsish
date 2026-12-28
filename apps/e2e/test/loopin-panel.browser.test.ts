/** The Browsish client's Loopin panel against the control plane's real `/api/loopin` handler. */
import { BouncerError } from "@bouncer/client";
import { serveLoopinPanel, type LoopinChange, type LoopinReading } from "@browsish/control-plane/loopin_panel";
import type { AgentStateSnapshot } from "@loopin/browser-agent";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const ORIGIN = "https://browsish.test";
const CONTENT_TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

let outDir: string;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "loopin-panel-"));
  await build({
    root: resolve(import.meta.dirname, "fixtures/loopin-panel"),
    base: "./",
    configFile: false,
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
  browser = await chromium.launch();
});

afterEach(() => page?.close());

afterAll(async () => {
  await browser?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

function agentState(session: { expiresAt: number } | null): AgentStateSnapshot {
  return {
    backendUrl: "https://loopin.test",
    bouncerIssuer: "https://bouncer.test",
    browsishUrl: ORIGIN,
    browsishSignedIn: false,
    pendingBrowsishLogin: null,
    lastBrowsishHandoff: null,
    mcpUrl: "https://loopin.test/mcp",
    browserName: "Browsish",
    tabAccess: "permanent",
    tabSharing: "everyTab",
    connectionMode: "cloud",
    localRelayUrl: "http://127.0.0.1:47821",
    session,
    pendingDeviceLogin: null,
    attachedTabs: session
      ? [
          { tabId: 7, windowId: 1, url: "https://orders.example/", title: "Orders", activeTabGranted: true },
          { tabId: 8, windowId: 1, url: "https://mail.example/", title: "Mail", activeTabGranted: true },
        ]
      : [],
    browserPrefix: "k",
    e2eeOnly: false,
    accessRemovals: [],
    pairedClients: [],
    knownCertifiedDevices: [],
    deviceCertified: false,
    browserFingerprint: null,
    activePairing: null,
    wsStatus: session ? "connected" : "disconnected",
    lastError: null,
    upgradeRequired: null,
  };
}

/**
 * Opens the page with a browser whose Loopin starts off, and a sign-in that `exchange` vouches
 * for. The first `failures` calls find the browser still starting.
 */
async function openClient({ isOwner = true, refuse = null as BouncerError | null, failures = 0 } = {}) {
  let enabled = false;
  let session: { expiresAt: number } | null = null;
  const callBrowser = async (change?: LoopinChange): Promise<LoopinReading> => {
    enabled = change?.enabled ?? enabled;
    if (!enabled) session = null;
    else if (change?.session) session = { expiresAt: change.session.expiresAt };
    return {
      enabled,
      state: agentState(session),
      tabs: [
        { tabId: 41, loopinTabId: 7 },
        { tabId: 42, loopinTabId: 8 },
      ],
    };
  };
  page = await browser.newPage();
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/loopin") {
      if (failures-- > 0) return route.fulfill({ status: 502, body: "The browser could not be reached." });
      const reply = await serveLoopinPanel(
        new Request(url, { method: request.method(), headers: await request.allHeaders(), body: request.postData() }),
        {
          loopinOrigin: "https://loopin.test",
          isOwner,
          origin: ORIGIN,
          callBrowser,
          bouncer: {
            async exchangeSessionForApp() {
              if (refuse) throw refuse;
              return { accessToken: "delegated", expiresIn: 3600 } as never;
            },
          },
        },
      );
      return route.fulfill({ status: reply.status, contentType: "application/json", body: await reply.text() });
    }
    if (url.pathname === "/auth/login") return route.fulfill({ contentType: "text/html", body: "Browsish sign-in" });
    const file = url.pathname === "/" ? "index.html" : url.pathname;
    return route.fulfill({ body: readFileSync(join(outDir, file)), contentType: CONTENT_TYPES[extname(file)] });
  });
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => void copied.push(text) },
    });
  });
  await page.goto(`${ORIGIN}/`);
}

const panel = () => page.getByRole("dialog", { name: "Loopin" });

describe("the Loopin panel in the Browsish client", () => {
  it("turns on with the Browsish sign-in alone, shares the shown tab, and turns off", async () => {
    await openClient();
    await page.locator("body[data-loopin=available]").waitFor();
    await page.locator("#button").click();
    await panel().getByRole("button", { name: "Turn on" }).click();

    await panel().getByText("Every Browsish tab is shared").waitFor();
    expect(await panel().getByText("Orders", { exact: true }).isVisible()).toBe(true);
    expect(await panel().getByText(/sign in|encrypt|another computer|pair/i).filter({ visible: true }).count()).toBe(0);
    const [box, button] = await Promise.all([panel().boundingBox(), page.locator("#button").boundingBox()]);
    expect(box!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    if (process.env.POPUP_SCREENSHOT_DIR) {
      await page.screenshot({ path: join(process.env.POPUP_SCREENSHOT_DIR, "client-panel-on.png") });
    }

    await panel().getByRole("button", { name: "Copy" }).click();
    await expect.poll(() => panel().count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([
      "[I have shared a tab with loopin: Orders](https://loopin.test/tab/k7?browsish=b19)",
    ]);

    await page.locator("#button").click();
    await panel().getByRole("button", { name: "Turn off" }).click();
    await panel().getByRole("button", { name: "Turn on" }).waitFor();
  });

  it("goes to another shared tab by Browsish's ID for it", async () => {
    await openClient();
    await page.locator("#button").click();
    await panel().getByRole("button", { name: "Turn on" }).click();
    await panel().getByText("Other shared tabs").click();
    await panel().getByRole("button", { name: /Mail/ }).click();
    expect(await page.evaluate(() => (window as unknown as { selected: number[] }).selected)).toEqual([42]);
  });

  it("closes on Escape and on a click outside", async () => {
    await openClient();
    await page.locator("#button").click();
    await panel().getByRole("button", { name: "Turn on" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await panel().count()).toBe(0);
    await page.locator("#button").click();
    await panel().waitFor();
    await page.locator("#page").click();
    expect(await panel().count()).toBe(0);
  });

  it("asks for Browsish's own sign-in when that one cannot vouch for Loopin", async () => {
    await openClient({ refuse: new BouncerError("invalid_target", "not approved", 400) });
    await page.locator("#button").click();
    await panel().getByRole("button", { name: "Turn on" }).click();
    await panel().getByText("Sign in to Browsish again").waitFor();
    await panel().getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${ORIGIN}/auth/login?return_to=%2F`);
  });

  it("becomes available once a browser that was still starting answers", async () => {
    await openClient({ failures: 1 });
    await page.locator("body[data-loopin=available]").waitFor();
  });

  it("is not there for viewers who do not own the browser", async () => {
    await openClient({ isOwner: false });
    await page.waitForLoadState("networkidle");
    expect(await page.locator("body[data-loopin=available]").count()).toBe(0);
  });
});
