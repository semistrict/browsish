import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { mintLinkToken } from "@browsish/control-plane/capability_link";
import { signRecordingDownloadToken } from "@browsish/control-plane/auth";
import { MemoryObjectStore } from "@browsish/control-plane/object_store";
import { loadGcpConfig } from "../src/config.ts";
import { MemoryControlPlaneStore } from "../src/db/memory_store.ts";
import { POSTGRES_SCHEMA_SQL } from "../src/db/schema.ts";
import { createGcpServer } from "../src/server.ts";
import { createVmAgentHandler } from "../vm/browsish-vm-agent.mjs";

/**
 * Starts a fake GCE browser VM hosting:
 * - Mock `browsish-chrome` HTTP + WebSocket server on dynamic port (patched via BROWSISH_PORT? no,
 *   we test HTTP + WS by starting an actual server on 127.0.0.1:4747 if free or routing via fake agent).
 */
async function startMockBrowserAndAgent(agentToken) {
  const receivedWsFrames = [];
  let activityResponse = { active_clients: 0, last_activity_ms: Date.now(), last_input_ms: Date.now() };

  const browserServer = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === "/api/tabs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          boot_id: "0123456789abcdef",
          active_tab_id: 1,
          tabs: [{ tab_id: 1, title: "Example", url: "https://example.com", site: "example.com" }],
        }),
      );
      return;
    }
    if (req.url === "/api/activity") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(activityResponse));
      return;
    }
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head></head><body><div id='app'>browsish</div></body></html>");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const wss = new WebSocketServer({ noServer: true });
  browserServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => {
        receivedWsFrames.push({ bytes: new Uint8Array(data), isBinary });
        ws.send(data, { binary: isBinary });
      });
    });
  });

  await new Promise((resolve) => browserServer.listen(4747, "127.0.0.1", resolve));

  let running = false;
  const agentHandler = createVmAgentHandler({
    token: agentToken,
    defaultImage: "test-chrome:v1",
    runCommand: async (cmd, args) => {
      if (cmd === "docker" && args[0] === "inspect") {
        return { exitCode: running ? 0 : 1, stdout: running ? "true\n" : "", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "image") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "run") {
        running = true;
        return { exitCode: 0, stdout: "mock-cid\n", stderr: "" };
      }
      if (cmd === "docker" && (args[0] === "stop" || args[0] === "rm")) {
        running = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "2048\n", stderr: "" };
    },
  });
  const agentServer = http.createServer((req, res) => void agentHandler(req, res));
  await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));
  const agentPort = agentServer.address().port;

  return {
    agentPort,
    receivedWsFrames,
    setActivity(a) {
      activityResponse = a;
    },
    async close() {
      wss.close();
      await new Promise((r) => browserServer.close(r));
      await new Promise((r) => agentServer.close(r));
    },
  };
}

