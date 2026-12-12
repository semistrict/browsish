// Experimental Cloudflare Durable Object browser runtime Worker for Browsish.
// Serves the Browsish CanvasKit client from FONT_ASSETS and routes BVS /ws
// sessions to per-instance BrowsishKitesurf Durable Objects (no containers/VMs).

import { BrowsishKitesurf, type DoEnv } from "./kitesurf_do.ts";

// Re-export Kitesurf's loopback entrypoints so ctx.exports.* hosts dynamic page workers.
export {
  SandboxOutbound,
  PageIsolateHost,
  DeniedOutbound,
  PageScriptTail,
  SpanSink,
} from "@kitesurf/engine/embed";

export { BrowsishKitesurf };

const DEFAULT_INSTANCE_ID = "default";
const INSTANCE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export default {
  async fetch(request: Request, env: DoEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("browsish-do: OK\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/api/wt-info") {
      return Response.json({ enabled: false });
    }

    // Support both default single-instance routes (/ws, /api/status) and multi-instance
    // routes (/i/<instanceId>/ws, /i/<instanceId>/api/status, /i/<instanceId>/).
    let instanceId = DEFAULT_INSTANCE_ID;
    let innerPath = url.pathname;

    if (url.pathname.startsWith("/i/")) {
      const rest = url.pathname.slice(3);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const redirect = new URL(request.url);
        redirect.pathname = `/i/${rest}/`;
        return Response.redirect(redirect.toString(), 302);
      }
      const candidate = rest.slice(0, slash);
      if (!INSTANCE_ID_RE.test(candidate)) {
        return new Response("Invalid instance id", { status: 400 });
      }
      instanceId = candidate;
      innerPath = rest.slice(slash) || "/";
    }

    // Route BVS WebSocket and DO API endpoints directly into the instance's Durable Object.
    if (innerPath === "/ws" || innerPath === "/api/status") {
      const stub = env.BROWSISH_DO.get(env.BROWSISH_DO.idFromName(instanceId));
      const doUrl = new URL(request.url);
      doUrl.pathname = innerPath;
      return stub.fetch(new Request(doUrl, request));
    }

    // Serve the Browsish CanvasKit web client and Kitesurf font assets from static assets.
    // Pass "/" directly (not "/index.html") because Cloudflare Static Assets 307-redirects /index.html -> /.
    const assetUrl = new URL(request.url);
    assetUrl.pathname = innerPath;
    const assetResp = await env.FONT_ASSETS.fetch(new Request(assetUrl, request));
    if (assetResp.status !== 404) {
      return assetResp;
    }

    return new Response("Not found", { status: 404 });
  },
};
