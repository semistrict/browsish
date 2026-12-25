/**
 * The extension's popup page as built: the shared popup mounted on Chrome's APIs (stubbed), so
 * the Chrome host wiring — messaging, tab queries, focusing tabs, state events — is exercised.
 * The popup UI itself is covered in @loopin/browser-agent.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { AgentStateSnapshot } from "@loopin/browser-agent";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORIGIN = "http://popup.test";

const STATE: AgentStateSnapshot = {
  connectionMode: "cloud",
  localRelayUrl: "http://127.0.0.1:47821",
  backendUrl: "https://loopin.example.com",
  bouncerIssuer: "https://bouncer.example.com",
  browsishUrl: "https://browsish.example.com",
  browsishSignedIn: false,
  pendingBrowsishLogin: null,
  lastBrowsishHandoff: null,
  mcpUrl: "https://loopin.example.com/mcp",
  browserName: "Chrome",
  tabAccess: "activeTab",
  tabSharing: "chosen",
  session: { token: "legacy", refreshAt: Math.floor(Date.now() / 1000) + 3600 } as AgentStateSnapshot["session"],
  pendingDeviceLogin: null,
  attachedTabs: [
    { tabId: 12, windowId: 2, url: "https://dashboard.stripe.com/", title: "Stripe", activeTabGranted: true },
  ],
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

/** Installed before the popup runs; records Chrome and window API calls in `window.__calls`. */
function installChromeStub({
  state,
  permissionGranted,
  withholdUrl,
  keepWithheldAfterGrant,
}: {
  state: AgentStateSnapshot;
  permissionGranted: boolean;
  withholdUrl: boolean;
  keepWithheldAfterGrant: boolean;
}): void {
  const w = window as unknown as {
    __calls: unknown[];
    __stateListeners: Array<() => void>;
    __sessionStorage: Record<string, unknown>;
    chrome: unknown;
  };
  let urlHidden = withholdUrl;
  let granted = permissionGranted;
  w.__calls = [];
  w.__stateListeners = [];
  w.__sessionStorage = {};
  window.close = () => void w.__calls.push(["window.close"]);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => void w.__calls.push(["clipboard.writeText", text]) },
  });
  w.chrome = {
    runtime: {
      sendMessage: async (request: unknown) => {
        w.__calls.push(["sendMessage", request]);
        return { ok: true, data: state };
      },
    },
    tabs: {
      query: async () => [
        {
          id: 11, windowId: 1, active: true, status: "complete",
          ...(!urlHidden && { url: "https://app.acme.dev/", title: "Acme" }),
        },
      ],
      update: async (tabId: number, props: unknown) => void w.__calls.push(["tabs.update", tabId, props]),
    },
    windows: {
      update: async (windowId: number, props: unknown) => void w.__calls.push(["windows.update", windowId, props]),
    },
    storage: {
      local: { onChanged: { addListener: (listener: () => void) => void w.__stateListeners.push(listener) } },
      session: {
        get: async (key: string) => (key in w.__sessionStorage ? { [key]: w.__sessionStorage[key] } : {}),
        set: async (items: Record<string, unknown>) => {
          w.__calls.push(["storage.session.set", items]);
          Object.assign(w.__sessionStorage, items);
        },
        remove: async (key: string) => {
          w.__calls.push(["storage.session.remove", key]);
          delete w.__sessionStorage[key];
        },
      },
    },
    permissions: {
      contains: async (opts: unknown) => {
        w.__calls.push(["permissions.contains", opts]);
        return granted;
      },
      request: async (opts: unknown) => {
        w.__calls.push(["permissions.request", opts]);
        granted = true;
        if (!keepWithheldAfterGrant) urlHidden = false;
        return true;
      },
      remove: async (opts: unknown) => {
        w.__calls.push(["permissions.remove", opts]);
        granted = false;
        return true;
      },
    },
  };
}

let outDir: string;
let browser: Browser;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  outDir = mkdtempSync(join(tmpdir(), "loopin-ext-popup-"));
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

