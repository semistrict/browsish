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
  BouncerError,
  clearBouncerCaches,
  computeCodeChallenge,
  createAuthorizationUrl,
  exchangeCode,
  refreshSession,
  resolveBouncerConfig,
  revokeToken,
  toBase64Url,
  verifyAccessToken,
  verifyIdToken,
} from "./src/bouncer.ts";
import {
  renderDashboardPage,
  renderLoginPage,
  renderWaitlistPage,
} from "./src/ui.ts";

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
      pub: toBase64Url(kp.publicKey),
    },
  };
}

function signMlDsa65Jwt(secretKey, header, claims) {
  const enc = new TextEncoder();
  const headerB64 = toBase64Url(enc.encode(JSON.stringify(header)));
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = ml_dsa65.sign(enc.encode(signingInput), secretKey);
  return `${signingInput}.${toBase64Url(sig)}`;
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
  clearBouncerCaches();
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

  const first = await createAuthorizationUrl(cfg, { fetchFn: mockFetch });
  assert.equal(configCalls, 1);
  assert.deepEqual(lastConfigBody, {
    origin: "https://browsish.example.com",
    waitlist: true,
    waitlist_mode: "bouncer",
    admins: ["admin@example.com"],
    allowed_domains: ["example.com"],
  });
  assert.equal(first.configId, "cfg_test123");
  assert.equal(first.codeChallenge, await computeCodeChallenge(first.codeVerifier));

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

  // Second call should hit isolate cache and not re-POST /oauth/config
  const second = await createAuthorizationUrl(cfg, { fetchFn: mockFetch });
  assert.equal(configCalls, 1);
  assert.equal(second.configId, "cfg_test123");
  assert.notEqual(second.state, first.state);
  assert.notEqual(second.codeVerifier, first.codeVerifier);
}

