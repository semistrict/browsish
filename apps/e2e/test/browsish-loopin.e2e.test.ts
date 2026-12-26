/**
 * The Loopin built into Browsish, end to end: the container bridge's `callLoopin` turns on the
 * real embedded extension in Chromium and signs it in, and a hosted MCP client then uses a tab.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentStateSnapshot } from "@loopin/browser-agent";
import type { LoopinHostUpdate } from "../../extension/src/browsish-host";
import type { LoopinReading } from "@browsish/control-plane/loopin_panel";
// @ts-expect-error The container bridge is plain JavaScript.
import { callLoopin } from "../../../deploy/cloudflare/container/mcp/loopin.mjs";
import {
  BOUNCER_ORIGIN,
  buildExtension,
  callMcpTool,
  createMcpClient,
  startBackend,
  startFakeBouncer,
  type FakeBouncerServer,
} from "../support/stack";

const SUB = "usr_browsish_owner";
const BROWSISH_TAB_ID = 41;

let bouncer: FakeBouncerServer;
let backend: Awaited<ReturnType<typeof startBackend>>;
let site: Server;
let dir: string;
let ctx: BrowserContext;
let page: Page;
let loopin: (change?: LoopinHostUpdate) => Promise<LoopinReading & { state: AgentStateSnapshot }>;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

beforeAll(async () => {
  bouncer = await startFakeBouncer();
  backend = await startBackend(bouncer);
  dir = mkdtempSync(join(tmpdir(), "browsish-loopin-"));
  const extension = join(dir, "ext");
  await buildExtension(extension, { backendUrl: backend.origin, bouncerIssuer: bouncer.issuer, flavor: "browsish" });
  site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>Orders</title><button>Refund order</button>");
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));

  const cdpPort = await freePort();
  ctx = await chromium.launchPersistentContext(join(dir, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--load-extension=${extension}`, `--remote-debugging-port=${cdpPort}`],
  });
  page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
  const cdp = await ctx.newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");

  const deps = {
    config: { cdpEndpoint: `http://127.0.0.1:${cdpPort}` },
    // Browsish's own list of tabs, with the DevTools target each one is.
    browsishFetch: async (path: string) => {
      if (path !== "/api/tabs") throw new Error(`Unexpected call to ${path}`);
      return { tabs: [{ tab_id: BROWSISH_TAB_ID, devtools_id: targetInfo.targetId }] };
    },
  };
  loopin = (change) => callLoopin(deps, change);
  if (ctx.serviceWorkers().length === 0) await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
}, 60_000);

afterAll(async () => {
  await ctx?.close();
  await backend?.dispose();
  bouncer?.close();
  site?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("the Loopin built into Browsish", () => {
  it("stays off until turned on, then serves hosted MCP with the session it is given", async () => {
    expect(await loopin()).toMatchObject({ enabled: false, state: { session: null, attachedTabs: [] } });

    const accessToken = bouncer.signAccessToken(SUB, BOUNCER_ORIGIN);
    await loopin({ enabled: true });
    await loopin({ session: { accessToken, expiresAt: Date.now() + 3_600_000 } });
    await expect.poll(async () => (await loopin()).state.wsStatus, { timeout: 15_000 }).toBe("connected");
    await expect.poll(async () => (await loopin()).state.browserPrefix).toMatch(/^\w$/);

    const reading = await loopin();
    expect(reading).toMatchObject({ enabled: true, state: { browserName: "Browsish", e2eeOnly: false } });
    expect(JSON.stringify(reading)).not.toContain(accessToken);
    // The panel finds the tab Browsish shows among those Loopin shares.
    const shown = reading.tabs.find((t) => t.tabId === BROWSISH_TAB_ID);
    expect(reading.state.attachedTabs.find((t) => t.tabId === shown?.loopinTabId)?.url).toBe(page.url());

    const mcp = await createMcpClient(backend.origin, bouncer.signAccessToken(SUB, `${BOUNCER_ORIGIN}/mcp`));
    try {
      const snapshot = await callMcpTool(mcp, "browser_snapshot", { tab: page.url() });
      expect(snapshot.isError, snapshot.text).toBe(false);
      expect(snapshot.text).toContain("Refund order");

      await loopin({ enabled: false });
      expect(await loopin()).toMatchObject({ enabled: false, state: { session: null, attachedTabs: [] } });
      expect((await callMcpTool(mcp, "browser_snapshot", { tab: page.url() })).isError).toBe(true);
    } finally {
      await mcp.close();
    }
  });
});
