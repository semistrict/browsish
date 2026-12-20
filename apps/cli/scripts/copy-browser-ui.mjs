import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const cliDir = resolve(import.meta.dirname, "..");
const srcDir = resolve(cliDir, "../desktop/dist");
const dstDir = resolve(cliDir, "dist/browser-ui");

for (const required of ["chrome.html", "popup.html", "page-runtime.js"]) {
  if (!existsSync(resolve(srcDir, required))) {
    throw new Error(
      `Missing ${required} in ${srcDir}. Build @loopin/desktop first (pnpm --filter @loopin/desktop build).`,
    );
  }
}

rmSync(dstDir, { recursive: true, force: true });
mkdirSync(dstDir, { recursive: true });
cpSync(srcDir, dstDir, { recursive: true });
