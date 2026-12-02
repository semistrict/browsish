import { DurableObject } from "cloudflare:workers";
import {
  renderAppIconPng,
  renderManifest,
  renderServiceWorker,
} from "./pwa";
import {
  generateVapidKeyPair,
  sendWebPush,
  validatePushSubscription,
  type StoredPushSubscription,
  type VapidKeys,
} from "./webpush";

export interface Env {
  BROWSISH: DurableObjectNamespace<BrowsishContainer>;
  PROFILE_MIGRATIONS: R2Bucket;
  SHARED_SECRET: string;
}

type AccessMode = "r" | "rw";

const INSTANCE_TYPE = "standard-4" as const;
const BROWSISH_PORT = 4747;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const CONTAINER_SAFETY_INACTIVITY_MS = 15 * 60 * 1000;
const ALARM_INTERVAL_MS = 2 * 60 * 1000;
const LIVE_CHECKPOINT_INTERVAL_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 45_000;
const R2_MULTIPART_CHUNK_BYTES = 6 * 1024 * 1024; // >= 5 MiB R2 minimum part size

const TRUSTED_INSTANCE_HEADER = "x-browsish-instance";
const TRUSTED_MODE_HEADER = "x-browsish-mode";
const TRUSTED_START_URL_HEADER = "x-browsish-start-url";
const TRUSTED_ORIGIN_HEADER = "x-browsish-origin";
const TRUSTED_BASE_PATH_HEADER = "x-browsish-base-path";

// BVS binary wire envelope: [magic:u16][version:u8][msg_type:u8][flags:u8][reserved:u8][len:u32]
const BVS_HEADER_LEN = 10;
const BVS_MSG_CLIENT_HELLO = 0x80;

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LEGACY_TOKEN_RE = /^(r|rw)\.([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\.([A-Za-z0-9_-]{22})$/;
const JWT_TOKEN_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const SIG_BYTES = 16; // 128-bit truncated HMAC-SHA256 (legacy v1 tokens)
const JWT_HEADER_B64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"; // {"alg":"HS256","typ":"JWT"}

type SnapshotRecord = {
  snapshot_id: string;
  image_ref: string;
  size_bytes: number;
  updated_at: number;
};

interface ContainerActivity {
  active_clients: number;
  last_activity_ms: number;
  idle_ms: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64UrlText(b64url: string): string | null {
  try {
    const padded =
      b64url.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (b64url.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function sanitizeStartUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function computeLegacySignature(
  secret: string,
  mode: AccessMode,
  instanceId: string,
): Promise<string> {
  const key = await importHmacKey(secret);
  const full = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`browsish:v1:${mode}:${instanceId}`),
    ),
  );
  return toBase64Url(full.subarray(0, SIG_BYTES));
}

async function computeJwtSignature(
  secret: string,
  signingInput: string,
): Promise<string> {
  const key = await importHmacKey(secret);
  const full = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(signingInput),
    ),
  );
  return toBase64Url(full);
}

async function signToken(
  secret: string,
  mode: AccessMode,
  instanceId: string,
  startUrl?: string | null,
  exp?: number | null,
): Promise<string> {
  const payload: { m: AccessMode; i: string; u?: string; exp?: number } = {
    m: mode,
    i: instanceId,
  };
  if (startUrl) payload.u = startUrl;
  if (typeof exp === "number" && Number.isFinite(exp)) payload.exp = exp;
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const sig = await computeJwtSignature(secret, signingInput);
  return `${signingInput}.${sig}`;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return new Uint8Array(digest);
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function verifyToken(
  secret: string,
  token: string,
): Promise<{
  mode: AccessMode;
  instanceId: string;
  startUrl: string | null;
  exp: number | null;
} | null> {
  if (!secret) {
    return null;
  }

  // 1. Backward-compatible legacy v1 capability token: <r|rw>.<instanceId>.<22-char-sig>
  const legacyMatch = LEGACY_TOKEN_RE.exec(token);
  if (legacyMatch) {
    const mode = legacyMatch[1] as AccessMode;
    const instanceId = legacyMatch[2];
    const suppliedSig = legacyMatch[3];
    const expectedSig = await computeLegacySignature(secret, mode, instanceId);
    const ok = await constantTimeEqual(suppliedSig, expectedSig);
    return ok ? { mode, instanceId, startUrl: null, exp: null } : null;
  }

  // 2. Standard HS256 JWT capability token: <header>.<payload>.<sig>
  const jwtMatch = JWT_TOKEN_RE.exec(token);
  if (!jwtMatch) {
    return null;
  }
  const [, headerB64, payloadB64, suppliedSig] = jwtMatch;
  const expectedSig = await computeJwtSignature(secret, `${headerB64}.${payloadB64}`);
  if (!(await constantTimeEqual(suppliedSig, expectedSig))) {
    return null;
  }

  const headerText = fromBase64UrlText(headerB64);
  const payloadText = fromBase64UrlText(payloadB64);
  if (!headerText || !payloadText) {
    return null;
  }

  let headerObj: { alg?: unknown };
  let payloadObj: { m?: unknown; i?: unknown; u?: unknown; exp?: unknown };
  try {
    headerObj = JSON.parse(headerText);
    payloadObj = JSON.parse(payloadText);
  } catch {
    return null;
  }

  if (headerObj.alg !== "HS256") {
    return null;
  }
  if (payloadObj.m !== "r" && payloadObj.m !== "rw") {
    return null;
  }
  if (typeof payloadObj.i !== "string" || !INSTANCE_ID_RE.test(payloadObj.i)) {
    return null;
  }
  if (typeof payloadObj.exp === "number" && Date.now() / 1000 > payloadObj.exp) {
    return null;
  }

  let startUrl: string | null = null;
  if (payloadObj.u !== undefined && payloadObj.u !== null) {
    startUrl = sanitizeStartUrl(payloadObj.u);
    if (!startUrl) {
      return null;
    }
  }

  return {
    mode: payloadObj.m,
    instanceId: payloadObj.i,
    startUrl,
    exp: typeof payloadObj.exp === "number" && Number.isFinite(payloadObj.exp) ? payloadObj.exp : null,
  };
}

function isWriteOnlyDebugPath(pathname: string): boolean {
  if (
    pathname === "/api/cdp" ||
    pathname.startsWith("/api/cdp/") ||
    pathname === "/api/archive.mhtml" ||
    pathname === "/api/fonts" ||
    pathname === "/api/reference.png" ||
    pathname === "/api/prompts" ||
    pathname.startsWith("/api/prompts/") ||
    pathname === "/api/notifications" ||
    pathname.startsWith("/api/notifications/") ||
    pathname === "/api/permissions" ||
    pathname.startsWith("/api/permissions/") ||
    pathname === "/api/extensions" ||
    pathname.startsWith("/api/extensions/") ||
    pathname === "/api/events" ||
    pathname === "/api/theme" ||
    pathname === "/api/viewport" ||
    pathname.startsWith("/_browsish/push/")
  ) {
    return true;
  }
  return (
    /^\/api\/tabs\/[^/]+\/(cdp|archive\.mhtml|fonts|reference\.png|emulation)$/.test(pathname) ||
    /^\/api\/sessions\/[^/]+\/reference\.png$/.test(pathname)
  );
}

async function computeNotifySecret(
  sharedSecret: string,
  instanceId: string,
): Promise<string> {
  const key = await importHmacKey(sharedSecret);
  const full = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`browsish:notify:v1:${instanceId}`),
    ),
  );
  return toBase64Url(full);
}

