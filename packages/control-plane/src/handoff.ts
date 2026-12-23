import { claimsToUser, type BouncerAccessTokenClaims, type BouncerUser } from "@bouncer/client";
import type { UserQuotaSummary } from "./quota";
import type { UserInstanceRecord } from "./account_types.ts";

export const HANDOFF_PUBKEY_PATH = "/api/handoff/pubkey";
export const HANDOFF_SESSION_PATH = "/api/handoff/session";
export const DEFAULT_HANDOFF_CORS_ORIGIN =
  "chrome-extension://bckkdkglbcghhkppcpdigcpgjccdggig";
const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
export const HANDOFF_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

export interface HandoffBouncerVerifier {
  verifyAccessToken(accessToken: string): Promise<BouncerAccessTokenClaims>;
}

export type EnsureBrowserOutcome =
  | { ok: true; instance: UserInstanceRecord; created: boolean }
  | { ok: false; status: number; error: string };

export interface HandoffBackend {
  ensureUserQuota(user: BouncerUser): Promise<UserQuotaSummary>;
  ensureUserBrowser(userSub: string): Promise<EnsureBrowserOutcome>;
  forwardPubkey(instance: UserInstanceRecord, userSub: string): Promise<Response>;
  forwardSession(
    instance: UserInstanceRecord,
    userSub: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<Response>;
  buildOpenUrl(instance: UserInstanceRecord): Promise<string>;
}

export function isHandoffPath(pathname: string): boolean {
  return pathname === HANDOFF_PUBKEY_PATH || pathname === HANDOFF_SESSION_PATH;
}

export function parseHandoffCorsOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [DEFAULT_HANDOFF_CORS_ORIGIN];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : [DEFAULT_HANDOFF_CORS_ORIGIN];
}

/** Extracts Chrome extension IDs from `HANDOFF_CORS_ORIGINS` (defaulting to the published Loopin extension). */
export function parseHandoffExtensionIds(raw: string | undefined): string[] {
  const ids: string[] = [];
  for (const origin of parseHandoffCorsOrigins(raw)) {
    const match = CHROME_EXTENSION_ORIGIN_RE.exec(origin);
    if (match) ids.push(match[1]);
  }
  return ids;
}

export function handoffCorsHeaders(
  originHeader: string | null,
  allowedOrigins: readonly string[],
): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (originHeader && allowedOrigins.includes(originHeader)) {
    headers["Access-Control-Allow-Origin"] = originHeader;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function jsonWithHeaders(
  data: unknown,
  status: number,
  extraHeaders: Record<string, string>,
): Response {
  return Response.json(data, {
    status,
    headers: extraHeaders,
  });
}

function extractBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsed = Number(contentLengthHeader);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export async function handleHandoffRequest(
  request: Request,
  options: {
    bouncer: HandoffBouncerVerifier;
    backend: HandoffBackend;
    corsOrigins?: string;
  },
): Promise<Response> {
  const url = new URL(request.url);
  const allowedOrigins = parseHandoffCorsOrigins(options.corsOrigins);
  const corsHeaders = handoffCorsHeaders(request.headers.get("origin"), allowedOrigins);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (url.pathname === HANDOFF_PUBKEY_PATH && request.method !== "GET") {
    return jsonWithHeaders(
      { error: "Method not allowed" },
      405,
      { ...corsHeaders, Allow: "GET, OPTIONS" },
    );
  }
  if (url.pathname === HANDOFF_SESSION_PATH && request.method !== "POST") {
    return jsonWithHeaders(
      { error: "Method not allowed" },
      405,
      { ...corsHeaders, Allow: "POST, OPTIONS" },
    );
  }

  const bearerToken = extractBearerToken(request.headers.get("authorization"));
  if (!bearerToken) {
    return jsonWithHeaders({ error: "Authentication required" }, 401, corsHeaders);
  }

  let user: BouncerUser;
  try {
    const claims = await options.bouncer.verifyAccessToken(bearerToken);
    user = claimsToUser(claims);
  } catch {
    return jsonWithHeaders({ error: "Authentication required" }, 401, corsHeaders);
  }

  if (user.waitlisted) {
    return jsonWithHeaders({ error: "Account is on the waitlist" }, 403, corsHeaders);
  }

  try {
    const quota = await options.backend.ensureUserQuota(user);
    if (quota.tier === "trial" && quota.exhausted) {
      const limitMins = Math.max(1, Math.round((quota.limitMs ?? 600_000) / 60_000));
      return jsonWithHeaders(
        {
          error: "quota_exceeded",
          message: `Free trial limit reached (${limitMins} browser minutes used).`,
          quota,
        },
        403,
        corsHeaders,
      );
    }

    let sessionBody: Uint8Array | null = null;
    if (url.pathname === HANDOFF_SESSION_PATH) {
      const read = await readBodyCapped(request, HANDOFF_MAX_PAYLOAD_BYTES);
      if (!read.ok) {
        return jsonWithHeaders(
          { error: "Handoff payload exceeds 32 MiB limit" },
          413,
          corsHeaders,
        );
      }
      sessionBody = read.bytes;
    }

    const ensured = await options.backend.ensureUserBrowser(user.sub);
    if (!ensured.ok) {
      return jsonWithHeaders({ error: ensured.error }, ensured.status, corsHeaders);
    }

    if (url.pathname === HANDOFF_PUBKEY_PATH) {
      const containerRes = await options.backend.forwardPubkey(ensured.instance, user.sub);
      const body = await containerRes.text();
      return new Response(body, {
        status: containerRes.status,
        headers: {
          "Content-Type": containerRes.headers.get("content-type") ?? "application/json",
          ...corsHeaders,
        },
      });
    }

    const contentType = request.headers.get("content-type") ?? "application/json";
    const containerRes = await options.backend.forwardSession(
      ensured.instance,
      user.sub,
      sessionBody ?? new Uint8Array(0),
      contentType,
    );

    const rawText = await containerRes.text();
    if (!containerRes.ok) {
      return new Response(rawText, {
        status: containerRes.status,
        headers: {
          "Content-Type": containerRes.headers.get("content-type") ?? "application/json",
          ...corsHeaders,
        },
      });
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return jsonWithHeaders(
        { error: "Invalid response from browser container" },
        502,
        corsHeaders,
      );
    }

    const openUrl = await options.backend.buildOpenUrl(ensured.instance);
    return jsonWithHeaders(
      {
        ...parsed,
        openUrl,
      },
      containerRes.status,
      corsHeaders,
    );
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : "Browser container is starting up; please try again.";
    return jsonWithHeaders({ error: message }, 503, corsHeaders);
  }
}
