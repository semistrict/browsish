import assert from "node:assert/strict";
import test from "node:test";
import {
  BouncerClient,
  createBouncerClientCache,
  generateOriginKeyPair,
} from "@bouncer/client";
import { resolveBouncerConfig } from "@browsish/control-plane/bouncer";
import {
  DEFAULT_HANDOFF_CORS_ORIGIN,
  HANDOFF_MAX_PAYLOAD_BYTES,
  handleHandoffRequest,
  parseHandoffCorsOrigins,
  parseHandoffExtensionIds,
} from "@browsish/control-plane/handoff";
import {
  generateMlDsa65KeyPair,
  signMlDsa65Jwt,
} from "./test-support/fake-bouncer.mjs";

const ORIGIN = "https://browsish.example.com";
const LOOPIN_ORIGIN = DEFAULT_HANDOFF_CORS_ORIGIN;
const { seed: ORIGIN_SEED } = await generateOriginKeyPair();
const bouncerKey = generateMlDsa65KeyPair("handoff_k1");

function createTestBouncer() {
  return new BouncerClient({
    ...resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: ORIGIN_SEED }, ORIGIN),
    fetch: async (input) => {
      const url = String(input);
      if (url === "https://bouncer.semistrict.com/.well-known/jwks.json") {
        return Response.json({ keys: [bouncerKey.publicJwk] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    cache: createBouncerClientCache(),
  });
}

function mintDeviceAccessToken(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return signMlDsa65Jwt(
    bouncerKey.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "handoff_k1" },
    {
      iss: "https://bouncer.semistrict.com",
      sub: "usr_handoff_alice",
      aud: ORIGIN,
      client_id: ORIGIN,
      scope: "openid offline_access",
      actor_type: "user",
      role: "member",
      roles: ["member"],
      permissions: [],
      waitlisted: false,
      iat: nowSec,
      exp: nowSec + 3600,
      ...overrides,
    },
  );
}

function makeInstance(userSub = "usr_handoff_alice") {
  return {
    slug: "browser",
    instance_id: `u-deadbeef-${userSub.slice(-4)}`,
    label: "Browser",
    start_url: "",
    created_at: 1_750_000_000_000,
    last_opened_at: 1_750_000_000_000,
  };
}

function makeQuota(overrides = {}) {
  return {
    tier: "unlimited",
    usedMs: 0,
    limitMs: null,
    remainingMs: null,
    exhausted: false,
    ...overrides,
  };
}

test("parseHandoffCorsOrigins defaults to Loopin extension and parses comma lists", () => {
  assert.deepEqual(parseHandoffCorsOrigins(undefined), [LOOPIN_ORIGIN]);
  assert.deepEqual(parseHandoffCorsOrigins("  "), [LOOPIN_ORIGIN]);
  assert.deepEqual(
    parseHandoffCorsOrigins(
      "chrome-extension://aaa, https://dev.example.com , chrome-extension://aaa",
    ),
    ["chrome-extension://aaa", "https://dev.example.com"],
  );
  assert.deepEqual(parseHandoffExtensionIds(undefined), ["bckkdkglbcghhkppcpdigcpgjccdggig"]);
  assert.deepEqual(
    parseHandoffExtensionIds(
      "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, https://dev.example.com, chrome-extension://notvalid",
    ),
    ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  );
});

test("OPTIONS preflight sets CORS headers only for allowed origins and always no-store", async () => {
  const bouncer = createTestBouncer();
  const backend = {
    ensureUserQuota: async () => {
      throw new Error("should not check quota on OPTIONS");
    },
    ensureUserBrowser: async () => {
      throw new Error("should not ensure browser on OPTIONS");
    },
    forwardPubkey: async () => {
      throw new Error("should not forward on OPTIONS");
    },
    forwardSession: async () => {
      throw new Error("should not forward on OPTIONS");
    },
    buildOpenUrl: async () => {
      throw new Error("should not build URL on OPTIONS");
    },
  };

  for (const path of ["/api/handoff/pubkey", "/api/handoff/session"]) {
    const allowed = await handleHandoffRequest(
      new Request(`${ORIGIN}${path}`, {
        method: "OPTIONS",
        headers: { Origin: LOOPIN_ORIGIN },
      }),
      { bouncer, backend },
    );
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
    assert.equal(allowed.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
    assert.equal(
      allowed.headers.get("Access-Control-Allow-Headers"),
      "Authorization, Content-Type",
    );
    assert.equal(allowed.headers.get("Access-Control-Max-Age"), "86400");
    assert.equal(allowed.headers.get("Vary"), "Origin");
    assert.equal(allowed.headers.get("Cache-Control"), "no-store");

    const disallowed = await handleHandoffRequest(
      new Request(`${ORIGIN}${path}`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      }),
      { bouncer, backend },
    );
    assert.equal(disallowed.status, 204);
    assert.equal(disallowed.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(disallowed.headers.get("Vary"), "Origin");
    assert.equal(disallowed.headers.get("Cache-Control"), "no-store");
  }
});

test("rejects missing/invalid bearer token with 401 and waitlisted/exhausted users with 403", async () => {
  const bouncer = createTestBouncer();
  let browserEnsured = 0;
  const baseBackend = {
    ensureUserQuota: async () => makeQuota(),
    ensureUserBrowser: async () => {
      browserEnsured++;
      return { ok: true, instance: makeInstance(), created: false };
    },
    forwardPubkey: async () => Response.json({}),
    forwardSession: async () => Response.json({}),
    buildOpenUrl: async () => `${ORIGIN}/i/abc123456789/`,
  };

  // Missing Authorization header
  const noAuth = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/pubkey`, {
      headers: { Origin: LOOPIN_ORIGIN },
    }),
    { bouncer, backend: baseBackend },
  );
  assert.equal(noAuth.status, 401);
  assert.deepEqual(await noAuth.json(), { error: "Authentication required" });
  assert.equal(noAuth.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(noAuth.headers.get("Cache-Control"), "no-store");

  // Wrong audience token
  const wrongAudToken = mintDeviceAccessToken({ aud: "https://other.example.com" });
  const badAud = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/pubkey`, {
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${wrongAudToken}`,
      },
    }),
    { bouncer, backend: baseBackend },
  );
  assert.equal(badAud.status, 401);
  assert.deepEqual(await badAud.json(), { error: "Authentication required" });

  // Waitlisted user -> 403
  const waitlistedToken = mintDeviceAccessToken({ waitlisted: true });
  const waitlistedRes = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/pubkey`, {
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${waitlistedToken}`,
      },
    }),
    { bouncer, backend: baseBackend },
  );
  assert.equal(waitlistedRes.status, 403);
  assert.equal(waitlistedRes.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(waitlistedRes.headers.get("Cache-Control"), "no-store");

  // Exhausted trial quota -> 403
  const validToken = mintDeviceAccessToken();
  const quotaRes = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/session`, {
      method: "POST",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ envelope: {} }),
    }),
    {
      bouncer,
      backend: {
        ...baseBackend,
        ensureUserQuota: async () =>
          makeQuota({ tier: "trial", usedMs: 600_000, limitMs: 600_000, remainingMs: 0, exhausted: true }),
      },
    },
  );
  assert.equal(quotaRes.status, 403);
  const quotaJson = await quotaRes.json();
  assert.equal(quotaJson.error, "quota_exceeded");
  assert.equal(quotaRes.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(quotaRes.headers.get("Cache-Control"), "no-store");
  assert.equal(browserEnsured, 0);
});

test("forwards GET /api/handoff/pubkey and POST /api/handoff/session verbatim and enriches openUrl", async () => {
  const bouncer = createTestBouncer();
  const token = mintDeviceAccessToken();
  const instance = makeInstance();
  const pubkeyDoc = {
    v: 1,
    suite: "ECDH-P256+HKDF-SHA256+AES-256-GCM",
    keyId: "abcdefghijklmnopqrstuv",
    publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  };

  let forwardedBytes = null;
  let forwardedContentType = null;
  let ensuredSub = null;

  const backend = {
    ensureUserQuota: async () => makeQuota(),
    ensureUserBrowser: async (sub) => {
      ensuredSub = sub;
      return { ok: true, instance, created: false };
    },
    forwardPubkey: async (inst) => {
      assert.equal(inst.instance_id, instance.instance_id);
      return Response.json(pubkeyDoc, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    },
    forwardSession: async (inst, _sub, body, contentType) => {
      assert.equal(inst.instance_id, instance.instance_id);
      forwardedBytes = body;
      forwardedContentType = contentType;
      return Response.json(
        {
          ok: true,
          tabId: 42,
          url: "https://app.example.com/dashboard",
          seeded: {
            cookies: 12,
            localStorage: 4,
            sessionStorage: 1,
            indexedDbDatabases: 1,
          },
        },
        { status: 200 },
      );
    },
    buildOpenUrl: async (inst) => `${ORIGIN}/i/${inst.instance_id}/`,
  };

  // GET /api/handoff/pubkey
  const pkRes = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/pubkey`, {
      method: "GET",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${token}`,
      },
    }),
    { bouncer, backend },
  );
  assert.equal(pkRes.status, 200);
  assert.equal(ensuredSub, "usr_handoff_alice");
  assert.equal(pkRes.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(pkRes.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await pkRes.json(), pubkeyDoc);

  // POST /api/handoff/session
  const rawEnvelopeBody = JSON.stringify({
    envelope: {
      v: 1,
      suite: "ECDH-P256+HKDF-SHA256+AES-256-GCM",
      keyId: pubkeyDoc.keyId,
      ephemeralPublicKey: "B...",
      iv: "AAAAAAAAAAAAAAAA",
      ciphertext: "opaque-ciphertext-worker-never-decrypts",
    },
    context: "default",
  });
  const sessRes = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/session`, {
      method: "POST",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: rawEnvelopeBody,
    }),
    { bouncer, backend },
  );
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(sessRes.headers.get("Cache-Control"), "no-store");
  assert.equal(forwardedContentType, "application/json");
  assert.equal(new TextDecoder().decode(forwardedBytes), rawEnvelopeBody);

  assert.deepEqual(await sessRes.json(), {
    ok: true,
    tabId: 42,
    url: "https://app.example.com/dashboard",
    openUrl: `${ORIGIN}/i/${instance.instance_id}/`,
    seeded: {
      cookies: 12,
      localStorage: 4,
      sessionStorage: 1,
      indexedDbDatabases: 1,
    },
  });
});

test("passes through 409 KEY_MISMATCH from container and rejects > 32 MiB payloads with 413", async () => {
  const bouncer = createTestBouncer();
  const token = mintDeviceAccessToken();
  const instance = makeInstance();
  let wokeForOversized = false;

  const backend = {
    ensureUserQuota: async () => makeQuota(),
    ensureUserBrowser: async () => {
      wokeForOversized = true;
      return { ok: true, instance, created: false };
    },
    forwardPubkey: async () => Response.json({}),
    forwardSession: async () =>
      Response.json(
        { error: "Handoff key rotated; retry with fresh pubkey", code: "KEY_MISMATCH" },
        { status: 409 },
      ),
    buildOpenUrl: async () => `${ORIGIN}/i/tok/`,
  };

  // Oversized Content-Length rejected with 413 before waking container
  const tooLarge = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/session`, {
      method: "POST",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": String(HANDOFF_MAX_PAYLOAD_BYTES + 1),
      },
      body: "{}",
    }),
    { bouncer, backend },
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(wokeForOversized, false);
  assert.equal(tooLarge.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(tooLarge.headers.get("Cache-Control"), "no-store");

  // 409 KEY_MISMATCH passed through verbatim
  const mismatch = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/session`, {
      method: "POST",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ envelope: { v: 1 } }),
    }),
    { bouncer, backend },
  );
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), {
    error: "Handoff key rotated; retry with fresh pubkey",
    code: "KEY_MISMATCH",
  });
  assert.equal(mismatch.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(mismatch.headers.get("Cache-Control"), "no-store");
});

test("returns CORS-enabled 503 JSON if backend throws during cold container startup", async () => {
  const bouncer = createTestBouncer();
  const token = mintDeviceAccessToken();
  const res = await handleHandoffRequest(
    new Request(`${ORIGIN}/api/handoff/pubkey`, {
      method: "GET",
      headers: {
        Origin: LOOPIN_ORIGIN,
        Authorization: `Bearer ${token}`,
      },
    }),
    {
      bouncer,
      backend: {
        ensureUserQuota: async () => makeQuota(),
        ensureUserBrowser: async () => ({ ok: true, instance: makeInstance(), created: false }),
        forwardPubkey: async () => {
          throw new Error("Container still warming up");
        },
        forwardSession: async () => Response.json({}),
        buildOpenUrl: async () => `${ORIGIN}/i/tok/`,
      },
    },
  );
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Container still warming up" });
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), LOOPIN_ORIGIN);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});
