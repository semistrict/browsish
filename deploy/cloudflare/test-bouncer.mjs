import assert from "node:assert/strict";
import {
  generateUserInstanceId,
  isOwnedUserInstanceId,
  isSameOriginMutation,
  normalizeInstanceSlug,
} from "@browsish/control-plane/auth";
import {
  BouncerClient,
  BouncerError,
  WELL_KNOWN_BOUNCER_PATH,
  base64UrlEncode,
  createBouncerClientCache,
  generateOriginKeyPair,
} from "@bouncer/client";
import {
  bouncerClientFor,
  formatBouncerDisplayName,
  handleBouncerRequest,
  mcpBearerResource,
  resolveBouncerConfig,
} from "@browsish/control-plane/bouncer";
import {
  friendlyAuthError,
  renderBootingPage,
  renderLoginPage,
  renderQuotaExceededPage,
  renderWaitlistPage,
} from "@browsish/control-plane/ui";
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
    appearance: {
      style: "clean",
      radius: "lg",
      colorScheme: "auto",
      backgroundStyle: "gradient",
      fonts: {
        display: "Inter",
        sans: "Inter",
        mono: "JetBrains Mono",
      },
      light: {
        background: "#f8fafc",
        card: "#ffffff",
        primary: "#0284c7",
        accent: "#0369a1",
        border: "#cbd5e1",
      },
      dark: {
        background: "#070b14",
        card: "#0d1424",
        primary: "#0284c7",
        accent: "#38bdf8",
        border: "#1e293b",
      },
      iconUrl: `${ORIGIN}/icon-192.png`,
    },
    avatar: {
      style: "critter",
      styles: ["critter", "pixel", "bubbles"],
      shape: "circle",
    },
    waitlist: false,
    waitlistMode: "bouncer",
    admins: [],
    requestName: true,
    offlineAccess: true,
    nativeClients: true,
    deviceReturnUris: ["browsish://signed-in"],
    trustedClients: ["https://loopin.semistrict.com"],
    web: {
      basePath: "/auth",
      errorPath: "/",
      afterLogoutPath: "/?signed_out=1",
      deviceLogin: true,
      additionalResources: ["https://loopin.semistrict.com"],
      protectedResource: {
        resource: `${ORIGIN}/mcp`,
        scopesSupported: ["openid", "offline_access"],
        resourceName: "Browsish",
      },
    },
  });

  // Every configured light/dark color must be a strict #rrggbb hex string
  for (const mode of ["light", "dark"]) {
    for (const [key, value] of Object.entries(defaults.appearance[mode])) {
      assert.match(value, /^#[0-9a-f]{6}$/, `${mode}.${key}`);
    }
  }

  const custom = resolveBouncerConfig(
    envWith({
      BOUNCER_ORIGIN_SEED: ` ${originKey.seed}\n`,
      BOUNCER_ISSUER: "https://auth.example.org/",
      BOUNCER_WAITLIST: "true",
      BOUNCER_WAITLIST_MODE: "app",
      BOUNCER_ADMINS: "Alice@Acme.com, bob@acme.com; alice@acme.com",
    }),
    "http://localhost:8787",
  );
  assert.equal(custom.issuer, "https://auth.example.org");
  assert.deepEqual(custom.originKey, { seed: originKey.seed });
  assert.equal(custom.waitlist, true);
  assert.equal(custom.waitlistMode, "app");
  assert.deepEqual(custom.admins, ["alice@acme.com", "bob@acme.com"]);
  // Local dev: Bouncer cannot reach localhost, so it is a private app with no /mcp resource URL
  assert.equal(custom.privateApp, true);
  assert.equal(custom.web.protectedResource, undefined);
  assert.equal(custom.appearance?.iconUrl, undefined);

  // Without a seed the client has no origin key (the SDK refuses Bouncer routes, see 1b)
  for (const seed of [undefined, "", "  "]) {
    assert.equal(resolveBouncerConfig({ BOUNCER_ORIGIN_SEED: seed }, ORIGIN).originKey, undefined);
  }

  // Standalone deployments can disable Loopin cross-app delegation with LOOPIN_ORIGIN=none|off|false
  for (const disabled of ["none", "NONE", "off", "false", "disabled"]) {
    const standalone = resolveBouncerConfig(envWith({ LOOPIN_ORIGIN: disabled }), ORIGIN);
    assert.equal(standalone.trustedClients, undefined, disabled);
    assert.equal(standalone.web?.additionalResources, undefined, disabled);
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
  const wellKnownRes = await handleBouncerRequest(
    client,
    new Request(`${ORIGIN}${WELL_KNOWN_BOUNCER_PATH}`),
  );
  assert.equal(wellKnownRes.status, 200);
  const doc = await wellKnownRes.json();
  const openedPolicy = await bouncer.openPolicy(doc);
  assert.equal(openedPolicy.name, "Browsish");
  assert.deepEqual(openedPolicy.appearance, {
    style: "clean",
    radius: "lg",
    background_style: "gradient",
    fonts: {
      display: "Inter",
      sans: "Inter",
      mono: "JetBrains Mono",
    },
    light: {
      background: "#f8fafc",
      card: "#ffffff",
      primary: "#0284c7",
      accent: "#0369a1",
      border: "#cbd5e1",
    },
    dark: {
      background: "#070b14",
      card: "#0d1424",
      primary: "#0284c7",
      accent: "#38bdf8",
      border: "#1e293b",
    },
    icon_url: `${ORIGIN}/icon-192.png`,
  });
  assert.deepEqual(openedPolicy.avatar, {
    style: "critter",
    styles: ["critter", "pixel", "bubbles"],
  });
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

  // Sign-out only from browsish's own pages; it revokes and clears the local session cookie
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
  const logoutLocation = new URL(logout.headers.get("Location"), ORIGIN);
  assert.equal(logoutLocation.pathname, "/");
  assert.equal(logoutLocation.searchParams.get("signed_out"), "1");
  assert.deepEqual(bouncer.revoked, ["rt_1"]);
  assert.match(cookieHeader(logout), /__Host-bouncer_session=(;|$)/);
}

// 2b. Device sign-in for the desktop app: the web view polls, the user approves in their own
// browser, and the approving poll sets the session cookie in the polling page's jar
{
  const bouncer = new FakeBouncer();
  const client = new BouncerClient({
    ...resolveBouncerConfig(envWith(), ORIGIN),
    fetch: bouncer.fetch,
    cache: createBouncerClientCache(),
  });
  const nowSec = Math.floor(Date.now() / 1000);
  bouncer.onDeviceAuthorization = (form) => {
    assert.equal(form.get("client_id"), ORIGIN);
    assert.equal(form.get("scope"), "openid offline_access");
    assert.equal(form.get("return_uri"), "browsish://signed-in");
    assert.equal(form.get("device_name"), "Browsish for macOS");
    return Response.json({
      device_code: "dc_secret",
      user_code: "ABCD-EFGH",
      verification_uri: "https://bouncer.semistrict.com/device",
      verification_uri_complete: "https://bouncer.semistrict.com/device?code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    });
  };
  let approved = false;
  bouncer.onToken = (form) => {
    // The device grant is a native client's: PKCE-free and assertion-free, by client_id alone
    assert.equal(form.get("client_id"), ORIGIN);
    assert.equal(form.get("client_assertion"), null);
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
    assert.equal(form.get("device_code"), "dc_secret");
    if (!approved) return Response.json({ error: "authorization_pending" }, { status: 400 });
    return Response.json({
      access_token: "at_device",
      id_token: bouncer.signIdToken({
        aud: ORIGIN,
        sub: "usr_device1",
        iat: nowSec,
        exp: nowSec + 3600,
        app_role: "member",
        role: "member",
        roles: ["member"],
        waitlisted: false,
      }),
      refresh_token: "rt_device",
      expires_in: 3600,
    });
  };
  const ownPage = { "Content-Type": "application/json", Origin: ORIGIN };

  const start = await client.handleRequest(
    new Request(`${ORIGIN}/auth/device/start`, {
      method: "POST",
      headers: ownPage,
      body: JSON.stringify({ return_uri: "browsish://signed-in", device_name: "Browsish for macOS" }),
    }),
  );
  assert.equal(start.status, 200);
  const device = await start.json();
  assert.equal(device.user_code, "ABCD-EFGH");
  assert.equal(device.verification_uri_complete, "https://bouncer.semistrict.com/device?code=ABCD-EFGH");
  assert.equal(device.interval, 5);
  assert.ok(!JSON.stringify(device).includes("dc_secret"), "the device code stays sealed");

  const poll = (headers) =>
    client.handleRequest(
      new Request(`${ORIGIN}/auth/device/poll`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_token: device.device_token, interval: device.interval }),
      }),
    );
  const pending = await poll(ownPage);
  assert.deepEqual(await pending.json(), { status: "pending", interval: 5, slow_down: false });
  assert.deepEqual(pending.headers.getSetCookie(), []);

  approved = true;
  // Another site cannot poll a session cookie into this origin
  const forged = await poll({ "Content-Type": "application/json", Origin: "https://evil.example.com" });
  assert.equal(forged.status, 403);

  const done = await poll(ownPage);
  assert.equal(done.status, 200);
  const doneBody = await done.json();
  assert.equal(doneBody.status, "approved");
  assert.equal(doneBody.user.sub, "usr_device1");
  const cookie = done.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-bouncer_session="))
    .split(";")[0];
  const session = await client.getSession(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  assert.equal(session.user.sub, "usr_device1");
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
  // The desktop app's device sign-in: driven by the bridge, carrying return_to, escaped
  assert.ok(loginHtml.includes("__BROWSISH_NATIVE__"));
  assert.ok(loginHtml.includes("/auth/device/start"));
  assert.ok(loginHtml.includes('return_uri: "browsish://signed-in"'));
  assert.ok(loginHtml.includes('data-return-to="/"'));
  const returnHtml = await renderLoginPage({
    issuerHost: "bouncer.semistrict.com",
    waitlist: false,
    returnTo: 'https://browsish.example.com/i/b/?x="><script>',
  }).text();
  assert.ok(returnHtml.includes('data-return-to="https://browsish.example.com/i/b/?x=&quot;&gt;&lt;script&gt;"'));
  assert.equal(friendlyAuthError("expired_token"), "The sign-in code expired before it was approved. Please sign in again.");
  assert.equal(friendlyAuthError(null), null);

  // Extension auto-auth script: embedded when extensionIds provided and autoAuth not disabled
  assert.ok(!loginHtml.includes("browsish_auth_handoff"), "no auto-auth script when extensionIds omitted");
  const autoAuthHtml = await renderLoginPage({
    issuerHost: "bouncer.semistrict.com",
    waitlist: false,
    returnTo: "/b/",
    extensionIds: ["bckkdkglbcghhkppcpdigcpgjccdggig"],
  }).text();
  assert.ok(autoAuthHtml.includes("browsish_auth_handoff"));
  assert.ok(autoAuthHtml.includes("bckkdkglbcghhkppcpdigcpgjccdggig"));
  assert.ok(autoAuthHtml.includes("/auth/handoff?"));
  const disabledAutoAuthHtml = await renderLoginPage({
    issuerHost: "bouncer.semistrict.com",
    waitlist: false,
    extensionIds: ["bckkdkglbcghhkppcpdigcpgjccdggig"],
    autoAuth: false,
  }).text();
  assert.ok(!disabledAutoAuthHtml.includes("browsish_auth_handoff"));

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
  const bootHtml = await renderBootingPage({
    basePath: "/i/tok/",
    initialStage: "starting",
    initialDetail: "Starting your cloud Chromium container…",
    snapshotSizeBytes: 5 * 1024 * 1024,
    needsUpgrade: true,
  }).text();
  assert.ok(bootHtml.includes("5.0 MB profile"));
  assert.ok(bootHtml.includes("Updating image"));
  assert.ok(bootHtml.includes("_browsish/boot"));
  assert.ok(bootHtml.includes("_browsish/status"));

  const quotaHtml = await renderQuotaExceededPage({
    tier: "trial",
    limitMs: 600_000,
    usedMs: 600_000,
    remainingMs: 0,
    exhausted: true,
  }).text();
  assert.ok(quotaHtml.includes("Free trial limit reached"));
  assert.ok(quotaHtml.includes("/auth/logout"));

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
  const openedDocPolicy = await bouncer.openPolicy(doc);
  assert.equal(openedDocPolicy.v, 1);
  assert.equal(openedDocPolicy.name, "Browsish");
  assert.deepEqual(openedDocPolicy.admins, ["admin@acme.com"]);
  assert.equal(openedDocPolicy.request_name, true);
  assert.equal(openedDocPolicy.native_clients, true);
  assert.deepEqual(openedDocPolicy.device_return_uris, ["browsish://signed-in"]);
  assert.deepEqual(openedDocPolicy.trusted_clients, ["https://loopin.semistrict.com"]);
  assert.equal(openedDocPolicy.appearance?.style, "clean");
  assert.deepEqual(openedDocPolicy.avatar, {
    style: "critter",
    styles: ["critter", "pixel", "bubbles"],
  });

  // Display name resolution prefers Bouncer's first + last name.
  assert.equal(
    formatBouncerDisplayName({ given_name: "Ada", family_name: "Lovelace", name: "Ignored" }),
    "Ada Lovelace",
  );
  assert.equal(formatBouncerDisplayName({ name: "Grace Hopper", username: "grace" }), "Grace Hopper");
  assert.equal(formatBouncerDisplayName({ username: "ramon" }), "ramon");
  assert.equal(formatBouncerDisplayName({}), "");

  // Other paths fall through to browsish's own routing
  assert.equal(await client.handleRequest(new Request(`${ORIGIN}/`)), null);
  assert.equal(await client.handleRequest(new Request(`${ORIGIN}/i/tok/`)), null);

  const post = await client.handleRequest(new Request(url, { method: "POST" }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET, HEAD");
}

// 8. Cross-app delegation + seamless web handoff (/auth/handoff)
{
  const bouncer = new FakeBouncer();
  const cfg = resolveBouncerConfig(envWith(), ORIGIN);
  assert.deepEqual(cfg.web?.additionalResources, ["https://loopin.semistrict.com"]);
  const client = new BouncerClient({ ...cfg, fetch: bouncer.fetch, cache: createBouncerClientCache() });
  const nowSec = Math.floor(Date.now() / 1000);
  let handoffForm = null;
  bouncer.onToken = (form) => {
    handoffForm = Object.fromEntries(form.entries());
    return Response.json({
      access_token: "at_handoff",
      id_token: bouncer.signIdToken({
        aud: ORIGIN,
        sub: "usr_handoff",
        iat: nowSec,
        exp: nowSec + 3600,
        app_role: "member",
        role: "member",
        roles: ["member"],
        waitlisted: false,
        given_name: "Ada",
        family_name: "Lovelace",
        name: "Ada Lovelace",
      }),
      refresh_token: "rt_handoff",
      expires_in: 3600,
    });
  };
  const handoff = await client.handleRequest(
    new Request(`${ORIGIN}/auth/handoff?code=bhc_loopin_123&return_to=%2Fb%2F`, {
      headers: { "Sec-Fetch-Dest": "document" },
    }),
  );
  assert.equal(handoff.status, 302);
  assert.equal(handoff.headers.get("Location"), `${ORIGIN}/b/`);
  assert.equal(handoff.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(handoffForm.grant_type, "urn:bouncer:grant-type:handoff_code");
  assert.equal(handoffForm.code, "bhc_loopin_123");
  assert.equal(handoffForm.additional_resources, "https://loopin.semistrict.com");
  const sessionCookie = handoff.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-bouncer_session="));
  assert.ok(sessionCookie, "expected __Host-bouncer_session cookie from /auth/handoff");
  const session = await client.getSession(
    new Request(`${ORIGIN}/b/`, { headers: { cookie: sessionCookie.split(";")[0] } }),
  );
  assert.equal(session.user?.sub, "usr_handoff");
  assert.equal(session.user?.firstName, "Ada");
  assert.equal(session.user?.lastName, "Lovelace");
  assert.equal(session.user?.name, "Ada Lovelace");
}

console.log("ALL Bouncer OIDC + auth + UI tests passed!");
