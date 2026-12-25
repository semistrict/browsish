/**
 * Full-stack end-to-end test:
 *   Real MCP Client (@modelcontextprotocol/sdk)
 *     → HTTP /mcp on Real Cloudflare Worker (apps/backend via wrangler unstable_startWorker + UserDO)
 *     → Real WebSocket (/ws)
 *     → Real Chrome Extension MV3 Service Worker running in headless Chromium or installed Google Chrome
 *     → Real chrome.scripting.executeScript({ allFrames: true }) on live same-origin & nested cross-origin iframes
 *     → Real chrome.tabs.onRemoved detach reason surfaced back via MCP browser_tabs.
 */
import { base64UrlEncode, generateOriginKeyPair, type JwksDocument } from "@bouncer/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOUNCER_ORIGIN = "https://loopin.semistrict.com";
const encoder = new TextEncoder();

interface FakeBouncerServer {
  issuer: string;
  signAccessToken(sub: string, aud: string): string;
  close(): void;
}

async function startFakeBouncer(): Promise<FakeBouncerServer> {
  const sigKeys = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const kemKeys = ml_kem768.keygen();
  const suffix = crypto.randomUUID().slice(0, 8);
  const sigKid = `e2e-sig-${suffix}`;
  const kemKid = `e2e-kem-${suffix}`;
  const jwks: JwksDocument = {
    keys: [
      { kty: "AKP", alg: "ML-DSA-65", use: "sig", kid: sigKid, pub: base64UrlEncode(sigKeys.publicKey) },
      { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: kemKid, pub: base64UrlEncode(kemKeys.publicKey) },
    ],
  };

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  const issuer = `http://127.0.0.1:${addr.port}`;

  function signAccessToken(sub: string, aud: string): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "ML-DSA-65", typ: "at+jwt", kid: sigKid })));
    const payloadB64 = base64UrlEncode(
      encoder.encode(
        JSON.stringify({
          iss: issuer,
          aud,
          sub,
          client_id: aud === BOUNCER_ORIGIN ? BOUNCER_ORIGIN : "e2e_mcp_client",
          scope: "openid offline_access",
          actor_type: "user",
          role: "member",
          roles: ["member"],
          permissions: [],
          iat: nowSec,
          exp: nowSec + 3600,
        }),
      ),
    );
    const sig = ml_dsa65.sign(encoder.encode(`${headerB64}.${payloadB64}`), sigKeys.secretKey);
    return `${headerB64}.${payloadB64}.${base64UrlEncode(sig)}`;
  }

  return {
    issuer,
    signAccessToken,
    close: () => server.close(),
  };
}

interface FixtureServers {
  topOrigin: string;
  midOrigin: string;
  innerOrigin: string;
  close(): void;
}

async function startFixtureServers(): Promise<FixtureServers> {
  const servers: Server[] = [];
  const listen = async (handler: (path: string) => string): Promise<string> => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(handler(path));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    return `http://127.0.0.1:${addr.port}`;
  };

  const innerOrigin = await listen(
    () => `<!doctype html>
      <html><body style="margin:0;padding:12px">
        <form id="case-form">
          <label>GKE Cluster Name <input id="cluster" type="text" /></label>
          <label>Mode
            <select id="mode">
              <option value="standard">Standard</option>
              <option value="autopilot">Autopilot</option>
            </select>
          </label>
          <button id="submit-btn" type="button">Create Case</button>
          <p id="status">idle</p>
        </form>
        <script>
          document.getElementById("submit-btn").addEventListener("click", () => {
            const name = document.getElementById("cluster").value;
            const mode = document.getElementById("mode").value;
            setTimeout(() => {
              document.getElementById("status").textContent = "Case ready: " + name + " (" + mode + ")";
            }, 120);
          });
        </script>
      </body></html>`,
  );

  const midOrigin = await listen(
    () => `<!doctype html>
      <html><body style="margin:0;padding:16px">
        <h2>Embedded Portal</h2>
        <iframe id="inner-frame" src="${innerOrigin}/form" width="500" height="240" style="border:2px solid #ccc;padding:4px"></iframe>
      </body></html>`,
  );

  const topOrigin = await listen((path) => {
    if (path === "/same") {
      return `<!doctype html>
        <html><body>
          <button id="same-btn" type="button">Same-Origin Ping</button>
          <p id="same-out">unclicked</p>
          <script>
            document.getElementById("same-btn").addEventListener("click", () => {
              document.getElementById("same-out").textContent = "pong";
            });
          </script>
        </body></html>`;
    }
    return `<!doctype html>
      <html><head><title>Cloud Console</title></head><body style="margin:0;padding:24px">
        <h1>Support</h1>
        <iframe id="same-frame" src="/same" width="320" height="120"></iframe>
        <iframe id="portal-frame" src="${midOrigin}/embed" width="600" height="340" style="border:1px solid #999"></iframe>
      </body></html>`;
  });

  return {
    topOrigin,
    midOrigin,
    innerOrigin,
    close() {
      for (const s of servers) s.close();
    },
  };
}

