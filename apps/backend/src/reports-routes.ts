import type { BouncerClient } from "@bouncer/client";
import {
  CreateProblemReportRequestSchema,
  MAX_REPORT_BODY_BYTES,
  normalizeReportIdentifier,
  ProblemReportStatusFilterSchema,
  UpdateProblemReportRequestSchema,
} from "@loopin/protocol";
import type { ReportsDO } from "./reports-do";
import {
  ADMIN_REPORTS_PATH,
  renderAdminForbiddenResponse,
  renderAdminNotFoundResponse,
  renderAdminReportDetailResponse,
  renderAdminReportsListResponse,
} from "./site/reports-admin";

export interface AuthenticatedApiUser {
  sub: string;
  authMode: "session-token" | "access-token";
  isAdmin: boolean;
}

interface ReportsRouteDeps {
  bouncer: BouncerClient;
  reportsStub: DurableObjectStub<ReportsDO>;
  origin: string;
  authenticateApi: () => Promise<AuthenticatedApiUser | null>;
  json: (body: unknown, status?: number, extraHeaders?: Record<string, string>) => Response;
}

async function readTextCapped(request: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function screenshotResponse(shot: { mimeType: "image/png" | "image/jpeg"; base64: string }): Response {
  const bytes = decodeBase64Bytes(shot.base64);
  return new Response(bytes.buffer as ArrayBuffer, {
    status: 200,
    headers: {
      "Content-Type": shot.mimeType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

function parseReportSubpath(pathname: string, basePath: string): { idOrRef: string; screenshot: boolean } | null {
  if (!pathname.startsWith(`${basePath}/`)) return null;
  const rest = pathname.slice(basePath.length + 1).replace(/\/+$/, "");
  if (!rest) return null;
  const parts = rest.split("/");
  if (parts.length === 1) {
    return { idOrRef: decodeURIComponent(parts[0]!), screenshot: false };
  }
  if (parts.length === 2 && parts[1] === "screenshot") {
    return { idOrRef: decodeURIComponent(parts[0]!), screenshot: true };
  }
  return null;
}

function isSameOriginPost(request: Request, expectedOrigin: string): boolean {
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const originHeader = request.headers.get("Origin");
  if (originHeader) {
    try {
      return new URL(originHeader).origin === new URL(expectedOrigin).origin;
    } catch {
      return false;
    }
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === new URL(expectedOrigin).origin;
    } catch {
      return false;
    }
  }
  return secFetchSite === "same-origin";
}

function withSetCookies(response: Response, setCookies?: readonly string[]): Response {
  if (!setCookies || setCookies.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleReportsApiRoute(
  request: Request,
  url: URL,
  deps: ReportsRouteDeps,
): Promise<Response | null> {
  const { pathname } = url;
  if (pathname !== "/reports" && !pathname.startsWith("/reports/")) {
    return null;
  }

  const user = await deps.authenticateApi();
  if (!user) {
    return deps.json({ error: "session_ended", message: "Missing or expired loopin session" }, 401);
  }

  // POST /reports — any signed-in user may submit a problem report.
  if (pathname === "/reports" && request.method === "POST") {
    const raw = await readTextCapped(request, MAX_REPORT_BODY_BYTES);
    if (!raw.ok) {
      return deps.json(
        { error: "payload_too_large", message: "Problem report exceeds maximum upload size (6 MB)" },
        413,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.text);
    } catch {
      return deps.json({ error: "invalid_json", message: "Invalid JSON body" }, 400);
    }

    const parsed = CreateProblemReportRequestSchema.safeParse(body);
    if (!parsed.success) {
      return deps.json(
        {
          error: "invalid_request",
          message: parsed.error.issues[0]?.message ?? "Invalid problem report",
        },
        400,
      );
    }

    const created = await deps.reportsStub.createReport(user.sub, parsed.data);
    if (!created.ok) {
      return deps.json(
        {
          error: "rate_limited",
          message: "Too many problem reports submitted in the last hour. Please try again later.",
          retryAfterSec: created.retryAfterSec,
        },
        429,
        { "Retry-After": String(created.retryAfterSec) },
      );
    }

    return deps.json(created.report, 201);
  }

  // All read/triage endpoints under /reports require Bouncer app admin access.
  if (!user.isAdmin) {
    return deps.json({ error: "forbidden", message: "Problem report management requires loopin admin access" }, 403);
  }

  if (pathname === "/reports" && request.method === "GET") {
    const statusParam = url.searchParams.get("status") ?? "open";
    const statusParsed = ProblemReportStatusFilterSchema.safeParse(statusParam);
    if (!statusParsed.success) {
      return deps.json({ error: "invalid_request", message: "status must be open, resolved, or all" }, 400);
    }
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam !== null ? Number(limitParam) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      return deps.json({ error: "invalid_request", message: "limit must be an integer between 1 and 100" }, 400);
    }
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const listed = await deps.reportsStub.listReports({ status: statusParsed.data, limit, cursor });
    return deps.json(listed);
  }

  const sub = parseReportSubpath(pathname, "/reports");
  if (!sub) {
    return deps.json({ error: "not_found", message: "Route not found" }, 404);
  }
  const normalized = normalizeReportIdentifier(sub.idOrRef);
  if (!normalized) {
    return deps.json({ error: "not_found", message: "Problem report not found" }, 404);
  }

  if (sub.screenshot) {
    if (request.method !== "GET") {
      return deps.json({ error: "method_not_allowed", message: "Method not allowed" }, 405);
    }
    const shot = await deps.reportsStub.getReportScreenshot(normalized);
    if (!shot) {
      return deps.json({ error: "not_found", message: "Screenshot not found" }, 404);
    }
    return screenshotResponse(shot);
  }

  if (request.method === "GET") {
    const includeScreenshot = url.searchParams.get("includeScreenshot") === "1" || url.searchParams.get("includeScreenshot") === "true";
    const report = await deps.reportsStub.getReport(normalized, { includeScreenshot });
    if (!report) {
      return deps.json({ error: "not_found", message: "Problem report not found" }, 404);
    }
    return deps.json(report);
  }

  if (request.method === "PATCH" || request.method === "POST") {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return deps.json({ error: "invalid_json", message: "Invalid JSON body" }, 400);
    }
    const parsed = UpdateProblemReportRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return deps.json(
        { error: "invalid_request", message: parsed.error.issues[0]?.message ?? "Invalid report update" },
        400,
      );
    }
    const updated = await deps.reportsStub.updateReport(normalized, user.sub, parsed.data);
    if (!updated) {
      return deps.json({ error: "not_found", message: "Problem report not found" }, 404);
    }
    return deps.json({ report: updated });
  }

  return deps.json({ error: "method_not_allowed", message: "Method not allowed" }, 405);
}

export async function handleAdminReportsWebRoute(
  request: Request,
  url: URL,
  deps: Pick<ReportsRouteDeps, "bouncer" | "reportsStub" | "origin">,
): Promise<Response | null> {
  const { pathname } = url;
  if (pathname !== ADMIN_REPORTS_PATH && !pathname.startsWith(`${ADMIN_REPORTS_PATH}/`)) {
    return null;
  }

  const sessionResult = await deps.bouncer.getSession(request);
  const setCookie = sessionResult.setCookie;

  if (!sessionResult.user) {
    if (request.method === "GET" || request.method === "HEAD") {
      const returnTo = `${pathname}${url.search}`;
      return withSetCookies(
        new Response(null, {
          status: 302,
          headers: {
            Location: `/auth/login?return_to=${encodeURIComponent(returnTo)}`,
            "Cache-Control": "no-store",
          },
        }),
        setCookie,
      );
    }
    return withSetCookies(new Response("Sign in required\n", { status: 401 }), setCookie);
  }

  if (!sessionResult.user.isAdmin) {
    return withSetCookies(renderAdminForbiddenResponse(deps.origin), setCookie);
  }

  if (pathname === ADMIN_REPORTS_PATH && (request.method === "GET" || request.method === "HEAD")) {
    const refQuery = url.searchParams.get("ref")?.trim() ?? "";
    let lookupError: string | undefined;
    if (refQuery) {
      const normalizedRef = normalizeReportIdentifier(refQuery);
      const match = normalizedRef
        ? await deps.reportsStub.getReport(normalizedRef, { includeScreenshot: false })
        : null;
      if (match) {
        return withSetCookies(
          new Response(null, {
            status: 302,
            headers: {
              Location: `${ADMIN_REPORTS_PATH}/${encodeURIComponent(match.id)}`,
              "Cache-Control": "no-store",
            },
          }),
          setCookie,
        );
      }
      lookupError = `No problem report matches "${refQuery}".`;
    }
    const statusParsed = ProblemReportStatusFilterSchema.safeParse(url.searchParams.get("status") ?? "open");
    const filter = statusParsed.success ? statusParsed.data : "open";
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const listed = await deps.reportsStub.listReports({ status: filter, limit: 25, cursor });
    const res = renderAdminReportsListResponse(deps.origin, {
      reports: listed.reports,
      filter,
      nextCursor: listed.nextCursor,
      lookupQuery: refQuery || undefined,
      lookupError,
    });
    return withSetCookies(
      request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res,
      setCookie,
    );
  }

  const sub = parseReportSubpath(pathname, ADMIN_REPORTS_PATH);
  if (!sub) {
    return withSetCookies(renderAdminNotFoundResponse(deps.origin, pathname), setCookie);
  }

  const normalized = normalizeReportIdentifier(sub.idOrRef);
  if (!normalized) {
    return withSetCookies(renderAdminNotFoundResponse(deps.origin, sub.idOrRef), setCookie);
  }

  if (sub.screenshot) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return withSetCookies(new Response("Method not allowed\n", { status: 405 }), setCookie);
    }
    const shot = await deps.reportsStub.getReportScreenshot(normalized);
    if (!shot) {
      return withSetCookies(new Response("Screenshot not found\n", { status: 404 }), setCookie);
    }
    const res = screenshotResponse(shot);
    return withSetCookies(
      request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res,
      setCookie,
    );
  }

  if (request.method === "GET" || request.method === "HEAD") {
    const wantsJson = url.searchParams.get("format") === "json";
    const report = await deps.reportsStub.getReport(normalized, { includeScreenshot: wantsJson });
    if (!report) {
      return withSetCookies(renderAdminNotFoundResponse(deps.origin, sub.idOrRef), setCookie);
    }
    if (wantsJson) {
      const jsonBody = JSON.stringify(report, null, 2);
      return withSetCookies(
        new Response(request.method === "HEAD" ? null : jsonBody, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${report.reference}.json"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }),
        setCookie,
      );
    }
    const res = renderAdminReportDetailResponse(deps.origin, report);
    return withSetCookies(
      request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res,
      setCookie,
    );
  }

  if (request.method === "POST") {
    if (!isSameOriginPost(request, deps.origin)) {
      return withSetCookies(new Response("Cross-origin form submission rejected\n", { status: 403 }), setCookie);
    }
    const form = await request.formData();
    const status = String(form.get("status") ?? "");
    const resolutionNote = String(form.get("resolutionNote") ?? "");
    const parsed = UpdateProblemReportRequestSchema.safeParse({ status, resolutionNote });
    if (!parsed.success) {
      return withSetCookies(new Response("Invalid status update\n", { status: 400 }), setCookie);
    }
    const updated = await deps.reportsStub.updateReport(normalized, sessionResult.user.sub, parsed.data);
    if (!updated) {
      return withSetCookies(renderAdminNotFoundResponse(deps.origin, sub.idOrRef), setCookie);
    }
    return withSetCookies(
      new Response(null, {
        status: 303,
        headers: {
          Location: `${ADMIN_REPORTS_PATH}/${encodeURIComponent(updated.id)}`,
          "Cache-Control": "no-store",
        },
      }),
      setCookie,
    );
  }

  return withSetCookies(new Response("Method not allowed\n", { status: 405 }), setCookie);
}
