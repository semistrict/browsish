import assert from "node:assert/strict";
import { signRecordingDownloadToken, verifyRecordingDownloadToken } from "./src/auth.ts";
import {
  BouncerClient,
  BouncerError,
  base64UrlEncode,
  createBouncerClientCache,
  generateOriginKeyPair,
} from "@bouncer/client";
import { resolveBouncerConfig } from "./src/bouncer.ts";
import {
  ALL_MCP_TOOLS,
  BROWSISH_INSTANCE_TOOLS,
  handleMcpHttpRequest,
} from "./src/mcp.ts";
import {
  CONTAINER_MCP_TOOLS,
  CONTAINER_TOOL_NAMES,
} from "./src/container_tools.ts";
import {
  FakeBouncer,
  generateMlDsa65KeyPair,
  signMlDsa65Jwt,
} from "./test-support/fake-bouncer.mjs";

const { seed: ORIGIN_SEED } = await generateOriginKeyPair();

// 1. Protected Resource Metadata (RFC 9728) for /mcp, served by the SDK with CORS, no network
{
  const cfg = resolveBouncerConfig(
    {
      BOUNCER_ORIGIN_SEED: ORIGIN_SEED,
      BOUNCER_ADMINS: "admin@example.com",
      BOUNCER_ALLOWED_DOMAINS: "example.com",
    },
    "https://browsish.example.com",
  );
  const client = new BouncerClient({
    ...cfg,
    fetch: async (input) => {
      throw new Error(`PRM must not hit the network: ${input}`);
    },
    cache: createBouncerClientCache(),
  });
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const res = await client.handleRequest(new Request(`https://browsish.example.com${path}`));
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await res.json(), {
      resource: "https://browsish.example.com/mcp",
      authorization_servers: ["https://bouncer.semistrict.com"],
      scopes_supported: ["openid", "offline_access"],
      bearer_methods_supported: ["header"],
      resource_name: "Browsish",
    });
  }
  const preflight = await client.handleRequest(
    new Request("https://browsish.example.com/.well-known/oauth-protected-resource/mcp", {
      method: "OPTIONS",
    }),
  );
  assert.equal(preflight.status, 204);
}

// 2. Bouncer Post-Quantum ML-DSA-65 (AKP) JWT Access Token (at+jwt) verification
{
  const key1 = generateMlDsa65KeyPair("at_k1");
  const key2 = generateMlDsa65KeyPair("at_k2");
  let activeKeys = [key1.publicJwk];
  let jwksFetches = 0;

  const mockFetch = async (input) => {
    const url = String(input);
    if (url === "https://bouncer.semistrict.com/.well-known/jwks.json") {
      jwksFetches++;
      return Response.json({ keys: activeKeys });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const client = new BouncerClient({
    ...resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: ORIGIN_SEED }, "https://browsish.example.com"),
    fetch: mockFetch,
    cache: createBouncerClientCache(),
  });

  const nowSec = 1_800_000_000;
  const baseClaims = {
    iss: "https://bouncer.semistrict.com",
    sub: "usr_mcp_alice",
    aud: "https://browsish.example.com/mcp",
    client_id: "dcr_client_123",
    scope: "openid offline_access",
    actor_type: "user",
    role: "admin",
    roles: ["admin"],
    permissions: ["*"],
    waitlisted: false,
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const validAt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "at_k1" },
    baseClaims,
  );
  const verified = await client.verifyAccessToken(validAt, {
    audience: ["https://browsish.example.com/mcp", "https://browsish.example.com"],
    nowSec,
  });
  assert.equal(verified.sub, "usr_mcp_alice");
  assert.equal(verified.role, "admin");
  assert.equal(verified.waitlisted, false);
  assert.equal(verified.actor_type, "user");
  assert.equal(verified.client_id, "dcr_client_123");
  assert.equal(verified.scope, "openid offline_access");
  assert.equal(jwksFetches, 1);

  // Agent client_credentials token with application/at+jwt typ
  const agentAt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "application/at+jwt", kid: "at_k1" },
    {
      ...baseClaims,
      sub: "agt_ci_runner",
      client_id: "cli_ci_runner",
      actor_type: "agent",
      agent_name: "CI Browser Bot",
      role: "member",
      roles: ["member"],
    },
  );
  const verifiedAgent = await client.verifyAccessToken(agentAt, {
    audience: "https://browsish.example.com/mcp",
    nowSec,
  });
  assert.equal(verifiedAgent.sub, "agt_ci_runner");
  assert.equal(verifiedAgent.actor_type, "agent");

  // Must reject legacy ES256 access tokens
  const legacyEs256Header = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "at+jwt", kid: "at_k1" })),
  );
  const legacyEs256At = `${legacyEs256Header}.${validAt.split(".")[1]}.${validAt.split(".")[2]}`;
  await assert.rejects(
    client.verifyAccessToken(legacyEs256At, {
      audience: "https://browsish.example.com/mcp",
      nowSec,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Must reject ID tokens (typ: "JWT" instead of "at+jwt")
  const idTokenWrongTyp = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "at_k1" },
    baseClaims,
  );
  await assert.rejects(
    client.verifyAccessToken(idTokenWrongTyp, {
      audience: "https://browsish.example.com/mcp",
      nowSec,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Must reject wrong audience
  const wrongAudAt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "at_k1" },
    { ...baseClaims, aud: "https://other.example.com/mcp" },
  );
  await assert.rejects(
    client.verifyAccessToken(wrongAudAt, {
      audience: ["https://browsish.example.com/mcp", "https://browsish.example.com"],
      nowSec,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_audience",
  );

  // Must reject expired token
  const expiredAt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "at_k1" },
    { ...baseClaims, exp: nowSec - 61 },
  );
  await assert.rejects(
    client.verifyAccessToken(expiredAt, {
      audience: "https://browsish.example.com/mcp",
      nowSec,
    }),
    (err) => err instanceof BouncerError && err.code === "token_expired",
  );

  // Key rotation refresh on unknown kid
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const rotatedAt = signMlDsa65Jwt(
    key2.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "at_k2" },
    baseClaims,
  );
  const verifiedRotated = await client.verifyAccessToken(rotatedAt, {
    audience: "https://browsish.example.com/mcp",
    nowSec,
  });
  assert.equal(verifiedRotated.sub, "usr_mcp_alice");
  assert.equal(jwksFetches, 2);
}

