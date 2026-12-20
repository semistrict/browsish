// The rate limit on looking up short tokens (short_token.ts) the Worker does not know already:
// link IDs, access tokens and device grants. Each such lookup costs one unit of the client's
// budget (LOOKUP_LIMIT per LOOKUP_PERIOD_SEC, per address and Cloudflare location), and a client
// out of budget is answered 429 until the period turns. Known links and access tokens are cached
// and cost nothing, so a real client spends a few units per page load; someone guessing spends
// one per guess, which is what keeps 12 characters enough.

/** Workers' rate limiting binding (RateLimit). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The deploy config's rate limit: keep it in step with cloudflare.config.ts. */
export const LOOKUP_LIMIT = 100;
export const LOOKUP_PERIOD_SEC = 60;

export class RateLimited extends Error {
  constructor() {
    super("Too many lookups of unknown links or tokens from this address");
    this.name = "RateLimited";
  }
}

/**
 * Whom a request's lookups are charged to: its IPv4 address, or its IPv6 /64 (one machine is
 * given a whole /64, and could otherwise rotate through it).
 */
export function lookupKey(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = cfIp || xff || "unknown";
  if (!ip.includes(":")) return ip;
  const [left, right] = ip.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const groups =
    right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":")}::/64`;
}

/** Charges one lookup to the request's client; throws RateLimited once its budget is spent. */
export function lookupSpender(limiter: RateLimiter | undefined, request: Request): () => Promise<void> {
  const key = lookupKey(request);
  return async () => {
    if (!limiter) return;
    const { success } = await limiter.limit({ key });
    if (!success) throw new RateLimited();
  };
}

export function rateLimitedResponse(): Response {
  return new Response(
    `Too many lookups of unknown links or tokens from this address. Try again in a minute.\n`,
    {
      status: 429,
      headers: {
        "Retry-After": String(LOOKUP_PERIOD_SEC),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
