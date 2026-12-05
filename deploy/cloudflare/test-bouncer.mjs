import assert from "node:assert/strict";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  buildSessionPayload,
  generateUserInstanceId,
  isOwnedUserInstanceId,
  isSameOriginMutation,
  normalizeInstanceSlug,
  readCookie,
  sanitizeReturnTo,
  serializeCookie,
  signOAuthStateCookie,
  signSessionCookie,
  verifyOAuthStateCookie,
  verifySessionCookie,
} from "./src/auth.ts";
import {
  BouncerClient,
  BouncerError,
  base64UrlEncode,
  generateOriginKeyPair,
} from "@bouncer/client";
import {
  WELL_KNOWN_BOUNCER_PATH,
  getBouncerClient,
  resolveBouncerConfig,
  serveWellKnownBouncerJson,
} from "./src/bouncer.ts";
import {
  renderDashboardPage,
  renderLoginPage,
  renderWaitlistPage,
} from "./src/ui.ts";

// BouncerClient shares one cache per isolate by default; tests that assert
// fetch behavior give their client a private one.
function freshCache() {
  return { configIds: new Map(), discovery: new Map(), jwks: new Map() };
}

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function generateMlDsa65KeyPair(kid) {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const kp = ml_dsa65.keygen(seed);
  return {
    secretKey: kp.secretKey,
    publicJwk: {
      kty: "AKP",
      alg: "ML-DSA-65",
      use: "sig",
      kid,
      pub: base64UrlEncode(kp.publicKey),
    },
  };
}

