#!/usr/bin/env node
/**
 * Stages platform-specific npm packages (`@semistrict/loopin-host-<os>-<arch>`) from built
 * `loopin-host` binaries and writes matching `optionalDependencies` into a staged CLI package.json.
 *
 * Usage:
 *   node apps/desktop/scripts/stage-npm-host-packages.mjs --binaries-dir <dir> --out-dir <dir>
 *
 * Expects `<binaries-dir>/<platform>-<arch>/loopin-host(.exe)` for each target.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const TARGETS = [
  { key: "darwin-arm64", os: "darwin", cpu: "arm64", bin: "loopin-host" },
  { key: "darwin-x64", os: "darwin", cpu: "x64", bin: "loopin-host" },
  { key: "win32-x64", os: "win32", cpu: "x64", bin: "loopin-host.exe" },
  { key: "linux-x64", os: "linux", cpu: "x64", bin: "loopin-host" },
  { key: "linux-arm64", os: "linux", cpu: "arm64", bin: "loopin-host" },
];

const { values } = parseArgs({
  options: {
    "binaries-dir": { type: "string" },
    "out-dir": { type: "string" },
    "update-cli-pkg": { type: "boolean", default: false },
  },
});

if (!values["binaries-dir"] || !values["out-dir"]) {
  console.error("Usage: stage-npm-host-packages.mjs --binaries-dir <dir> --out-dir <dir> [--update-cli-pkg]");
  process.exit(1);
}

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliPkgPath = join(repoRoot, "apps/cli/package.json");
const cliPkg = JSON.parse(readFileSync(cliPkgPath, "utf8"));
const version = cliPkg.version;
const binariesDir = resolve(values["binaries-dir"]);
const outDir = resolve(values["out-dir"]);

const optionalDependencies = {};

for (const target of TARGETS) {
  const srcBin = join(binariesDir, target.key, target.bin);
  if (!existsSync(srcBin)) {
    continue;
  }
  const pkgName = `@semistrict/loopin-host-${target.key}`;
  const pkgDir = join(outDir, target.key);
  const binDir = join(pkgDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const dstBin = join(binDir, target.bin);
  copyFileSync(srcBin, dstBin);
  if (target.os !== "win32") {
    chmodSync(dstBin, 0o755);
  }
  const pkgJson = {
    name: pkgName,
    version,
    description: `Native lightweight webview host for @semistrict/loopin (${target.key})`,
    license: cliPkg.license,
    repository: cliPkg.repository,
    homepage: cliPkg.homepage,
    publishConfig: { access: "public" },
    os: [target.os],
    cpu: [target.cpu],
    files: ["bin"],
  };
  writeFileSync(join(pkgDir, "package.json"), `${JSON.stringify(pkgJson, null, 2)}\n`);
  optionalDependencies[pkgName] = version;
  console.log(`Staged ${pkgName}@${version}`);
}

if (values["update-cli-pkg"] && Object.keys(optionalDependencies).length > 0) {
  cliPkg.optionalDependencies = { ...(cliPkg.optionalDependencies ?? {}), ...optionalDependencies };
  writeFileSync(cliPkgPath, `${JSON.stringify(cliPkg, null, 2)}\n`);
  console.log(`Updated ${cliPkgPath} optionalDependencies`);
}
