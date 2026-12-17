// In-memory delegated Loopin Bouncer session store for the embedded Loopin extension inside
// Browsish's container. Never persisted to disk; expires naturally when the delegated token ends.

export function normalizeLoopinAuth(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const accessToken = typeof raw.accessToken === "string" ? raw.accessToken.trim() : "";
  const expiresAt =
    typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;
  const userObj = raw.user && typeof raw.user === "object" ? raw.user : null;
  const userId = userObj && typeof userObj.id === "string" ? userObj.id.trim() : "";
  if (!accessToken || !userId || expiresAt <= now + 5_000) return null;
  return {
    user: {
      id: userId,
      email: typeof userObj.email === "string" ? userObj.email : null,
      name: typeof userObj.name === "string" ? userObj.name : null,
      avatarUrl: typeof userObj.avatarUrl === "string" ? userObj.avatarUrl : null,
    },
    accessToken,
    expiresAt,
  };
}

export function createLoopinAuthStore(initialJson = undefined) {
  let current = null;
  if (initialJson) {
    try {
      current = normalizeLoopinAuth(JSON.parse(initialJson));
    } catch {
      current = null;
    }
  }

  return {
    get(now = Date.now()) {
      if (current && current.expiresAt <= now + 5_000) {
        current = null;
      }
      return current;
    },
    set(raw, now = Date.now()) {
      const normalized = normalizeLoopinAuth(raw, now);
      if (!normalized) return null;
      current = normalized;
      return normalized;
    },
    clear() {
      current = null;
    },
  };
}

/**
 * Handles GET/POST/DELETE `/loopin-auth` on port 4748 with strict Origin/Sec-Fetch isolation:
 * - GET allows only `chrome-extension://` origins or non-browser callers (blocking web pages).
 * - POST/DELETE allow only container-internal Worker calls (rejecting any Origin / Sec-Fetch-Site).
 */
export async function handleLoopinAuthRequest({
  method,
  headers,
  readBody,
  store,
  now = Date.now(),
}) {
  const origin = typeof headers?.origin === "string" ? headers.origin : "";
  const secFetchSite =
    typeof headers?.["sec-fetch-site"] === "string" ? headers["sec-fetch-site"] : "";

  if (method === "GET") {
    if (origin && !origin.startsWith("chrome-extension://")) {
      return { status: 403, body: { error: "Forbidden origin" } };
    }
    const session = store.get(now);
    if (!session) {
      return { status: 204, body: null };
    }
    return { status: 200, body: session };
  }

  if (method === "POST") {
    if (origin || secFetchSite) {
      return { status: 403, body: { error: "Forbidden origin" } };
    }
    const raw = await readBody();
    const saved = store.set(raw, now);
    if (!saved) {
      return { status: 400, body: { error: "Invalid Loopin auth payload" } };
    }
    return { status: 200, body: { ok: true, expiresAt: saved.expiresAt } };
  }

  if (method === "DELETE") {
    if (origin || secFetchSite) {
      return { status: 403, body: { error: "Forbidden origin" } };
    }
    store.clear();
    return { status: 200, body: { ok: true } };
  }

  return { status: 405, body: { error: "Method not allowed" } };
}
