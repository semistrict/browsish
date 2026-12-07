import assert from "node:assert/strict";
import {
  generateUserInstanceId,
  isOwnedUserInstanceId,
  isSameOriginMutation,
  normalizeInstanceSlug,
} from "./src/auth.ts";
import {
  BouncerClient,
  BouncerError,
  WELL_KNOWN_BOUNCER_PATH,
  base64UrlEncode,
  createBouncerClientCache,
  generateOriginKeyPair,
} from "@bouncer/client";
import { bouncerClientFor, mcpBearerResource, resolveBouncerConfig } from "./src/bouncer.ts";
import {
  renderDashboardPage,
  renderLoginPage,
  renderWaitlistPage,
} from "./src/ui.ts";
import {
  FakeBouncer,
  generateMlDsa65KeyPair,
  signMlDsa65Jwt,
} from "./test-support/fake-bouncer.mjs";

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ORIGIN = "https://browsish.example.com";
const originKey = await generateOriginKeyPair();
/** Worker env with this run's origin seed plus `extra`. */
const envWith = (extra = {}) => ({ BOUNCER_ORIGIN_SEED: originKey.seed, ...extra });

// 1. Config resolution: identity (origin key) + policy from Worker env
{
  const defaults = resolveBouncerConfig(envWith(), `${ORIGIN}/some/path`);
  assert.deepEqual(defaults, {
    issuer: "https://bouncer.semistrict.com",
    origin: ORIGIN,
    privateApp: false,
    originKey: { seed: originKey.seed },
    redirectUri: `${ORIGIN}/auth/callback`,
    name: "Browsish",
    waitlist: true,
    waitlistMode: "bouncer",
    admins: [],
    offlineAccess: true,
    web: {
      basePath: "/auth",
      errorPath: "/",
      protectedResource: {
        resource: `${ORIGIN}/mcp`,
        scopesSupported: ["openid", "offline_access"],
        resourceName: "Browsish",
      },
    },
  });

  const custom = resolveBouncerConfig(
    envWith({
      BOUNCER_ORIGIN_SEED: ` ${originKey.seed}\n`,
      BOUNCER_ISSUER: "https://auth.example.org/",
      BOUNCER_WAITLIST: "false",
      BOUNCER_WAITLIST_MODE: "app",
      BOUNCER_ADMINS: "Alice@Acme.com, bob@acme.com; alice@acme.com",
    }),
    "http://localhost:8787",
  );
  assert.equal(custom.issuer, "https://auth.example.org");
  assert.deepEqual(custom.originKey, { seed: originKey.seed });
  assert.equal(custom.waitlist, false);
  assert.equal(custom.waitlistMode, "app");
  assert.deepEqual(custom.admins, ["alice@acme.com", "bob@acme.com"]);
  // Local dev: Bouncer cannot reach localhost, so it is a private app with no /mcp resource URL
  assert.equal(custom.privateApp, true);
  assert.equal(custom.web.protectedResource, undefined);

  // Without a seed the client has no origin key (the SDK refuses Bouncer routes, see 1b)
  for (const seed of [undefined, "", "  "]) {
    assert.equal(resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: seed }, ORIGIN).originKey, undefined);
  }
}

// 1b. Without an origin seed: browsish's own routes still pass through, Bouncer routes fail loudly
{
  const unkeyed = bouncerClientFor({}, ORIGIN);
  assert.equal(unkeyed.issuer, "https://bouncer.semistrict.com");
  for (const path of ["/", "/i/tok/", "/api/browser", "/api/instances", "/mcp", "/manifest.webmanifest"]) {
    assert.equal(await unkeyed.handleRequest(new Request(`${ORIGIN}${path}`)), null, path);
  }
  for (const path of ["/auth/login", "/.well-known/bouncer.json"]) {
    await assert.rejects(
      unkeyed.handleRequest(new Request(`${ORIGIN}${path}`)),
      (err) => err instanceof BouncerError && err.code === "invalid_config",
      path,
    );
  }
}

