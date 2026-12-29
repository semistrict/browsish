import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { build } from "vite";
import { BOUNCER_ORIGIN, REPO_ROOT, buildExtension, startBackend, startFakeBouncer } from "../support/stack.ts";

const execFileAsync = promisify(execFile);

export interface LoopinBenchEnv {
  cliBin: string;
  cliEnv: Record<string, string>;
  browserPrefix: string;
  /** Reset browser to a single blank shared tab ready for the next task. */
  resetForTask(): Promise<void>;
  /** Run one CLI command directly (for latency microbenchmarks / diagnostics). */
  runCli(...args: string[]): Promise<{ stdout: string; stderr: string; ms: number }>;
  close(): Promise<void>;
}

export async function startLoopinBenchEnv(
  benchOrigin: string,
  options: { allowAllWebOrigins?: boolean } = {},
): Promise<LoopinBenchEnv> {
  const bouncer = await startFakeBouncer();
  const worker = await startBackend(bouncer);
  const workerOrigin = worker.origin;

  const tempRoot = mkdtempSync(join(tmpdir(), "loopin-bench-env-"));
  const extDir = join(tempRoot, "ext");
  const cliDistDir = join(tempRoot, "cli-dist");
  const configDir = join(tempRoot, "config");

  // Build fresh extension & CLI from current workspace source
  await buildExtension(extDir, { backendUrl: workerOrigin, bouncerIssuer: bouncer.issuer });

  // Grant host permission for the local benchmark server origin (and public web if running live suite)
  const manifestPath = join(extDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.host_permissions = options.allowAllWebOrigins
    ? [`${benchOrigin}/*`, "https://*/*", "http://*/*"]
    : [`${benchOrigin}/*`];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const cliRoot = resolve(REPO_ROOT, "apps/cli");
  await build({
    root: cliRoot,
    configFile: join(cliRoot, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir: cliDistDir, emptyOutDir: true },
  });
  const cliBin = join(cliDistDir, "cli.js");

  // Launch headless Chromium with our MV3 extension
  const ctx: BrowserContext = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging"],
  });

  const browser = ctx.browser()!;
  const cdp = await browser.newBrowserCDPSession();
  const { id: extId } = (await cdp.send("Extensions.loadUnpacked", { path: extDir })) as { id: string };
  await cdp.detach();

  const matches = (w: Worker) => new URL(w.url()).host === extId;
  const sw =
    ctx.serviceWorkers().find(matches) ??
    (await ctx.waitForEvent("serviceworker", { predicate: matches, timeout: 15_000 }));

  const sub = "usr_bench_loopin";
  const wsAccessToken = bouncer.signAccessToken(sub, BOUNCER_ORIGIN);

  // Seed config dir for the E2EE CLI
  const { mkdirSync } = await import("node:fs");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      origin: workerOrigin,
      issuer: bouncer.issuer,
      session: {
        token: wsAccessToken,
        refreshAt: Math.floor(Date.now() / 1000) + 7200,
        user: { sub },
      },
    }),
    { mode: 0o600 },
  );

  const cliEnv: Record<string, string> = {
    LOOPIN_CONFIG_DIR: configDir,
    LOOPIN_ORIGIN: workerOrigin,
    BOUNCER_ISSUER: bouncer.issuer,
  };

  async function runCli(...args: string[]): Promise<{ stdout: string; stderr: string; ms: number }> {
    const t0 = performance.now();
    const res = await execFileAsync(process.execPath, [cliBin, ...args], {
      env: { ...process.env, ...cliEnv },
      timeout: 20_000,
    });
    return { stdout: res.stdout, stderr: res.stderr, ms: Math.round(performance.now() - t0) };
  }

  // Open blank page on benchOrigin & sign in extension
  const blankUrl = `${benchOrigin}/blank`;
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(blankUrl, { waitUntil: "domcontentloaded" });
  await page.bringToFront();

  // Trigger real activeTab on the initial page
  const browserCdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = (await browserCdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    })) as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
    const tabTarget = targetInfos.find((t) => t.type === "tab" && t.url === blankUrl);
    if (tabTarget) {
      await browserCdp.send("Extensions.triggerAction", { id: extId, targetId: tabTarget.targetId });
    }
  } finally {
    await browserCdp.detach();
  }

  const tabId = await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0]!.id!;
  });

  await sw.evaluate(
    async ({ subId, accessToken }) => {
      await chrome.storage.local.set({
        loopin_bouncer_session: {
          kind: "device",
          user: {
            sub: subId,
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
            act: null,
          },
          accessToken,
          refreshToken: "bench-refresh-token",
          expiresAt: Date.now() + 7_200_000,
          deviceCert: "eyJhbGciOiJNTC1EU0EtNjUifQ.eyJzdWIiOiJiZW5jaCJ9.c2ln",
          deviceId: `dev_${subId}`,
          deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
          fingerprint: "benc-0000-0000-0000",
        },
      });
    },
    { subId: sub, accessToken: wsAccessToken },
  );

  // Attach initial tab and get pairing token via real popup channel
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "domcontentloaded" });
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "get_state" }));
  await popup.evaluate(
    (tab) => chrome.runtime.sendMessage({ type: "tab_attach", tab }),
    { tabId, url: blankUrl, title: "Bench Ready" },
  );
  let pairToken = "";
  let lastPairResp: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    lastPairResp = await popup.evaluate(() => chrome.runtime.sendMessage({ type: "pair_start" }));
    const token = (lastPairResp as { data?: { activePairing?: { token?: string } } })?.data?.activePairing?.token;
    if (token) {
      pairToken = token;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  await popup.close();
  if (!pairToken) {
    throw new Error(`pair_start never produced a token: ${JSON.stringify(lastPairResp)}`);
  }

  await runCli("pair", pairToken);

  // Verify browser discovery & grab prefix
  let browserPrefix = "";
  for (let i = 0; i < 20; i += 1) {
    const inv = JSON.parse((await runCli("inventory", "--json")).stdout) as {
      browsers: Array<{ ok: boolean; browserPrefix: string }>;
    };
    if (inv.browsers[0]?.ok) {
      browserPrefix = inv.browsers[0].browserPrefix;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!browserPrefix) throw new Error("Loopin browser failed to register in benchmark harness");

  async function resetForTask(): Promise<void> {
    // Keep one clean /blank page, close any other tabs opened during the previous task
    const pages = ctx.pages();
    const keeper = pages[0] ?? (await ctx.newPage());
    for (const p of pages.slice(1)) {
      await p.close().catch(() => {});
    }
    await keeper.goto(blankUrl, { waitUntil: "domcontentloaded" });
    await keeper.bringToFront();
    // Ensure the keeper tab is attached & selected in default CLI session
    const keeperTabId = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return tabs[0]?.id;
    });
    if (typeof keeperTabId === "number") {
      const helper = await ctx.newPage();
      try {
        await helper.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "domcontentloaded" });
        await helper.evaluate(
          (t) => chrome.runtime.sendMessage({ type: "tab_attach", tab: t }),
          { tabId: keeperTabId, url: blankUrl, title: "Bench Ready" },
        );
      } finally {
        await helper.close();
      }
      await runCli("select", "0").catch(() => {});
    }
  }

  return {
    cliBin,
    cliEnv,
    browserPrefix,
    resetForTask,
    runCli,
    async close() {
      await runCli("daemon", "stop").catch(() => {});
      await ctx.close().catch(() => {});
      await worker.dispose().catch(() => {});
      bouncer.close();
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}
