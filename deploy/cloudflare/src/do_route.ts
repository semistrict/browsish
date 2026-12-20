// Routing for the experimental Durable Object browser runtime under /do (and /do/<name>/...).
// Serves Browsish's CanvasKit client from FONT_ASSETS and routes BVS /ws + /api/status directly
// to per-user BrowsishKitesurf Durable Objects without booting any container VM.

import type { BouncerClient } from "@bouncer/client";
import type { BrowsishKitesurf } from "./kitesurf_do.ts";
import { renderWaitlistPage } from "@browsish/control-plane/ui";
import { parseShortcutTargetUrl, shortcutUsageResponse } from "@browsish/control-plane/url_shortcut";

const DO_SESSION_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const RESERVED_SEGMENTS = new Set(["ws", "api", "assets", "fonts", "media-stream", "u"]);

export interface DoRouteEnv {
  BROWSISH_DO: DurableObjectNamespace<BrowsishKitesurf>;
  FONT_ASSETS: Fetcher;
  BOUNCER_ORIGIN_SEED?: string;
}

function appendSetCookie(res: Response, setCookie: readonly string[]): Response {
  if (setCookie.length === 0) return res;
  const headers = new Headers(res.headers);
  for (const cookie of setCookie) headers.append("Set-Cookie", cookie);
  if (res.webSocket) {
    return new Response(null, { status: 101, webSocket: res.webSocket, headers });
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function parseDoPath(pathname: string):
  | { redirectTo: string }
  | { sessionName: string; innerPath: string }
  | null {
  if (pathname === "/do") {
    return { redirectTo: "/do/" };
  }
  if (!pathname.startsWith("/do/")) {
    return null;
  }

  const rest = pathname.slice("/do/".length);
  if (rest === "") {
    return { sessionName: "default", innerPath: "/" };
  }

  const slash = rest.indexOf("/");
  const firstSeg = slash === -1 ? rest : rest.slice(0, slash);

  // Known inner paths under the default /do/ session (e.g. /do/ws, /do/assets/..., /do/api/status, /do/replay.html).
  if (RESERVED_SEGMENTS.has(firstSeg) || firstSeg.includes(".")) {
    return { sessionName: "default", innerPath: "/" + rest };
  }

  // Named session: /do/<name> -> redirect to /do/<name>/ so relative ./assets and ./ws resolve cleanly.
  if (slash === -1) {
    if (!DO_SESSION_NAME_RE.test(firstSeg)) return null;
    return { redirectTo: `/do/${firstSeg}/` };
  }

  if (!DO_SESSION_NAME_RE.test(firstSeg)) return null;
  const inner = rest.slice(slash) || "/";
  return { sessionName: firstSeg, innerPath: inner };
}

function isStaticClientAsset(innerPath: string): boolean {
  return (
    innerPath.startsWith("/assets/") ||
    innerPath.startsWith("/fonts/") ||
    innerPath === "/favicon.ico" ||
    innerPath === "/replay.html"
  );
}

export async function handleDoRoute(
  request: Request,
  env: DoRouteEnv,
  url: URL,
  bouncer: BouncerClient,
  issuerHost: string,
): Promise<Response | null> {
  if (url.pathname === "/api/wt-info" && request.method === "GET") {
    return Response.json({ enabled: false });
  }

  if (url.pathname !== "/do" && !url.pathname.startsWith("/do/")) {
    return null;
  }

  const parsed = parseDoPath(url.pathname);
  if (!parsed) {
    return new Response("Not found\n", { status: 404 });
  }
  if ("redirectTo" in parsed) {
    const dest = new URL(request.url);
    dest.pathname = parsed.redirectTo;
    return Response.redirect(dest.toString(), 302);
  }

  const { sessionName, innerPath } = parsed;

  // Direct-open URL shortcut: /do/u/<url> and /do/<session>/u/<url> -> /do/[<session>/]?url=<encoded>
  if ((innerPath === "/u" || innerPath.startsWith("/u/")) && request.method === "GET") {
    const prefix = sessionName === "default" ? "/do/u/" : `/do/${sessionName}/u/`;
    const targetUrl = parseShortcutTargetUrl(url, prefix);
    if (!targetUrl) {
      return shortcutUsageResponse();
    }
    const dest = new URL(url.origin);
    dest.pathname = sessionName === "default" ? "/do/" : `/do/${sessionName}/`;
    dest.searchParams.set("url", targetUrl);
    return new Response(null, {
      status: 302,
      headers: {
        Location: dest.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  if (innerPath === "/api/wt-info" && request.method === "GET") {
    return Response.json({ enabled: false });
  }

  // Return 204 directly on /media-stream so the BVS client cleanly disables split media
  // on the first probe without closing/reconnecting the WebSocket.
  if (innerPath === "/media-stream") {
    return new Response(null, { status: 204 });
  }

  // Accept chrome UI's /api/events WebSocket as a quiet idle channel so it doesn't loop reconnecting.
  if (
    innerPath === "/api/events" &&
    (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket"
  ) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    return new Response(null, { status: 101, webSocket: client });
  }

  if (innerPath === "/api/environment") {
    return new Response(null, { status: 204 });
  }

  // Serve hashed CanvasKit JS/WASM bundles and fonts directly from static assets without
  // touching the Durable Object or container.
  if (isStaticClientAsset(innerPath)) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = innerPath;
    const assetResp = await env.FONT_ASSETS.fetch(new Request(assetUrl, request));
    return assetResp.status === 404 ? new Response("Not found\n", { status: 404 }) : assetResp;
  }

  // Authenticate via Bouncer (identical policy to /), with a strict localhost-only fallback
  // when running `cf dev` locally without BOUNCER_ORIGIN_SEED.
  const isLocalDev =
    !env.BOUNCER_ORIGIN_SEED &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost");

  let userSub = "local-dev";
  let setCookie: readonly string[] = [];

  if (!isLocalDev) {
    const resolved = await bouncer.getSession(request);
    setCookie = resolved.setCookie;
    if (!resolved.user) {
      const isWsOrApi =
        innerPath === "/ws" ||
        innerPath.startsWith("/api/") ||
        (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
      if (isWsOrApi) {
        return appendSetCookie(
          new Response("Authentication required\n", {
            status: 401,
            headers: { "Cache-Control": "no-store" },
          }),
          setCookie,
        );
      }
      const loginUrl = new URL("/", url.origin);
      loginUrl.searchParams.set("return_to", url.pathname + url.search);
      return appendSetCookie(
        new Response(null, {
          status: 302,
          headers: {
            Location: loginUrl.toString(),
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        }),
        setCookie,
      );
    }
    if (resolved.user.waitlisted) {
      return appendSetCookie(
        renderWaitlistPage({ session: resolved.user, issuerHost }),
        setCookie,
      );
    }
    userSub = resolved.user.sub;
  }

  // Route BVS WebSocket and DO status directly into this user's BrowsishKitesurf DO.
  if (innerPath === "/ws" || innerPath === "/api/status") {
    const doKey = sessionName === "default" ? `do:${userSub}` : `do:${userSub}:${sessionName}`;
    const stub = env.BROWSISH_DO.get(env.BROWSISH_DO.idFromName(doKey));
    const doUrl = new URL(request.url);
    doUrl.pathname = innerPath;
    const headers = new Headers(request.headers);
    headers.set("X-Browsish-User-Sub", userSub);
    headers.set("X-Browsish-Session-Name", sessionName);
    const resp = await stub.fetch(new Request(doUrl, new Request(request, { headers })));
    return resp.status === 101 ? resp : appendSetCookie(resp, setCookie);
  }

  // Serve Browsish's CanvasKit web client HTML at /do/ or /do/<name>/ directly from static assets.
  // Pass "/" (not "/index.html") because Cloudflare Static Assets 307-redirects /index.html -> /.
  if (innerPath === "/") {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = "/";
    const assetResp = await env.FONT_ASSETS.fetch(new Request(assetUrl, request));
    return appendSetCookie(assetResp, setCookie);
  }

  return appendSetCookie(new Response("Not found\n", { status: 404 }), setCookie);
}