function sanitizeLabel(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "inst";
}

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function streamToR2(
  bucket: R2Bucket,
  key: string,
  stream: ReadableStream<Uint8Array>,
): Promise<number> {
  const reader = stream.getReader();
  const buffered: Uint8Array[] = [];
  let bufferedLen = 0;
  let totalBytes = 0;
  let multipart: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];
  let partNumber = 1;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      buffered.push(value);
      bufferedLen += value.byteLength;
      totalBytes += value.byteLength;

      while (bufferedLen >= R2_MULTIPART_CHUNK_BYTES) {
        if (!multipart) {
          multipart = await bucket.createMultipartUpload(key);
        }
        const merged = concatBytes(buffered, bufferedLen);
        const chunk = merged.subarray(0, R2_MULTIPART_CHUNK_BYTES);
        const remainder = merged.subarray(R2_MULTIPART_CHUNK_BYTES);
        buffered.length = 0;
        bufferedLen = remainder.byteLength;
        if (remainder.byteLength > 0) {
          buffered.push(remainder);
        }
        const uploaded = await multipart.uploadPart(partNumber++, chunk);
        parts.push(uploaded);
      }
    }

    if (totalBytes === 0) {
      return 0;
    }

    if (multipart) {
      if (bufferedLen > 0) {
        const finalChunk = concatBytes(buffered, bufferedLen);
        const uploaded = await multipart.uploadPart(partNumber++, finalChunk);
        parts.push(uploaded);
      }
      await multipart.complete(parts);
    } else {
      const single = concatBytes(buffered, bufferedLen);
      await bucket.put(key, single);
    }

    return totalBytes;
  } catch (err) {
    if (multipart) {
      await multipart.abort().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

function buildInjectedClientSnippet(params: {
  basePath: string;
  mode: AccessMode;
  instanceId: string;
  readUrl: string;
  readWriteUrl: string | null;
}): string {
  const cfgJson = JSON.stringify(params).replace(/</g, "\\u003c");
  return `<script>
(() => {
  const CFG = ${cfgJson};

  // Rewrite root-relative /api/... calls to stay inside /i/<token>/api/...
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" && input.startsWith("/api/")) {
      return origFetch(CFG.basePath + input.slice(1), init);
    }
    if (input instanceof Request) {
      const u = new URL(input.url);
      if (u.origin === location.origin && u.pathname.startsWith("/api/")) {
        u.pathname = CFG.basePath + u.pathname.slice(1);
        return origFetch(new Request(u.toString(), input), init);
      }
    }
    return origFetch(input, init);
  };

  // Rewrite download anchor clicks (/api/downloads/...) to stay under /i/<token>/
  const origCreate = document.createElement.bind(document);
  document.createElement = function(tagName, options) {
    const el = origCreate(tagName, options);
    if (typeof tagName === "string" && tagName.toLowerCase() === "a") {
      const desc = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "href");
      if (desc && desc.set && desc.get) {
        Object.defineProperty(el, "href", {
          configurable: true,
          get() { return desc.get.call(this); },
          set(val) {
            if (typeof val === "string" && val.startsWith("/api/")) {
              desc.set.call(this, CFG.basePath + val.slice(1));
            } else {
              desc.set.call(this, val);
            }
          },
        });
      }
    }
    return el;
  };

  function copyWithFeedback(btn, text, origLabel) {
    const done = () => {
      btn.textContent = "copied!";
      btn.classList.add("browsish-share-copied");
      setTimeout(() => {
        btn.textContent = origLabel;
        btn.classList.remove("browsish-share-copied");
      }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => {
        window.prompt("Copy link:", text);
      });
    } else {
      window.prompt("Copy link:", text);
    }
  }

  function mountShareUi() {
    const chrome = document.getElementById("chrome");
    const statusPill = document.getElementById("status-pill");
    if (!chrome) return;

    const style = document.createElement("style");
    style.textContent = \`
      .browsish-share-group {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .browsish-share-btn {
        height: 26px;
        padding: 0 9px;
        border: 1px solid #334155;
        background: #111827;
        color: #cbd5e1;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .browsish-share-btn:hover {
        border-color: #38bdf8;
        color: #38bdf8;
      }
      .browsish-share-btn.write {
        border-color: #0369a1;
        color: #7dd3fc;
      }
      .browsish-share-btn.browsish-share-copied {
        border-color: #22c55e;
        color: #86efac;
      }
      .browsish-ro-badge {
        height: 24px;
        padding: 0 8px;
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        background: rgba(245, 158, 11, 0.14);
        border: 1px solid rgba(245, 158, 11, 0.4);
        color: #fcd34d;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }
      body.browsish-readonly #surface {
        pointer-events: none;
        cursor: default;
      }
      body.browsish-readonly #btn-new-tab,
      body.browsish-readonly .tab-close,
      body.browsish-readonly #btn-back,
      body.browsish-readonly #btn-fwd,
      body.browsish-readonly #btn-reload {
        opacity: 0.4;
        pointer-events: none;
      }
      body.browsish-readonly #url-input {
        opacity: 0.75;
        pointer-events: none;
      }
    \`;
    document.head.appendChild(style);

    const group = document.createElement("div");
    group.className = "browsish-share-group";

    if (CFG.mode === "r") {
      document.body.classList.add("browsish-readonly");
      const badge = document.createElement("span");
      badge.className = "browsish-ro-badge";
      badge.textContent = "view only";
      badge.title = "Read-only link for instance " + CFG.instanceId;
      group.appendChild(badge);
    }

    const btnRead = document.createElement("button");
    btnRead.type = "button";
    btnRead.className = "browsish-share-btn";
    btnRead.textContent = "share read";
    btnRead.title = "Copy read-only link for " + CFG.instanceId;
    btnRead.addEventListener("click", () => copyWithFeedback(btnRead, CFG.readUrl, "share read"));
    group.appendChild(btnRead);

    if (CFG.mode === "rw" && CFG.readWriteUrl) {
      const btnWrite = document.createElement("button");
      btnWrite.type = "button";
      btnWrite.className = "browsish-share-btn write";
      btnWrite.textContent = "share write";
      btnWrite.title = "Copy read/write link for " + CFG.instanceId;
      btnWrite.addEventListener("click", () => copyWithFeedback(btnWrite, CFG.readWriteUrl, "share write"));
      group.appendChild(btnWrite);
    }

    if (statusPill && statusPill.parentNode === chrome) {
      chrome.insertBefore(group, statusPill);
    } else {
      chrome.appendChild(group);
    }

    document.title = "browsish — " + CFG.instanceId + (CFG.mode === "r" ? " (read-only)" : "");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountShareUi, { once: true });
  } else {
    mountShareUi();
  }
})();
</script>`;
}

const MAX_PUSH_SUBSCRIPTIONS = 16;

function isPermanentSnapshotMissingError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("not found") ||
    msg.includes("no such snapshot") ||
    msg.includes("does not exist") ||
    msg.includes("expired") ||
    msg.includes("404")
  );
}

