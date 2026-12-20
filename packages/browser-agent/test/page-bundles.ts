/** Builds the browser-side code that the browser tests load into real Chromium pages. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Rollup } from "vite";
import { PAGE_RUNTIME_FILE_NAME } from "../build/page-runtime-vite";
import type { TabSharingModel } from "../src/platform";

/** `page-runtime.js` exactly as a host of the given sharing model builds it. */
export async function buildPageRuntime(tabSharing: TabSharingModel): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "loopin-runtime-"));
  try {
    // Use each shipping config so the tests catch a missing host-specific build option.
    const host = tabSharing === "everyTab" ? "desktop" : "extension";
    await build({
      configFile: join(import.meta.dirname, "../../../apps", host, "vite.page-runtime.config.ts"),
      build: { outDir, emptyOutDir: true },
      logLevel: "silent",
    });
    return readFileSync(join(outDir, PAGE_RUNTIME_FILE_NAME), "utf8");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** A source module as a script that exposes its exports as `window[globalName]`. */
export async function buildPageScript(entry: string, globalName: string): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    publicDir: false,
    build: {
      write: false,
      minify: false,
      lib: { entry, name: globalName, formats: ["iife"], fileName: () => "bundle.js" },
    },
  });
  const { output } = (Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput;
  return output[0].code;
}