// 2b. /mcp bearer verification: the /mcp resource as audience, RFC 9728 challenges, waitlist gate
{
  const bouncer = new FakeBouncer();
  const client = new BouncerClient({
    ...resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: ORIGIN_SEED }, "https://browsish.example.com"),
    fetch: bouncer.fetch,
    cache: createBouncerClientCache(),
  });
  const resource = "https://browsish.example.com/mcp";
  const nowSec = Math.floor(Date.now() / 1000);
  const call = (claims) =>
    client.verifyBearerRequest(
      new Request(resource, {
        method: "POST",
        headers: claims
          ? {
              Authorization: `Bearer ${bouncer.signAccessToken({
                sub: "usr_mcp_bob",
                aud: resource,
                client_id: "dcr_client_456",
                scope: "openid",
                actor_type: "user",
                app_role: "member",
                role: "member",
                roles: ["member"],
                iat: nowSec,
                exp: nowSec + 3600,
                ...claims,
              })}`,
            }
          : {},
      }),
      { resource },
    );
  const challenge = (res) => res.headers.get("WWW-Authenticate");

  const ok = await call({});
  assert.equal(ok.ok, true);
  assert.equal(ok.user.sub, "usr_mcp_bob");
  assert.equal(ok.claims.client_id, "dcr_client_456");

  const missing = await call(null);
  assert.equal(missing.ok, false);
  assert.equal(missing.response.status, 401);
  assert.match(
    challenge(missing.response),
    /resource_metadata="https:\/\/browsish\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );

  const wrongAud = await call({ aud: "https://other.example.com/mcp" });
  assert.equal(wrongAud.ok, false);
  assert.equal(wrongAud.response.status, 401);
  assert.match(challenge(wrongAud.response), /error="invalid_token"/);

  const queued = await call({ waitlisted: true });
  assert.equal(queued.ok, false);
  assert.equal(queued.response.status, 403);

  // Opaque `bat_` tokens (Bouncer's default) are introspected with the app's own app token
  bouncer.appDocument = await client.getWellKnownBouncerJson();
  const opaque = (claims) =>
    client.verifyBearerRequest(
      new Request(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bouncer.issueOpaqueAccessToken({
            sub: "usr_mcp_carol",
            aud: resource,
            client_id: "dcr_client_789",
            scope: "openid",
            actor_type: "user",
            app_role: "member",
            role: "member",
            roles: ["member"],
            iat: nowSec,
            exp: nowSec + 3600,
            ...claims,
          })}`,
        },
      }),
      { resource },
    );
  const active = await opaque({});
  assert.equal(active.ok, true);
  assert.equal(active.user.sub, "usr_mcp_carol");
  const otherResource = await opaque({ aud: "https://other.example.com/mcp" });
  assert.equal(otherResource.ok, false);
  assert.equal(otherResource.response.status, 401);
  const queuedOpaque = await opaque({ waitlisted: true });
  assert.equal(queuedOpaque.ok, false);
  assert.equal(queuedOpaque.response.status, 403);
  const unknown = await client.verifyBearerRequest(
    new Request(resource, { method: "POST", headers: { Authorization: "Bearer bat_unknown" } }),
    { resource },
  );
  assert.equal(unknown.ok, false);
  assert.equal(unknown.response.status, 401);
  assert.equal(bouncer.appTokens.size, 1, "one cached app token for every introspection");
}

// 3. Real Playwright MCP + Browsish extension tool definitions + instance tool surface
{
  assert.ok(CONTAINER_MCP_TOOLS.length >= 25, "has real @playwright/mcp tools");
  for (const name of [
    "browsish_extension_load_unpacked",
    "browsish_extension_reload",
    "browsish_extension_click_action",
    "browsish_extension_select_surface",
    "browsish_extension_context_menu",
    "browsish_extension_run_command",
    "browsish_extension_service_worker",
    "browsish_extension_logs",
    "browsish_prompt_resolve",
    "browsish_notification_action",
  ]) {
    assert.ok(CONTAINER_TOOL_NAMES.has(name), `has extension tool ${name}`);
  }
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_navigate"));
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_snapshot"));
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_click"));
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_take_screenshot"));
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_tabs"));
  assert.ok(CONTAINER_TOOL_NAMES.has("browser_mouse_click_xy"));
  assert.equal(
    ALL_MCP_TOOLS.length,
    BROWSISH_INSTANCE_TOOLS.length + CONTAINER_MCP_TOOLS.length,
  );

  // Every container tool should accept an optional `instance` parameter.
  for (const tool of CONTAINER_MCP_TOOLS) {
    assert.ok(
      tool.inputSchema?.properties?.instance,
      `tool ${tool.name} exposes optional instance property`,
    );
  }
}

// 4. Streamable HTTP MCP protocol + instance management + Playwright forwarding & screenshots
{
  const instances = new Map();
  let selectedSlug = null;
  const playwrightCalls = [];

  const mkSummary = (inst) => ({
    slug: inst.slug,
    instanceId: inst.instanceId,
    label: inst.label,
    startUrl: inst.startUrl,
    createdAt: inst.createdAt,
    lastOpenedAt: inst.lastOpenedAt,
    owned: true,
    selected: selectedSlug === inst.slug,
    running: inst.running,
    needsUpgrade: false,
    snapshotSizeBytes: inst.snapshotSizeBytes,
    activeClients: 0,
    readWriteUrl: `https://browsish.example.com/i/rw.${inst.instanceId}/`,
    readUrl: `https://browsish.example.com/i/r.${inst.instanceId}/`,
  });

  const mockBackend = {
    async listInstances() {
      return {
        selectedSlug,
        instances: Array.from(instances.values()).map(mkSummary),
      };
    },
    async createInstance(params) {
      const slug = (params.label || `browser-${instances.size + 1}`)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-");
      const rec = {
        slug,
        instanceId: `u-abcde12345-${slug}-112233`,
        label: params.label || slug,
        startUrl: params.startUrl ?? null,
        createdAt: 1_800_000_000_000,
        lastOpenedAt: 1_800_000_000_000,
        running: Boolean(params.wake),
        snapshotSizeBytes: 0,
      };
      instances.set(slug, rec);
      if (params.select !== false) selectedSlug = slug;
      return mkSummary(rec);
    },
    async selectInstance(identifier) {
      const rec = instances.get(identifier);
      if (!rec) throw new Error(`Not found: ${identifier}`);
      selectedSlug = rec.slug;
      return mkSummary(rec);
    },
    async getInstanceStatus(identifier) {
      const rec = instances.get(identifier || selectedSlug);
      if (!rec) throw new Error("No instance");
      return {
        instance: mkSummary(rec),
        idleMs: rec.running ? 1200 : null,
        activeTabId: rec.running ? 1 : 0,
        tabs: rec.running
          ? [{ tab_id: 1, title: "Example Domain", url: "https://example.com/" }]
          : [],
      };
    },
    async renameInstance(identifier, label) {
      const rec = instances.get(identifier);
      if (!rec) throw new Error("Not found");
      rec.label = label;
      return mkSummary(rec);
    },
    async snapshotInstance(identifier) {
      const rec = instances.get(identifier || selectedSlug);
      if (!rec) throw new Error("Not found");
      rec.snapshotSizeBytes = 4096;
      return {
        instance: mkSummary(rec),
        snapshot: { snapshot_id: "profiles/test.tar.gz", size_bytes: 4096, updated_at: 1_800_000_001_000 },
      };
    },
    async sleepInstance(identifier) {
      const rec = instances.get(identifier || selectedSlug);
      if (!rec) throw new Error("Not found");
      rec.running = false;
      return { instance: mkSummary(rec), alreadyStopped: false, snapshot: null };
    },
    async deleteInstance(identifier) {
      const rec = instances.get(identifier);
      if (!rec) throw new Error("Not found");
      instances.delete(identifier);
      if (selectedSlug === identifier) selectedSlug = null;
      return { slug: rec.slug, instanceId: rec.instanceId, label: rec.label, destroyed: true };
    },
    async startVideoRecording(params) {
      return {
        recordingId: "rec_test_1",
        instanceSlug: params.instance || selectedSlug || "work",
        instanceId: "u-abcde12345-work-112233",
        format: params.format || "mp4",
        contentType: params.format === "webm" ? "video/webm" : "video/mp4",
        fps: params.fps || 15,
        quality: params.quality || 80,
        maxDurationSec: params.maxDurationSec || 300,
        startedAt: 1_800_000_000_000,
        targetUrl: "https://example.com/",
        targetTitle: "Example Domain",
      };
    },
    async stopVideoRecording(params) {
      return {
        recording: {
          recordingId: params.recordingId || "rec_test_1",
          instanceId: "u-abcde12345-work-112233",
          instanceSlug: params.instance || selectedSlug || "work",
          instanceLabel: "Work Primary",
          format: "mp4",
          contentType: "video/mp4",
          sizeBytes: 123456,
          durationMs: 4200,
          fps: 15,
          createdAt: 1_800_000_004_200,
        },
        downloadUrl: "https://browsish.example.com/api/recordings/download/signed-tok",
        expiresAt: 1_800_003_604_200,
        framesWritten: 63,
        cdpFramesReceived: 12,
      };
    },
    async listRecordings() {
      return {
        recordings: [
          {
            recordingId: "rec_test_1",
            instanceId: "u-abcde12345-work-112233",
            instanceSlug: "work",
            instanceLabel: "Work Primary",
            format: "mp4",
            contentType: "video/mp4",
            sizeBytes: 123456,
            durationMs: 4200,
            fps: 15,
            createdAt: 1_800_000_004_200,
          },
        ],
        activeRecordings: [],
      };
    },
    async getRecordingUrl(params) {
      return {
        recording: {
          recordingId: params.recordingId,
          instanceId: "u-abcde12345-work-112233",
          instanceSlug: "work",
          instanceLabel: "Work Primary",
          format: "mp4",
          contentType: "video/mp4",
          sizeBytes: 123456,
          durationMs: 4200,
          fps: 15,
          createdAt: 1_800_000_004_200,
        },
        downloadUrl: `https://browsish.example.com/api/recordings/download/signed-tok${params.download ? "?download=1" : ""}`,
        expiresAt: 1_800_003_604_200,
      };
    },
    async deleteRecording(recordingId) {
      return { recordingId, deleted: true };
    },
    async getTailscaleStatus(params) {
      return {
        configured: true,
        keyHint: "tskey-auth-k••••1234",
        exitNode: "100.64.0.2",
        tailnetName: "example.ts.net",
        exitNodes: [{ id: "n1", hostName: "home-exit", ip: "100.64.0.2", online: true, active: true }],
        runningBrowsers: 1,
        backendState: "Running",
        egressIp: params.checkEgressIp ? "203.0.113.42" : null,
      };
    },
    async configureTailscale(params) {
      return {
        configured: true,
        keyHint: "tskey-auth-k••••1234",
        exitNode: params.exitNode ?? "",
        syncedRunning: params.wakeIfNeeded ? 1 : 0,
        backendState: "Running",
      };
    },
    async disconnectTailscale() {
      return {
        configured: false,
        keyHint: null,
        exitNode: "",
        syncedRunning: 1,
        backendState: "Disconnected",
        egressIp: null,
      };
    },
    async callContainerTool(params) {
      playwrightCalls.push(params);
      if (params.name === "browser_take_screenshot") {
        return {
          instanceSlug: params.instance || selectedSlug || "browser-1",
          instanceLabel: "Work",
          result: {
            content: [
              { type: "text", text: "Took screenshot" },
              { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            ],
          },
        };
      }
      return {
        instanceSlug: params.instance || selectedSlug || "browser-1",
        instanceLabel: "Work",
        result: {
          content: [{ type: "text", text: `Ran ${params.name}` }],
        },
      };
    },
  };

  const rpc = async (body, headers = {}) => {
    const res = await handleMcpHttpRequest(
      new Request("https://browsish.example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      { backend: mockBackend },
    );
    return { res, json: res.status === 202 ? null : await res.json() };
  };

  // OPTIONS / DELETE / GET
  const optRes = await handleMcpHttpRequest(
    new Request("https://browsish.example.com/mcp", { method: "OPTIONS" }),
    { backend: mockBackend },
  );
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

  const delRes = await handleMcpHttpRequest(
    new Request("https://browsish.example.com/mcp", { method: "DELETE" }),
    { backend: mockBackend },
  );
  assert.equal(delRes.status, 204);

  const getRes = await handleMcpHttpRequest(
    new Request("https://browsish.example.com/mcp", { method: "GET" }),
    { backend: mockBackend },
  );
  assert.equal(getRes.status, 405);

  // initialize
  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.res.status, 200);
  const sessionId = init.res.headers.get("mcp-session-id");
  assert.ok(sessionId, "returns Mcp-Session-Id header");
  assert.equal(init.json.result.protocolVersion, "2025-11-25");
  assert.equal(init.json.result.serverInfo.name, "browsish");

  // notification -> 202
  const notif = await rpc(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { "Mcp-Session-Id": sessionId },
  );
  assert.equal(notif.res.status, 202);

  // tools/list
  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(list.json.result.tools.length, ALL_MCP_TOOLS.length);

  // create, rename, status, snapshot, sleep, select, list, delete
  const created = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "browsish_create_instance",
      arguments: { label: "Work", start_url: "https://example.com", wake: true },
    },
  });
  assert.equal(created.json.result.isError, undefined);
  const createdObj = JSON.parse(created.json.result.content[0].text);
  assert.equal(createdObj.slug, "work");
  assert.equal(createdObj.selected, true);
  assert.equal(createdObj.running, true);

  const renamed = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "browsish_rename_instance", arguments: { instance: "work", label: "Work Primary" } },
  });
  assert.equal(JSON.parse(renamed.json.result.content[0].text).label, "Work Primary");

  const status = await rpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "browsish_get_instance_status", arguments: {} },
  });
  assert.equal(JSON.parse(status.json.result.content[0].text).tabs.length, 1);

  // Playwright tool call strips `instance` before forwarding & preserves image screenshot block!
  const nav = await rpc({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "browser_navigate",
      arguments: { instance: "work", url: "https://example.org" },
    },
  });
  assert.equal(nav.json.result.content[0].text, "Ran browser_navigate");
  assert.equal(playwrightCalls[0].instance, "work");
  assert.deepEqual(playwrightCalls[0].arguments, { url: "https://example.org" });

  const shot = await rpc({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "browser_take_screenshot",
      arguments: { fullPage: true },
    },
  });
  assert.equal(shot.json.result.content[1].type, "image");
  assert.equal(shot.json.result.content[1].mimeType, "image/png");
  assert.equal(shot.json.result.content[1].data, "iVBORw0KGgo=");

  const snap = await rpc({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "browsish_snapshot_instance", arguments: {} },
  });
  assert.equal(JSON.parse(snap.json.result.content[0].text).snapshot.size_bytes, 4096);

  const slept = await rpc({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "browsish_sleep_instance", arguments: {} },
  });
  assert.equal(JSON.parse(slept.json.result.content[0].text).instance.running, false);

  const deleted = await rpc({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "browsish_delete_instance", arguments: { instance: "work" } },
  });
  assert.equal(JSON.parse(deleted.json.result.content[0].text).destroyed, true);

  // Error paths
  const unknownMethod = await rpc({ jsonrpc: "2.0", id: 11, method: "nope/method" });
  assert.equal(unknownMethod.json.error.code, -32601);

  const unknownTool = await rpc({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "not_a_real_tool", arguments: {} },
  });
  assert.equal(unknownTool.json.result.isError, true);

  // Video recording tools
  const recStart = await rpc({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "browsish_start_video_recording",
      arguments: { format: "mp4", fps: 20, quality: 85 },
    },
  });
  assert.equal(JSON.parse(recStart.json.result.content[0].text).recordingId, "rec_test_1");
  assert.equal(JSON.parse(recStart.json.result.content[0].text).fps, 20);

  const recBadFmt = await rpc({
    jsonrpc: "2.0",
    id: 14,
    method: "tools/call",
    params: { name: "browsish_start_video_recording", arguments: { format: "avi" } },
  });
  assert.equal(recBadFmt.json.result.isError, true);

  const recStop = await rpc({
    jsonrpc: "2.0",
    id: 15,
    method: "tools/call",
    params: { name: "browsish_stop_video_recording", arguments: { expires_in_seconds: 7200 } },
  });
  const recStopObj = JSON.parse(recStop.json.result.content[0].text);
  assert.equal(recStopObj.recording.recordingId, "rec_test_1");
  assert.ok(recStopObj.downloadUrl.includes("/api/recordings/download/"));

  const recList = await rpc({
    jsonrpc: "2.0",
    id: 16,
    method: "tools/call",
    params: { name: "browsish_list_recordings", arguments: { limit: 10 } },
  });
  assert.equal(JSON.parse(recList.json.result.content[0].text).recordings.length, 1);

  const recUrl = await rpc({
    jsonrpc: "2.0",
    id: 17,
    method: "tools/call",
    params: {
      name: "browsish_get_recording_url",
      arguments: { recording_id: "rec_test_1", download: true },
    },
  });
  assert.ok(JSON.parse(recUrl.json.result.content[0].text).downloadUrl.endsWith("?download=1"));

  const recDel = await rpc({
    jsonrpc: "2.0",
    id: 18,
    method: "tools/call",
    params: { name: "browsish_delete_recording", arguments: { recording_id: "rec_test_1" } },
  });
  assert.equal(JSON.parse(recDel.json.result.content[0].text).deleted, true);

  // Tailscale tools
  const tsStatus = await rpc({
    jsonrpc: "2.0",
    id: 19,
    method: "tools/call",
    params: { name: "browsish_tailscale_status", arguments: { check_egress_ip: true } },
  });
  assert.equal(JSON.parse(tsStatus.json.result.content[0].text).egressIp, "203.0.113.42");

  const tsConf = await rpc({
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: {
      name: "browsish_tailscale_configure",
      arguments: { auth_key: "tskey-auth-test-1234", exit_node: "home-exit", wake_if_needed: true },
    },
  });
  assert.equal(JSON.parse(tsConf.json.result.content[0].text).exitNode, "home-exit");
  assert.equal(JSON.parse(tsConf.json.result.content[0].text).syncedRunning, 1);

  const tsDisc = await rpc({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "browsish_tailscale_disconnect", arguments: {} },
  });
  assert.equal(JSON.parse(tsDisc.json.result.content[0].text).configured, false);
}

