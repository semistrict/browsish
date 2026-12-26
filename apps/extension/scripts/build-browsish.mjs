import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(__dirname, "..");

/**
 * Produces the MV3 manifest for the embedded Browsish flavor of the Loopin extension without
 * mutating the Chrome Web Store manifest (`public/manifest.json`).
 *
 * Inside Browsish's cloud Chromium container, every tab is permanently accessible without
 * per-tab `activeTab` grants. The extension has no pages of its own: the Browsish client draws
 * its panel and signs it in (`src/browsish-host.ts`), for which `debugger` maps tabs to the
 * DevTools targets Browsish knows them by.
 */
export function transformBrowsishManifest(baseManifest) {
  const next = structuredClone(baseManifest);
  next.name = "loopin (Browsish)";
  next.description =
    "Built-in Loopin browser agent for Browsish. Turned on from Browsish, it shares every tab with your agents.";
  next.permissions = ["alarms", "tabs", "scripting", "storage", "offscreen", "debugger"];
  next.host_permissions = ["*://*/*"];
  delete next.optional_host_permissions;
  delete next.externally_connectable;
  if (next.action && typeof next.action === "object") {
    next.action.default_title = "loopin";
    delete next.action.default_popup;
  }
  return next;
}

export function buildBrowsishExtension() {
  const outDir = resolve(extDir, process.env.LOOPIN_EXT_OUT_DIR || "dist-browsish");
  const env = {
    ...process.env,
    VITE_LOOPIN_EMBEDDED_BROWSISH: "1",
    LOOPIN_EXT_OUT_DIR: outDir,
    LOOPIN_EXT_TAB_SHARING: "everyTab",
  };
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(pnpmCmd, ["exec", "vite", "build"], { cwd: extDir, env, stdio: "inherit" });
  execFileSync(pnpmCmd, ["exec", "vite", "build", "--config", "vite.page-runtime.config.ts"], {
    cwd: extDir,
    env,
    stdio: "inherit",
  });

  const manifestPath = resolve(outDir, "manifest.json");
  const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const browsishManifest = transformBrowsishManifest(baseManifest);
  writeFileSync(manifestPath, `${JSON.stringify(browsishManifest, null, 2)}\n`, "utf8");
  return manifestPath;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  buildBrowsishExtension();
}
