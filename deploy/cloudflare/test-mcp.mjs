import assert from "node:assert/strict";
import {
  BouncerError,
  buildProtectedResourceMetadata,
  clearBouncerCaches,
  resolveBouncerConfig,
  toBase64Url,
  verifyAccessToken,
} from "./src/bouncer.ts";
import {
  ALL_MCP_TOOLS,
  BROWSISH_INSTANCE_TOOLS,
  buildWwwAuthenticateHeader,
  extractBearerToken,
  handleMcpHttpRequest,
} from "./src/mcp.ts";
import {
  PLAYWRIGHT_MCP_TOOLS,
  PLAYWRIGHT_TOOL_NAMES,
} from "./src/playwright_tools.ts";

async function generateEs256KeyPair(kid) {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return {
    privateKey: kp.privateKey,
    publicJwk: {
      kty: "EC",
      crv: "P-256",
      x: pubJwk.x,
      y: pubJwk.y,
      kid,
      use: "sig",
      alg: "ES256",
    },
  };
}

async function signEs256Jwt(privateKey, header, claims) {
  const enc = new TextEncoder();
  const headerB64 = toBase64Url(enc.encode(JSON.stringify(header)));
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      enc.encode(signingInput),
    ),
  );
  return `${signingInput}.${toBase64Url(sig)}`;
}

// 1. Protected Resource Metadata (RFC 9728 + Bouncer config_id policy discovery)
{
  const cfg = resolveBouncerConfig(
    {
      BOUNCER_WAITLIST: "true",
      BOUNCER_WAITLIST_MODE: "bouncer",
      BOUNCER_ADMINS: "admin@example.com",
      BOUNCER_ALLOWED_DOMAINS: "example.com",
    },
    "https://browsish.example.com",
  );
  const prm = buildProtectedResourceMetadata(cfg, {
    resourcePath: "/mcp",
    configId: "cfg_1234567890ab",
    resourceName: "Browsish",
  });
  assert.equal(prm.resource, "https://browsish.example.com/mcp");
  assert.deepEqual(prm.authorization_servers, ["https://bouncer.semistrict.com"]);
  assert.deepEqual(prm.scopes_supported, ["openid", "offline_access"]);
  assert.deepEqual(prm.bearer_methods_supported, ["header"]);
  assert.deepEqual(prm.bouncer, {
    waitlist: true,
    waitlist_mode: "bouncer",
    config_id: "cfg_1234567890ab",
  });

  const wwwAuth = buildWwwAuthenticateHeader("https://browsish.example.com/", {
    error: "invalid_token",
    errorDescription: "Token expired",
  });
  assert.ok(
    wwwAuth.includes(
      'resource_metadata="https://browsish.example.com/.well-known/oauth-protected-resource/mcp"',
    ),
  );
  assert.ok(wwwAuth.includes('error="invalid_token"'));

  assert.equal(
    extractBearerToken(
      new Request("https://browsish.example.com/mcp", {
        headers: { Authorization: "Bearer tok_abc.def.ghi" },
      }),
    ),
    "tok_abc.def.ghi",
  );
  assert.equal(extractBearerToken(new Request("https://browsish.example.com/mcp")), null);
}

// 2. Bouncer ES256 JWT Access Token (at+jwt) verification
{
  clearBouncerCaches();
  const key1 = await generateEs256KeyPair("at_k1");
  const key2 = await generateEs256KeyPair("at_k2");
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

  const validAt = await signEs256Jwt(
    key1.privateKey,
    { alg: "ES256", typ: "at+jwt", kid: "at_k1" },
    baseClaims,
  );
  const verified = await verifyAccessToken(validAt, {
    issuer: "https://bouncer.semistrict.com",
    audience: ["https://browsish.example.com/mcp", "https://browsish.example.com"],
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(verified.user.sub, "usr_mcp_alice");
  assert.equal(verified.user.isAdmin, true);
  assert.equal(verified.actorType, "user");
  assert.equal(verified.clientId, "dcr_client_123");
  assert.deepEqual(verified.scopes, ["openid", "offline_access"]);
  assert.equal(jwksFetches, 1);

  // Agent client_credentials token with application/at+jwt typ
  const agentAt = await signEs256Jwt(
    key1.privateKey,
    { alg: "ES256", typ: "application/at+jwt", kid: "at_k1" },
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
  const verifiedAgent = await verifyAccessToken(agentAt, {
    issuer: "https://bouncer.semistrict.com",
    audience: "https://browsish.example.com/mcp",
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(verifiedAgent.user.sub, "agt_ci_runner");
  assert.equal(verifiedAgent.actorType, "agent");

  // Must reject ID tokens (typ: "JWT" instead of "at+jwt")
  const idTokenWrongTyp = await signEs256Jwt(
    key1.privateKey,
    { alg: "ES256", typ: "JWT", kid: "at_k1" },
    baseClaims,
  );
  await assert.rejects(
    verifyAccessToken(idTokenWrongTyp, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com/mcp",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Must reject wrong audience
  const wrongAudAt = await signEs256Jwt(
    key1.privateKey,
    { alg: "ES256", typ: "at+jwt", kid: "at_k1" },
    { ...baseClaims, aud: "https://other.example.com/mcp" },
  );
  await assert.rejects(
    verifyAccessToken(wrongAudAt, {
      issuer: "https://bouncer.semistrict.com",
      audience: ["https://browsish.example.com/mcp", "https://browsish.example.com"],
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_audience",
  );

  // Must reject expired token
  const expiredAt = await signEs256Jwt(
    key1.privateKey,
    { alg: "ES256", typ: "at+jwt", kid: "at_k1" },
    { ...baseClaims, exp: nowSec - 61 },
  );
  await assert.rejects(
    verifyAccessToken(expiredAt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com/mcp",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "token_expired",
  );

  // Key rotation refresh on unknown kid
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const rotatedAt = await signEs256Jwt(
    key2.privateKey,
    { alg: "ES256", typ: "at+jwt", kid: "at_k2" },
    baseClaims,
  );
  const verifiedRotated = await verifyAccessToken(rotatedAt, {
    issuer: "https://bouncer.semistrict.com",
    audience: "https://browsish.example.com/mcp",
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(verifiedRotated.user.sub, "usr_mcp_alice");
  assert.equal(jwksFetches, 2);
}

// 3. Real Playwright MCP tool definitions + Browsish instance tool surface
{
  assert.ok(PLAYWRIGHT_MCP_TOOLS.length >= 25, "has real @playwright/mcp tools");
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_navigate"));
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_snapshot"));
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_click"));
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_take_screenshot"));
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_tabs"));
  assert.ok(PLAYWRIGHT_TOOL_NAMES.has("browser_mouse_click_xy"));
  assert.equal(
    ALL_MCP_TOOLS.length,
    BROWSISH_INSTANCE_TOOLS.length + PLAYWRIGHT_MCP_TOOLS.length,
  );

  // Every Playwright tool should accept an optional `instance` parameter.
  for (const tool of PLAYWRIGHT_MCP_TOOLS) {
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
    async callPlaywrightTool(params) {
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
}

console.log("ALL MCP + Bouncer OAuth 2.1 + Playwright tool tests passed!");
