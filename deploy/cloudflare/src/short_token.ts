// Short random tokens: link IDs, device grants and access tokens. They are what an agent has to
// copy out of the guide and back into its commands, and agents copy long random strings badly,
// so they are 12 base62 characters (about 71 bits). Each names a record kept server-side, and
// guessing is held back by rate limiting unknown lookups (lookup_guard.ts), not by length.

export const SHORT_TOKEN_LENGTH = 12;
export const SHORT_TOKEN_RE = /^[0-9A-Za-z]{12}$/;
export const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `length` uniformly random base62 characters. */
export function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      // 248 = 4 * 62: rejecting the rest keeps every character equally likely.
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

/** A new short token; `first`, when given, is its first character. */
export function randomShortToken(first?: string): string {
  return first === undefined
    ? randomBase62(SHORT_TOKEN_LENGTH)
    : first + randomBase62(SHORT_TOKEN_LENGTH - 1);
}

/** How a short token is stored: its SHA-256, so stored state alone opens nothing. */
export async function tokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
