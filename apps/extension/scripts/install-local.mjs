#!/usr/bin/env node
// Copies the built extension to one fixed directory outside every checkout, so a browser that
// loads it unpacked depends on no worktree. Run it from any worktree to update that copy.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const distDir = resolve(import.meta.dirname, "../dist");
const installDir = join(homedir(), ".loopin", "extension");
const stagingDir = `${installDir}.new`;

const { version } = JSON.parse(readFileSync(join(distDir, "manifest.json"), "utf8"));
const firstInstall = !existsSync(installDir);

// Copy beside the target, then swap: a failed copy leaves the installed build as it was, and no
// file of the previous build (hashed asset names change) survives into the new one.
mkdirSync(dirname(installDir), { recursive: true });
rmSync(stagingDir, { recursive: true, force: true });
cpSync(distDir, stagingDir, { recursive: true });
rmSync(installDir, { recursive: true, force: true });
renameSync(stagingDir, installDir);

console.log(`loopin ${version} installed at ${installDir}`);
console.log(
  firstInstall
    ? "Load it once at chrome://extensions (Developer mode, Load unpacked)."
    : "Reload loopin at chrome://extensions to run it.",
);
