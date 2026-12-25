#!/usr/bin/env node
/**
 * Checks packed npm packages as a user on this machine meets them: installs `@semistrict/loopin`
 * from a registry holding only those tarballs, starts `loopin browser` and has an agent work in it.
 *
 * Usage: node apps/cli/scripts/smoke-npm-packages.mjs <tarball-dir>
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const INSTALL_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 45_000;
const COMMAND_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 15_000;

const tarballDir = resolve(process.argv[2] ?? "");
const workDir = mkdtempSync(join(tmpdir(), "loopin-smoke-"));

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { server, port: server.address().port };
}

async function startRegistry() {
  const packages = new Map();
  for (const file of readdirSync(tarballDir).filter((name) => name.endsWith(".tgz"))) {
    // A relative path, because GNU tar takes the colon in `D:\…` for a remote host.
    const manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { cwd: tarballDir }));
    packages.set(manifest.name, { file, manifest, data: readFileSync(join(tarballDir, file)) });
  }
  const { server, port } = await listen((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://registry").pathname).slice(1);
    const tarball = [...packages.values()].find(({ file }) => path === `tarballs/${file}`);
    if (tarball) return res.end(tarball.data);
    const found = packages.get(path);
    if (!found) return res.writeHead(404).end("{}");
    const { manifest, file, data } = found;
    const integrity = `sha512-${createHash("sha512").update(data).digest("base64")}`;
    const dist = { tarball: `http://127.0.0.1:${port}/tarballs/${file}`, integrity };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      name: manifest.name,
      "dist-tags": { latest: manifest.version },
      versions: { [manifest.version]: { ...manifest, dist } },
    }));
  });
  return { server, url: `http://127.0.0.1:${port}/` };
}

/** Not synchronous: the registry answers from this process. */
async function installCli(registryUrl) {
  const npm = spawn(
    "npm",
    ["install", "@semistrict/loopin", "--no-audit", "--no-fund", "--registry", registryUrl, "--cache", join(workDir, "cache")],
    { cwd: workDir, stdio: "inherit", shell: process.platform === "win32", timeout: INSTALL_TIMEOUT_MS },
  );
  const [code] = await once(npm, "exit");
  assert.equal(code, 0, "npm could not install the packed CLI.");
}

/**
 * On Windows the webview's processes outlive the browser for a moment, writing and locking files.
 * `maxRetries` does not help: it never deletes files that appear after its first pass.
 */
async function removeWorkDir() {
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
  for (;;) {
    try {
      return rmSync(workDir, { recursive: true, force: true });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(300);
    }
  }
}

const page = (title) => `<!doctype html><title>${title}</title><h1>${title}</h1>
<button onclick="this.textContent = 'Pressed'">Press me</button>`;

const env = {
  ...process.env,
  LOOPIN_CONFIG_DIR: join(workDir, "config"),
  LOOPIN_LOCAL: "1",
};
// What `npx` runs: a link on macOS and Linux, and on Windows a wrapper that names the script.
const cliPath = join(
  workDir,
  "node_modules",
  process.platform === "win32" ? "@semistrict/loopin/dist/cli.js" : ".bin/loopin",
);

function loopin(...args) {
  return new Promise((done) => {
    execFile(process.execPath, [cliPath, ...args], { cwd: workDir, env, timeout: COMMAND_TIMEOUT_MS }, (error, stdout, stderr) =>
      done({ ok: !error, output: `${stdout}${stderr}` }));
  });
}

async function expectOutput(pattern, ...args) {
  const { output } = await loopin(...args);
  console.log(`$ loopin ${args.join(" ")}\n${output}`);
  assert.match(output, pattern);
  return output;
}

const registry = await startRegistry();
const site = await listen((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(page(req.url === "/second" ? "Second page" : "First page"));
});
const siteUrl = `http://127.0.0.1:${site.port}`;
let browser;
let browserLog = "";

try {
  writeFileSync(join(workDir, "package.json"), '{ "private": true }\n');
  await installCli(registry.url);
  const hostPackage = `loopin-host-${process.platform}-${process.arch}`;
  assert.deepEqual(readdirSync(join(workDir, "node_modules/@semistrict")).toSorted(), ["loopin", hostPackage]);
  const hostFiles = () => readdirSync(join(workDir, "node_modules/@semistrict", hostPackage), { recursive: true }).toSorted();
  const installedFiles = hostFiles();

  // Any free port: a relay the user runs may hold the default one.
  const { server, port } = await listen(() => {});
  await new Promise((done) => server.close(done));
  await expectOutput(/Local mode enabled/, "local", "enable", "--port", String(port));

  browser = spawn(process.execPath, [cliPath, "browser", siteUrl, "--local", "--profile-dir", join(workDir, "profile")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [browser.stdout, browser.stderr]) stream.on("data", (chunk) => { browserLog += chunk; });

  const deadline = Date.now() + START_TIMEOUT_MS;
  let snapshot = await loopin("snapshot");
  while (!snapshot.output.includes("First page")) {
    assert.equal(browser.exitCode, null, "The browser exited while starting.");
    assert.ok(Date.now() < deadline, `The browser did not share its page in time. Last answer:\n${snapshot.output}`);
    await sleep(500);
    snapshot = await loopin("snapshot");
  }
  console.log(snapshot.output);

  const button = /button "Press me" \[ref=(\w+)\]/.exec(snapshot.output)?.[1];
  assert.ok(button, "The snapshot has no button to press.");
  await expectOutput(/Pressed/, "click", button);

  await expectOutput(/Saved image\//, "screenshot", "--out", "page.png");
  assert.ok(statSync(join(workDir, "page.png")).size > 500, "The screenshot is empty.");

  const firstTab = /- Tab: (\S+)/.exec(snapshot.output)[1];
  const opened = await expectOutput(/Opened tab=/, "open", `${siteUrl}/second`);
  const secondTab = /Opened tab=(\w+)/.exec(opened)[1];
  await expectOutput(/TAB_NOT_OWNED/, "close", firstTab);
  await expectOutput(/Closed tab=/, "close", secondTab);
  assert.deepEqual(hostFiles(), installedFiles, "The browser wrote into its installed package.");
  console.log("The packed browser works on this platform.");
} catch (error) {
  console.error(`Browser output:\n${browserLog}`);
  throw error;
} finally {
  if (browser && browser.exitCode === null) {
    const exited = new Promise((done) => browser.once("exit", done));
    browser.kill();
    await Promise.race([exited, sleep(5_000)]);
  }
  await loopin("daemon", "stop");
  await loopin("local", "stop");
  registry.server.close();
  site.server.close();
  await removeWorkDir();
}
