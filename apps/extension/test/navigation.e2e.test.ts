/**
 * Navigations in real Chromium, run by the agent's own command executor in the extension's service
 * worker: what `chrome.tabs` reports and when a page has really drawn are Chrome's to decide.
 */
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { PageCommand, TabCommandResult } from "@loopin/protocol";
import type { BrowserContext, Worker } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPageScript } from "../../../packages/browser-agent/test/page-bundles";
import { buildExtension, grantOrigins, launchExtension, triggerRealActiveTab } from "./support/extension";
import type * as TabExecutor from "./support/tab-executor";

type Snapshot = Extract<TabCommandResult, { type: "snapshot" }>;
type WorkerGlobal = typeof globalThis & { tabExecutor: typeof TabExecutor };

const API_DELAY_MS = 400;
/** Longer than a page may be quiet before it counts as drawn. */
const SLOW_API_DELAY_MS = 2_000;

/** An app the client draws in stages, as apps that fetch their data do: shell, title, content. */
const APP_JS = `
  const main = document.querySelector("main");
  async function draw() {
    document.title = "Loading | App";
    main.textContent = "Loading";
    await fetch("/api");
    document.title = "Caches | App";
    main.innerHTML = "<h1>Caches</h1>";
    await fetch("/api");
    main.innerHTML += "<button>Auth Tokens</button>";
  }
  document.querySelector("#route").onclick = () => { history.pushState({}, "", "/app/route"); draw(); };
  addEventListener("popstate", draw);
  draw();`;

const PAGES: Record<string, string> = {
  "/": `<title>Start</title><a href="/app">Open app</a>`,
  "/app": `<title>App</title><button id="route">Open route</button><main></main><script type="module" src="/app.js"></script>`,
  "/slow": `<title>Slow</title><main>Loading</main><button onclick="setTimeout(() => location.href = '/app', 1500)">Save</button>
    <script>fetch("/api/slow").then(() => { document.querySelector("main").innerHTML = "<h1>Balance ready</h1>"; })</script>`,
  "/clock": `<title>Clock</title><h1>Clock</h1><p></p>
    <script>setInterval(() => { document.querySelector("p").textContent = performance.now(); }, 50)</script>`,
  "/endless": `<title>Endless</title><h1>Endless load</h1><img src="/never">`,
};

function startServer(): Promise<Server> {
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/never") return;
    if (path.startsWith("/api")) {
      setTimeout(() => res.end("{}"), path === "/api" ? API_DELAY_MS : SLOW_API_DELAY_MS);
      return;
    }
    const script = path === "/app.js";
    res.writeHead(200, { "content-type": script ? "text/javascript" : "text/html" });
    res.end(script ? APP_JS : `<!doctype html>${PAGES[path] ?? ""}`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe("navigating in Chromium", () => {
  let extDir: string;
  let server: Server;
  let origin: string;
  let worker: Worker;
  let ctx: BrowserContext;
  let extId: string;
  let tabId: number;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    server = await startServer();
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    extDir = await buildExtension();
    grantOrigins(extDir, [origin]);
    const launched = await launchExtension(extDir);
    ({ sw: worker, ctx, extId, cleanup } = launched);
    const script = await buildPageScript(join(import.meta.dirname, "support/tab-executor.ts"), "tabExecutor");
    await worker.evaluate(`${script}\nglobalThis.tabExecutor = tabExecutor;`);
    const page = await ctx.newPage();
    await page.goto(`${origin}/`);
    tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab!.id!;
    });
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
    server?.closeAllConnections();
    server?.close();
    if (extDir) rmSync(extDir, { recursive: true, force: true });
  });

  async function run(command: PageCommand): Promise<{ page: Snapshot; ms: number }> {
    const startedAt = Date.now();
    const outcome = await worker.evaluate(
      (args) => (globalThis as WorkerGlobal).tabExecutor.execute(args.tabId, args.command),
      { tabId, command },
    );
    if (!outcome.ok || outcome.result.type !== "snapshot") throw new Error(JSON.stringify(outcome));
    return { page: outcome.result, ms: Date.now() - startedAt };
  }

  const navigate = (path: string) => run({ type: "browser_navigate", url: `${origin}${path}` });

  const click = ({ yaml }: Snapshot, name: string, wait: { text?: string } = {}) =>
    run({
      type: "browser_click", element: name, ref: new RegExp(`"${name}".*?\\[ref=(\\w+)\\]`).exec(yaml)![1]!, ...wait,
    });

  function expectDrawn(page: Snapshot, path: string): void {
    expect(page).toMatchObject({ url: `${origin}${path}`, title: "Caches | App" });
    expect(page.yaml).toContain('button "Auth Tokens"');
    expect(page.note).toBeUndefined();
  }

  it("returns a client-rendered page once its content is there, however the agent gets to it", async () => {
    expectDrawn((await navigate("/app")).page, "/app");

    const start = await navigate("/");
    const app = await click(start.page, "Open app");
    expectDrawn(app.page, "/app");

    // A route change within the document, there and back.
    expectDrawn((await click(app.page, "Open route")).page, "/app/route");
    expectDrawn((await run({ type: "browser_navigate_back" })).page, "/app");
  }, 30_000);

  it("waits for a text that comes after a long silence, on the page or on the one a click leads to", async () => {
    const url = `${origin}/slow`;
    const slow = await run({ type: "browser_navigate", url, text: "Balance ready" });
    expect(slow.page).toMatchObject({ url, textMatched: true, yaml: expect.stringContaining('heading "Balance ready"') });
    expect(slow.page.note).toBeUndefined();
    const gone = await run({ type: "browser_navigate", url, textGone: "Loading" });
    expect(gone.page).toMatchObject({ textMatched: true, yaml: expect.stringContaining('heading "Balance ready"') });

    // The click navigates only after 1.5 s, and the page it leads to draws in steps.
    const app = await click(gone.page, "Save", { text: "Auth Tokens" });
    expectDrawn(app.page, "/app");
    expect(app.page.textMatched).toBe(true);

    const never = await run({ type: "browser_navigate_back", text: "Never shown", time: 1 });
    expect(never.page).toMatchObject({ url, textMatched: false, note: expect.stringContaining('"Never shown"') });
  }, 40_000);

  it("returns a page that never stops changing, with a note", async () => {
    const { page, ms } = await navigate("/clock");
    expect(page.yaml).toContain('heading "Clock"');
    expect(page.note).toContain("still changing");
    expect(ms).toBeLessThan(8_000);
  }, 20_000);

  it("returns a page whose load never ends within the relays' 20 s, then no longer waits for it", async () => {
    const { page, ms } = await navigate("/endless");
    expect(page.yaml).toContain('heading "Endless load"');
    expect(ms).toBeLessThan(16_000);
    expect((await run({ type: "browser_snapshot" })).ms).toBeLessThan(3_000);
  }, 60_000);

  it("tells access saved for the site from access to this tab only", async () => {
    expect((await navigate("/")).page.grant).toBe("saved");

    // The same server under a name the user never allowed: only clicking the icon gives access.
    const url = `${origin.replace("127.0.0.1", "localhost")}/`;
    const page = await ctx.newPage();
    await page.goto(url);
    await triggerRealActiveTab(ctx, extId, url);
    const outcome = await worker.evaluate(async (sharedUrl) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === sharedUrl);
      return (globalThis as WorkerGlobal).tabExecutor.execute(tab!.id!, { type: "browser_snapshot" });
    }, url);
    expect(outcome).toMatchObject({ ok: true, result: { type: "snapshot", url, grant: "temporary" } });
  }, 30_000);
});