test("PostgreSQL schema defines all required tables and indexes", () => {
  for (const table of [
    "user_instances",
    "user_kv",
    "user_recordings",
    "browser_usage_leases",
    "short_links",
    "device_grants",
    "device_grant_tokens",
    "device_access_tokens",
    "instance_state",
    "push_subscriptions",
    "gce_vms",
    "rate_limits",
  ]) {
    assert.match(POSTGRES_SCHEMA_SQL, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
});

test("Cloud Run control plane E2E: capability links, agent guide, VM boot, HTML snippet injection, WS proxy, Range downloads, and idle sleep", async () => {
  const sharedSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const agentToken = "test-vm-agent-token";
  const cronSecret = "test-cron-secret";

  const mock = await startMockBrowserAndAgent(agentToken);
  const store = new MemoryControlPlaneStore();
  const bucket = new MemoryObjectStore();
  const deletedVms = [];

  const compute = {
    async createInstance(params) {
      return {
        name: params.name,
        zone: params.zone,
        status: "RUNNING",
        internalIp: "127.0.0.1",
        externalIp: null,
        labels: params.labels,
      };
    },
    async getInstance(_zone, name) {
      return {
        name,
        zone: "us-central1-a",
        status: "RUNNING",
        internalIp: "127.0.0.1",
        externalIp: null,
        labels: { "browsish-managed": "true" },
      };
    },
    async listManagedInstances() {
      return (await store.listVms()).map((v) => ({
        name: v.vmName,
        zone: v.zone,
        status: "RUNNING",
        internalIp: v.internalIp,
        externalIp: null,
        labels: { "browsish-managed": "true" },
      }));
    },
    async deleteInstance(_zone, name) {
      deletedVms.push(name);
    },
  };

  const config = loadGcpConfig({
    GCP_PROJECT: "demo-gcp",
    GCP_REGION: "us-central1",
    GCP_ZONE: "us-central1-a",
    SHARED_SECRET: sharedSecret,
    VM_AGENT_TOKEN: agentToken,
    VM_AGENT_PORT: String(mock.agentPort),
    CRON_SECRET: cronSecret,
    BROWSISH_CHROME_IMAGE: "test-chrome:v1",
    WARM_POOL_SIZE: "0",
    RECONCILE_INTERVAL_MS: "0",
    PRIVACY_OPERATOR: "Test Operator",
    PRIVACY_EMAIL: "privacy@example.com",
  });

  const handle = createGcpServer({ config, store, bucket, compute });
  await new Promise((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const { port } = handle.server.address();
  const origin = `http://127.0.0.1:${port}`;

  try {
    // 1. /healthz and /privacy
    const hz = await fetch(`${origin}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true, platform: "gcp" });

    const priv = await fetch(`${origin}/privacy`);
    assert.equal(priv.status, 200);
    assert.match(await priv.text(), /Test Operator/);

    // 2. Mint capability link and open as non-browser agent -> gets Agent Guide + credentials
    const instanceId = "u-aabbccddee-browser";
    const rwToken = await mintLinkToken(sharedSecret, {
      instanceId,
      mode: "rw",
      startUrl: null,
      tab: null,
      site: null,
    });
    const guideRes = await fetch(`${origin}/i/${rwToken}/`);
    assert.equal(guideRes.status, 200);
    const guideText = await guideRes.text();
    assert.match(guideText, /BROWSISH_GRANT=/);
    assert.match(guideText, /BROWSISH_ACCESS=/);
    const accessMatch = /BROWSISH_ACCESS=([A-Za-z0-9]+)/.exec(guideText);
    const grantMatch = /BROWSISH_GRANT=([A-Za-z0-9]+)/.exec(guideText);
    assert.ok(accessMatch && grantMatch);
    const accessToken = accessMatch[1];
    const deviceGrant = grantMatch[1];

    // 3. Rotate device grant at /token
    const rotRes = await fetch(`${origin}/i/${rwToken}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: deviceGrant }),
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.ok(rotJson.access_token);
    assert.ok(rotJson.refresh_token);
    assert.notEqual(rotJson.refresh_token, deviceGrant);

    // 3b. Browser navigation while asleep serves the booting page with trailing-slash basePath
    const { status: bootPageStatus, body: bootPageHtml } = await new Promise((resolve, reject) => {
      http
        .get(
          `${origin}/i/${rwToken}/?access_token=${accessToken}`,
          { headers: { "Sec-Fetch-Mode": "navigate" } },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        )
        .on("error", reject);
    });
    assert.equal(bootPageStatus, 200);
    assert.ok(
      bootPageHtml.includes(`"basePath":"/i/${rwToken}/"`),
      "booting page basePath must end with trailing slash so _browsish/boot resolves cleanly",
    );

    // 4. Boot the GCE browser VM via /_browsish/boot
    const bootRes = await fetch(`${origin}/i/${rwToken}/_browsish/boot?access_token=${accessToken}`, {
      method: "POST",
    });
    assert.equal(bootRes.status, 200);
    const bootStatus = await bootRes.json();
    assert.equal(bootStatus.running, true);
    assert.equal(bootStatus.ready, true);
    assert.ok(bootStatus.vmName);

    // 5. Fetch browser HTML as a browser navigation (via node:http so Sec-Fetch-Mode isn't stripped by undici)
    const { status: htmlStatus, body: html } = await new Promise((resolve, reject) => {
      http
        .get(
          `${origin}/i/${rwToken}/?access_token=${accessToken}`,
          { headers: { "Sec-Fetch-Mode": "navigate" } },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        )
        .on("error", reject);
    });
    assert.equal(htmlStatus, 200);
    assert.match(html, /browsish/);
    assert.match(html, /ownsBrowserControls/);
    assert.ok(html.indexOf("ownsBrowserControls") < html.indexOf("</head>"), "client shim must inject inside <head>");
    assert.ok(html.includes(`"basePath":"/i/${rwToken}/"`), "client shim basePath must end with trailing slash");
    assert.ok(
      html.includes(`"shareLinksPath":"/i/${rwToken}/_browsish/share-links"`),
      "shareLinksPath must not contain double slash",
    );

    // 6. WebSocket proxy forwards frames for RW viewer, then closes with 4011 on sleep
    const ws = new WebSocket(`ws://127.0.0.1:${port}/i/${rwToken}/ws?access_token=${accessToken}`);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const echoed = new Promise((resolve) => ws.once("message", (d) => resolve(new Uint8Array(d))));
    // Send a BVS ClientHello frame ("VB", ver=1, type=0x80)
    const hello = new Uint8Array([0x56, 0x42, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    ws.send(hello);
    const got = await echoed;
    assert.deepEqual([...got], [...hello]);

    const closedPromise = new Promise((resolve) =>
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );

    // 7. Signed download with HTTP Range against GCS ObjectStore
    await bucket.put("recordings/demo/test.mp4", new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), {
      httpMetadata: { contentType: "video/mp4" },
    });
    const dlToken = await signRecordingDownloadToken(sharedSecret, {
      recordingId: "test",
      r2Key: "recordings/demo/test.mp4",
      contentType: "video/mp4",
      filename: "test.mp4",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const rangeRes = await fetch(`${origin}/api/recordings/download/${dlToken}`, {
      headers: { Range: "bytes=2-5" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), "bytes 2-5/10");
    assert.deepEqual([...new Uint8Array(await rangeRes.arrayBuffer())], [2, 3, 4, 5]);

    // 8. Cron reconcile endpoint auth check + idle sleep sweep
    const unauthCron = await fetch(`${origin}/internal/cron/reconcile`, { method: "POST" });
    assert.equal(unauthCron.status, 401);

    // Simulate 20 minutes of inactivity with 0 clients -> idle_policy sleeps the VM
    const oldMs = Date.now() - 20 * 60_000;
    mock.setActivity({ active_clients: 0, last_activity_ms: oldMs, last_input_ms: oldMs });
    await store.setInstanceState(instanceId, "last_activity_ms", String(oldMs));
    await store.setInstanceState(instanceId, "last_input_ms", String(oldMs));

    const cronRes = await fetch(`${origin}/internal/cron/reconcile`, {
      method: "POST",
      headers: { "X-Browsish-Cron-Secret": cronSecret },
    });
    assert.equal(cronRes.status, 200);
    const cronBody = await cronRes.json();
    assert.equal(cronBody.slept.length, 1);
    assert.equal(cronBody.slept[0].instanceId, instanceId);

    const closed = await closedPromise;
    assert.equal(closed.code, 4011);
    assert.equal(closed.reason, "browsish:asleep");
    assert.ok(deletedVms.includes(bootStatus.vmName));
  } finally {
    await handle.close();
    await mock.close();
  }
});
