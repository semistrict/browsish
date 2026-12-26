import { BouncerError, createBouncerClientCache, type BouncerClient } from "@bouncer/client";
import { PUBLISHED_MANIFEST } from "@loopin/mcp-tools";
import {
  DEFAULT_MIN_EXTENSION_VERSION,
  RelaySendRequestSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  checkExtensionVersion,
  formatTabShareId,
  parseTabShareId,
  type ServerToExtensionMessage,
} from "@loopin/protocol";
import { createBouncerClient, mcpResourceUri } from "./auth";
import { renderLandingHtml } from "./site/landing";
import { renderPrivacyHtml } from "./site/privacy";
import { handleMcpRequest } from "./mcp";
import {
  handleAdminReportsWebRoute,
  handleReportsApiRoute,
  type AuthenticatedApiUser,
} from "./reports-routes";
import {
  isE2eeOnlyQuery,
  isLocalQuery,
  renderLoopinSkillMarkdown,
  renderTabInstructionsMarkdown,
  browsishShareIdQuery,
} from "./tab-instructions";

export { UserDO } from "./user-do";
export { ReportsDO } from "./reports-do";

/** Random per-install ID the extension sends as `?browser=` on /ws. */
const BROWSER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MANIFEST_BODY = JSON.stringify(PUBLISHED_MANIFEST);
let cachedManifestEtag: string | null = null;

async function manifestEtag(): Promise<string> {
  if (cachedManifestEtag) return cachedManifestEtag;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(MANIFEST_BODY));
  const hex = [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  cachedManifestEtag = `"${hex}"`;
  return cachedManifestEtag;
}

/** The human-facing HTML pages, and how long a shared cache may keep each (seconds). */
function renderSitePage(pathname: string, origin: string): { html: string; maxAge: number } | null {
  switch (pathname) {
    case "/":
    case "/support":
      return { html: renderLandingHtml(origin), maxAge: 60 };
    case "/privacy":
      return { html: renderPrivacyHtml(origin), maxAge: 300 };
    default:
      return null;
  }
}

function htmlResponse(request: Request, html: string, maxAge: number): Response {
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${maxAge}`,
    },
  });
}

function corsHeaders(request: Request): Headers {
  const origin = request.headers.get("Origin");
  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", origin ?? "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Mcp-Session-Id, X-Loopin-Min-Extension-Version",
  );
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return headers;
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function withCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of corsHeaders(request).entries()) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function extractBearerOrQueryToken(request: Request, allowQueryToken: boolean): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match?.[1]) return match[1];
  }
  if (allowQueryToken) {
    const url = new URL(request.url);
    return url.searchParams.get("access_token") ?? url.searchParams.get("session_token");
  }
  return null;
}

/**
 * Authenticates `/ws`, `/relay/*`, and `/reports/*` requests from either:
 * 1. Direct `BouncerDeviceClient` native access tokens (`bat_...` / JWT for `aud = origin`), or
 * 2. Legacy web-layer token-mode sessions (`bws1....`).
 */
async function authenticateDeviceOrSession(
  bouncer: BouncerClient,
  request: Request,
  options: { allowQueryToken?: boolean } = {},
): Promise<AuthenticatedApiUser | null> {
  const token = extractBearerOrQueryToken(request, options.allowQueryToken ?? false);
  if (!token) return null;

  if (token.startsWith("bws1.")) {
    const { user } = await bouncer.getSession(request, {
      allowQueryToken: options.allowQueryToken,
    });
    return user ? { sub: user.sub, authMode: "session-token", isAdmin: user.isAdmin } : null;
  }

  try {
    const claims = await bouncer.verifyAccessToken(token);
    return claims.sub
      ? { sub: claims.sub, authMode: "access-token", isAdmin: claims.app_role === "admin" }
      : null;
  } catch (err) {
    if (err instanceof BouncerError) {
      return null;
    }
    throw err;
  }
}

function configuredMinExtensionVersion(env: Env): string {
  const raw = (env as { MIN_EXTENSION_VERSION?: string }).MIN_EXTENSION_VERSION?.trim();
  return raw || DEFAULT_MIN_EXTENSION_VERSION;
}

function upgradeRequiredHttpResponse(
  request: Request,
  details: { minVersion: string; currentVersion?: string; message: string; upgradeUrl: string },
): Response {
  return jsonResponse(
    request,
    {
      error: "upgrade_required",
      minVersion: details.minVersion,
      ...(details.currentVersion ? { currentVersion: details.currentVersion } : {}),
      message: details.message,
      upgradeUrl: details.upgradeUrl,
    },
    426,
    { "X-Loopin-Min-Extension-Version": details.minVersion },
  );
}

function upgradeRequiredWebSocketResponse(details: {
  minVersion: string;
  currentVersion?: string;
  message: string;
  upgradeUrl: string;
}): Response {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  const payload: ServerToExtensionMessage = {
    type: "upgrade_required",
    minVersion: details.minVersion,
    ...(details.currentVersion ? { currentVersion: details.currentVersion } : {}),
    message: details.message,
    upgradeUrl: details.upgradeUrl,
  };
  server.send(JSON.stringify(payload));
  server.close(WS_CLOSE_UPGRADE_REQUIRED, `Update loopin extension to v${details.minVersion}+`);
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { "X-Loopin-Min-Extension-Version": details.minVersion },
  });
}

