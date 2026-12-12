// Parsing and normalization for direct-open URL shortcuts:
//   /u/<url>                -> user's Chromium browser
//   /i/<token>/u/<url>      -> specific Chromium instance link
//   /do/u/<url>             -> user's default DO browser
//   /do/<session>/u/<url>   -> named DO browser session
//
// Accepts full http(s) URLs (including query strings), browser-collapsed
// `https:/host` forms, percent-encoded URLs, and schemeless `host/path` inputs.
// Rejects non-HTTP(S) schemes (javascript:, data:, file:, etc.) and invalid hosts.

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const COLLAPSED_HTTP_SCHEME_RE = /^(https?):\/(?!\/)/i;
const ENCODED_HTTP_SCHEME_RE = /^https?%3a/i;

export function normalizeShortcutUrl(raw: string): string | null {
  let candidate = raw.trim();
  if (!candidate) return null;

  // Allow percent-encoded full URLs (e.g. /u/https%3A%2F%2Fexample.com%2Fa%3Fb%3D1).
  if (ENCODED_HTTP_SCHEME_RE.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate).trim();
    } catch {
      return null;
    }
  }

  // Some proxies and browsers collapse `https://` in a path into `https:/`.
  candidate = candidate.replace(COLLAPSED_HTTP_SCHEME_RE, "$1://");

  // Reject any explicit scheme other than http: / https:.
  // Note: `host:port/path` (e.g. `100.73.156.10:8080/foo` or `localhost:3000`) has a numeric
  // port after the colon, not a scheme — check that carefully before rejecting.
  const schemeMatch = EXPLICIT_SCHEME_RE.exec(candidate);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const afterColon = candidate.slice(schemeMatch[0].length);
    const looksLikeHostPort = /^\d+(?:\/|\?|#|$)/.test(afterColon);
    if (scheme !== "http" && scheme !== "https") {
      if (!looksLikeHostPort) {
        return null;
      }
      candidate = `https://${candidate}`;
    } else if (!afterColon.startsWith("//")) {
      return null;
    }
  } else {
    // Reject protocol-relative `//host` ambiguity or leading slashes.
    if (candidate.startsWith("/")) {
      return null;
    }
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  return parsed.toString();
}

/**
 * Extract and normalize the target URL from a request whose pathname begins with `prefix`
 * (which must end with `/`, e.g. `"/u/"`, `"/do/u/"`, `"/do/work/u/"`, `"/i/abc/u/"`).
 * Any query string on `url` is appended to the extracted target URL unless the suffix was
 * a percent-encoded full URL.
 */
export function parseShortcutTargetUrl(url: URL, prefix: string): string | null {
  if (!prefix.endsWith("/") || !url.pathname.startsWith(prefix)) {
    return null;
  }
  const rawSuffix = url.pathname.slice(prefix.length);
  if (!rawSuffix) {
    return null;
  }
  const combined =
    ENCODED_HTTP_SCHEME_RE.test(rawSuffix) && !url.search
      ? rawSuffix
      : `${rawSuffix}${url.search}`;
  return normalizeShortcutUrl(combined);
}

export function shortcutUsageResponse(): Response {
  return new Response(
    [
      "Invalid or missing target URL.",
      "",
      "Usage:",
      "  Chromium: /u/<url>        (e.g. /u/https://news.ycombinator.com or /u/news.ycombinator.com)",
      "  DO:       /do/u/<url>     (e.g. /do/u/https://news.ycombinator.com)",
      "  Named DO: /do/<name>/u/<url>",
      "",
    ].join("\n"),
    {
      status: 400,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
