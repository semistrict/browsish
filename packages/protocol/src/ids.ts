/**
 * Tab share IDs: `<browser prefix><tab ID>`, both in lowercase Crockford base32.
 *
 * The prefix is one symbol the user's DO assigns to each browser (extension install),
 * unique within that user. The rest is Chrome's numeric tab ID. Share IDs are
 * addresses, not secrets: resolving one always requires the user's own MCP token.
 */

export const BASE32_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const DECODE = new Map<string, number>();
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  DECODE.set(BASE32_ALPHABET[i]!, i);
}

export function isBrowserPrefix(input: string): boolean {
  return input.length === 1 && DECODE.has(input);
}

export function encodeBase32Int(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected a non-negative safe integer, got ${value}`);
  }
  let out = "";
  let rest = value;
  do {
    out = BASE32_ALPHABET[rest % 32]! + out;
    rest = Math.floor(rest / 32);
  } while (rest > 0);
  return out;
}

/** Strict inverse of {@link encodeBase32Int}: lowercase, no leading zeros. */
export function decodeBase32Int(input: string): number | null {
  if (input.length === 0 || (input.length > 1 && input[0] === "0")) return null;
  let value = 0;
  for (const ch of input) {
    const digit = DECODE.get(ch);
    if (digit === undefined) return null;
    value = value * 32 + digit;
    if (!Number.isSafeInteger(value)) return null;
  }
  return value;
}

export function formatTabShareId(browserPrefix: string, tabId: number): string {
  if (!isBrowserPrefix(browserPrefix)) {
    throw new Error(`Invalid browser prefix: ${JSON.stringify(browserPrefix)}`);
  }
  return browserPrefix + encodeBase32Int(tabId);
}

export interface TabShareRef {
  browserPrefix: string;
  tabId: number;
}

/** Parses a share ID case-insensitively; null if it is not one. */
export function parseTabShareId(input: string): TabShareRef | null {
  const id = input.trim().toLowerCase();
  const browserPrefix = id.slice(0, 1);
  if (!isBrowserPrefix(browserPrefix)) return null;
  const tabId = decodeBase32Int(id.slice(1));
  if (tabId === null || tabId <= 0) return null;
  return { browserPrefix, tabId };
}