// 5. Signed recording download token verification & domain separation
{
  const secret = "test-shared-secret-for-recordings";
  const nowSec = 1_800_000_000;
  const tok = await signRecordingDownloadToken(secret, {
    recordingId: "rec_abc",
    r2Key: "recordings/u-1234567890/rec_abc.mp4",
    contentType: "video/mp4",
    filename: "work-rec_abc.mp4",
    exp: nowSec + 3600,
  });
  const ok = await verifyRecordingDownloadToken(secret, tok, nowSec);
  assert.equal(ok?.recordingId, "rec_abc");
  assert.equal(ok?.r2Key, "recordings/u-1234567890/rec_abc.mp4");
  assert.equal(await verifyRecordingDownloadToken(secret, tok, nowSec + 3601), null);
  assert.equal(await verifyRecordingDownloadToken("wrong-secret", tok, nowSec), null);

  // Reject keys outside recordings/ prefix
  const badKeyTok = await signRecordingDownloadToken(secret, {
    recordingId: "rec_evil",
    r2Key: "profiles/victim/backup.tar.gz",
    contentType: "application/gzip",
    filename: "backup.tar.gz",
    exp: nowSec + 3600,
  });
  assert.equal(await verifyRecordingDownloadToken(secret, badKeyTok, nowSec), null);
}

console.log("ALL MCP + Bouncer OAuth 2.1 + Playwright + Recording + Tailscale tests passed!");
