import { base64UrlDecode, base64UrlEncode, type JwksDocument, type SealedPolicy } from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { env } from "cloudflare:test";

const encoder = new TextEncoder();

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export function oauthError(error: string, status = 400): Response {
  return Response.json({ error, error_description: `test ${error}` }, { status });
}

export function tokenResponse(idToken: string, refreshToken: string): Response {
  return Response.json({
    access_token: "at_test",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid offline_access",
    id_token: idToken,
    refresh_token: refreshToken,
  });
}

/**
 * A stand-in Bouncer for tests: an ML-DSA-65 signing key (ID and access tokens), an ML-KEM-768
 * policy encryption key, and a `fetch` serving its JWKS, device authorization, token, and
 * introspection endpoints. Device codes approved with `approveDevice` complete at `/oauth/token`,
 * as does the app's `client_credentials` grant (its app token); any other token request goes to
 * `onTokenRequest` (default: `invalid_grant`). Opaque access tokens from `issueOpaqueAccessToken`
 * are active at `/oauth/introspect` for the app token.
 */
export async function createTestBouncerIdentity(
  options: { onTokenRequest?: (form: URLSearchParams) => Response | Promise<Response> } = {},
) {
  const sigKeys = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const kemKeys = ml_kem768.keygen();
  const suffix = crypto.randomUUID().slice(0, 8);
  const sigKid = `test-sig-${suffix}`;
  const kemKid = `test-kem-${suffix}`;
  const jwks: JwksDocument = {
    keys: [
      { kty: "AKP", alg: "ML-DSA-65", use: "sig", kid: sigKid, pub: base64UrlEncode(sigKeys.publicKey) },
      { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: kemKid, pub: base64UrlEncode(kemKeys.publicKey) },
    ],
  };

  function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>): string {
    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ ...header, kid: sigKid })));
    const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    const signature = ml_dsa65.sign(encoder.encode(`${headerB64}.${payloadB64}`), sigKeys.secretKey);
    return `${headerB64}.${payloadB64}.${base64UrlEncode(signature)}`;
  }

  function signIdToken(sub: string, extraClaims: Record<string, unknown> = {}): string {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", typ: "JWT" },
      {
        iss: env.BOUNCER_ISSUER,
        aud: env.BOUNCER_ORIGIN,
        sub,
        role: "member",
        roles: ["member"],
        permissions: [],
        iat: nowSec,
        exp: nowSec + 3600,
        ...extraClaims,
      },
    );
  }

  function signAccessToken(
    sub: string,
    actorType: "user" | "agent" = "user",
    extraClaims: Record<string, unknown> = {},
  ): string {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", typ: "at+jwt" },
      {
        iss: env.BOUNCER_ISSUER,
        aud: `${env.BOUNCER_ORIGIN}/mcp`,
        sub,
        client_id: "dcr_test_client",
        scope: "openid",
        actor_type: actorType,
        role: "member",
        roles: ["member"],
        permissions: [],
        app_role: "member",
        iat: nowSec,
        exp: nowSec + 3600,
        ...extraClaims,
      },
    );
  }

  /** Opens a policy sealed to this Bouncer's ML-KEM-768 key (docs/app-protocol.md). */
  async function unsealPolicy(sealed: SealedPolicy, origin: string): Promise<unknown> {
    if (sealed.alg !== "ML-KEM-768+A256GCM" || sealed.kid !== kemKid) {
      throw new Error(`policy sealed to an unexpected key: ${sealed.alg} ${sealed.kid}`);
    }
    const sharedSecret = ml_kem768.decapsulate(base64UrlDecode(sealed.ek), kemKeys.secretKey);
    const ikm = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode(`bouncer-policy-v1:${origin}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(sealed.iv), additionalData: encoder.encode(origin) },
      key,
      base64UrlDecode(sealed.ct),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  const tokenRequests: URLSearchParams[] = [];
  const APP_TOKEN = "bapp_test";
  /** Opaque access token -> its introspection claims. */
  const opaqueTokens = new Map<string, Record<string, unknown>>();
  const introspectionRequests: Array<{ authorization: string | null; form: URLSearchParams }> = [];

  /** Mints an opaque `bat_` access token for `sub` (defaults to loopin's MCP resource). */
  function issueOpaqueAccessToken(
    sub: string,
    aud = `${env.BOUNCER_ORIGIN}/mcp`,
    extraClaims: Record<string, unknown> = {},
  ): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const token = `bat_${crypto.randomUUID()}`;
    opaqueTokens.set(token, {
      iss: env.BOUNCER_ISSUER,
      aud,
      sub,
      client_id: aud === env.BOUNCER_ORIGIN ? env.BOUNCER_ORIGIN : "dcr_test_client",
      scope: "openid offline_access",
      actor_type: "user",
      role: "member",
      roles: ["member"],
      permissions: [],
      app_role: "member",
      iat: nowSec,
      exp: nowSec + 3600,
      ...extraClaims,
    });
    return token;
  }

  /** user_code -> device_code for every device login started, and device_code -> approving sub/claims. */
  const deviceCodes = new Map<string, string>();
  const approvals = new Map<string, { sub: string; extraClaims?: Record<string, unknown> }>();

  /** Approves the device login showing `userCode` as `sub`. */
  function approveDevice(
    userCode: string,
    sub: string,
    extraClaims?: Record<string, unknown>,
  ): void {
    const deviceCode = deviceCodes.get(userCode);
    if (!deviceCode) throw new Error(`no device login with user code ${userCode}`);
    approvals.set(deviceCode, { sub, extraClaims });
  }

  function token(form: URLSearchParams): Response | Promise<Response> {
    if (form.get("grant_type") === DEVICE_GRANT) {
      const approved = approvals.get(form.get("device_code") ?? "");
      return approved
        ? tokenResponse(signIdToken(approved.sub, approved.extraClaims), `rt_${approved.sub}`)
        : oauthError("authorization_pending");
    }
    if (form.get("grant_type") === "client_credentials") {
      return Response.json({ access_token: APP_TOKEN, token_type: "Bearer", expires_in: 600 });
    }
    return options.onTokenRequest ? options.onTokenRequest(form) : oauthError("invalid_grant");
  }

  const mockFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/jwks.json") {
      return Response.json(jwks);
    }
    if (pathname === "/oauth/device_authorization") {
      const userCode = `TEST-${deviceCodes.size + 1}`;
      deviceCodes.set(userCode, `dc_${crypto.randomUUID()}`);
      return Response.json({
        device_code: deviceCodes.get(userCode),
        user_code: userCode,
        verification_uri: `${env.BOUNCER_ISSUER}/device`,
        verification_uri_complete: `${env.BOUNCER_ISSUER}/device?code=${userCode}`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (pathname === "/oauth/introspect") {
      const form = new URLSearchParams(await request.text());
      const authorization = request.headers.get("Authorization");
      introspectionRequests.push({ authorization, form });
      if (authorization !== `Bearer ${APP_TOKEN}`) return oauthError("invalid_client", 401);
      const claims = opaqueTokens.get(form.get("token") ?? "");
      return Response.json(
        claims && claims.aud === form.get("resource")
          ? { active: true, token_type: "Bearer", ...claims }
          : { active: false },
      );
    }
    if (pathname === "/oauth/token") {
      const form = new URLSearchParams(await request.text());
      tokenRequests.push(form);
      return token(form);
    }
    return new Response("Not found", { status: 404 });
  };

  return {
    sigKid,
    signIdToken,
    signAccessToken,
    unsealPolicy,
    approveDevice,
    issueOpaqueAccessToken,
    tokenRequests,
    introspectionRequests,
    mockFetch,
  };
}

type Handler = ExportedHandler<Env>;
const testCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** POSTs JSON to one of loopin's routes, as the extension does. */
export function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request<unknown, IncomingRequestCfProperties> {
  return new Request(`${env.BOUNCER_ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

/**
 * Signs the extension in as `sub` through loopin's token-mode device login and returns the
 * session token it would store.
 */
export async function signInExtension(
  handler: Handler,
  bouncer: { approveDevice(userCode: string, sub: string): void },
  sub: string,
): Promise<string> {
  const startRes = await handler.fetch!(postJson("/auth/device/start", {}), env, testCtx);
  const start = (await startRes.json()) as { user_code: string; device_token: string };
  bouncer.approveDevice(start.user_code, sub);
  const pollRes = await handler.fetch!(
    postJson("/auth/device/poll", { device_token: start.device_token, mode: "token" }),
    env,
    testCtx,
  );
  const poll = (await pollRes.json()) as { status: string; session: string };
  if (poll.status !== "approved") throw new Error(`device login did not complete: ${JSON.stringify(poll)}`);
  return poll.session;
}
