import { z } from "zod";
import { BASE32_ALPHABET, isBrowserPrefix } from "./ids";

/** Default loopback port for the local (same-machine) loopin relay. */
export const DEFAULT_LOCAL_RELAY_PORT = 47821;
export const DEFAULT_LOCAL_RELAY_URL = `http://127.0.0.1:${DEFAULT_LOCAL_RELAY_PORT}`;

/** Chrome Native Messaging host ID used to auto-start the local relay from Chrome. */
export const NATIVE_HOST_NAME = "com.semistrict.loopin";

/** Synthetic userSub reported by the local relay in `connected` frames. */
export const LOCAL_USER_SUB = "local";

/**
 * Returns true if `origin` is a strict loopback HTTP origin (`http://127.0.0.1[:port]` or
 * `http://localhost[:port]`). Local mode refuses non-loopback HTTP origins to prevent
 * accidentally sending traffic over the network in plaintext.
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/** Normalizes and validates a loopback HTTP origin (stripping trailing slashes). */
export function normalizeLocalRelayUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_LOCAL_RELAY_URL;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid local relay URL: ${input}`);
  }
  const origin = parsed.origin;
  if (!isLoopbackOrigin(origin)) {
    throw new Error("Local relay URL must be a loopback address (http://127.0.0.1:<port> or http://localhost:<port>).");
  }
  return origin;
}

/** Extracts the numeric TCP port from a loopback URL, defaulting to `DEFAULT_LOCAL_RELAY_PORT`. */
export function localRelayPortFromUrl(url: string): number {
  try {
    const parsed = new URL(url);
    if (parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  } catch {
    // fall through
  }
  return DEFAULT_LOCAL_RELAY_PORT;
}

/**
 * Deterministic 1-char Crockford base32 prefix derived from a browser install UUID.
 * Lets a browser in local mode know its share ID prefix before the local relay connects,
 * and ask the local relay for that same prefix on `/ws?prefix=...`.
 */
export function derivePreferredBrowserPrefix(browserId: string): string {
  let hash = 2166136261;
  for (let i = 0; i < browserId.length; i++) {
    hash ^= browserId.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return BASE32_ALPHABET[hash % BASE32_ALPHABET.length]!;
}

/** Trusted local bridge request (Loopin.app or Chrome Native Messaging -> `loopin local bridge-init`). */
export const LocalBridgeInitRequestSchema = z.object({
  browserId: z.string().min(1).max(128),
  preferredPrefix: z.string().refine(isBrowserPrefix, "Expected 1-char Crockford base32 prefix").optional(),
  browserName: z.string().min(1).max(128),
  browserKeyId: z.string().min(40).max(64),
  browserKemPublicKey: z.string().min(100),
  browserSignPublicKey: z.string().min(100),
  port: z.number().int().min(1).max(65535).optional(),
});

export type LocalBridgeInitRequest = z.infer<typeof LocalBridgeInitRequestSchema>;

/** Trusted local bridge response: live relay origin, WS auth token, and local CLI PQ public key. */
export const LocalBridgeInitResponseSchema = z.object({
  origin: z.string().refine(isLoopbackOrigin, "Expected loopback HTTP origin"),
  wsToken: z.string().min(16),
  cliClient: z.object({
    keyId: z.string().min(40).max(64),
    signPublicKey: z.string().min(100),
    name: z.string().min(1).max(128),
    fingerprint: z.string().min(1),
  }),
});

export type LocalBridgeInitResponse = z.infer<typeof LocalBridgeInitResponseSchema>;
