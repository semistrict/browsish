#!/usr/bin/env node
// End-to-end test of the managed Chrome policy a Browsish bundle ships
// (`<bundle>/policies/managed/*.json`, from chromium/policies/): every extension it
// force-installs is there in a fresh profile, enabled, with the id policy names, and
// stays so. It checks, for each force-installed extension:
//   - a fresh profile gets it from its update URL, enabled, installed by policy, pinned
//     when policy pins it;
//   - it cannot be disabled or uninstalled;
//   - its toolbar popup opens and streams over the extension surface connection
//     (`/ws/surface?tab=<id>`) as the client shows it;
//   - after a restart on the same profile it is still installed and enabled.
//
// Needs network access to the extensions' update URLs (the Chrome Web Store).
// Usage: node tests/e2e/test_bundled_policy.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { api, evaluateInTab, startBrowsish, startFixtureServer, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4873" },
    "cdp-port": { type: "string", default: "9343" },
  },
});
assert.ok(opts.bin, "pass --bin");

// The extension every Browsish instance must have, pinned (docs/EXTENSIONS.md).
const LOOPIN_ID = "bckkdkglbcghhkppcpdigcpgjccdggig";

// BVS envelope message types (docs/PROTOCOL.md).
const HELLO_ACK = 0x01;
const DEFINE_DISPLAY_LIST = 0x04;
const SCENE_FRAME = 0x06;

/** The extensions the bundle's managed policy force-installs, with their settings. */
async function forceInstalled(bin) {
  const dir = path.join(path.dirname(await fs.realpath(bin)), "policies", "managed");
  const found = [];
  for (const file of (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort()) {
    const policy = JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
    for (const [id, settings] of Object.entries(policy.ExtensionSettings ?? {})) {
      if (settings.installation_mode === "force_installed") found.push({ id, ...settings });
    }
  }
  return found;
}

/** Waits for the message types `wanted` on surface `tabId`'s viewer connection. */
async function surfaceStreams(base, tabId, wanted) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/surface?tab=${tabId}`);
  ws.binaryType = "arraybuffer";
  const seen = new Set();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`surface ${tabId} sent types ${[...seen]}, wanted ${wanted}`)),
        15_000,
      );
      ws.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data);
        assert.equal(bytes[0] | (bytes[1] << 8), 0x4256, "BVS envelope magic");
        seen.add(bytes[3]);
        if (wanted.every((t) => seen.has(t))) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        reject(new Error(`surface ${tabId} closed (${ev.code} ${ev.reason})`));
      };
    });
  } finally {
    ws.onclose = null;
    ws.close();
  }
}

async function expectRefused(base, route, method) {
  const res = await fetch(`${base}${route}`, { method });
  const body = await res.json();
  assert.ok(!res.ok, `${method} ${route} should be refused, got ${JSON.stringify(body)}`);
  return body.error;
}

const expected = await forceInstalled(opts.bin);
const loopin = expected.find((e) => e.id === LOOPIN_ID);
assert.ok(loopin, `the bundle's policy force-installs loopin (${LOOPIN_ID})`);
assert.equal(loopin.toolbar_pin, "force_pinned", "the bundle's policy pins loopin");
const profile = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-policy-e2e-profile-"));
const fixtureServer = await startFixtureServer();
const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;
const launch = () => startBrowsish({ bin: opts.bin, port: opts.port, cdpPort: opts["cdp-port"], profile });

let browsish = await launch();
let failed = false;
try {
  await api(browsish.base, "/api/tabs", { method: "POST", body: { url: fixtureUrl } });
  const pageTab = await waitFor("page tab on the fixture", async () =>
    (await api(browsish.base, "/api/tabs")).tabs.find((t) => t.kind === "tab" && t.url.startsWith(fixtureUrl)),
  );

  for (const want of expected) {
    console.log(`1. ${want.id}: a fresh profile has it, enabled, installed by policy`);
    const ext = await waitFor(
      `${want.id} installed from ${want.update_url}`,
      async () => (await api(browsish.base, "/api/extensions")).extensions.find((e) => e.id === want.id),
      90_000,
    );
    console.log(`   ${ext.name} ${ext.version}`);
    assert.equal(ext.enabled, true, "enabled");
    assert.equal(ext.location, "policy", "installed by policy");
    if (want.toolbar_pin === "force_pinned") assert.equal(ext.action?.pinned, true, "pinned");

    console.log("2. It cannot be disabled or uninstalled");
    console.log(`   disable: ${await expectRefused(browsish.base, `/api/extensions/${want.id}/disable`, "POST")}`);
    console.log(`   uninstall: ${await expectRefused(browsish.base, `/api/extensions/${want.id}`, "DELETE")}`);
    const after = await api(browsish.base, `/api/extensions/${want.id}`);
    assert.equal(after.extension.enabled, true, "still enabled");

    if (ext.action?.popup_url) {
      console.log("3. Its toolbar popup opens and streams over the extension surface connection");
      const click = await api(browsish.base, `/api/extensions/${want.id}/action`, {
        method: "POST",
        body: { tab_id: pageTab.tab_id },
      });
      assert.equal(click.result, "popup");
      const popup = (await api(browsish.base, "/api/tabs")).tabs.find((t) => t.tab_id === click.popup_tab_id);
      assert.equal(popup?.kind, "extension_popup");
      assert.equal(popup.extension_id, want.id);
      const loaded = await waitFor("popup document loaded", () =>
        evaluateInTab(browsish.base, popup.tab_id, "document.readyState === 'complete' && location.href"),
      );
      assert.equal(loaded, ext.action.popup_url);
      await surfaceStreams(browsish.base, popup.tab_id, [HELLO_ACK, DEFINE_DISPLAY_LIST, SCENE_FRAME]);
      await api(browsish.base, "/api/extensions/popup/close", { method: "POST" });
      await waitFor("popup closed", async () =>
        !(await api(browsish.base, "/api/tabs")).tabs.some((t) => t.tab_id === popup.tab_id),
      );
    }
  }

  console.log("4. After a restart on the same profile they are still installed and enabled");
  await browsish.stop();
  browsish = await launch();
  for (const want of expected) {
    const ext = await waitFor(`${want.id} after restart`, async () =>
      (await api(browsish.base, "/api/extensions")).extensions.find((e) => e.id === want.id && e.enabled),
      30_000,
    );
    assert.equal(ext.location, "policy");
  }

  console.log("PASS bundled policy e2e");
} catch (err) {
  failed = true;
  console.error("FAIL", err);
} finally {
  await browsish.stop();
  fixtureServer.close();
  await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