async function openPopup(
  state: AgentStateSnapshot = STATE,
  options: { permissionGranted?: boolean; withholdUrl?: boolean; keepWithheldAfterGrant?: boolean } = {},
): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 320, height: 200 } });
  await page.route(`${ORIGIN}/**`, (route) => {
    const file = join(outDir, new URL(route.request().url()).pathname);
    return route.fulfill({
      body: readFileSync(file),
      contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    });
  });
  await page.addInitScript(installChromeStub, {
    state,
    permissionGranted: options.permissionGranted ?? false,
    withholdUrl: options.withholdUrl ?? false,
    keepWithheldAfterGrant: options.keepWithheldAfterGrant ?? false,
  });
  await page.goto(`${ORIGIN}/popup.html`);
  await page.locator("#view-signed-in:not(.hidden), #site-access:not(.hidden)").waitFor();
  return page;
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls);

describe("extension popup on Chrome APIs", () => {
  const pendingSite = (site: string): AgentStateSnapshot => ({
    ...STATE,
    attachedTabs: [
      { tabId: 11, activeTabGranted: false, pendingSiteAccess: { stage: "requested", site } },
      ...STATE.attachedTabs,
    ],
  });

  it("requests only the displayed site (both schemes), and only on an explicit click", async () => {
    const page = await openPopup(pendingSite("https://app.acme.dev"), { withholdUrl: true });
    expect(await page.locator("#site-access-site").textContent()).toBe("https://app.acme.dev");
    expect(await page.locator("#view-signed-in").isVisible()).toBe(false);
    expect(await calls(page)).toEqual([["sendMessage", { type: "get_state" }]]);
    await page.getByRole("button", { name: "Allow this site" }).click();
    await expect.poll(() => calls(page)).toEqual([
      ["sendMessage", { type: "get_state" }],
      ["permissions.request", { origins: ["*://app.acme.dev/*"] }],
      ["window.close"],
    ]);
    await page.close();
  });

  it("pairs apex domains with www so http/www redirects resolve cleanly", async () => {
    const page = await openPopup(pendingSite("http://acme.dev"), { withholdUrl: true });
    await page.getByRole("button", { name: "Allow this site" }).click();
    await expect.poll(() => calls(page)).toEqual([
      ["sendMessage", { type: "get_state" }],
      ["permissions.request", { origins: ["*://acme.dev/*", "*://www.acme.dev/*"] }],
      ["window.close"],
    ]);
    await page.close();
  });

  it("explains when the tab redirected to a different host instead of silently closing", async () => {
    const page = await openPopup(pendingSite("https://app.acme.dev"), {
      withholdUrl: true,
      keepWithheldAfterGrant: true,
    });
    await page.getByRole("button", { name: "Allow this site" }).click();
    await page.locator("#error-banner:not(.hidden)").waitFor();
    expect(await page.locator("#error-banner").textContent()).toContain("redirected to another site");
    expect(await calls(page)).not.toContainEqual(["window.close"]);
    await page.close();
  });

  it("lets the user toggle Always allow this site for a shared tab", async () => {
    const sharedState: AgentStateSnapshot = {
      ...STATE,
      attachedTabs: [
        { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", activeTabGranted: true },
      ],
    };
    const page = await openPopup(sharedState, { permissionGranted: false });
    await page.locator("#site-perm-row:not(.hidden)").waitFor();
    const toggle = page.locator("#site-perm-switch");
    expect(await toggle.getAttribute("aria-checked")).toBe("false");

    await toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
    expect(await calls(page)).toContainEqual(["permissions.request", { origins: ["*://app.acme.dev/*"] }]);

    await toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("false");
    expect(await calls(page)).toContainEqual([
      "permissions.remove",
      { origins: ["*://app.acme.dev/*", "https://app.acme.dev/*", "http://app.acme.dev/*"] },
    ]);
    await page.close();
  });

  it("cancels only the new share without requesting any permission", async () => {
    const page = await openPopup(pendingSite("https://app.acme.dev"), { withholdUrl: true });
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => calls(page)).toEqual([
      ["sendMessage", { type: "get_state" }],
      ["sendMessage", { type: "tab_detach", tabId: 11 }],
      ["window.close"],
    ]);
    await page.close();
  });

  it("refuses wildcard grants even if a malformed site reaches the popup", async () => {
    const page = await openPopup(pendingSite("https://*.acme.dev"), { withholdUrl: true });
    await page.locator("#site-access-allow").click();
    await page.locator("#error-banner").waitFor();
    expect(await calls(page)).toEqual([["sendMessage", { type: "get_state" }]]);
    await page.close();
  });

  it("renders the current tab from chrome.tabs and the brand icon from the extension's icons", async () => {
    const page = await openPopup();
    expect(await page.locator("#current-title").textContent()).toBe("Acme");
    expect(await page.locator("#brand-icon").getAttribute("src")).toBe("icons/icon-48.png");
    expect(await page.locator("#brand-icon").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);
    expect(await calls(page)).toContainEqual(["sendMessage", { type: "get_state" }]);
    await page.close();
  });

  it("sends agent requests through chrome.runtime and focuses tabs through chrome.tabs/windows", async () => {
    const page = await openPopup();

    await page.locator("#current-switch").click();
    await expect.poll(() => calls(page)).toContainEqual([
      "sendMessage",
      {
        type: "tab_attach",
        tab: { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", favIconUrl: undefined },
      },
    ]);

    await page.locator("#others-summary").click();
    await page.locator("#others-list .row-text").click();
    await expect.poll(() => calls(page)).toContainEqual(["windows.update", 2, { focused: true }]);
    expect(await calls(page)).toContainEqual(["tabs.update", 12, { active: true }]);
    await page.close();
  });

  it("copies the share link to the clipboard and closes the popup window", async () => {
    const page = await openPopup({
      ...STATE,
      attachedTabs: [
        { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", activeTabGranted: true },
        ...STATE.attachedTabs,
      ],
    });
    await page.locator("#copy-btn").click();
    await expect.poll(() => calls(page)).toContainEqual(["window.close"]);
    // BROWSER_PREFIX "k" + base32(tab 11) = "kb".
    expect(await calls(page)).toContainEqual([
      "clipboard.writeText",
      "[I have shared a tab with loopin](https://loopin.example.com/tab/kb)",
    ]);
    await page.close();
  });

  it("re-renders when chrome.storage reports a change", async () => {
    const page = await openPopup();
    const before = (await calls(page)).length;
    await page.evaluate(() =>
      (window as unknown as { __stateListeners: Array<() => void> }).__stateListeners.forEach((l) => l()),
    );
    await expect.poll(async () => (await calls(page)).length).toBeGreaterThan(before);
    await page.close();
  });

  it("hides Open in Browsish until shared, confirms before requesting permission, and skips prompt once granted", async () => {
    const pageUnshared = await openPopup({ ...STATE, browsishSignedIn: true });
    expect(await pageUnshared.locator("#browsish-row").isVisible()).toBe(false);
    await pageUnshared.close();

    const sharedTabs = [
      { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", activeTabGranted: true },
      ...STATE.attachedTabs,
    ];

    const pageSignedOut = await openPopup({ ...STATE, attachedTabs: sharedTabs, browsishSignedIn: false });
    expect(await pageSignedOut.locator("#browsish-row").isVisible()).toBe(true);
    expect(await pageSignedOut.locator("#browsish-btn").textContent()).toBe("Connect");
    await pageSignedOut.locator("#browsish-btn").click();
    await expect.poll(() => calls(pageSignedOut)).toContainEqual([
      "sendMessage",
      { type: "browsish_auth_start" },
    ]);
    await pageSignedOut.close();

    // First handoff on a site without permission: shows confirmation note, stages pending handoff, then requests on Continue.
    const pageNeedsPerm = await openPopup(
      { ...STATE, attachedTabs: sharedTabs, browsishSignedIn: true },
      { permissionGranted: false },
    );
    expect(await pageNeedsPerm.locator("#browsish-btn").textContent()).toBe("Open");
    await pageNeedsPerm.locator("#browsish-btn").click();
    await pageNeedsPerm.locator("#browsish-confirm-panel:not(.hidden)").waitFor();
    expect(await pageNeedsPerm.locator("#browsish-confirm-text").textContent()).toContain("acme.dev");
    expect(await pageNeedsPerm.locator("#browsish-confirm-panel").textContent()).toContain("ChatGPT");
    expect((await calls(pageNeedsPerm)).some((c) => (c as unknown[])[0] === "permissions.request")).toBe(false);
    await expect.poll(() => calls(pageNeedsPerm)).toContainEqual(["sendMessage", { type: "browsish_warm" }]);

    await pageNeedsPerm.locator("#browsish-confirm-continue").click();
    await expect.poll(() => calls(pageNeedsPerm)).toContainEqual([
      "permissions.request",
      { origins: ["*://*.acme.dev/*"] },
    ]);
    await expect.poll(async () => {
      const all = (await calls(pageNeedsPerm)) as Array<[string, Record<string, unknown>]>;
      return all.some(([fn, arg]) => fn === "sendMessage" && arg?.type === "browsish_handoff_tab");
    }).toBe(true);
    expect((await calls(pageNeedsPerm)).some((c) => (c as unknown[])[0] === "permissions.remove")).toBe(false);
    await pageNeedsPerm.close();

    // Subsequent handoff on an already-granted site: skips confirmation and skips permissions.request.
    const pageGranted = await openPopup(
      { ...STATE, attachedTabs: sharedTabs, browsishSignedIn: true },
      { permissionGranted: true },
    );
    await pageGranted.locator("#browsish-btn").click();
    await expect.poll(() => calls(pageGranted)).toContainEqual([
      "sendMessage",
      {
        type: "browsish_handoff_tab",
        tab: { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", favIconUrl: undefined },
      },
    ]);
    expect(await pageGranted.locator("#browsish-confirm-panel").isVisible()).toBe(false);
    expect((await calls(pageGranted)).some((c) => (c as unknown[])[0] === "permissions.request")).toBe(false);
    await pageGranted.close();
  });

  it("shows live stage and a View button when a Browsish handoff is already in flight for the current tab", async () => {
    const sharedTabs = [
      { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", activeTabGranted: true },
      ...STATE.attachedTabs,
    ];
    const now = Date.now();
    const page = await openPopup(
      {
        ...STATE,
        attachedTabs: sharedTabs,
        browsishSignedIn: true,
        activeBrowsishHandoff: {
          handoffId: "h-live",
          stage: "connecting",
          startedAt: now,
          stageStartedAt: now,
          updatedAt: now,
          sourceTab: { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme" },
          handoffTabId: 77,
          handoffWindowId: 1,
        },
      },
      { permissionGranted: true },
    );

    expect(await page.locator("#browsish-sub").textContent()).toBe("Starting Browsish container…");
    expect(await page.locator("#browsish-btn").textContent()).toBe("View");
    await page.locator("#browsish-btn").click();
    await expect.poll(() => calls(page)).toContainEqual(["tabs.update", 77, { active: true }]);
    await expect.poll(() => calls(page)).toContainEqual(["window.close"]);
    await page.close();
  });

  it("never prompts Chrome for embedded-frame permission until the user confirms inside loopin's own panel", async () => {
    const sharedWithBlockedIframe = [
      {
        tabId: 11,
        windowId: 1,
        url: "https://app.acme.dev/",
        title: "Acme",
        activeTabGranted: true,
        blockedIframeOrigins: ["https://support.cloud.google.com"],
      },
      ...STATE.attachedTabs,
    ];

    const page = await openPopup(
      { ...STATE, attachedTabs: sharedWithBlockedIframe },
      { permissionGranted: false },
    );

    // 1. Opening popup checks permission silently, renders row, and NEVER calls chrome.permissions.request.
    await page.locator("#iframe-row:not(.hidden)").waitFor();
    expect(await page.locator("#iframe-sub").textContent()).toContain("support.cloud.google.com");
    expect((await calls(page)).some((c) => (c as unknown[])[0] === "permissions.request")).toBe(false);

    // 2. Clicking "Allow…" opens loopin's own inline confirmation panel — STILL never calls chrome.permissions.request.
    await page.locator("#iframe-allow-btn").click();
    await page.locator("#iframe-confirm-panel:not(.hidden)").waitFor();
    expect(await page.locator("#iframe-confirm-text").textContent()).toContain("support.cloud.google.com");
    expect((await calls(page)).some((c) => (c as unknown[])[0] === "permissions.request")).toBe(false);

    // 3. Clicking Cancel closes the panel and STILL never triggers Chrome's permission prompt.
    await page.locator("#iframe-confirm-cancel").click();
    expect(await page.locator("#iframe-confirm-panel").isVisible()).toBe(false);
    expect((await calls(page)).some((c) => (c as unknown[])[0] === "permissions.request")).toBe(false);

    // 4. Only after clicking Allow… AND explicitly clicking Continue does chrome.permissions.request run.
    await page.locator("#iframe-allow-btn").click();
    await page.locator("#iframe-confirm-continue").click();
    await expect.poll(() => calls(page)).toContainEqual([
      "permissions.request",
      { origins: ["https://support.cloud.google.com/*"] },
    ]);
    await expect.poll(() => calls(page)).toContainEqual([
      "sendMessage",
      { type: "iframe_origin_granted", pattern: "https://support.cloud.google.com/*" },
    ]);
    await page.close();
  });
});
