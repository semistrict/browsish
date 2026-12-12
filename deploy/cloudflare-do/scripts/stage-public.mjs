#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const publicDir = resolve(pkgRoot, "public");
const clientDist = resolve(repoRoot, "client/dist");
const kitesurfFonts = resolve(repoRoot, "kitesurf/packages/engine/public/fonts");

mkdirSync(publicDir, { recursive: true });

if (existsSync(clientDist)) {
  cpSync(clientDist, publicDir, { recursive: true, force: true });
  console.log(`[stage-public] copied client/dist -> ${publicDir}`);
} else {
  console.warn(`[stage-public] warning: ${clientDist} missing (run pnpm --dir client build)`);
}

const fontsDst = resolve(publicDir, "fonts");
if (existsSync(kitesurfFonts)) {
  rmSync(fontsDst, { recursive: true, force: true });
  cpSync(kitesurfFonts, fontsDst, { recursive: true, force: true });
  console.log(`[stage-public] copied kitesurf fonts -> ${fontsDst}`);
} else {
  console.warn(`[stage-public] warning: ${kitesurfFonts} missing`);
}