async function createMcpClient(workerOrigin: string, accessToken: string): Promise<Client> {
  const client = new Client({ name: "loopin-e2e-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", workerOrigin), {
    requestInit: {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  });
  await client.connect(transport);
  return client;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

async function callMcpTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; images: Array<{ data: string; mimeType: string }>; isError: boolean }> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as ToolContent[];
  const text = content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const images = content
    .filter((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image")
    .map((c) => ({ data: c.data, mimeType: c.mimeType }));
  return { text, images, isError: Boolean(result.isError) };
}

async function readEvaluationApi(client: Client) {
  const uri = "loopin://evaluation/api";
  expect((await client.listResources()).resources.map((r) => r.uri)).toContain(uri);
  const [content] = (await client.readResource({ uri })).contents;
  if (!content || !("text" in content)) throw new Error("Expected evaluation reference as text");
  return content.text;
}

/** Sets the sites an unpacked extension has access to from the start, which Chrome never takes away. */
function requireSites(extPath: string, sites: readonly string[]): void {
  const manifestPath = join(extPath, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.host_permissions = sites;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

/**
 * Gives the extension a saved grant for `site`, such as the user gives in the popup with a prompt
 * that a test cannot answer. Chrome keeps the access an extension had when its next version only
 * asks for it optionally, and from then on it is a saved grant like any other.
 */
async function launchWithSavedSite(extPath: string, site: string, required: readonly string[]) {
  requireSites(extPath, [site, ...required]);
  const launched = await launchExtension(extPath);
  requireSites(extPath, required);
  const { ctx, extId } = launched;
  const [sw] = await Promise.all([
    ctx.waitForEvent("serviceworker", { predicate: (worker) => new URL(worker.url()).host === extId, timeout: 15_000 }),
    loadUnpacked(ctx, extPath),
  ]);
  const access = await sw.evaluate(async () => ({
    required: chrome.runtime.getManifest().host_permissions,
    all: (await chrome.permissions.getAll()).origins ?? [],
  }));
  expect(access.required).toEqual(required);
  expect(access.all.sort()).toEqual([site, ...required].sort());
  return { ...launched, sw };
}

async function loadUnpacked(ctx: BrowserContext, path: string): Promise<string> {
  const cdp = await ctx.browser()!.newBrowserCDPSession();
  try {
    return (await cdp.send("Extensions.loadUnpacked", { path })).id;
  } finally {
    await cdp.detach();
  }
}

async function launchExtension(extPath: string): Promise<{
  ctx: BrowserContext;
  sw: Worker;
  extId: string;
  cleanup: () => Promise<void>;
}> {
  const installed = process.env.LOOPIN_E2E_CHROME === "1";
  const ctx = await chromium.launchPersistentContext("", {
    channel: installed ? "chrome" : "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging"],
  });
  try {
    // Branded Chrome ignores --load-extension. Load only into this disposable profile.
    const extId = await loadUnpacked(ctx, extPath);
    console.info(`Testing ${installed ? "Google Chrome" : "Chromium"} ${ctx.browser()!.version()}`);
    const matches = (worker: Worker) => new URL(worker.url()).host === extId;
    const sw = ctx.serviceWorkers().find(matches)
      ?? await ctx.waitForEvent("serviceworker", { predicate: matches, timeout: 15_000 });
    return { ctx, sw, extId, cleanup: () => ctx.close() };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

async function triggerRealActiveTab(ctx: BrowserContext, extId: string, pageUrl: string): Promise<void> {
  const browser = ctx.browser();
  if (!browser) throw new Error("Browser handle unavailable");
  const browserCdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = (await browserCdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    })) as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
    const tabTarget = targetInfos.find((t) => t.type === "tab" && t.url === pageUrl);
    if (!tabTarget) {
      throw new Error(`No tab target for ${pageUrl}; got ${JSON.stringify(targetInfos)}`);
    }
    await browserCdp.send("Extensions.triggerAction", { id: extId, targetId: tabTarget.targetId });
  } finally {
    await browserCdp.detach();
  }
}

/** Whether its window shows the tab opened last (Chrome's tab IDs only grow). */
function newestTabIsShown(sw: Worker): Promise<boolean> {
  return sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.reduce((newest, tab) => (tab.id! > newest.id! ? tab : newest)).active;
  });
}

/**
 * Seed a signed-in browser, optionally sharing a tab, through the real popup message channel.
 */
