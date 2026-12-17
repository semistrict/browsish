import {
  base64UrlDecode,
  CLIENT_ASSERTION_TYPE,
  decodeBase64UrlJson,
  generateOriginKeyPair,
  type BouncerWellKnownDocument,
} from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";
import {
  createTestBouncerIdentity,
  oauthError,
  postJson,
  signInExtension,
  tokenResponse,
} from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** The published extension, the only origin in `EXTENSION_ORIGINS`. */
const EXTENSION_ORIGIN = "chrome-extension://bckkdkglbcghhkppcpdigcpgjccdggig";

describe("/.well-known/bouncer.json", () => {
  it("publishes loopin's ML-DSA-65 key and its policy sealed to Bouncer, without auth", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");

    const doc = (await res.json()) as BouncerWellKnownDocument;
    expect(Object.keys(doc).sort()).toEqual(["keys", "origin", "policy"]);
    expect(doc.origin).toBe(env.BOUNCER_ORIGIN);
    const expectedKey = (await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED })).wellKnownKey;
    expect(doc.keys).toEqual([expectedKey]);
    expect(doc.keys[0]!.alg).toBe("ML-DSA-65");
    expect(await bouncer.unsealPolicy(doc.policy!, env.BOUNCER_ORIGIN)).toEqual({
      v: 1,
      name: "loopin",
      native_clients: true,
      trusted_clients: ["https://browsish.semistrict.com"],
      appearance: {
        style: "clean",
        radius: "lg",
        color_scheme: "auto",
        background_style: "mesh",
        fonts: {
          display: "Bricolage Grotesque",
          sans: "Inter",
          mono: "JetBrains Mono",
        },
        light: {
          background: "#f2f2f5",
          card: "#ffffff",
          primary: "#2563eb",
          accent: "#16a34a",
          border: "#dcdce2",
        },
        dark: {
          background: "#0a0b0e",
          card: "#13151b",
          primary: "#3b82f6",
          accent: "#22c55e",
          border: "#262a35",
        },
        icon_url: `${env.BOUNCER_ORIGIN}/icon.png`,
      },
    });
  });

  it("answers HEAD with the same headers and no body", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`, { method: "HEAD" }),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.text()).toBe("");
  });

  it("fails bouncer.json and sign-in when the origin seed secret is missing", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const brokenEnv = { ...env, BOUNCER_ORIGIN_SEED: "" };

    const wellKnown = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`),
      brokenEnv,
      ctx,
    );
    expect(wellKnown.status).toBe(500);
    const start = await handler.fetch!(postJson("/auth/device/start", {}), brokenEnv, ctx);
    expect(start.status).toBe(500);
  });
});

describe("MCP protected resource metadata", () => {
  it("is served at the root and the /mcp-suffixed RFC 9728 paths", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}${path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${env.BOUNCER_ORIGIN}/mcp`,
        authorization_servers: [env.BOUNCER_ISSUER],
        scopes_supported: ["openid"],
        bearer_methods_supported: ["header"],
      });
    }
  });
});

describe("/mcp bearer auth", () => {
  function mcpToolsList(token: string): Request<unknown, IncomingRequestCfProperties> {
    return new Request(`${env.BOUNCER_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }) as Request<unknown, IncomingRequestCfProperties>;
  }

  it("accepts an opaque bat_ access token by introspecting it with the app token", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const res = await handler.fetch!(mcpToolsList(bouncer.issueOpaqueAccessToken("usr_opaque")), env, ctx);
    expect(res.status).toBe(200);
    expect(bouncer.introspectionRequests).toHaveLength(1);
    expect(bouncer.introspectionRequests[0]!.authorization).toBe("Bearer bapp_test");
    expect(bouncer.introspectionRequests[0]!.form.get("resource")).toBe(`${env.BOUNCER_ORIGIN}/mcp`);
    // The app token came from a client_credentials grant signed with loopin's origin key.
    const appTokenRequest = bouncer.tokenRequests.find((f) => f.get("grant_type") === "client_credentials");
    expect(appTokenRequest?.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);
  });

  it("rejects an opaque token Bouncer reports inactive", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const res = await handler.fetch!(mcpToolsList("bat_unknown"), env, ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer error="invalid_token", error_description="The access token is invalid or expired", resource_metadata="${env.BOUNCER_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });
});

