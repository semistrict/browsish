import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const PLATFORM_PACKAGES: Record<string, string> = {
  "darwin-arm64": "@semistrict/loopin-host-darwin-arm64",
  "darwin-x64": "@semistrict/loopin-host-darwin-x64",
  "win32-x64": "@semistrict/loopin-host-win32-x64",
  "linux-x64": "@semistrict/loopin-host-linux-x64",
  "linux-arm64": "@semistrict/loopin-host-linux-arm64",
};

export function hostBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "loopin-host.exe" : "loopin-host";
}

export function hostPlatformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  return PLATFORM_PACKAGES[`${platform}-${arch}`] ?? null;
}

function walkAncestors(startDir: string): string[] {
  const dirs: string[] = [];
  let current = resolve(startDir);
  while (true) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

/**
 * Locates the native `loopin-host` binary:
 * 1. `LOOPIN_HOST_BIN` env override
 * 2. Platform npm optionalDependency (`@semistrict/loopin-host-<platform>-<arch>`)
 * 3. Source checkout Cargo target (`target/release/` or `target/debug/`)
 */
export function resolveHostBinary(
  fromDir: string = import.meta.dirname,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.LOOPIN_HOST_BIN?.trim()) {
    const explicit = resolve(env.LOOPIN_HOST_BIN.trim());
    if (existsSync(explicit)) return explicit;
    throw new Error(`LOOPIN_HOST_BIN does not exist: ${explicit}`);
  }

  const binName = hostBinaryName();
  const pkgName = hostPlatformPackageName();
  if (pkgName) {
    try {
      const req = createRequire(join(fromDir, "package.json"));
      const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
      const candidate = join(dirname(pkgJsonPath), "bin", binName);
      if (existsSync(candidate)) return candidate;
    } catch {
      // Package not installed (e.g. running from source checkout).
    }
  }

  for (const root of [...walkAncestors(fromDir), ...walkAncestors(process.cwd())]) {
    for (const profile of ["release", "debug"]) {
      const candidate = join(root, "target", profile, binName);
      if (existsSync(candidate)) return candidate;
    }
  }

  const hint = pkgName
    ? `Expected optional package ${pkgName} (install via npm/npx) or build from source with: cargo build --release -p loopin-host`
    : `Unsupported platform ${process.platform}-${process.arch}. Build from source with: cargo build --release -p loopin-host`;
  throw new Error(`Could not find native ${binName} binary.\n${hint}`);
}

/**
 * Locates the built browser UI directory (`chrome.html`, `popup.html`, `page-runtime.js`):
 * 1. `LOOPIN_BROWSER_UI_DIR` env override
 * 2. Bundled alongside the CLI (`dist/browser-ui`)
 * 3. Source checkout (`apps/desktop/dist`)
 */
export function resolveUiDir(
  fromDir: string = import.meta.dirname,
  env: Record<string, string | undefined> = process.env,
): string {
  const hasAssets = (dir: string): boolean =>
    existsSync(join(dir, "chrome.html")) &&
    existsSync(join(dir, "popup.html")) &&
    existsSync(join(dir, "page-runtime.js"));

  if (env.LOOPIN_BROWSER_UI_DIR?.trim()) {
    const explicit = resolve(env.LOOPIN_BROWSER_UI_DIR.trim());
    if (hasAssets(explicit)) return explicit;
    throw new Error(`LOOPIN_BROWSER_UI_DIR is missing chrome.html/popup.html/page-runtime.js: ${explicit}`);
  }

  const localBundled = join(fromDir, "browser-ui");
  if (hasAssets(localBundled)) return localBundled;

  for (const root of [...walkAncestors(fromDir), ...walkAncestors(process.cwd())]) {
    for (const rel of ["browser-ui", join("apps", "desktop", "dist"), join("apps", "cli", "dist", "browser-ui")]) {
      const candidate = join(root, rel);
      if (hasAssets(candidate)) return candidate;
    }
  }

  throw new Error(
    "Could not find Loopin browser UI assets (chrome.html, popup.html, page-runtime.js). Build with: pnpm --filter @loopin/desktop build",
  );
}