async function signInBrowser(
  ctx: BrowserContext,
  sw: Worker,
  extId: string,
  opts: { sub: string; wsAccessToken: string; hosted?: boolean; tab?: { tabId: number; url: string; title: string } },
): Promise<void> {
  await sw.evaluate(
    async ({ sub, accessToken }) => {
      await chrome.storage.local.set({
        loopin_bouncer_session: {
          kind: "device",
          user: {
            sub,
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
            act: null,
          },
          accessToken,
          refreshToken: "e2e-refresh-token",
          expiresAt: Date.now() + 3_600_000,
          deviceCert: "eyJhbGciOiJNTC1EU0EtNjUifQ.eyJzdWIiOiJlMmUifQ.c2ln",
          deviceId: `dev_${sub}`,
          deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
          fingerprint: "e2e0-0000-0000-0000",
        },
      });
    },
    { sub: opts.sub, accessToken: opts.wsAccessToken },
  );

  // Send real runtime messages from an extension page to background.js, just as the popup does.
  const helperPage = await ctx.newPage();
  try {
    await helperPage.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "domcontentloaded" });
    const initial = await helperPage.evaluate(() => chrome.runtime.sendMessage({ type: "get_state" }));
    expect(initial).toMatchObject({ ok: true, data: { e2eeOnly: true } });
    if (opts.hosted) {
      const enabled = await helperPage.evaluate(() => chrome.runtime.sendMessage({ type: "set_e2ee_only", enabled: false }));
      expect(enabled).toMatchObject({ ok: true, data: { e2eeOnly: false } });
    }
    const attachResp = await helperPage.evaluate(
      (tab) => chrome.runtime.sendMessage(tab ? { type: "tab_attach", tab } : { type: "get_state" }),
      opts.tab,
    );
    expect(attachResp).toMatchObject({ ok: true });
  } finally {
    await helperPage.close();
  }
}

let bouncer: FakeBouncerServer;
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let workerOrigin: string;
let builtExtDir: string;
let fixtures: FixtureServers;

beforeAll(async () => {
  bouncer = await startFakeBouncer();
  fixtures = await startFixtureServers();

  const { seed } = await generateOriginKeyPair();
  worker = await unstable_startWorker({
    config: resolve(REPO_ROOT, "apps/backend/wrangler.jsonc"),
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      liveReload: false,
      persist: false,
    },
    bindings: {
      BOUNCER_ORIGIN_SEED: { type: "secret_text", value: seed },
      BOUNCER_ISSUER: { type: "plain_text", value: bouncer.issuer },
      BOUNCER_ORIGIN: { type: "plain_text", value: BOUNCER_ORIGIN },
    },
  });
  workerOrigin = (await worker.url).origin;

  // Build the real Chrome extension pointed at the local Worker + local Fake Bouncer.
  const extRoot = resolve(REPO_ROOT, "apps/extension");
  builtExtDir = mkdtempSync(join(tmpdir(), "loopin-fullstack-ext-"));
  await build({
    root: extRoot,
    configFile: join(extRoot, "vite.config.ts"),
    logLevel: "silent",
    define: {
      "import.meta.env.VITE_BACKEND_URL": JSON.stringify(workerOrigin),
      "import.meta.env.VITE_BOUNCER_ISSUER": JSON.stringify(bouncer.issuer),
    },
    build: { outDir: builtExtDir, emptyOutDir: true, sourcemap: false },
  });
  await build({
    root: extRoot,
    configFile: join(extRoot, "vite.page-runtime.config.ts"),
    logLevel: "silent",
    build: { outDir: builtExtDir, emptyOutDir: false, sourcemap: false },
  });
}, 60_000);

afterAll(async () => {
  await worker?.dispose();
  bouncer?.close();
  fixtures?.close();
  if (builtExtDir) rmSync(builtExtDir, { recursive: true, force: true });
});