function signMlDsa65Jwt(secretKey, header, claims) {
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = ml_dsa65.sign(enc.encode(signingInput), secretKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

// 1. Config resolution
{
  const defaults = resolveBouncerConfig({}, "https://browsish.example.com/some/path");
  assert.equal(defaults.issuer, "https://bouncer.semistrict.com");
  assert.equal(defaults.origin, "https://browsish.example.com");
  assert.equal(defaults.redirectUri, "https://browsish.example.com/auth/callback");
  assert.equal(defaults.waitlist, true);
  assert.equal(defaults.waitlistMode, "bouncer");
  assert.deepEqual(defaults.admins, []);
  assert.deepEqual(defaults.allowedDomains, []);
  assert.equal(defaults.offlineAccess, true);

  const custom = resolveBouncerConfig(
    {
      BOUNCER_ISSUER: "https://auth.example.org/",
      BOUNCER_WAITLIST: "false",
      BOUNCER_WAITLIST_MODE: "app",
      BOUNCER_ADMINS: "Alice@Acme.com, bob@acme.com; alice@acme.com",
      BOUNCER_ALLOWED_DOMAINS: "@Acme.com, acme.com, @langchain.dev, example.org",
    },
    "http://localhost:8787",
  );
  assert.equal(custom.issuer, "https://auth.example.org");
  assert.equal(custom.waitlist, false);
  assert.equal(custom.waitlistMode, "app");
  assert.deepEqual(custom.admins, ["alice@acme.com", "bob@acme.com"]);
  assert.deepEqual(custom.allowedDomains, ["acme.com", "langchain.dev", "example.org"]);
}

// 2. Config registration, caching, and PKCE S256 authorization URL
{
  const cfg = resolveBouncerConfig(
    {
      BOUNCER_WAITLIST: "true",
      BOUNCER_ADMINS: "admin@example.com",
      BOUNCER_ALLOWED_DOMAINS: "example.com",
    },
    "https://browsish.example.com",
  );

  let configCalls = 0;
  let lastConfigBody = null;
  const mockFetch = async (input, init) => {
    const url = String(input);
    if (url === "https://bouncer.semistrict.com/oauth/config") {
      configCalls++;
      lastConfigBody = JSON.parse(init.body);
      return Response.json({ config_id: "cfg_test123", created: true }, { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const client = new BouncerClient({ ...cfg, fetch: mockFetch });
  const first = await client.createAuthorizationUrl();
  assert.equal(configCalls, 1);
  assert.deepEqual(lastConfigBody, {
    origin: "https://browsish.example.com",
    waitlist: true,
    admins: ["admin@example.com"],
    allowed_domains: ["example.com"],
  });
  assert.equal(first.configId, "cfg_test123");
  const verifierDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(first.codeVerifier),
  );
  assert.equal(first.codeChallenge, base64UrlEncode(verifierDigest));

  const authUrl = new URL(first.url);
  assert.equal(authUrl.origin, "https://bouncer.semistrict.com");
  assert.equal(authUrl.pathname, "/oauth/authorize");
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  assert.equal(authUrl.searchParams.get("client_id"), "https://browsish.example.com");
  assert.equal(authUrl.searchParams.get("redirect_uri"), "https://browsish.example.com/auth/callback");
  assert.equal(authUrl.searchParams.get("scope"), "openid offline_access");
  assert.equal(authUrl.searchParams.get("state"), first.state);
  assert.equal(authUrl.searchParams.get("code_challenge"), first.codeChallenge);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("config_id"), "cfg_test123");

  // Second call should hit the client's config_id cache and not re-POST /oauth/config
  const second = await client.createAuthorizationUrl();
  assert.equal(configCalls, 1);
  assert.equal(second.configId, "cfg_test123");
  assert.notEqual(second.state, first.state);
  assert.notEqual(second.codeVerifier, first.codeVerifier);

  // `prompt=login` forces a fresh Bouncer magic-link verification
  const forced = await client.createAuthorizationUrl({ prompt: "login" });
  assert.equal(new URL(forced.url).searchParams.get("prompt"), "login");

  // The isolate keeps one client per distinct config so caches survive across requests,
  // and toConfig() round-trips the plain config passed over Durable Object RPC
  assert.equal(getBouncerClient(cfg), getBouncerClient({ ...cfg }));
  assert.notEqual(getBouncerClient(cfg), getBouncerClient({ ...cfg, waitlist: false }));
  assert.equal(getBouncerClient(getBouncerClient(cfg).toConfig()), getBouncerClient(cfg));
}

// 3. ML-DSA-65 (IETF JOSE AKP) ID Token verification (valid, tampered, wrong aud/config_id/exp/iat, key rotation, rejects ES256)
{
  const key1 = generateMlDsa65KeyPair("key_1");
  const key2 = generateMlDsa65KeyPair("key_2");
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

  const cfg = resolveBouncerConfig({}, "https://browsish.example.com");
  const client = new BouncerClient({ ...cfg, fetch: mockFetch });
  const nowSec = Math.floor(Date.now() / 1000);
  const baseClaims = {
    iss: "https://bouncer.semistrict.com",
    aud: "https://browsish.example.com",
    sub: "usr_abc123",
    exp: nowSec + 3600,
    iat: nowSec,
    config_id: "cfg_test123",
    role: "admin",
    roles: ["admin"],
    permissions: ["*"],
    waitlisted: false,
    preferred_username: "ramon",
  };

  const validJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    baseClaims,
  );
  const verified = await client.verifyIdToken(validJwt, { expectedConfigId: "cfg_test123" });
  assert.equal(verified.sub, "usr_abc123");
  assert.equal(verified.role, "admin");
  assert.equal(verified.waitlisted, false);
  assert.equal(verified.preferred_username, "ramon");
  assert.equal(jwksFetches, 1);

  // Tampered signature must fail
  const tamperedJwt = validJwt.slice(0, -4) + (validJwt.endsWith("AAAA") ? "BBBB" : "AAAA");
  await assert.rejects(
    client.verifyIdToken(tamperedJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Tampered payload must fail ML-DSA-65 verification
  const tamperedPayloadJwt = validJwt.replace(
    validJwt.split(".")[1],
    base64UrlEncode(new TextEncoder().encode(JSON.stringify({ ...baseClaims, sub: "evil" }))),
  );
  await assert.rejects(
    client.verifyIdToken(tamperedPayloadJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Legacy ES256 algorithm must be rejected
  const legacyEs256Header = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "key_1" })),
  );
  const legacyEs256Jwt = `${legacyEs256Header}.${validJwt.split(".")[1]}.${validJwt.split(".")[2]}`;
  await assert.rejects(
    client.verifyIdToken(legacyEs256Jwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Wrong config_id must fail with config_mismatch
  const wrongCfgJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, config_id: "cfg_attacker" },
  );
  await assert.rejects(
    client.verifyIdToken(wrongCfgJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "config_mismatch",
  );

  // Wrong audience must fail
  const wrongAudJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, aud: "https://other.example.com" },
  );
  await assert.rejects(
    client.verifyIdToken(wrongAudJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "invalid_audience",
  );

  // Expired beyond 60s skew must fail
  const expiredJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, exp: nowSec - 61 },
  );
  await assert.rejects(
    client.verifyIdToken(expiredJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "token_expired",
  );

  // Future iat beyond 60s skew must fail
  const futureIatJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, iat: nowSec + 61 },
  );
  await assert.rejects(
    client.verifyIdToken(futureIatJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Key rotation: unknown kid forces one JWKS refresh and succeeds
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const rotatedJwt = signMlDsa65Jwt(
    key2.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_2" },
    baseClaims,
  );
  const rotatedRes = await client.verifyIdToken(rotatedJwt, { expectedConfigId: "cfg_test123" });
  assert.equal(rotatedRes.sub, "usr_abc123");
  assert.equal(jwksFetches, 2);

  // JWKS entry without alg: "ML-DSA-65" or kty: "AKP" must be rejected
  const missingAlgKey = { ...key1.publicJwk };
  delete missingAlgKey.alg;
  activeKeys = [
    missingAlgKey,
    { kty: "EC", crv: "P-256", x: "abc", y: "def", kid: "key_1", alg: "ES256", use: "sig" },
  ];
  const freshClient = new BouncerClient({ ...cfg, fetch: mockFetch, cache: freshCache() });
  await assert.rejects(
    freshClient.verifyIdToken(validJwt, { expectedConfigId: "cfg_test123" }),
    (err) => err instanceof BouncerError && err.code === "unknown_kid",
  );
}

// 4. Code exchange, refresh token rotation, and revoke
{
  const key = generateMlDsa65KeyPair("key_ex");
  const cfg = resolveBouncerConfig({}, "https://browsish.example.com");
  const nowSec = Math.floor(Date.now() / 1000);
  const tokenCalls = [];
  let revokedToken = null;

  const mockFetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/.well-known/jwks.json")) {
      return Response.json({ keys: [key.publicJwk] });
    }
    if (url.endsWith("/oauth/config")) {
      return Response.json({ config_id: "cfg_live", created: false });
    }
    if (url.endsWith("/oauth/token")) {
      const form = new URLSearchParams(init.body);
      tokenCalls.push(Object.fromEntries(form.entries()));
      const grantType = form.get("grant_type");
      if (grantType === "refresh_token" && form.get("refresh_token") === "rt_no_id_token") {
        return Response.json({ access_token: "at_x", expires_in: 3600 });
      }
      if (grantType === "refresh_token" && form.get("refresh_token") === "rt_revoked") {
        return Response.json(
          { error: "access_denied", error_description: "User denied" },
          { status: 403 },
        );
      }
      const idToken = signMlDsa65Jwt(
        key.secretKey,
        { alg: "ML-DSA-65", typ: "JWT", kid: "key_ex" },
        {
          iss: cfg.issuer,
          aud: cfg.origin,
          sub: "usr_member1",
          exp: nowSec + 3600,
          config_id: "cfg_live",
          role: "member",
          roles: ["member"],
          waitlisted: false,
          preferred_username: "member1",
        },
      );
      return Response.json({
        access_token: "at_1",
        id_token: idToken,
        refresh_token: grantType === "authorization_code" ? "rt_1" : "rt_2",
        expires_in: 3600,
      });
    }
    if (url.endsWith("/oauth/revoke")) {
      revokedToken = new URLSearchParams(init.body).get("token");
      return new Response("", { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const client = new BouncerClient({ ...cfg, fetch: mockFetch });
  const exchanged = await client.exchangeCode({
    code: "code_xyz",
    codeVerifier: "ver_xyz",
  });
  assert.deepEqual(exchanged.user, {
    sub: "usr_member1",
    role: "member",
    roles: ["member"],
    permissions: [],
    isAdmin: false,
    waitlisted: false,
    username: "member1",
  });
  assert.equal(exchanged.refreshToken, "rt_1");
  assert.deepEqual(tokenCalls[0], {
    grant_type: "authorization_code",
    code: "code_xyz",
    redirect_uri: "https://browsish.example.com/auth/callback",
    client_id: "https://browsish.example.com",
    code_verifier: "ver_xyz",
  });

  const refreshed = await client.refresh({ refreshToken: "rt_1" });
  assert.equal(refreshed.refreshToken, "rt_2");
  assert.equal(tokenCalls[1].grant_type, "refresh_token");
  assert.equal(tokenCalls[1].config_id, "cfg_live");

  await assert.rejects(
    client.refresh({ refreshToken: "rt_revoked" }),
    (err) => err instanceof BouncerError && err.code === "access_denied" && err.status === 403,
  );

  await assert.rejects(
    client.refresh({ refreshToken: "rt_no_id_token" }),
    (err) => err instanceof BouncerError && err.code === "invalid_token_response",
  );

  await client.revokeToken("rt_2");
  assert.equal(revokedToken, "rt_2");
}

// 5. Signed cookies, domain separation, CSRF checks, and user-scoped instance IDs
{
  const secret = "test-shared-secret-32-bytes-minimum";
  const nowSec = 1_800_000_000;

  const stateCookie = await signOAuthStateCookie(secret, {
    state: "st_123",
    codeVerifier: "cv_456",
    returnTo: "/dashboard",
    exp: nowSec + 600,
  });
  const parsedState = await verifyOAuthStateCookie(secret, stateCookie, nowSec);
  assert.equal(parsedState?.state, "st_123");
  assert.equal(parsedState?.codeVerifier, "cv_456");
  assert.equal(await verifyOAuthStateCookie(secret, stateCookie, nowSec + 601), null);
  assert.equal(await verifySessionCookie(secret, stateCookie, nowSec), null);

  const sessionPayload = buildSessionPayload(
    {
      sub: "usr_alice",
      role: "admin",
      roles: ["admin"],
      permissions: [],
      isAdmin: true,
      waitlisted: false,
    },
    nowSec,
  );
  const sessionCookie = await signSessionCookie(secret, sessionPayload);
  const parsedSession = await verifySessionCookie(secret, sessionCookie, nowSec);
  assert.equal(parsedSession?.sub, "usr_alice");
  assert.equal(parsedSession?.isAdmin, true);
  assert.equal(await verifyOAuthStateCookie(secret, sessionCookie, nowSec), null);
  assert.equal(await verifySessionCookie("wrong-secret", sessionCookie, nowSec), null);

  const cookieHeader = serializeCookie("browsish_session", sessionCookie, {
    path: "/",
    maxAge: 3600,
    secure: true,
  });
  assert.ok(cookieHeader.includes("HttpOnly"));
  assert.ok(cookieHeader.includes("SameSite=Lax"));
  assert.ok(cookieHeader.includes("Secure"));

  const fakeReq = new Request("https://browsish.example.com/", {
    headers: { cookie: `other=1; browsish_session=${sessionCookie}` },
  });
  assert.equal(readCookie(fakeReq, "browsish_session"), sessionCookie);

  // Open-redirect sanitization
  assert.equal(sanitizeReturnTo("/"), "/");
  assert.equal(sanitizeReturnTo("/i/abc/"), "/i/abc/");
  assert.equal(sanitizeReturnTo("//evil.com"), "/");
  assert.equal(sanitizeReturnTo("https://evil.com"), "/");
  assert.equal(sanitizeReturnTo("/\\evil.com"), "/");
  assert.equal(sanitizeReturnTo("/ok\r\nSet-Cookie: bad"), "/");

  // Same-origin CSRF verification
  const targetUrl = new URL("https://browsish.example.com/api/instances");
  assert.equal(
    isSameOriginMutation(
      new Request(targetUrl, {
        method: "POST",
        headers: { origin: "https://browsish.example.com" },
      }),
      targetUrl,
    ),
    true,
  );
  assert.equal(
    isSameOriginMutation(
      new Request(targetUrl, {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      }),
      targetUrl,
    ),
    false,
  );
  assert.equal(
    isSameOriginMutation(new Request(targetUrl, { method: "POST" }), targetUrl),
    false,
  );
  // HTML form POST under Referrer-Policy: no-referrer sends Origin: null with Sec-Fetch-Site: same-origin
  assert.equal(
    isSameOriginMutation(
      new Request(targetUrl, {
        method: "POST",
        headers: { origin: "null", "sec-fetch-site": "same-origin" },
      }),
      targetUrl,
    ),
    true,
  );
  assert.equal(
    isSameOriginMutation(
      new Request(targetUrl, {
        method: "POST",
        headers: { origin: "null", "sec-fetch-site": "cross-site" },
      }),
      targetUrl,
    ),
    false,
  );

  // User-scoped instance ID isolation & format
  assert.equal(normalizeInstanceSlug("  My Work Browser! "), "my-work-browser");
  const idAlice1 = await generateUserInstanceId("usr_alice", "work");
  const idAlice2 = await generateUserInstanceId("usr_alice", "work");
  const idBob = await generateUserInstanceId("usr_bob", "work");
  assert.ok(INSTANCE_ID_RE.test(idAlice1), `valid instance id: ${idAlice1}`);
  assert.ok(INSTANCE_ID_RE.test(idBob), `valid instance id: ${idBob}`);
  assert.notEqual(idAlice1, idAlice2);
  assert.notEqual(idAlice1.slice(0, 12), idBob.slice(0, 12));
  assert.equal(await isOwnedUserInstanceId("usr_alice", idAlice1), true);
  assert.equal(await isOwnedUserInstanceId("usr_bob", idAlice1), false);
  assert.equal(await isOwnedUserInstanceId("usr_alice", "demo"), false);
}

// 6. UI rendering & HTML escaping
{
  const loginRes = renderLoginPage({
    issuerHost: "bouncer.semistrict.com",
    waitlist: true,
    errorMessage: '<script>alert("xss")</script>',
  });
  const loginHtml = await loginRes.text();
  assert.ok(loginHtml.includes("/auth/login"));
  assert.ok(loginHtml.includes("Sign in with bouncer.semistrict.com"));
  assert.ok(!loginHtml.includes("<script>alert"));
  assert.ok(loginHtml.includes("&lt;script&gt;"));

  const session = buildSessionPayload({
    sub: "usr_1234567890abcdef",
    role: "admin",
    roles: ["admin"],
    permissions: [],
    isAdmin: true,
    waitlisted: false,
    username: "ramon",
  });
  const dashHtml = await renderDashboardPage({
    session,
    issuerHost: "bouncer.semistrict.com",
    initialInstances: [
      {
        slug: "browser-1",
        instanceId: "u-1234567890-browser-1-abcdef",
        label: "Browser </script><script>evil()</script>",
        startUrl: null,
        createdAt: 1_800_000_000_000,
        lastOpenedAt: 1_800_000_000_000,
        owned: true,
        readWriteUrl: "https://browsish.example.com/i/rw-tok/",
        readUrl: "https://browsish.example.com/i/r-tok/",
      },
    ],
  }).text();
  assert.ok(dashHtml.includes("pill-admin"));
  assert.ok(dashHtml.includes("ramon"));
  assert.ok(dashHtml.includes("/auth/logout"));
  assert.ok(dashHtml.includes("+ New browser"));
  assert.ok(dashHtml.includes("entering-overlay"));
  assert.ok(dashHtml.includes("browser-1"));
  assert.ok(!dashHtml.includes("</script><script>evil()"));

  const waitHtml = await renderWaitlistPage({
    session: { ...session, waitlisted: true, isAdmin: false },
    issuerHost: "bouncer.semistrict.com",
  }).text();
  assert.ok(waitHtml.includes("waitlist"));
  assert.ok(waitHtml.includes("/auth/logout"));
}

// 7. Post-Quantum ML-DSA-65 (IETF JOSE AKP) access_token verification
{
  const key = generateMlDsa65KeyPair("key_pq_1");
  const nowSec = Math.floor(Date.now() / 1000);
  const mockFetch = async () => Response.json({ keys: [key.publicJwk] });
  const client = new BouncerClient({
    ...resolveBouncerConfig({}, "https://browsish.example.com"),
    fetch: mockFetch,
  });

  const pqAccessToken = signMlDsa65Jwt(
    key.secretKey,
    { alg: "ML-DSA-65", typ: "at+jwt", kid: "key_pq_1" },
    {
      iss: "https://bouncer.semistrict.com",
      aud: "https://browsish.example.com/mcp",
      sub: "usr_pq_user",
      client_id: "cli_test",
      scope: "openid",
      exp: nowSec + 3600,
    },
  );
  const atRes = await client.verifyAccessToken(pqAccessToken, {
    audience: "https://browsish.example.com/mcp",
    nowSec,
  });
  assert.equal(atRes.sub, "usr_pq_user");
  assert.equal(atRes.client_id, "cli_test");
}

// 8. /.well-known/bouncer.json origin-key document
{
  const originKey = await generateOriginKeyPair();
  assert.match(originKey.seed, /^bqs_/);
  const config = resolveBouncerConfig(
    {
      BOUNCER_ORIGIN_SEED: ` ${originKey.seed}\n`,
      BOUNCER_ADMINS: "admin@acme.com",
      BOUNCER_ALLOWED_DOMAINS: "acme.com",
    },
    "https://browsish.example.com",
  );
  assert.deepEqual(config.originKey, { seed: originKey.seed });
  assert.equal(resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: "  " }, "https://x.example").originKey, undefined);

  const noNetwork = async (input) => {
    throw new Error(`bouncer.json must not hit the network: ${input}`);
  };
  const client = new BouncerClient({ ...config, fetch: noNetwork });
  const url = `https://browsish.example.com${WELL_KNOWN_BOUNCER_PATH}`;
  assert.equal(WELL_KNOWN_BOUNCER_PATH, "/.well-known/bouncer.json");

  const res = await serveWellKnownBouncerJson(new Request(url), client);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(res.headers.get("Location"), null);
  const body = await res.text();
  assert.ok(!body.includes(originKey.seed), "bouncer.json must not leak the origin seed");
  assert.ok(!body.includes("admin@acme.com"), "bouncer.json must not publish admins");
  const doc = JSON.parse(body);
  assert.equal(doc.keys[0].alg, "ML-DSA-65");
  assert.deepEqual(doc, {
    origin: "https://browsish.example.com",
    orgs: false,
    waitlist: true,
    waitlist_mode: "bouncer",
    default_role: "member",
    multiple_roles: false,
    keys: [
      {
        kid: originKey.kid,
        alg: "ML-DSA-65",
        use: "sig",
        public_key: originKey.publicKey,
      },
    ],
  });

  const post = await serveWellKnownBouncerJson(new Request(url, { method: "POST" }), client);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET");

  const unkeyed = new BouncerClient({
    ...resolveBouncerConfig({}, "https://browsish.example.com"),
    fetch: noNetwork,
  });
  const origErr = console.error;
  console.error = () => {};
  const missing = await serveWellKnownBouncerJson(new Request(url), unkeyed);
  console.error = origErr;
  assert.equal(missing.status, 503);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await missing.json(), {
    error: "temporarily_unavailable",
    error_description: "This deployment has no Bouncer origin key configured",
  });
}

console.log("ALL Bouncer OIDC + auth + UI tests passed!");