export class BrowsishContainer extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve();
  private exclusiveDepth = 0;
  private startingPromise: Promise<void> | null = null;
  private vapidInitPromise: Promise<VapidKeys> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      const container = this.ctx.container;
      if (container?.running) {
        await container
          .setInactivityTimeout(CONTAINER_SAFETY_INACTIVITY_MS)
          .catch((err) =>
            console.error("Failed to restore inactivity timeout:", err),
          );
        await this.ensureAlarmScheduled();
      }
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS instance_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        snapshot_id TEXT NOT NULL,
        image_ref TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private async getOrCreateVapidKeys(): Promise<VapidKeys> {
    const existing = this.getState("vapid_keys_json");
    if (existing) {
      try {
        return JSON.parse(existing) as VapidKeys;
      } catch {
        // regenerate below
      }
    }
    if (!this.vapidInitPromise) {
      this.vapidInitPromise = (async () => {
        const recheck = this.getState("vapid_keys_json");
        if (recheck) {
          try {
            return JSON.parse(recheck) as VapidKeys;
          } catch {
            // regenerate below
          }
        }
        const keys = await generateVapidKeyPair();
        this.setState("vapid_keys_json", JSON.stringify(keys));
        return keys;
      })().finally(() => {
        this.vapidInitPromise = null;
      });
    }
    return this.vapidInitPromise;
  }

  private listPushSubscriptions(): StoredPushSubscription[] {
    return this.ctx.storage.sql
      .exec<StoredPushSubscription>(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_at DESC",
      )
      .toArray();
  }

  private savePushSubscription(sub: StoredPushSubscription): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         created_at = excluded.created_at`,
      sub.endpoint,
      sub.p256dh,
      sub.auth,
      Date.now(),
    );
    // Cap stored push subscriptions per instance, evicting oldest entries first.
    this.ctx.storage.sql.exec(
      `DELETE FROM push_subscriptions
       WHERE endpoint NOT IN (
         SELECT endpoint FROM push_subscriptions
         ORDER BY created_at DESC
         LIMIT ?
       )`,
      MAX_PUSH_SUBSCRIPTIONS,
    );
  }

  private deletePushSubscription(endpoint: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM push_subscriptions WHERE endpoint = ?",
      endpoint,
    );
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    this.exclusiveDepth++;
    const result = this.queue.then(operation).finally(() => {
      this.exclusiveDepth--;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  private getState(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM runtime_state WHERE key = ?",
        key,
      )
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setState(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO runtime_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  private deleteState(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM runtime_state WHERE key = ?", key);
  }

  private getSnapshot(): SnapshotRecord | null {
    const rows = this.ctx.storage.sql
      .exec<SnapshotRecord>(
        "SELECT snapshot_id, image_ref, size_bytes, updated_at FROM instance_snapshot WHERE id = 1",
      )
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private saveSnapshot(row: SnapshotRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO instance_snapshot (id, snapshot_id, image_ref, size_bytes, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         snapshot_id = excluded.snapshot_id,
         image_ref = excluded.image_ref,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at`,
      row.snapshot_id,
      row.image_ref,
      row.size_bytes,
      row.updated_at,
    );
  }

  private clearSnapshot(): void {
    this.ctx.storage.sql.exec("DELETE FROM instance_snapshot WHERE id = 1");
  }

  private requireContainer(): Container {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("Container binding is not configured on this Durable Object");
    }
    return container;
  }

  private getCurrentImageRef(): string {
    const container = this.requireContainer();
    const ref = container.images?.browsish;
    if (!ref) {
      throw new Error('Named container image "browsish" is not configured');
    }
    return ref;
  }

  private async ensureAlarmScheduled(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const target = Date.now() + ALARM_INTERVAL_MS;
    if (existing === null || existing > target + 30_000) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private async waitForHealthz(): Promise<void> {
    const container = this.requireContainer();
    const port = container.getTcpPort(BROWSISH_PORT);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastError: unknown;

    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error("Container exited before becoming ready on port 4747");
      }
      try {
        const res = await port.fetch("http://container/healthz", {
          signal: AbortSignal.timeout(1500),
        });
        await res.body?.cancel();
        if (res.ok) {
          return;
        }
        lastError = new Error(`Health check returned ${res.status}`);
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(250);
    }

    throw new Error("Timed out waiting for browsish on port 4747", {
      cause: lastError,
    });
  }

  private async waitForContainerShell(): Promise<void> {
    const container = this.requireContainer();
    const deadline = Date.now() + 30_000;
    let lastError: unknown;

    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error("Migration container exited before shell became ready");
      }
      try {
        const proc = await container.exec(["true"]);
        const code = await proc.exitCode;
        if (code === 0) {
          return;
        }
        lastError = new Error(`exec true exited with ${code}`);
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(250);
    }

    throw new Error("Timed out waiting for migration container shell", {
      cause: lastError,
    });
  }

  private async queryActivity(): Promise<ContainerActivity | null> {
    const container = this.requireContainer();
    if (!container.running) {
      return null;
    }
    try {
      const res = await container
        .getTcpPort(BROWSISH_PORT)
        .fetch("http://container/api/activity", {
          signal: AbortSignal.timeout(3000),
        });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      return (await res.json()) as ContainerActivity;
    } catch {
      return null;
    }
  }

  private async destroyAndWait(reason: string): Promise<void> {
    const container = this.requireContainer();
    if (!container.running) {
      return;
    }
    const stopped = container.monitor().catch(() => {});
    await container.destroy(reason);
    await Promise.race([stopped, scheduler.wait(5000)]);
    const deadline = Date.now() + 5000;
    while (container.running && Date.now() < deadline) {
      await scheduler.wait(100);
    }
    // Brief settle so the runtime finishes detaching the destroyed instance handle.
    await scheduler.wait(350);
  }

  private async quiesceAndSnapshotAndDestroy(
    instanceId: string,
    reason: string,
  ): Promise<SnapshotRecord | null> {
    const container = this.requireContainer();
    if (!container.running) {
      this.deleteState("active_image_ref");
      return null;
    }

    const imageRef = this.getState("active_image_ref") ?? this.getCurrentImageRef();

    try {
      const proc = await container.exec(["/usr/local/bin/browsish-ctl", "quiesce"]);
      const out = await proc.output();
      if (out.exitCode !== 0) {
        const stderr = new TextDecoder().decode(out.stderr);
        throw new Error(`browsish-ctl quiesce exited ${out.exitCode}: ${stderr}`);
      }
    } catch (err) {
      await container.exec(["/usr/local/bin/browsish-ctl", "resume"]).catch(() => {});
      throw new Error("Refusing to snapshot/destroy container after quiesce failure", {
        cause: err,
      });
    }

    let snap: { id: string; size: number };
    try {
      snap = await container.snapshotContainer({
        name: `${reason}-${sanitizeLabel(instanceId)}-${Date.now()}`,
      });
    } catch (err) {
      // Quiesce succeeded, so resume Chromium before propagating the error so the
      // container doesn't remain stuck paused while still running.
      await container.exec(["/usr/local/bin/browsish-ctl", "resume"]).catch(() => {});
      throw err;
    }

    const row: SnapshotRecord = {
      snapshot_id: snap.id,
      image_ref: imageRef,
      size_bytes: snap.size,
      updated_at: Date.now(),
    };
    this.saveSnapshot(row);
    this.setState("last_checkpoint_ms", String(row.updated_at));

    await this.destroyAndWait(`Stopped after ${reason} snapshot`);
    this.deleteState("active_image_ref");
    return row;
  }

  private async takeLiveSnapshot(
    instanceId: string,
    reason: string,
  ): Promise<SnapshotRecord> {
    const container = this.requireContainer();
    if (!container.running) {
      throw new Error("Container is not running");
    }
    const imageRef = this.getState("active_image_ref") ?? this.getCurrentImageRef();
    const snap = await container.snapshotContainer({
      name: `${reason}-${sanitizeLabel(instanceId)}-${Date.now()}`,
    });
    const row: SnapshotRecord = {
      snapshot_id: snap.id,
      image_ref: imageRef,
      size_bytes: snap.size,
      updated_at: Date.now(),
    };
    this.saveSnapshot(row);
    this.setState("last_checkpoint_ms", String(row.updated_at));
    return row;
  }

  /**
   * Automatically migrates `/data/profile` when a newer browsish container image is deployed.
   */
  private async migrateSnapshotToCurrentImage(
    instanceId: string,
    stored: SnapshotRecord,
    targetImage: string,
  ): Promise<SnapshotRecord | null> {
    const container = this.requireContainer();
    const r2Key = `migrations/${sanitizeLabel(instanceId)}-${Date.now()}-${crypto.randomUUID()}.tar.gz`;
    let uploadedBytes = 0;

    console.log(
      `Migrating profile for ${instanceId} from ${stored.image_ref} -> ${targetImage}`,
    );

    try {
      try {
        container.start({
          containerSnapshot: { id: stored.snapshot_id },
          entrypoint: ["sleep", "infinity"],
          instance: INSTANCE_TYPE,
          enableInternet: false,
        });
        await this.waitForContainerShell();
      } catch (err) {
        if (container.running) {
          await this.destroyAndWait("Failed migration source start").catch(() => {});
        }
        if (isPermanentSnapshotMissingError(err)) {
          console.warn(
            `Old snapshot ${stored.snapshot_id} is permanently unavailable; starting fresh on new image:`,
            err,
          );
          this.clearSnapshot();
          return null;
        }
        // Preserve stored snapshot metadata on transient startup/shell failures so
        // the user's profile is never silently wiped.
        throw err;
      }

      const exportProc = await container.exec(
        [
          "sh",
          "-c",
          'if [ -d /data/profile ] && [ -n "$(ls -A /data/profile 2>/dev/null)" ]; then tar -czf - -C /data profile; fi',
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      const stderrPromise = exportProc.stderr
        ? new Response(exportProc.stderr).text()
        : Promise.resolve("");

      if (exportProc.stdout) {
        uploadedBytes = await streamToR2(
          this.env.PROFILE_MIGRATIONS,
          r2Key,
          exportProc.stdout,
        );
      }

      const [exportExit, exportErr] = await Promise.all([
        exportProc.exitCode,
        stderrPromise,
      ]);
      if (exportExit !== 0) {
        throw new Error(
          `Profile export tar failed (exit ${exportExit}): ${exportErr}`,
        );
      }

      await this.destroyAndWait("Completed profile export from old snapshot");

      container.start({
        image: targetImage,
        entrypoint: ["sleep", "infinity"],
        instance: INSTANCE_TYPE,
        enableInternet: false,
      });
      await this.waitForContainerShell();

      if (uploadedBytes > 0) {
        const obj = await this.env.PROFILE_MIGRATIONS.get(r2Key);
        if (!obj || !obj.body) {
          throw new Error(`Temporary migration archive ${r2Key} missing in R2`);
        }

        const importProc = await container.exec(
          [
            "sh",
            "-c",
            "mkdir -p /data && rm -rf /data/profile && tar -xzf - -C /data && rm -f /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie && sync",
          ],
          { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
        );

        const importStderrPromise = importProc.stderr
          ? new Response(importProc.stderr).text()
          : Promise.resolve("");

        await obj.body.pipeTo(importProc.stdin!);

        const [importExit, importErr] = await Promise.all([
          importProc.exitCode,
          importStderrPromise,
        ]);
        if (importExit !== 0) {
          throw new Error(
            `Profile import tar failed (exit ${importExit}): ${importErr}`,
          );
        }
      }

      const newSnap = await container.snapshotContainer({
        name: `migrated-${sanitizeLabel(instanceId)}-${Date.now()}`,
      });
      const migratedRow: SnapshotRecord = {
        snapshot_id: newSnap.id,
        image_ref: targetImage,
        size_bytes: newSnap.size,
        updated_at: Date.now(),
      };
      this.saveSnapshot(migratedRow);

      await this.destroyAndWait("Completed profile import onto new image");
      console.log(
        `Migrated ${instanceId} (${uploadedBytes} tar.gz bytes) -> snapshot ${newSnap.id}`,
      );
      return migratedRow;
    } finally {
      if (uploadedBytes > 0) {
        await this.env.PROFILE_MIGRATIONS.delete(r2Key).catch((err) =>
          console.warn("Failed to clean up temp R2 migration archive:", err),
        );
      }
    }
  }

  private async ensureRunning(
    instanceId: string,
    startUrl: string | null = null,
    publicOrigin: string | null = null,
  ): Promise<void> {
    const container = this.requireContainer();
    const currentImage = this.getCurrentImageRef();

    if (
      this.exclusiveDepth === 0 &&
      !this.startingPromise &&
      container.running &&
      this.getState("active_image_ref") === currentImage
    ) {
      return;
    }

    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }

    const startTask = this.exclusive(async () => {
      const targetImage = this.getCurrentImageRef();
      const activeImage = this.getState("active_image_ref");
      this.setState("instance_id", instanceId);
      const effectiveStartUrl = startUrl ?? this.getState("start_url");
      if (startUrl && !this.getState("start_url")) {
        this.setState("start_url", startUrl);
      }
      if (publicOrigin) {
        this.setState("public_origin", publicOrigin);
      }
      const effectiveOrigin = publicOrigin ?? this.getState("public_origin");
      const envMap: Record<string, string> = {};
      if (effectiveStartUrl) {
        envMap.BROWSISH_START_URL = effectiveStartUrl;
      }
      if (effectiveOrigin && this.env.SHARED_SECRET) {
        envMap.BROWSISH_NOTIFY_WEBHOOK = `${effectiveOrigin}/_browsish/internal/notify/${encodeURIComponent(instanceId)}`;
        envMap.BROWSISH_NOTIFY_SECRET = await computeNotifySecret(
          this.env.SHARED_SECRET,
          instanceId,
        );
      }
      const containerEnv = Object.keys(envMap).length > 0 ? envMap : undefined;

      if (container.running && activeImage === targetImage) {
        await this.waitForHealthz();
        return;
      }

      // If running an older image and idle, seamlessly upgrade now.
      if (container.running && activeImage && activeImage !== targetImage) {
        const activity = await this.queryActivity();
        if (!activity || activity.active_clients === 0) {
          await this.quiesceAndSnapshotAndDestroy(instanceId, "pre-upgrade");
        } else {
          await this.waitForHealthz();
          return;
        }
      } else if (container.running && !activeImage) {
        await this.destroyAndWait("Resetting container with unknown image state");
      }

      if (!container.running) {
        let snapshot = this.getSnapshot();

        if (snapshot && snapshot.image_ref !== targetImage) {
          snapshot = await this.migrateSnapshotToCurrentImage(
            instanceId,
            snapshot,
            targetImage,
          );
        }

        const startAndWait = async (opts: ContainerStartupOptions) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            container.start(opts);
            try {
              await container.setInactivityTimeout(CONTAINER_SAFETY_INACTIVITY_MS);
              await this.waitForHealthz();
              return;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (attempt === 0 && msg.includes("not been started")) {
                await scheduler.wait(500);
                continue;
              }
              throw err;
            }
          }
        };

        if (snapshot) {
          try {
            await startAndWait({
              containerSnapshot: { id: snapshot.snapshot_id },
              instance: INSTANCE_TYPE,
              enableInternet: true,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (container.running) {
              await this.destroyAndWait("Failed snapshot boot").catch(() => {});
            }
            if (isPermanentSnapshotMissingError(err)) {
              console.warn(
                `Snapshot ${snapshot.snapshot_id} permanently missing (${msg}); falling back to fresh image`,
              );
              this.clearSnapshot();
              await startAndWait({
                image: targetImage,
                instance: INSTANCE_TYPE,
                enableInternet: true,
                env: containerEnv,
              });
            } else {
              // Do not boot an empty profile over a transient restore failure (whose next
              // checkpoint would overwrite the user's persisted profile).
              throw err;
            }
          }
        } else {
          await startAndWait({
            image: targetImage,
            instance: INSTANCE_TYPE,
            enableInternet: true,
            env: containerEnv,
          });
        }

        const now = Date.now();
        this.setState("active_image_ref", targetImage);
        this.setState("last_activity_ms", String(now));
        this.setState("last_checkpoint_ms", String(now));
        await this.ensureAlarmScheduled();
      }
    });

    this.startingPromise = startTask.finally(() => {
      if (this.startingPromise === startTask) {
        this.startingPromise = null;
      }
    });

    await this.startingPromise;
  }

  private async proxyReadOnlyWebSocket(
    forwarded: Request,
  ): Promise<Response> {
    const upstreamRes = await this.requireContainer()
      .getTcpPort(BROWSISH_PORT)
      .fetch(forwarded);

    const upstream = upstreamRes.webSocket;
    if (!upstream) {
      return upstreamRes;
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    let helloForwarded = false;

    upstream.addEventListener("message", (event) => {
      try {
        server.send(event.data);
      } catch {
        // client already closed
      }
    });

    upstream.addEventListener("close", (event) => {
      try {
        server.close(event.code || 1000, event.reason || "");
      } catch {
        // ignore
      }
    });

    upstream.addEventListener("error", () => {
      try {
        server.close(1011, "upstream error");
      } catch {
        // ignore
      }
    });

    // Edge-enforced read-only gate: allow ONLY the initial BVS ClientHello (0x80)
    // so the viewer can attach and stream frames; silently drop all input/navigation/tab mutations.
    server.addEventListener("message", async (event) => {
      if (helloForwarded) {
        return;
      }
      const data = event.data as unknown;
      let bytes: Uint8Array | null = null;
      if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      } else if (
        data instanceof ArrayBuffer ||
        (typeof data === "object" &&
          data !== null &&
          typeof (data as { byteLength?: unknown }).byteLength === "number")
      ) {
        bytes = new Uint8Array(data as ArrayBuffer);
      } else if (
        typeof data === "object" &&
        data !== null &&
        typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function"
      ) {
        bytes = new Uint8Array(await (data as Blob).arrayBuffer());
      }
      if (!bytes || bytes.byteLength < BVS_HEADER_LEN) {
        return;
      }
      if (bytes[3] === BVS_MSG_CLIENT_HELLO) {
        helloForwarded = true;
        try {
          upstream.send(bytes);
        } catch (err) {
          console.error("RO WS upstream.send failed:", err);
        }
      }
    });

    server.addEventListener("close", (event) => {
      try {
        upstream.close(event.code || 1000, event.reason || "");
      } catch {
        // ignore
      }
    });

    server.addEventListener("error", () => {
      try {
        upstream.close(1011, "client error");
      } catch {
        // ignore
      }
    });

    upstream.accept();
    server.accept();

    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    await this.exclusive(async () => {
      const container = this.requireContainer();
      if (!container.running) {
        this.deleteState("active_image_ref");
        return;
      }

      const instanceId = this.getState("instance_id") ?? "default";
      const now = Date.now();
      const storedActivity = Number(this.getState("last_activity_ms") ?? "0");
      const activity = await this.queryActivity();

      const activeClients = activity?.active_clients ?? 0;
      const lastActivityMs = Math.max(
        storedActivity,
        activity?.last_activity_ms ?? 0,
      );
      if (lastActivityMs > storedActivity) {
        this.setState("last_activity_ms", String(lastActivityMs));
      }

      const idleMs = Math.max(0, now - lastActivityMs);

      if (activeClients === 0 && idleMs >= IDLE_SHUTDOWN_MS) {
        console.log(
          `[${instanceId}] Idle for ${Math.round(idleMs / 1000)}s with 0 clients; snapshotting and shutting down`,
        );
        await this.quiesceAndSnapshotAndDestroy(instanceId, "idle");
        return;
      }

      await container
        .setInactivityTimeout(CONTAINER_SAFETY_INACTIVITY_MS)
        .catch((err) => console.warn("Failed to refresh inactivity timeout:", err));

      const lastCheckpointMs = Number(this.getState("last_checkpoint_ms") ?? "0");
      if (now - lastCheckpointMs >= LIVE_CHECKPOINT_INTERVAL_MS) {
        try {
          await this.takeLiveSnapshot(instanceId, "checkpoint");
        } catch (err) {
          console.warn("Periodic live snapshot failed:", err);
        }
      }

      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const instanceId = request.headers.get(TRUSTED_INSTANCE_HEADER);
    const mode = request.headers.get(TRUSTED_MODE_HEADER) as AccessMode | null;
    const startUrl = sanitizeStartUrl(request.headers.get(TRUSTED_START_URL_HEADER));
    const publicOrigin = request.headers.get(TRUSTED_ORIGIN_HEADER);
    const basePath = request.headers.get(TRUSTED_BASE_PATH_HEADER);
    if (!instanceId || (mode !== "r" && mode !== "rw")) {
      return new Response("Forbidden\n", { status: 403 });
    }
    if (basePath && mode === "rw") {
      this.setState("rw_base_path", basePath);
    }

    const url = new URL(request.url);

    // Internal notification webhook from the container -> fan out Web Push to subscribed iOS/browsers
    if (url.pathname === "/_browsish/internal/notify" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      let payload: { id?: string; title?: string; body?: string; origin?: string };
      try {
        payload = (await request.json()) as {
          id?: string;
          title?: string;
          body?: string;
          origin?: string;
        };
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      const subs = this.listPushSubscriptions();
      if (subs.length === 0) {
        return Response.json({ ok: true, sent: 0 });
      }
      const vapid = await this.getOrCreateVapidKeys();
      const targetUrl = this.getState("rw_base_path") ?? "/";
      let sent = 0;
      let removed = 0;
      const results = await Promise.allSettled(
        subs.map(async (sub) => {
          const result = await sendWebPush(
            sub,
            {
              id: payload.id,
              title: payload.title || "Browsish Notification",
              body: payload.body || "",
              origin: payload.origin,
              url: targetUrl,
            },
            vapid,
          );
          return { sub, result };
        }),
      );
      for (const entry of results) {
        if (entry.status === "fulfilled") {
          if (entry.value.result.ok) sent++;
          else if (entry.value.result.gone) {
            this.deletePushSubscription(entry.value.sub.endpoint);
            removed++;
          }
        } else {
          console.warn("Web Push delivery error:", entry.reason);
        }
      }
      return Response.json({ ok: true, sent, removed });
    }

    // Web Push management endpoints (read-write links only; no container boot needed!)
    if (url.pathname === "/_browsish/push/vapid-public-key" && request.method === "GET") {
      if (mode !== "rw") {
        return new Response("Push notifications require a read-write link\n", { status: 403 });
      }
      const keys = await this.getOrCreateVapidKeys();
      return Response.json({ publicKey: keys.publicKeyB64 });
    }

    if (url.pathname === "/_browsish/push/subscribe" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Push notifications require a read-write link\n", { status: 403 });
      }
      let body: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      const validated = validatePushSubscription(body);
      if (!validated.ok) {
        return Response.json({ error: validated.error }, { status: 400 });
      }
      this.savePushSubscription(validated.subscription);
      return Response.json({
        ok: true,
        subscriptions: this.listPushSubscriptions().length,
      });
    }

    if (url.pathname === "/_browsish/push/subscribe" && request.method === "DELETE") {
      if (mode !== "rw") {
        return new Response("Push notifications require a read-write link\n", { status: 403 });
      }
      let body: { endpoint?: string };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      if (body.endpoint) {
        this.deletePushSubscription(body.endpoint);
      }
      return Response.json({
        ok: true,
        subscriptions: this.listPushSubscriptions().length,
      });
    }

    // Control endpoints (read-only allowed for GET /_browsish/status only).
    if (url.pathname === "/_browsish/status" && request.method === "GET") {
      const container = this.requireContainer();
      const activity = container.running ? await this.queryActivity() : null;
      const storedActivity = Number(this.getState("last_activity_ms") ?? "0");
      const lastActivityMs = Math.max(
        storedActivity,
        activity?.last_activity_ms ?? 0,
      );
      return Response.json({
        instanceId,
        mode,
        instanceType: INSTANCE_TYPE,
        idleShutdownMs: IDLE_SHUTDOWN_MS,
        running: container.running,
        activeImageRef: this.getState("active_image_ref"),
        currentImageRef: this.getCurrentImageRef(),
        activity,
        idleMs: container.running ? Math.max(0, Date.now() - lastActivityMs) : null,
        snapshot: this.getSnapshot(),
      });
    }

    if (url.pathname === "/_browsish/snapshot" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Read-only link cannot take snapshots\n", { status: 403 });
      }
      return await this.exclusive(async () => {
        const container = this.requireContainer();
        if (!container.running) {
          return Response.json(
            { error: "Container is not running" },
            { status: 409 },
          );
        }
        const row = await this.takeLiveSnapshot(instanceId, "manual");
        return Response.json({ ok: true, snapshot: row });
      });
    }

    if (url.pathname === "/_browsish/sleep" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Read-only link cannot stop container\n", { status: 403 });
      }
      return await this.exclusive(async () => {
        const container = this.requireContainer();
        if (!container.running) {
          return Response.json({ ok: true, alreadyStopped: true });
        }
        const row = await this.quiesceAndSnapshotAndDestroy(instanceId, "manual-sleep");
        return Response.json({ ok: true, snapshot: row });
      });
    }

    // Enforce read-only on HTTP mutating routes and write-only debug/CDP/archive endpoints.
    if (mode === "r" && (request.method !== "GET" && request.method !== "HEAD")) {
      return new Response("Read-only link\n", { status: 403 });
    }
    if (mode === "r" && isWriteOnlyDebugPath(url.pathname)) {
      return new Response("CDP and debug endpoints require a read-write link\n", {
        status: 403,
      });
    }

    const isWsUpgrade =
      request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (isWsUpgrade && mode === "r" && url.pathname !== "/ws") {
      return new Response("WebSocket endpoint requires a read-write link\n", {
        status: 403,
      });
    }

    // Automatically start (or restore / migrate) the container for this instance.
    await this.ensureRunning(instanceId, startUrl, publicOrigin);
    this.setState("last_activity_ms", String(Date.now()));
    await this.ensureAlarmScheduled();

    const forwardUrl = new URL(request.url);
    forwardUrl.protocol = "http:";
    forwardUrl.host = "container";

    const forwarded = new Request(forwardUrl, request);
    forwarded.headers.delete("host");
    forwarded.headers.delete("authorization");
    forwarded.headers.delete("x-browsish-readonly");
    forwarded.headers.delete(TRUSTED_INSTANCE_HEADER);
    forwarded.headers.delete(TRUSTED_MODE_HEADER);
    forwarded.headers.delete(TRUSTED_START_URL_HEADER);
    forwarded.headers.delete(TRUSTED_ORIGIN_HEADER);
    forwarded.headers.delete(TRUSTED_BASE_PATH_HEADER);
    if (mode === "r") {
      forwarded.headers.set("x-browsish-readonly", "1");
    }

    if (isWsUpgrade && mode === "r") {
      return this.proxyReadOnlyWebSocket(forwarded);
    }

    return this.requireContainer().getTcpPort(BROWSISH_PORT).fetch(forwarded);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Internal container -> Durable Object notification webhook for Web Push delivery
    if (
      request.method === "POST" &&
      url.pathname.startsWith("/_browsish/internal/notify/")
    ) {
      const rawInst = decodeURIComponent(
        url.pathname.slice("/_browsish/internal/notify/".length),
      );
      if (!INSTANCE_ID_RE.test(rawInst)) {
        return new Response("Invalid instance\n", { status: 400 });
      }
      const suppliedSecret = request.headers.get("x-browsish-notify-secret") ?? "";
      const expectedSecret = await computeNotifySecret(env.SHARED_SECRET, rawInst);
      if (!suppliedSecret || !(await constantTimeEqual(suppliedSecret, expectedSecret))) {
        return new Response("Forbidden\n", { status: 403 });
      }
      const innerUrl = new URL(request.url);
      innerUrl.pathname = "/_browsish/internal/notify";
      const doReq = new Request(innerUrl, request);
      doReq.headers.set(TRUSTED_INSTANCE_HEADER, rawInst);
      doReq.headers.set(TRUSTED_MODE_HEADER, "rw");
      const stub = env.BROWSISH.getByName(rawInst);
      return stub.fetch(doReq);
    }

    // Signed capability URL routing: /i/<r|rw>.<instanceId>.<sig>/...
    // Instances are minted offline with the local CLI using SHARED_SECRET.
    if (!url.pathname.startsWith("/i/")) {
      return new Response("Not found\n", {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    const rest = url.pathname.slice(3); // after "/i/"
    const slash = rest.indexOf("/");
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const verified = await verifyToken(env.SHARED_SECRET, token);
    if (!verified) {
      return new Response("Invalid or unauthorized instance link\n", {
        status: 403,
        headers: { "Referrer-Policy": "no-referrer" },
      });
    }

    // Redirect /i/<token> -> /i/<token>/ so relative ./assets/ and ./ws resolve properly.
    if (slash === -1) {
      const redirectUrl = new URL(request.url);
      redirectUrl.pathname = `/i/${token}/`;
      return new Response(null, {
        status: 302,
        headers: {
          Location: redirectUrl.toString(),
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    const { mode, instanceId, startUrl } = verified;
    const innerPath = rest.slice(slash) || "/";
    const basePath = `/i/${token}/`;

    // Edge-served PWA assets (instant response without waking the container!)
    if (innerPath === "/manifest.webmanifest") {
      if (mode !== "rw") {
        return new Response("Home Screen install requires a read-write link\n", {
          status: 403,
          headers: { "Referrer-Policy": "no-referrer" },
        });
      }
      return new Response(renderManifest(basePath, instanceId), {
        status: 200,
        headers: {
          "Content-Type": "application/manifest+json; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    if (innerPath === "/sw.js") {
      if (mode !== "rw") {
        return new Response("Service worker requires a read-write link\n", {
          status: 403,
          headers: { "Referrer-Policy": "no-referrer" },
        });
      }
      return new Response(renderServiceWorker(basePath), {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "Service-Worker-Allowed": basePath,
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    const iconMatch = /^\/icon-(180|192|512)\.png$/.exec(innerPath);
    if (iconMatch) {
      const png = await renderAppIconPng(Number(iconMatch[1]));
      return new Response(png, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=604800, immutable",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    // Forward stripped path to the instance's own Durable Object.
    const innerUrl = new URL(request.url);
    innerUrl.pathname = innerPath;
    const doRequest = new Request(innerUrl, request);
    doRequest.headers.set(TRUSTED_INSTANCE_HEADER, instanceId);
    doRequest.headers.set(TRUSTED_MODE_HEADER, mode);
    doRequest.headers.set(TRUSTED_ORIGIN_HEADER, url.origin);
    doRequest.headers.set(TRUSTED_BASE_PATH_HEADER, basePath);
    if (startUrl) {
      doRequest.headers.set(TRUSTED_START_URL_HEADER, startUrl);
    } else {
      doRequest.headers.delete(TRUSTED_START_URL_HEADER);
    }
    doRequest.headers.set("x-forwarded-proto", url.protocol.replace(/:$/, ""));
    doRequest.headers.set("x-forwarded-host", url.host);
    doRequest.headers.set("x-forwarded-prefix", `/i/${token}`);

    const stub = env.BROWSISH.getByName(instanceId);
    const res = await stub.fetch(doRequest);

    // Preserve WebSocket 101 upgrades untouched.
    if (res.status === 101) {
      return res;
    }

    // Inject Share Read / Share Write controls + /api/ base-path shim into the main HTML page.
    const contentType = res.headers.get("content-type") ?? "";
    if (innerPath === "/" && contentType.includes("text/html")) {
      const origin = url.origin;
      const rToken =
        mode === "r"
          ? token
          : await signToken(env.SHARED_SECRET, "r", instanceId, startUrl, verified.exp);
      const readUrl = `${origin}/i/${rToken}/`;
      const readWriteUrl =
        mode === "rw" ? `${origin}/i/${token}/` : null;

      const html = await res.text();
      const pwaHeadTags =
        (mode === "rw"
          ? `<link rel="manifest" href="${basePath}manifest.webmanifest" />\n` +
            `<link rel="apple-touch-icon" sizes="180x180" href="${basePath}icon-180.png" />\n`
          : "") +
        `<style>@media (max-width: 768px), (pointer: coarse) { #app { padding-top: env(safe-area-inset-top, 0px); } }</style>\n`;
      const snippet = buildInjectedClientSnippet({
        basePath,
        mode,
        instanceId,
        readUrl,
        readWriteUrl,
      });
      const injected = html.includes("</head>")
        ? html.replace("</head>", `${pwaHeadTags}${snippet}\n</head>`)
        : `${pwaHeadTags}${snippet}\n${html}`;

      const headers = new Headers(res.headers);
      headers.delete("content-length");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Cache-Control", "no-store");
      return new Response(injected, { status: res.status, headers });
    }

    // Add no-referrer on all other responses under /i/<token>/ so capability URLs never leak.
    const headers = new Headers(res.headers);
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