describe("Full-stack MCP → Cloudflare Worker (UserDO) → WebSocket → Chrome extension E2E", () => {
  it("discovers a browser with zero shares and opens a new site without sharing existing pages", async () => {
    const sub = "usr_e2e_empty";
    const mcpClient = await createMcpClient(workerOrigin, bouncer.signAccessToken(sub, `${BOUNCER_ORIGIN}/mcp`));
    const { ctx, sw, extId, cleanup } = await launchExtension(builtExtDir);
    try {
      const page = await ctx.newPage();
      const topUrl = fixtures.topOrigin + "/";
      await page.goto(topUrl);
      await signInBrowser(ctx, sw, extId, { hosted: true, sub, wsAccessToken: bouncer.signAccessToken(sub, BOUNCER_ORIGIN) });
      const list = async () => (await callMcpTool(mcpClient, "browser_list")).text;
      await expect.poll(list, { timeout: 15_000 }).toContain("browser=");
      const browser = /browser=(\w)/.exec(await list())![1]!;
      const reference = await readEvaluationApi(mcpClient);
      expect(reference).toContain(`browser=${browser} — sandbox`);
      expect(reference).toContain("querySelector(selector: string): Promise<ElementHandle | null>");
      expect(reference).toContain("fill(value: string)");
      expect((await callMcpTool(mcpClient, "browser_tabs")).text).toContain("No tabs shared");

      // Chrome withholds the destination URL until a grant. The native request only
      // signals the user, and the original tab stays private.
      const target = fixtures.topOrigin.replace("127.0.0.1", "localhost") + "/same";
      const opened = await callMcpTool(mcpClient, "browser_open_tab", { browser, url: target });
      expect(opened.isError, opened.text).toBe(false);
      expect(opened.text).toContain("Allow this site");
      expect(page.url()).toBe(topUrl);
      const child = ctx.pages().find((p) => p.url() === target)!;
      // The user stays on their own tab, undisturbed. Switching to the new one asks for access.
      const popups = () => sw.evaluate(async () => {
        const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] });
        return contexts.map((context) => context.documentUrl);
      });
      expect(await newestTabIsShown(sw)).toBe(false);
      expect(await popups()).toEqual([]);
      await child.bringToFront();
      // Opening our popup programmatically must not grant Chrome's activeTab permission.
      await expect.poll(popups).toContain(`chrome-extension://${extId}/popup.html`);
      const paused = await callMcpTool(mcpClient, "browser_snapshot");
      expect(paused.isError).toBe(true);
      expect(paused.text).toContain("ACTIVE_TAB_REQUIRED");
      const inventory = async () => (await callMcpTool(mcpClient, "browser_inventory", { browser })).text;
      const before = await inventory();
      expect(before).toContain("unshared");
      expect(before).toContain("paused tab=");
      expect(before).not.toContain(topUrl);
      expect(before).not.toContain(target);
      await triggerRealActiveTab(ctx, extId, target);
      await expect.poll(async () => (await callMcpTool(mcpClient, "browser_snapshot")).text)
        .toContain(`Page URL: ${target}`);
      expect((await callMcpTool(mcpClient, "browser_tabs")).text).not.toContain(topUrl);
      expect(await inventory()).toContain("Live domains: localhost");
      await ctx.pages().find((p) => p.url() === target)!.close();
      await expect.poll(inventory).toContain("Recently closed shared tabs this session (1)");
      expect(await inventory()).toContain(target);
    } finally {
      await mcpClient.close();
      await cleanup();
    }
  });

  it("discovers and uses the sandbox through the encrypted CLI, stdio MCP and website skills", async () => {
    const sub = "usr_e2e_cli";
    const { ctx, sw, extId, cleanup } = await launchExtension(builtExtDir);
    const dir = mkdtempSync(join(tmpdir(), "loopin-e2e-cli-"));
    const client = new Client({ name: "local-agent", version: "1" });
    try {
      const root = resolve(REPO_ROOT, "apps/cli");
      await build({
        root,
        configFile: join(root, "vite.config.ts"),
        logLevel: "silent",
        build: { outDir: join(dir, "dist"), emptyOutDir: true },
      });
      const bin = join(dir, "dist/cli.js");
      const env = { LOOPIN_CONFIG_DIR: dir, LOOPIN_ORIGIN: workerOrigin, BOUNCER_ISSUER: bouncer.issuer };
      writeFileSync(join(dir, "config.json"), JSON.stringify({
        origin: workerOrigin, issuer: bouncer.issuer,
        session: {
          token: bouncer.signAccessToken(sub, BOUNCER_ORIGIN),
          refreshAt: Math.floor(Date.now() / 1000) + 3600,
          user: { sub },
        },
      }), { mode: 0o600 });
      async function cli(...args: string[]) {
        try {
          const result = await promisify(execFile)(process.execPath, [bin, ...args], { env, timeout: 15_000 });
          return result.stdout.trim();
        } catch (error) {
          // Avoid printing the pairing token from the subprocess command line.
          throw new Error(`loopin ${args[0]} failed: ${(error as { stderr?: string }).stderr}`);
        }
      }

      const page = await ctx.newPage();
      await page.goto(fixtures.topOrigin + "/");
      await page.bringToFront();
      await triggerRealActiveTab(ctx, extId, page.url());
      const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]!.id!);
      await signInBrowser(ctx, sw, extId, {
        sub, wsAccessToken: bouncer.signAccessToken(sub, BOUNCER_ORIGIN),
        tab: { tabId, url: page.url(), title: "Cloud Console" },
      });
      const popup = await ctx.newPage();
      await popup.goto(`chrome-extension://${extId}/popup.html`);
      await popup.evaluate(() => chrome.runtime.sendMessage({ type: "pair_start" }));
      // The code contains the browser's prefix, which the server assigns once the browser connects.
      const pairingToken = (): Promise<string | undefined> =>
        popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: "get_state" })).data.activePairing?.token);
      await expect.poll(pairingToken).toBeTruthy();
      const token = (await pairingToken())!;
      await popup.close();
      await cli("pair", token);
      const help = await cli("eval", "--help");
      expect(help).toContain("— sandbox");
      expect(help).toContain("interface ElementHandle");
      const report = JSON.parse(await cli("inventory", "--json"));
      const browser = report.browsers[0];
      expect(browser).toMatchObject({ ok: true, evaluationApi: expect.stringMatching(/^sandbox-/) });
      const shareId = browser.openTabs.find((tab: { access: string }) => tab.access === "live").shareId;
      expect(help).toContain(`browser=${shareId[0]} — sandbox`);

      // The same login can see this browser over hosted MCP only while the user allows it.
      const hosted = await createMcpClient(workerOrigin, bouncer.signAccessToken(sub, `${BOUNCER_ORIGIN}/mcp`));
      try {
        const tabs = async () => (await callMcpTool(hosted, "browser_tabs")).text;
        expect(await tabs()).toContain("No tabs shared");
        expect((await callMcpTool(hosted, "browser_list")).text).not.toContain("browser=");
        const settings = await ctx.newPage();
        await settings.goto(`chrome-extension://${extId}/popup.html`);
        await settings.locator("#e2ee-summary").click();
        const toggle = settings.locator("#e2ee-switch");
        expect(await toggle.getAttribute("aria-checked")).toBe("true");
        await toggle.click();
        await expect.poll(tabs).toContain(page.url());
        await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("false");
        await toggle.click();
        await expect.poll(tabs).toContain("No tabs shared");
        expect(await tabs()).not.toContain(page.url());
        await settings.close();
      } finally {
        await hosted.close();
      }
      const read = 'async () => { const h = await page.querySelector("h1"); return await h.textContent() }';
      const tooltip = () => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId);
      expect(await cli("eval", read, "--description", "Reading the heading", "--tab", shareId)).toBe('"Support"');
      await expect.poll(tooltip).toContain("Reading the heading");
      await cli("skills", "init", "outline", fixtures.topOrigin);
      expect(await cli("skills", "run", "outline", "--tab", shareId)).toContain("Support");
      await cli("skills", "run", "outline", "highlight", "--description", "Highlighting the outline", "--tab", shareId);
      await expect.poll(tooltip).toContain("Highlighting the outline");
      expect(await page.locator("h1").evaluate((h) => h.style.backgroundColor)).toBe("gold");

      await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
      const reference = await readEvaluationApi(client);
      expect(reference).toContain(`browser=${shareId[0]} — sandbox`);
      expect(help).toContain(reference);
      // Run the agent-facing live examples verbatim against the shared document.
      await page.evaluate(() => {
        const input = document.createElement("input");
        input.type = "search";
        document.body.append(input);
      });
      const examples = Array.from(reference.matchAll(/```json\n([^]*?)\n```/g), (match) =>
        JSON.parse(match[1]!) as { description: string; function: string });
      expect(examples).toHaveLength(4);
      for (const example of examples) {
        expect(example.description).toBeTruthy();
        expect(help).toContain(`loopin eval --description '${example.description}'`);
      }
      const results = [];
      for (const example of examples.filter(e => e.function.startsWith("async"))) {
        const result = await callMcpTool(client, "browser_evaluate", { tab: shareId, ...example });
        expect(result.isError, result.text).toBe(false);
        await expect.poll(tooltip).toContain(example.description);
        results.push(JSON.parse(result.text.slice("- Result: ".length)));
      }
      expect(results).toEqual([["Support"], "release notes"]);
      expect(await page.locator('input[type="search"]').inputValue()).toBe("release notes");
    } finally {
      await client.close();
      await cleanup();
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("drives same-origin iframes under real activeTab and annotates unpermitted cross-origin iframes over MCP", async () => {
    const sub = "usr_e2e_activetab";
    const mcpClient = await createMcpClient(
      workerOrigin,
      bouncer.signAccessToken(sub, `${BOUNCER_ORIGIN}/mcp`),
    );
    const { ctx, sw, extId, cleanup } = await launchExtension(builtExtDir);

    try {
      const page = await ctx.newPage();
      const topUrl = `${fixtures.topOrigin}/`;
      await page.goto(topUrl, { waitUntil: "networkidle" });
      await page.bringToFront();

      // Trigger real Chrome activeTab on the live tab (zero install-time host permissions).
      await triggerRealActiveTab(ctx, extId, topUrl);

      const tabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        return tabs[0]?.id;
      });
      expect(typeof tabId).toBe("number");

      await signInBrowser(ctx, sw, extId, {
        hosted: true,
        sub,
        wsAccessToken: bouncer.signAccessToken(sub, BOUNCER_ORIGIN),
        tab: { tabId: tabId!, url: topUrl, title: "Cloud Console" },
      });
      await page.bringToFront();

      // Wait until the real WebSocket announces the tab to UserDO and MCP browser_tabs sees it.
      await expect
        .poll(async () => (await callMcpTool(mcpClient, "browser_tabs", { action: "list" })).text, {
          timeout: 15_000,
        })
        .toContain("Cloud Console");

      // MCP browser_snapshot flows: MCP → Worker → UserDO → WS → Chrome extension → live page + same-origin iframe.
      const snap = await callMcpTool(mcpClient, "browser_snapshot");
      expect(snap.isError, snap.text).toBe(false);
      expect(snap.text).toContain('heading "Support"');
      expect(snap.text).toContain('button "Same-Origin Ping"');
      expect(snap.text).toContain(`[cross-origin=${fixtures.midOrigin}, inaccessible]`);
      expect(snap.text).toContain("activeTab");

      const evaluate = (source: string, description?: string) =>
        callMcpTool(mcpClient, "browser_evaluate", { function: source, description });
      const isolated = await evaluate(`async () => {
        const heading = document.querySelector("h1");
        const result = [document.title, heading.textContent, location.origin,
          window.location.origin, typeof globalThis.chrome?.runtime, typeof globalThis.document, typeof globalThis.__loopin];
        heading.style.backgroundColor = "gold";
        heading.textContent = "snapshot only";
        const blocked = await fetch("data:text/plain,probe").then(() => false, () => true);
        return { result, blocked };
      }`);
      expect(isolated.isError, isolated.text).toBe(false);
      expect(JSON.parse(isolated.text.slice("- Result: ".length))).toEqual({
        result: ["Cloud Console", "Support", fixtures.topOrigin, fixtures.topOrigin, "undefined", "undefined", "undefined"],
        blocked: true,
      });
      expect(await page.locator("h1").textContent()).toBe("Support");
      expect(await page.locator("h1").evaluate((node) => node.style.backgroundColor)).toBe("gold");

      const live = await evaluate(`async () => {
        const heading = await page.querySelector("h1");
        await heading.scrollIntoView();
        await heading.highlight("lime");
        const frames = await page.querySelectorAll("iframe");
        return [await heading.textContent(), await frames[0].getAttribute("id"), frames.length,
          await page.querySelector(".does-not-exist")];
      }`, "Highlighting the support heading");
      await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId!))
        .toContain("Highlighting the support heading");
      expect(live.isError, live.text).toBe(false);
      expect(JSON.parse(live.text.slice("- Result: ".length))).toEqual(["Support", "same-frame", 2, null]);
      expect(await page.locator("h1").evaluate((node) => node.style.backgroundColor)).toBe("lime");
      const error = await evaluate(`() => { throw new Error("script failed") }`);
      expect(error.isError).toBe(true);
      expect(error.text).toContain("script failed");
      const concurrent = await Promise.all(["first", "second"].map((name) =>
        evaluate(`async () => {
          globalThis.marker = "${name}";
          await new Promise(resolve => setTimeout(resolve, 100));
          return globalThis.marker;
        }`)));
      expect(concurrent.map((response) => response.text)).toEqual(['- Result: "first"', '- Result: "second"']);
      const stuck = await evaluate("() => { while (true) {} }");
      expect(stuck.isError).toBe(true);
      expect(stuck.text).toContain("Sandbox evaluation timed out");
      const recovered = await evaluate("() => document.title");
      expect(recovered.text).toContain('"Cloud Console"');

      // Click the button inside the same-origin iframe through MCP using its f1e... ref.
      const pingRef = /button "Same-Origin Ping" \[ref=(f\d+e\d+)\]/.exec(snap.text)?.[1];
      expect(pingRef).toBeTruthy();

      const clicked = await callMcpTool(mcpClient, "browser_click", {
        element: "Same-Origin Ping",
        ref: pingRef!,
      });
      expect(clicked.isError, clicked.text).toBe(false);
      expect(clicked.text).toContain("pong");
      const output = page.frameLocator("#same-frame").locator("#same-out");
      await output.evaluate((el) => { el.textContent = "waiting"; });
      expect(await output.textContent()).toBe("waiting");
      const proxyClick = await callMcpTool(mcpClient, "browser_evaluate", {
        ref: pingRef!, element: "Same-Origin Ping",
        function: `async () => {
          const button = await page.querySelector("#same-btn");
          await button.click();
          return (await page.querySelector("#same-out")).textContent();
        }`,
      });
      expect(proxyClick.isError, proxyClick.text).toBe(false);
      expect(proxyClick.text).toContain('"pong"');
      expect(await output.textContent()).toBe("pong");

      // Verify the extension recorded the blocked cross-origin iframe locally for the popup opt-in UI.
      await expect
        .poll(() =>
          sw.evaluate(async () => {
            const data = await chrome.storage.local.get("loopin_attached_tabs");
            return (data.loopin_attached_tabs as Array<{ blockedIframeOrigins?: string[] }> | undefined)?.[0]
              ?.blockedIframeOrigins;
          }),
        )
        .toEqual([fixtures.midOrigin]);

    } finally {
      await mcpClient.close();
      await cleanup();
    }
  });

  it("drives 2-level nested cross-origin iframes and reports real tab-close detach reasons end-to-end over MCP", async () => {
    const grantedExtDir = mkdtempSync(join(tmpdir(), "loopin-fullstack-granted-"));
    try {
      cpSync(builtExtDir, grantedExtDir, { recursive: true });
      requireSites(grantedExtDir, [
        `${fixtures.topOrigin}/*`,
        `${fixtures.midOrigin}/*`,
        `${fixtures.innerOrigin}/*`,
      ]);

      const sub = "usr_e2e_cross_origin";
      const mcpClient = await createMcpClient(
        workerOrigin,
        bouncer.signAccessToken(sub, `${BOUNCER_ORIGIN}/mcp`),
      );
      const { ctx, sw, extId, cleanup } = await launchExtension(grantedExtDir);

      try {
        const page = await ctx.newPage();
        const topUrl = `${fixtures.topOrigin}/`;
        await page.goto(topUrl, { waitUntil: "networkidle" });
        await page.bringToFront();

        // Trigger real activeTab on the shared tab (matches user clicking the extension icon to share).
        await triggerRealActiveTab(ctx, extId, topUrl);

        const tabId = await sw.evaluate(async () => {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          return tabs[0]?.id;
        });
        expect(typeof tabId).toBe("number");

        await signInBrowser(ctx, sw, extId, {
          hosted: true,
          sub,
          wsAccessToken: bouncer.signAccessToken(sub, BOUNCER_ORIGIN),
          tab: { tabId: tabId!, url: topUrl, title: "Cloud Console" },
        });
        await page.bringToFront();

        // Wait for live tab registration in UserDO via MCP.
        await expect
          .poll(async () => (await callMcpTool(mcpClient, "browser_tabs", { action: "list" })).text, {
            timeout: 15_000,
          })
          .toContain("Cloud Console");

        // 1. Full 2-level nested cross-origin snapshot via MCP.
        const snap = await callMcpTool(mcpClient, "browser_snapshot");
        expect(snap.isError).toBe(false);
        expect(snap.text).toContain('heading "Embedded Portal"');
        expect(snap.text).not.toContain("inaccessible");

        const clusterRef = /textbox "GKE Cluster Name" \[ref=(f\d+e\d+)\]/.exec(snap.text)?.[1];
        const modeRef = /combobox "Mode" \[ref=(f\d+e\d+)\]/.exec(snap.text)?.[1];
        const submitRef = /button "Create Case" \[ref=(f\d+e\d+)\]/.exec(snap.text)?.[1];
        expect(clusterRef).toBeTruthy();
        expect(modeRef).toBeTruthy();
        expect(submitRef).toBeTruthy();

        // 2. Type, select, evaluate, click, waitFor, and screenshot inside the nested cross-origin iframe via MCP.
        const typed = await callMcpTool(mcpClient, "browser_type", {
          element: "GKE Cluster Name",
          ref: clusterRef!,
          text: "prod-us-central",
        });
        expect(typed.isError).toBe(false);

        const selected = await callMcpTool(mcpClient, "browser_select_option", {
          element: "Mode",
          ref: modeRef!,
          values: ["autopilot"],
        });
        expect(selected.isError).toBe(false);

        const evaluated = await callMcpTool(mcpClient, "browser_evaluate", {
          element: "GKE Cluster Name",
          ref: clusterRef!,
          function: "(el) => ({ value: el.value, origin: location.origin })",
        });
        expect(evaluated.isError, evaluated.text).toBe(false);
        expect(evaluated.text).toContain('"prod-us-central"');
        expect(evaluated.text).toContain(fixtures.innerOrigin);
        const edited = await callMcpTool(mcpClient, "browser_evaluate", {
          element: "GKE Cluster Name",
          ref: clusterRef!,
          function: `async (element) => {
            const field = await page.querySelector("#cluster");
            await field.focus();
            await field.fill("edited");
            const value = await field.value();
            await field.fill(element.value);
            return [value, await field.value(), await page.querySelector("h1")];
          }`,
        });
        expect(edited.isError, edited.text).toBe(false);
        expect(JSON.parse(edited.text.slice("- Result: ".length))).toEqual(["edited", "prod-us-central", null]);

        const clicked = await callMcpTool(mcpClient, "browser_click", {
          element: "Create Case",
          ref: submitRef!,
        });
        expect(clicked.isError).toBe(false);

        const waited = await callMcpTool(mcpClient, "browser_wait_for", {
          text: "Case ready: prod-us-central (autopilot)",
        });
        expect(waited.isError).toBe(false);
        expect(waited.text).toContain("Case ready: prod-us-central (autopilot)");

        const shot = await callMcpTool(mcpClient, "browser_take_screenshot", {
          element: "Create Case",
          ref: submitRef!,
        });
        expect(shot.isError, shot.text).toBe(false);
        expect(shot.images.length).toBe(1);
        expect(shot.images[0]!.data.length).toBeGreaterThan(100);

        // A previously allowed site opens ready for commands and becomes the selected tab.
        const target = fixtures.topOrigin + "/same";
        const pageTab = /live tab=(\w+)/.exec((await callMcpTool(mcpClient, "browser_inventory")).text)![1]!;
        const opened = await callMcpTool(mcpClient, "browser_open_tab", { url: target });
        expect(opened.isError, opened.text).toBe(false);
        expect(opened.text).toContain("Ready for a snapshot");
        const child = await callMcpTool(mcpClient, "browser_snapshot");
        expect(child.text).toContain(`Page URL: ${target}`);
        expect(page.url()).toBe(topUrl);
        // It opened, loaded and answered behind the tab the user is on.
        expect(await newestTabIsShown(sw)).toBe(false);

        // With the user on another tab, a screenshot takes them away only when told to, and returns them.
        await ctx.pages().find((p) => p.url() === target)!.bringToFront();
        await expect.poll(() => newestTabIsShown(sw)).toBe(true);
        const reselected = await callMcpTool(mcpClient, "browser_snapshot", { tab: pageTab });
        expect(reselected.text).toContain(`Page URL: ${topUrl}`);
        const refused = await callMcpTool(mcpClient, "browser_take_screenshot");
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("foreground: true");
        const allowed = await callMcpTool(mcpClient, "browser_take_screenshot", { foreground: true });
        expect(allowed.isError, allowed.text).toBe(false);
        expect(allowed.images.length).toBe(1);
        expect(await newestTabIsShown(sw)).toBe(true);
        await ctx.pages().find((p) => p.url() === target)!.close();

        // 3. Close the live Chromium tab → real chrome.tabs.onRemoved → tab:detached (reason: "tab_closed")
        //    → MCP browser_tabs surfaces "### Recently unshared" explaining why the tab vanished.
        await page.close();

        await expect
          .poll(async () => (await callMcpTool(mcpClient, "browser_tabs", { action: "list" })).text, {
            timeout: 15_000,
          })
          .toMatch(/No tabs shared[\s\S]*### Recently unshared[\s\S]*Cloud Console[\s\S]*tab was closed/i);
      } finally {
        await mcpClient.close();
        await cleanup();
      }
    } finally {
      rmSync(grantedExtDir, { recursive: true, force: true });
    }
  });

  it("gives up a tab and a saved site in Chrome when an agent is told to, and reports what Chrome says", async () => {
    const extDir = mkdtempSync(join(tmpdir(), "loopin-fullstack-revoke-"));
    try {
      cpSync(builtExtDir, extDir, { recursive: true });
      const sub = "usr_e2e_revoke";
      const mcpClient = await createMcpClient(workerOrigin, bouncer.signAccessToken(sub, `${BOUNCER_ORIGIN}/mcp`));
      const saved = "*://127.0.0.1/*";
      const required = "*://localhost/*";
      const { ctx, sw, extId, cleanup } = await launchWithSavedSite(extDir, saved, [required]);
      try {
        const call = (name: string, args: Record<string, unknown> = {}) => callMcpTool(mcpClient, name, args);
        const savedSites = () => sw.evaluate(async () => (await chrome.permissions.getAll()).origins ?? []);
        const page = await ctx.newPage();
        const topUrl = `${fixtures.topOrigin}/`;
        await page.goto(topUrl);
        const tabId = await sw.evaluate(
          async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)!.id!, topUrl,
        );
        await signInBrowser(ctx, sw, extId, {
          hosted: true, sub, wsAccessToken: bouncer.signAccessToken(sub, BOUNCER_ORIGIN),
          tab: { tabId, url: topUrl, title: "Cloud Console" },
        });
        await expect.poll(async () => (await call("browser_tabs")).text, { timeout: 15_000 }).toContain("Cloud Console");
        const siteTab = /tab=(\w+)/.exec((await call("browser_tabs")).text)![1]!;
        expect((await call("browser_snapshot")).text).toContain("- Access: saved for 127.0.0.1");

        const other = `${topUrl.replace("127.0.0.1", "localhost")}same`;
        const openedTab = /tab=(\w+)/.exec((await call("browser_open_tab", { url: other })).text)![1]!;
        const unshared = await call("browser_unshare_tab", { tab: openedTab });
        expect(unshared.isError, unshared.text).toBe(false);
        expect(unshared.text).toContain(`Stopped sharing tab=${openedTab}.`);
        expect(unshared.text).toContain(`Tabs still shared: tab=${siteTab}`);
        expect((await savedSites()).sort()).toEqual([saved, required].sort());
        expect(ctx.pages().some((p) => p.url() === other)).toBe(true);

        // Nobody clicks anything here: the background removes the grant by itself, under a waiting command.
        const waiting = call("browser_wait_for", { tab: siteTab, text: "Never shown" });
        const lastCommand = () => sw.evaluate(async (id) => {
          const { loopin_attached_tabs: tabs } = await chrome.storage.local.get("loopin_attached_tabs");
          return (tabs as Array<{ tabId: number; activity?: { lastCommandLabel?: string } }>)
            .find((tab) => tab.tabId === id)?.activity?.lastCommandLabel;
        }, tabId);
        await expect.poll(lastCommand).toContain("Never shown");
        const revoked = await call("browser_revoke_site", { site: "127.0.0.1" });
        expect(revoked.isError, revoked.text).toBe(false);
        expect(revoked.text).toContain("Removed access to 127.0.0.1.");
        expect(revoked.text).toContain(`Saved grants left: ${required}`);
        expect(revoked.text).toContain("Tabs still shared: none");
        const interrupted = await waiting;
        expect(interrupted.isError).toBe(true);
        expect(interrupted.text).toContain("removed access to this tab at the user's request");

        expect(await savedSites()).toEqual([required]);
        await expect(sw.evaluate(
          (id) => chrome.scripting.executeScript({ target: { tabId: id }, func: () => document.title }), tabId,
        )).rejects.toThrow(/Cannot access|must request permission/);
        expect((await call("browser_tabs")).text).toMatch(/No tabs shared[\s\S]*Cloud Console[\s\S]*removed by an agent/);
        const reopened = await call("browser_open_tab", { url: topUrl });
        expect(reopened.text).toContain("Allow this site");

        // Chrome refuses to take this one away, so the command must not claim that it is gone.
        const held = await call("browser_revoke_site", { site: "localhost" });
        expect(held.isError).toBe(true);
        expect(held.text).toContain("still holds a saved grant for localhost");
        expect(await savedSites()).toEqual([required]);
      } finally {
        await mcpClient.close();
        await cleanup();
      }
    } finally {
      rmSync(extDir, { recursive: true, force: true });
    }
  });
});
