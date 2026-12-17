import { describe, expect, it } from "vitest";
import {
  HANDOFF_CRYPTO_SUITE,
  HANDOFF_PROTOCOL_VERSION,
  buildCookieOriginPattern,
  computeHandoffKeyId,
  decodeStructuredValue,
  encodeStructuredValue,
  generateHandoffKeyPair,
  openSessionHandoffEnvelope,
  sealSessionHandoffEnvelope,
  type SessionHandoffPayload,
} from "../src/handoff";

function samplePayload(overrides: Partial<SessionHandoffPayload> = {}): SessionHandoffPayload {
  return {
    v: HANDOFF_PROTOCOL_VERSION,
    ts: Date.now(),
    url: "https://app.example.com/dashboard?tab=1",
    origin: "https://app.example.com",
    title: "Example Dashboard",
    cookies: [
      {
        name: "sid",
        value: "secret-cookie-value",
        domain: ".example.com",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        session: false,
        expirationDate: Math.floor(Date.now() / 1000) + 3600,
      },
    ],
    localStorage: [["auth_token", "jwt.abc.def"]],
    sessionStorage: [["tab_nonce", "n1"]],
    indexedDb: [
      {
        name: "firebaseLocalStorageDb",
        version: 1,
        stores: [
          {
            name: "firebaseLocalStorage",
            keyPath: "fbase_key",
            autoIncrement: false,
            indexes: [],
            records: [
              {
                key: "firebase:authUser:default",
                value: { fbase_key: "firebase:authUser:default", value: { uid: "u123" } },
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("handoff E2EE (ECDH-P256 + HKDF-SHA-256 + AES-256-GCM)", () => {
  it("seals and opens a session handoff payload end-to-end", async () => {
    const server = await generateHandoffKeyPair();
    expect(server.publicKeyBytes.length).toBe(65);
    expect(server.publicKeyBytes[0]).toBe(0x04);
    expect(await computeHandoffKeyId(server.publicKeyBytes)).toBe(server.keyId);

    const payload = samplePayload();
    const envelope = await sealSessionHandoffEnvelope({
      payload,
      serverKeyId: server.keyId,
      serverPublicKey: server.publicKey,
    });

    expect(envelope.v).toBe(HANDOFF_PROTOCOL_VERSION);
    expect(envelope.suite).toBe(HANDOFF_CRYPTO_SUITE);
    expect(envelope.keyId).toBe(server.keyId);

    const opened = await openSessionHandoffEnvelope({
      envelope,
      serverKeyId: server.keyId,
      serverPublicKeyBytes: server.publicKeyBytes,
      serverPrivateKey: server.privateKey,
    });

    expect(opened).toEqual(payload);
  });

  it("rejects mismatched server keyId when sealing", async () => {
    const server = await generateHandoffKeyPair();
    await expect(
      sealSessionHandoffEnvelope({
        payload: samplePayload(),
        serverKeyId: "AAAAAAAAAAAAAAAAAAAAAA",
        serverPublicKey: server.publicKey,
      }),
    ).rejects.toThrow(/keyId/i);
  });

  it("returns KEY_MISMATCH when opening against a rotated server key", async () => {
    const serverA = await generateHandoffKeyPair();
    const serverB = await generateHandoffKeyPair();
    const envelope = await sealSessionHandoffEnvelope({
      payload: samplePayload(),
      serverKeyId: serverA.keyId,
      serverPublicKey: serverA.publicKey,
    });

    await expect(
      openSessionHandoffEnvelope({
        envelope,
        serverKeyId: serverB.keyId,
        serverPublicKeyBytes: serverB.publicKeyBytes,
        serverPrivateKey: serverB.privateKey,
      }),
    ).rejects.toThrow("KEY_MISMATCH");
  });

  it("rejects tampered ciphertext or stale timestamps", async () => {
    const server = await generateHandoffKeyPair();
    const envelope = await sealSessionHandoffEnvelope({
      payload: samplePayload({ ts: 1_700_000_000_000 }),
      serverKeyId: server.keyId,
      serverPublicKey: server.publicKey,
    });

    const flipped = (envelope.ciphertext.startsWith("A") ? "B" : "A") + envelope.ciphertext.slice(1);
    await expect(
      openSessionHandoffEnvelope({
        envelope: { ...envelope, ciphertext: flipped },
        serverKeyId: server.keyId,
        serverPublicKeyBytes: server.publicKeyBytes,
        serverPrivateKey: server.privateKey,
        now: 1_700_000_000_000,
      }),
    ).rejects.toThrow();

    await expect(
      openSessionHandoffEnvelope({
        envelope,
        serverKeyId: server.keyId,
        serverPublicKeyBytes: server.publicKeyBytes,
        serverPrivateKey: server.privateKey,
        now: 1_700_000_000_000 + 10 * 60_000,
      }),
    ).rejects.toThrow(/clock skew/i);
  });
});

describe("structured-clone codec", () => {
  it("round-trips rich IndexedDB types losslessly", async () => {
    const buf = new Uint8Array([1, 2, 3, 255]).buffer;
    const input = {
      str: "hello",
      num: 42,
      negZero: -0,
      nan: NaN,
      inf: Infinity,
      negInf: -Infinity,
      undef: undefined,
      big: 90071992547409931234n,
      date: new Date("2026-01-02T03:04:05.678Z"),
      badDate: new Date(NaN),
      regex: /^auth-[a-z]+$/gi,
      ab: buf,
      u8: new Uint8Array([10, 20, 30]),
      f64: new Float64Array([1.5, -2.25]),
      dv: new DataView(new Uint8Array([9, 8]).buffer),
      blob: new Blob(["abc"], { type: "text/plain" }),
      file: new File(["xyz"], "token.bin", { type: "application/octet-stream", lastModified: 123456 }),
      map: new Map<unknown, unknown>([
        ["k1", 1],
        [new Date(1000), new Set([1, 2n])],
      ]),
      set: new Set(["a", "b"]),
      err: Object.assign(new TypeError("boom"), { stack: "TypeError: boom" }),
      literalTag: { $__t: "user-data", nested: 7 },
    };

    const warnings: string[] = [];
    const encoded = await encodeStructuredValue(input, { warnings });
    expect(warnings).toEqual([]);

    // Ensure JSON-serializable round-trip
    const parsed = JSON.parse(JSON.stringify(encoded));
    const decoded = decodeStructuredValue(parsed) as typeof input;

    expect(decoded.str).toBe("hello");
    expect(decoded.num).toBe(42);
    expect(Object.is(decoded.negZero, -0)).toBe(true);
    expect(Number.isNaN(decoded.nan)).toBe(true);
    expect(decoded.inf).toBe(Infinity);
    expect(decoded.negInf).toBe(-Infinity);
    expect(decoded.undef).toBeUndefined();
    expect(decoded.big).toBe(90071992547409931234n);
    expect(decoded.date).toBeInstanceOf(Date);
    expect(decoded.date.toISOString()).toBe("2026-01-02T03:04:05.678Z");
    expect(Number.isNaN(decoded.badDate.getTime())).toBe(true);
    expect(decoded.regex).toBeInstanceOf(RegExp);
    expect(decoded.regex.source).toBe("^auth-[a-z]+$");
    expect(decoded.regex.flags).toBe("gi");
    expect(decoded.ab).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(decoded.ab))).toEqual([1, 2, 3, 255]);
    expect(decoded.u8).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.u8)).toEqual([10, 20, 30]);
    expect(decoded.f64).toBeInstanceOf(Float64Array);
    expect(Array.from(decoded.f64)).toEqual([1.5, -2.25]);
    expect(decoded.dv).toBeInstanceOf(DataView);
    expect(decoded.dv.getUint8(0)).toBe(9);
    expect(decoded.blob).toBeInstanceOf(Blob);
    expect(await decoded.blob.text()).toBe("abc");
    expect(decoded.blob.type).toBe("text/plain");
    expect(decoded.file).toBeInstanceOf(File);
    expect(decoded.file.name).toBe("token.bin");
    expect(decoded.file.lastModified).toBe(123456);
    expect(await decoded.file.text()).toBe("xyz");
    expect(decoded.map).toBeInstanceOf(Map);
    expect(decoded.map.get("k1")).toBe(1);
    expect(decoded.set).toBeInstanceOf(Set);
    expect(Array.from(decoded.set)).toEqual(["a", "b"]);
    expect(decoded.err).toBeInstanceOf(Error);
    expect(decoded.err.name).toBe("TypeError");
    expect(decoded.err.message).toBe("boom");
    expect(decoded.literalTag).toEqual({ $__t: "user-data", nested: 7 });
  });

  it("warns and skips non-transferable CryptoKey values", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const warnings: string[] = [];
    const encoded = await encodeStructuredValue({ key, ok: true }, { warnings });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/CryptoKey/);
    expect(decodeStructuredValue(encoded)).toEqual({ key: undefined, ok: true });
  });
});

describe("buildCookieOriginPattern", () => {
  it("broadens subdomains to eTLD+1 across http and https", () => {
    expect(buildCookieOriginPattern("https://app.linear.app/team/inbox")).toEqual({
      origin: "https://app.linear.app",
      pattern: "*://*.linear.app/*",
      siteDomain: "linear.app",
    });
    expect(buildCookieOriginPattern("https://portal.service.co.uk/home")).toEqual({
      origin: "https://portal.service.co.uk",
      pattern: "*://*.service.co.uk/*",
      siteDomain: "service.co.uk",
    });
    expect(buildCookieOriginPattern("https://my-app.pages.dev/")).toEqual({
      origin: "https://my-app.pages.dev",
      pattern: "*://*.my-app.pages.dev/*",
      siteDomain: "my-app.pages.dev",
    });
  });

  it("keeps localhost and IP addresses scoped to their host", () => {
    expect(buildCookieOriginPattern("http://localhost:3000/login")).toEqual({
      origin: "http://localhost:3000",
      pattern: "*://localhost/*",
      siteDomain: "localhost",
    });
    expect(buildCookieOriginPattern("http://127.0.0.1:8080/app")).toEqual({
      origin: "http://127.0.0.1:8080",
      pattern: "*://127.0.0.1/*",
      siteDomain: "127.0.0.1",
    });
  });

  it("rejects non-http(s) URLs", () => {
    expect(() => buildCookieOriginPattern("chrome://extensions")).toThrow(/http/);
  });
});
