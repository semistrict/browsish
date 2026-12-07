// An in-process stand-in for Bouncer's side of docs/app-protocol.md, for tests:
// it publishes a JWKS (ML-DSA-65 signing key + ML-KEM-768 policy encryption
// key), signs ID and access tokens, opens the policy an app sealed into its
// bouncer.json, checks the client assertions an app sends to /oauth/token,
// issues app tokens (`bapp_`) and opaque access tokens (`bat_`), and answers
// RFC 7662 introspection for them.

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { CLIENT_ASSERTION_TYPE, base64UrlDecode, base64UrlEncode } from "@bouncer/client";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function randomBytes(n) {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

function decodeJson(b64) {
  return JSON.parse(decoder.decode(base64UrlDecode(b64)));
}

/** A fresh ML-DSA-65 key pair with its JWKS entry. */
export function generateMlDsa65KeyPair(kid) {
  const kp = ml_dsa65.keygen(randomBytes(32));
  return {
    kid,
    secretKey: kp.secretKey,
    publicJwk: { kty: "AKP", alg: "ML-DSA-65", use: "sig", kid, pub: base64UrlEncode(kp.publicKey) },
  };
}

/** A compact ML-DSA-65 JWS over `header` and `claims`. */
export function signMlDsa65Jwt(secretKey, header, claims) {
  const signingInput = `${base64UrlEncode(encoder.encode(JSON.stringify(header)))}.${base64UrlEncode(
    encoder.encode(JSON.stringify(claims)),
  )}`;
  const sig = ml_dsa65.sign(encoder.encode(signingInput), secretKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export class FakeBouncer {
  constructor({ issuer = "https://bouncer.semistrict.com" } = {}) {
    this.issuer = issuer;
    this.signingKey = generateMlDsa65KeyPair("fake_sig_1");
    const kem = ml_kem768.keygen(randomBytes(64));
    this.kemSecretKey = kem.secretKey;
    this.kemJwk = {
      kty: "AKP",
      alg: "ML-KEM-768",
      use: "enc",
      kid: "kem_fake_1",
      pub: base64UrlEncode(kem.publicKey),
    };
    /** Every request this fake served, as `{ url, method, form }`. */
    this.requests = [];
    /** `(form: URLSearchParams) => Response` for `POST /oauth/token`. */
    this.onToken = () => Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    /** `(form: URLSearchParams) => Response` for `POST /oauth/device_authorization` (RFC 8628). */
    this.onDeviceAuthorization = () => Response.json({ error: "unauthorized_client" }, { status: 400 });
    this.revoked = [];
    /** The app's bouncer.json; set it to let the app get app tokens (client_credentials). */
    this.appDocument = null;
    /** Opaque access token -> its claims. */
    this.opaqueTokens = new Map();
    this.appTokens = new Set();
    this.fetch = this.fetch.bind(this);
  }

  jwks() {
    return { keys: [this.signingKey.publicJwk, this.kemJwk] };
  }

  signIdToken(claims) {
    return signMlDsa65Jwt(
      this.signingKey.secretKey,
      { alg: "ML-DSA-65", typ: "JWT", kid: this.signingKey.kid },
      { iss: this.issuer, ...claims },
    );
  }

  signAccessToken(claims) {
    return signMlDsa65Jwt(
      this.signingKey.secretKey,
      { alg: "ML-DSA-65", typ: "at+jwt", kid: this.signingKey.kid },
      { iss: this.issuer, ...claims },
    );
  }

  /** An opaque `bat_` access token standing for `claims` (iss filled in). */
  issueOpaqueAccessToken(claims) {
    const token = `bat_${base64UrlEncode(randomBytes(16))}`;
    this.opaqueTokens.set(token, { iss: this.issuer, ...claims });
    return token;
  }

  async fetch(input, init = {}) {
    const url = String(input);
    const method = init.method ?? "GET";
    const form = typeof init.body === "string" ? new URLSearchParams(init.body) : null;
    this.requests.push({ url, method, form });
    if (url === `${this.issuer}/.well-known/jwks.json`) {
      return Response.json(this.jwks());
    }
    if (url === `${this.issuer}/oauth/token` && method === "POST") {
      if (form.get("grant_type") === "client_credentials" && this.appDocument) {
        this.verifyClientAssertion(form, this.appDocument);
        const token = `bapp_${base64UrlEncode(randomBytes(16))}`;
        this.appTokens.add(token);
        return Response.json({ access_token: token, token_type: "Bearer", expires_in: 600 });
      }
      return this.onToken(form);
    }
    if (url === `${this.issuer}/oauth/introspect` && method === "POST") {
      const auth = new Headers(init.headers).get("Authorization") ?? "";
      if (!this.appTokens.has(auth.replace(/^Bearer /, ""))) {
        return Response.json({ error: "invalid_token" }, { status: 401 });
      }
      const claims = this.opaqueTokens.get(form.get("token"));
      return Response.json(
        claims && claims.aud === form.get("resource")
          ? { active: true, token_type: "Bearer", ...claims }
          : { active: false },
      );
    }
    if (url === `${this.issuer}/oauth/device_authorization` && method === "POST") {
      return this.onDeviceAuthorization(form);
    }
    if (url === `${this.issuer}/oauth/revoke` && method === "POST") {
      this.revoked.push(form.get("token"));
      return new Response("", { status: 200 });
    }
    throw new Error(`FakeBouncer: unexpected ${method} ${url}`);
  }

  /** The policy plaintext an app sealed into `doc` (its bouncer.json), as Bouncer reads it. */
  async openPolicy(doc) {
    const sealed = doc.policy;
    if (sealed.alg !== "ML-KEM-768+A256GCM" || sealed.kid !== this.kemJwk.kid) {
      throw new Error(`FakeBouncer: policy sealed to ${sealed.alg}/${sealed.kid}`);
    }
    const sharedSecret = ml_kem768.decapsulate(base64UrlDecode(sealed.ek), this.kemSecretKey);
    const ikm = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode(`bouncer-policy-v1:${doc.origin}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(sealed.iv), additionalData: encoder.encode(doc.origin) },
      key,
      base64UrlDecode(sealed.ct),
    );
    return JSON.parse(decoder.decode(plaintext));
  }

  /**
   * Checks a token request's RFC 7523 client assertion against the app's `bouncer.json` keys and
   * returns its `{ header, claims }`; throws when it is missing, mis-signed, or not for `origin` and this issuer.
   */
  verifyClientAssertion(form, doc) {
    if (form.get("client_assertion_type") !== CLIENT_ASSERTION_TYPE) {
      throw new Error("FakeBouncer: missing client_assertion_type");
    }
    const jws = form.get("client_assertion");
    if (!jws) throw new Error("FakeBouncer: missing client_assertion");
    const [h, p, s] = jws.split(".");
    const header = decodeJson(h);
    const claims = decodeJson(p);
    const key = doc.keys.find((k) => k.kid === header.kid && k.alg === "ML-DSA-65");
    if (!key || header.alg !== "ML-DSA-65") throw new Error(`FakeBouncer: unknown kid ${header.kid}`);
    const ok = ml_dsa65.verify(
      base64UrlDecode(s),
      encoder.encode(`${h}.${p}`),
      base64UrlDecode(key.public_key),
    );
    if (!ok) throw new Error("FakeBouncer: bad client assertion signature");
    const now = Math.floor(Date.now() / 1000);
    if (
      form.get("client_id") !== doc.origin ||
      claims.iss !== doc.origin ||
      claims.sub !== doc.origin ||
      claims.aud !== `${this.issuer}/oauth/token` ||
      claims.exp <= now ||
      claims.exp - claims.iat > 120 ||
      !claims.jti
    ) {
      throw new Error(`FakeBouncer: bad client assertion claims ${JSON.stringify(claims)}`);
    }
    return { header, claims };
  }
}