// 1c. Public vs private origins: browsish's choice matches the SDK's, and a private app (local dev
// on http://localhost:8787) serves its routes and checks /mcp bearers for its client_id
{
  for (const [origin, privateApp] of [
    [ORIGIN, false],
    ["https://browsish.example.com:8443", true],
    ["http://localhost:8787", true],
    ["http://127.0.0.1:8787", true],
  ]) {
    const client = bouncerClientFor(envWith(), origin);
    assert.equal(client.privateApp, privateApp, origin);
    assert.equal(mcpBearerResource(client), privateApp ? undefined : `${origin}/mcp`, origin);
  }

  const local = "http://localhost:8787";
  const client = new BouncerClient({
    ...resolveBouncerConfig(envWith(), local),
    fetch: async (input) => {
      throw new Error(`must not hit the network: ${input}`);
    },
    cache: createBouncerClientCache(),
  });
  for (const path of ["/", "/i/tok/", "/mcp", "/.well-known/oauth-protected-resource"]) {
    assert.equal(await client.handleRequest(new Request(`${local}${path}`)), null, path);
  }
  const denied = await client.verifyBearerRequest(new Request(`${local}/mcp`), {
    resource: mcpBearerResource(client),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.response.status, 401);
}

// 2. Sign-in, session, refresh and sign-out through the SDK web layer with browsish's config
{
  const bouncer = new FakeBouncer();
  const client = new BouncerClient({
    ...resolveBouncerConfig(envWith(), ORIGIN),
    fetch: bouncer.fetch,
    cache: createBouncerClientCache(),
  });
  const doc = await client.getWellKnownBouncerJson();
  const cookieHeader = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const tokenGrants = [];
  let nowSec = Math.floor(Date.now() / 1000);
  /** When set, the next refresh grant is refused with this OAuth error and status. */
  let refuseRefresh = null;
  bouncer.onToken = (form) => {
    bouncer.verifyClientAssertion(form, doc);
    tokenGrants.push(form.get("grant_type"));
    const refresh = form.get("grant_type") === "refresh_token";
    if (refresh && refuseRefresh) {
      const { error, status } = refuseRefresh;
      refuseRefresh = null;
      return Response.json({ error, error_description: error }, { status });
    }
    return Response.json({
      access_token: "at_1",
      id_token: bouncer.signIdToken({
        aud: ORIGIN,
        sub: "usr_member1",
        iat: nowSec,
        exp: nowSec + 3600,
        app_role: "member",
        role: "member",
        roles: ["member"],
        waitlisted: false,
        preferred_username: refresh ? "member1-refreshed" : "member1",
      }),
      refresh_token: refresh ? "rt_2" : "rt_1",
      expires_in: 3600,
    });
  };
  async function signIn(returnTo) {
    const login = await client.handleRequest(
      new Request(`${ORIGIN}/auth/login?return_to=${encodeURIComponent(returnTo)}`),
    );
    assert.equal(login.status, 302);
    const authUrl = new URL(login.headers.get("Location"));
    assert.equal(`${authUrl.origin}${authUrl.pathname}`, "https://bouncer.semistrict.com/oauth/authorize");
    assert.equal(authUrl.searchParams.get("client_id"), ORIGIN);
    assert.equal(authUrl.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    const state = authUrl.searchParams.get("state");
    return client.handleRequest(
      new Request(`${ORIGIN}/auth/callback?code=code_xyz&state=${state}`, {
        headers: { cookie: cookieHeader(login) },
      }),
    );
  }

  const callback = await signIn("/i/some-browser/");
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("Location"), `${ORIGIN}/i/some-browser/`);
  assert.deepEqual(tokenGrants, ["authorization_code"]);
  const sessionCookie = callback.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-bouncer_session="));
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.match(sessionCookie, /Secure/);
  const cookie = sessionCookie.split(";")[0];

  const session = await client.getSession(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  assert.deepEqual(session.setCookie, []);
  assert.equal(session.user.sub, "usr_member1");
  assert.equal(session.user.isAdmin, false);
  assert.equal(session.user.username, "member1");

  // Open redirects are refused: an off-origin return_to lands on the origin itself
  const evil = await signIn("//evil.example.com/x");
  assert.equal(new URL(evil.headers.get("Location")).origin, ORIGIN);

  // A refused sign-in lands on the login page (web.errorPath) with bouncer_error and return_to
  const login = await client.handleRequest(new Request(`${ORIGIN}/auth/login?return_to=/i/b/`));
  const state = new URL(login.headers.get("Location")).searchParams.get("state");
  const denied = await client.handleRequest(
    new Request(`${ORIGIN}/auth/callback?error=access_denied&state=${state}`, {
      headers: { cookie: cookieHeader(login) },
    }),
  );
  const deniedUrl = new URL(denied.headers.get("Location"));
  assert.equal(`${deniedUrl.origin}${deniedUrl.pathname}`, `${ORIGIN}/`);
  assert.equal(deniedUrl.searchParams.get("bouncer_error"), "access_denied");
  assert.equal(deniedUrl.searchParams.get("return_to"), `${ORIGIN}/i/b/`);

  // After refreshAfterSec the session refreshes (signed refresh grant); refresh:false never does
  const realNow = Date.now;
  Date.now = () => realNow() + 301_000;
  nowSec += 301;
  try {
    const stale = new Request(`${ORIGIN}/i/x/`, { headers: { cookie } });
    const hot = await client.getSession(stale, { refresh: false });
    assert.equal(hot.user.username, "member1");
    assert.deepEqual(tokenGrants, ["authorization_code", "authorization_code"]);
    const refreshed = await client.getSession(stale);
    assert.equal(refreshed.user.username, "member1-refreshed");
    assert.equal(refreshed.setCookie.length, 1);
    assert.match(refreshed.setCookie[0], /^__Host-bouncer_session=/);
    assert.deepEqual(tokenGrants, ["authorization_code", "authorization_code", "refresh_token"]);

    // An app-side refusal (e.g. invalid_client while a rotated key propagates) keeps the session
    refuseRefresh = { error: "invalid_client", status: 401 };
    const kept = await client.getSession(stale);
    assert.equal(kept.user.sub, "usr_member1");
    assert.equal(kept.ended, false);
    assert.deepEqual(kept.setCookie, []);

    // A refused grant ends it, and says so (the login page shows "no longer active")
    refuseRefresh = { error: "invalid_grant", status: 400 };
    const ended = await client.getSession(stale);
    assert.equal(ended.user, null);
    assert.equal(ended.ended, true);
    assert.match(ended.setCookie[0], /^__Host-bouncer_session=;/);
  } finally {
    Date.now = realNow;
  }

  // Sign-out only from browsish's own pages; it revokes and goes through Bouncer's logout
  const forged = await client.handleRequest(
    new Request(`${ORIGIN}/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example.com" },
    }),
  );
  assert.equal(forged.status, 403);
  assert.deepEqual(bouncer.revoked, []);
  const logout = await client.handleRequest(
    new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { cookie, origin: ORIGIN } }),
  );
  assert.equal(logout.status, 303);
  assert.equal(new URL(logout.headers.get("Location")).pathname, "/oauth/logout");
  assert.deepEqual(bouncer.revoked, ["rt_1"]);
  assert.match(cookieHeader(logout), /__Host-bouncer_session=(;|$)/);
}

// 3. ML-DSA-65 (IETF JOSE AKP) ID Token verification (valid, tampered, wrong aud/exp/iat, key rotation, rejects ES256)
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

  const cfg = resolveBouncerConfig(envWith(), ORIGIN);
  const client = new BouncerClient({ ...cfg, fetch: mockFetch, cache: createBouncerClientCache() });
  const nowSec = Math.floor(Date.now() / 1000);
  const baseClaims = {
    iss: "https://bouncer.semistrict.com",
    aud: ORIGIN,
    sub: "usr_abc123",
    exp: nowSec + 3600,
    iat: nowSec,
    role: "admin",
    roles: ["admin"],
    permissions: ["*"],
    waitlisted: false,
    preferred_username: "ramon",
  };
  const sign = (secretKey, kid, claims) =>
    signMlDsa65Jwt(secretKey, { alg: "ML-DSA-65", typ: "JWT", kid }, claims);

  const validJwt = sign(key1.secretKey, "key_1", baseClaims);
  const verified = await client.verifyIdToken(validJwt);
  assert.equal(verified.sub, "usr_abc123");
  assert.equal(verified.role, "admin");
  assert.equal(verified.waitlisted, false);
  assert.equal(verified.preferred_username, "ramon");
  assert.equal(jwksFetches, 1);

  // Tampered signature must fail
  const tamperedJwt = validJwt.slice(0, -4) + (validJwt.endsWith("AAAA") ? "BBBB" : "AAAA");
  await assert.rejects(
    client.verifyIdToken(tamperedJwt),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Tampered payload must fail ML-DSA-65 verification
  const tamperedPayloadJwt = validJwt.replace(
    validJwt.split(".")[1],
    base64UrlEncode(new TextEncoder().encode(JSON.stringify({ ...baseClaims, sub: "evil" }))),
  );
  await assert.rejects(
    client.verifyIdToken(tamperedPayloadJwt),
    (err) => err instanceof BouncerError && err.code === "invalid_signature",
  );

  // Legacy ES256 algorithm must be rejected
  const legacyEs256Header = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "key_1" })),
  );
  const legacyEs256Jwt = `${legacyEs256Header}.${validJwt.split(".")[1]}.${validJwt.split(".")[2]}`;
  await assert.rejects(
    client.verifyIdToken(legacyEs256Jwt),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Wrong audience must fail
  await assert.rejects(
    client.verifyIdToken(sign(key1.secretKey, "key_1", { ...baseClaims, aud: "https://other.example.com" })),
    (err) => err instanceof BouncerError && err.code === "invalid_audience",
  );

  // Expired beyond 60s skew must fail
  await assert.rejects(
    client.verifyIdToken(sign(key1.secretKey, "key_1", { ...baseClaims, exp: nowSec - 61 })),
    (err) => err instanceof BouncerError && err.code === "token_expired",
  );

  // Future iat beyond the 60s skew must fail (well beyond it: nowSec was taken earlier)
  await assert.rejects(
    client.verifyIdToken(sign(key1.secretKey, "key_1", { ...baseClaims, iat: nowSec + 600 })),
    (err) => err instanceof BouncerError && err.code === "invalid_token",
  );

  // Key rotation: unknown kid forces one JWKS refresh and succeeds
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const rotatedRes = await client.verifyIdToken(sign(key2.secretKey, "key_2", baseClaims));
  assert.equal(rotatedRes.sub, "usr_abc123");
  assert.equal(jwksFetches, 2);

  // JWKS entry without alg: "ML-DSA-65" or kty: "AKP" must be rejected
  const missingAlgKey = { ...key1.publicJwk };
  delete missingAlgKey.alg;
  activeKeys = [
    missingAlgKey,
    { kty: "EC", crv: "P-256", x: "abc", y: "def", kid: "key_1", alg: "ES256", use: "sig" },
  ];
  const freshClient = new BouncerClient({ ...cfg, fetch: mockFetch, cache: createBouncerClientCache() });
  await assert.rejects(
    freshClient.verifyIdToken(validJwt),
    (err) => err instanceof BouncerError && err.code === "unknown_kid",
  );
}

// 5. CSRF checks for browsish's own mutating routes, and user-scoped instance IDs
{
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

  const session = {
    sub: "usr_1234567890abcdef",
    appRole: "admin",
    role: "admin",
    roles: ["admin"],
    permissions: [],
    isAdmin: true,
    waitlisted: false,
    username: "ramon",
  };
  const dashHtml = await renderDashboardPage({
    session,
    issuerHost: "bouncer.semistrict.com",
    initialBrowser: {
      slug: "default",
      instanceId: "u-1234567890-browser",
      label: "Browser </script><script>evil()</script>",
      startUrl: null,
      createdAt: 1_800_000_000_000,
      lastOpenedAt: 1_800_000_000_000,
      owned: true,
      readWriteUrl: "https://browsish.example.com/i/rw-tok/",
      readUrl: "https://browsish.example.com/i/r-tok/",
    },
  }).text();
  assert.ok(dashHtml.includes("pill-admin"));
  assert.ok(dashHtml.includes("ramon"));
  assert.ok(dashHtml.includes("/auth/logout"));
  assert.ok(dashHtml.includes("Reset data dir"));
  assert.ok(!dashHtml.includes("+ New browser"));
  assert.ok(dashHtml.includes("entering-overlay"));
  assert.ok(dashHtml.includes("u-1234567890-browser"));
  assert.ok(!dashHtml.includes("</script><script>evil()"));

  const waitHtml = await renderWaitlistPage({
    session: { ...session, waitlisted: true, isAdmin: false },
    issuerHost: "bouncer.semistrict.com",
  }).text();
  assert.ok(waitHtml.includes("waitlist"));
  assert.ok(waitHtml.includes("/auth/logout"));
}

// 7. /.well-known/bouncer.json: origin key + policy sealed to Bouncer
{
  const bouncer = new FakeBouncer();
  const cfg = resolveBouncerConfig(envWith({ BOUNCER_ADMINS: "admin@acme.com" }), ORIGIN);
  const client = new BouncerClient({ ...cfg, fetch: bouncer.fetch, cache: createBouncerClientCache() });
  const url = `${ORIGIN}${WELL_KNOWN_BOUNCER_PATH}`;
  assert.equal(WELL_KNOWN_BOUNCER_PATH, "/.well-known/bouncer.json");

  const res = await client.handleRequest(new Request(url));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(res.headers.get("Location"), null);
  const body = await res.text();
  assert.ok(!body.includes(originKey.seed), "bouncer.json must not leak the origin seed");
  assert.ok(!body.includes("admin@acme.com"), "admins are only readable by Bouncer");
  const doc = JSON.parse(body);
  assert.equal(doc.keys[0].alg, "ML-DSA-65");
  assert.deepEqual(Object.keys(doc), ["origin", "keys", "policy"]);
  assert.equal(doc.origin, ORIGIN);
  assert.deepEqual(doc.keys, [
    { kid: originKey.kid, alg: "ML-DSA-65", use: "sig", public_key: originKey.publicKey },
  ]);
  assert.equal(doc.policy.alg, "ML-KEM-768+A256GCM");
  assert.equal(doc.policy.kid, bouncer.kemJwk.kid);
  assert.deepEqual(await bouncer.openPolicy(doc), {
    v: 1,
    name: "Browsish",
    waitlist: true,
    admins: ["admin@acme.com"],
  });

  // Other paths fall through to browsish's own routing
  assert.equal(await client.handleRequest(new Request(`${ORIGIN}/`)), null);
  assert.equal(await client.handleRequest(new Request(`${ORIGIN}/i/tok/`)), null);

  const post = await client.handleRequest(new Request(url, { method: "POST" }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET, HEAD");
}

console.log("ALL Bouncer OIDC + auth + UI tests passed!");