// 3. ML-DSA-65 (IETF JOSE AKP) ID Token verification (valid, tampered, wrong iss/aud/config_id/exp/iat, key rotation, rejects ES256)
{
  clearBouncerCaches();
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

  const nowSec = 1_800_000_000;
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
  const verified = await verifyIdToken(validJwt, {
    issuer: "https://bouncer.semistrict.com",
    audience: "https://browsish.example.com",
    expectedConfigId: "cfg_test123",
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(verified.user.sub, "usr_abc123");
  assert.equal(verified.user.isAdmin, true);
  assert.equal(verified.user.waitlisted, false);
  assert.equal(verified.user.username, "ramon");
  assert.equal(jwksFetches, 1);

  // Tampered signature must fail
  const tamperedJwt = validJwt.slice(0, -4) + (validJwt.endsWith("AAAA") ? "BBBB" : "AAAA");
  await assert.rejects(
    verifyIdToken(tamperedJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Tampered payload must fail ML-DSA-65 verification
  const tamperedPayloadJwt = validJwt.replace(
    validJwt.split(".")[1],
    toBase64Url(new TextEncoder().encode(JSON.stringify({ ...baseClaims, sub: "evil" }))),
  );
  await assert.rejects(
    verifyIdToken(tamperedPayloadJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Legacy ES256 algorithm must be rejected
  const legacyEs256Header = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "key_1" })),
  );
  const legacyEs256Jwt = `${legacyEs256Header}.${validJwt.split(".")[1]}.${validJwt.split(".")[2]}`;
  await assert.rejects(
    verifyIdToken(legacyEs256Jwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "unsupported_alg",
  );

  // Wrong config_id must fail with policy_mismatch
  const wrongCfgJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, config_id: "cfg_attacker" },
  );
  await assert.rejects(
    verifyIdToken(wrongCfgJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "policy_mismatch",
  );

  // Wrong audience must fail
  const wrongAudJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, aud: "https://other.example.com" },
  );
  await assert.rejects(
    verifyIdToken(wrongAudJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_audience",
  );

  // Expired beyond 60s skew must fail
  const expiredJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, exp: nowSec - 61 },
  );
  await assert.rejects(
    verifyIdToken(expiredJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "token_expired",
  );

  // Future iat beyond 60s skew must fail
  const futureIatJwt = signMlDsa65Jwt(
    key1.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_1" },
    { ...baseClaims, iat: nowSec + 61 },
  );
  await assert.rejects(
    verifyIdToken(futureIatJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "invalid_id_token",
  );

  // Key rotation: unknown kid forces one JWKS refresh and succeeds
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const rotatedJwt = signMlDsa65Jwt(
    key2.secretKey,
    { alg: "ML-DSA-65", typ: "JWT", kid: "key_2" },
    baseClaims,
  );
  const rotatedRes = await verifyIdToken(rotatedJwt, {
    issuer: "https://bouncer.semistrict.com",
    audience: "https://browsish.example.com",
    expectedConfigId: "cfg_test123",
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(rotatedRes.user.sub, "usr_abc123");
  assert.equal(jwksFetches, 2);

  // JWKS entry without alg: "ML-DSA-65" or kty: "AKP" must be ignored/rejected
  clearBouncerCaches();
  const missingAlgKey = { ...key1.publicJwk };
  delete missingAlgKey.alg;
  activeKeys = [
    missingAlgKey,
    { kty: "EC", crv: "P-256", x: "abc", y: "def", kid: "key_1", alg: "ES256", use: "sig" },
  ];
  await assert.rejects(
    verifyIdToken(validJwt, {
      issuer: "https://bouncer.semistrict.com",
      audience: "https://browsish.example.com",
      expectedConfigId: "cfg_test123",
      nowSec,
      fetchFn: mockFetch,
    }),
    (err) => err instanceof BouncerError && err.code === "unknown_kid",
  );
}

// 4. Code exchange, refresh token rotation, and revoke
{
  clearBouncerCaches();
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

  const exchanged = await exchangeCode(cfg, {
    code: "code_xyz",
    codeVerifier: "ver_xyz",
    configId: "cfg_live",
    fetchFn: mockFetch,
  });
  assert.equal(exchanged.user.sub, "usr_member1");
  assert.equal(exchanged.refreshToken, "rt_1");
  assert.equal(tokenCalls[0].grant_type, "authorization_code");
  assert.equal(tokenCalls[0].code_verifier, "ver_xyz");

  const refreshed = await refreshSession(cfg, {
    refreshToken: "rt_1",
    fetchFn: mockFetch,
  });
  assert.equal(refreshed.refreshToken, "rt_2");
  assert.equal(tokenCalls[1].grant_type, "refresh_token");
  assert.equal(tokenCalls[1].config_id, "cfg_live");

  await assert.rejects(
    refreshSession(cfg, { refreshToken: "rt_revoked", fetchFn: mockFetch }),
    (err) => err instanceof BouncerError && err.code === "access_denied" && err.status === 403,
  );

  await revokeToken(cfg.issuer, "rt_2", mockFetch);
  assert.equal(revokedToken, "rt_2");
}

// 5. Signed cookies, domain separation, CSRF checks, and user-scoped instance IDs
{
  const secret = "test-shared-secret-32-bytes-minimum";
  const nowSec = 1_800_000_000;

  const stateCookie = await signOAuthStateCookie(secret, {
    state: "st_123",
    codeVerifier: "cv_456",
    configId: "cfg_789",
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
  clearBouncerCaches();
  const key = generateMlDsa65KeyPair("key_pq_1");
  const nowSec = Math.floor(Date.now() / 1000);
  const mockFetch = async () => Response.json({ keys: [key.publicJwk] });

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
  const atRes = await verifyAccessToken(pqAccessToken, {
    issuer: "https://bouncer.semistrict.com",
    audience: "https://browsish.example.com/mcp",
    nowSec,
    fetchFn: mockFetch,
  });
  assert.equal(atRes.user.sub, "usr_pq_user");
  assert.equal(atRes.clientId, "cli_test");
}

console.log("ALL Bouncer OIDC + auth + UI tests passed!");
