#!/usr/bin/env node
/**
 * Packs everything `npx @semistrict/loopin` needs: the CLI and one `@semistrict/loopin-host-<os>-<arch>`
 * package per platform with the native browser host. The CLI lists the hosts as optional
 * dependencies of its own version, so npm installs only the one that runs on the user's machine.
 *
 * `apps/cli` itself is private: published directly, it would lack the hosts and
 * `loopin browser` would fail.
 *
 * Usage: node apps/cli/scripts/stage-npm-packages.mjs --binaries-dir <dir> --out-dir <dir>
 *
 * Expects a built CLI (`apps/cli/dist`) and `<binaries-dir>/<os>-<arch>/loopin-host[.exe]` for
 * every target. Writes one tarball per package to `<out-dir>`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const TARGETS = [
  { os: "darwin", cpu: "arm64" },
  { os: "darwin", cpu: "x64" },
  { os: "win32", cpu: "x64" },
  { os: "linux", cpu: "x64" },
  { os: "linux", cpu: "arm64" },
];

const { values } = parseArgs({
  options: { "binaries-dir": { type: "string" }, "out-dir": { type: "string" } },
});
if (!values["binaries-dir"] || !values["out-dir"]) {
  console.error("Usage: stage-npm-packages.mjs --binaries-dir <dir> --out-dir <dir>");
  process.exit(1);
}

const cliDir = resolve(import.meta.dirname, "..");
const license = resolve(cliDir, "../../LICENSE");
const binariesDir = resolve(values["binaries-dir"]);
const outDir = resolve(values["out-dir"]);
const { private: _private, scripts: _scripts, devDependencies: _dev, ...cliPkg } = JSON.parse(
  readFileSync(join(cliDir, "package.json"), "utf8"),
);

const binaryOf = ({ os, cpu }) => join(binariesDir, `${os}-${cpu}`, os === "win32" ? "loopin-host.exe" : "loopin-host");
const missing = [...TARGETS.map(binaryOf), join(cliDir, "dist/cli.js"), join(cliDir, "dist/browser-ui/chrome.html")]
  .filter((path) => !existsSync(path));
if (missing.length > 0) {
  console.error(`Cannot pack an incomplete release. Missing:\n${missing.map((path) => `  ${path}`).join("\n")}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const stagingDir = mkdtempSync(join(tmpdir(), "loopin-npm-"));

/** Packs a package whose `contents` map paths in it to their sources. */
function pack(name, manifest, contents) {
  const dir = join(stagingDir, name);
  mkdirSync(dir);
  for (const [path, source] of Object.entries({ ...contents, LICENSE: license })) {
    cpSync(source, join(dir, path), { recursive: true });
  }
  // CI artifacts do not keep the executable bit.
  for (const path of Object.keys(contents)) {
    if (path.startsWith("bin/")) chmodSync(join(dir, path), 0o755);
  }
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  execFileSync("npm", ["pack", "--silent", "--pack-destination", outDir], { cwd: dir, stdio: "inherit" });
}

try {
  const { version, license: licenseId, repository, homepage, publishConfig } = cliPkg;
  const optionalDependencies = {};
  for (const target of TARGETS) {
    const key = `${target.os}-${target.cpu}`;
    const name = `@semistrict/loopin-host-${key}`;
    const binary = target.os === "win32" ? "bin/loopin-host.exe" : "bin/loopin-host";
    pack(key, {
      name,
      version,
      description: `Native webview host for @semistrict/loopin (${key})`,
      license: licenseId,
      repository,
      homepage,
      publishConfig,
      os: [target.os],
      cpu: [target.cpu],
      files: ["bin"],
    }, { [binary]: binaryOf(target) });
    optionalDependencies[name] = version;
  }
  pack("cli", { ...cliPkg, optionalDependencies }, { dist: join(cliDir, "dist") });
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