describe("extension token-mode session", () => {
  it("answers CORS preflights for the published extension only", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const preflight = (origin: string) =>
      handler.fetch!(
        new Request(`${env.BOUNCER_ORIGIN}/auth/refresh`, {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization",
          },
        }),
        env,
        ctx,
      );

    const allowed = await preflight(EXTENSION_ORIGIN);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(EXTENSION_ORIGIN);
    expect(allowed.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");

    const other = await preflight("chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("serves cookie sign-in routes for admin web pages", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const loginRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/auth/login?return_to=%2Fadmin%2Freports`),
      env,
      ctx,
    );
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("Location")).toContain(`${env.BOUNCER_ISSUER}/oauth/authorize`);
  });

  it("signs in through device login as loopin's native client, with CORS for the extension", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const fromExtension = { Origin: EXTENSION_ORIGIN };

    const startRes = await handler.fetch!(postJson("/auth/device/start", {}, fromExtension), env, ctx);
    expect(startRes.status).toBe(200);
    expect(startRes.headers.get("Access-Control-Allow-Origin")).toBe(EXTENSION_ORIGIN);
    const start = (await startRes.json()) as Record<string, unknown>;
    expect(start).toEqual({
      user_code: "TEST-1",
      verification_uri: `${env.BOUNCER_ISSUER}/device`,
      verification_uri_complete: `${env.BOUNCER_ISSUER}/device?code=TEST-1`,
      expires_in: 600,
      interval: 5,
      device_token: expect.stringMatching(/^bws1\./),
    });

    const poll = async () =>
      (await handler.fetch!(
        postJson("/auth/device/poll", { device_token: start.device_token, interval: 5, mode: "token" }, fromExtension),
        env,
        ctx,
      )).json();

    expect(await poll()).toEqual({ status: "pending", interval: 5, slow_down: false });
    bouncer.approveDevice("TEST-1", "usr_device");
    expect(await poll()).toMatchObject({
      status: "approved",
      session: expect.stringMatching(/^bws1\./),
      refresh_at: expect.any(Number),
      user: { sub: "usr_device", appRole: "member", isAdmin: false },
    });

    expect(bouncer.tokenRequests).toHaveLength(2);
    for (const form of bouncer.tokenRequests) {
      expect(Object.fromEntries(form)).toEqual({
        grant_type: DEVICE_GRANT,
        device_code: expect.stringMatching(/^dc_/),
        client_id: env.BOUNCER_ORIGIN,
      });
    }
  });

  it("refreshes with a client assertion signed by the published origin key", async () => {
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => tokenResponse(bouncer.signIdToken("usr_refresh"), "rt_rotated"),
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const session = await signInExtension(handler, bouncer, "usr_refresh");

    const res = await handler.fetch!(
      postJson("/auth/refresh", {}, { Authorization: `Bearer ${session}` }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: string; user: { sub: string } };
    expect(body.user.sub).toBe("usr_refresh");
    expect(body.session).not.toBe(session);

    const form = bouncer.tokenRequests.at(-1)!;
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("rt_usr_refresh");
    expect(form.get("client_id")).toBe(env.BOUNCER_ORIGIN);
    expect(form.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);

    const [headerB64, payloadB64, signatureB64] = form.get("client_assertion")!.split(".");
    const originKey = await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED });
    expect(decodeBase64UrlJson(headerB64!)).toEqual({ alg: "ML-DSA-65", typ: "JWT", kid: originKey.kid });
    expect(decodeBase64UrlJson(payloadB64!)).toMatchObject({
      iss: env.BOUNCER_ORIGIN,
      sub: env.BOUNCER_ORIGIN,
      aud: `${env.BOUNCER_ISSUER}/oauth/token`,
    });
    expect(
      ml_dsa65.verify(
        base64UrlDecode(signatureB64!),
        new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        base64UrlDecode(originKey.publicKey),
      ),
    ).toBe(true);
  });

  it("ends the session with a 401 when Bouncer refuses the refresh token", async () => {
    const bouncer = await createTestBouncerIdentity({ onTokenRequest: () => oauthError("invalid_grant") });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const session = await signInExtension(handler, bouncer, "usr_revoked");

    const res = await handler.fetch!(
      postJson("/auth/refresh", {}, { Authorization: `Bearer ${session}` }),
      env,
      ctx,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "session_ended" });
  });

  it("takes isAdmin from app_role, never from an org-scoped role", async () => {
    // An app admin acting as an org member, then an org admin who is only an app member.
    const roleClaims: Record<string, unknown>[] = [
      { role: "member", roles: ["member"], app_role: "admin" },
      { role: "admin", roles: ["admin"], app_role: "member", org_id: "org_test" },
    ];
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => tokenResponse(bouncer.signIdToken("usr_roles", roleClaims.shift()!), "rt_next"),
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const session = await signInExtension(handler, bouncer, "usr_roles");
    const refreshUser = async () => {
      const res = await handler.fetch!(
        postJson("/auth/refresh", {}, { Authorization: `Bearer ${session}` }),
        env,
        ctx,
      );
      return ((await res.json()) as { user: Record<string, unknown> }).user;
    };

    expect(await refreshUser()).toMatchObject({ role: "member", appRole: "admin", isAdmin: true });
    expect(await refreshUser()).toMatchObject({ role: "admin", appRole: "member", isAdmin: false });
  });

  it("logs out with the bearer session and returns Bouncer's logout URL", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const session = await signInExtension(handler, bouncer, "usr_logout");

    const res = await handler.fetch!(
      postJson("/auth/logout", {}, { Authorization: `Bearer ${session}` }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      logged_out: true,
      logout_url: `${env.BOUNCER_ISSUER}/oauth/logout?client_id=${encodeURIComponent(env.BOUNCER_ORIGIN)}&post_logout_redirect_uri=${encodeURIComponent(`${env.BOUNCER_ORIGIN}/`)}`,
    });
  });

  it("rejects /ws without a valid session token", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    for (const query of ["", "?session_token=bws1.not-a-session"]) {
      const res = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}/ws${query}`), env, ctx);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "session_ended", message: "Missing or expired loopin session" });
    }
  });
});
