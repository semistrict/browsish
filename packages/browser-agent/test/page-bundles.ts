/** Builds the browser-side code that the browser tests load into real Chromium pages. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Rollup } from "vite";
import { PAGE_RUNTIME_FILE_NAME, pageRuntimeViteConfig } from "../build/page-runtime-vite";
import type { TabSharingModel } from "../src/platform";

/** `page-runtime.js` exactly as a host of the given sharing model builds it. */
export async function buildPageRuntime(tabSharing: TabSharingModel): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "loopin-runtime-"));
  try {
    await build({
      ...pageRuntimeViteConfig({ outDir, emptyOutDir: true, tabSharing, nativeEvaluation: tabSharing === "everyTab" }),
      configFile: false,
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
