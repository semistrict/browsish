/** Builds the extension and loads it into headless Chromium, for the end-to-end tests. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { build } from "vite";

/** Builds the extension into a new directory, which the caller removes. */
export async function buildExtension(): Promise<string> {
  const root = resolve(import.meta.dirname, "../..");
  const outDir = mkdtempSync(join(tmpdir(), "loopin-ext-e2e-build-"));
  for (const config of ["vite.config.ts", "vite.page-runtime.config.ts"]) {
    await build({
      root,
      configFile: join(root, config),
      logLevel: "silent",
      build: { outDir, emptyOutDir: config === "vite.config.ts", sourcemap: false },
    });
  }
  return outDir;
}

/** Gives a built extension the access Chrome grants once the user allows `origins` for good. */
export function grantOrigins(extPath: string, origins: readonly string[]): void {
  const manifestPath = join(extPath, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.host_permissions = origins.map((origin) => `${origin}/*`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

export async function launchExtension(extPath: string): Promise<{
  ctx: BrowserContext;
  sw: Worker;
  extId: string;
  cleanup: () => Promise<void>;
}> {
  const userDataDir = mkdtempSync(join(tmpdir(), "loopin-ext-profile-"));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`,
      "--enable-unsafe-extension-debugging",
      "--no-sandbox",
    ],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
  const extId = new URL(sw.url()).host;
  return {
    ctx,
    sw,
    extId,
    async cleanup() {
      await ctx.close();
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

export async function triggerRealActiveTab(ctx: BrowserContext, extId: string, pageUrl: string): Promise<void> {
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