export function createAppHandler(deps: { fetchImpl?: typeof fetch } = {}): ExportedHandler<Env> {
  // Discovery, JWKS, the derived origin key, and the sealed bouncer.json live in this cache. It is
  // per handler (one per isolate in production) so a test's fake Bouncer never sees another's.
  const cache = createBouncerClientCache();

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;

      const bouncer = createBouncerClient(env, { fetch: deps.fetchImpl, cache });

      try {
        // bouncer.json (including Loopin's appearance & trusted_clients), MCP protected resource
        // metadata, and the extension's /auth/* routes. These fail (500) when the origin seed is
        // unusable rather than publish a document Bouncer would reject.
        const handled = await bouncer.handleRequest(request);
        if (handled) return handled;

        // Preflights for loopin's own routes (/mcp from browser-based MCP clients); the SDK
        // answers those for its routes from `corsOrigins`.
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }

        if (request.method === "GET" || request.method === "HEAD") {
          const page = renderSitePage(pathname, env.BOUNCER_ORIGIN);
          if (page) return htmlResponse(request, page.html, page.maxAge);
        }

        if ((request.method === "GET" || request.method === "HEAD") && pathname === "/skill.md") {
          const e2eeOnly = isE2eeOnlyQuery(url.searchParams);
          const localQuery = isLocalQuery(url.searchParams);
          const body = renderLoopinSkillMarkdown(env.BOUNCER_ORIGIN, {
            e2eeOnly,
            local: localQuery.local,
            localPort: localQuery.port,
          });
          return new Response(request.method === "HEAD" ? null : body, {
            status: 200,
            headers: {
              "Content-Type": "text/markdown; charset=utf-8",
              "Cache-Control": "public, max-age=300",
            },
          });
        }

        if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/tab/")) {
          const rawId = pathname.slice("/tab/".length).replace(/\/+$/, "");
          const ref = parseTabShareId(rawId);
          if (!ref) {
            return new Response("Invalid loopin tab ID.\n", {
              status: 404,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          }
          const shareId = formatTabShareId(ref.browserPrefix, ref.tabId);
          const e2eeOnly = isE2eeOnlyQuery(url.searchParams);
          const localQuery = isLocalQuery(url.searchParams);
          const body = renderTabInstructionsMarkdown(env.BOUNCER_ORIGIN, shareId, {
            e2eeOnly,
            local: localQuery.local,
            localPort: localQuery.port,
            browsishShareId: browsishShareIdQuery(url.searchParams),
          });
          return new Response(request.method === "HEAD" ? null : body, {
            status: 200,
            headers: {
              "Content-Type": "text/markdown; charset=utf-8",
              "Cache-Control": "public, max-age=60",
            },
          });
        }

        if ((request.method === "GET" || request.method === "HEAD") && pathname === "/cli/manifest.json") {
          const etag = await manifestEtag();
          const headers = corsHeaders(request);
          headers.set("Content-Type", "application/json; charset=utf-8");
          headers.set("Cache-Control", "public, max-age=60");
          headers.set("ETag", etag);
          if (request.headers.get("If-None-Match") === etag) {
            return new Response(null, { status: 304, headers });
          }
          return new Response(request.method === "HEAD" ? null : MANIFEST_BODY, {
            status: 200,
            headers,
          });
        }

        if ((request.method === "GET" || request.method === "HEAD") && pathname === "/health") {
          return jsonResponse(request, {
            ok: true,
            service: "loopin-backend",
            mcp: mcpResourceUri(env),
            bouncerIssuer: env.BOUNCER_ISSUER,
            minExtensionVersion: configuredMinExtensionVersion(env),
          });
        }

        // ---------------------------------------------------------------------
        // Streamable HTTP MCP Endpoint (Bouncer OAuth 2.1 ML-DSA-65 at+jwt Auth)
        // ---------------------------------------------------------------------
        if (pathname === "/mcp") {
          const auth = await bouncer.verifyBearerRequest(request, { resource: mcpResourceUri(env) });
          if (!auth.ok) return withCors(request, auth.response);

          const stub = env.USER_DO.getByName(auth.user.sub);
          const reportsStub = env.REPORTS_DO.getByName("global");
          const mcpResponse = await handleMcpRequest(request, stub, auth.user.sub, {
            reportsStub,
            isAdmin: auth.user.isAdmin,
            origin: env.BOUNCER_ORIGIN,
          });
          return withCors(request, mcpResponse);
        }

        // ---------------------------------------------------------------------
        // Problem Reports API (/reports*) & Admin Web UI (/admin/reports*)
        // ---------------------------------------------------------------------
        const reportsApiResponse = await handleReportsApiRoute(request, url, {
          bouncer,
          reportsStub: env.REPORTS_DO.getByName("global"),
          origin: env.BOUNCER_ORIGIN,
          authenticateApi: () => authenticateDeviceOrSession(bouncer, request),
          json: (body, status, extraHeaders) => jsonResponse(request, body, status, extraHeaders),
        });
        if (reportsApiResponse) return reportsApiResponse;

        const adminReportsResponse = await handleAdminReportsWebRoute(request, url, {
          bouncer,
          reportsStub: env.REPORTS_DO.getByName("global"),
          origin: env.BOUNCER_ORIGIN,
        });
        if (adminReportsResponse) return adminReportsResponse;

        // ---------------------------------------------------------------------
        // End-to-End Encrypted Dumb Relay Endpoints (CLI <-> Extension)
        // ---------------------------------------------------------------------
        if (request.method === "GET" && pathname === "/relay/peers") {
          const user = await authenticateDeviceOrSession(bouncer, request);
          if (!user) {
            return jsonResponse(
              request,
              { error: "session_ended", message: "Missing or expired loopin session" },
              401,
            );
          }
          const stub = env.USER_DO.getByName(user.sub);
          const peers = await stub.listRelayPeers();
          return jsonResponse(request, { peers });
        }

        if (request.method === "POST" && pathname === "/relay/send") {
          const user = await authenticateDeviceOrSession(bouncer, request);
          if (!user) {
            return jsonResponse(
              request,
              { error: "session_ended", message: "Missing or expired loopin session" },
              401,
            );
          }

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return jsonResponse(request, { error: "invalid_json", message: "Invalid JSON body" }, 400);
          }

          const parsed = RelaySendRequestSchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonResponse(
              request,
              {
                error: "invalid_request",
                message: parsed.error.issues[0]?.message ?? "Invalid relay request",
              },
              400,
            );
          }

          const stub = env.USER_DO.getByName(user.sub);
          const result = await stub.relayEnvelope(parsed.data);
          return jsonResponse(request, result);
        }

        // ---------------------------------------------------------------------
        // Extension WebSocket Endpoint (Bouncer Device Token or Session -> UserDO)
        // ---------------------------------------------------------------------
        if (request.method === "GET" && pathname === "/ws") {
          const minVersion = configuredMinExtensionVersion(env);
          const reportedVersion = url.searchParams.get("v");
          const browserId = url.searchParams.get("browser");
          const hasValidBrowserId = Boolean(browserId && BROWSER_ID_PATTERN.test(browserId));

          // Pre-0.3.0 extensions (0.1.0 & 0.2.0) sent `?token=<idToken>` instead of
          // `session_token` or `access_token`. Reject them explicitly with 426 Upgrade Required.
          if (
            !extractBearerOrQueryToken(request, true) &&
            url.searchParams.has("token")
          ) {
            const legacyCheck = checkExtensionVersion({
              reportedVersion,
              wsAuthMode: "legacy-token",
              hasBrowserId: url.searchParams.has("browser"),
              minVersion,
            });
            if (!legacyCheck.ok) {
              return upgradeRequiredHttpResponse(request, legacyCheck);
            }
          }

          const user = await authenticateDeviceOrSession(bouncer, request, {
            allowQueryToken: true,
          });
          if (!user) {
            return jsonResponse(
              request,
              { error: "session_ended", message: "Missing or expired loopin session" },
              401,
            );
          }

          const versionCheck = checkExtensionVersion({
            reportedVersion,
            wsAuthMode: user.authMode,
            hasBrowserId: hasValidBrowserId,
            minVersion,
          });
          if (!versionCheck.ok) {
            if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
              return upgradeRequiredWebSocketResponse(versionCheck);
            }
            return upgradeRequiredHttpResponse(request, versionCheck);
          }

          const stub = env.USER_DO.getByName(user.sub);
          const forwardHeaders = new Headers(request.headers);
          forwardHeaders.set("x-loopin-user-sub", user.sub);
          forwardHeaders.set("x-loopin-extension-version", versionCheck.effectiveVersion);
          forwardHeaders.set(
            "x-loopin-extension-version-explicit",
            versionCheck.explicit ? "1" : "0",
          );
          if (browserId && hasValidBrowserId) {
            forwardHeaders.set("x-loopin-browser-id", browserId);
          } else {
            forwardHeaders.delete("x-loopin-browser-id");
          }

          return stub.fetch(
            new Request("https://user-do/ws", {
              method: "GET",
              headers: forwardHeaders,
            }),
          );
        }

        return jsonResponse(request, { error: "not_found", message: "Route not found" }, 404);
      } catch (err) {
        // `invalid_config` is loopin's own misconfiguration (e.g. a bad origin seed), not Bouncer's.
        if (err instanceof BouncerError && err.code !== "invalid_config") {
          console.error(
            JSON.stringify({
              message: "bouncer error",
              path: pathname,
              code: err.code,
              status: err.status,
              detail: err.message,
            }),
          );
          return jsonResponse(
            request,
            { error: err.code, message: err.message },
            err.status && err.status >= 400 && err.status < 600 ? err.status : 502,
          );
        }

        console.error(
          JSON.stringify({
            message: "unhandled request error",
            path: pathname,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return jsonResponse(
          request,
          { error: "internal_error", message: "Internal server error" },
          500,
        );
      }
    },
  };
}

export default createAppHandler() satisfies ExportedHandler<Env>;
