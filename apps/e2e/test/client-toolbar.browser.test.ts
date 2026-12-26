/** The Browsish client's toolbar against the browser's extension list and event connection. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORIGIN = "https://browsish.test";
const CONTENT_TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

let outDir: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "client-toolbar-"));
  await build({
    root: resolve(import.meta.dirname, "fixtures/client-toolbar"),
    base: "./",
    configFile: false,
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const extension = (badge: string) => ({
  id: "abcdefghijklmnopabcdefghijklmnop",
  name: "Notes",
  enabled: true,
  action: {
    title: "Notes",
    enabled: true,
    badge_text: badge,
    badge_background_color: "#336699ff",
    badge_text_color: "#ffffffff",
  },
});

describe("the client's extension buttons", () => {
  // Another device holding the session pauses a page: it hears of no changes until it joins.
  it("catch up with a badge that changed while the page was paused", async () => {
    let badge = "...";
    const page = await browser.newPage();
    await page.routeWebSocket(/./, (ws) => ws.send(JSON.stringify({ type: "events.snapshot", full_chrome: true })));
    await page.route(`${ORIGIN}/**`, (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/extensions") return route.fulfill({ json: { extensions: [extension(badge)] } });
      if (pathname.startsWith("/api/")) return route.fulfill({ json: {} });
      const file = pathname === "/" ? "index.html" : pathname;
      return route.fulfill({ body: readFileSync(join(outDir, file)), contentType: CONTENT_TYPES[extname(file)] });
    });
    const setPaused = (paused: boolean) =>
      page.evaluate((p) => (window as unknown as { ui: { setPaused(p: boolean): void } }).ui.setPaused(p), paused);

    await page.goto(`${ORIGIN}/`);
    const shown = page.locator("#ext-strip .ext-badge");
    await shown.getByText("...", { exact: true }).waitFor();
    // Past the refreshes that loading the page starts.
    await page.waitForLoadState("networkidle");

    await setPaused(true);
    badge = "ON";
    await setPaused(false);
    await expect.poll(() => shown.textContent()).toBe("ON");
    await page.close();
  });
});
