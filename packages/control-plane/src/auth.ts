// SHARED_SECRET-signed tokens (recording downloads), CSRF checks for the app's
// own mutating routes, and user-scoped instance IDs. Bouncer sign-in and
// sessions are the @bouncer/client web layer's.

import { base64UrlEncode, decodeBase64UrlJson } from "@bouncer/client";

export const RECORDING_DOWNLOAD_DEFAULT_TTL_SEC = 60 * 60; // 1 hour
export const RECORDING_DOWNLOAD_MAX_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

const RECORDING_DOWNLOAD_DOMAIN_PREFIX = "browsish:recording-dl:v1:";

export interface RecordingDownloadPayload {
  recordingId: string;
  r2Key: string;
  contentType: string;
  filename: string;
  exp: number;
}

// One imported key per secret: a request under a link signs two or three messages.
const hmacKeys = new Map<string, Promise<CryptoKey>>();

export async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    hmacKeys.set(secret, key);
  }
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", await key, new TextEncoder().encode(message)),
  );
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return new Uint8Array(digest);
}

export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha as Uint8Array<ArrayBuffer>, hb as Uint8Array<ArrayBuffer>);
  }
  if (ha.byteLength !== hb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ha.byteLength; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

async function signScopedPayload(
  secret: string,
  domainPrefix: string,
  payload: unknown,
): Promise<string> {
  const payloadB64 = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const sig = await hmacSha256(secret, `${domainPrefix}${payloadB64}`);
  return `${payloadB64}.${base64UrlEncode(sig)}`;
}

async function verifyScopedPayload<T extends { exp?: unknown }>(
  secret: string,
  domainPrefix: string,
  cookieValue: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<T | null> {
  if (!secret || !cookieValue) return null;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0 || dot !== cookieValue.lastIndexOf(".")) {
    return null;
  }
  const payloadB64 = cookieValue.slice(0, dot);
  const suppliedSig = cookieValue.slice(dot + 1);
  if (!payloadB64 || !suppliedSig) return null;

  const expectedSig = base64UrlEncode(
    await hmacSha256(secret, `${domainPrefix}${payloadB64}`),
  );
  if (!(await constantTimeEqual(suppliedSig, expectedSig))) {
    return null;
  }

  let parsed: T;
  try {
    parsed = decodeBase64UrlJson<T>(payloadB64);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    nowSec > parsed.exp
  ) {
    return null;
  }
  return parsed;
}

export async function signRecordingDownloadToken(
  secret: string,
  payload: RecordingDownloadPayload,
): Promise<string> {
  return signScopedPayload(secret, RECORDING_DOWNLOAD_DOMAIN_PREFIX, payload);
}

export async function verifyRecordingDownloadToken(
  secret: string,
  token: string,
  nowSec?: number,
): Promise<RecordingDownloadPayload | null> {
  const parsed = await verifyScopedPayload<RecordingDownloadPayload>(
    secret,
    RECORDING_DOWNLOAD_DOMAIN_PREFIX,
    token,
    nowSec,
  );
  if (
    !parsed ||
    typeof parsed.recordingId !== "string" ||
    !parsed.recordingId ||
    typeof parsed.r2Key !== "string" ||
    !parsed.r2Key.startsWith("recordings/") ||
    typeof parsed.contentType !== "string" ||
    !parsed.contentType ||
    typeof parsed.filename !== "string" ||
    !parsed.filename
  ) {
    return null;
  }
  return parsed;
}

export function isSameOriginMutation(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin && origin !== "null") {
    return origin === url.origin;
  }
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite) {
    return secFetchSite === "same-origin" || secFetchSite === "none";
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

export function normalizeInstanceSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 32);
  return cleaned;
}

export async function computeUserInstancePrefix(userSub: string): Promise<string> {
  const hashBytes = await sha256Bytes(`browsish:user-inst:v1:${userSub}`);
  let userHex = "";
  for (let i = 0; i < 5; i++) {
    userHex += hashBytes[i].toString(16).padStart(2, "0");
  }
  return `u-${userHex}-`;
}

export async function computeDefaultUserInstanceId(userSub: string): Promise<string> {
  const prefix = await computeUserInstancePrefix(userSub);
  return `${prefix}browser`;
}

export async function isOwnedUserInstanceId(
  userSub: string,
  instanceId: string,
): Promise<boolean> {
  const prefix = await computeUserInstancePrefix(userSub);
  return instanceId.startsWith(prefix);
}

export async function generateUserInstanceId(
  userSub: string,
  slug: string,
): Promise<string> {
  const prefix = await computeUserInstancePrefix(userSub);
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  let randHex = "";
  for (let i = 0; i < 3; i++) {
    randHex += randBytes[i].toString(16).padStart(2, "0");
  }
  const safeSlug = normalizeInstanceSlug(slug) || "browser";
  // Format: u-<10 hex>-<slug up to 32>-<6 hex> -> max 52 chars, always matches INSTANCE_ID_RE
  return `${prefix}${safeSlug}-${randHex}`;
}

const REPORT_FILE_DOMAIN_PREFIX = "browsish:report-file:v1:";
export const REPORT_FILE_TTL_SEC = 24 * 60 * 60;

/** A link to one file of a problem report (reports.ts), for admins' agents and tools. */
export interface ReportFilePayload {
  reportId: string;
  name: string;
  exp: number;
}

export async function signReportFileToken(secret: string, payload: ReportFilePayload): Promise<string> {
  return signScopedPayload(secret, REPORT_FILE_DOMAIN_PREFIX, payload);
}

export async function verifyReportFileToken(
  secret: string,
  token: string,
  nowSec?: number,
): Promise<ReportFilePayload | null> {
  const parsed = await verifyScopedPayload<ReportFilePayload>(
    secret,
    REPORT_FILE_DOMAIN_PREFIX,
    token,
    nowSec,
  );
  if (!parsed || typeof parsed.reportId !== "string" || typeof parsed.name !== "string") {
    return null;
  }
  return parsed;
}
