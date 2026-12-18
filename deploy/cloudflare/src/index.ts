import { DurableObject } from "cloudflare:workers";
import { shimKeyEvent } from "./key_event_shim.ts";
import {
  encodeViewportResizeFrame,
  isSignificantlyDifferentViewport,
  parseViewportFrame,
  RESIZE_SUGGESTION_COOLDOWN_MS,
  RwViewportTracker,
  shimSoftwareCanvasFallback,
  WS_CLOSE_SELF_NESTED,
  WS_CLOSE_SELF_NESTED_REASON,
  type StoredViewportState,
  type ViewportMetrics,
} from "./viewport_guard.ts";
import {
  OwnerSessionTracker,
  parseSessionJoinMode,
  sanitizeViewerId,
  WS_CLOSE_SESSION_CONFLICT,
  WS_CLOSE_SESSION_TAKEN_OVER,
  WS_CLOSE_SESSION_TAKEN_OVER_REASON,
  type SessionJoinMode,
} from "./session_guard.ts";
import {
  computeUserInstancePrefix,
  constantTimeEqual,
  hmacSha256,
  isOwnedUserInstanceId,
  isSameOriginMutation,
  RECORDING_DOWNLOAD_DEFAULT_TTL_SEC,
  RECORDING_DOWNLOAD_MAX_TTL_SEC,
  signRecordingDownloadToken,
  verifyRecordingDownloadToken,
} from "./auth";
import { base64UrlEncode, type BouncerClient, type BouncerUser } from "@bouncer/client";
import {
  type AccessMode,
  type Capability,
  INSTANCE_ID_RE,
  isSite,
  LINK_TTL_SEC,
  sanitizeStartUrl,
  TAB_KEY_RE,
  tabLinkReaches,
  verifyLinkToken,
} from "./capability_link.ts";
import {
  ACCESS_REFRESH_LEAD_SEC,
  ACCESS_TOKEN_PARAM,
  type Admission,
  admitLink,
  carriesDeviceCookies,
  DEVICE_GRANT_PARAM,
  type DeviceGrantBackend,
  DeviceGrantStore,
  type GrantRef,
  homeScreenStartUrl,
  type IssuedDevice,
  type PresentedBy,
  type RefreshOutcome,
  TOKEN_PATH,
  withoutDeviceCredentials,
} from "./device_grants.ts";
import { BrowsishLinks } from "./link_registry_do.ts";
import {
  type LinkRegistry,
  mintShortLinkUrl,
  resolveShortLink,
  SHORT_LINK_RE,
  shardOfInstance,
  shardOfLink,
} from "./link_registry.ts";
import {
  lookupSpender,
  RateLimited,
  type RateLimiter,
  rateLimitedResponse,
} from "./lookup_guard.ts";
import {
  bouncerClientFor,
  handleBouncerRequest,
  formatBouncerDisplayName,
  mcpBearerResource,
  MCP_RESOURCE_PATH,
  resolveLoopinOrigin,
  type BouncerEnv,
} from "./bouncer";
import {
  handleMcpHttpRequest,
  mcpCorsHeaders,
  type McpBackend,
  type McpInstanceSummary,
  type McpRecordingSummary,
  type McpToolResult,
} from "./mcp";
import {
  handleHandoffRequest,
  isHandoffPath,
  type HandoffBackend,
} from "./handoff";
import { downloadPreflight, serveR2Download, type SignedDownload } from "./r2_download.ts";
import { reportTools } from "./mcp_reports.ts";
import { chromiumFrameFor, chromiumFrameJpeg, parseChromiumFrames } from "./chromium_frames.ts";
import { readCapped, receiveReport } from "./report_intake.ts";
import { ADMIN_REPORTS_PATH, renderReportDetail, renderReportList } from "./reports_admin.ts";
import { receivePrivacyMail, type PrivacyMailEnv } from "./privacy_mail.ts";
import { PRIVACY_PATH, renderPrivacyPage, type PrivacyPolicyEnv } from "./privacy_page.ts";
import { REPORT_FILE_PATH, resolveReportFileLink } from "./report_links.ts";
import {
  admitReport,
  getReport,
  getReportFile,
  isReportFileName,
  listReports,
  parseReportRef,
  reportedTabId,
  FREEZES_PER_HOUR,
  parseFreezeId,
  reportFileKey,
  REPORT_FILES,
  replayMarkParams,
  setReportStatus,
  type BrowserSide,
  type ReportFileName,
} from "./reports.ts";
import {
  renderAppIconPng,
  renderManifest,
  renderServiceWorker,
} from "./pwa";
import {
  friendlyAuthError,
  renderBootingPage,
  renderExpiredLinkPage,
  renderLoginPage,
  renderTabClosedPage,
  renderQuotaExceededPage,
  renderWaitlistPage,
} from "./ui";
import {
  TRIAL_ALARM_INTERVAL_MS,
  formatRemainingDuration,
  isPrivilegedQuotaUser,
  parseNewUserLimitMinutes,
  type UserQuotaSummary,
} from "./quota";
import {
  ISP_EGRESS_MODE_AUTO,
  ISP_EGRESS_MODE_DIRECT,
  deriveWireGuardPublicKey,
  generateWireGuardKeypair,
  isValidWgKey,
  parseIspEgressPool,
  parseWireGuardCtlStatus,
  releaseIspHubLease,
  resolveIspPeerForContainer,
  selectIspPeerForUser,
  serializePeerForContainer,
  toPublicIspPeer,
  validateIspEgressMode,
  type IspEgressPeer,
  type IspEgressStaticPeer,
  type WireGuardCtlStatus,
  type WireGuardKeypair,
} from "./isp_egress";
import {
  isTailscaleSessionHealthy,
  needsTailscaleAccountSync,
  parseTailscaleCtlStatus,
  sanitizeTailscaleHostname,
  validateExitNodeTarget,
  validateTailscaleAuthKey,
  type TailscaleSummary,
} from "./tailscale";
import {
  BrowsishUser,
  type AccountTailscaleInternalConfig,
  type AccountTailscalePublicConfig,
  type UserInstanceRecord,
  type UserRecordingRecord,
} from "./user_account";
import {
  generateVapidKeyPair,
  sendWebPush,
  validatePushSubscription,
  type StoredPushSubscription,
  type VapidKeys,
} from "./webpush";
import {
  bootDiagnosticsKeys,
  computeDirectBootBreakdown,
  formatLaunchIo,
  healthzProbeSchedule,
  ProfileVolume,
  profileVolumeBootEnv,
  type ProfileVolumeEnv,
} from "./profile_volume";
import { createAdaptiveMediaStream } from "./media_stream";
import {
  importAction,
  parseStoredJob,
  parseStoredRecord,
  readRuntimeRecord,
  RUNTIME_IMPORT_ATTEMPTS,
  RUNTIME_IMPORTER_ID,
  RUNTIME_RETRY_DELAY_MS,
  RUNTIME_WARMUP_BOOTS,
  RUNTIME_WARMUP_HOLD_MS,
  runtimeBootEnv,
  RuntimeCommands,
  type RuntimeRecord,
  type RuntimeStatus,
  runtimeStatusOf,
  type RuntimeVersion,
  type RuntimeWarmup,
  writeRuntimeRecord,
} from "./runtime.ts";
import {
  isBrowserNavigation,
  isLinkPreviewBot,
  renderAgentGuide,
  renderExpiredLinkText,
  renderLinkPreview,
} from "./agent_guide.ts";
import {
  IDLE_SHUTDOWN_MS,
  INPUT_IDLE_SHUTDOWN_MS,
  idleVerdict,
  type ActivityReading,
  WS_CLOSE_ASLEEP,
  WS_CLOSE_ASLEEP_REASON,
} from "./idle_policy";
import { BrowsishKitesurf } from "./kitesurf_do.ts";
import { handleDoRoute } from "./do_route.ts";
import {
  normalizeShortcutUrl,
  parseShortcutTargetUrl,
  shortcutUsageResponse,
} from "./url_shortcut.ts";

export {
  SandboxOutbound,
  PageIsolateHost,
  DeniedOutbound,
  PageScriptTail,
  SpanSink,
} from "@kitesurf/engine/embed";
export { BrowsishKitesurf, BrowsishLinks, BrowsishUser };

export interface Env extends BouncerEnv, ProfileVolumeEnv, PrivacyMailEnv, PrivacyPolicyEnv {
  BROWSISH: DurableObjectNamespace<BrowsishContainer>;
  BROWSISH_DO: DurableObjectNamespace<BrowsishKitesurf>;
  LOADER: WorkerLoader;
  FONT_ASSETS: Fetcher;
  BROWSISH_USERS: DurableObjectNamespace<BrowsishUser>;
  /** The link registry's shards (link_registry.ts). */
  LINKS: DurableObjectNamespace<BrowsishLinks>;
  /** The rate limit on unknown token lookups (lookup_guard.ts); absent in local tests. */
  LOOKUP_LIMITER?: RateLimiter;
  PROFILE_MIGRATIONS: R2Bucket;
  SHARED_SECRET: string;
  BROWSISH_PUBLIC_ORIGIN?: string;
  BROWSISH_NEW_USER_LIMIT_MINUTES?: string;
  HANDOFF_CORS_ORIGINS?: string;
  /** Optional operator-managed WireGuard ISP egress pool (JSON or WireGuard .conf secret). */
  ISP_EGRESS_POOL?: string;
}

/**
 * Every browser container's size. CPU is billed only as used, so it keeps standard-4's 4 vCPU for
 * boots and heavy pages; memory is billed as provisioned, and browsers use about 1 GiB (4.1 GiB at
 * most seen), so 6 GiB rather than standard-4's 12. Disk stays at 20 GB: the profile volume's
 * local cladefs cache lives there, and disk costs little.
 */
const INSTANCE = { vcpu: 4, memoryMib: 6 * 1024, diskMb: 20_000 } as const satisfies ContainerStartResources;
const BROWSISH_PORT = 4747;
const BROWSISH_MCP_PORT = 4748;
const BROWSISH_EXIT_NODE_PORT = 4749;
const CONTAINER_SAFETY_INACTIVITY_MS = 15 * 60 * 1000;
const ALARM_INTERVAL_MS = 2 * 60 * 1000;
const READY_TIMEOUT_MS = 45_000;
const COLD_BOOT_READY_TIMEOUT_MS = 120_000;
/**
 * How long after a cold boot's healthz its cladefsd log is kept: past boot evidence's window (15 s
 * from the mount), so the log also shows what Chrome read as it restored its tabs.
 */
const BOOT_DIAGNOSTICS_DELAY_MS = 25_000;
const R2_MULTIPART_CHUNK_BYTES = 6 * 1024 * 1024; // >= 5 MiB R2 minimum part size

const TRUSTED_INSTANCE_HEADER = "x-browsish-instance";
const TRUSTED_MODE_HEADER = "x-browsish-mode";
const TRUSTED_START_URL_HEADER = "x-browsish-start-url";
const TRUSTED_ORIGIN_HEADER = "x-browsish-origin";
const TRUSTED_BASE_PATH_HEADER = "x-browsish-base-path";
const TRUSTED_TS_VERSION_HEADER = "x-browsish-ts-version";
const TRUSTED_TS_AUTHKEY_HEADER = "x-browsish-ts-authkey";
const TRUSTED_TS_EXIT_NODE_HEADER = "x-browsish-ts-exit-node";
const TRUSTED_ISP_MODE_HEADER = "x-browsish-isp-mode";
const TRUSTED_OWNER_SUB_HEADER = "x-browsish-owner-sub";
/** A tab link's tab (`<boot id>.<tab id>`); the container reads it too (tab_link.rs). */
const TRUSTED_TAB_HEADER = "x-browsish-tab";
/** The site a tab link is locked to; the container enforces it (tab_link.rs). */
const TRUSTED_SITE_HEADER = "x-browsish-site";
/** Signed-in viewer display name forwarded to multiplayer presence (stripped from untrusted clients). */
const TRUSTED_VIEWER_NAME_HEADER = "x-browsish-viewer-name";
/** Signed-in viewer Bouncer avatar JSON forwarded to multiplayer presence (stripped from untrusted clients). */
const TRUSTED_VIEWER_AVATAR_HEADER = "x-browsish-viewer-avatar";
/** Signed-in viewer Bouncer subject forwarded for multi-device session coordination (stripped from untrusted clients). */
const TRUSTED_VIEWER_SUB_HEADER = "x-browsish-viewer-sub";

class QuotaExceededError extends Error {
  readonly quota: UserQuotaSummary;
  constructor(quota: UserQuotaSummary) {
    super("Free trial browser time limit reached");
    this.name = "QuotaExceededError";
    this.quota = quota;
  }
}

function quotaExceededResponse(request: Request, quota: UserQuotaSummary): Response {
  const accept = request.headers.get("accept") ?? "";
  const isWs = (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  if (!isWs && request.method === "GET" && accept.includes("text/html")) {
    return renderQuotaExceededPage(quota);
  }
  const limitMins = Math.max(1, Math.round((quota.limitMs ?? 600_000) / 60_000));
  return Response.json(
    {
      error: "quota_exceeded",
      message: `Free trial limit reached (${limitMins} browser minutes used).`,
      quota,
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

async function ensureUserQuota(env: Env, user: BouncerUser): Promise<UserQuotaSummary> {
  const isPrivileged = isPrivilegedQuotaUser({
    isAdmin: user.isAdmin,
    roles: user.roles,
    permissions: user.permissions,
  });
  const newUserLimitMinutes = parseNewUserLimitMinutes(env.BROWSISH_NEW_USER_LIMIT_MINUTES);
  return env.BROWSISH_USERS.getByName(user.sub).ensureQuota({
    isPrivileged,
    newUserLimitMinutes,
  });
}

async function bindInstanceOwner(
  env: Env,
  instanceId: string,
  ownerSub: string,
): Promise<void> {
  await env.BROWSISH.getByName(instanceId)
    .fetch(
      new Request("http://container/_browsish/internal/owner", {
        method: "POST",
        headers: {
          [TRUSTED_INSTANCE_HEADER]: instanceId,
          [TRUSTED_MODE_HEADER]: "rw",
          [TRUSTED_OWNER_SUB_HEADER]: ownerSub,
        },
      }),
    )
    .then((r) => r.body?.cancel())
    .catch((err) => console.warn(`[${instanceId}] Failed to bind owner_sub:`, err));
}

// BVS binary wire envelope: [magic:u16][version:u8][msg_type:u8][flags:u8][reserved:u8][len:u32]
const BVS_HEADER_LEN = 10;
const BVS_MSG_CLIENT_HELLO = 0x80;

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
  /** When someone last used the browser; absent on images from before it was tracked. */
  last_input_ms?: number;
}

/** Marks a DO page (booting, tab closed) that gets no browser chrome snippet. */
const STANDALONE_PAGE_HEADER = "x-browsish-standalone-page";

/** The tab a tab link showed has closed: tab_link.rs's WS_CLOSE_TAB_CLOSED. */
const WS_CLOSE_TAB_CLOSED = 4012;
const WS_CLOSE_TAB_CLOSED_REASON = "browsish:tab-closed";

/**
 * What a tab link answers once its tab is gone: a WebSocket closed with WS_CLOSE_TAB_CLOSED, the
 * page a notice, anything else a 410.
 */
function tabClosedResponse(request: Request, isWsUpgrade: boolean): Response {
  if (isWsUpgrade) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.close(WS_CLOSE_TAB_CLOSED, WS_CLOSE_TAB_CLOSED_REASON);
    return new Response(null, { status: 101, webSocket: client });
  }
  if (new URL(request.url).pathname === "/" && request.method === "GET") {
    const page = renderTabClosedPage();
    page.headers.set(STANDALONE_PAGE_HEADER, "1");
    return page;
  }
  return Response.json(
    { error: "tab_closed", message: "The tab this link shows has closed." },
    { status: 410, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * What a sleeping browser answers a request that may not wake it (see idle_policy.ts): a
 * WebSocket closed with WS_CLOSE_ASLEEP, anything else a 503.
 */
function asleepResponse(isWsUpgrade: boolean): Response {
  if (isWsUpgrade) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.close(WS_CLOSE_ASLEEP, WS_CLOSE_ASLEEP_REASON);
    return new Response(null, { status: 101, webSocket: client });
  }
  return Response.json(
    { error: "asleep", message: "The browser is asleep; open it to wake it." },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

function isWriteOnlyDebugPath(pathname: string): boolean {
  if (
    pathname === "/api/cdp" ||
    pathname.startsWith("/api/cdp/") ||
    pathname === "/api/devtools" ||
    pathname.startsWith("/api/devtools/") ||
    pathname === "/devtools" ||
    pathname.startsWith("/devtools/") ||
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
    pathname === "/api/environment" ||
    // Containers started before /api/environment replaced /api/theme still serve it.
    pathname === "/api/theme" ||
    pathname === "/api/viewport" ||
    pathname === "/api/downloads" ||
    pathname.startsWith("/api/downloads/") ||
    pathname === "/api/handoff" ||
    pathname.startsWith("/api/handoff/") ||
    pathname.startsWith("/_browsish/push/")
  ) {
    return true;
  }
  return (
    /^\/api\/tabs\/[^/]+\/(cdp|devtools(?:\/(?:node-at|fetch))?|archive\.mhtml|fonts|reference\.png|emulation)$/.test(
      pathname,
    ) ||
    /^\/api\/sessions\/[^/]+\/reference\.png$/.test(pathname)
  );
}

async function computeNotifySecret(
  sharedSecret: string,
  instanceId: string,
): Promise<string> {
  return base64UrlEncode(await hmacSha256(sharedSecret, `browsish:notify:v1:${instanceId}`));
}

/**
 * Destroys an instance's container and deletes its profile (volume or archive), throwing unless
 * the Durable Object confirms: a caller removes the user's record of the instance only after.
 */
async function destroyInstance(env: Env, instanceId: string): Promise<void> {
  const res = await env.BROWSISH.getByName(instanceId).fetch(
    new Request("http://container/_browsish/internal/destroy", {
      method: "POST",
      headers: {
        [TRUSTED_INSTANCE_HEADER]: instanceId,
        [TRUSTED_MODE_HEADER]: "rw",
      },
    }),
  );
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to destroy instance ${instanceId} (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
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

/** Headers of agent_guide.ts's plain-text answers. */
function agentTextHeaders(): HeadersInit {
  return {
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    Vary: "Sec-Fetch-Mode, User-Agent",
  };
}

/** Under a link's base path: mints fresh links to its browser for the Share buttons. */
const SHARE_LINKS_PATH = "/_browsish/share-links";
/** Under a full-browser link's base path: lists tabs of the current boot with active share links. */
const SHARED_TABS_PATH = "/_browsish/shared-tabs";

const MACOS_DOWNLOAD_URL =
  "https://github.com/semistrict/browsish/releases/latest/download/Browsish-macOS-arm64.dmg";

function buildInjectedClientSnippet(params: {
  basePath: string;
  mode: AccessMode;
  instanceId: string;
  instanceLabel?: string | null;
  /** Where the Share buttons mint fresh links (see SHARE_LINKS_PATH). */
  shareLinksPath: string;
  /** Where the sidebar checks which tabs have active share links (whole-browser links only). */
  sharedTabsPath: string | null;
  /** The page is a tab link's: it shows one tab. */
  tabLink: boolean;
  /** The site a tab link is locked to, if it is. */
  linkSite: string | null;
  linkTtlMinutes: number;
  /** Where the page refreshes this device's access to the link (device_grants.ts TOKEN_PATH). */
  tokenPath: string;
  /** Seconds until the device's access token runs out; null when it is not a device. */
  accessExpiresIn: number | null;
  accessRefreshLeadSec: number;
  hasDashboard?: boolean;
  account?: {
    identity: string;
    avatarUrl?: string | null;
    isAdmin: boolean;
    issuerHost: string;
    mcpUrl: string;
    trialLabel: string | null;
    trialExhausted: boolean;
  } | null;
  needsUpgrade?: boolean;
  browserViewport?: StoredViewportState | null;
  resizeCooldownMs?: number;
}): string {
  const cfgJson = JSON.stringify(params).replace(/</g, "\\u003c");
  return `<script>
(() => {
  const CFG = ${cfgJson};
  // The browser's own controls (update, sleep, reset, Tailnet, viewport) belong to its own
  // read/write viewers, never a tab link's.
  const ownsBrowserControls = CFG.mode === "rw" && !CFG.tabLink;

  // Keep this device's access to the link live (device_grants.ts): refresh a while before the
  // access token runs out, so reconnections, and the desktop app's own connections (which carry
  // the web view's access cookie), always have a live one. Checked every minute, and on waking:
  // timers stall while a machine sleeps or a phone parks the page.
  if (CFG.accessExpiresIn !== null) {
    // Relative to this machine's clock, which need not agree with the Worker's.
    let accessExpiresAt = Date.now() + CFG.accessExpiresIn * 1000;
    let refreshing = false;
    let lost = false;
    const refreshAccess = async () => {
      if (refreshing || lost) return;
      if (Date.now() < accessExpiresAt - CFG.accessRefreshLeadSec * 1000) return;
      refreshing = true;
      try {
        const res = await fetch(CFG.tokenPath, { method: "POST", credentials: "same-origin", cache: "no-store" });
        if (res.ok) {
          accessExpiresAt = Date.now() + (await res.json()).expires_in * 1000;
        } else if (res.status === 401) {
          // The device lost the link. Once its access runs out, reloading shows why.
          lost = true;
          setTimeout(() => location.reload(), Math.max(0, accessExpiresAt - Date.now()) + 1000);
        }
      } catch {
        // Offline: the next check tries again.
      } finally {
        refreshing = false;
      }
    };
    setInterval(refreshAccess, 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshAccess(); });
    addEventListener("online", () => void refreshAccess());
    addEventListener("pageshow", () => void refreshAccess());
    void refreshAccess();
  }

  // Detect software WebGL (e.g. SwiftShader when nested inside another Browsish container).
  // Staying on MainThread + CanvasKit Software 2D canvas allows the outer Browsish capturer
  // to stream the inner canvas pixels instead of dropping an OffscreenCanvas/GPU surface.
  try {
    const _sp = new URLSearchParams(location.search);
    if (_sp.get("worker") !== "1") {
      const _probe = document.createElement("canvas");
      const _gl = _probe.getContext("webgl2") || _probe.getContext("webgl");
      let _isSw = _sp.get("sw") === "1" || !_gl;
      if (!_isSw && _gl) {
        const _dbg = _gl.getExtension("WEBGL_debug_renderer_info");
        const _ren = String(
          (_dbg ? _gl.getParameter(_dbg.UNMASKED_RENDERER_WEBGL) : _gl.getParameter(_gl.RENDERER)) || "",
        );
        _isSw = /swiftshader|llvmpipe|softpipe|mesa offscreen|basic render driver/i.test(_ren);
        const _lose = _gl.getExtension("WEBGL_lose_context");
        if (_lose) _lose.loseContext();
      }
      if (_isSw) {
        window.__browsishForceSW = true;
        if (typeof HTMLCanvasElement !== "undefined") {
          Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", {
            value: undefined,
            configurable: true,
          });
        }
      }
    }
  } catch {}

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

  // A browser put to sleep stays asleep until woken on purpose (idle_policy.ts). The client's
  // Wake on the "went to sleep" overlay only reconnects, which alone would be told it still
  // sleeps: start the browser first (POST _browsish/boot returns once it is up), then hand the
  // client its click back.
  (() => {
    let replaying = false;
    const wakeFirst = (ev) => {
      if (replaying) {
        replaying = false;
        return;
      }
      const overlay = document.getElementById("wake-overlay");
      if (!overlay || !overlay.classList.contains("asleep")) return;
      if (ev.type === "click" && !overlay.contains(ev.target)) return;
      if (ev.type === "keydown" && ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      overlay.classList.remove("asleep");
      const msg = overlay.querySelector(".wake-msg");
      if (msg) msg.textContent = "Waking your cloud browser…";
      const button = overlay.querySelector(".wake-btn");
      if (button) button.hidden = true;
      origFetch(CFG.basePath + "_browsish/boot", { method: "POST" })
        .catch(() => {})
        .finally(() => {
          replaying = true;
          overlay.click();
        });
    };
    document.addEventListener("click", wakeFirst, true);
    document.addEventListener("keydown", wakeFirst, true);
  })();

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

  // text may be a promise, such as a link minted on click. A ClipboardItem built from a promise
  // keeps the click's permission to write while the text arrives, which Safari requires.
  // \`copiedLabel\` (a string, or a promise of one) says what was copied.
  function copyWithFeedback(btn, text, origLabel, copiedLabel) {
    const done = () =>
      Promise.resolve(copiedLabel).then((label) => {
        btn.textContent = label || "copied!";
        btn.classList.add("browsish-share-copied");
        setTimeout(() => {
          btn.textContent = origLabel;
          btn.classList.remove("browsish-share-copied");
        }, 1500);
      });
    const textPromise = Promise.resolve(text);
    const fallback = () => {
      textPromise.then(
        (value) => window.prompt("Copy link:", value),
        (err) => window.alert((err && err.message) || "Could not create a link. Try again."),
      );
    };
    const clipboard = navigator.clipboard;
    if (clipboard && clipboard.write && typeof ClipboardItem === "function") {
      const blob = textPromise.then((value) => new Blob([value], { type: "text/plain" }));
      blob.catch(() => {}); // the fallback reports the failure
      const item = new ClipboardItem({ "text/plain": blob });
      clipboard.write([item]).then(done, fallback);
    } else if (clipboard && clipboard.writeText) {
      textPromise.then((value) => clipboard.writeText(value)).then(done, fallback);
    } else {
      fallback();
    }
  }

  // Shared links reach their tab only while it is on the site it shows now, unless the sharer
  // unticks "lock to site". A tab link locked to a site shares that lock (the Worker sees to it).
  let shareLocked = true;
  const shareLockBoxes = [];
  function shareLockControl() {
    const label = document.createElement("label");
    label.className = "browsish-share-lock";
    if (CFG.linkSite) {
      label.textContent = "links reach " + CFG.linkSite + " only";
      return label;
    }
    label.title = "Shared links show and use this tab only while it is on the site it is on now";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = shareLocked;
    box.addEventListener("change", () => {
      shareLocked = box.checked;
      for (const other of shareLockBoxes) other.checked = shareLocked;
    });
    shareLockBoxes.push(box);
    label.append(box, document.createTextNode("lock to site"));
    return label;
  }

  // Links open on a new device only for CFG.linkTtlMinutes, so each Share click mints a fresh one.
  // The tab the page shows (the client keeps it on body[data-tab-id]).
  function freshShareLink(which) {
    const query = new URLSearchParams();
    const shown = document.body.dataset.tabId;
    if (shown) query.set("tab", shown);
    if (!shareLocked) query.set("site", "any");
    query.set("mode", which === "readWriteUrl" ? "rw" : "r");
    const qs = query.toString();
    return fetch(CFG.shareLinksPath + (qs ? "?" + qs : ""), { cache: "no-store" })
      .then((res) =>
        res.json().catch(() => ({})).then((body) => {
          if (!res.ok) throw new Error(body.message || "Could not create a link. Try again.");
          if (typeof body[which] !== "string") throw new Error("Could not create a link. Try again.");
          window.dispatchEvent(new CustomEvent("browsish:shared-tabs-changed"));
          return { url: body[which], site: typeof body.site === "string" ? body.site : null };
        }),
      );
  }

  function copyShareLink(btn, which, origLabel) {
    const link = freshShareLink(which);
    copyWithFeedback(
      btn,
      link.then((l) => l.url),
      origLabel,
      link.then((l) => (l.site ? "copied · " + l.site + " only" : "copied!"), () => null),
    );
  }

  function shareLinkTitle(kind) {
    return "Copy a " + kind + " link to this tab (opens on a new device for " +
      CFG.linkTtlMinutes + " minutes)";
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
      body.browsish-readonly #url-input,
      body.browsish-sitelocked #url-input {
        opacity: 0.75;
        pointer-events: none;
      }
      .browsish-lock-badge {
        height: 24px;
        padding: 0 8px;
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.12);
        border: 1px solid rgba(56, 189, 248, 0.35);
        color: #7dd3fc;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }
      /* A tab link shows its shared tab group only: nothing browser-wide.
         Read-only guests can switch tabs, scroll, annotate, and chat, but cannot open/close tabs. */
      body.browsish-tablink.browsish-readonly #btn-new-tab,
      body.browsish-tablink.browsish-readonly .tab-close,
      body.browsish-tablink #btn-inbox,
      body.browsish-tablink #btn-extensions,
      body.browsish-tablink #ext-strip {
        display: none;
      }
      #browsish-switcher-popover {
        position: fixed;
        top: 50px;
        right: 12px;
        width: 280px;
        max-width: calc(100vw - 24px);
        max-height: min(420px, calc(100vh - 108px));
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 12px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        display: none;
        flex-direction: column;
        overflow: hidden;
        z-index: 99999;
      }
      #browsish-switcher-popover.open {
        display: flex;
      }
      @media (max-width: 768px), (pointer: coarse) {
        #browsish-switcher-popover {
          top: auto;
          bottom: calc(62px + env(safe-area-inset-bottom, 0px));
          right: 10px;
          left: 10px;
          width: auto;
          max-width: none;
        }
      }
      .bsw-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid #1e293b;
      }
      .bsw-title {
        font-size: 12px;
        font-weight: 700;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .bsw-new-btn {
        height: 28px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid #38bdf8;
        background: #0284c7;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .bsw-new-btn:hover:not(:disabled) {
        background: #0369a1;
      }
      .bsw-new-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .bsw-list {
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bsw-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 10px;
        border-radius: 8px;
        color: #e2e8f0;
        text-decoration: none;
        font-size: 13px;
        font-weight: 500;
        border: 1px solid transparent;
      }
      .bsw-item:hover {
        background: #111b2e;
        border-color: #334155;
      }
      .bsw-item.current {
        background: rgba(56, 189, 248, 0.12);
        border-color: rgba(56, 189, 248, 0.35);
      }
      .bsw-item-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .bsw-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
        background: #64748b;
      }
      .bsw-dot.running {
        background: #4ade80;
      }
      .bsw-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bsw-tag {
        font-size: 10.5px;
        color: #7dd3fc;
        font-weight: 600;
        flex-shrink: 0;
      }
      .bsw-msg {
        padding: 12px;
        font-size: 12px;
        color: #94a3b8;
        text-align: center;
      }
      .bsw-foot {
        padding: 8px 12px;
        border-top: 1px solid #1e293b;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .bsw-foot a {
        color: #38bdf8;
        font-size: 12px;
        font-weight: 600;
        text-decoration: none;
      }
      .bsw-foot a:hover {
        text-decoration: underline;
      }
      @keyframes bsw-spin {
        to { transform: rotate(360deg); }
      }
      .bsw-spinner {
        width: 13px;
        height: 13px;
        border-radius: 50%;
        border: 2px solid rgba(56, 189, 248, 0.25);
        border-top-color: #38bdf8;
        animation: bsw-spin 0.75s linear infinite;
        display: inline-block;
        flex-shrink: 0;
      }
      #browsish-switch-overlay {
        position: fixed;
        inset: 0;
        background: rgba(7, 11, 20, 0.72);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 20px;
        z-index: 100000;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
      }
      #browsish-switch-overlay.show {
        display: flex;
      }
      .bsw-overlay-card {
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 14px;
        padding: 18px 22px;
        max-width: 320px;
        width: 100%;
        display: flex;
        align-items: center;
        gap: 14px;
        color: #e2e8f0;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
      }
      .bsw-overlay-spinner {
        width: 22px;
        height: 22px;
        border-width: 2.5px;
      }
      .bsw-overlay-title {
        font-size: 14px;
        font-weight: 650;
        margin: 0 0 2px;
      }
      .bsw-overlay-sub {
        font-size: 12px;
        color: #94a3b8;
        margin: 0;
      }
      .browsish-share-btn.ts-active {
        border-color: rgba(74, 222, 128, 0.55);
        color: #86efac;
        background: rgba(34, 197, 94, 0.12);
      }
      #browsish-ts-popover,
      #browsish-exit-popover,
      #browsish-mcp-popover {
        position: fixed;
        top: 76px;
        right: 12px;
        width: 320px;
        max-width: calc(100vw - 24px);
        max-height: min(490px, calc(100vh - 108px));
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 12px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        display: none;
        flex-direction: column;
        overflow: hidden;
        z-index: 99999;
      }
      #browsish-ts-popover.open,
      #browsish-exit-popover.open,
      #browsish-mcp-popover.open {
        display: flex;
      }
      #browsish-exit-popover .bts-hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid #1e293b;
        font-size: 12.5px;
        font-weight: 600;
        color: #f1f5f9;
      }
      #browsish-exit-popover .bts-close {
        background: transparent;
        border: none;
        color: #94a3b8;
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        padding: 2px 6px;
        border-radius: 4px;
      }
      #browsish-exit-popover .bts-close:hover {
        background: #1e293b;
        color: #f8fafc;
      }
      #browsish-exit-popover .bts-muted {
        color: #94a3b8;
        font-size: 12px;
        line-height: 1.45;
      }
      @media (max-width: 768px), (pointer: coarse) {
        #browsish-ts-popover,
        #browsish-exit-popover,
        #browsish-mcp-popover {
          top: auto;
          bottom: calc(62px + env(safe-area-inset-bottom, 0px));
          right: 10px;
          left: 10px;
          width: auto;
          max-width: none;
        }
      }
      .bts-body {
        padding: 12px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 10px;
        font-size: 12.5px;
      }
      .bts-desc {
        margin: 0;
        color: #94a3b8;
        line-height: 1.45;
      }
      .bts-err {
        padding: 8px 10px;
        border-radius: 8px;
        background: rgba(239, 68, 68, 0.14);
        border: 1px solid rgba(239, 68, 68, 0.4);
        color: #fecaca;
        font-size: 12px;
        line-height: 1.4;
      }
      .bts-card {
        background: #070b14;
        border: 1px solid #1e293b;
        border-radius: 8px;
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bts-kv {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
      }
      .bts-k { color: #64748b; }
      .bts-v {
        color: #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11.5px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bts-btn {
        height: 32px;
        padding: 0 12px;
        border-radius: 8px;
        border: 1px solid #334155;
        background: #111827;
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        text-decoration: none;
      }
      .bts-btn:hover:not(:disabled) { border-color: #38bdf8; color: #f8fafc; }
      .bts-btn:disabled { opacity: 0.55; cursor: default; }
      .bts-btn-primary {
        background: #0284c7;
        border-color: #38bdf8;
        color: #ffffff;
      }
      .bts-btn-primary:hover:not(:disabled) { background: #0369a1; }
      .bts-btn-danger {
        border-color: rgba(248, 113, 113, 0.4);
        color: #fca5a5;
      }
      .bts-btn-danger:hover:not(:disabled) {
        border-color: #f87171;
        background: rgba(239, 68, 68, 0.14);
      }
      .bts-btn-sm { height: 26px; padding: 0 8px; font-size: 11px; border-radius: 6px; }
      .bts-input {
        width: 100%;
        height: 32px;
        padding: 0 9px;
        border-radius: 7px;
        border: 1px solid #334155;
        background: #060a12;
        color: #e2e8f0;
        font-size: 12px;
        outline: none;
      }
      .bts-input:focus { border-color: #38bdf8; }
      .bts-section-label {
        font-size: 11px;
        font-weight: 700;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .bts-nodes {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bts-node {
        width: 100%;
        text-align: left;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 8px;
        border: 1px solid #1e293b;
        background: #070b14;
        color: #e2e8f0;
        cursor: pointer;
        font-size: 12.5px;
      }
      .bts-node:hover:not(:disabled) {
        border-color: #38bdf8;
        background: #111b2e;
      }
      .bts-node.active {
        border-color: rgba(74, 222, 128, 0.5);
        background: rgba(34, 197, 94, 0.1);
      }
      .bts-node-meta {
        font-size: 11px;
        color: #64748b;
        display: block;
      }
      .bts-row {
        display: flex;
        gap: 6px;
        align-items: center;
      }
      .bts-details summary {
        cursor: pointer;
        color: #94a3b8;
        font-size: 11.5px;
        user-select: none;
      }
      .bts-details[open] summary { margin-bottom: 8px; color: #cbd5e1; }
      .browsish-share-group.in-menu {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 2px;
        width: 100%;
      }
      .browsish-share-group.in-menu .browsish-share-btn {
        height: auto;
        width: 100%;
        padding: 7px 9px;
        border: none;
        border-radius: 7px;
        background: transparent;
        color: #e2e8f0;
        font-family: inherit;
        font-size: 12.5px;
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 8px;
        text-align: left;
      }
      .browsish-share-group.in-menu .browsish-share-btn:hover {
        background: rgba(56, 189, 248, 0.12);
        color: #f8fafc;
      }
      .browsish-share-group.in-menu .browsish-share-row {
        display: flex;
        gap: 6px;
        padding: 4px 6px 2px;
      }
      .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn {
        flex: 1;
        justify-content: center;
        border: 1px solid #1e293b;
        background: #111827;
        font-size: 11.5px;
        padding: 5px 8px;
      }
      .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn:hover {
        border-color: #38bdf8;
      }
      .browsish-share-lock {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        color: #94a3b8;
        font-size: 11px;
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
      }
      .browsish-share-lock input {
        margin: 0;
        accent-color: #38bdf8;
      }
      .browsish-share-group.in-menu .browsish-share-lock {
        padding: 2px 8px 4px;
      }
      .browsish-share-lock.in-drawer {
        grid-column: 1 / -1;
        justify-content: center;
        padding: 2px 0 4px;
        font-size: 12.5px;
      }
      .browsish-acct-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 4px 9px 6px;
        font-size: 11.5px;
        color: #94a3b8;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .browsish-acct-who {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .browsish-acct-avatar {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        flex: 0 0 auto;
        display: block;
      }
      .browsish-acct-id {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .browsish-acct-pills {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .browsish-pill {
        display: inline-flex;
        align-items: center;
        height: 18px;
        padding: 0 6px;
        border-radius: 999px;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        font-size: 10px;
        font-weight: 600;
        border: 1px solid rgba(56, 189, 248, 0.4);
        background: rgba(56, 189, 248, 0.12);
        color: #7dd3fc;
      }
      .browsish-pill.warn {
        border-color: rgba(248, 113, 113, 0.4);
        background: rgba(248, 113, 113, 0.14);
        color: #fca5a5;
      }
      .browsish-menu-sep {
        height: 1px;
        background: rgba(51, 65, 85, 0.55);
        margin: 4px 6px;
      }
      .browsish-share-group.in-menu .browsish-share-btn.update-avail {
        background: rgba(2, 132, 199, 0.22);
        border: 1px solid rgba(56, 189, 248, 0.45);
        color: #7dd3fc;
        font-weight: 600;
        margin: 2px 6px 4px;
        width: calc(100% - 12px);
      }
      .browsish-share-group.in-menu .browsish-share-btn.update-avail:hover {
        background: rgba(2, 132, 199, 0.35);
        color: #f0f9ff;
      }
      .browsish-share-group.in-menu a.browsish-share-btn {
        text-decoration: none;
        box-sizing: border-box;
      }
      .browsish-share-group.in-menu .browsish-share-btn.danger {
        color: #fca5a5;
      }
      .browsish-share-group.in-menu .browsish-share-btn.danger:hover {
        background: rgba(239, 68, 68, 0.14);
        color: #fecaca;
      }
      .bsw-overlay-actions {
        margin-top: 10px;
        display: flex;
        gap: 8px;
      }
      #browsish-resize-notice {
        position: fixed;
        left: 50%;
        bottom: 18px;
        transform: translateX(-50%);
        z-index: 99998;
        display: flex;
        align-items: center;
        gap: 10px;
        max-width: calc(100vw - 24px);
        padding: 8px 10px 8px 14px;
        border-radius: 999px;
        background: rgba(13, 20, 36, 0.94);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(56, 189, 248, 0.4);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        font-size: 12.5px;
      }
      #browsish-resize-notice .brn-text {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #browsish-resize-notice .brn-btn {
        height: 26px;
        padding: 0 11px;
        border-radius: 999px;
        border: 1px solid #38bdf8;
        background: #0284c7;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
      }
      #browsish-resize-notice .brn-btn:hover {
        background: #0369a1;
      }
      #browsish-resize-notice .brn-close {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      #browsish-resize-notice .brn-close:hover {
        background: rgba(148, 163, 184, 0.16);
        color: #f8fafc;
      }
      @media (max-width: 600px), (pointer: coarse) and (max-height: 520px) {
        #browsish-resize-notice {
          bottom: calc(64px + env(safe-area-inset-bottom, 0px));
          font-size: 12px;
          padding: 7px 8px 7px 12px;
        }
        .browsish-share-group.in-menu .browsish-share-btn {
          min-height: 40px;
          padding: 9px 11px;
          font-size: 14px;
          border-radius: 9px;
        }
        .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn {
          min-height: 38px;
          font-size: 13px;
          padding: 7px 10px;
        }
        .browsish-share-group.in-menu .browsish-share-lock {
          font-size: 12.5px;
          padding: 4px 10px 6px;
        }
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] {
          top: auto !important;
          bottom: calc(var(--mobile-bar-height, 52px) + 8px);
          left: 10px;
          right: 10px !important;
          width: auto;
          max-height: calc(100dvh - var(--mobile-bar-height, 52px) - env(safe-area-inset-top, 0px) - 20px);
          border-radius: 14px;
          padding: 8px;
          gap: 3px;
          font-size: 14px;
          -webkit-overflow-scrolling: touch;
        }
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] .cm-item,
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] #btn-hud {
          min-height: 40px;
          padding: 9px 11px;
          font-size: 14px;
          border-radius: 9px;
        }
      }
    \`;
    document.head.appendChild(style);

    const menuCloudSlot = document.getElementById("browsish-chrome-menu-cloud");
    const closeChromeMenu = () => window.dispatchEvent(new CustomEvent("browsish:close-chrome-menu"));

    const group = document.createElement("div");
    group.className = menuCloudSlot ? "browsish-share-group in-menu" : "browsish-share-group";

    if (CFG.tabLink) {
      document.body.classList.add("browsish-tablink");
    }
    // The client names it when the tab leaves the site (main.ts onPageWithheld).
    if (CFG.linkSite) {
      document.body.dataset.linkSite = CFG.linkSite;
      document.body.classList.add("browsish-sitelocked");
      const urlEl = document.getElementById("url-input");
      if (urlEl) {
        urlEl.readOnly = true;
        urlEl.tabIndex = -1;
      }
      const lockBadge = document.createElement("span");
      lockBadge.className = "browsish-lock-badge";
      lockBadge.textContent = CFG.linkSite + " only";
      lockBadge.title = "Locked to " + CFG.linkSite + " only";
      group.appendChild(lockBadge);
    }
    if (CFG.sharedTabsPath) {
      document.body.dataset.sharedTabsPath = CFG.sharedTabsPath;
      window.dispatchEvent(new CustomEvent("browsish:shared-tabs-changed"));
    }
    if (CFG.mode === "r") {
      document.body.classList.add("browsish-readonly");
      const badge = document.createElement("span");
      badge.className = "browsish-ro-badge";
      badge.textContent = "view only";
      badge.title = "Read-only link for instance " + CFG.instanceId;
      group.appendChild(badge);
    }

    if (CFG.hasDashboard && CFG.account && menuCloudSlot) {
      const acctRow = document.createElement("div");
      acctRow.className = "browsish-acct-row";
      const acctWho = document.createElement("span");
      acctWho.className = "browsish-acct-who";
      if (CFG.account.avatarUrl) {
        const av = document.createElement("img");
        av.className = "browsish-acct-avatar";
        av.src = CFG.account.avatarUrl;
        av.alt = "";
        av.width = 22;
        av.height = 22;
        acctWho.appendChild(av);
      }
      const acctId = document.createElement("span");
      acctId.className = "browsish-acct-id";
      acctId.textContent = CFG.account.identity;
      acctId.title = "Signed in via " + CFG.account.issuerHost;
      acctWho.appendChild(acctId);
      acctRow.appendChild(acctWho);
      const pills = document.createElement("span");
      pills.className = "browsish-acct-pills";
      if (CFG.account.isAdmin) {
        const p = document.createElement("span");
        p.className = "browsish-pill";
        p.textContent = "admin";
        pills.appendChild(p);
      }
      if (CFG.account.trialLabel) {
        const p = document.createElement("span");
        p.className = "browsish-pill" + (CFG.account.trialExhausted ? " warn" : "");
        p.textContent = CFG.account.trialLabel;
        pills.appendChild(p);
      }
      if (pills.childNodes.length > 0) {
        acctRow.appendChild(pills);
      }
      group.appendChild(acctRow);
    }

    let showSwitchLoading = () => {};
    let showOverlayMessage = () => {};
    let hideSwitchLoading = () => {};
    let overlaySub = null;

    if (CFG.hasDashboard || ownsBrowserControls) {
      const overlay = document.createElement("div");
      overlay.id = "browsish-switch-overlay";
      overlay.setAttribute("role", "status");
      overlay.setAttribute("aria-live", "polite");
      overlay.innerHTML =
        '<div class="bsw-overlay-card">' +
        '<span class="bsw-spinner bsw-overlay-spinner" aria-hidden="true"></span>' +
        '<div><p class="bsw-overlay-title"></p><p class="bsw-overlay-sub"></p><div class="bsw-overlay-actions"></div></div>' +
        '</div>';
      document.body.appendChild(overlay);
      const overlaySpinner = overlay.querySelector(".bsw-overlay-spinner");
      const overlayTitle = overlay.querySelector(".bsw-overlay-title");
      overlaySub = overlay.querySelector(".bsw-overlay-sub");
      const overlayActions = overlay.querySelector(".bsw-overlay-actions");

      let switchTimer = null;
      showSwitchLoading = (msg, sub) => {
        if (switchTimer) clearInterval(switchTimer);
        const startedAt = Date.now();
        if (overlaySpinner) overlaySpinner.style.display = "";
        if (overlayActions) overlayActions.textContent = "";
        if (overlayTitle) overlayTitle.textContent = msg;
        if (overlaySub) overlaySub.textContent = sub;
        overlay.classList.add("show");
        switchTimer = setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          if (secs >= 3 && overlaySub) {
            overlaySub.textContent = sub + " (" + secs + "s)";
          }
        }, 1000);
      };
      showOverlayMessage = (msg, sub, actionLabel, onAction) => {
        if (switchTimer) {
          clearInterval(switchTimer);
          switchTimer = null;
        }
        if (overlaySpinner) overlaySpinner.style.display = "none";
        if (overlayTitle) overlayTitle.textContent = msg;
        if (overlaySub) overlaySub.textContent = sub;
        if (overlayActions) {
          overlayActions.textContent = "";
          if (actionLabel && onAction) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bts-btn bts-btn-primary";
            btn.textContent = actionLabel;
            btn.addEventListener("click", onAction);
            overlayActions.appendChild(btn);
          }
        }
        overlay.classList.add("show");
      };
      hideSwitchLoading = () => {
        if (switchTimer) {
          clearInterval(switchTimer);
          switchTimer = null;
        }
        overlay.classList.remove("show");
      };
      window.addEventListener("pageshow", () => {
        hideSwitchLoading();
      });
    }

    if (ownsBrowserControls) {
      const btnUpdate = document.createElement("button");
      btnUpdate.id = "browsish-update-btn";
      btnUpdate.type = "button";
      btnUpdate.className = "browsish-share-btn update-avail";
      btnUpdate.textContent = "↑ Update browser to latest";
      btnUpdate.title = "Save your profile and restart onto the latest browser image";
      const setUpdateAvailable = (avail) => {
        btnUpdate.style.display = avail ? "" : "none";
        window.dispatchEvent(new CustomEvent("browsish:update-available", { detail: { available: Boolean(avail) } }));
      };
      setUpdateAvailable(Boolean(CFG.needsUpgrade));
      btnUpdate.addEventListener("click", async () => {
        closeChromeMenu();
        btnUpdate.disabled = true;
        showSwitchLoading(
          "Updating browser…",
          "Saving your profile and booting the latest version…",
        );
        try {
          const updateUrl =
            CFG.hasDashboard && CFG.account
              ? "/api/browser/update"
              : CFG.basePath + "_browsish/update";
          const res = await origFetch(updateUrl, { method: "POST" });
          if (res.status === 401) {
            location.href = "/auth/login";
            return;
          }
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            hideSwitchLoading();
            btnUpdate.disabled = false;
            window.alert(data.error || "Failed to update browser");
            return;
          }
          if (overlaySub) overlaySub.textContent = "Reconnecting to updated browser…";
          location.reload();
        } catch (err) {
          hideSwitchLoading();
          btnUpdate.disabled = false;
          window.alert("Update failed: " + (err && err.message ? err.message : String(err)));
        }
      });
      group.appendChild(btnUpdate);

      let checkingUpdate = false;
      const checkForUpdate = async () => {
        if (checkingUpdate) return;
        checkingUpdate = true;
        try {
          const res = await origFetch(CFG.basePath + "_browsish/status", { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            setUpdateAvailable(Boolean(data && data.needsUpgrade));
          }
        } catch {}
        finally {
          checkingUpdate = false;
        }
      };
      window.addEventListener("browsish:chrome-menu-opened", () => {
        void checkForUpdate();
      });
      for (const triggerId of ["btn-menu", "m-btn-menu"]) {
        const trigger = document.getElementById(triggerId);
        if (trigger) {
          trigger.addEventListener("click", () => {
            void checkForUpdate();
          });
        }
      }
      setInterval(() => {
        if (document.visibilityState === "visible") void checkForUpdate();
      }, 5 * 60 * 1000);
    }

    const shareRow = menuCloudSlot ? document.createElement("div") : group;
    if (menuCloudSlot) {
      shareRow.className = "browsish-share-row";
    }

    const btnRead = document.createElement("button");
    btnRead.type = "button";
    btnRead.className = "browsish-share-btn";
    btnRead.textContent = menuCloudSlot ? "Share read" : "share read";
    btnRead.title = shareLinkTitle("read-only");
    btnRead.addEventListener("click", () => copyShareLink(btnRead, "readUrl", menuCloudSlot ? "Share read" : "share read"));
    shareRow.appendChild(btnRead);

    if (CFG.mode === "rw") {
      const btnWrite = document.createElement("button");
      btnWrite.type = "button";
      btnWrite.className = "browsish-share-btn write";
      btnWrite.textContent = menuCloudSlot ? "Share write" : "share write";
      btnWrite.title = shareLinkTitle("read/write");
      btnWrite.addEventListener("click", () => copyShareLink(btnWrite, "readWriteUrl", menuCloudSlot ? "Share write" : "share write"));
      shareRow.appendChild(btnWrite);
    }
    if (menuCloudSlot) {
      group.appendChild(shareRow);
      group.appendChild(shareLockControl());
    } else {
      shareRow.appendChild(shareLockControl());
    }

    if (ownsBrowserControls) {
      const tsBtn = document.createElement("button");
      tsBtn.id = "browsish-ts-btn";
      tsBtn.type = "button";
      tsBtn.className = "browsish-share-btn";
      tsBtn.textContent = "tailnet";
      tsBtn.title = "Attach to a Tailscale tailnet / residential exit node";
      group.appendChild(tsBtn);

      const tsPopover = document.createElement("div");
      tsPopover.id = "browsish-ts-popover";
      tsPopover.setAttribute("role", "dialog");
      tsPopover.setAttribute("aria-label", "Tailscale exit node");

      const tsHead = document.createElement("div");
      tsHead.className = "bsw-head";
      const tsTitle = document.createElement("span");
      tsTitle.className = "bsw-title";
      tsTitle.textContent = "Tailscale Exit Node";
      const tsClose = document.createElement("button");
      tsClose.type = "button";
      tsClose.className = "bts-btn bts-btn-sm";
      tsClose.textContent = "×";
      tsClose.setAttribute("aria-label", "Close Tailscale panel");
      tsClose.addEventListener("click", () => closeTsPopover());
      tsHead.appendChild(tsTitle);
      tsHead.appendChild(tsClose);

      const tsBody = document.createElement("div");
      tsBody.className = "bts-body";

      tsPopover.appendChild(tsHead);
      tsPopover.appendChild(tsBody);
      document.body.appendChild(tsPopover);

      let tsState = null;
      let tsEgressIp = null;
      let tsError = null;
      let tsBusy = false;
      let tsPollTimer = null;
      let ispState = null;
      let ispError = null;
      let ispBusy = false;

      function stopTsPoll() {
        if (tsPollTimer) {
          clearInterval(tsPollTimer);
          tsPollTimer = null;
        }
      }

      function closeTsPopover() {
        tsPopover.classList.remove("open");
        stopTsPoll();
      }

      function updateTsButtonBadge(st) {
        const isAccount = Boolean(CFG.hasDashboard);
        const connected = isAccount
          ? Boolean(st && st.configured)
          : Boolean(st && st.backendState === "Running" && !st.authUrl);
        const tsHasExit = Boolean(
          connected &&
            ((st && st.activeExitNode && st.activeExitNode.hostName) ||
              (isAccount && st && st.exitNode)),
        );
        const tsDegraded = Boolean(
          connected &&
            (st.warning ||
              (isAccount && st.runningBrowsers > 0 && st.exitNode && !st.activeExitNode)),
        );

        if (tsDegraded) {
          tsBtn.classList.remove("ts-active");
          const label = (st.activeExitNode && st.activeExitNode.hostName) || st.exitNode || "tailnet";
          tsBtn.textContent = "⚠ " + label;
          return;
        }
        if (tsHasExit) {
          tsBtn.classList.add("ts-active");
          const activeName =
            (st.activeExitNode && st.activeExitNode.hostName) ||
            (isAccount && st.exitNode) ||
            "";
          tsBtn.textContent = "● " + activeName;
          return;
        }
        if (ispState && ispState.available && ispState.selectedPeer) {
          const ispDegraded = Boolean(
            ispState.warning ||
              (ispState.runningBrowsers > 0 &&
                ispState.liveStatus &&
                !ispState.liveStatus.chromeRouted),
          );
          if (ispDegraded) {
            tsBtn.classList.remove("ts-active");
            tsBtn.textContent = "⚠ " + ispState.selectedPeer.label;
          } else {
            tsBtn.classList.add("ts-active");
            tsBtn.textContent = "● " + ispState.selectedPeer.label;
          }
          return;
        }
        if (!connected) {
          tsBtn.classList.remove("ts-active");
          tsBtn.textContent = st && st.authUrl ? "tailnet (login)" : "tailnet";
          return;
        }
        tsBtn.classList.add("ts-active");
        tsBtn.textContent = "● tailnet";
      }

      async function ispApi(subpath, init) {
        const url = subpath === "ip" ? "/api/isp-egress/ip" : "/api/isp-egress";
        const res = await origFetch(url, init);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "ISP egress request failed (" + res.status + ")");
        }
        return data;
      }

      async function refreshIspStatus(silent) {
        if (!CFG.hasDashboard) return;
        if (!silent) {
          ispError = null;
        }
        try {
          const data = await ispApi("status", { cache: "no-store" });
          ispState = data;
          if (data.egressIp) tsEgressIp = data.egressIp;
          ispError = data.warning || null;
          if (data.available) {
            tsTitle.textContent = "Egress & exit node";
          }
          updateTsButtonBadge(tsState);
        } catch (err) {
          if (!silent) {
            ispError = err && err.message ? err.message : String(err);
          }
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      async function selectIspMode(mode) {
        ispBusy = true;
        ispError = null;
        renderTsBody();
        try {
          const data = await ispApi("set", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode }),
          });
          ispState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp || null;
          if (data.warning) ispError = data.warning;
          updateTsButtonBadge(tsState);
        } catch (err) {
          ispError = err && err.message ? err.message : String(err);
        } finally {
          ispBusy = false;
          renderTsBody();
        }
      }

      async function tsApi(subpath, init) {
        const url = CFG.hasDashboard
          ? subpath === "ip"
            ? "/api/tailscale/ip"
            : "/api/tailscale"
          : CFG.basePath + "_browsish/tailscale/" + subpath;
        const res = await origFetch(url, init);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "Tailscale request failed (" + res.status + ")");
        }
        return data;
      }

      async function fetchTsIp() {
        try {
          const data = await tsApi("ip", { cache: "no-store" });
          tsEgressIp = data.ip || null;
        } catch {
          tsEgressIp = null;
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      async function refreshTsStatus(silent) {
        if (!silent) {
          tsError = null;
          renderTsBody();
        }
        if (CFG.hasDashboard) {
          refreshIspStatus(silent);
        }
        try {
          const data = await tsApi("status", { cache: "no-store" });
          tsState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp || null;
          tsError = data.warning || null;
          updateTsButtonBadge(data);
          const connected = CFG.hasDashboard
            ? Boolean(data.configured)
            : data.backendState === "Running" && !data.authUrl;
          if (connected || (ispState && ispState.available && ispState.selectedPeer)) {
            stopTsPoll();
            if (!tsEgressIp) {
              fetchTsIp();
            }
          }
        } catch (err) {
          if (!silent) {
            tsError = err && err.message ? err.message : String(err);
          }
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      function startTsPoll() {
        stopTsPoll();
        tsPollTimer = setInterval(() => {
          if (!tsPopover.classList.contains("open")) {
            stopTsPoll();
            return;
          }
          refreshTsStatus(true);
        }, 2000);
      }

      async function connectTailscale(authKey, exitNode) {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          const data = await tsApi("connect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(authKey ? { authKey } : {}),
              ...(exitNode ? { exitNode } : {}),
            }),
          });
          tsState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp;
          if (data.warning) tsError = data.warning;
          updateTsButtonBadge(data);
          if (CFG.hasDashboard ? data.configured : data.backendState === "Running" && !data.authUrl) {
            stopTsPoll();
            if (!tsEgressIp) fetchTsIp();
          } else if (data.authUrl) {
            startTsPoll();
          }
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      async function selectExitNode(target) {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          const data = await tsApi("exit-node", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ exitNode: target || "" }),
          });
          tsState = data;
          tsEgressIp = data.egressIp || null;
          if (data.warning) tsError = data.warning;
          updateTsButtonBadge(data);
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      async function disconnectTailscale() {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          stopTsPoll();
          const data = await tsApi("disconnect", {
            method: CFG.hasDashboard ? "DELETE" : "POST",
          });
          tsState = data;
          tsEgressIp = null;
          updateTsButtonBadge(data);
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      function renderTsBody() {
        tsBody.textContent = "";

        if (CFG.hasDashboard && ispState && ispState.available) {
          const ispSec = document.createElement("div");
          ispSec.className = "bts-section-label";
          ispSec.textContent = "Built-in ISP IP";
          tsBody.appendChild(ispSec);

          if (ispError) {
            const errEl = document.createElement("div");
            errEl.className = "bts-err";
            errEl.textContent = ispError;
            tsBody.appendChild(errEl);
          }

          const ispCard = document.createElement("div");
          ispCard.className = "bts-card";
          const addIspKv = (k, v) => {
            const row = document.createElement("div");
            row.className = "bts-kv";
            const kEl = document.createElement("span");
            kEl.className = "bts-k";
            kEl.textContent = k;
            const vEl = document.createElement("span");
            vEl.className = "bts-v";
            vEl.textContent = v;
            row.appendChild(kEl);
            row.appendChild(vEl);
            ispCard.appendChild(row);
          };
          const activePeer = ispState.selectedPeer;
          const live = ispState.liveStatus;
          addIspKv(
            "Status",
            !activePeer
              ? "Direct (datacenter IP)"
              : live && live.chromeRouted
                ? "Active · WireGuard" + (live.backend ? " (" + live.backend + ")" : "")
                : ispState.runningBrowsers > 0
                  ? "Connecting / fallback"
                  : "Ready on boot",
          );
          if (activePeer) {
            addIspKv(
              "Assigned ISP",
              activePeer.region ? activePeer.label + " · " + activePeer.region : activePeer.label,
            );
          }
          const ipRow = document.createElement("div");
          ipRow.className = "bts-kv";
          const ipK = document.createElement("span");
          ipK.className = "bts-k";
          ipK.textContent = "Egress IP";
          const ipRight = document.createElement("span");
          ipRight.className = "bts-row";
          const ipV = document.createElement("span");
          ipV.className = "bts-v";
          ipV.textContent = tsEgressIp || (activePeer && activePeer.publicIp) || "—";
          const ipBtn = document.createElement("button");
          ipBtn.type = "button";
          ipBtn.className = "bts-btn bts-btn-sm";
          ipBtn.textContent = "Check";
          ipBtn.addEventListener("click", () => {
            ipBtn.disabled = true;
            ipBtn.textContent = "…";
            fetchTsIp();
          });
          ipRight.appendChild(ipV);
          ipRight.appendChild(ipBtn);
          ipRow.appendChild(ipK);
          ipRow.appendChild(ipRight);
          ispCard.appendChild(ipRow);
          tsBody.appendChild(ispCard);

          const ispNodesWrap = document.createElement("div");
          ispNodesWrap.className = "bts-nodes";
          const addIspBtn = (modeVal, titleText, metaText, isActive) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bts-node" + (isActive ? " active" : "");
            btn.disabled = ispBusy;
            const left = document.createElement("span");
            const strong = document.createElement("strong");
            strong.textContent = titleText;
            const meta = document.createElement("span");
            meta.className = "bts-node-meta";
            meta.textContent = metaText;
            left.appendChild(strong);
            left.appendChild(meta);
            btn.appendChild(left);
            if (isActive) {
              const tag = document.createElement("span");
              tag.className = "bsw-tag";
              tag.textContent = "active";
              btn.appendChild(tag);
            }
            btn.addEventListener("click", () => selectIspMode(modeVal));
            ispNodesWrap.appendChild(btn);
          };

          const curMode = ispState.mode || "auto";
          const autoMeta =
            activePeer && curMode === "auto"
              ? "Sticky · " + activePeer.label
              : "Automatic sticky ISP IP (default)";
          addIspBtn("auto", "Built-in ISP (Auto)", autoMeta, curMode === "auto");
          if (Array.isArray(ispState.peers) && ispState.peers.length > 1) {
            for (const p of ispState.peers) {
              const metaParts = [p.region, p.publicIp].filter(Boolean);
              addIspBtn(p.id, p.label, metaParts.join(" · ") || p.id, curMode === p.id);
            }
          }
          addIspBtn("direct", "Direct", "Cloudflare datacenter IP", curMode === "direct");
          tsBody.appendChild(ispNodesWrap);

          const tsSecLabel = document.createElement("div");
          tsSecLabel.className = "bts-section-label";
          tsSecLabel.style.marginTop = "12px";
          tsSecLabel.textContent = "Tailscale (optional · overrides ISP when exit node set)";
          tsBody.appendChild(tsSecLabel);
        }

        if (tsError) {
          const errEl = document.createElement("div");
          errEl.className = "bts-err";
          errEl.textContent = tsError;
          tsBody.appendChild(errEl);
        }

        if (!tsState) {
          const msg = document.createElement("div");
          msg.className = "bsw-msg";
          msg.textContent = "Checking Tailscale status…";
          tsBody.appendChild(msg);
          return;
        }

        if (!CFG.hasDashboard && !tsState.installed) {
          const p = document.createElement("p");
          p.className = "bts-desc";
          p.textContent = "Tailscale is not installed in this container image.";
          tsBody.appendChild(p);
          return;
        }

        const isConnected = CFG.hasDashboard
          ? Boolean(tsState.configured)
          : tsState.backendState === "Running" && !tsState.authUrl;

        if (!isConnected) {
          const p = document.createElement("p");
          p.className = "bts-desc";
          if (CFG.hasDashboard) {
            p.innerHTML =
              'Set up once for your account — every browser automatically joins your tailnet &amp; residential exit node. Create a <strong>Reusable + Ephemeral</strong> key in <a href="https://login.tailscale.com/admin/settings/keys" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">Tailscale Admin → Keys ↗</a>.';
          } else {
            p.textContent =
              "Attach this browser to your Tailscale tailnet and select one of your home/residential exit nodes.";
          }
          tsBody.appendChild(p);

          if (!CFG.hasDashboard) {
            if (tsState.authUrl) {
              const card = document.createElement("div");
              card.className = "bts-card";
              const hint = document.createElement("p");
              hint.className = "bts-desc";
              hint.textContent = "Approve this browser in Tailscale, then return here:";
              const link = document.createElement("a");
              link.className = "bts-btn bts-btn-primary";
              link.href = tsState.authUrl;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = "Open Tailscale Login ↗";
              const waitRow = document.createElement("div");
              waitRow.className = "bts-row";
              waitRow.style.marginTop = "4px";
              waitRow.innerHTML =
                '<span class="bsw-spinner" aria-hidden="true"></span><span style="font-size:11.5px;color:#94a3b8;">Waiting for Tailscale approval…</span>';
              card.appendChild(hint);
              card.appendChild(link);
              card.appendChild(waitRow);
              tsBody.appendChild(card);
            } else {
              const loginBtn = document.createElement("button");
              loginBtn.type = "button";
              loginBtn.className = "bts-btn bts-btn-primary";
              loginBtn.disabled = tsBusy;
              loginBtn.textContent = tsBusy ? "Starting Tailscale…" : "Sign in with Tailscale";
              loginBtn.addEventListener("click", () => connectTailscale("", ""));
              tsBody.appendChild(loginBtn);
            }
          }

          const keyForm = document.createElement("form");
          keyForm.style.display = "flex";
          keyForm.style.flexDirection = "column";
          keyForm.style.gap = "6px";
          const keyInput = document.createElement("input");
          keyInput.className = "bts-input";
          keyInput.type = "password";
          keyInput.placeholder = "tskey-auth-… (Reusable + Ephemeral)";
          keyInput.autocomplete = "off";
          const exitInput = document.createElement("input");
          exitInput.className = "bts-input";
          exitInput.type = "text";
          exitInput.placeholder = "Optional exit node (IP or name)";
          exitInput.autocomplete = "off";
          const submitKey = document.createElement("button");
          submitKey.type = "submit";
          submitKey.className = "bts-btn" + (CFG.hasDashboard ? " bts-btn-primary" : "");
          submitKey.disabled = tsBusy;
          submitKey.textContent = tsBusy
            ? "Connecting…"
            : CFG.hasDashboard
              ? "Save & connect all browsers"
              : "Connect with key";
          keyForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const k = keyInput.value.trim();
            if (!k) return;
            connectTailscale(k, exitInput.value.trim());
          });
          keyForm.appendChild(keyInput);
          keyForm.appendChild(exitInput);
          keyForm.appendChild(submitKey);

          if (CFG.hasDashboard) {
            tsBody.appendChild(keyForm);
          } else {
            const details = document.createElement("details");
            details.className = "bts-details";
            const summary = document.createElement("summary");
            summary.textContent = "Or connect with an auth key";
            details.appendChild(summary);
            details.appendChild(keyForm);
            tsBody.appendChild(details);
          }
          return;
        }

        // Connected state
        const card = document.createElement("div");
        card.className = "bts-card";
        const addKv = (k, v) => {
          const row = document.createElement("div");
          row.className = "bts-kv";
          const kEl = document.createElement("span");
          kEl.className = "bts-k";
          kEl.textContent = k;
          const vEl = document.createElement("span");
          vEl.className = "bts-v";
          vEl.textContent = v;
          row.appendChild(kEl);
          row.appendChild(vEl);
          card.appendChild(row);
        };
        if (tsState.tailnetName) addKv("Tailnet", tsState.tailnetName);
        if (CFG.hasDashboard && tsState.keyHint) addKv("Auth key", tsState.keyHint);
        if (tsState.self && tsState.self.tailscaleIps && tsState.self.tailscaleIps[0]) {
          addKv("Node IP", tsState.self.tailscaleIps[0]);
        }
        const ipRow = document.createElement("div");
        ipRow.className = "bts-kv";
        const ipK = document.createElement("span");
        ipK.className = "bts-k";
        ipK.textContent = "Egress IP";
        const ipRight = document.createElement("span");
        ipRight.className = "bts-row";
        const ipV = document.createElement("span");
        ipV.className = "bts-v";
        ipV.textContent = tsEgressIp || "—";
        const ipBtn = document.createElement("button");
        ipBtn.type = "button";
        ipBtn.className = "bts-btn bts-btn-sm";
        ipBtn.textContent = "Check";
        ipBtn.addEventListener("click", () => {
          ipBtn.disabled = true;
          ipBtn.textContent = "…";
          fetchTsIp();
        });
        ipRight.appendChild(ipV);
        ipRight.appendChild(ipBtn);
        ipRow.appendChild(ipK);
        ipRow.appendChild(ipRight);
        card.appendChild(ipRow);
        tsBody.appendChild(card);

        const secLabel = document.createElement("div");
        secLabel.className = "bts-section-label";
        secLabel.textContent = "Exit node";
        tsBody.appendChild(secLabel);

        const nodesWrap = document.createElement("div");
        nodesWrap.className = "bts-nodes";

        const selectedExit = CFG.hasDashboard
          ? tsState.exitNode || ""
          : tsState.activeExitNode
            ? tsState.activeExitNode.ip || tsState.activeExitNode.hostName
            : "";

        const directBtn = document.createElement("button");
        directBtn.type = "button";
        directBtn.className = "bts-node" + (!selectedExit ? " active" : "");
        directBtn.disabled = tsBusy;
        directBtn.innerHTML =
          '<span><strong>Direct</strong><span class="bts-node-meta">Cloudflare datacenter IP</span></span>' +
          (!selectedExit ? '<span class="bsw-tag">active</span>' : "");
        directBtn.addEventListener("click", () => selectExitNode(""));
        nodesWrap.appendChild(directBtn);

        const hasLiveRunning = CFG.hasDashboard ? tsState.runningBrowsers > 0 : true;
        const nodes = Array.isArray(tsState.exitNodes) ? tsState.exitNodes : [];
        for (const node of nodes) {
          const matchesSelected = Boolean(
            selectedExit &&
              (selectedExit === node.ip ||
                selectedExit === node.hostName ||
                selectedExit === node.dnsName),
          );
          const matchesLiveActive = Boolean(
            tsState.activeExitNode &&
              (tsState.activeExitNode.id === node.id ||
                tsState.activeExitNode.ip === node.ip),
          );
          const isNodeActive = hasLiveRunning
            ? matchesLiveActive || (!CFG.hasDashboard && Boolean(node.active))
            : Boolean(node.active) || matchesSelected;
          const isNodePendingOrDegraded = hasLiveRunning && matchesSelected && !isNodeActive;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "bts-node" + (isNodeActive ? " active" : "");
          btn.disabled = tsBusy;
          const left = document.createElement("span");
          left.className = "bsw-item-left";
          const dot = document.createElement("span");
          dot.className = "bsw-dot" + (node.online ? " running" : "");
          const txt = document.createElement("span");
          const titleEl = document.createElement("strong");
          titleEl.textContent = node.hostName;
          const metaEl = document.createElement("span");
          metaEl.className = "bts-node-meta";
          const parts = [node.ip];
          if (node.location) parts.push(node.location);
          else if (node.os) parts.push(node.os);
          if (!node.online) parts.push("offline");
          metaEl.textContent = parts.filter(Boolean).join(" · ");
          txt.appendChild(titleEl);
          txt.appendChild(metaEl);
          left.appendChild(dot);
          left.appendChild(txt);
          btn.appendChild(left);
          if (isNodeActive || isNodePendingOrDegraded) {
            const tag = document.createElement("span");
            tag.className = "bsw-tag";
            tag.textContent = isNodeActive ? "active" : "inactive";
            btn.appendChild(tag);
          }
          btn.addEventListener("click", () => selectExitNode(node.ip || node.hostName));
          nodesWrap.appendChild(btn);
        }
        tsBody.appendChild(nodesWrap);

        if (!nodes.length) {
          const tip = document.createElement("div");
          tip.className = "bts-card";
          tip.innerHTML =
            '<div style="font-size:11.5px;font-weight:600;color:#e2e8f0;margin-bottom:4px;">How to add an exit node</div>' +
            '<ol style="margin:0;padding-left:16px;font-size:11.5px;color:#94a3b8;line-height:1.45;display:flex;flex-direction:column;gap:4px;">' +
            '<li>On a home Mac/Windows/Apple TV, enable <strong>Run as exit node</strong> in Tailscale (on Linux: <code style="color:#e2e8f0;">sudo tailscale set --advertise-exit-node</code>).</li>' +
            '<li>Approve it in <a href="https://login.tailscale.com/admin/machines" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">Tailscale Admin → Machines ↗</a> → <strong>•••</strong> → <strong>Edit route settings</strong> → <strong>Use as exit node</strong>.</li>' +
            '<li>Click <strong>Refresh</strong> below (or paste its <code style="color:#e2e8f0;">100.x.y.z</code> IP).</li>' +
            '</ol>';
          tsBody.appendChild(tip);
        }

        const customForm = document.createElement("form");
        customForm.className = "bts-row";
        const customInput = document.createElement("input");
        customInput.className = "bts-input";
        customInput.type = "text";
        customInput.placeholder = "Custom exit node IP or name";
        const customGo = document.createElement("button");
        customGo.type = "submit";
        customGo.className = "bts-btn bts-btn-sm";
        customGo.disabled = tsBusy;
        customGo.textContent = "Use";
        customForm.addEventListener("submit", (e) => {
          e.preventDefault();
          const val = customInput.value.trim();
          if (val) selectExitNode(val);
        });
        customForm.appendChild(customInput);
        customForm.appendChild(customGo);
        tsBody.appendChild(customForm);

        const footRow = document.createElement("div");
        footRow.className = "bts-row";
        footRow.style.justifyContent = "space-between";
        footRow.style.marginTop = "2px";
        const refBtn = document.createElement("button");
        refBtn.type = "button";
        refBtn.className = "bts-btn bts-btn-sm";
        refBtn.disabled = tsBusy;
        refBtn.textContent = "Refresh";
        refBtn.addEventListener("click", () => refreshTsStatus(false));
        const discBtn = document.createElement("button");
        discBtn.type = "button";
        discBtn.className = "bts-btn bts-btn-sm bts-btn-danger";
        discBtn.disabled = tsBusy;
        discBtn.textContent = "Disconnect";
        discBtn.addEventListener("click", () => disconnectTailscale());
        footRow.appendChild(refBtn);
        footRow.appendChild(discBtn);
        tsBody.appendChild(footRow);
      }

      function openTsPopover(e) {
        if (e) e.stopPropagation();
        const willOpen = !tsPopover.classList.contains("open");
        tsPopover.classList.toggle("open", willOpen);
        if (willOpen) {
          renderTsBody();
          refreshTsStatus(false);
        } else {
          stopTsPoll();
        }
      }

      tsBtn.addEventListener("click", (e) => {
        closeChromeMenu();
        openTsPopover(e);
      });
      window.addEventListener("browsish:open-tailnet", () => {
        tsPopover.classList.add("open");
        renderTsBody();
        refreshTsStatus(false);
      });

      document.addEventListener("click", (e) => {
        if (!tsPopover.classList.contains("open")) return;
        const target = e.target;
        if (target instanceof Node && !tsPopover.contains(target) && target !== tsBtn) {
          closeTsPopover();
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && tsPopover.classList.contains("open")) {
          closeTsPopover();
        }
      });

      // Quietly reflect existing tailnet / exit node status in the toolbar badge.
      setTimeout(() => {
        refreshTsStatus(true);
      }, 500);

      // Native desktop app "Use This Mac as Exit Node" control (only shown inside Browsish.app).
      const nativeBridge = window.__BROWSISH_NATIVE__;
      if (nativeBridge && typeof nativeBridge.setExitNode === "function") {
        const activeBase = location.origin + CFG.basePath;
        if (typeof nativeBridge.setActiveInstance === "function") {
          nativeBridge.setActiveInstance(activeBase);
        }

        const exitBtn = document.createElement("button");
        exitBtn.type = "button";
        exitBtn.className = "browsish-share-btn browsish-ts-btn";
        exitBtn.title = "Route this browser's internet traffic through this Mac (no Tailscale needed)";
        const exitDot = document.createElement("span");
        exitDot.className = "browsish-ts-dot";
        const exitLabel = document.createElement("span");
        exitLabel.textContent = "Exit: Direct";
        exitBtn.append(exitDot, exitLabel);
        group.appendChild(exitBtn);

        const exitPop = document.createElement("div");
        exitPop.id = "browsish-exit-popover";
        exitPop.setAttribute("role", "dialog");
        exitPop.setAttribute("aria-label", "Local Mac Exit Node");
        document.body.appendChild(exitPop);

        let exitState =
          typeof nativeBridge.getExitNodeState === "function"
            ? nativeBridge.getExitNodeState() || {}
            : {};
        let bridgeState =
          typeof nativeBridge.getDeviceBridgeState === "function"
            ? nativeBridge.getDeviceBridgeState() || {}
            : {};

        const fmtBytes = (b) => {
          const n = Number(b || 0);
          if (n < 1024) return n + " B";
          if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
          return (n / (1024 * 1024)).toFixed(1) + " MB";
        };

        const syncExitUi = () => {
          const st = exitState.state || "off";
          const enabled = !!exitState.enabled;
          exitBtn.classList.remove("connected", "pending");
          if (!enabled || st === "off") {
            exitLabel.textContent = "Exit: Direct";
          } else if (st === "connecting") {
            exitBtn.classList.add("pending");
            exitLabel.textContent = "Exit: Connecting…";
          } else if (st === "active") {
            exitBtn.classList.add("connected");
            exitLabel.textContent =
              typeof exitState.rttMs === "number"
                ? "Exit: This Mac · " + exitState.rttMs + "ms"
                : "Exit: This Mac";
          } else {
            exitBtn.classList.add("pending");
            exitLabel.textContent = "Exit: Error";
          }

          if (!exitPop.classList.contains("open")) return;
          exitPop.textContent = "";

          const hdr = document.createElement("div");
          hdr.className = "bts-hdr";
          const title = document.createElement("span");
          title.textContent = "Local Mac Exit Node";
          const closeBtn = document.createElement("button");
          closeBtn.type = "button";
          closeBtn.className = "bts-close";
          closeBtn.textContent = "×";
          closeBtn.addEventListener("click", () => exitPop.classList.remove("open"));
          hdr.append(title, closeBtn);
          exitPop.appendChild(hdr);

          const body = document.createElement("div");
          body.className = "bts-body";

          const desc = document.createElement("div");
          desc.className = "bts-muted";
          desc.textContent =
            st === "active"
              ? "Active" +
                (typeof exitState.rttMs === "number" ? " · " + exitState.rttMs + "ms" : "") +
                " · " +
                (exitState.activeTcp || 0) +
                " TCP / " +
                (exitState.activeUdp || 0) +
                " UDP · " +
                fmtBytes((exitState.bytesUp || 0) + (exitState.bytesDown || 0))
              : st === "connecting"
                ? "Connecting exit tunnel to this browser…"
                : st === "error"
                  ? "Error: " + (exitState.error || "failed to connect")
                  : "Direct cloud egress. Enable below to browse from this Mac's residential IP without Tailscale.";
          body.appendChild(desc);

          const makeToggle = (labelText, checked, onChange) => {
            const row = document.createElement("label");
            row.style.cssText =
              "display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:#e2e8f0;padding:4px 0;";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = checked;
            cb.addEventListener("change", () => onChange(cb.checked));
            const sp = document.createElement("span");
            sp.textContent = labelText;
            row.append(cb, sp);
            return row;
          };

          body.appendChild(
            makeToggle("Use This Mac as Exit Node", !!exitState.enabled, (on) => {
              nativeBridge.setExitNode(on, !!exitState.allowLan);
            }),
          );
          body.appendChild(
            makeToggle("Allow Local Network & localhost", !!exitState.allowLan, (lan) => {
              nativeBridge.setExitNode(!!exitState.enabled, lan);
            }),
          );

          // Local Mac Passkeys & Password Managers bridge status
          const sep = document.createElement("div");
          sep.style.cssText = "height:1px;background:rgba(148,163,184,0.18);margin:8px 0;";
          body.appendChild(sep);

          const secTitle = document.createElement("div");
          secTitle.style.cssText = "font-size:11px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;";
          secTitle.textContent = "Passkeys & Password Managers";
          body.appendChild(secTitle);

          const pkRow = document.createElement("div");
          pkRow.className = "bts-muted";
          const pkBackend = bridgeState.passkeysBackend || "touch_id_fallback";
          const pkText =
            pkBackend === "apple_passkeys"
              ? "Passkeys: Apple Passwords & iCloud Keychain (entitled)"
              : pkBackend === "touch_id_fallback"
                ? "Passkeys: Mac Touch ID (fallback — Apple entitlement pending)"
                : "Passkeys: Local fallback";
          const brSt = bridgeState.state || "off";
          pkRow.textContent =
            pkText + (brSt === "active" ? " · Connected" : brSt === "connecting" ? " · Connecting…" : "");
          body.appendChild(pkRow);

          const hosts = Array.isArray(bridgeState.hosts) ? bridgeState.hosts : [];
          const installedHosts = hosts.filter((h) => h && h.installed);
          if (installedHosts.length > 0) {
            const list = document.createElement("div");
            list.style.cssText = "display:flex;flex-direction:column;gap:3px;margin-top:4px;";
            for (const h of installedHosts) {
              const row = document.createElement("div");
              row.style.cssText = "display:flex;justify-content:space-between;font-size:11.5px;color:#cbd5e1;";
              const nameEl = document.createElement("span");
              nameEl.textContent = h.label || h.name;
              const badge = document.createElement("span");
              badge.style.cssText =
                h.status === "ready"
                  ? "color:#4ade80;"
                  : "color:#fbbf24;";
              badge.textContent =
                h.status === "ready"
                  ? "Ready"
                  : h.status === "requires_entitlement"
                    ? "Awaiting Apple entitlement"
                    : h.status;
              row.append(nameEl, badge);
              list.appendChild(row);
            }
            body.appendChild(list);
          }

          exitPop.appendChild(body);
        };

        if (typeof nativeBridge.onExitNodeState === "function") {
          nativeBridge.onExitNodeState((next) => {
            exitState = next || {};
            syncExitUi();
          });
        }
        if (typeof nativeBridge.onDeviceBridgeState === "function") {
          nativeBridge.onDeviceBridgeState((next) => {
            bridgeState = next || {};
            syncExitUi();
          });
        }
        syncExitUi();

        exitBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          closeChromeMenu();
          if (exitPop.classList.contains("open")) {
            exitPop.classList.remove("open");
            return;
          }
          const menuBtn = document.getElementById("btn-menu");
          const anchor = menuCloudSlot && menuBtn ? menuBtn : exitBtn;
          const rect = anchor.getBoundingClientRect();
          exitPop.style.top = Math.min(window.innerHeight - 280, rect.bottom + 8) + "px";
          exitPop.style.right = Math.max(8, window.innerWidth - rect.right) + "px";
          exitPop.classList.add("open");
          syncExitUi();
        });
        document.addEventListener("click", (e) => {
          if (!exitPop.classList.contains("open")) return;
          const t = e.target;
          if (t instanceof Node && !exitPop.contains(t) && !exitBtn.contains(t)) {
            exitPop.classList.remove("open");
          }
        });
      }
    }

    const hasAccount = Boolean(CFG.hasDashboard && CFG.account);
    if (hasAccount) {
      const mcpBtn = document.createElement("button");
      mcpBtn.type = "button";
      mcpBtn.className = "browsish-share-btn";
      mcpBtn.textContent = menuCloudSlot ? "MCP server" : "mcp";
      mcpBtn.title = "Connect an MCP client (Claude Code, Cursor, T3 Code)";
      group.appendChild(mcpBtn);

      const mcpPop = document.createElement("div");
      mcpPop.id = "browsish-mcp-popover";
      mcpPop.setAttribute("role", "dialog");
      mcpPop.setAttribute("aria-label", "MCP Server integration");

      const mcpHead = document.createElement("div");
      mcpHead.className = "bsw-head";
      const mcpTitle = document.createElement("span");
      mcpTitle.className = "bsw-title";
      mcpTitle.textContent = "MCP Server";
      const mcpClose = document.createElement("button");
      mcpClose.type = "button";
      mcpClose.className = "bts-btn bts-btn-sm";
      mcpClose.textContent = "×";
      mcpClose.setAttribute("aria-label", "Close MCP panel");
      mcpClose.addEventListener("click", () => mcpPop.classList.remove("open"));
      mcpHead.append(mcpTitle, mcpClose);

      const mcpBody = document.createElement("div");
      mcpBody.className = "bts-body";
      const mcpDesc = document.createElement("p");
      mcpDesc.className = "bts-desc";
      mcpDesc.textContent =
        "Connect any Streamable HTTP MCP client (Claude Code, Cursor, T3 Code, etc.) via OAuth 2.1 (" +
        CFG.account.issuerHost +
        ") to automate this browser, capture screenshots, and record video.";
      const mcpCard = document.createElement("div");
      mcpCard.className = "bts-card";
      const mcpUrlRow = document.createElement("div");
      mcpUrlRow.className = "bts-kv";
      const mcpK = document.createElement("span");
      mcpK.className = "bts-k";
      mcpK.textContent = "Endpoint";
      const mcpV = document.createElement("span");
      mcpV.className = "bts-v";
      mcpV.textContent = CFG.account.mcpUrl;
      mcpUrlRow.append(mcpK, mcpV);
      mcpCard.appendChild(mcpUrlRow);

      const mcpActions = document.createElement("div");
      mcpActions.className = "bts-row";
      const btnCopyMcpUrl = document.createElement("button");
      btnCopyMcpUrl.type = "button";
      btnCopyMcpUrl.className = "bts-btn bts-btn-sm";
      btnCopyMcpUrl.style.flex = "1";
      btnCopyMcpUrl.textContent = "Copy URL";
      btnCopyMcpUrl.addEventListener("click", () =>
        copyWithFeedback(btnCopyMcpUrl, CFG.account.mcpUrl, "Copy URL"),
      );
      const btnCopyClaude = document.createElement("button");
      btnCopyClaude.type = "button";
      btnCopyClaude.className = "bts-btn bts-btn-sm";
      btnCopyClaude.style.flex = "1";
      btnCopyClaude.textContent = "Copy Claude CLI";
      btnCopyClaude.addEventListener("click", () =>
        copyWithFeedback(
          btnCopyClaude,
          "claude mcp add --transport http browsish " + CFG.account.mcpUrl,
          "Copy Claude CLI",
        ),
      );
      mcpActions.append(btnCopyMcpUrl, btnCopyClaude);
      mcpBody.append(mcpDesc, mcpCard, mcpActions);
      mcpPop.append(mcpHead, mcpBody);
      document.body.appendChild(mcpPop);

      mcpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeChromeMenu();
        mcpPop.classList.toggle("open");
      });
      document.addEventListener("click", (e) => {
        if (!mcpPop.classList.contains("open")) return;
        const t = e.target;
        if (t instanceof Node && !mcpPop.contains(t) && !mcpBtn.contains(t)) {
          mcpPop.classList.remove("open");
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && mcpPop.classList.contains("open")) {
          mcpPop.classList.remove("open");
        }
      });

      const macLink = document.createElement("a");
      macLink.className = "browsish-share-btn";
      macLink.href = ${JSON.stringify(MACOS_DOWNLOAD_URL)};
      macLink.textContent = menuCloudSlot ? "Download macOS App" : "macOS app";
      macLink.title = "Download native macOS Metal app (Apple Silicon)";
      macLink.addEventListener("click", () => closeChromeMenu());
      group.appendChild(macLink);
    }

    if (menuCloudSlot && (ownsBrowserControls || hasAccount)) {
      const sep = document.createElement("div");
      sep.className = "browsish-menu-sep";
      group.appendChild(sep);
    }

    if (ownsBrowserControls) {
      const btnSleep = document.createElement("button");
      btnSleep.type = "button";
      btnSleep.className = "browsish-share-btn";
      btnSleep.textContent = menuCloudSlot ? "Sleep browser" : "sleep";
      btnSleep.title = "Save profile and stop container to save resources";
      btnSleep.addEventListener("click", async () => {
        closeChromeMenu();
        btnSleep.disabled = true;
        showSwitchLoading("Putting browser to sleep…", "Saving your profile and stopping container…");
        try {
          const sleepUrl = hasAccount
            ? "/api/browser/sleep"
            : CFG.basePath + "_browsish/sleep";
          const res = await origFetch(sleepUrl, { method: "POST" });
          if (res.status === 401) {
            location.href = "/auth/login";
            return;
          }
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            hideSwitchLoading();
            btnSleep.disabled = false;
            window.alert(data.error || "Failed to sleep browser");
            return;
          }
          showOverlayMessage(
            "Browser is sleeping",
            "Your profile has been saved. Wake it whenever you're ready.",
            "Wake browser",
            () => location.reload(),
          );
        } catch (err) {
          hideSwitchLoading();
          btnSleep.disabled = false;
          window.alert("Sleep failed: " + (err && err.message ? err.message : String(err)));
        }
      });
      group.appendChild(btnSleep);

      if (hasAccount) {
        const btnReset = document.createElement("button");
        btnReset.type = "button";
        btnReset.className = "browsish-share-btn danger";
        btnReset.textContent = menuCloudSlot ? "Reset data dir" : "reset data dir";
        btnReset.title = "Wipe saved cookies, logins, extensions, history, and tabs";
        btnReset.addEventListener("click", async () => {
          closeChromeMenu();
          if (
            !window.confirm(
              "Reset your browser data directory? This stops the browser and permanently clears cookies, logins, extensions, history, and open tabs.",
            )
          ) {
            return;
          }
          btnReset.disabled = true;
          showSwitchLoading(
            "Resetting data directory…",
            "Stopping browser and clearing saved profile…",
          );
          try {
            const res = await origFetch("/api/browser/reset", { method: "POST" });
            if (res.status === 401) {
              location.href = "/auth/login";
              return;
            }
            if (!res.ok) {
              const data = await res.json().catch(() => ({}));
              hideSwitchLoading();
              btnReset.disabled = false;
              window.alert(data.error || "Failed to reset browser data directory");
              return;
            }
            if (overlaySub) overlaySub.textContent = "Starting fresh browser…";
            location.reload();
          } catch (err) {
            hideSwitchLoading();
            btnReset.disabled = false;
            window.alert("Reset failed: " + (err && err.message ? err.message : String(err)));
          }
        });
        group.appendChild(btnReset);
      }
    }

    if (hasAccount) {
      const btnAvatar = document.createElement("button");
      btnAvatar.type = "button";
      btnAvatar.className = "browsish-share-btn";
      btnAvatar.textContent = menuCloudSlot ? "Change avatar" : "avatar";
      btnAvatar.title = "Pick or shuffle your avatar on Bouncer";
      btnAvatar.addEventListener("click", () => {
        closeChromeMenu();
        window.location.href = "/auth/login?return_to=" + encodeURIComponent(window.location.pathname + window.location.search);
      });
      group.appendChild(btnAvatar);

      const btnSignOut = document.createElement("button");
      btnSignOut.type = "button";
      btnSignOut.className = "browsish-share-btn";
      btnSignOut.textContent = menuCloudSlot ? "Sign out" : "sign out";
      btnSignOut.addEventListener("click", () => {
        closeChromeMenu();
        const form = document.createElement("form");
        form.method = "POST";
        form.action = "/auth/logout";
        document.body.appendChild(form);
        form.submit();
      });
      group.appendChild(btnSignOut);
    } else if (ownsBrowserControls) {
      const btnSignIn = document.createElement("button");
      btnSignIn.type = "button";
      btnSignIn.className = "browsish-share-btn";
      btnSignIn.textContent = menuCloudSlot ? "Sign in" : "sign in";
      btnSignIn.title = "Sign in to manage account settings, MCP, and sign out";
      btnSignIn.addEventListener("click", () => {
        closeChromeMenu();
        window.location.href = "/auth/login?return_to=" + encodeURIComponent(window.location.pathname + window.location.search);
      });
      group.appendChild(btnSignIn);
    }

    if (menuCloudSlot) {
      menuCloudSlot.appendChild(group);
    } else if (statusPill && statusPill.parentNode === chrome) {
      chrome.insertBefore(group, statusPill);
    } else {
      chrome.appendChild(group);
    }

    // Backwards-compatibility bridge for already-running containers serving older index.html
    // (before unified mobile menu): route #m-btn-menu to #browsish-chrome-menu so they get
    // immediate desktop parity (including Update, Sleep, Sign out / Sign in) without updating first.
    const chromeMenuEl = document.getElementById("browsish-chrome-menu");
    const mMenuBtn = document.getElementById("m-btn-menu");
    if (chromeMenuEl && mMenuBtn && chromeMenuEl.dataset.unifiedMenu !== "1") {
      chromeMenuEl.dataset.legacyMobileMenu = "1";
      mMenuBtn.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
          const willOpen = !chromeMenuEl.classList.contains("open");
          chromeMenuEl.style.top = "";
          chromeMenuEl.style.right = "";
          chromeMenuEl.classList.toggle("open", willOpen);
          mMenuBtn.classList.toggle("open", willOpen);
          mMenuBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
          if (willOpen) {
            window.dispatchEvent(new CustomEvent("browsish:chrome-menu-opened", { detail: { anchor: "mobile" } }));
          }
        },
        true,
      );
      window.addEventListener("browsish:close-chrome-menu", () => {
        mMenuBtn.classList.remove("open");
        mMenuBtn.setAttribute("aria-expanded", "false");
      });
    }

    // Floating bottom resize suggestion when opening on a significantly different device size
    // (e.g. phone <-> desktop), guarded by a 10-minute anti-bounce cooldown.
    if (ownsBrowserControls && CFG.browserViewport) {
      const isVeryDifferent = (a, b) => {
        const aw = Math.max(1, Math.round(a.w));
        const ah = Math.max(1, Math.round(a.h));
        const bw = Math.max(1, Math.round(b.w));
        const bh = Math.max(1, Math.round(b.h));
        const dw = Math.abs(aw - bw);
        const dh = Math.abs(ah - bh);
        if ((aw >= ah) !== (bw >= bh) && (dw >= 150 || dh >= 150)) return true;
        if (Math.max(aw, bw) / Math.min(aw, bw) >= 1.35 && dw >= 180) return true;
        if (Math.max(ah, bh) / Math.min(ah, bh) >= 1.35 && dh >= 180) return true;
        return false;
      };
      setTimeout(() => {
        if (document.getElementById("browsish-resize-notice")) return;
        const bv = CFG.browserViewport;
        const cooldownMs = CFG.resizeCooldownMs || 600000;
        if (!bv || Date.now() - bv.lastSizeChangeAt < cooldownMs) return;
        const stage = document.getElementById("stage") || document.getElementById("surface-wrap");
        const rect = stage ? stage.getBoundingClientRect() : null;
        const devW = Math.round((rect && rect.width > 0 ? rect.width : window.innerWidth) || 0);
        const devH = Math.round((rect && rect.height > 0 ? rect.height : window.innerHeight) || 0);
        if (devW < 100 || devH < 100) return;
        if (!isVeryDifferent(bv, { w: devW, h: devH })) return;

        const notice = document.createElement("div");
        notice.id = "browsish-resize-notice";
        notice.setAttribute("role", "status");
        const text = document.createElement("span");
        text.className = "brn-text";
        text.textContent =
          "Browser is " + Math.round(bv.w) + "×" + Math.round(bv.h) + " · Resize to this device?";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "brn-btn";
        btn.textContent = "Resize";
        btn.addEventListener("click", () => {
          notice.remove();
          const fitBtn = document.getElementById("btn-fit-device");
          if (fitBtn) {
            fitBtn.click();
          }
        });
        const close = document.createElement("button");
        close.type = "button";
        close.className = "brn-close";
        close.textContent = "×";
        close.setAttribute("aria-label", "Dismiss resize suggestion");
        close.addEventListener("click", () => notice.remove());
        notice.append(text, btn, close);
        document.body.appendChild(notice);
      }, 1200);
    }

    const displayName = CFG.instanceLabel || CFG.instanceId;
    document.title = "browsish — " + displayName + (CFG.mode === "r" ? " (read-only)" : "");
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

export interface LoopinDelegatedAuth {
  user: {
    sub: string;
    email?: string;
    name?: string;
    avatarUrl?: string;
    role: string;
    roles: string[];
    permissions: string[];
    appRole: "admin" | "member";
    isAdmin: boolean;
    waitlisted: boolean;
    act: null;
  };
  accessToken: string;
  expiresAt: number;
}

const LOOPIN_AUTH_REFRESH_MARGIN_MS = 15 * 60_000;

export class BrowsishContainer extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve();
  private exclusiveDepth = 0;
  private startingPromise: Promise<void> | null = null;
  private mcpStartingPromise: Promise<void> | null = null;
  private vapidInitPromise: Promise<VapidKeys> | null = null;
  private loopinAuth: LoopinDelegatedAuth | null = null;
  private loopinAuthPushedToken: string | null = null;
  private readonly rwViewports = new RwViewportTracker<WebSocket>();
  /** Active whole-browser RW viewer sockets for same-user multi-device conflict & takeover. */
  private readonly ownerSessions = new OwnerSessionTracker<{
    server: WebSocket;
    upstream: WebSocket;
  }>();
  /** The client end of every browser WebSocket proxied now (viewers, events, CDP). */
  private readonly clientSockets = new Set<WebSocket>();
  private bootProgress: {
    stage: string;
    detail: string;
    startedAt: number;
    error: string | null;
  } | null = null;

  private setBootProgress(stage: string, detail: string, error: string | null = null): void {
    this.bootProgress = {
      stage,
      detail,
      startedAt: this.bootProgress?.startedAt ?? Date.now(),
      error,
    };
  }

  /**
   * Whether the browser start a tab link's `tab` key names is the one running. Tabs do not
   * survive the browser stopping, so a tab link never starts, wakes or upgrades it; a start
   * already under way (a cold boot, an upgrade, a live snapshot) is waited out first. A container
   * that reports no boot id predates tab links and would show the whole browser, and one that
   * reports no tab sites predates locking them, so neither serves such a link.
   */
  private async isUpForTabLink(tab: string, site: string | null): Promise<boolean> {
    await this.startingPromise?.catch(() => {});
    const container = this.ctx.container;
    if (
      !container?.running ||
      !this.getState("active_image_ref") ||
      this.getState("volume_stopping") === "1"
    ) {
      return false;
    }
    try {
      const res = await container
        .getTcpPort(BROWSISH_PORT)
        .fetch("http://container/api/tabs", { signal: AbortSignal.timeout(3000) });
      const data = res.ok
        ? ((await res.json()) as { boot_id?: unknown; tabs?: Array<{ tab_id?: unknown; site?: unknown }> })
        : null;
      if (typeof data?.boot_id !== "string" || !tab.startsWith(`${data.boot_id}.`)) return false;
      if (site === null) return true;
      const tabId = Number(tab.slice(data.boot_id.length + 1));
      const entry = Array.isArray(data.tabs) ? data.tabs.find((t) => t.tab_id === tabId) : undefined;
      return entry !== undefined && "site" in entry;
    } catch {
      return false;
    }
  }

  private isWarmAndReady(): boolean {
    const container = this.ctx.container;
    if (!container?.running) return false;
    if (this.startingPromise) return false;
    if (this.getState("volume_stopping") === "1") return false;
    const activeImage = this.getState("active_image_ref");
    return Boolean(activeImage);
  }

  private getStoredViewportState(): StoredViewportState | null {
    const raw = this.getState("last_viewport_state");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredViewportState>;
      if (
        typeof parsed.w === "number" &&
        typeof parsed.h === "number" &&
        typeof parsed.lastSizeChangeAt === "number" &&
        Number.isFinite(parsed.w) &&
        Number.isFinite(parsed.h) &&
        parsed.w > 0 &&
        parsed.h > 0
      ) {
        return {
          w: Math.round(parsed.w),
          h: Math.round(parsed.h),
          dpr: typeof parsed.dpr === "number" && parsed.dpr > 0 ? parsed.dpr : 1,
          lastSizeChangeAt: parsed.lastSizeChangeAt,
        };
      }
    } catch {}
    return null;
  }

  private recordViewportState(vp: ViewportMetrics, explicitResize: boolean): void {
    const now = Date.now();
    const w = Math.round(vp.w);
    const h = Math.round(vp.h);
    const dpr = vp.dpr > 0 ? vp.dpr : 1;
    if (w < 100 || h < 100) return;
    const prev = this.getStoredViewportState();
    if (!prev) {
      this.setState(
        "last_viewport_state",
        JSON.stringify({ w, h, dpr, lastSizeChangeAt: now } satisfies StoredViewportState),
      );
      return;
    }
    const diff = isSignificantlyDifferentViewport(prev, { w, h });
    if (explicitResize) {
      this.setState(
        "last_viewport_state",
        JSON.stringify({
          w,
          h,
          dpr,
          lastSizeChangeAt: diff ? now : prev.lastSizeChangeAt,
        } satisfies StoredViewportState),
      );
      return;
    }
    if (!diff) {
      this.setState(
        "last_viewport_state",
        JSON.stringify({
          w,
          h,
          dpr,
          lastSizeChangeAt: prev.lastSizeChangeAt,
        } satisfies StoredViewportState),
      );
    }
  }

  /** The device grants of this browser's links (device_grants.ts). */
  private readonly deviceGrants: DeviceGrantStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.deviceGrants = new DeviceGrantStore(ctx.storage.sql);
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

  // The Worker's DeviceGrantBackend (deviceGrantBackend): the store, on this object's clock.

  async issueDeviceGrant(linkKey: string): Promise<IssuedDevice> {
    return this.deviceGrants.issue(linkKey, Math.floor(Date.now() / 1000));
  }

  async refreshDeviceGrant(
    linkKey: string,
    presented: GrantRef,
    presentedBy: PresentedBy,
  ): Promise<RefreshOutcome> {
    return this.deviceGrants.refresh(linkKey, presented, presentedBy, Math.floor(Date.now() / 1000));
  }

  async checkDeviceAccess(
    linkKey: string,
    access: string,
  ): Promise<{ family: string; expiresAt: number } | null> {
    return this.deviceGrants.checkAccess(linkKey, access, Math.floor(Date.now() / 1000));
  }

  async homeScreenDeviceGrant(
    linkKey: string,
    parent: string,
    presentedGrants: string[],
  ): Promise<string | null> {
    return this.deviceGrants.homeScreenGrant(
      linkKey,
      parent,
      presentedGrants,
      Math.floor(Date.now() / 1000),
    );
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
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

  /** Something happened to the browser, not necessarily anyone using it (see idle_policy.ts). */
  private touchActivity(): void {
    this.setState("last_activity_ms", String(Date.now()));
  }

  /**
   * Someone, a person or an agent, used the browser through the Worker (opened, woke or updated
   * it, called an MCP tool, recorded it). Use from inside it (viewer input, CDP) the container
   * reports itself.
   */
  private recordInput(): void {
    const now = String(Date.now());
    this.ctx.storage.transactionSync(() => {
      this.setState("last_activity_ms", now);
      this.setState("last_input_ms", now);
    });
  }

  /**
   * Puts the browser to sleep until someone wakes it on purpose (idle_policy.ts): its clients
   * are told so, and only an explicit wake starts it again.
   */
  private async sleepUntilWoken(instanceId: string, reason: string): Promise<SnapshotRecord | null> {
    this.setState("asleep_until_woken", "1");
    this.closeClientsAsleep();
    return await this.quiesceAndSnapshotAndDestroy(instanceId, reason);
  }

  /**
   * Whether the browser is asleep, or going to sleep, and may only be woken on purpose. It holds
   * from the moment it is put to sleep, while its container is still shutting down: a page
   * reconnecting in those seconds must not be queued up to boot it again once it stops.
   */
  private isAsleepUntilWoken(): boolean {
    return this.getState("asleep_until_woken") === "1";
  }

  /**
   * The cladefs cell holding this instance's profile volume, once it has one. An instance with
   * one boots onto it from then on, and its running container (if any) has it at /data.
   */
  private getVolumeCell(): string | null {
    return this.getState("volume_cell");
  }

  /**
   * The profile volume as a snapshot record: its cell, as of its last upload to R2, with the bytes
   * the profile used on it then (what the dashboard shows as saved).
   */
  private volumeSnapshotRecord(cell: string): SnapshotRecord {
    return {
      snapshot_id: cell,
      image_ref: "cladefs-volume",
      size_bytes: Number(this.getState("volume_size_bytes") ?? "0"),
      updated_at: Number(this.getState("last_checkpoint_ms") ?? "0"),
    };
  }

  /** Records a checkpoint of the volume: now, with the bytes it used (if known). */
  private recordVolumeCheckpoint(usedBytes: number | null): void {
    if (usedBytes !== null) {
      this.setState("volume_size_bytes", String(usedBytes));
    }
    this.setState("last_checkpoint_ms", String(Date.now()));
  }

  /**
   * Starts the next boot's placement: a token greater than every earlier boot's, stored before
   * the container sees it, so no two boots ever take the cell with one token.
   */
  private nextVolumeToken(): number {
    const token = Number(this.getState("volume_token") ?? "0") + 1;
    this.setState("volume_token", String(token));
    return token;
  }

  /**
   * Mounts the profile volume in the just-started container (waiting at migration_ready), creating
   * and formatting it on the instance's first boot, and only then releases the container to start
   * Chrome. Every step is recorded once done, so a boot cut short anywhere is taken up by the next:
   *
   * 1. `volume_cell`: the cell, once R2 has it (a new one is created and recorded before anything
   *    is written to it, so it is never lost track of), with `volume_needs_format`;
   * 2. `volume_needs_format` cleared: its XFS filesystem made, in R2. Nothing else is ever
   *    formatted.
   *
   * Returns whether the profile is new (freshly formatted volume).
   */
  private async attachProfileVolume(
    bootEnv: Record<string, string>,
  ): Promise<{ freshProfile: boolean; timing: string }> {
    const volume = new ProfileVolume(this.requireContainer(), bootEnv);
    let cell = this.getVolumeCell();
    if (!cell) {
      cell = await volume.create();
      // Recorded with the cell: only a cell made here, never one with a filesystem on it, is
      // formatted, however a boot before was cut short.
      this.ctx.storage.transactionSync(() => {
        this.setState("volume_cell", cell!);
        this.setState("volume_needs_format", "1");
      });
    }
    const format = this.getState("volume_needs_format") === "1";
    if (format) {
      const timing = await volume.attach(cell, true);
      this.deleteState("volume_needs_format");
      this.recordVolumeCheckpoint(await volume.sync());
      await this.signalMigrationReady();
      return { freshProfile: true, timing };
    }
    const timing = await volume.attach(cell, false, { release: true });
    return { freshProfile: false, timing };
  }

  /**
   * Deletes the profile volume's cell, by its name: the running container stopped first (its
   * volume detached, as any stop does), then the cell taken onto a container started without the
   * browser for this alone and deleted there. A cell deleted already counts as deleted, so this
   * can be retried after any failure, an answer lost included.
   */
  private async deleteProfileVolume(cell: string): Promise<void> {
    const container = this.requireContainer();
    if (container.running) {
      try {
        await this.stopVolumeContainer(cell, "delete");
      } catch (err) {
        // The profile is being deleted: what the container could not upload (its cladefsd gone,
        // say) does not matter. Let it go anyway; the helper below takes the cell with a greater
        // token, which fences this container off for good.
        console.warn(`Destroying container despite failed volume stop before delete of ${cell}:`, err);
        await this.destroyAndWait("Deleting profile volume");
        if (container.running) {
          throw new Error(`Container still running; cannot delete profile volume ${cell}`);
        }
        this.deleteState("volume_stopping");
        this.deleteState("active_image_ref");
      }
    }
    const bootEnv = profileVolumeBootEnv(this.env, this.nextVolumeToken());
    container.start({
      // browsish-volume alone: the boot image has it, and starts sooner than the full image.
      image: this.getBootImageRef() ?? this.getCurrentImageRef(),
      instance: INSTANCE,
      enableInternet: true,
      entrypoint: ["sleep", "infinity"],
      env: bootEnv,
    });
    try {
      await this.waitForContainerShell();
      await new ProfileVolume(container, bootEnv).delete(cell);
    } finally {
      await this.destroyAndWait("Deleted profile volume").catch(() => {});
    }
  }

  private async signalMigrationReady(): Promise<void> {
    const proc = await this.requireContainer().exec([
      "sh",
      "-c",
      "mkdir -p /run/browsish && touch /run/browsish/migration_ready",
    ]);
    const code = await proc.exitCode;
    if (code !== 0) {
      throw new Error(`Failed to release container after profile volume attach (exit ${code})`);
    }
  }

  private getEffectiveStoredSnapshot(): SnapshotRecord | null {
    const cell = this.getVolumeCell();
    return cell ? this.volumeSnapshotRecord(cell) : null;
  }

  /** Reserves a slot for a problem report under this browser's hourly limit (reports.ts). */
  private admitReport(): boolean {
    const admitted = admitReport(
      JSON.parse(this.getState("report_times") ?? "[]") as number[],
      Date.now(),
    );
    if (admitted.ok) this.setState("report_times", JSON.stringify(admitted.sent));
    return admitted.ok;
  }

  /**
   * A viewer pressed Report: asks the browser to keep Chromium's frames of the last seconds
   * and the next few, and its screenshot now (crates/browsish-server/src/reference_frames_api.rs),
   * for the report to fetch by the id returned. Never starts the browser.
   */
  private async freezeReferenceFrames(
    tabId: number | null,
    tab: string | null,
  ): Promise<{ freeze: string | null; reason?: string }> {
    if (!this.isWarmAndReady()) return { freeze: null, reason: "the browser is not running" };
    const admitted = admitReport(
      JSON.parse(this.getState("freeze_times") ?? "[]") as number[],
      Date.now(),
      FREEZES_PER_HOUR,
    );
    if (!admitted.ok) return { freeze: null, reason: "too many reports opened in the last hour" };
    this.setState("freeze_times", JSON.stringify(admitted.sent));
    // A tab link reaches its own tab only, whatever the viewer says.
    const target = tab ? Number(tab.slice(tab.indexOf(".") + 1)) || null : tabId;
    const path = target ? `/api/tabs/${target}/reference-frames` : "/api/reference-frames";
    try {
      const res = await this.requireContainer()
        .getTcpPort(BROWSISH_PORT)
        .fetch(`http://container${path}`, { method: "POST", signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        await res.body?.cancel();
        return { freeze: null, reason: `the browser answered ${res.status}` };
      }
      const body = (await res.json()) as { id?: unknown };
      return { freeze: parseFreezeId(body.id) };
    } catch (err) {
      return { freeze: null, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * A problem report's browser side: its state and tabs, and (when the browser runs and the
   * viewer asked) Chromium's screenshot of the viewer's tab and a copy of the page, stored in R2
   * by report id. A tab link's report sees only its own tab. Never starts the browser.
   */
  private async reportBrowserSide(
    ask: {
      reportId: string;
      tabId: number | null;
      includeVisuals: boolean;
      includePage: boolean;
      /** The freeze the viewer's press started, if it did. */
      chromiumFreeze?: string | null;
    },
    tab: string | null,
  ): Promise<{
    owner: string | null;
    browser: BrowserSide;
    files: Partial<Record<ReportFileName, { bytes: number }>>;
  }> {
    const missing: BrowserSide["missing"] = {};
    const files: Partial<Record<ReportFileName, { bytes: number }>> = {};
    const running = this.isWarmAndReady();
    // A tab link reaches its own tab only, whatever the viewer says.
    const tabId = tab ? Number(tab.slice(tab.indexOf(".") + 1)) || null : ask.tabId;
    let tabs: unknown[] = [];
    if (running) {
      const port = this.requireContainer().getTcpPort(BROWSISH_PORT);
      const fetchCapped = async (path: string, maxBytes: number): Promise<Uint8Array | string> => {
        try {
          const res = await port.fetch(`http://container${path}`, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok || !res.body) {
            await res.body?.cancel();
            return `the browser answered ${res.status}`;
          }
          return (await readCapped(res.body, maxBytes)) ?? `larger than ${maxBytes >> 20} MB`;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };
      const listed = await fetchCapped("/api/tabs", 1 << 20);
      if (typeof listed !== "string") {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(listed)) as { tabs?: unknown };
          tabs = Array.isArray(parsed.tabs) ? parsed.tabs : [];
        } catch {}
        if (tab) {
          tabs = tabs.filter((t) => (t as { tab_id?: unknown })?.tab_id === tabId);
        }
      }
      const tabPath = tabId ? `/api/tabs/${tabId}` : "/api";
      const freeze = parseFreezeId(ask.chromiumFreeze);
      const frozen = freeze ? `${tabPath}/reference-frames/${freeze}` : null;
      // Chromium's side of the moment Report was pressed, when the press froze it; else now.
      const wanted: Array<[ReportFileName, boolean, string[], number]> = [
        [
          "reference.png",
          ask.includeVisuals,
          [...(frozen ? [`${frozen}/reference.png`] : []), `${tabPath}/reference.png`],
          16 << 20,
        ],
        ["chromium.brf", ask.includeVisuals && frozen !== null, frozen ? [frozen] : [], 16 << 20],
        ["page.mhtml", ask.includePage, [`${tabPath}/archive.mhtml`], 32 << 20],
      ];
      for (const [name, want, paths, maxBytes] of wanted) {
        if (!want) continue;
        let got: Uint8Array | string = "not asked for";
        for (const path of paths) {
          got = await fetchCapped(path, maxBytes);
          if (typeof got !== "string") break;
        }
        if (typeof got === "string") {
          missing[name] = got;
          continue;
        }
        await this.env.PROFILE_MIGRATIONS.put(reportFileKey(ask.reportId, name), got, {
          httpMetadata: { contentType: REPORT_FILES[name].contentType },
        });
        files[name] = { bytes: got.byteLength };
      }
    } else {
      if (ask.includeVisuals) missing["reference.png"] = "the browser was not running";
      if (ask.includePage) missing["page.mhtml"] = "the browser was not running";
    }
    let currentImageRef: string | null = null;
    try {
      currentImageRef = this.getCurrentImageRef();
    } catch {}
    return {
      owner: this.getState("owner_sub"),
      browser: {
        running,
        activeImageRef: this.getState("active_image_ref"),
        currentImageRef,
        bootStage: this.bootProgress?.stage ?? null,
        tabs,
        missing,
      },
      files,
    };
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

  /** The boot image (container/browsish-runtime), if this deployment has one. */
  private getBootImageRef(): string | null {
    return this.requireContainer().images?.boot ?? null;
  }

  /**
   * The current full image's runtime version (src/runtime.ts), once the importer has recorded
   * one: this instance boots it with the boot image. Until then null, the instance boots the full
   * image, and the importer is asked for one. The browser counts as on the full image either way
   * (`active_image_ref`): both boot the same files.
   */
  private async currentRuntime(): Promise<RuntimeRecord | null> {
    if (!this.getBootImageRef()) return null;
    const imageRef = this.getCurrentImageRef();
    const cached = parseStoredRecord(this.getState("runtime_record"), imageRef);
    if (cached) return cached;
    const record = await readRuntimeRecord(this.env.PROFILE_MIGRATIONS, imageRef).catch((err) => {
      console.warn("Reading the runtime record failed; booting the full image:", err);
      return null;
    });
    if (record) {
      this.setState("runtime_record", JSON.stringify(record));
      return record;
    }
    this.ctx.waitUntil(
      this.env.BROWSISH.getByName(RUNTIME_IMPORTER_ID)
        .ensureRuntime()
        .then(
          () => {},
          (err) => console.warn("Asking for the runtime's import failed:", err),
        ),
    );
    return null;
  }

  /**
   * The importer's (RUNTIME_IMPORTER_ID's) answer for the current full image's runtime version,
   * whose import it starts (its alarm runs it) when none is recorded or under way.
   */
  async ensureRuntime(): Promise<RuntimeStatus> {
    const imageRef = this.getCurrentImageRef();
    if (!this.getBootImageRef()) throw new Error('Named container image "boot" is not configured');
    const record = await readRuntimeRecord(this.env.PROFILE_MIGRATIONS, imageRef);
    let job = parseStoredJob(this.getState("runtime_import"));
    if (!record && importAction(job, imageRef, Date.now()) === "start") {
      job = { imageRef, state: "importing", startedAt: Date.now(), attempts: 0 };
      const started = job;
      this.ctx.storage.transactionSync(() => {
        this.setState("runtime_importer", "1");
        this.setState("runtime_import", JSON.stringify(started));
      });
      await this.ctx.storage.setAlarm(Date.now());
    }
    return runtimeStatusOf(record, job?.imageRef === imageRef ? job : null);
  }

  /**
   * The importer's alarm: imports the current full image's runtime version, boots it
   * RUNTIME_WARMUP_BOOTS times (the first records the boot evidence later boots prefetch by, and
   * shows that it boots at all) and only then records it, for browsers to boot. A failure is
   * retried a few times; browsers keep booting the full image meanwhile.
   */
  private async importRuntime(): Promise<void> {
    const imageRef = this.getCurrentImageRef();
    const job = parseStoredJob(this.getState("runtime_import"));
    // Asked about another image since: ensureRuntime starts that one afresh.
    if (!job || job.imageRef !== imageRef) return;
    if (await readRuntimeRecord(this.env.PROFILE_MIGRATIONS, imageRef)) {
      this.deleteState("runtime_import");
      return;
    }
    const bootImage = this.getBootImageRef();
    if (!bootImage) throw new Error('Named container image "boot" is not configured');
    this.setState("runtime_import", JSON.stringify({ ...job, state: "importing", startedAt: Date.now() }));
    try {
      const t0 = Date.now();
      const runtime = await this.importRuntimeVersion(imageRef);
      const importMs = Date.now() - t0;
      const warmups: RuntimeWarmup[] = [];
      for (let i = 0; i < RUNTIME_WARMUP_BOOTS; i++) {
        warmups.push(await this.warmUpRuntime(bootImage, runtime));
      }
      await writeRuntimeRecord(this.env.PROFILE_MIGRATIONS, {
        imageRef,
        ...runtime,
        importedAt: Date.now(),
        importMs,
        warmups,
      });
      this.deleteState("runtime_import");
      console.log(
        `Runtime ${runtime.cell}@${runtime.version} of ${imageRef} ready: imported in ${importMs}ms, ` +
          `warm-up boots ${warmups.map((w) => `${w.healthzMs}ms [${w.timing ?? "n/a"}]`).join(", ")}`,
      );
    } catch (err) {
      const attempts = job.attempts + 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Runtime import of ${imageRef} failed (attempt ${attempts}): ${msg}`);
      this.setState(
        "runtime_import",
        JSON.stringify({ ...job, state: "failed", attempts, finishedAt: Date.now(), error: msg.slice(0, 2000) }),
      );
      if (attempts < RUNTIME_IMPORT_ATTEMPTS) {
        await this.ctx.storage.setAlarm(Date.now() + RUNTIME_RETRY_DELAY_MS);
      }
    } finally {
      await this.destroyAndWait("Runtime import done").catch(() => {});
    }
  }

  /**
   * Keeps a cold boot's cladefsd log in R2 (bootDiagnosticsKeys), replacing the last boot's, and
   * the profile's survey the first time: what cladefs fetched for Chrome's start, and why.
   */
  private async keepBootDiagnostics(
    instanceId: string,
    vol: ProfileVolume,
    boot: { at: number; runtime: string },
  ): Promise<void> {
    const keys = bootDiagnosticsKeys(instanceId);
    const bucket = this.env.PROFILE_MIGRATIONS;
    const customMetadata = { bootAt: new Date(boot.at).toISOString(), runtime: boot.runtime };
    try {
      await bucket.put(keys.bootLog, await vol.bootLog(), { customMetadata });
      if (!(await bucket.head(keys.survey))) {
        await bucket.put(keys.survey, await vol.survey(), { customMetadata });
      }
    } catch (err) {
      console.warn(`[${instanceId}] Boot diagnostics not kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Imports `imageRef`'s root filesystem in a container of it; the version, in R2. */
  private async importRuntimeVersion(imageRef: string): Promise<RuntimeVersion> {
    const container = this.requireContainer();
    const bootEnv = profileVolumeBootEnv(this.env, this.nextVolumeToken());
    container.start({
      image: imageRef,
      instance: INSTANCE,
      enableInternet: true,
      entrypoint: ["sleep", "infinity"],
      env: bootEnv,
    });
    try {
      await this.waitForContainerShell();
      return await new RuntimeCommands(container, bootEnv).import();
    } finally {
      await this.destroyAndWait("Runtime imported");
    }
  }

  /** Boots `runtime` as a browser does (on a throwaway profile) and holds it past the window. */
  private async warmUpRuntime(bootImage: string, runtime: RuntimeVersion): Promise<RuntimeWarmup> {
    const container = this.requireContainer();
    const t0 = Date.now();
    container.start({
      image: bootImage,
      instance: INSTANCE,
      enableInternet: true,
      env: { ...profileVolumeBootEnv(this.env, this.nextVolumeToken()), ...runtimeBootEnv(runtime) },
    });
    try {
      await this.waitForHealthz(COLD_BOOT_READY_TIMEOUT_MS);
      const healthzMs = Date.now() - t0;
      const timing = await new RuntimeCommands(container).timing();
      const hold = t0 + RUNTIME_WARMUP_HOLD_MS - Date.now();
      if (hold > 0) await scheduler.wait(hold);
      return { healthzMs, timing };
    } finally {
      await this.destroyAndWait("Runtime warm-up boot done");
    }
  }

  private async ensureAlarmScheduled(overrideDelayMs?: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const interval =
      overrideDelayMs ??
      (this.getState("quota_metered") === "1" ? TRIAL_ALARM_INTERVAL_MS : ALARM_INTERVAL_MS);
    const target = Date.now() + interval;
    if (existing === null || existing > target + 5_000) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private async enforceAndStartOwnerLease(instanceId: string): Promise<void> {
    const ownerSub = this.getState("owner_sub");
    if (!ownerSub) return;
    const res = await this.env.BROWSISH_USERS.getByName(ownerSub).checkAndStartLease(instanceId);
    this.setState("quota_metered", res.quota.tier === "trial" ? "1" : "0");
    if (!res.allowed) {
      throw new QuotaExceededError(res.quota);
    }
  }

  private async endOwnerQuotaLease(instanceId: string): Promise<void> {
    const ownerSub = this.getState("owner_sub");
    if (!ownerSub) return;
    await this.env.BROWSISH_USERS.getByName(ownerSub)
      .endLease(instanceId)
      .catch((err) => console.warn(`[${instanceId}] endLease failed:`, err));
  }

  private async waitForHealthz(timeoutMs = READY_TIMEOUT_MS): Promise<{
    attempts: number;
    timeouts: number;
    maxProbeMs: number;
  }> {
    const container = this.requireContainer();
    const port = container.getTcpPort(BROWSISH_PORT);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let lastError: unknown;
    let attempts = 0;
    let timeouts = 0;
    let maxProbeMs = 0;

    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error("Container exited before becoming ready on port 4747");
      }
      const { probeTimeoutMs, retryIntervalMs } = healthzProbeSchedule(Date.now() - startedAt);
      const probeStart = Date.now();
      attempts += 1;
      try {
        const res = await port.fetch("http://container/healthz", {
          signal: AbortSignal.timeout(probeTimeoutMs),
        });
        await res.body?.cancel();
        const probeMs = Date.now() - probeStart;
        if (probeMs > maxProbeMs) maxProbeMs = probeMs;
        if (res.ok) {
          return { attempts, timeouts, maxProbeMs };
        }
        lastError = new Error(`Health check returned ${res.status}`);
      } catch (err) {
        const probeMs = Date.now() - probeStart;
        if (probeMs > maxProbeMs) maxProbeMs = probeMs;
        const name = err instanceof Error ? err.name : "";
        if (name === "TimeoutError" || name === "AbortError" || probeMs >= probeTimeoutMs - 10) {
          timeouts += 1;
        }
        lastError = err;
      }
      const probeElapsedMs = Date.now() - probeStart;
      const waitMs = Math.max(0, retryIntervalMs - probeElapsedMs);
      if (waitMs > 0) {
        await scheduler.wait(waitMs);
      }
    }

    throw new Error("Timed out waiting for browsish on port 4747", {
      cause: lastError,
    });
  }

  /** Waits until the container runs commands (and `ready` says it is, when given). */
  private async waitForContainerShell(ready?: () => Promise<boolean>): Promise<void> {
    const container = this.requireContainer();
    const deadline = Date.now() + 120_000;
    let lastError: unknown;

    while (Date.now() < deadline) {
      if (!container.running) {
        throw new Error("Migration container exited before shell became ready");
      }
      try {
        if (ready) {
          if (await ready()) return;
          lastError = new Error("container not ready yet");
        } else {
          const proc = await container.exec(["true"]);
          const code = await proc.exitCode;
          if (code === 0) {
            return;
          }
          lastError = new Error(`exec true exited with ${code}`);
        }
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(250);
    }

    throw new Error("Timed out waiting for migration container shell", {
      cause: lastError,
    });
  }

  private async execCtl(
    args: string[],
    stdinText?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const container = this.requireContainer();
    const proc = await container.exec(["/usr/local/bin/browsish-ctl", ...args], {
      ...(stdinText !== undefined ? { stdin: "pipe" as const } : {}),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (stdinText !== undefined && proc.stdin) {
      const writer = proc.stdin.getWriter();
      await writer.write(new TextEncoder().encode(stdinText));
      await writer.close();
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
      proc.exitCode,
    ]);
    return { exitCode, stdout, stderr };
  }

  private async getTailscaleStatus(): Promise<TailscaleSummary> {
    const res = await this.execCtl(["ts-status"]);
    let summary = parseTailscaleCtlStatus(res.stdout);
    const healthy = isTailscaleSessionHealthy(summary);
    // Enable Chrome routing once a healthy session finishes login, and bypass Chrome
    // immediately if a previously routed session has gone unhealthy/offline.
    if (
      (healthy && (!summary.proxyEnabled || !summary.chromeProxied)) ||
      (!healthy && summary.chromeProxied)
    ) {
      const synced = await this.execCtl(["ts-sync-proxy"]);
      if (synced.exitCode === 0 && synced.stdout.trim()) {
        summary = parseTailscaleCtlStatus(synced.stdout);
      }
    }
    return summary;
  }

  private async getTailscaleEgressIp(): Promise<string | null> {
    const res = await this.execCtl(["ts-ip"]);
    const ip = res.stdout.trim().split(/\s+/)[0] ?? "";
    return ip && /^[0-9a-fA-F:.]{3,64}$/.test(ip) ? ip : null;
  }

  private async getIspEgressStatus(): Promise<WireGuardCtlStatus> {
    const res = await this.execCtl(["wg-status"]);
    return parseWireGuardCtlStatus(res.stdout);
  }

  private getOrCreateWgKeypair(): WireGuardKeypair {
    const existingPriv = this.getState("wg_client_privkey");
    if (existingPriv && isValidWgKey(existingPriv)) {
      const existingPub = this.getState("wg_client_pubkey");
      try {
        const derivedPub = deriveWireGuardPublicKey(existingPriv);
        if (existingPub !== derivedPub) {
          this.setState("wg_client_pubkey", derivedPub);
        }
        return { privateKey: existingPriv, publicKey: derivedPub };
      } catch {
        // Regenerate if persisted key is corrupt.
      }
    }
    const fresh = generateWireGuardKeypair();
    this.setState("wg_client_privkey", fresh.privateKey);
    this.setState("wg_client_pubkey", fresh.publicKey);
    return fresh;
  }

  private async releaseActiveIspHubLease(
    instanceId: string,
    keepHubId?: string | null,
  ): Promise<void> {
    const activeHubId = this.getState("wg_active_hub_id");
    if (!activeHubId || (keepHubId && activeHubId === keepHubId)) {
      return;
    }
    this.deleteState("wg_active_hub_id");
    const pool = parseIspEgressPool(this.env.ISP_EGRESS_POOL);
    const hub = pool.peers.find((p) => p.kind === "hub" && p.id === activeHubId);
    if (hub && hub.kind === "hub") {
      await releaseIspHubLease(hub, instanceId);
    }
  }

  private async resolveIspPeerForBootOrSync(
    instanceId: string,
    peer: IspEgressPeer,
  ): Promise<IspEgressStaticPeer> {
    const resolved = await resolveIspPeerForContainer(peer, {
      clientId: instanceId,
      getOrCreateKeypair: () => this.getOrCreateWgKeypair(),
    });
    if (peer.kind === "hub") {
      this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, peer.id));
      this.setState("wg_active_hub_id", peer.id);
    } else {
      this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, null));
    }
    return resolved;
  }

  private async applyIspEgressConfig(
    instanceId: string,
    userKey: string,
    mode: string,
  ): Promise<{
    ok: boolean;
    status: WireGuardCtlStatus;
    selectedPeer: ReturnType<typeof toPublicIspPeer> | null;
    egressIp: string | null;
    error?: string;
  }> {
    this.setState("isp_egress_mode", mode);
    const pool = parseIspEgressPool(this.env.ISP_EGRESS_POOL);
    const peer = selectIspPeerForUser(pool, userKey || instanceId, mode);
    return await this.exclusive(async () => {
      const container = this.requireContainer();
      if (!container.running) {
        if (!peer) {
          this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, null));
        }
        return {
          ok: true,
          status: parseWireGuardCtlStatus(""),
          selectedPeer: peer ? toPublicIspPeer(peer) : null,
          egressIp: null,
        };
      }
      if (!peer) {
        const res = await this.execCtl(["wg-down"]);
        this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, null));
        const status = parseWireGuardCtlStatus(res.stdout);
        const egressIp = await this.getTailscaleEgressIp().catch(() => null);
        return { ok: true, status, selectedPeer: null, egressIp };
      }
      let concretePeer: IspEgressStaticPeer;
      try {
        concretePeer = await this.resolveIspPeerForBootOrSync(instanceId, peer);
      } catch (err) {
        const currentRes = await this.execCtl(["wg-status"]).catch(() => ({ stdout: "" }));
        return {
          ok: false,
          status: parseWireGuardCtlStatus(currentRes.stdout),
          selectedPeer: toPublicIspPeer(peer),
          egressIp: null,
          error: err instanceof Error ? err.message : "Failed to provision ISP WireGuard lease",
        };
      }
      const res = await this.execCtl(["wg-up"], `${serializePeerForContainer(concretePeer)}\n`);
      const status = parseWireGuardCtlStatus(res.stdout);
      if (res.exitCode !== 0) {
        return {
          ok: false,
          status,
          selectedPeer: toPublicIspPeer(peer),
          egressIp: null,
          error: res.stderr.trim() || "Failed to connect built-in ISP WireGuard egress",
        };
      }
      const egressIp = await this.getTailscaleEgressIp().catch(() => null);
      return { ok: true, status, selectedPeer: toPublicIspPeer(peer), egressIp };
    });
  }

  private async ensureMcpBridgeRunning(): Promise<void> {
    const container = this.requireContainer();
    const port = container.getTcpPort(BROWSISH_MCP_PORT);
    try {
      const quick = await port.fetch("http://container/healthz", {
        signal: AbortSignal.timeout(1500),
      });
      await quick.body?.cancel();
      if (quick.ok) {
        return;
      }
    } catch {
      // Not started yet; start below.
    }

    if (this.mcpStartingPromise) {
      await this.mcpStartingPromise;
      return;
    }

    const startTask = (async () => {
      const res = await this.execCtl(["mcp-ensure"]);
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || `browsish-ctl mcp-ensure exited with code ${res.exitCode}`,
        );
      }
      const deadline = Date.now() + 10_000;
      let lastErr: unknown = null;
      while (Date.now() < deadline) {
        try {
          const health = await port.fetch("http://container/healthz", {
            signal: AbortSignal.timeout(1500),
          });
          await health.body?.cancel();
          if (health.ok) return;
          lastErr = new Error(`MCP bridge health returned ${health.status}`);
        } catch (err) {
          lastErr = err;
        }
        await scheduler.wait(150);
      }
      throw new Error("Timed out waiting for Playwright MCP bridge on port 4748", {
        cause: lastErr,
      });
    })().finally(() => {
      if (this.mcpStartingPromise === startTask) {
        this.mcpStartingPromise = null;
      }
    });

    this.mcpStartingPromise = startTask;
    await startTask;
  }

  async needsLoopinAuth(userSub: string): Promise<boolean> {
    if (!this.loopinAuth) return true;
    if (this.loopinAuth.user.sub !== userSub) return true;
    return this.loopinAuth.expiresAt - Date.now() <= LOOPIN_AUTH_REFRESH_MARGIN_MS;
  }

  async setLoopinAuth(auth: LoopinDelegatedAuth | null): Promise<{ pushed: boolean }> {
    this.loopinAuth = auth;
    this.loopinAuthPushedToken = null;
    const container = this.ctx.container;
    if (!container?.running || !this.getState("active_image_ref") || this.getState("volume_stopping") === "1") {
      return { pushed: false };
    }
    if (!auth) {
      try {
        const res = await container.getTcpPort(BROWSISH_MCP_PORT).fetch("http://container/loopin-auth", {
          method: "DELETE",
          signal: AbortSignal.timeout(1500),
        });
        await res.body?.cancel();
      } catch {
        // Bridge may not be running; nothing to clear.
      }
      return { pushed: false };
    }
    const pushed = await this.pushLoopinAuthToContainer().catch(() => false);
    return { pushed };
  }

  private scheduleLoopinAuthPush(): void {
    if (
      this.loopinAuth &&
      this.loopinAuth.expiresAt > Date.now() + 5_000 &&
      this.loopinAuthPushedToken !== this.loopinAuth.accessToken
    ) {
      this.ctx.waitUntil(this.pushLoopinAuthToContainer().catch(() => {}));
    }
  }

  private async pushLoopinAuthToContainer(): Promise<boolean> {
    const auth = this.loopinAuth;
    if (!auth || auth.expiresAt <= Date.now() + 5_000) return false;
    const container = this.ctx.container;
    if (!container?.running) return false;
    await this.ensureMcpBridgeRunning();
    const res = await container.getTcpPort(BROWSISH_MCP_PORT).fetch("http://container/loopin-auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(auth),
      signal: AbortSignal.timeout(3000),
    });
    await res.body?.cancel();
    if (res.ok) {
      this.loopinAuthPushedToken = auth.accessToken;
      return true;
    }
    return false;
  }

  /**
   * The browser's activity for idle_policy.ts: the container's clocks merged with the Worker's
   * own (what happened through it), the newer of each kept.
   */
  private readActivity(activity: ContainerActivity | null): ActivityReading {
    const storedActivity = Number(this.getState("last_activity_ms") ?? "0");
    const lastActivityMs = Math.max(storedActivity, activity?.last_activity_ms ?? 0);
    if (lastActivityMs > storedActivity) {
      this.setState("last_activity_ms", String(lastActivityMs));
    }
    const storedInput = Number(this.getState("last_input_ms") ?? "0");
    const containerInput = activity?.last_input_ms;
    const lastInputMs =
      typeof containerInput === "number" ? Math.max(storedInput, containerInput) : null;
    if (lastInputMs !== null && lastInputMs > storedInput) {
      this.setState("last_input_ms", String(lastInputMs));
    }
    return { activeClients: activity?.active_clients ?? 0, lastActivityMs, lastInputMs };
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
    this.loopinAuthPushedToken = null;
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
      await this.endOwnerQuotaLease(instanceId);
      return this.getEffectiveStoredSnapshot();
    }

    const volumeCell = this.getVolumeCell();
    if (volumeCell) {
      try {
        return await this.stopVolumeContainer(volumeCell, reason);
      } finally {
        if (!this.requireContainer().running) {
          this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, null));
          await this.endOwnerQuotaLease(instanceId);
        }
      }
    }

    await this.destroyAndWait(`Stopped container without volume (${reason})`);
    this.deleteState("active_image_ref");
    this.ctx.waitUntil(this.releaseActiveIspHubLease(instanceId, null));
    await this.endOwnerQuotaLease(instanceId);
    return null;
  }

  /**
   * Stops a container whose /data is the profile volume: Chrome quiesced, the volume unmounted with
   * every commit in R2, then the container destroyed. `volume_stopping` is recorded before Chrome
   * is touched and cleared only once the container is gone or Chrome serves again on the mounted
   * volume: until then a wake (ensureRunning) or the alarm finishes the stop rather than serving a
   * quiesced browser. Every step may run again: quiesce stops what is running, detach takes up a
   * failed upload. Chrome is resumed only on the mounted volume: on an unmounted /data it would
   * start an empty profile on the image's disk.
   */
  private async stopVolumeContainer(cell: string, reason: string): Promise<SnapshotRecord> {
    const container = this.requireContainer();
    this.setState("volume_stopping", "1");
    const volume = new ProfileVolume(container);
    let usedBytes: number | null;
    try {
      await this.execCtlOrThrow(["quiesce"]);
      usedBytes = await volume.detach();
    } catch (err) {
      if ((await volume.attached().catch(() => false)) && (await this.resumeChrome())) {
        this.deleteState("volume_stopping");
      }
      throw new Error("Refusing to destroy container: profile volume did not reach R2", {
        cause: err,
      });
    }
    this.recordVolumeCheckpoint(usedBytes);
    await this.destroyAndWait(`Stopped after ${reason} profile volume upload`);
    this.deleteState("volume_stopping");
    this.deleteState("active_image_ref");
    return this.volumeSnapshotRecord(cell);
  }

  private async execCtlOrThrow(args: string[]): Promise<void> {
    const res = await this.execCtl(args);
    if (res.exitCode !== 0) {
      throw new Error(`browsish-ctl ${args[0]} exited ${res.exitCode}: ${res.stderr.trim().slice(-300)}`);
    }
  }

  /** Lets the entrypoint start Chrome again after a quiesce; whether it took. */
  private async resumeChrome(): Promise<boolean> {
    try {
      return (await this.execCtl(["resume"])).exitCode === 0;
    } catch {
      return false;
    }
  }

  private async takeLiveSnapshot(
    _instanceId: string,
    _reason: string,
  ): Promise<SnapshotRecord> {
    const container = this.requireContainer();
    if (!container.running) {
      throw new Error("Container is not running");
    }
    const volumeCell = this.getVolumeCell();
    if (!volumeCell) {
      throw new Error("Profile volume is not attached");
    }
    this.recordVolumeCheckpoint(await new ProfileVolume(container).sync());
    return this.volumeSnapshotRecord(volumeCell);
  }

  private async readTailscaleFailureReason(): Promise<string> {
    try {
      const container = this.requireContainer();
      if (!container.running) return "";
      const proc = await container.exec(
        [
          "sh",
          "-c",
          "cat /run/tailscale/tailscale-up.log /run/tailscale/tailscale-set.log 2>/dev/null | tail -c 800",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout] = await Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
        proc.exitCode,
      ]);
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-3)
        .join(" | ");
    } catch {
      return "";
    }
  }

  private async applyAccountTailscaleIfNeeded(
    instanceId: string,
    accountTs: { version: number; authKey: string; exitNode: string } | null | undefined,
    options?: { force?: boolean },
  ): Promise<TailscaleSummary | null> {
    if (!accountTs || accountTs.version <= 0) {
      return null;
    }
    const container = this.requireContainer();
    if (!container.running) {
      return null;
    }
    const force = Boolean(options?.force);
    const syncedVersion = Number(this.getState("ts_synced_version") ?? "0");
    if (!force && syncedVersion === accountTs.version) {
      return null;
    }
    return await this.exclusive(async () => {
      if (!container.running) return null;
      const latestSynced = Number(this.getState("ts_synced_version") ?? "0");
      if (!force && latestSynced === accountTs.version) return null;
      const hostname = sanitizeTailscaleHostname(instanceId);
      if (accountTs.authKey) {
        const res = await this.execCtl(
          ["ts-apply", hostname, accountTs.exitNode],
          `${accountTs.authKey}\n`,
        );
        if (res.exitCode !== 0) {
          const detail = res.stderr.trim() || (await this.readTailscaleFailureReason());
          throw new Error(detail || "Failed to apply account Tailscale settings");
        }
        this.setState("ts_synced_version", String(accountTs.version));
        return parseTailscaleCtlStatus(res.stdout);
      } else {
        const res = await this.execCtl(["ts-disconnect"]);
        this.setState("ts_synced_version", String(accountTs.version));
        return parseTailscaleCtlStatus(res.stdout);
      }
    });
  }

  private async ensureRunning(
    instanceId: string,
    startUrl: string | null = null,
    publicOrigin: string | null = null,
    accountTs?: { version: number; authKey: string; exitNode: string } | null,
  ): Promise<void> {
    // Every caller wakes the browser on purpose: what a page sends on its own stops at the
    // asleep gate in fetchInner while it sleeps.
    this.deleteState("asleep_until_woken");
    const container = this.requireContainer();
    const currentImage = this.getCurrentImageRef();

    if (
      this.exclusiveDepth === 0 &&
      !this.startingPromise &&
      container.running &&
      this.getState("active_image_ref") === currentImage &&
      this.getState("volume_stopping") !== "1"
    ) {
      if (this.getState("quota_metered") === "1") {
        await this.enforceAndStartOwnerLease(instanceId);
      }
      return;
    }

    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }

    // Check trial quota BEFORE starting a container.
    await this.enforceAndStartOwnerLease(instanceId);

    this.bootProgress = {
      stage: "starting",
      detail: "Starting cloud container…",
      startedAt: Date.now(),
      error: null,
    };

    const startTask = this.exclusive(async () => {
      try {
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
        if (accountTs && accountTs.authKey) {
          envMap.BROWSISH_TS_AUTHKEY = accountTs.authKey;
          envMap.BROWSISH_TS_HOSTNAME = sanitizeTailscaleHostname(instanceId);
          if (accountTs.exitNode) {
            envMap.BROWSISH_TS_EXIT_NODE = accountTs.exitNode;
          }
        }
        const ispPool = parseIspEgressPool(this.env.ISP_EGRESS_POOL);
        if (ispPool.peers.length > 0) {
          const ispUserKey = this.getState("owner_sub") || instanceId;
          const ispMode = this.getState("isp_egress_mode") || ISP_EGRESS_MODE_AUTO;
          const ispPeer = selectIspPeerForUser(ispPool, ispUserKey, ispMode);
          if (ispPeer) {
            try {
              const concretePeer = await this.resolveIspPeerForBootOrSync(instanceId, ispPeer);
              envMap.BROWSISH_WG_CONFIG = serializePeerForContainer(concretePeer);
            } catch (err) {
              console.warn(`[${instanceId}] ISP WireGuard hub lease failed (booting direct):`, err);
            }
          }
        }
        const containerEnv = Object.keys(envMap).length > 0 ? envMap : undefined;

        // A stop whose volume upload failed left Chrome quiesced: finish it, then boot afresh.
        if (container.running && this.getState("volume_stopping") === "1") {
          this.setBootProgress("profile", "Finishing previous profile save…");
          await this.quiesceAndSnapshotAndDestroy(instanceId, "pending");
        }

        if (container.running && activeImage === targetImage) {
          this.setBootProgress("launching", "Checking Chromium health…");
          await this.waitForHealthz();
          this.setBootProgress("ready", "Browser ready!");
        this.scheduleLoopinAuthPush();
          return;
        }

        // If running an older image and idle, flush `/data` to R2 and stop so the
        // unified boot path below starts straight onto the latest image.
        if (container.running && activeImage && activeImage !== targetImage) {
          const activity = await this.queryActivity();
          if (!activity || activity.active_clients === 0) {
            this.setBootProgress("profile", "Saving profile before upgrading image…");
            await this.quiesceAndSnapshotAndDestroy(instanceId, "pre-upgrade");
          } else {
            this.setBootProgress("launching", "Connecting to running browser…");
            await this.waitForHealthz();
            this.setBootProgress("ready", "Browser ready!");
        this.scheduleLoopinAuthPush();
            return;
          }
        } else if (container.running && !activeImage) {
          if (this.getVolumeCell()) {
            // Its volume may hold commits R2 has not: upload them before letting it go.
            this.setBootProgress("profile", "Saving profile volume before restart…");
            await this.quiesceAndSnapshotAndDestroy(instanceId, "reset");
          } else {
            await this.destroyAndWait("Resetting container with unknown image state");
          }
        }

        if (!container.running) {
          // No container left to finish a pending stop in: what it had not uploaded is gone.
          this.deleteState("volume_stopping");
          // A start cut short must not look like a running browser to the fast path: the image is
          // recorded again once this boot passes its health check.
          this.deleteState("active_image_ref");
          let freshProfile = false;
          // The image's runtime version, once imported, booted by the small boot image; a boot of
          // it that fails is retried on the full image, which always boots.
          const runtime = await this.currentRuntime();
          const bootImage = this.getBootImageRef();
          let tryRuntime = true;

          const startOnLatestImage = async () => {
            for (let attempt = 0; attempt < 3; attempt++) {
              const rt = tryRuntime && bootImage ? runtime : null;
              const runtimeNote = async () =>
                rt ? `cladefs [${(await new RuntimeCommands(container).timing()) ?? "n/a"}]` : "image";
              const existingCell = this.getVolumeCell();
              const directAttach = Boolean(
                existingCell && this.getState("volume_needs_format") !== "1",
              );
              // Every start is a placement of its own: one that got as far as taking the cell must
              // not share its token with the next.
              const volumeEnv = profileVolumeBootEnv(
                this.env,
                this.nextVolumeToken(),
                directAttach ? existingCell! : undefined,
              );
              const bootEnv: Record<string, string> = {
                ...(containerEnv ?? {}),
                ...volumeEnv,
                ...(directAttach ? {} : { BROWSISH_WAIT_FOR_MIGRATION: "1" }),
              };
              try {
                const tStart = Date.now();
                this.setBootProgress(
                  "starting",
                  directAttach
                    ? "Booting cloud container & mounting saved profile…"
                    : "Booting cloud container…",
                );
                container.start({
                  image: rt ? bootImage! : targetImage,
                  instance: INSTANCE,
                  enableInternet: true,
                  env: rt ? { ...bootEnv, ...runtimeBootEnv(rt) } : bootEnv,
                });
                await container.setInactivityTimeout(CONTAINER_SAFETY_INACTIVITY_MS);
                if (directAttach) {
                  // The runtime boots in seconds or not at all: fall back on the image sooner.
                  const healthz = await this.waitForHealthz(
                    rt ? READY_TIMEOUT_MS : COLD_BOOT_READY_TIMEOUT_MS,
                  );
                  const tReady = Date.now();
                  const totalMs = tReady - tStart;
                  freshProfile = false;
                  const vol = new ProfileVolume(container);
                  this.ctx.waitUntil(
                    (async () => {
                      const tExecStart = Date.now();
                      const bootTiming = await vol.readBootTiming();
                      const runtimeBoot = await runtimeNote();
                      const tExecMid = (tExecStart + Date.now()) / 2;
                      const breakdown = bootTiming
                        ? computeDirectBootBreakdown({
                            totalMs,
                            timing: bootTiming,
                            execDelayMs: Math.max(0, tExecMid - tReady),
                          })
                        : null;
                      const phases = breakdown
                        ? `vm=${breakdown.vmBootMs}ms, attach=${breakdown.attachMs}ms [${bootTiming!.summary}], launch=${breakdown.launchMs}ms [${formatLaunchIo(bootTiming!.launchIo)}]`
                        : `attach=[${bootTiming?.summary ?? "n/a"}]`;
                      console.log(
                        `[${instanceId}] Cold boot ready in ${totalMs}ms ` +
                          `(direct_attach=true, runtime=${runtimeBoot}, profile=${(Number(this.getState("volume_size_bytes") ?? "0") / 1e6).toFixed(0)}MB, ${phases}, healthz=[probes=${healthz.attempts} timeouts=${healthz.timeouts} max=${healthz.maxProbeMs}ms], fresh=false)`,
                      );
                      await scheduler.wait(Math.max(0, tReady + BOOT_DIAGNOSTICS_DELAY_MS - Date.now()));
                      await this.keepBootDiagnostics(instanceId, vol, { at: tReady, runtime: runtimeBoot });
                    })(),
                  );
                  return;
                }
                await this.waitForContainerShell(
                  rt ? () => new RuntimeCommands(container).ready() : undefined,
                );
                const tShell = Date.now();
                this.setBootProgress("profile", "Mounting saved profile volume…");
                const attached = await this.attachProfileVolume(volumeEnv);
                freshProfile = attached.freshProfile;
                const tAttach = Date.now();
                this.setBootProgress("launching", "Starting Chromium and vector renderer…");
                const healthz = await this.waitForHealthz();
                const tReady = Date.now();
                console.log(
                  `[${instanceId}] Cold boot ready in ${tReady - tStart}ms ` +
                    `(runtime=${await runtimeNote()}, shell=${tShell - tStart}ms, attach=${tAttach - tShell}ms [${attached.timing}], launch=${tReady - tAttach}ms, healthz=[probes=${healthz.attempts} timeouts=${healthz.timeouts} max=${healthz.maxProbeMs}ms], fresh=${freshProfile})`,
                );
                return;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(
                  `[${instanceId}] startOnLatestImage attempt ${attempt} failed (running=${container.running}): ${msg}`,
                );
                if (container.running) {
                  await this.destroyAndWait("Failed container startup").catch(() => {});
                }
                if (rt) {
                  console.error(`[${instanceId}] Runtime ${rt.cell}@${rt.version} did not boot; retrying on the full image`);
                  tryRuntime = false;
                  this.setBootProgress("starting", "Retrying container startup…");
                  continue;
                }
                if (attempt < 2 && msg.includes("not been started")) {
                  this.setBootProgress("starting", "Retrying container startup…");
                  await scheduler.wait(500 * (attempt + 1));
                  continue;
                }
                throw err;
              }
            }
          };

          await startOnLatestImage();

          this.setState("active_image_ref", targetImage);
          this.recordInput();
          this.setState("last_checkpoint_ms", String(Date.now()));
          // A new profile booted with the account's Tailscale settings (boot env); an existing one
          // keeps its own until applyAccountTailscaleIfNeeded brings it up to date.
          if (freshProfile && accountTs && accountTs.version > 0) {
            this.setState("ts_synced_version", String(accountTs.version));
          }
          await this.ensureAlarmScheduled();
        }
        this.setBootProgress("ready", "Browser ready!");
        this.scheduleLoopinAuthPush();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setBootProgress("starting", "Startup failed", msg);
        throw err;
      }
    });

    const trackedStart = startTask.finally(() => {
      if (this.startingPromise === trackedStart) {
        this.startingPromise = null;
      }
    });
    this.startingPromise = trackedStart;

    await trackedStart;
  }

  /**
   * Proxies a client WebSocket to the container, passing each client→server binary frame
   * through `filter` (null drops it) and text frames only when `filter.text` is set.
   * Server→client frames pass through as-is.
   */
  private async proxyWebSocket(
    forwarded: Request,
    filter: ClientFrameFilter,
    trackRwViewport = false,
    ownerSession: {
      viewerId: string | null;
      viewerSub: string | null;
      mode: SessionJoinMode;
    } | null = null,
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

    let ownerSessionId: number | null = null;
    if (ownerSession) {
      const admitted = this.ownerSessions.admit({
        viewerId: ownerSession.viewerId,
        viewerSub: ownerSession.viewerSub,
        mode: ownerSession.mode,
        handle: { server, upstream },
      });
      if (!admitted.admitted) {
        try {
          upstream.accept();
          upstream.close(1000, "session conflict");
        } catch {
          // ignore
        }
        server.accept();
        server.close(WS_CLOSE_SESSION_CONFLICT, admitted.conflict.reason);
        return new Response(null, { status: 101, webSocket: client });
      }
      ownerSessionId = admitted.id;
      for (const prev of admitted.takenOver) {
        this.clientSockets.delete(prev.server);
        try {
          prev.server.close(WS_CLOSE_SESSION_TAKEN_OVER, WS_CLOSE_SESSION_TAKEN_OVER_REASON);
        } catch {
          // already closed
        }
        try {
          prev.upstream.close(1000, "session taken over");
        } catch {
          // already closed
        }
      }
      for (const prev of admitted.replaced) {
        this.clientSockets.delete(prev.server);
        try {
          prev.server.close(1000, "replaced");
        } catch {
          // already closed
        }
        try {
          prev.upstream.close(1000, "replaced");
        } catch {
          // already closed
        }
      }
    }

    this.clientSockets.add(server);
    const rwClientId = trackRwViewport ? this.rwViewports.register(upstream) : null;
    let rwReleased = false;

    const restoreViewport = (target: { vp: { w: number; h: number; dpr: number }; handle: WebSocket } | null) => {
      if (!target) return;
      try {
        target.handle.send(encodeViewportResizeFrame(target.vp));
      } catch {
        // remaining viewer already closed
      }
    };

    const releaseRwClient = () => {
      this.clientSockets.delete(server);
      if (ownerSessionId !== null) {
        this.ownerSessions.unregister(ownerSessionId);
        ownerSessionId = null;
      }
      if (rwClientId === null || rwReleased) return;
      rwReleased = true;
      restoreViewport(this.rwViewports.unregister(rwClientId));
    };

    upstream.addEventListener("message", (event) => {
      try {
        server.send(event.data);
      } catch {
        // client already closed
      }
    });

    upstream.addEventListener("close", (event) => {
      releaseRwClient();
      try {
        server.close(event.code || 1000, event.reason || "");
      } catch {
        // ignore
      }
    });

    upstream.addEventListener("error", () => {
      releaseRwClient();
      try {
        server.close(1011, "upstream error");
      } catch {
        // ignore
      }
    });

    // Client frames must reach the container in order, but Blob payloads decode
    // asynchronously, so each frame waits for the one before it.
    let clientFrames: Promise<void> = Promise.resolve();
    server.addEventListener("message", (event) => {
      const data = event.data;
      clientFrames = clientFrames.then(async () => {
        const bytes = await frameBytes(data);
        const out = bytes ? filter(bytes) : filter.text && typeof data === "string" ? data : null;
        if (out === null) {
          return;
        }
        if (rwClientId !== null && !rwReleased && out instanceof Uint8Array) {
          const vp = parseViewportFrame(out);
          if (vp) {
            const outcome = this.rwViewports.recordViewport(rwClientId, vp);
            if (outcome.selfNestedLoop) {
              rwReleased = true;
              restoreViewport(outcome.restoreTarget);
              try {
                server.close(WS_CLOSE_SELF_NESTED, WS_CLOSE_SELF_NESTED_REASON);
              } catch {
                // ignore
              }
              try {
                upstream.close(WS_CLOSE_SELF_NESTED, WS_CLOSE_SELF_NESTED_REASON);
              } catch {
                // ignore
              }
              return;
            }
            if (ownerSessionId !== null) {
              this.ownerSessions.updateViewport(ownerSessionId, vp);
            }
            // Track the shared envelope viewport state for cross-device resize suggestions.
            this.recordViewportState(this.rwViewports.envelopeViewport() ?? vp, out[3] === 0x81);
          }
        }
        try {
          upstream.send(out);
        } catch (err) {
          console.error("WS upstream.send failed:", err);
        }
      });
    });

    server.addEventListener("close", (event) => {
      releaseRwClient();
      try {
        upstream.close(event.code || 1000, event.reason || "");
      } catch {
        // ignore
      }
    });

    server.addEventListener("error", () => {
      releaseRwClient();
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

  /**
   * Tells every connected client the browser is going to sleep, so viewers show that and wait
   * for a click to wake it instead of reconnecting (which would wake it straight away).
   */
  private closeClientsAsleep(): void {
    for (const socket of this.clientSockets) {
      try {
        socket.close(WS_CLOSE_ASLEEP, WS_CLOSE_ASLEEP_REASON);
      } catch {
        // already closed
      }
    }
    this.clientSockets.clear();
  }

  /**
   * The desktop app's exit-node tunnel and device bridge serve a running browser; they never
   * start one (a viewer does) nor keep one awake. While the browser sleeps they get this, and
   * retry once a viewer has woken it.
   */
  private desktopAccessoryAsleepResponse(): Response | null {
    if (this.isWarmAndReady()) return null;
    return Response.json(
      { error: "asleep", message: "The browser is asleep; open it to wake it." },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } },
    );
  }

  /**
   * Transparently proxies the desktop app's local exit-node WebSocket tunnel to
   * `browsish-exitd` on container port 4749 (read-write links only).
   */
  private async proxyExitNodeWebSocket(forwarded: Request): Promise<Response> {
    let upstreamRes: Response;
    try {
      upstreamRes = await this.requireContainer()
        .getTcpPort(BROWSISH_EXIT_NODE_PORT)
        .fetch(forwarded);
    } catch (err) {
      return Response.json(
        {
          error: "Desktop exit-node daemon is not reachable in this browser container",
          detail: err instanceof Error ? err.message : String(err),
        },
        { status: 503 },
      );
    }

    const upstream = upstreamRes.webSocket;
    if (!upstream) {
      return upstreamRes;
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const safeCloseCode = (code: number): number =>
      code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

    upstream.addEventListener("message", (event) => {
      try {
        server.send(event.data);
      } catch {
        // client already closed
      }
    });
    upstream.addEventListener("close", (event) => {
      try {
        server.close(safeCloseCode(event.code), event.reason || "");
      } catch {
        // ignore
      }
    });
    upstream.addEventListener("error", () => {
      try {
        server.close(1000, "upstream exit-node error");
      } catch {
        // ignore
      }
    });

    server.addEventListener("message", (event) => {
      try {
        upstream.send(event.data);
      } catch {
        // upstream already closed
      }
    });
    server.addEventListener("close", (event) => {
      try {
        upstream.close(safeCloseCode(event.code), event.reason || "");
      } catch {
        // ignore
      }
    });
    server.addEventListener("error", () => {
      try {
        upstream.close(1000, "client exit-node error");
      } catch {
        // ignore
      }
    });

    upstream.accept();
    server.accept();

    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    if (this.getState("runtime_importer") === "1") {
      await this.exclusive(() => this.importRuntime());
      return;
    }
    await this.exclusive(async () => {
      const container = this.requireContainer();
      const instanceId = this.getState("instance_id") ?? "default";
      if (!container.running) {
        this.deleteState("active_image_ref");
        await this.endOwnerQuotaLease(instanceId);
        return;
      }

      if (this.getState("volume_stopping") === "1") {
        try {
          await this.quiesceAndSnapshotAndDestroy(instanceId, "pending");
        } catch (err) {
          console.warn(`[${instanceId}] Pending profile volume stop failed; retrying next alarm:`, err);
          await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
        }
        return;
      }
      const now = Date.now();

      // Meter browser runtime for trial accounts and shut down cleanly when 10-minute cap is reached.
      let nextAlarmDelayMs = ALARM_INTERVAL_MS;
      const ownerSub = this.getState("owner_sub");
      if (ownerSub) {
        const beat = await this.env.BROWSISH_USERS.getByName(ownerSub)
          .heartbeatLease(instanceId, now)
          .catch(() => null);
        if (beat) {
          this.setState("quota_metered", beat.quota.tier === "trial" ? "1" : "0");
          if (!beat.allowed) {
            console.log(
              `[${instanceId}] Trial quota exhausted (${beat.quota.usedMs}ms / ${beat.quota.limitMs}ms); shutting down`,
            );
            await this.quiesceAndSnapshotAndDestroy(instanceId, "quota-exceeded");
            return;
          }
          if (beat.quota.tier === "trial" && beat.quota.remainingMs !== null) {
            nextAlarmDelayMs = Math.min(
              TRIAL_ALARM_INTERVAL_MS,
              Math.max(1_000, beat.quota.remainingMs + 1_000),
            );
          }
        }
      }
      const reading = this.readActivity(await this.queryActivity());
      const verdict = idleVerdict(now, reading);
      if (verdict.sleep) {
        const quietS = Math.round(verdict.quietMs / 1000);
        if (verdict.rule === "idle") {
          console.log(
            `[${instanceId}] Idle for ${quietS}s with 0 clients; snapshotting and shutting down`,
          );
          await this.quiesceAndSnapshotAndDestroy(instanceId, verdict.rule);
        } else {
          console.log(
            `[${instanceId}] No input for ${quietS}s with ${reading.activeClients} client(s) connected; putting to sleep`,
          );
          await this.sleepUntilWoken(instanceId, verdict.rule);
        }
        return;
      }

      await container
        .setInactivityTimeout(CONTAINER_SAFETY_INACTIVITY_MS)
        .catch((err) => console.warn("Failed to refresh inactivity timeout:", err));

      const lastCheckpointMs = Number(this.getState("last_checkpoint_ms") ?? "0");
      // A volume's checkpoint uploads only what changed since the last one: take it every alarm.
      if (now - lastCheckpointMs >= ALARM_INTERVAL_MS) {
        try {
          await this.takeLiveSnapshot(instanceId, "checkpoint");
        } catch (err) {
          console.warn("Periodic live snapshot failed:", err);
        }
      }

      await this.ctx.storage.setAlarm(Date.now() + nextAlarmDelayMs);
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.fetchInner(request);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return quotaExceededResponse(request, err.quota);
      }
      throw err;
    }
  }

  private async fetchInner(request: Request): Promise<Response> {
    const instanceId = request.headers.get(TRUSTED_INSTANCE_HEADER);
    const mode = request.headers.get(TRUSTED_MODE_HEADER) as AccessMode | null;
    const startUrl = sanitizeStartUrl(request.headers.get(TRUSTED_START_URL_HEADER));
    const publicOrigin = request.headers.get(TRUSTED_ORIGIN_HEADER);
    const basePath = request.headers.get(TRUSTED_BASE_PATH_HEADER);
    const ownerSubHeader = request.headers.get(TRUSTED_OWNER_SUB_HEADER);
    const ispModeHeader = request.headers.get(TRUSTED_ISP_MODE_HEADER);
    const tab = request.headers.get(TRUSTED_TAB_HEADER);
    const site = tab ? request.headers.get(TRUSTED_SITE_HEADER) : null;
    const viewerName = request.headers.get(TRUSTED_VIEWER_NAME_HEADER);
    const viewerAvatar = request.headers.get(TRUSTED_VIEWER_AVATAR_HEADER);
    const viewerSub = request.headers.get(TRUSTED_VIEWER_SUB_HEADER);
    if (!instanceId || (mode !== "r" && mode !== "rw")) {
      return new Response("Forbidden\n", { status: 403 });
    }
    if (ownerSubHeader && mode === "rw") {
      this.setState("owner_sub", ownerSubHeader);
    }
    if (ispModeHeader && mode === "rw" && !tab) {
      this.setState("isp_egress_mode", ispModeHeader);
    }
    // Where notifications open: the browser's own read/write link, never a tab link.
    if (basePath && mode === "rw" && !tab) {
      this.setState("rw_base_path", basePath);
    }

    const url = new URL(request.url);

    if (url.pathname === "/_browsish/internal/owner" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      return Response.json({ ok: true });
    }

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

    // Local desktop app exit-node tunnel (read-write links only)
    if (url.pathname.startsWith("/_browsish/exit-node/")) {
      if (mode !== "rw") {
        return Response.json(
          { error: "Desktop exit-node tunnel requires a read-write link" },
          { status: 403 },
        );
      }
      const asleep = this.desktopAccessoryAsleepResponse();
      if (asleep) return asleep;

      if (url.pathname === "/_browsish/exit-node/status" && request.method === "GET") {
        try {
          const resp = await this.requireContainer()
            .getTcpPort(BROWSISH_EXIT_NODE_PORT)
            .fetch(new Request("http://container/status", { method: "GET" }));
          const body = await resp.text();
          return new Response(body, {
            status: resp.status,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        } catch {
          return Response.json(
            { connected: false, tunReady: false, available: false },
            { headers: { "Cache-Control": "no-store" } },
          );
        }
      }

      if (url.pathname === "/_browsish/exit-node/ws") {
        const upgradeHeader = request.headers.get("upgrade");
        if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
          return new Response("Expected WebSocket upgrade\n", { status: 426 });
        }
        const forwardUrl = new URL("http://container/ws");
        const forwarded = new Request(forwardUrl, {
          method: "GET",
          headers: request.headers,
        });
        forwarded.headers.delete("host");
        forwarded.headers.delete("authorization");
        forwarded.headers.delete("cookie");
        forwarded.headers.delete("x-browsish-readonly");
        forwarded.headers.delete(TRUSTED_INSTANCE_HEADER);
        forwarded.headers.delete(TRUSTED_MODE_HEADER);
        forwarded.headers.delete(TRUSTED_START_URL_HEADER);
        forwarded.headers.delete(TRUSTED_ORIGIN_HEADER);
        forwarded.headers.delete(TRUSTED_BASE_PATH_HEADER);
        forwarded.headers.delete(TRUSTED_TS_VERSION_HEADER);
        forwarded.headers.delete(TRUSTED_TS_AUTHKEY_HEADER);
        forwarded.headers.delete(TRUSTED_TS_EXIT_NODE_HEADER);
        forwarded.headers.delete(TRUSTED_ISP_MODE_HEADER);
        forwarded.headers.delete(TRUSTED_OWNER_SUB_HEADER);
        return this.proxyExitNodeWebSocket(forwarded);
      }

      return Response.json({ error: "Unknown exit-node endpoint" }, { status: 404 });
    }

    // Local desktop app device bridge (WebAuthn Passkeys + Native Messaging Password Managers, rw-only)
    if (url.pathname.startsWith("/_browsish/bridge/")) {
      if (mode !== "rw") {
        return Response.json(
          { error: "Desktop device bridge requires a read-write link" },
          { status: 403 },
        );
      }
      const asleep = this.desktopAccessoryAsleepResponse();
      if (asleep) return asleep;

      if (url.pathname === "/_browsish/bridge/status" && request.method === "GET") {
        try {
          const resp = await this.requireContainer()
            .getTcpPort(BROWSISH_EXIT_NODE_PORT)
            .fetch(new Request("http://container/bridge/status", { method: "GET" }));
          const body = await resp.text();
          return new Response(body, {
            status: resp.status,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        } catch {
          return Response.json(
            { connected: false, availableHosts: [], webauthnReady: false },
            { headers: { "Cache-Control": "no-store" } },
          );
        }
      }

      if (url.pathname === "/_browsish/bridge/ws") {
        const upgradeHeader = request.headers.get("upgrade");
        if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
          return new Response("Expected WebSocket upgrade\n", { status: 426 });
        }
        const forwardUrl = new URL("http://container/bridge/ws");
        const forwarded = new Request(forwardUrl, {
          method: "GET",
          headers: request.headers,
        });
        forwarded.headers.delete("host");
        forwarded.headers.delete("authorization");
        forwarded.headers.delete("cookie");
        forwarded.headers.delete("x-browsish-readonly");
        forwarded.headers.delete(TRUSTED_INSTANCE_HEADER);
        forwarded.headers.delete(TRUSTED_MODE_HEADER);
        forwarded.headers.delete(TRUSTED_START_URL_HEADER);
        forwarded.headers.delete(TRUSTED_ORIGIN_HEADER);
        forwarded.headers.delete(TRUSTED_BASE_PATH_HEADER);
        forwarded.headers.delete(TRUSTED_TS_VERSION_HEADER);
        forwarded.headers.delete(TRUSTED_TS_AUTHKEY_HEADER);
        forwarded.headers.delete(TRUSTED_TS_EXIT_NODE_HEADER);
        forwarded.headers.delete(TRUSTED_ISP_MODE_HEADER);
        forwarded.headers.delete(TRUSTED_OWNER_SUB_HEADER);
        return this.proxyExitNodeWebSocket(forwarded);
      }

      return Response.json({ error: "Unknown bridge endpoint" }, { status: 404 });
    }

    // Tailscale tailnet & residential exit-node controls (read-write links only)
    if (url.pathname.startsWith("/_browsish/tailscale/")) {
      if (mode !== "rw") {
        return Response.json(
          { error: "Tailnet controls require a read-write link" },
          { status: 403 },
        );
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        const originHeader = request.headers.get("origin");
        if (originHeader && publicOrigin && originHeader !== publicOrigin) {
          return Response.json(
            { error: "Cross-origin request rejected" },
            { status: 403 },
          );
        }
      }

      // Reading Tailscale's state (the settings panel polls it while you log in) is not using the
      // browser, nor reason to wake it; changing it is.
      if (request.method === "GET" && this.isAsleepUntilWoken()) {
        return asleepResponse(false);
      }
      await this.ensureRunning(instanceId, startUrl, publicOrigin);
      if (request.method === "GET") {
        this.touchActivity();
      } else {
        this.recordInput();
      }
      await this.ensureAlarmScheduled();

      if (url.pathname === "/_browsish/tailscale/status" && request.method === "GET") {
        const summary = await this.getTailscaleStatus();
        return Response.json(summary, {
          headers: { "Cache-Control": "no-store" },
        });
      }

      if (url.pathname === "/_browsish/tailscale/ip" && request.method === "GET") {
        const [summary, ip] = await Promise.all([
          this.getTailscaleStatus(),
          this.getTailscaleEgressIp(),
        ]);
        return Response.json(
          {
            ip,
            chromeProxied: summary.chromeProxied,
            activeExitNode: summary.activeExitNode,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (url.pathname === "/_browsish/tailscale/connect" && request.method === "POST") {
        let body: { authKey?: unknown; exitNode?: unknown } = {};
        const rawBody = await request.text();
        if (rawBody.trim()) {
          try {
            body = JSON.parse(rawBody) as { authKey?: unknown; exitNode?: unknown };
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400 });
          }
        }
        const keyCheck = validateTailscaleAuthKey(body.authKey);
        if (!keyCheck.ok) {
          return Response.json({ error: keyCheck.error }, { status: 400 });
        }
        const exitCheck = validateExitNodeTarget(body.exitNode);
        if (!exitCheck.ok) {
          return Response.json({ error: exitCheck.error }, { status: 400 });
        }

        const hostname = sanitizeTailscaleHostname(instanceId);
        return await this.exclusive(async () => {
          const stdinPayload = keyCheck.value ? `${keyCheck.value}\n` : undefined;
          const res = await this.execCtl(["ts-connect", hostname], stdinPayload);
          if (res.exitCode !== 0) {
            const errDetail =
              res.stderr.trim() ||
              (await this.readTailscaleFailureReason()) ||
              "Failed to connect to Tailscale";
            return Response.json({ error: errDetail }, { status: 500 });
          }
          let summary = parseTailscaleCtlStatus(res.stdout);
          if (exitCheck.value && isTailscaleSessionHealthy(summary)) {
            const exitRes = await this.execCtl(["ts-exit-node", exitCheck.value]);
            if (exitRes.exitCode === 0 && exitRes.stdout.trim()) {
              summary = parseTailscaleCtlStatus(exitRes.stdout);
            }
          }
          return Response.json(summary, {
            headers: { "Cache-Control": "no-store" },
          });
        });
      }

      if (url.pathname === "/_browsish/tailscale/exit-node" && request.method === "POST") {
        let body: { exitNode?: unknown };
        try {
          body = (await request.json()) as { exitNode?: unknown };
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }
        const exitCheck = validateExitNodeTarget(body.exitNode);
        if (!exitCheck.ok) {
          return Response.json({ error: exitCheck.error }, { status: 400 });
        }
        return await this.exclusive(async () => {
          const res = await this.execCtl(["ts-exit-node", exitCheck.value]);
          if (res.exitCode !== 0) {
            const errDetail =
              res.stderr.trim() ||
              "Failed to set exit node (verify the node advertises an exit node and is approved in Tailscale)";
            return Response.json({ error: errDetail }, { status: 400 });
          }
          const summary = parseTailscaleCtlStatus(res.stdout);
          const egressIp = await this.getTailscaleEgressIp().catch(() => null);
          return Response.json(
            { ...summary, egressIp },
            { headers: { "Cache-Control": "no-store" } },
          );
        });
      }

      if (url.pathname === "/_browsish/tailscale/disconnect" && request.method === "POST") {
        return await this.exclusive(async () => {
          const res = await this.execCtl(["ts-disconnect"]);
          const summary = parseTailscaleCtlStatus(res.stdout);
          return Response.json(summary, {
            headers: { "Cache-Control": "no-store" },
          });
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    }

    // Control endpoints (read-only allowed for GET /_browsish/status only).
    if (url.pathname === "/_browsish/status" && request.method === "GET") {
      const container = this.requireContainer();
      const canQueryActivity =
        container.running &&
        !this.startingPromise &&
        this.getState("volume_stopping") !== "1";
      const activity = canQueryActivity ? await this.queryActivity() : null;
      const reading = this.readActivity(activity);
      const activeImageRef = this.getState("active_image_ref");
      const currentImageRef = this.getCurrentImageRef();
      const snapshot = this.getEffectiveStoredSnapshot();
      const profileStorage = this.getVolumeCell() ? "cladefs-volume" : "none";
      const needsUpgrade = Boolean(
        container.running && activeImageRef && activeImageRef !== currentImageRef,
      );
      return Response.json({
        instanceId,
        mode,
        instance: INSTANCE,
        idleShutdownMs: IDLE_SHUTDOWN_MS,
        inputIdleShutdownMs: INPUT_IDLE_SHUTDOWN_MS,
        running: container.running,
        ready: this.isWarmAndReady(),
        bootProgress: this.bootProgress,
        viewport: this.getStoredViewportState(),
        needsUpgrade,
        profileStorage,
        activeImageRef,
        currentImageRef,
        activity,
        idleMs: container.running ? Math.max(0, Date.now() - reading.lastActivityMs) : null,
        inputIdleMs:
          container.running && reading.lastInputMs !== null
            ? Math.max(0, Date.now() - reading.lastInputMs)
            : null,
        snapshot,
      });
    }

    if (url.pathname === "/_browsish/boot" && request.method === "POST") {
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        mode === "rw" && Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        this.setBootProgress("tailscale", "Connecting to Tailscale…");
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
        );
      }
      this.setBootProgress("ready", "Browser ready!");
      this.recordInput();
      await this.ensureAlarmScheduled();
      return Response.json({ ok: true, ready: true });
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
        const row = await this.sleepUntilWoken(instanceId, "manual-sleep");
        return Response.json({ ok: true, snapshot: row });
      });
    }

    if (
      (url.pathname === "/_browsish/internal/update" || url.pathname === "/_browsish/update") &&
      request.method === "POST"
    ) {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      const currentImage = this.getCurrentImageRef();
      const stoppedOld = await this.exclusive(async () => {
        const container = this.requireContainer();
        if (container.running && this.getState("active_image_ref") === currentImage) {
          return false;
        }
        if (container.running) {
          await this.quiesceAndSnapshotAndDestroy(instanceId, "manual-update");
        }
        return true;
      });
      if (!stoppedOld) {
        return Response.json({ ok: true, updated: false, alreadyCurrent: true });
      }
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync after update failed:`, err),
        );
      }
      this.recordInput();
      await this.ensureAlarmScheduled();
      return Response.json({ ok: true, updated: true, activeImageRef: currentImage });
    }

    if (url.pathname === "/_browsish/internal/tailscale/sync" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      let body: {
        configured?: boolean;
        authKey?: string;
        exitNode?: string;
        version?: number;
        wake?: boolean;
        publicOrigin?: string;
        startUrl?: string | null;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const version = typeof body.version === "number" ? body.version : 0;
      const authKey = body.configured && typeof body.authKey === "string" ? body.authKey : "";
      const exitNode = typeof body.exitNode === "string" ? body.exitNode : "";
      const container = this.requireContainer();
      if (!container.running) {
        if (!body.wake) {
          return Response.json({ ok: true, skipped: true });
        }
        try {
          await this.ensureRunning(
            instanceId,
            typeof body.startUrl === "string" ? body.startUrl : null,
            typeof body.publicOrigin === "string" ? body.publicOrigin : null,
            version > 0 ? { version, authKey, exitNode } : null,
          );
          this.recordInput();
          await this.ensureAlarmScheduled();
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      }
      try {
        const accountTs = { version, authKey, exitNode };
        const summary = await this.applyAccountTailscaleIfNeeded(instanceId, accountTs);
        let finalSummary = summary ?? (await this.getTailscaleStatus());
        if (authKey && version > 0 && needsTailscaleAccountSync(finalSummary, exitNode)) {
          const forced = await this.applyAccountTailscaleIfNeeded(instanceId, accountTs, {
            force: true,
          });
          finalSummary = forced ?? (await this.getTailscaleStatus());
        }
        if (authKey && !isTailscaleSessionHealthy(finalSummary)) {
          const detail = await this.readTailscaleFailureReason();
          const reason = finalSummary.authUrl
            ? "Tailscale session expired and needs re-authentication (check reusable auth key)"
            : `Tailscale is ${finalSummary.backendState} (check auth key)`;
          return Response.json(
            {
              ok: false,
              error: detail || reason,
              summary: finalSummary,
            },
            { status: 500 },
          );
        }
        const egressIp = isTailscaleSessionHealthy(finalSummary)
          ? await this.getTailscaleEgressIp().catch(() => null)
          : null;
        return Response.json({ ok: true, summary: finalSummary, egressIp });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        );
      }
    }

    if (url.pathname === "/_browsish/isp-egress/status" && request.method === "GET") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const container = this.requireContainer();
      if (!container.running || this.isAsleepUntilWoken()) {
        return Response.json(parseWireGuardCtlStatus(""), {
          headers: { "Cache-Control": "no-store" },
        });
      }
      const status = await this.getIspEgressStatus();
      return Response.json(status, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/_browsish/internal/isp-egress/sync" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      let body: {
        userKey?: string;
        mode?: string;
        wake?: boolean;
        publicOrigin?: string;
        startUrl?: string | null;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const ispMode = typeof body.mode === "string" && body.mode.trim()
        ? body.mode.trim()
        : ISP_EGRESS_MODE_AUTO;
      const userKey =
        (typeof body.userKey === "string" && body.userKey.trim()) ||
        this.getState("owner_sub") ||
        instanceId;
      this.setState("isp_egress_mode", ispMode);

      const container = this.requireContainer();
      if (!container.running) {
        if (!body.wake) {
          return Response.json({ ok: true, skipped: true });
        }
        try {
          await this.ensureRunning(
            instanceId,
            typeof body.startUrl === "string" ? body.startUrl : null,
            typeof body.publicOrigin === "string" ? body.publicOrigin : null,
          );
          this.recordInput();
          await this.ensureAlarmScheduled();
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          );
        }
      }
      const applied = await this.applyIspEgressConfig(instanceId, userKey, ispMode);
      return Response.json(applied, {
        status: applied.ok ? 200 : 500,
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/_browsish/internal/tabs" && request.method === "GET") {
      const container = this.requireContainer();
      const empty = { running: container.running, active_tab_id: 0, boot_id: null, tabs: [] };
      if (!container.running) {
        return Response.json(empty);
      }
      try {
        const res = await container
          .getTcpPort(BROWSISH_PORT)
          .fetch("http://container/api/tabs", {
            signal: AbortSignal.timeout(3000),
          });
        if (!res.ok) {
          await res.body?.cancel();
          return Response.json(empty);
        }
        const data = (await res.json()) as {
          active_tab_id?: number;
          boot_id?: string;
          tabs?: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }>;
        };
        return Response.json({
          running: true,
          active_tab_id: typeof data.active_tab_id === "number" ? data.active_tab_id : 0,
          // Images from before tab links do not report it.
          boot_id: typeof data.boot_id === "string" ? data.boot_id : null,
          tabs: Array.isArray(data.tabs) ? data.tabs : [],
        });
      } catch {
        return Response.json(empty);
      }
    }

    if (url.pathname === "/_browsish/internal/wake" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
        );
      }
      this.recordInput();
      await this.ensureAlarmScheduled();
      return Response.json({ ok: true });
    }

    if (
      (url.pathname === "/_browsish/internal/handoff/pubkey" && request.method === "GET") ||
      (url.pathname === "/_browsish/internal/handoff/session" && request.method === "POST")
    ) {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
        );
      }
      this.recordInput();
      await this.ensureAlarmScheduled();

      const targetPath = url.pathname.endsWith("/pubkey")
        ? "/api/handoff/pubkey"
        : "/api/handoff/session";
      const contentType = request.headers.get("content-type") ?? "application/json";
      const bodyBuffer = request.method === "POST" ? await request.arrayBuffer() : null;
      const sendToContainer = () => {
        const init: RequestInit =
          bodyBuffer !== null
            ? {
                method: "POST",
                headers: { "Content-Type": contentType },
                body: bodyBuffer.slice(0),
              }
            : { method: "GET" };
        return this.requireContainer()
          .getTcpPort(BROWSISH_PORT)
          .fetch(`http://container${targetPath}`, init);
      };

      let containerRes: Response;
      try {
        containerRes = await sendToContainer();
      } catch (firstErr) {
        console.warn(`[${instanceId}] Handoff container fetch failed, re-verifying health:`, firstErr);
        await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
        await this.waitForHealthz();
        containerRes = await sendToContainer();
      }
      this.recordInput();
      return new Response(containerRes.body, {
        status: containerRes.status,
        headers: {
          "Content-Type": containerRes.headers.get("content-type") ?? "application/json",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/_browsish/internal/mcp/call" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const rawBody = await request.text();
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
        );
      }
      this.recordInput();
      await this.ensureAlarmScheduled();
      await this.ensureMcpBridgeRunning();

      const bridgeRes = await this.requireContainer()
        .getTcpPort(BROWSISH_MCP_PORT)
        .fetch("http://container/call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: rawBody,
        });
      this.recordInput();
      const text = await bridgeRes.text();
      return new Response(text, {
        status: bridgeRes.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/_browsish/internal/recording/start" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const rawBody = await request.text();
      const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
      const accountTs =
        Number.isFinite(rawTsVersion) && rawTsVersion > 0
          ? {
              version: rawTsVersion,
              authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
              exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
            }
          : null;
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
      if (accountTs) {
        await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
          console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
        );
      }
      this.recordInput();
      await this.ensureAlarmScheduled();
      await this.ensureMcpBridgeRunning();

      const bridgeRes = await this.requireContainer()
        .getTcpPort(BROWSISH_MCP_PORT)
        .fetch("http://container/recording/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: rawBody,
        });
      const text = await bridgeRes.text();
      return new Response(text, {
        status: bridgeRes.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/_browsish/internal/recording/status" && request.method === "GET") {
      const container = this.requireContainer();
      if (!container.running) {
        return Response.json({ active: false });
      }
      try {
        const res = await container
          .getTcpPort(BROWSISH_MCP_PORT)
          .fetch("http://container/recording/status", {
            signal: AbortSignal.timeout(2000),
          });
        if (!res.ok) {
          await res.body?.cancel();
          return Response.json({ active: false });
        }
        const data = await res.json();
        return Response.json(data);
      } catch {
        return Response.json({ active: false });
      }
    }

    if (url.pathname === "/_browsish/internal/recording/stop" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      const container = this.requireContainer();
      if (!container.running) {
        return Response.json(
          { error: "Container is not running; no active video recording" },
          { status: 409 },
        );
      }
      let reqBody: { recordingId?: string; r2KeyPrefix?: string } = {};
      try {
        reqBody = (await request.json()) as typeof reqBody;
      } catch {
        reqBody = {};
      }
      const mcpPort = container.getTcpPort(BROWSISH_MCP_PORT);
      const stopRes = await mcpPort.fetch("http://container/recording/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(reqBody.recordingId ? { recordingId: reqBody.recordingId } : {}),
        }),
      });
      const stopData = (await stopRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        recordingId?: string;
        format?: string;
        contentType?: string;
        fps?: number;
        sizeBytes?: number;
        durationMs?: number;
        framesWritten?: number;
        cdpFramesReceived?: number;
        startedAt?: number;
        endedAt?: number;
      };
      if (!stopRes.ok || !stopData.ok || !stopData.recordingId) {
        return Response.json(
          { error: stopData.error || `Failed to stop video recording (${stopRes.status})` },
          { status: stopRes.status >= 400 ? stopRes.status : 500 },
        );
      }

      const recId = stopData.recordingId;
      const format = stopData.format === "webm" ? "webm" : "mp4";
      const contentType = stopData.contentType || (format === "webm" ? "video/webm" : "video/mp4");
      const prefix =
        typeof reqBody.r2KeyPrefix === "string" &&
        /^recordings\/[a-zA-Z0-9._-]{1,64}$/.test(reqBody.r2KeyPrefix)
          ? reqBody.r2KeyPrefix
          : `recordings/${sanitizeLabel(instanceId)}`;
      const r2Key = `${prefix}/${recId}.${format}`;

      const fileRes = await mcpPort.fetch(
        `http://container/recording/file/${encodeURIComponent(recId)}`,
        { method: "GET" },
      );
      if (!fileRes.ok || !fileRes.body) {
        const errText = await fileRes.text().catch(() => "");
        return Response.json(
          { error: `Failed to read finalized recording (${fileRes.status}): ${errText}` },
          { status: 500 },
        );
      }

      const uploadedBytes = await streamToR2(
        this.env.PROFILE_MIGRATIONS,
        r2Key,
        fileRes.body,
      );
      await mcpPort
        .fetch(`http://container/recording/file/${encodeURIComponent(recId)}`, {
          method: "DELETE",
        })
        .then((r) => r.body?.cancel())
        .catch(() => {});

      this.recordInput();
      return Response.json({
        ok: true,
        recordingId: recId,
        r2Key,
        format,
        contentType,
        fps: stopData.fps ?? 15,
        sizeBytes: uploadedBytes,
        durationMs: stopData.durationMs ?? 0,
        framesWritten: stopData.framesWritten ?? 0,
        cdpFramesReceived: stopData.cdpFramesReceived ?? 0,
        startedAt: stopData.startedAt ?? Date.now(),
        endedAt: stopData.endedAt ?? Date.now(),
      });
    }

    if (url.pathname === "/_browsish/internal/destroy" && request.method === "POST") {
      if (mode !== "rw") {
        return new Response("Forbidden\n", { status: 403 });
      }
      return await this.exclusive(async () => {
        const container = this.requireContainer();
        // The profile is forgotten only once R2 has let go of it (its volume's cell, its archive):
        // a failure leaves it recorded, and the caller keeps the instance, to try again.
        const failed = (what: string, err: unknown) => {
          console.error(`Failed to delete ${what} on destroy:`, err);
          return Response.json(
            { error: `Failed to delete ${what}: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
          );
        };
        const volumeCell = this.getVolumeCell();
        if (volumeCell) {
          try {
            await this.deleteProfileVolume(volumeCell);
          } catch (err) {
            return failed(`profile volume ${volumeCell}`, err);
          }
          for (const key of [
            "volume_cell",
            "volume_needs_format",
            "volume_seeded",
            "volume_stopping",
            "volume_size_bytes",
          ]) {
            this.deleteState(key);
          }
        }
        if (container.running) {
          await this.destroyAndWait("Browser data directory reset by user");
        }
        await this.endOwnerQuotaLease(instanceId);
        this.deleteState("active_image_ref");
        this.deleteState("last_checkpoint_ms");
        this.deleteState("last_activity_ms");
        this.deleteState("last_input_ms");
        this.deleteState("start_url");
        this.deleteState("ts_synced_version");
        await this.ctx.storage.deleteAlarm();
        return Response.json({ ok: true });
      });
    }

    // "Report a problem" (report_intake.ts): the Worker takes the upload and asks this browser
    // to admit it and add its side. Any viewer may report, read-only and tab links too.
    if (url.pathname === "/_browsish/internal/report-admit" && request.method === "POST") {
      return this.admitReport()
        ? Response.json({ ok: true })
        : Response.json({ ok: false }, { status: 429 });
    }
    if (url.pathname === "/_browsish/internal/report-freeze" && request.method === "POST") {
      const ask = (await request.json()) as { tabId?: unknown };
      const tabId = typeof ask.tabId === "number" && Number.isInteger(ask.tabId) && ask.tabId > 0 ? ask.tabId : null;
      return Response.json(await this.freezeReferenceFrames(tabId, tab));
    }
    if (url.pathname === "/_browsish/internal/report-browser" && request.method === "POST") {
      const ask = (await request.json()) as Parameters<BrowsishContainer["reportBrowserSide"]>[0];
      return Response.json(await this.reportBrowserSide(ask, tab));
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
    if (tab && !(await this.isUpForTabLink(tab, site))) {
      return tabClosedResponse(request, isWsUpgrade);
    }
    // Read-only links may stream the page and the extension popups and side panels
    // drawn with it (`/ws/surface`); readOnlyFilter drops their input.
    if (isWsUpgrade && mode === "r" && url.pathname !== "/ws" && url.pathname !== "/ws/surface") {
      return new Response("WebSocket endpoint requires a read-write link\n", {
        status: 403,
      });
    }

    const rawTsVersion = Number(request.headers.get(TRUSTED_TS_VERSION_HEADER) ?? "0");
    const accountTs =
      mode === "rw" && Number.isFinite(rawTsVersion) && rawTsVersion > 0
        ? {
            version: rawTsVersion,
            authKey: request.headers.get(TRUSTED_TS_AUTHKEY_HEADER) ?? "",
            exitNode: request.headers.get(TRUSTED_TS_EXIT_NODE_HEADER) ?? "",
          }
        : null;

    // On a cold browser visit (`GET /` expecting HTML), return an instant boot status page
    // while booting the container in the background so the user sees live progress instead of
    // a blank hanging tab.
    const acceptHeader = request.headers.get("accept") ?? "";
    if (
      !isWsUpgrade &&
      request.method === "GET" &&
      url.pathname === "/" &&
      acceptHeader.includes("text/html") &&
      url.searchParams.get("boot") !== "direct" &&
      !tab &&
      !this.isWarmAndReady()
    ) {
      // Fail fast with the quota page if this trial account is already exhausted.
      await this.enforceAndStartOwnerLease(instanceId);
      const snapshot = this.getEffectiveStoredSnapshot();
      const basePath = request.headers.get(TRUSTED_BASE_PATH_HEADER) ?? "/";
      const currentImageRef = this.getCurrentImageRef();
      const activeImageRef = this.getState("active_image_ref");
      const needsUpgrade = Boolean(activeImageRef && activeImageRef !== currentImageRef);
      const initialStage = this.bootProgress?.stage ?? "starting";
      const initialDetail =
        this.bootProgress?.detail ??
        (snapshot && snapshot.size_bytes > 0
          ? "Starting container and preparing your saved profile…"
          : "Starting your cloud Chromium container…");
      // Kick off container startup immediately in the background.
      this.ctx.waitUntil(
        this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs)
          .then(async () => {
            if (accountTs) {
              this.setBootProgress("tailscale", "Connecting to Tailscale…");
              await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
                console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
              );
            }
            this.setBootProgress("ready", "Browser ready!");
        this.scheduleLoopinAuthPush();
            this.recordInput();
            await this.ensureAlarmScheduled();
          })
          .catch((err) => {
            console.warn(`[${instanceId}] Background cold boot failed:`, err);
          }),
      );
      const bootRes = renderBootingPage({
        basePath,
        initialStage,
        initialDetail,
        snapshotSizeBytes: snapshot?.size_bytes ?? 0,
        needsUpgrade,
      });
      const bootHeaders = new Headers(bootRes.headers);
      bootHeaders.set(STANDALONE_PAGE_HEADER, "1");
      return new Response(bootRes.body, { status: bootRes.status, headers: bootHeaders });
    }

    // Requests a page sends on its own (a viewer reconnecting, its events socket, its settings)
    // do not wake a browser put to sleep; opening the page above, or Wake, does.
    if (this.isAsleepUntilWoken()) {
      return asleepResponse(isWsUpgrade);
    }

    // Automatically start (or restore / migrate) the container for this instance. A tab link
    // found it up above, and must not restart it onto a new image: that would close its tab.
    if (!tab) {
      await this.ensureRunning(instanceId, startUrl, publicOrigin, accountTs);
    }
    if (accountTs) {
      await this.applyAccountTailscaleIfNeeded(instanceId, accountTs).catch((err) =>
        console.warn(`[${instanceId}] Account Tailscale sync failed:`, err),
      );
    }
    this.touchActivity();
    await this.ensureAlarmScheduled();

    // Record explicit viewport resizes sent via POST /api/viewport (e.g. "Fit window to device").
    if (mode === "rw" && request.method === "POST" && url.pathname === "/api/viewport") {
      try {
        const cloned = request.clone();
        const body = (await cloned.json()) as {
          width?: unknown;
          height?: unknown;
          dpr?: unknown;
        };
        if (typeof body.width === "number" && typeof body.height === "number") {
          this.recordViewportState(
            {
              w: body.width,
              h: body.height,
              dpr: typeof body.dpr === "number" && body.dpr > 0 ? body.dpr : 1,
            },
            true,
          );
        }
      } catch {}
    }

    const forwardUrl = new URL(request.url);
    forwardUrl.protocol = "http:";
    forwardUrl.host = "container";

    const forwarded = new Request(forwardUrl, request);
    forwarded.headers.delete("host");
    forwarded.headers.delete("authorization");
    forwarded.headers.delete("cookie");
    forwarded.headers.delete("x-browsish-readonly");
    forwarded.headers.delete(TRUSTED_INSTANCE_HEADER);
    forwarded.headers.delete(TRUSTED_MODE_HEADER);
    forwarded.headers.delete(TRUSTED_START_URL_HEADER);
    forwarded.headers.delete(TRUSTED_ORIGIN_HEADER);
    forwarded.headers.delete(TRUSTED_BASE_PATH_HEADER);
    forwarded.headers.delete(TRUSTED_TS_VERSION_HEADER);
    forwarded.headers.delete(TRUSTED_TS_AUTHKEY_HEADER);
    forwarded.headers.delete(TRUSTED_TS_EXIT_NODE_HEADER);
    forwarded.headers.delete(TRUSTED_ISP_MODE_HEADER);
    forwarded.headers.delete(TRUSTED_OWNER_SUB_HEADER);
    forwarded.headers.delete(TRUSTED_TAB_HEADER);
    forwarded.headers.delete(TRUSTED_SITE_HEADER);
    forwarded.headers.delete(TRUSTED_VIEWER_NAME_HEADER);
    forwarded.headers.delete(TRUSTED_VIEWER_AVATAR_HEADER);
    forwarded.headers.delete(TRUSTED_VIEWER_SUB_HEADER);
    if (mode === "r") {
      forwarded.headers.set("x-browsish-readonly", "1");
    }
    if (tab) {
      forwarded.headers.set(TRUSTED_TAB_HEADER, tab);
      if (site !== null) forwarded.headers.set(TRUSTED_SITE_HEADER, site);
    }
    if (viewerName) {
      forwarded.headers.set(TRUSTED_VIEWER_NAME_HEADER, viewerName);
    }
    if (viewerAvatar) {
      forwarded.headers.set(TRUSTED_VIEWER_AVATAR_HEADER, viewerAvatar);
    }
    const isWholeBrowserRwWs = isWsUpgrade && mode === "rw" && url.pathname === "/ws" && !tab;
    const effectiveViewerSub =
      viewerSub || (mode === "rw" && !tab ? this.getState("owner_sub") : null) || null;
    if (effectiveViewerSub) {
      forwarded.headers.set(TRUSTED_VIEWER_SUB_HEADER, effectiveViewerSub);
    }

    if (isWsUpgrade) {
      let ownerSession: {
        viewerId: string | null;
        viewerSub: string | null;
        mode: SessionJoinMode;
      } | null = null;
      if (isWholeBrowserRwWs) {
        const sessionMode = parseSessionJoinMode(url.searchParams.get("session"));
        const viewerId = sanitizeViewerId(url.searchParams.get("viewer_id"));
        if (sessionMode === "ask") {
          const conflict = this.ownerSessions.checkConflict({
            viewerId,
            viewerSub: effectiveViewerSub,
          });
          if (conflict) {
            const [client, server] = Object.values(new WebSocketPair());
            server.accept();
            server.close(WS_CLOSE_SESSION_CONFLICT, conflict.reason);
            return new Response(null, { status: 101, webSocket: client });
          }
        }
        ownerSession = { viewerId, viewerSub: effectiveViewerSub, mode: sessionMode };
      }
      return this.proxyWebSocket(
        forwarded,
        mode === "r" ? readOnlyFilter() : readWriteFilter(),
        // The browser's remembered viewport is its own viewers', not a tab link's.
        isWholeBrowserRwWs,
        ownerSession,
      );
    }

    return this.requireContainer().getTcpPort(BROWSISH_PORT).fetch(forwarded);
  }
}

/**
 * Edge-enforced read-only gate: forwards ONLY the initial BVS ClientHello (0x80) so the
 * viewer can attach and stream frames, and silently drops all input/navigation/tab mutations.
 */
interface ClientFrameFilter {
  (frame: Uint8Array): Uint8Array | null;
  /** Forward text frames unchanged. */
  text: boolean;
}

function readOnlyFilter(): ClientFrameFilter {
  let helloForwarded = false;
  const filter = (frame: Uint8Array) => {
    if (helloForwarded || frame.byteLength < BVS_HEADER_LEN || frame[3] !== BVS_MSG_CLIENT_HELLO) {
      return null;
    }
    helloForwarded = true;
    return frame;
  };
  return Object.assign(filter, { text: false });
}

/** Read/write sessions forward everything, with key events fixed up for old containers. */
function readWriteFilter(): ClientFrameFilter {
  return Object.assign((frame: Uint8Array) => shimKeyEvent(frame), { text: true });
}

/** The bytes of a WebSocket message, or null for a text message. */
async function frameBytes(data: unknown): Promise<Uint8Array | null> {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (
    data instanceof ArrayBuffer ||
    (typeof data === "object" &&
      data !== null &&
      typeof (data as { byteLength?: unknown }).byteLength === "number")
  ) {
    return new Uint8Array(data as ArrayBuffer);
  }
  if (
    typeof data === "object" &&
    data !== null &&
    typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function"
  ) {
    return new Uint8Array(await (data as Blob).arrayBuffer());
  }
  return null;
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

async function buildInstanceUrls(
  env: Env,
  origin: string,
  record: UserInstanceRecord,
): Promise<{ readWriteUrl: string; readUrl: string }> {
  // The owner's own links (dashboard, MCP, desktop app) reach the whole browser.
  const target = { instanceId: record.instance_id, startUrl: record.start_url, tab: null, site: null };
  const registry = linkRegistry(env);
  const [readWriteUrl, readUrl] = await Promise.all([
    mintShortLinkUrl(registry, origin, { ...target, mode: "rw" }),
    mintShortLinkUrl(registry, origin, { ...target, mode: "r" }),
  ]);
  return { readWriteUrl, readUrl };
}

/** The link registry (link_registry.ts), in its shards' Durable Objects. */
function linkRegistry(env: Env): LinkRegistry {
  const shard = (name: string) => env.LINKS.getByName(name);
  return {
    mint: (name, cap) => shard(name).mint(name, cap),
    get: (name, id) => shard(name).get(id),
    markOpened: (name, id) => shard(name).markOpened(id),
    listSharedTabs: (name, instanceId, bootId) => shard(name).listSharedTabs(instanceId, bootId),
  };
}

/** What a Share click links to (see SHARE_LINKS_PATH), or why it cannot. */
type ShareTarget = { tab: string; site: string | null; error: null } | { tab: null; site: null; error: string };

/**
 * What a Share click links to: the tab `pick` names (a tab link's own key), else its shown tab,
 * else the tab the browser shows (`<boot id>.<tab id>`); locked, when `lock`, to the site that
 * tab is on. Without one, `error` says why, for the Share button to show.
 */
async function shareTarget(
  env: Env,
  instanceId: string,
  pick: { key: string } | { shownTab: number | null },
  lock: boolean,
): Promise<ShareTarget> {
  const refuse = (error: string): ShareTarget => ({ tab: null, site: null, error });
  if ("key" in pick && !lock) return { tab: pick.key, site: null, error: null };
  const res = await env.BROWSISH.getByName(instanceId)
    .fetch(
      new Request("http://container/_browsish/internal/tabs", {
        headers: { [TRUSTED_INSTANCE_HEADER]: instanceId, [TRUSTED_MODE_HEADER]: "r" },
      }),
    )
    .catch(() => null);
  const tabs = res?.ok
    ? ((await res.json()) as {
        running?: boolean;
        active_tab_id?: number;
        boot_id?: string | null;
        tabs?: Array<{ tab_id?: number; site?: unknown }>;
      })
    : null;
  if (!tabs?.running) {
    return refuse("This browser is asleep. Open it, then share a tab.");
  }
  if (!tabs.boot_id) {
    return refuse("Sharing a tab needs the latest browser version. Use Update in the menu, then share again.");
  }
  const key = "key" in pick ? pick.key : `${tabs.boot_id}.${pick.shownTab ?? tabs.active_tab_id ?? 0}`;
  if (!TAB_KEY_RE.test(key)) return refuse("There is no tab to share yet.");
  if (!lock) return { tab: key, site: null, error: null };

  const entry = key.startsWith(`${tabs.boot_id}.`)
    ? tabs.tabs?.find((t) => t.tab_id === Number(key.slice(tabs.boot_id!.length + 1)))
    : undefined;
  if (!entry) return refuse("This tab has closed.");
  if (!("site" in entry)) {
    return refuse(
      "Locking a link to its tab's site needs the latest browser version (Update, in the browser's menu). Until then, untick \"lock to site\" to share it.",
    );
  }
  if (!isSite(entry.site)) {
    return refuse(
      "This tab is not on a website, so its link cannot be locked to one. Open a site in it, or untick \"lock to site\".",
    );
  }
  return { tab: key, site: entry.site, error: null };
}

async function fetchContainerStatus(
  env: Env,
  instanceId: string,
): Promise<{
  running: boolean;
  needsUpgrade: boolean;
  snapshotSizeBytes: number;
  activeClients: number;
  viewport: StoredViewportState | null;
}> {
  try {
    const stub = env.BROWSISH.getByName(instanceId);
    const req = new Request("http://container/_browsish/status", {
      method: "GET",
      headers: {
        [TRUSTED_INSTANCE_HEADER]: instanceId,
        [TRUSTED_MODE_HEADER]: "r",
      },
    });
    const res = await stub.fetch(req);
    if (!res.ok) {
      await res.body?.cancel();
      return { running: false, needsUpgrade: false, snapshotSizeBytes: 0, activeClients: 0, viewport: null };
    }
    const data = (await res.json()) as {
      running?: boolean;
      needsUpgrade?: boolean;
      snapshot?: { size_bytes?: number } | null;
      activity?: { active_clients?: number } | null;
      viewport?: StoredViewportState | null;
    };
    return {
      running: Boolean(data.running),
      needsUpgrade: Boolean(data.needsUpgrade),
      snapshotSizeBytes:
        typeof data.snapshot?.size_bytes === "number" ? data.snapshot.size_bytes : 0,
      activeClients:
        typeof data.activity?.active_clients === "number"
          ? data.activity.active_clients
          : 0,
      viewport: data.viewport ?? null,
    };
  } catch {
    return { running: false, needsUpgrade: false, snapshotSizeBytes: 0, activeClients: 0, viewport: null };
  }
}

async function syncAccountTailscaleToRunningInstances(
  env: Env,
  records: UserInstanceRecord[],
  tsCfg: AccountTailscaleInternalConfig,
  options?: { wake?: boolean; publicOrigin?: string },
): Promise<{
  syncedCount: number;
  summary: TailscaleSummary | null;
  egressIp: string | null;
  error: string | null;
}> {
  let syncedCount = 0;
  let firstSummary: TailscaleSummary | null = null;
  let firstIp: string | null = null;
  let firstError: string | null = null;

  await Promise.all(
    records.map(async (record) => {
      try {
        const stub = env.BROWSISH.getByName(record.instance_id);
        const res = await stub.fetch(
          new Request("http://container/_browsish/internal/tailscale/sync", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              [TRUSTED_INSTANCE_HEADER]: record.instance_id,
              [TRUSTED_MODE_HEADER]: "rw",
            },
            body: JSON.stringify({
              configured: tsCfg.configured,
              authKey: tsCfg.authKey,
              exitNode: tsCfg.exitNode,
              version: tsCfg.version,
              ...(options?.wake ? { wake: true } : {}),
              ...(options?.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
              ...(record.start_url ? { startUrl: record.start_url } : {}),
            }),
          }),
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          skipped?: boolean;
          summary?: TailscaleSummary;
          egressIp?: string | null;
          error?: string;
        };
        if (data.skipped) return;
        if (res.ok && data.ok) {
          syncedCount++;
          if (!firstSummary && data.summary) firstSummary = data.summary;
          if (!firstIp && data.egressIp) firstIp = data.egressIp;
        } else if (!firstError && data.error) {
          firstError = data.error;
        }
      } catch (err) {
        if (!firstError) {
          firstError = err instanceof Error ? err.message : String(err);
        }
      }
    }),
  );

  return { syncedCount, summary: firstSummary, egressIp: firstIp, error: firstError };
}

async function fetchContainerDetailedStatus(
  env: Env,
  instanceId: string,
): Promise<{
  running: boolean;
  needsUpgrade: boolean;
  snapshotSizeBytes: number;
  activeClients: number;
  idleMs: number | null;
}> {
  try {
    const stub = env.BROWSISH.getByName(instanceId);
    const req = new Request("http://container/_browsish/status", {
      method: "GET",
      headers: {
        [TRUSTED_INSTANCE_HEADER]: instanceId,
        [TRUSTED_MODE_HEADER]: "r",
      },
    });
    const res = await stub.fetch(req);
    if (!res.ok) {
      await res.body?.cancel();
      return {
        running: false,
        needsUpgrade: false,
        snapshotSizeBytes: 0,
        activeClients: 0,
        idleMs: null,
      };
    }
    const data = (await res.json()) as {
      running?: boolean;
      needsUpgrade?: boolean;
      idleMs?: number | null;
      snapshot?: { size_bytes?: number } | null;
      activity?: { active_clients?: number } | null;
    };
    return {
      running: Boolean(data.running),
      needsUpgrade: Boolean(data.needsUpgrade),
      snapshotSizeBytes:
        typeof data.snapshot?.size_bytes === "number" ? data.snapshot.size_bytes : 0,
      activeClients:
        typeof data.activity?.active_clients === "number"
          ? data.activity.active_clients
          : 0,
      idleMs: typeof data.idleMs === "number" ? data.idleMs : null,
    };
  } catch {
    return {
      running: false,
      needsUpgrade: false,
      snapshotSizeBytes: 0,
      activeClients: 0,
      idleMs: null,
    };
  }
}

function createUserMcpBackend(
  env: Env,
  origin: string,
  userSub: string,
): McpBackend {
  const userStub = env.BROWSISH_USERS.getByName(userSub);

  const enrichRecord = async (
    record: UserInstanceRecord,
  ): Promise<McpInstanceSummary> => {
    const [status, urls] = await Promise.all([
      fetchContainerDetailedStatus(env, record.instance_id),
      buildInstanceUrls(env, origin, record),
    ]);
    return {
      slug: record.slug,
      instanceId: record.instance_id,
      label: record.label,
      startUrl: record.start_url,
      createdAt: record.created_at,
      lastOpenedAt: record.last_opened_at,
      owned: true,
      selected: true,
      running: status.running,
      needsUpgrade: status.needsUpgrade,
      snapshotSizeBytes: status.snapshotSizeBytes,
      activeClients: status.activeClients,
      readWriteUrl: urls.readWriteUrl,
      readUrl: urls.readUrl,
    };
  };

  const buildAccountTsHeaders = async (): Promise<Record<string, string>> => {
    const acctTs = await userStub.getTailscaleInternalConfig().catch(() => null);
    if (!acctTs || acctTs.version <= 0) return {};
    return {
      [TRUSTED_TS_VERSION_HEADER]: String(acctTs.version),
      [TRUSTED_TS_AUTHKEY_HEADER]: acctTs.authKey,
      [TRUSTED_TS_EXIT_NODE_HEADER]: acctTs.exitNode,
    };
  };

  const ensureBrowserRecord = async (): Promise<UserInstanceRecord> => {
    const ensured = await userStub.ensureBrowser({ userSub });
    if (!ensured.ok) {
      throw new Error(ensured.error);
    }
    if (ensured.created) {
      await bindInstanceOwner(env, ensured.instance.instance_id, userSub);
    }
    return ensured.instance;
  };

  const toRecordingSummary = (rec: UserRecordingRecord): McpRecordingSummary => ({
    recordingId: rec.recording_id,
    instanceId: rec.instance_id,
    instanceSlug: rec.instance_slug,
    instanceLabel: rec.instance_label,
    format: rec.format,
    contentType: rec.content_type,
    sizeBytes: rec.size_bytes,
    durationMs: rec.duration_ms,
    fps: rec.fps,
    createdAt: rec.created_at,
  });

  const buildSignedRecordingUrl = async (
    rec: UserRecordingRecord,
    expiresInSeconds?: number,
    forceDownload = false,
  ): Promise<{ downloadUrl: string; expiresAt: number }> => {
    const ttl = Math.max(
      60,
      Math.min(
        RECORDING_DOWNLOAD_MAX_TTL_SEC,
        Math.round(expiresInSeconds ?? RECORDING_DOWNLOAD_DEFAULT_TTL_SEC),
      ),
    );
    const expSec = Math.floor(Date.now() / 1000) + ttl;
    const safeSlug = sanitizeLabel(rec.instance_slug);
    const filename = `${safeSlug}-${rec.recording_id}.${rec.format}`;
    const token = await signRecordingDownloadToken(env.SHARED_SECRET, {
      recordingId: rec.recording_id,
      r2Key: rec.r2_key,
      contentType: rec.content_type,
      filename,
      exp: expSec,
    });
    const suffix = forceDownload ? "?download=1" : "";
    return {
      downloadUrl: `${origin}${RECORDING_DOWNLOAD_PATH}${token}${suffix}`,
      expiresAt: expSec * 1000,
    };
  };

  return {
    async getBrowserStatus(params) {
      const record = await ensureBrowserRecord();
      if (params?.wake) {
        const tsHeaders = await buildAccountTsHeaders();
        const stub = env.BROWSISH.getByName(record.instance_id);
        const wakeRes = await stub.fetch(
          new Request("http://container/_browsish/internal/wake", {
            method: "POST",
            headers: {
              [TRUSTED_INSTANCE_HEADER]: record.instance_id,
              [TRUSTED_MODE_HEADER]: "rw",
              [TRUSTED_ORIGIN_HEADER]: origin,
              ...(record.start_url
                ? { [TRUSTED_START_URL_HEADER]: record.start_url }
                : {}),
              ...tsHeaders,
            },
          }),
        );
        if (!wakeRes.ok) {
          const msg = await wakeRes.text().catch(() => "");
          throw new Error(`Failed to wake browser container (${wakeRes.status}): ${msg}`);
        }
        await wakeRes.body?.cancel();
      }

      const [detail, urls, tabsRes] = await Promise.all([
        fetchContainerDetailedStatus(env, record.instance_id),
        buildInstanceUrls(env, origin, record),
        env.BROWSISH.getByName(record.instance_id)
          .fetch(
            new Request("http://container/_browsish/internal/tabs", {
              method: "GET",
              headers: {
                [TRUSTED_INSTANCE_HEADER]: record.instance_id,
                [TRUSTED_MODE_HEADER]: "r",
              },
            }),
          )
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      const tabsPayload = tabsRes as {
        active_tab_id?: number;
        tabs?: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }>;
      } | null;
      return {
        browser: {
          slug: record.slug,
          instanceId: record.instance_id,
          label: record.label,
          startUrl: record.start_url,
          createdAt: record.created_at,
          lastOpenedAt: record.last_opened_at,
          owned: true,
          selected: true,
          running: detail.running,
          needsUpgrade: detail.needsUpgrade,
          snapshotSizeBytes: detail.snapshotSizeBytes,
          activeClients: detail.activeClients,
          readWriteUrl: urls.readWriteUrl,
          readUrl: urls.readUrl,
        },
        idleMs: detail.idleMs,
        activeTabId:
          typeof tabsPayload?.active_tab_id === "number" ? tabsPayload.active_tab_id : 0,
        tabs: Array.isArray(tabsPayload?.tabs) ? tabsPayload.tabs : [],
      };
    },

    async snapshotBrowser() {
      const record = await ensureBrowserRecord();
      const stub = env.BROWSISH.getByName(record.instance_id);
      const res = await stub.fetch(
        new Request("http://container/_browsish/snapshot", {
          method: "POST",
          headers: {
            [TRUSTED_INSTANCE_HEADER]: record.instance_id,
            [TRUSTED_MODE_HEADER]: "rw",
          },
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        snapshot?: { snapshot_id: string; size_bytes: number; updated_at: number };
      };
      if (!res.ok || !data.snapshot) {
        throw new Error(data.error || `Snapshot failed (${res.status})`);
      }
      return {
        browser: await enrichRecord(record),
        snapshot: data.snapshot,
      };
    },

    async sleepBrowser() {
      const record = await ensureBrowserRecord();
      const stub = env.BROWSISH.getByName(record.instance_id);
      const res = await stub.fetch(
        new Request("http://container/_browsish/sleep", {
          method: "POST",
          headers: {
            [TRUSTED_INSTANCE_HEADER]: record.instance_id,
            [TRUSTED_MODE_HEADER]: "rw",
          },
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        alreadyStopped?: boolean;
        snapshot?: { snapshot_id: string; size_bytes: number; updated_at: number } | null;
      };
      if (!res.ok) {
        throw new Error(data.error || `Sleep failed (${res.status})`);
      }
      return {
        browser: await enrichRecord(record),
        alreadyStopped: Boolean(data.alreadyStopped),
        snapshot: data.snapshot ?? null,
      };
    },

    async resetBrowser() {
      const record = await ensureBrowserRecord();
      await destroyInstance(env, record.instance_id);
      await bindInstanceOwner(env, record.instance_id, userSub);
      return {
        browser: await enrichRecord(record),
        reset: true,
      };
    },

    async startVideoRecording(params) {
      const record = await ensureBrowserRecord();
      const [tsHeaders] = await Promise.all([
        buildAccountTsHeaders(),
        userStub.touchBrowser(userSub).catch(() => null),
      ]);
      const recordingId = `rec_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      const stub = env.BROWSISH.getByName(record.instance_id);
      const res = await stub.fetch(
        new Request("http://container/_browsish/internal/recording/start", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TRUSTED_INSTANCE_HEADER]: record.instance_id,
            [TRUSTED_MODE_HEADER]: "rw",
            [TRUSTED_ORIGIN_HEADER]: origin,
            ...(record.start_url ? { [TRUSTED_START_URL_HEADER]: record.start_url } : {}),
            ...tsHeaders,
          },
          body: JSON.stringify({
            recordingId,
            format: params.format ?? "mp4",
            ...(params.fps !== undefined ? { fps: params.fps } : {}),
            ...(params.quality !== undefined ? { quality: params.quality } : {}),
            ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
            ...(params.maxHeight !== undefined ? { maxHeight: params.maxHeight } : {}),
            ...(params.maxDurationSec !== undefined
              ? { maxDurationSec: params.maxDurationSec }
              : {}),
          }),
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        recordingId?: string;
        format?: string;
        contentType?: string;
        fps?: number;
        quality?: number;
        maxDurationSec?: number;
        startedAt?: number;
        targetUrl?: string;
        targetTitle?: string;
      };
      if (!res.ok || !data.ok || !data.recordingId) {
        throw new Error(data.error || `Failed to start video recording (${res.status})`);
      }
      return {
        recordingId: data.recordingId,
        instanceSlug: record.slug,
        instanceId: record.instance_id,
        format: data.format ?? "mp4",
        contentType: data.contentType ?? "video/mp4",
        fps: data.fps ?? 15,
        quality: data.quality ?? 80,
        maxDurationSec: data.maxDurationSec ?? 300,
        startedAt: data.startedAt ?? Date.now(),
        targetUrl: data.targetUrl ?? "",
        targetTitle: data.targetTitle ?? "",
      };
    },

    async stopVideoRecording(params) {
      const record = await ensureBrowserRecord();
      const userPrefix = (await computeUserInstancePrefix(userSub)).replace(/-$/, "");
      const stub = env.BROWSISH.getByName(record.instance_id);
      const res = await stub.fetch(
        new Request("http://container/_browsish/internal/recording/stop", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TRUSTED_INSTANCE_HEADER]: record.instance_id,
            [TRUSTED_MODE_HEADER]: "rw",
          },
          body: JSON.stringify({
            ...(params.recordingId ? { recordingId: params.recordingId } : {}),
            r2KeyPrefix: `recordings/${userPrefix}`,
          }),
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        recordingId?: string;
        r2Key?: string;
        format?: string;
        contentType?: string;
        fps?: number;
        sizeBytes?: number;
        durationMs?: number;
        framesWritten?: number;
        cdpFramesReceived?: number;
        endedAt?: number;
      };
      if (!res.ok || !data.ok || !data.recordingId || !data.r2Key) {
        throw new Error(data.error || `Failed to stop video recording (${res.status})`);
      }

      const saved = await userStub.saveRecording({
        recording_id: data.recordingId,
        instance_id: record.instance_id,
        instance_slug: record.slug,
        instance_label: record.label,
        r2_key: data.r2Key,
        format: data.format ?? "mp4",
        content_type: data.contentType ?? "video/mp4",
        size_bytes: data.sizeBytes ?? 0,
        duration_ms: data.durationMs ?? 0,
        fps: data.fps ?? 15,
        created_at: data.endedAt ?? Date.now(),
      });
      const signed = await buildSignedRecordingUrl(saved, params.expiresInSeconds, false);
      return {
        recording: toRecordingSummary(saved),
        downloadUrl: signed.downloadUrl,
        expiresAt: signed.expiresAt,
        framesWritten: data.framesWritten ?? 0,
        cdpFramesReceived: data.cdpFramesReceived ?? 0,
      };
    },

    async listRecordings(params) {
      const limit = Math.max(1, Math.min(200, Math.round(params.limit ?? 20)));
      const [saved, browser] = await Promise.all([
        userStub.listRecordings(limit),
        userStub.getBrowser(userSub),
      ]);
      const activeRecordings: Array<{
        instanceSlug: string;
        instanceId: string;
        recordingId: string;
        format: string;
        fps: number;
        elapsedMs: number;
        framesWritten: number;
      }> = [];
      if (browser) {
        try {
          const stub = env.BROWSISH.getByName(browser.instance_id);
          const res = await stub.fetch(
            new Request("http://container/_browsish/internal/recording/status", {
              method: "GET",
              headers: {
                [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                [TRUSTED_MODE_HEADER]: "r",
              },
            }),
          );
          if (res.ok) {
            const data = (await res.json()) as {
              active?: boolean;
              recording?: {
                recordingId: string;
                format: string;
                fps: number;
                elapsedMs: number;
                framesWritten: number;
              };
            };
            if (data.active && data.recording) {
              activeRecordings.push({
                instanceSlug: browser.slug,
                instanceId: browser.instance_id,
                recordingId: data.recording.recordingId,
                format: data.recording.format,
                fps: data.recording.fps,
                elapsedMs: data.recording.elapsedMs,
                framesWritten: data.recording.framesWritten,
              });
            }
          } else {
            await res.body?.cancel();
          }
        } catch {}
      }
      return {
        recordings: saved.map(toRecordingSummary),
        activeRecordings,
      };
    },

    async getRecordingUrl(params) {
      const rec = await userStub.getRecording(params.recordingId);
      if (!rec) {
        throw new Error(
          `Recording "${params.recordingId}" not found. Call browsish_list_recordings to see saved recordings.`,
        );
      }
      const head = await env.PROFILE_MIGRATIONS.head(rec.r2_key);
      if (!head) {
        throw new Error(`Recording "${params.recordingId}" is no longer present in R2 storage.`);
      }
      const signed = await buildSignedRecordingUrl(
        rec,
        params.expiresInSeconds,
        Boolean(params.download),
      );
      return {
        recording: toRecordingSummary(rec),
        downloadUrl: signed.downloadUrl,
        expiresAt: signed.expiresAt,
      };
    },

    async deleteRecording(recordingId) {
      const deleted = await userStub.deleteRecording(recordingId);
      if (!deleted) {
        throw new Error(`Recording "${recordingId}" not found.`);
      }
      await env.PROFILE_MIGRATIONS.delete(deleted.r2_key).catch((err) =>
        console.warn(`Failed to delete recording R2 object ${deleted.r2_key}:`, err),
      );
      return { recordingId: deleted.recording_id, deleted: true };
    },

    async getTailscaleStatus(params) {
      const [publicCfg, internalCfg, browser] = await Promise.all([
        userStub.getTailscaleConfig(),
        userStub.getTailscaleInternalConfig(),
        userStub.getBrowser(userSub),
      ]);
      const browserRunning = browser
        ? await fetchContainerStatus(env, browser.instance_id).then(
            (st) => st.running && !st.needsUpgrade,
          )
        : false;

      let latestPublic = publicCfg;
      let liveSummary: TailscaleSummary | null = null;
      let egressIp: string | null = null;

      if (internalCfg.configured && browser && browserRunning) {
        const synced = await syncAccountTailscaleToRunningInstances(
          env,
          [browser],
          internalCfg,
        );
        if (synced.summary && isTailscaleSessionHealthy(synced.summary)) {
          liveSummary = synced.summary;
          egressIp = synced.egressIp;
          latestPublic = await userStub.updateCachedTailscaleInfo({
            tailnetName: synced.summary.tailnetName,
            exitNodes: synced.summary.exitNodes,
          });
        }
      }

      if (params.checkEgressIp && !egressIp && browser && browserRunning) {
        const stub = env.BROWSISH.getByName(browser.instance_id);
        const ipRes = await stub
          .fetch(
            new Request("http://container/_browsish/tailscale/ip", {
              method: "GET",
              headers: {
                [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                [TRUSTED_MODE_HEADER]: "rw",
              },
            }),
          )
          .catch(() => null);
        if (ipRes && ipRes.ok) {
          const data = (await ipRes.json().catch(() => ({}))) as { ip?: string | null };
          egressIp = data.ip ?? null;
        }
      }

      return {
        ...latestPublic,
        runningBrowsers: browserRunning ? 1 : 0,
        backendState:
          liveSummary?.backendState ??
          (latestPublic.configured ? "Configured" : "Disconnected"),
        activeExitNode: liveSummary?.activeExitNode ?? null,
        egressIp,
      };
    },

    async configureTailscale(params) {
      const keyCheck = validateTailscaleAuthKey(params.authKey);
      if (!keyCheck.ok) {
        throw new Error(keyCheck.error);
      }
      const exitCheck = validateExitNodeTarget(params.exitNode);
      if (!exitCheck.ok) {
        throw new Error(exitCheck.error);
      }

      const existing = await userStub.getTailscaleInternalConfig();
      if (!existing.configured && !keyCheck.value) {
        throw new Error(
          "Provide a reusable Tailscale auth key (tskey-auth-...) to configure Tailscale for your account",
        );
      }

      await userStub.setTailscaleConfig({
        ...(keyCheck.value ? { authKey: keyCheck.value } : {}),
        ...(params.exitNode !== undefined ? { exitNode: exitCheck.value } : {}),
      });
      const updatedInternal = await userStub.getTailscaleInternalConfig();
      let browser = await userStub.getBrowser(userSub);

      if (params.wakeIfNeeded) {
        const isRunning = browser
          ? await fetchContainerStatus(env, browser.instance_id).then(
              (st) => st.running && !st.needsUpgrade,
            )
          : false;
        if (!isRunning) {
          browser = await ensureBrowserRecord();
          const tsHeaders = await buildAccountTsHeaders();
          const stub = env.BROWSISH.getByName(browser.instance_id);
          const wakeRes = await stub.fetch(
            new Request("http://container/_browsish/internal/wake", {
              method: "POST",
              headers: {
                [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                [TRUSTED_MODE_HEADER]: "rw",
                [TRUSTED_ORIGIN_HEADER]: origin,
                ...(browser.start_url ? { [TRUSTED_START_URL_HEADER]: browser.start_url } : {}),
                ...tsHeaders,
              },
            }),
          );
          await wakeRes.body?.cancel();
        }
      }

      const synced = await syncAccountTailscaleToRunningInstances(
        env,
        browser ? [browser] : [],
        updatedInternal,
      );
      let latestPublic = await userStub.getTailscaleConfig();
      const healthySummary =
        synced.summary && isTailscaleSessionHealthy(synced.summary) ? synced.summary : null;
      if (healthySummary) {
        latestPublic = await userStub.updateCachedTailscaleInfo({
          tailnetName: healthySummary.tailnetName,
          exitNodes: healthySummary.exitNodes,
        });
      }
      return {
        ...latestPublic,
        syncedRunning: synced.syncedCount,
        backendState:
          healthySummary?.backendState ??
          (latestPublic.configured ? "Configured" : "Disconnected"),
        activeExitNode: healthySummary?.activeExitNode ?? null,
        egressIp: synced.egressIp,
        ...(synced.error ? { warning: synced.error } : {}),
      };
    },

    async disconnectTailscale() {
      await userStub.clearTailscaleConfig();
      const clearedInternal = await userStub.getTailscaleInternalConfig();
      const browser = await userStub.getBrowser(userSub);
      const synced = await syncAccountTailscaleToRunningInstances(
        env,
        browser ? [browser] : [],
        clearedInternal,
      );
      const latestPublic = await userStub.getTailscaleConfig();
      return {
        ...latestPublic,
        syncedRunning: synced.syncedCount,
        backendState: "Disconnected",
        egressIp: null,
      };
    },

    async callContainerTool(params) {
      const record = await ensureBrowserRecord();
      const [tsHeaders] = await Promise.all([
        buildAccountTsHeaders(),
        userStub.touchBrowser(userSub).catch(() => null),
      ]);

      const stub = env.BROWSISH.getByName(record.instance_id);
      const res = await stub.fetch(
        new Request("http://container/_browsish/internal/mcp/call", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TRUSTED_INSTANCE_HEADER]: record.instance_id,
            [TRUSTED_MODE_HEADER]: "rw",
            [TRUSTED_ORIGIN_HEADER]: origin,
            ...(record.start_url ? { [TRUSTED_START_URL_HEADER]: record.start_url } : {}),
            ...tsHeaders,
          },
          body: JSON.stringify({
            name: params.name,
            arguments: params.arguments,
          }),
        }),
      );

      let result: McpToolResult;
      try {
        result = (await res.json()) as McpToolResult;
      } catch {
        const rawText = await res.text().catch(() => "");
        throw new Error(
          `Playwright MCP bridge returned non-JSON (${res.status}): ${rawText.slice(0, 200)}`,
        );
      }
      return {
        instanceSlug: record.slug,
        instanceLabel: record.label,
        result,
      };
    },
  };
}

/**
 * Serves /i/<token>/...: a capability link (see capability_link.ts). A link opens within its
 * window, on its devices (device_grants.ts), or for its browser's signed-in owner.
 */
async function serveCapabilityLink(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  bouncer: BouncerClient,
  issuerHost: string,
): Promise<Response> {
  try {
    return await openCapabilityLink(request, env, ctx, url, bouncer, issuerHost);
  } catch (err) {
    if (err instanceof RateLimited) return rateLimitedResponse();
    throw err;
  }
}

async function openCapabilityLink(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  bouncer: BouncerClient,
  issuerHost: string,
): Promise<Response> {
  const rest = url.pathname.slice(3); // after "/i/"
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const spendLookup = lookupSpender(env.LOOKUP_LIMITER, request);
  const shortLink = SHORT_LINK_RE.test(token);
  const link = shortLink
    ? await resolveShortLink(linkRegistry(env), token, spendLookup)
    : await verifyLinkToken(env.SHARED_SECRET, token);
  if (!link) {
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
  const innerPath = rest.slice(slash) || "/";

  // Chat apps fetch links pasted into them: a preview card, never a grant or a browser boot.
  if (innerPath === "/" && isLinkPreviewBot(request.headers.get("user-agent"))) {
    return new Response(renderLinkPreview(), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  // The app icons are the same for every link, so they open without the link's window or grant:
  // Home Screen and notifications fetch them outside the page.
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

  // The document load ("/") may refresh the Bouncer session, and its response carries the new
  // cookie; other requests read the session without calling Bouncer. Bouncer trouble never breaks
  // the browser itself.
  const setCookies: string[] = [];
  let session: BouncerUser | null = null;
  try {
    const resolved = await bouncer.getSession(request, { refresh: innerPath === "/" });
    if (resolved.user && !resolved.user.waitlisted) session = resolved.user;
    setCookies.push(...resolved.setCookie);
  } catch (err) {
    console.error("Could not read the Bouncer session for an instance request:", err);
  }
  const ownedBySession = session
    ? await isOwnedUserInstanceId(session.sub, link.instanceId)
    : false;

  const isPageLoad = innerPath === "/";
  const isTokenRequest = innerPath === TOKEN_PATH;
  if (isTokenRequest && request.method !== "POST") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: { Allow: "POST", "Referrer-Policy": "no-referrer" },
    });
  }
  // Another site's page may not refresh this browser's credentials (curl and agents send no Origin).
  const origin = request.headers.get("origin");
  if (isTokenRequest && origin !== null && origin !== url.origin) {
    return new Response("Forbidden\n", { status: 403, headers: { "Referrer-Policy": "no-referrer" } });
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  // Anything loading the page but a web browser (curl, scripts, agents) gets agent_guide.ts's text.
  const agentPageLoad =
    isPageLoad && request.method === "GET" && !isBrowserNavigation(request.headers);
  const admission = await admitLink(
    {
      secret: env.SHARED_SECRET,
      token,
      link,
      grants: deviceGrantBackend(env, link.instanceId, spendLookup),
    },
    {
      kind: isTokenRequest ? "token" : isPageLoad && request.method === "GET" ? "page" : "other",
      cookieHeader: request.headers.get("cookie"),
      accessParam: url.searchParams.get(ACCESS_TOKEN_PARAM),
      grantParam: url.searchParams.get(DEVICE_GRANT_PARAM),
      bodyGrant: isTokenRequest ? await readBodyGrant(request) : null,
      directLaunch: fetchSite !== "cross-site" && fetchSite !== "same-site",
      ownedBySession,
      secure: url.protocol === "https:",
    },
  );
  setCookies.push(...admission.setCookies);
  // The link made a device: keep its record once its window closes (link_registry.ts).
  if (shortLink && admission.admitted && admission.source === "window" && admission.tokens) {
    ctx.waitUntil(
      linkRegistry(env)
        .markOpened(shardOfLink(token), token)
        .catch((err) => console.error("Could not mark a link opened:", err)),
    );
  }

  if (isTokenRequest) {
    const fromCookies = carriesDeviceCookies(request.headers.get("cookie"));
    return appendSetCookie(deviceTokenResponse(admission, fromCookies), setCookies);
  }

  if (!admission.admitted && admission.unavailable) {
    return appendSetCookie(
      new Response("The link's devices cannot be checked right now. Try again shortly.\n", {
        status: 503,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Retry-After": "5",
        },
      }),
      setCookies,
    );
  }
  if (!admission.admitted) {
    return appendSetCookie(
      agentPageLoad
        ? new Response(
            renderExpiredLinkText({ origin: url.origin, token, ttlMinutes: LINK_TTL_SEC / 60 }),
            { status: 403, headers: agentTextHeaders() },
          )
        : isPageLoad
        ? renderExpiredLinkPage({ ttlMinutes: LINK_TTL_SEC / 60, linkPath: `/i/${token}/` })
        : new Response("This link has expired\n", {
            status: 403,
            headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
          }),
      setCookies,
    );
  }

  if (agentPageLoad) {
    const guide = renderAgentGuide({
      origin: url.origin,
      token,
      instanceId: link.instanceId,
      mode: link.mode,
      tab: link.tab,
      site: link.site,
      opensUntil: link.opensUntil,
      tokens: admission.tokens,
      isDevice: admission.device !== null,
    });
    return appendSetCookie(new Response(guide, { headers: agentTextHeaders() }), setCookies);
  }

  // A Home Screen launch: its grant now lives in cookies, so drop it from the address.
  if (isPageLoad && url.searchParams.has(DEVICE_GRANT_PARAM)) {
    const cleanUrl = new URL(url);
    cleanUrl.searchParams.delete(DEVICE_GRANT_PARAM);
    return appendSetCookie(
      new Response(null, {
        status: 302,
        headers: {
          Location: cleanUrl.toString(),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      }),
      setCookies,
    );
  }

  // The response carries the device's new credentials, whatever becomes of the request: its
  // grant was just replaced, and a device left with the old one loses the link.
  let res: Response;
  try {
    res = await serveInstance({
      request,
      env,
      url,
      token,
      link,
      innerPath,
      session,
      ownedBySession,
      issuerHost,
      device: admission.device,
      accessExpiresAt: admission.accessExpiresAt,
    });
  } catch (err) {
    console.error(`[${link.instanceId}] Could not serve a link request:`, err);
    res = new Response("The browser could not be reached. Try again shortly.\n", {
      status: 502,
      headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  }
  return appendSetCookie(res, setCookies);
}

/** A browser's device grants (device_grants.ts), in its Durable Object. */
/**
 * A browser's device grants (device_grants.ts), in its Durable Object. Access tokens it vouched
 * for are cached for ACCESS_CACHE_MS (so a revoked device's last ones may work that much longer);
 * any other access token or grant looked up costs `spendLookup` (lookup_guard.ts).
 */
function deviceGrantBackend(
  env: Env,
  instanceId: string,
  spendLookup: () => Promise<void>,
): DeviceGrantBackend {
  const browser = () => env.BROWSISH.getByName(instanceId);
  return {
    issue: (key) => browser().issueDeviceGrant(key),
    refresh: async (key, presented, presentedBy) => {
      await spendLookup();
      return browser().refreshDeviceGrant(key, presented, presentedBy);
    },
    checkAccess: async (key, access) => {
      const cacheKey = `${key}:${access}`;
      const cached = cachedAccess.get(cacheKey);
      if (cached && cached.until > Date.now() && cached.expiresAt * 1000 > Date.now()) {
        return { family: cached.family, expiresAt: cached.expiresAt };
      }
      await spendLookup();
      const found = await browser().checkDeviceAccess(key, access);
      if (found) {
        if (cachedAccess.size >= MAX_CACHED_ACCESS) cachedAccess.clear();
        cachedAccess.set(cacheKey, { ...found, until: Date.now() + ACCESS_CACHE_MS });
      }
      return found;
    },
    homeScreenGrant: (key, parent, presentedGrants) =>
      browser().homeScreenDeviceGrant(key, parent, presentedGrants),
  };
}

const ACCESS_CACHE_MS = 60 * 1000;
const MAX_CACHED_ACCESS = 4096;
const cachedAccess = new Map<string, { family: string; expiresAt: number; until: number }>();

/** The device grant in a TOKEN_PATH request's body (`refresh_token`, as a form or JSON). */
async function readBodyGrant(request: Request): Promise<string | null> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const body = (await request.json()) as { refresh_token?: unknown } | null;
      return typeof body?.refresh_token === "string" ? body.refresh_token : null;
    }
    if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
      const value = (await request.formData()).get("refresh_token");
      return typeof value === "string" ? value : null;
    }
  } catch {
    // A malformed body carries no grant.
  }
  return null;
}

/**
 * TOKEN_PATH's answer, OAuth style. The tokens go in the body for an agent that sent its grant in
 * the body, or a client becoming a device with no cookies of the link yet. A cookie client (a
 * browser page, curl with a jar) has them in its cookies, out of reach of scripts.
 */
function deviceTokenResponse(admission: Admission, fromCookies: boolean): Response {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  if (!admission.admitted && admission.unavailable) {
    return Response.json(
      { error: "temporarily_unavailable", error_description: "Try again shortly." },
      { status: 503, headers: { ...headers, "Retry-After": "5" } },
    );
  }
  if (!admission.admitted) {
    return Response.json(
      {
        error: "invalid_grant",
        error_description:
          "This client holds no live device grant for the link: it expired, was revoked, or was " +
          "never issued. Ask whoever shared the link for a new one.",
      },
      { status: 401, headers },
    );
  }
  if (!admission.tokens) {
    return Response.json(
      { error: "temporarily_unavailable", error_description: "Try again shortly." },
      { status: 503, headers: { ...headers, "Retry-After": "5" } },
    );
  }
  const { tokens, source } = admission;
  const now = Math.floor(Date.now() / 1000);
  const inBody = source === "body" || (source !== "cookie" && !fromCookies);
  return Response.json(
    {
      ...(inBody ? { access_token: tokens.access } : {}),
      expires_in: tokens.accessExpiresAt - now,
      ...(inBody ? { refresh_token: tokens.grant } : {}),
      refresh_token_expires_in: tokens.grantExpiresAt - now,
    },
    { headers },
  );
}

/**
 * Serves /b/...: the signed-in owner's Chromium browser, authenticated strictly by the Bouncer
 * session cookie (never a bearer capability token in the URL). Copying /b/ from the address bar
 * cannot share the owner's session; explicit sharing happens only via the Share menu buttons
 * (/_browsish/share-links), which mint tab-scoped /i/<token>/ links.
 */
async function serveOwnerBrowser(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  bouncer: BouncerClient,
  issuerHost: string,
): Promise<Response> {
  if (url.pathname === "/b") {
    const redirectUrl = new URL(request.url);
    redirectUrl.pathname = "/b/";
    return new Response(null, {
      status: 302,
      headers: {
        Location: redirectUrl.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  const innerPath = url.pathname.slice(2) || "/";

  // App icons are identical for every user and fetched outside the page's cookie context on iOS.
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

  const isPageLoad = innerPath === "/" && request.method === "GET";
  const resolved = await bouncer.getSession(request, { refresh: isPageLoad });
  const setCookies = [...resolved.setCookie];
  if (!resolved.user) {
    const isWsOrApi =
      innerPath === "/ws" ||
      innerPath === "/media-stream" ||
      innerPath.startsWith("/api/") ||
      innerPath.startsWith("/_browsish/") ||
      (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
    if (isWsOrApi || (!isPageLoad && innerPath !== "/u" && !innerPath.startsWith("/u/"))) {
      return appendSetCookie(
        new Response("Authentication required\n", {
          status: 401,
          headers: {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        }),
        setCookies,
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
      setCookies,
    );
  }

  if (resolved.user.waitlisted) {
    return appendSetCookie(
      isPageLoad
        ? renderWaitlistPage({ session: resolved.user, issuerHost })
        : new Response("Account is on the waitlist\n", {
            status: 403,
            headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
          }),
      setCookies,
    );
  }

  if (isPageLoad) {
    const quota = await ensureUserQuota(env, resolved.user);
    if (quota.tier === "trial" && quota.exhausted) {
      return appendSetCookie(renderQuotaExceededPage(quota), setCookies);
    }
  }

  const userStub = env.BROWSISH_USERS.getByName(resolved.user.sub);
  const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
  if (!ensured.ok) {
    return appendSetCookie(
      new Response(ensured.error + "\n", {
        status: ensured.status,
        headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      }),
      setCookies,
    );
  }
  if (ensured.created) {
    await bindInstanceOwner(env, ensured.instance.instance_id, resolved.user.sub);
  }
  if (isPageLoad) {
    ctx.waitUntil(userStub.touchBrowser(resolved.user.sub).catch(() => null));
    const loopinOrigin = resolveLoopinOrigin(env, url.origin, bouncer.privateApp);
    if (loopinOrigin && !resolved.actor) {
      const containerStub = env.BROWSISH.getByName(ensured.instance.instance_id);
      const user = resolved.user;
      ctx.waitUntil(
        (async () => {
          try {
            if (!(await containerStub.needsLoopinAuth(user.sub))) return;
            const exchanged = await bouncer.exchangeSessionForApp(request, {
              resource: loopinOrigin,
            });
            await containerStub.setLoopinAuth({
              user: {
                sub: user.sub,
                ...(user.name ? { name: user.name } : {}),
                ...(user.avatar?.url ? { avatarUrl: user.avatar.url } : {}),
                role: user.role,
                roles: user.roles,
                permissions: user.permissions,
                appRole: user.appRole,
                isAdmin: user.isAdmin,
                waitlisted: user.waitlisted,
                act: null,
              },
              accessToken: exchanged.accessToken,
              expiresAt: Date.now() + exchanged.expiresIn * 1000,
            });
          } catch {
            // Best-effort: sessions signed in before unified delegation or transient Bouncer
            // outages never block loading /b/.
          }
        })(),
      );
    }
  }

  let res: Response;
  try {
    res = await serveInstance({
      request,
      env,
      url,
      basePath: "/b/",
      token: null,
      link: {
        mode: "rw",
        instanceId: ensured.instance.instance_id,
        startUrl: ensured.instance.start_url,
        tab: null,
        site: null,
      },
      innerPath,
      session: resolved.user,
      ownedBySession: true,
      issuerHost,
      device: null,
      accessExpiresAt: null,
    });
  } catch (err) {
    console.error(`[${ensured.instance.instance_id}] Could not serve owner browser request:`, err);
    res = new Response("The browser could not be reached. Try again shortly.\n", {
      status: 502,
      headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  }
  return appendSetCookie(res, setCookies);
}

/** Answers a request under an opened link or /b/: edge-served PWA files, or the browser's own DO. */
async function serveInstance(params: {
  request: Request;
  env: Env;
  url: URL;
  basePath?: string;
  token: string | null;
  link: Capability;
  innerPath: string;
  /** The signed-in (not waitlisted) Bouncer user, if any. */
  session: BouncerUser | null;
  ownedBySession: boolean;
  issuerHost: string;
  /** The link's device making the request, if it is one. */
  device: string | null;
  /** When the device's access token runs out (Unix seconds), if known. */
  accessExpiresAt: number | null;
}): Promise<Response> {
  const { request, env, url, token, innerPath, session, ownedBySession, issuerHost } = params;
  const { mode, instanceId, startUrl, tab, site } = params.link;
  const basePath = params.basePath ?? `/i/${token}/`;

  // Block internal DO control routes from ever being reached via capability URLs.
  if (innerPath.startsWith("/_browsish/internal/")) {
    return new Response("Forbidden\n", {
      status: 403,
      headers: { "Referrer-Policy": "no-referrer" },
    });
  }
  if (
    request.method === "POST" &&
    (innerPath === "/_browsish/sleep" || innerPath === "/_browsish/update")
  ) {
    const reqOrigin = request.headers.get("origin");
    if (reqOrigin !== null && reqOrigin !== url.origin) {
      return new Response("Forbidden\n", {
        status: 403,
        headers: { "Referrer-Policy": "no-referrer" },
      });
    }
  }
  if (tab && !tabLinkReaches(request.method, innerPath)) {
    return new Response("A tab link shows its tab only\n", {
      status: 403,
      headers: { "Referrer-Policy": "no-referrer" },
    });
  }

  // Direct-open URL shortcut inside a read-write instance link: /i/<token>/u/<url> -> /i/<token>/?url=<encoded>
  if ((innerPath === "/u" || innerPath.startsWith("/u/")) && request.method === "GET") {
    if (mode !== "rw" || tab) {
      return new Response("Forbidden\n", {
        status: 403,
        headers: { "Referrer-Policy": "no-referrer" },
      });
    }
    const targetUrl = parseShortcutTargetUrl(url, `${basePath}u/`);
    if (!targetUrl) {
      return shortcutUsageResponse();
    }
    const dest = new URL(url.origin);
    dest.pathname = basePath;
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

  // Fresh links for the Share buttons, minted per click: a link copied from the page would have
  // expired by the time a page open for a while shares it. Shared links reach one tab: a tab
  // link's own, else the tab the browser shows. They are locked to the site that tab is on
  // unless asked not to (?site=any); a locked tab link shares its own lock, never a wider one.
  if (innerPath === SHARE_LINKS_PATH && request.method === "GET") {
    // A whole-browser viewer names the tab it shows (?tab=); it may reach any tab anyway.
    const shown = url.searchParams.get("tab");
    const found =
      tab && site
        ? { tab, site, error: null }
        : await shareTarget(
            env,
            instanceId,
            tab ? { key: tab } : { shownTab: shown && /^[1-9][0-9]{0,9}$/.test(shown) ? Number(shown) : null },
            url.searchParams.get("site") !== "any",
          );
    if (!found.tab) {
      return Response.json(
        { error: "no_tab", message: found.error },
        { status: 409, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
      );
    }
    const target = { instanceId, startUrl, tab: found.tab, site: found.site };
    const reqMode = url.searchParams.get("mode");
    const wantRead = reqMode !== "rw";
    const wantWrite = mode === "rw" && reqMode !== "r";
    const [readUrl, readWriteUrl] = await Promise.all([
      wantRead
        ? mintShortLinkUrl(linkRegistry(env), url.origin, { ...target, mode: "r" })
        : Promise.resolve(null),
      wantWrite
        ? mintShortLinkUrl(linkRegistry(env), url.origin, { ...target, mode: "rw" })
        : Promise.resolve(null),
    ]);
    // Register the shared tab group in the container right away so the owner sees the
    // group pill + inline "+" button immediately, even before the first guest connects.
    const tabIdPart = Number(found.tab.split(".")[1]);
    if (Number.isInteger(tabIdPart) && tabIdPart > 0) {
      await env.BROWSISH.getByName(instanceId)
        .fetch(
          new Request("http://container/api/tab-groups", {
            method: "POST",
            headers: {
              [TRUSTED_INSTANCE_HEADER]: instanceId,
              [TRUSTED_MODE_HEADER]: "rw",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tab_id: tabIdPart, site: found.site }),
          }),
        )
        .catch(() => {});
    }
    return Response.json(
      { readUrl, readWriteUrl, site: found.site },
      { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
    );
  }

  // Lists tabs of the running browser boot that currently have active share links so the
  // left tab sidebar can mark them clearly even when no recipient is connected yet.
  if (innerPath === SHARED_TABS_PATH && request.method === "GET") {
    const res = await env.BROWSISH.getByName(instanceId)
      .fetch(
        new Request("http://container/_browsish/internal/tabs", {
          headers: { [TRUSTED_INSTANCE_HEADER]: instanceId, [TRUSTED_MODE_HEADER]: "r" },
        }),
      )
      .catch(() => null);
    const info = res?.ok
      ? ((await res.json().catch(() => null)) as { running?: boolean; boot_id?: string | null } | null)
      : null;
    const bootId = info?.running && typeof info.boot_id === "string" ? info.boot_id : null;
    const registry = linkRegistry(env);
    const tabs =
      bootId && registry.listSharedTabs
        ? await registry.listSharedTabs(shardOfInstance(instanceId), instanceId, bootId)
        : [];
    return Response.json(
      { bootId, tabs },
      { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
    );
  }

  // Edge-served PWA assets (instant response without waking the container!)
  if (innerPath === "/manifest.webmanifest") {
    if (mode !== "rw") {
      return new Response("Home Screen install requires a read-write link\n", {
        status: 403,
        headers: { "Referrer-Policy": "no-referrer" },
      });
    }
    const manifestStartUrl = token
      ? await homeScreenStartUrl(
          env.SHARED_SECRET,
          token,
          deviceGrantBackend(env, instanceId, async () => {}),
          params.device,
          request.headers.get("cookie"),
        )
      : basePath;
    return new Response(renderManifest(basePath, instanceId, manifestStartUrl), {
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
  // "Report a problem": taken here, in the stateless Worker (report_intake.ts). Pressing Report
  // freezes Chromium's frames of the moment first (`api/reports/freeze`).
  if ((innerPath === "/api/reports" || innerPath === "/api/reports/freeze") && request.method === "POST") {
    const stub = env.BROWSISH.getByName(instanceId);
    const internal = (path: string, body?: unknown) =>
      stub.fetch(
        new Request(`http://container${path}`, {
          method: "POST",
          headers: {
            [TRUSTED_INSTANCE_HEADER]: instanceId,
            [TRUSTED_MODE_HEADER]: mode,
            ...(tab ? { [TRUSTED_TAB_HEADER]: tab } : {}),
            ...(tab && site ? { [TRUSTED_SITE_HEADER]: site } : {}),
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    if (innerPath === "/api/reports/freeze") {
      const body = (await request.json().catch(() => ({}))) as { tabId?: unknown };
      const res = await internal("/_browsish/internal/report-freeze", { tabId: body.tabId });
      return new Response(res.body, {
        status: res.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    return receiveReport(request, {
      bucket: env.PROFILE_MIGRATIONS,
      instance: { instanceId, mode, tabLink: Boolean(tab) },
      reporter: session?.sub ?? null,
      admit: async () => (await internal("/_browsish/internal/report-admit")).ok,
      browserSide: async (reportId, viewer) => {
        const res = await internal("/_browsish/internal/report-browser", {
          reportId,
          tabId: reportedTabId(viewer),
          includeVisuals: viewer.includeVisuals,
          includePage: viewer.includePage,
          chromiumFreeze: viewer.chromiumFreeze ?? null,
        });
        if (!res.ok) throw new Error(`the browser's side of the report failed: ${res.status}`);
        return res.json();
      },
      nowMs: Date.now(),
    });
  }

  // Forward stripped path to the instance's own Durable Object, without the link's credentials.
  const innerUrl = new URL(request.url);
  innerUrl.pathname = innerPath;
  innerUrl.searchParams.delete(DEVICE_GRANT_PARAM);
  innerUrl.searchParams.delete(ACCESS_TOKEN_PARAM);
  const doRequest = new Request(innerUrl, request);
  doRequest.headers.set(TRUSTED_INSTANCE_HEADER, instanceId);
  doRequest.headers.set(TRUSTED_MODE_HEADER, mode);
  doRequest.headers.set(TRUSTED_ORIGIN_HEADER, url.origin);
  doRequest.headers.set(TRUSTED_BASE_PATH_HEADER, basePath);
  doRequest.headers.delete(TRUSTED_TS_VERSION_HEADER);
  doRequest.headers.delete(TRUSTED_TS_AUTHKEY_HEADER);
  doRequest.headers.delete(TRUSTED_TS_EXIT_NODE_HEADER);
  doRequest.headers.delete(TRUSTED_ISP_MODE_HEADER);
  doRequest.headers.delete(TRUSTED_OWNER_SUB_HEADER);
  doRequest.headers.delete(TRUSTED_VIEWER_NAME_HEADER);
  doRequest.headers.delete(TRUSTED_VIEWER_AVATAR_HEADER);
  doRequest.headers.delete(TRUSTED_VIEWER_SUB_HEADER);
  if (session) {
    doRequest.headers.set(TRUSTED_VIEWER_SUB_HEADER, session.sub);
    const rawName = formatBouncerDisplayName(session);
    if (rawName) {
      doRequest.headers.set(TRUSTED_VIEWER_NAME_HEADER, rawName);
    }
    if (session.avatar) {
      doRequest.headers.set(TRUSTED_VIEWER_AVATAR_HEADER, JSON.stringify(session.avatar));
    }
  }
  if (tab) {
    doRequest.headers.set(TRUSTED_TAB_HEADER, tab);
  } else {
    doRequest.headers.delete(TRUSTED_TAB_HEADER);
  }
  if (tab && site) {
    doRequest.headers.set(TRUSTED_SITE_HEADER, site);
  } else {
    doRequest.headers.delete(TRUSTED_SITE_HEADER);
  }
  // The link's credentials are the Worker's business; the browser never needs them.
  const forwardedCookies = withoutDeviceCredentials(request.headers.get("cookie"));
  if (forwardedCookies) {
    doRequest.headers.set("cookie", forwardedCookies);
  } else {
    doRequest.headers.delete("cookie");
  }
  const queryStartUrl =
    innerPath === "/" && mode === "rw" && !tab && url.searchParams.has("url")
      ? normalizeShortcutUrl(url.searchParams.get("url") ?? "")
      : null;
  const effectiveStartUrl = startUrl || queryStartUrl;
  if (effectiveStartUrl) {
    doRequest.headers.set(TRUSTED_START_URL_HEADER, effectiveStartUrl);
  } else {
    doRequest.headers.delete(TRUSTED_START_URL_HEADER);
  }
  doRequest.headers.set("x-forwarded-proto", url.protocol.replace(/:$/, ""));
  doRequest.headers.set("x-forwarded-host", url.host);
  doRequest.headers.set("x-forwarded-prefix", basePath.replace(/\/$/, ""));

  // If a signed-in user opens a read-write browser, pass their account-wide Tailscale
  // config so every browser automatically inherits it without per-browser setup.
  if (
    mode === "rw" &&
    !tab &&
    session &&
    (innerPath === "/" ||
      innerPath === "/ws" ||
      innerPath === "/_browsish/boot" ||
      innerPath === "/_browsish/update")
  ) {
    const userAccountStub = env.BROWSISH_USERS.getByName(session.sub);
    const [acctTs, acctIsp] = await Promise.all([
      userAccountStub.getTailscaleInternalConfig().catch(() => null),
      userAccountStub.getIspEgressConfig().catch(() => null),
    ]);
    if (ownedBySession) {
      await ensureUserQuota(env, session).catch(() => {});
      doRequest.headers.set(TRUSTED_OWNER_SUB_HEADER, session.sub);
    }
    if (acctIsp) {
      doRequest.headers.set(TRUSTED_ISP_MODE_HEADER, acctIsp.mode);
    }
    if (acctTs && acctTs.version > 0) {
      doRequest.headers.set(TRUSTED_TS_VERSION_HEADER, String(acctTs.version));
      doRequest.headers.set(TRUSTED_TS_AUTHKEY_HEADER, acctTs.authKey);
      doRequest.headers.set(TRUSTED_TS_EXIT_NODE_HEADER, acctTs.exitNode);
    }
  }

  const stub = env.BROWSISH.getByName(instanceId);
  const res = await stub.fetch(doRequest);

  // Preserve WebSocket 101 upgrades untouched.
  if (res.status === 101) {
    return res;
  }

  // Pass the boot and tab-closed pages through without injecting the browser chrome snippet.
  if (res.headers.get(STANDALONE_PAGE_HEADER) === "1") {
    const headers = new Headers(res.headers);
    headers.delete(STANDALONE_PAGE_HEADER);
    return new Response(res.body, { status: res.status, headers });
  }

  // Wrap the dedicated HTTP/3 media stream in the Edge Worker's adaptive backpressure
  // shedder right next to the user so slow last-mile links drop temporal layers cleanly
  // without blocking the vector UI WebSocket.
  if (innerPath === "/media-stream" && res.status === 200 && res.body) {
    const headers = new Headers(res.headers);
    headers.set("Content-Type", "application/octet-stream");
    headers.set("Cache-Control", "no-store");
    headers.set("X-Accel-Buffering", "no");
    return new Response(createAdaptiveMediaStream(res.body), {
      status: 200,
      headers,
    });
  }

  // Inject Share Read / Share Write controls + /api/ base-path shim into the main HTML page.
  const contentType = res.headers.get("content-type") ?? "";
  if (innerPath === "/" && contentType.includes("text/html")) {
    const origin = url.origin;
    const html = await res.text();
    const pwaHeadTags =
      (mode === "rw" && !tab
        ? `<link rel="manifest" href="${basePath}manifest.webmanifest" crossorigin="use-credentials" />\n` +
          `<link rel="apple-touch-icon" sizes="180x180" href="${basePath}icon-180.png" />\n`
        : "") +
      `<style>@media (max-width: 600px), (pointer: coarse) and (max-height: 520px) { #app { padding-top: env(safe-area-inset-top, 0px); } }</style>\n`;
    let trackedRecord: UserInstanceRecord | null = null;
    let accountInfo: {
      identity: string;
      avatarUrl: string | null;
      isAdmin: boolean;
      issuerHost: string;
      mcpUrl: string;
      trialLabel: string | null;
      trialExhausted: boolean;
    } | null = null;
    let needsUpgrade = false;
    let browserViewport: StoredViewportState | null = null;
    const statusPromise =
      mode === "rw" && !tab
        ? fetchContainerStatus(env, instanceId).catch(() => null)
        : Promise.resolve(null);
    if (session) {
      const userStub = env.BROWSISH_USERS.getByName(session.sub);
      const [rec, quota, status] = await Promise.all([
        // A shared tab does not add the browser to a visitor's list.
        mode === "rw" && !tab
          ? userStub
              .recordBrowserVisit({ userSub: session.sub, instanceId })
              .catch(() => null)
          : userStub.getInstanceById(instanceId).catch(() => null),
        ensureUserQuota(env, session).catch(() => null),
        statusPromise,
      ]);
      trackedRecord = rec;
      needsUpgrade = Boolean(status?.needsUpgrade);
      browserViewport = status?.viewport ?? null;
      const identity =
        formatBouncerDisplayName(session) ||
        (session.sub.length > 18 ? `${session.sub.slice(0, 14)}…` : session.sub);
      const trialLabel =
        quota && quota.tier === "trial"
          ? quota.exhausted
            ? `Trial ended`
            : `${formatRemainingDuration(quota.remainingMs ?? 0)} left`
          : null;
      accountInfo = {
        identity,
        avatarUrl: session.avatar?.url ?? null,
        isAdmin: Boolean(session.isAdmin),
        issuerHost,
        mcpUrl: `${origin.replace(/\/+$/, "")}/mcp`,
        trialLabel,
        trialExhausted: Boolean(quota && quota.tier === "trial" && quota.exhausted),
      };
    } else {
      const status = await statusPromise;
      needsUpgrade = Boolean(status?.needsUpgrade);
      browserViewport = status?.viewport ?? null;
    }
    const snippet = buildInjectedClientSnippet({
      basePath,
      mode,
      instanceId,
      instanceLabel: trackedRecord?.label ?? null,
      shareLinksPath: `${basePath}${SHARE_LINKS_PATH.slice(1)}`,
      sharedTabsPath: tab ? null : `${basePath}${SHARED_TABS_PATH.slice(1)}`,
      tabLink: Boolean(tab),
      linkSite: tab ? site : null,
      linkTtlMinutes: LINK_TTL_SEC / 60,
      tokenPath: token ? `${basePath}${TOKEN_PATH.slice(1)}` : "",
      accessExpiresIn:
        params.accessExpiresAt === null
          ? null
          : params.accessExpiresAt - Math.floor(Date.now() / 1000),
      accessRefreshLeadSec: ACCESS_REFRESH_LEAD_SEC,
      hasDashboard: Boolean(session),
      account: accountInfo,
      needsUpgrade,
      browserViewport,
      resizeCooldownMs: RESIZE_SUGGESTION_COOLDOWN_MS,
    });
    const injectedHtml = html.replace(
      /(<script\b[^>]*\bsrc="\.\/assets\/index-[^"?]+\.js)(")/,
      "$1?v=sw1$2",
    );
    const injected = injectedHtml.includes("</head>")
      ? injectedHtml.replace("</head>", `${pwaHeadTags}${snippet}\n</head>`)
      : `${pwaHeadTags}${snippet}\n${injectedHtml}`;

    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", "no-store");
    return new Response(injected, { status: res.status, headers });
  }

  if (
    innerPath.startsWith("/assets/index-") &&
    innerPath.endsWith(".js") &&
    res.status === 200
  ) {
    const originalJs = await res.text();
    const patchedJs = shimSoftwareCanvasFallback(originalJs);
    const headers = new Headers(res.headers);
    headers.set("Referrer-Policy", "no-referrer");
    if (patchedJs !== originalJs) {
      headers.delete("content-length");
      headers.delete("etag");
      headers.set("Cache-Control", "no-store");
    }
    return new Response(patchedJs, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  // Add no-referrer on all other responses under /i/<token>/ so capability URLs never leak.
  const headers = new Headers(res.headers);
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * /admin/reports: the problem report list, one report, its files, its status, and a replay of
 * its recording in the admin's own browser (whose client serves replay.html). Admins only.
 */
async function serveAdminReports(
  request: Request,
  env: Env,
  url: URL,
  bouncer: BouncerClient,
  issuerHost: string,
): Promise<Response> {
  const resolved = await bouncer.getSession(request);
  const reply = (res: Response) => appendSetCookie(res, resolved.setCookie);
  const user = resolved.user;
  if (!user) {
    return reply(
      renderLoginPage({
        issuerHost,
        waitlist: bouncer.policy.waitlist === true,
        newUserLimitMinutes: parseNewUserLimitMinutes(env.BROWSISH_NEW_USER_LIMIT_MINUTES),
        errorMessage: null,
        returnTo: url.pathname + url.search,
      }),
    );
  }
  if (!user.isAdmin) {
    return reply(new Response("Problem reports are for admins\n", { status: 403 }));
  }
  const bucket = env.PROFILE_MIGRATIONS;
  const rest = url.pathname.slice(ADMIN_REPORTS_PATH.length).split("/").filter(Boolean);

  if (rest.length === 0 && request.method === "GET") {
    const asked = url.searchParams.get("status");
    const filter = asked === "resolved" || asked === "all" ? asked : "open";
    const { reports, cursor } = await listReports(bucket, {
      status: filter === "all" ? undefined : filter,
      limit: 50,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return reply(renderReportList({ reports, filter, nextCursor: cursor }));
  }

  const id = parseReportRef(rest[0] ?? "");
  if (!id) return reply(new Response("Not found\n", { status: 404 }));
  const base = `${ADMIN_REPORTS_PATH}/${id}`;

  if (rest.length === 1 && request.method === "GET") {
    const report = await getReport(bucket, id);
    if (!report) return reply(new Response("No such report\n", { status: 404 }));
    return reply(
      renderReportDetail({
        report,
        fileHref: (name) => `${base}/files/${name}`,
        replayHref: report.files["recording.brec.gz"] ? `${base}/replay` : null,
        chromiumFrameHref: (seq) => `${base}/chromium-frame/${seq}`,
      }),
    );
  }

  // Chromium's frame of the moment the viewer's scene `seq` showed, from chromium.brf.
  if (rest.length === 3 && rest[1] === "chromium-frame" && request.method === "GET") {
    const seq = Number(rest[2]);
    const obj = Number.isSafeInteger(seq) ? await getReportFile(bucket, id, "chromium.brf") : null;
    const bytes = obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    const parsed = bytes ? parseChromiumFrames(bytes) : null;
    const frame = parsed ? chromiumFrameFor(parsed.frames, seq) : null;
    if (!bytes || !frame) return reply(new Response("No Chromium frame\n", { status: 404 }));
    return reply(
      new Response(chromiumFrameJpeg(bytes, frame), {
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          "X-Chromium-Scene": String(frame.sceneSeq),
        },
      }),
    );
  }

  if (rest.length === 3 && rest[1] === "files" && isReportFileName(rest[2])) {
    const name = rest[2];
    return reply(
      await serveR2Download(request, bucket, {
        key: reportFileKey(id, name),
        contentType: REPORT_FILES[name].contentType,
        filename: `${id}-${name}`,
        attachment: name === "page.mhtml",
      }),
    );
  }

  if (rest.length === 2 && rest[1] === "status" && request.method === "POST") {
    if (!isSameOriginMutation(request, url)) {
      return reply(new Response("Cross-origin request rejected\n", { status: 403 }));
    }
    const form = await request.formData();
    const status = form.get("status");
    if (status !== "open" && status !== "resolved") {
      return reply(new Response("Bad status\n", { status: 400 }));
    }
    const note = String(form.get("note") ?? "");
    const updated = await setReportStatus(bucket, id, status, note, user.sub, new Date().toISOString());
    if (!updated) return reply(new Response("No such report\n", { status: 404 }));
    return reply(new Response(null, { status: 303, headers: { Location: base } }));
  }

  if (rest.length === 2 && rest[1] === "replay" && request.method === "GET") {
    // It may start the admin's browser: only from this site's own pages, not a link elsewhere.
    if (request.headers.get("sec-fetch-site") !== "same-origin") {
      return reply(new Response(null, { status: 303, headers: { Location: base } }));
    }
    // The admin's own browser serves the replay viewer; it fetches the recording back from here.
    const ensured = await env.BROWSISH_USERS.getByName(user.sub).ensureBrowser({ userSub: user.sub });
    if (!ensured.ok) return reply(new Response(`${ensured.error}\n`, { status: ensured.status }));
    if (ensured.created) await bindInstanceOwner(env, ensured.instance.instance_id, user.sub);
    const viewer = new URL("/b/replay.html", url.origin);
    viewer.searchParams.set("src", `${base}/files/recording.brec.gz`);
    // Open on the frame the viewer marked, with the region outlined, and Chromium's frames.
    const report = await getReport(bucket, id);
    for (const [key, value] of Object.entries(replayMarkParams(report?.viewer.mark))) {
      viewer.searchParams.set(key, value);
    }
    if (report?.files["chromium.brf"]) viewer.searchParams.set("chromium", `${base}/files/chromium.brf`);
    return reply(
      new Response(null, {
        status: 302,
        headers: { Location: viewer.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      }),
    );
  }

  return reply(new Response("Not found\n", { status: 404 }));
}

const RECORDING_DOWNLOAD_PATH = "/api/recordings/download/";

/** The R2 object a signed download link's path names, or null when the link is not valid. */
async function resolveSignedDownload(
  secret: string,
  pathname: string,
): Promise<SignedDownload | null> {
  if (pathname.startsWith(REPORT_FILE_PATH)) {
    return resolveReportFileLink(secret, pathname.slice(REPORT_FILE_PATH.length));
  }
  const payload = await verifyRecordingDownloadToken(
    secret,
    pathname.slice(RECORDING_DOWNLOAD_PATH.length),
  );
  return payload && { key: payload.r2Key, contentType: payload.contentType, filename: payload.filename };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const bouncer = bouncerClientFor(env, url.origin);
    const issuerHost = new URL(bouncer.issuer).host;

    if (url.pathname === PRIVACY_PATH && (request.method === "GET" || request.method === "HEAD")) {
      return renderPrivacyPage(env, issuerHost);
    }

    // The current image's runtime version (src/runtime.ts): whether browsers boot it yet, its
    // import started if not. scripts/ship.sh waits on it after a deploy.
    if (url.pathname === "/_browsish/runtime" && request.method === "GET") {
      const status = await env.BROWSISH.getByName(RUNTIME_IMPORTER_ID).ensureRuntime();
      return Response.json(status, { headers: { "Cache-Control": "no-store" } });
    }

    // --- Bouncer: bouncer.json, /mcp protected resource metadata, /auth/* sign-in routes ---
    const handled = await handleBouncerRequest(bouncer, request);
    if (handled) return handled;

    // --- Streamable HTTP MCP endpoint (/mcp) authenticated via Bouncer ML-DSA-65 JWT access tokens ---
    if (url.pathname === MCP_RESOURCE_PATH || url.pathname === `${MCP_RESOURCE_PATH}/`) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: mcpCorsHeaders() });
      }
      const auth = await bouncer.verifyBearerRequest(request, { resource: mcpBearerResource(bouncer) });
      if (!auth.ok) {
        const res = auth.response;
        const headers = new Headers(res.headers);
        for (const [k, v] of Object.entries(mcpCorsHeaders())) headers.set(k, v);
        headers.set("Cache-Control", "no-store");
        return new Response(res.body, { status: res.status, headers });
      }

      await ensureUserQuota(env, auth.user);
      const backend = createUserMcpBackend(env, url.origin, auth.user.sub);
      const extraTools = auth.user.isAdmin
        ? reportTools({
            bucket: env.PROFILE_MIGRATIONS,
            secret: env.SHARED_SECRET,
            origin: url.origin,
            actor: auth.user.sub,
          })
        : undefined;
      return handleMcpHttpRequest(request, { backend, extraTools });
    }

    // --- End-to-end encrypted session handoff (/api/handoff/pubkey, /api/handoff/session) ---
    if (isHandoffPath(url.pathname)) {
      const buildAccountTsHeaders = async (userSub: string): Promise<Record<string, string>> => {
        const acctTs = await env.BROWSISH_USERS.getByName(userSub)
          .getTailscaleInternalConfig()
          .catch(() => null);
        if (!acctTs || acctTs.version <= 0) return {};
        return {
          [TRUSTED_TS_VERSION_HEADER]: String(acctTs.version),
          [TRUSTED_TS_AUTHKEY_HEADER]: acctTs.authKey,
          [TRUSTED_TS_EXIT_NODE_HEADER]: acctTs.exitNode,
        };
      };

      const handoffBackend: HandoffBackend = {
        ensureUserQuota: (user) => ensureUserQuota(env, user),
        ensureUserBrowser: async (userSub) => {
          const userStub = env.BROWSISH_USERS.getByName(userSub);
          const ensured = await userStub.ensureBrowser({ userSub });
          if (!ensured.ok) {
            return { ok: false, status: ensured.status, error: ensured.error };
          }
          if (ensured.created) {
            await bindInstanceOwner(env, ensured.instance.instance_id, userSub);
          }
          await userStub.touchBrowser(userSub).catch(() => null);
          return { ok: true, instance: ensured.instance, created: ensured.created };
        },
        forwardPubkey: async (instance, userSub) => {
          const tsHeaders = await buildAccountTsHeaders(userSub);
          return env.BROWSISH.getByName(instance.instance_id).fetch(
            new Request("http://container/_browsish/internal/handoff/pubkey", {
              method: "GET",
              headers: {
                [TRUSTED_INSTANCE_HEADER]: instance.instance_id,
                [TRUSTED_MODE_HEADER]: "rw",
                [TRUSTED_ORIGIN_HEADER]: url.origin,
                ...(instance.start_url
                  ? { [TRUSTED_START_URL_HEADER]: instance.start_url }
                  : {}),
                ...tsHeaders,
              },
            }),
          );
        },
        forwardSession: async (instance, userSub, body, contentType) => {
          const tsHeaders = await buildAccountTsHeaders(userSub);
          return env.BROWSISH.getByName(instance.instance_id).fetch(
            new Request("http://container/_browsish/internal/handoff/session", {
              method: "POST",
              headers: {
                "Content-Type": contentType,
                [TRUSTED_INSTANCE_HEADER]: instance.instance_id,
                [TRUSTED_MODE_HEADER]: "rw",
                [TRUSTED_ORIGIN_HEADER]: url.origin,
                ...(instance.start_url
                  ? { [TRUSTED_START_URL_HEADER]: instance.start_url }
                  : {}),
                ...tsHeaders,
              },
              body,
            }),
          );
        },
        buildOpenUrl: async () => `${url.origin}/b/`,
      };

      return handleHandoffRequest(request, {
        bouncer,
        backend: handoffBackend,
        corsOrigins: env.HANDOFF_CORS_ORIGINS,
      });
    }

    // --- Signed download links: video recordings, and problem report files for admin tools ---
    if (url.pathname.startsWith(RECORDING_DOWNLOAD_PATH) || url.pathname.startsWith(REPORT_FILE_PATH)) {
      if (request.method === "OPTIONS") return downloadPreflight();
      const file = await resolveSignedDownload(env.SHARED_SECRET, url.pathname);
      if (!file) {
        return new Response("Invalid or expired download link\n", {
          status: 403,
          headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
        });
      }
      return serveR2Download(request, env.PROFILE_MIGRATIONS, file);
    }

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

    // Root favicon / icon for login & dashboard pages
    if (
      request.method === "GET" &&
      (url.pathname === "/favicon.ico" || url.pathname === "/icon-192.png")
    ) {
      const png = await renderAppIconPng(192);
      return new Response(png, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=604800, immutable",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    // --- Signed-in owner's Chromium browser (/b, /b/...) — session-authenticated, never a bearer URL ---
    if (url.pathname === "/b" || url.pathname.startsWith("/b/")) {
      return serveOwnerBrowser(request, env, ctx, url, bouncer, issuerHost);
    }

    // --- Experimental Durable Object browser runtime (/do, /do/<name>/) — zero container boot ---
    if (url.pathname === "/do" || url.pathname.startsWith("/do/") || url.pathname === "/api/wt-info") {
      const doResp = await handleDoRoute(request, env, url, bouncer, issuerHost);
      if (doResp) return doResp;
    }

    // --- Landing / Sign-in / Waitlist / Direct redirect to user's single browser (plus /u/<url> and /?url=<url>) ---
    const isUrlShortcut = url.pathname === "/u" || url.pathname.startsWith("/u/");
    if ((url.pathname === "/" || isUrlShortcut) && request.method === "GET") {
      let targetUrl: string | null = null;
      if (isUrlShortcut) {
        targetUrl = parseShortcutTargetUrl(url, "/u/");
        if (!targetUrl) {
          return shortcutUsageResponse();
        }
      } else if (url.searchParams.has("url")) {
        targetUrl = normalizeShortcutUrl(url.searchParams.get("url") ?? "");
      }

      const resolved = await bouncer.getSession(request);
      if (!resolved.user) {
        if (isUrlShortcut) {
          const loginUrl = new URL("/", url.origin);
          loginUrl.searchParams.set("return_to", `/b/?url=${encodeURIComponent(targetUrl!)}`);
          return appendSetCookie(
            new Response(null, {
              status: 302,
              headers: {
                Location: loginUrl.toString(),
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            }),
            resolved.setCookie,
          );
        }
        return appendSetCookie(
          renderLoginPage({
            issuerHost,
            waitlist: bouncer.policy.waitlist === true,
            newUserLimitMinutes: parseNewUserLimitMinutes(env.BROWSISH_NEW_USER_LIMIT_MINUTES),
            // A failed sign-in lands here (web.errorPath) with `bouncer_error` and `return_to`
            errorMessage: friendlyAuthError(
              url.searchParams.get("bouncer_error") ?? (resolved.ended ? "session_ended" : null),
            ),
            returnTo:
              url.searchParams.get("return_to") ??
              (targetUrl ? `/b/?url=${encodeURIComponent(targetUrl)}` : undefined),
          }),
          resolved.setCookie,
        );
      }
      if (resolved.user.waitlisted) {
        return appendSetCookie(
          renderWaitlistPage({ session: resolved.user, issuerHost }),
          resolved.setCookie,
        );
      }
      const userStub = env.BROWSISH_USERS.getByName(resolved.user.sub);
      const quota = await ensureUserQuota(env, resolved.user);
      if (quota.tier === "trial" && quota.exhausted) {
        return appendSetCookie(
          renderQuotaExceededPage(quota),
          resolved.setCookie,
        );
      }
      const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
      if (!ensured.ok) {
        return appendSetCookie(
          quota.tier === "trial" && quota.exhausted
            ? renderQuotaExceededPage(quota)
            : new Response(ensured.error + "\n", { status: ensured.status }),
          resolved.setCookie,
        );
      }
      if (ensured.created) {
        await bindInstanceOwner(env, ensured.instance.instance_id, resolved.user.sub);
      }
      await userStub.touchBrowser(resolved.user.sub).catch(() => null);
      const dest = new URL("/b/", url.origin);
      if (targetUrl) {
        dest.searchParams.set("url", targetUrl);
      }
      return appendSetCookie(
        new Response(null, {
          status: 302,
          headers: {
            Location: dest.toString(),
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        }),
        resolved.setCookie,
      );
    }

    // --- Tailscale settings API (applies to the user's browser) ---
    if (url.pathname === "/api/tailscale" || url.pathname === "/api/tailscale/ip") {
      const resolved = await bouncer.getSession(request);
      if (!resolved.user) {
        return appendSetCookie(
          Response.json(
            { error: "Authentication required" },
            { status: 401, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (resolved.user.waitlisted) {
        return appendSetCookie(
          Response.json(
            { error: "Account is on the waitlist" },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (!isSameOriginMutation(request, url)) {
          return appendSetCookie(
            Response.json({ error: "Cross-origin request rejected" }, { status: 403 }),
            resolved.setCookie,
          );
        }
      }

      const userStub = env.BROWSISH_USERS.getByName(resolved.user.sub);

      if (url.pathname === "/api/tailscale" && request.method === "GET") {
        const wake =
          url.searchParams.get("wake") === "1" || url.searchParams.get("wake") === "true";
        const [publicCfg, internalCfg, existingBrowser] = await Promise.all([
          userStub.getTailscaleConfig(),
          userStub.getTailscaleInternalConfig(),
          userStub.getBrowser(resolved.user.sub),
        ]);
        let browser = existingBrowser;
        if (!browser && wake) {
          const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
          if (ensured.ok) {
            browser = ensured.instance;
            if (ensured.created) {
              await bindInstanceOwner(env, browser.instance_id, resolved.user.sub);
            }
          }
        }

        let latestPublic: AccountTailscalePublicConfig = publicCfg;
        let runningCount = 0;
        let liveSummary: TailscaleSummary | null = null;
        let egressIp: string | null = null;
        let syncWarning: string | null = null;

        const isRunning = browser
          ? await fetchContainerStatus(env, browser.instance_id).then(
              (s) => s.running && !s.needsUpgrade,
            )
          : false;
        runningCount = isRunning ? 1 : 0;

        if (internalCfg.configured && browser && (isRunning || wake)) {
          const shouldWake = !isRunning && wake;
          const synced = await syncAccountTailscaleToRunningInstances(
            env,
            [browser],
            internalCfg,
            shouldWake ? { wake: true, publicOrigin: url.origin } : undefined,
          );
          if (synced.syncedCount > 0 && runningCount === 0) {
            runningCount = synced.syncedCount;
          }
          if (synced.summary && isTailscaleSessionHealthy(synced.summary)) {
            liveSummary = synced.summary;
            egressIp = synced.egressIp;
            latestPublic = await userStub.updateCachedTailscaleInfo({
              tailnetName: synced.summary.tailnetName,
              exitNodes: synced.summary.exitNodes,
            });
          }
          if (synced.error) {
            syncWarning = synced.error;
          }
        }

        const exitNodesForResponse =
          runningCount > 0 && !liveSummary
            ? latestPublic.exitNodes.map((node) => ({ ...node, active: false }))
            : latestPublic.exitNodes;

        return appendSetCookie(
          Response.json(
            {
              ...latestPublic,
              exitNodes: exitNodesForResponse,
              runningBrowsers: runningCount,
              totalBrowsers: browser ? 1 : 0,
              backendState:
                liveSummary?.backendState ??
                (latestPublic.configured ? "Configured" : "Disconnected"),
              activeExitNode: liveSummary?.activeExitNode ?? null,
              egressIp,
              ...(syncWarning ? { warning: syncWarning } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/tailscale/ip" && request.method === "GET") {
        const wake =
          url.searchParams.get("wake") === "1" || url.searchParams.get("wake") === "true";
        const [publicCfg, internalCfg, existingBrowser] = await Promise.all([
          userStub.getTailscaleConfig(),
          userStub.getTailscaleInternalConfig(),
          userStub.getBrowser(resolved.user.sub),
        ]);
        let browser = existingBrowser;
        if (!browser && wake) {
          const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
          if (ensured.ok) {
            browser = ensured.instance;
            if (ensured.created) {
              await bindInstanceOwner(env, browser.instance_id, resolved.user.sub);
            }
          }
        }
        let ip: string | null = null;
        let warning: string | null = null;
        let checkedRunning = false;
        if (browser) {
          const st = await fetchContainerStatus(env, browser.instance_id);
          if (st.running && !st.needsUpgrade) {
            checkedRunning = true;
            const stub = env.BROWSISH.getByName(browser.instance_id);
            const res = await stub
              .fetch(
                new Request("http://container/_browsish/tailscale/ip", {
                  method: "GET",
                  headers: {
                    [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                    [TRUSTED_MODE_HEADER]: "rw",
                  },
                }),
              )
              .catch(() => null);
            if (res && res.ok) {
              const data = (await res.json().catch(() => ({}))) as { ip?: string | null };
              ip = data.ip ?? null;
            }
          }
        }
        if (!checkedRunning && wake && browser && internalCfg.configured) {
          const synced = await syncAccountTailscaleToRunningInstances(
            env,
            [browser],
            internalCfg,
            { wake: true, publicOrigin: url.origin },
          );
          ip = synced.egressIp;
          warning = synced.error;
          if (synced.summary && isTailscaleSessionHealthy(synced.summary)) {
            await userStub.updateCachedTailscaleInfo({
              tailnetName: synced.summary.tailnetName,
              exitNodes: synced.summary.exitNodes,
            });
          }
        }
        return appendSetCookie(
          Response.json(
            {
              ip,
              exitNode: publicCfg.exitNode,
              configured: publicCfg.configured,
              ...(warning ? { warning } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/tailscale" && request.method === "POST") {
        let body: { authKey?: unknown; exitNode?: unknown } = {};
        try {
          body = (await request.json()) as { authKey?: unknown; exitNode?: unknown };
        } catch {
          return appendSetCookie(
            Response.json({ error: "Invalid JSON body" }, { status: 400 }),
            resolved.setCookie,
          );
        }

        const keyCheck = validateTailscaleAuthKey(body.authKey);
        if (!keyCheck.ok) {
          return appendSetCookie(
            Response.json({ error: keyCheck.error }, { status: 400 }),
            resolved.setCookie,
          );
        }
        const exitCheck = validateExitNodeTarget(body.exitNode);
        if (!exitCheck.ok) {
          return appendSetCookie(
            Response.json({ error: exitCheck.error }, { status: 400 }),
            resolved.setCookie,
          );
        }

        const existing = await userStub.getTailscaleInternalConfig();
        if (!existing.configured && !keyCheck.value) {
          return appendSetCookie(
            Response.json(
              { error: "Paste a reusable Tailscale auth key (tskey-auth-…) to connect your account" },
              { status: 400 },
            ),
            resolved.setCookie,
          );
        }

        await userStub.setTailscaleConfig({
          ...(keyCheck.value ? { authKey: keyCheck.value } : {}),
          ...(body.exitNode !== undefined ? { exitNode: exitCheck.value } : {}),
        });
        const updatedInternal = await userStub.getTailscaleInternalConfig();
        let browser = await userStub.getBrowser(resolved.user.sub);
        if (!browser) {
          const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
          if (ensured.ok) {
            browser = ensured.instance;
            if (ensured.created) {
              await bindInstanceOwner(env, browser.instance_id, resolved.user.sub);
            }
          }
        }
        const records = browser ? [browser] : [];

        let synced = await syncAccountTailscaleToRunningInstances(
          env,
          records,
          updatedInternal,
        );
        if (updatedInternal.configured && synced.syncedCount === 0 && browser) {
          synced = await syncAccountTailscaleToRunningInstances(
            env,
            [browser],
            updatedInternal,
            { wake: true, publicOrigin: url.origin },
          );
        }
        let latestPublic = await userStub.getTailscaleConfig();
        const healthySummary =
          synced.summary && isTailscaleSessionHealthy(synced.summary) ? synced.summary : null;
        if (healthySummary) {
          latestPublic = await userStub.updateCachedTailscaleInfo({
            tailnetName: healthySummary.tailnetName,
            exitNodes: healthySummary.exitNodes,
          });
        }

        const exitNodesForResponse =
          synced.syncedCount > 0 && !healthySummary
            ? latestPublic.exitNodes.map((node) => ({ ...node, active: false }))
            : latestPublic.exitNodes;

        return appendSetCookie(
          Response.json(
            {
              ...latestPublic,
              exitNodes: exitNodesForResponse,
              runningBrowsers: synced.syncedCount,
              totalBrowsers: browser ? 1 : 0,
              syncedRunning: synced.syncedCount,
              backendState:
                healthySummary?.backendState ??
                (latestPublic.configured ? "Configured" : "Disconnected"),
              activeExitNode: healthySummary?.activeExitNode ?? null,
              egressIp: synced.egressIp,
              ...(synced.error ? { warning: synced.error } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/tailscale" && request.method === "DELETE") {
        await userStub.clearTailscaleConfig();
        const clearedInternal = await userStub.getTailscaleInternalConfig();
        const browser = await userStub.getBrowser(resolved.user.sub);
        const synced = await syncAccountTailscaleToRunningInstances(
          env,
          browser ? [browser] : [],
          clearedInternal,
        );
        const latestPublic = await userStub.getTailscaleConfig();
        return appendSetCookie(
          Response.json(
            {
              ...latestPublic,
              syncedRunning: synced.syncedCount,
              backendState: "Disconnected",
              egressIp: null,
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      return appendSetCookie(
        Response.json({ error: "Method not allowed" }, { status: 405 }),
        resolved.setCookie,
      );
    }

    // --- Built-in WireGuard ISP egress API (zero per-user setup when ISP_EGRESS_POOL is set) ---
    if (url.pathname === "/api/isp-egress" || url.pathname === "/api/isp-egress/ip") {
      const resolved = await bouncer.getSession(request);
      if (!resolved.user) {
        return appendSetCookie(
          Response.json(
            { error: "Authentication required" },
            { status: 401, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (resolved.user.waitlisted) {
        return appendSetCookie(
          Response.json(
            { error: "Account is on the waitlist" },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (!isSameOriginMutation(request, url)) {
          return appendSetCookie(
            Response.json({ error: "Cross-origin request rejected" }, { status: 403 }),
            resolved.setCookie,
          );
        }
      }

      const pool = parseIspEgressPool(env.ISP_EGRESS_POOL);
      const userStub = env.BROWSISH_USERS.getByName(resolved.user.sub);
      const [pref, browser] = await Promise.all([
        userStub.getIspEgressConfig(),
        userStub.getBrowser(resolved.user.sub),
      ]);

      if (url.pathname === "/api/isp-egress/ip" && request.method === "GET") {
        let ip: string | null = null;
        if (browser) {
          const st = await fetchContainerStatus(env, browser.instance_id);
          if (st.running && !st.needsUpgrade) {
            const stub = env.BROWSISH.getByName(browser.instance_id);
            const res = await stub
              .fetch(
                new Request("http://container/_browsish/tailscale/ip", {
                  method: "GET",
                  headers: {
                    [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                    [TRUSTED_MODE_HEADER]: "rw",
                  },
                }),
              )
              .catch(() => null);
            if (res && res.ok) {
              const data = (await res.json().catch(() => ({}))) as { ip?: string | null };
              ip = data.ip ?? null;
            }
          }
        }
        return appendSetCookie(
          Response.json(
            { ip, available: pool.peers.length > 0, mode: pref.mode },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/isp-egress" && request.method === "GET") {
        if (pool.peers.length === 0) {
          return appendSetCookie(
            Response.json(
              {
                available: false,
                mode: pref.mode,
                selectedPeer: null,
                peers: [],
                runningBrowsers: 0,
                liveStatus: null,
                egressIp: null,
              },
              { headers: { "Cache-Control": "no-store" } },
            ),
            resolved.setCookie,
          );
        }

        const selectedPeer = selectIspPeerForUser(pool, resolved.user.sub, pref.mode);
        const isRunning = browser
          ? await fetchContainerStatus(env, browser.instance_id).then(
              (s) => s.running && !s.needsUpgrade,
            )
          : false;

        let liveStatus: WireGuardCtlStatus | null = null;
        let egressIp: string | null = null;
        let warning: string | null = null;

        if (isRunning && browser) {
          const stub = env.BROWSISH.getByName(browser.instance_id);
          const statusRes = await stub
            .fetch(
              new Request("http://container/_browsish/isp-egress/status", {
                method: "GET",
                headers: {
                  [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                  [TRUSTED_MODE_HEADER]: "rw",
                },
              }),
            )
            .catch(() => null);
          if (statusRes && statusRes.ok) {
            liveStatus = (await statusRes.json().catch(() => null)) as WireGuardCtlStatus | null;
          }
          const needsLiveSync =
            !liveStatus ||
            (selectedPeer !== null &&
              (!liveStatus.chromeRouted || liveStatus.peerId !== selectedPeer.id)) ||
            (selectedPeer === null && liveStatus.chromeRouted);
          if (needsLiveSync) {
            const syncRes = await stub
              .fetch(
                new Request("http://container/_browsish/internal/isp-egress/sync", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                    [TRUSTED_MODE_HEADER]: "rw",
                  },
                  body: JSON.stringify({
                    userKey: resolved.user.sub,
                    mode: pref.mode,
                  }),
                }),
              )
              .catch(() => null);
            if (syncRes) {
              const syncData = (await syncRes.json().catch(() => ({}))) as {
                ok?: boolean;
                status?: WireGuardCtlStatus;
                egressIp?: string | null;
                error?: string;
              };
              if (syncData.status) liveStatus = syncData.status;
              if (syncData.egressIp !== undefined) egressIp = syncData.egressIp ?? null;
              if (!syncRes.ok || syncData.ok === false) {
                warning = syncData.error || "Built-in ISP egress handshake failed";
              }
            }
          }
        }

        return appendSetCookie(
          Response.json(
            {
              available: true,
              mode: pref.mode,
              selectedPeer: selectedPeer ? toPublicIspPeer(selectedPeer) : null,
              peers: pool.peers.map(toPublicIspPeer),
              runningBrowsers: isRunning ? 1 : 0,
              liveStatus,
              egressIp,
              ...(warning ? { warning } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/isp-egress" && request.method === "POST") {
        if (pool.peers.length === 0) {
          return appendSetCookie(
            Response.json(
              { error: "Built-in ISP egress pool is not configured on this deployment" },
              { status: 400 },
            ),
            resolved.setCookie,
          );
        }
        let body: { mode?: unknown } = {};
        try {
          body = (await request.json()) as { mode?: unknown };
        } catch {
          return appendSetCookie(
            Response.json({ error: "Invalid JSON body" }, { status: 400 }),
            resolved.setCookie,
          );
        }
        const modeCheck = validateIspEgressMode(body.mode);
        if (!modeCheck.ok) {
          return appendSetCookie(
            Response.json({ error: modeCheck.error }, { status: 400 }),
            resolved.setCookie,
          );
        }
        if (
          modeCheck.value !== ISP_EGRESS_MODE_AUTO &&
          modeCheck.value !== ISP_EGRESS_MODE_DIRECT &&
          !pool.peers.some((p) => p.id === modeCheck.value)
        ) {
          return appendSetCookie(
            Response.json({ error: `Unknown ISP egress peer '${modeCheck.value}'` }, { status: 400 }),
            resolved.setCookie,
          );
        }

        const updatedPref = await userStub.setIspEgressConfig(modeCheck.value);
        const selectedPeer = selectIspPeerForUser(pool, resolved.user.sub, updatedPref.mode);
        const isRunning = browser
          ? await fetchContainerStatus(env, browser.instance_id).then(
              (s) => s.running && !s.needsUpgrade,
            )
          : false;

        let liveStatus: WireGuardCtlStatus | null = null;
        let egressIp: string | null = null;
        let warning: string | null = null;

        if (isRunning && browser) {
          const stub = env.BROWSISH.getByName(browser.instance_id);
          const syncRes = await stub
            .fetch(
              new Request("http://container/_browsish/internal/isp-egress/sync", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [TRUSTED_INSTANCE_HEADER]: browser.instance_id,
                  [TRUSTED_MODE_HEADER]: "rw",
                },
                body: JSON.stringify({
                  userKey: resolved.user.sub,
                  mode: updatedPref.mode,
                }),
              }),
            )
            .catch(() => null);
          if (syncRes) {
            const syncData = (await syncRes.json().catch(() => ({}))) as {
              ok?: boolean;
              status?: WireGuardCtlStatus;
              egressIp?: string | null;
              error?: string;
            };
            if (syncData.status) liveStatus = syncData.status;
            if (syncData.egressIp !== undefined) egressIp = syncData.egressIp ?? null;
            if (!syncRes.ok || syncData.ok === false) {
              warning = syncData.error || "Failed to apply built-in ISP egress";
            }
          }
        }

        return appendSetCookie(
          Response.json(
            {
              available: true,
              mode: updatedPref.mode,
              selectedPeer: selectedPeer ? toPublicIspPeer(selectedPeer) : null,
              peers: pool.peers.map(toPublicIspPeer),
              runningBrowsers: isRunning ? 1 : 0,
              liveStatus,
              egressIp,
              ...(warning ? { warning } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }

      return appendSetCookie(
        Response.json({ error: "Method not allowed" }, { status: 405 }),
        resolved.setCookie,
      );
    }

    // --- Problem reports for admins (reports_admin.ts) ---
    if (url.pathname === ADMIN_REPORTS_PATH || url.pathname.startsWith(`${ADMIN_REPORTS_PATH}/`)) {
      return serveAdminReports(request, env, url, bouncer, issuerHost);
    }

    // --- Authenticated single-browser API (/api/browser + legacy GET /api/instances) ---
    if (
      url.pathname === "/api/browser" ||
      url.pathname.startsWith("/api/browser/") ||
      url.pathname === "/api/instances"
    ) {
      const resolved = await bouncer.getSession(request);
      if (!resolved.user) {
        return appendSetCookie(
          Response.json(
            { error: "Authentication required" },
            { status: 401, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (resolved.user.waitlisted) {
        return appendSetCookie(
          Response.json(
            { error: "Account is on the waitlist" },
            { status: 403, headers: { "Cache-Control": "no-store" } },
          ),
          resolved.setCookie,
        );
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        if (!isSameOriginMutation(request, url)) {
          return appendSetCookie(
            Response.json({ error: "Cross-origin request rejected" }, { status: 403 }),
            resolved.setCookie,
          );
        }
      }

      const userStub = env.BROWSISH_USERS.getByName(resolved.user.sub);
      const userQuota = await ensureUserQuota(env, resolved.user);

      const loadEnrichedBrowser = async () => {
        const ensured = await userStub.ensureBrowser({ userSub: resolved.user!.sub });
        if (!ensured.ok) {
          return null;
        }
        if (ensured.created) {
          await bindInstanceOwner(env, ensured.instance.instance_id, resolved.user!.sub);
        }
        const record = ensured.instance;
        const status = await fetchContainerStatus(env, record.instance_id);
        return {
          slug: record.slug,
          instanceId: record.instance_id,
          label: record.label,
          startUrl: record.start_url,
          createdAt: record.created_at,
          lastOpenedAt: record.last_opened_at,
          owned: true,
          running: status.running,
          needsUpgrade: status.needsUpgrade,
          snapshotSizeBytes: status.snapshotSizeBytes,
          activeClients: status.activeClients,
          readWriteUrl: `${url.origin}/b/`,
          readUrl: null,
        };
      };

      if (url.pathname === "/api/browser" && request.method === "GET") {
        const browser = await loadEnrichedBrowser();
        return appendSetCookie(
          Response.json(
            { browser, quota: userQuota },
            {
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/instances" && request.method === "GET") {
        const browser = await loadEnrichedBrowser();
        return appendSetCookie(
          Response.json(
            { instances: browser ? [browser] : [], quota: userQuota },
            {
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/browser/open" && request.method === "POST") {
        const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
        if (!ensured.ok) {
          return appendSetCookie(
            Response.json({ error: ensured.error }, { status: ensured.status }),
            resolved.setCookie,
          );
        }
        if (ensured.created) {
          await bindInstanceOwner(env, ensured.instance.instance_id, resolved.user.sub);
        }
        await userStub.touchBrowser(resolved.user.sub);
        return appendSetCookie(
          Response.json(
            { ok: true, readWriteUrl: `${url.origin}/b/`, readUrl: null },
            {
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          ),
          resolved.setCookie,
        );
      }

      if (url.pathname === "/api/browser/sleep" && request.method === "POST") {
        const record = await userStub.getBrowser(resolved.user.sub);
        if (!record) {
          return appendSetCookie(
            Response.json({ error: "Browser not found" }, { status: 404 }),
            resolved.setCookie,
          );
        }
        const containerStub = env.BROWSISH.getByName(record.instance_id);
        const sleepRes = await containerStub.fetch(
          new Request("http://container/_browsish/sleep", {
            method: "POST",
            headers: {
              [TRUSTED_INSTANCE_HEADER]: record.instance_id,
              [TRUSTED_MODE_HEADER]: "rw",
            },
          }),
        );
        return appendSetCookie(sleepRes, resolved.setCookie);
      }

      if (url.pathname === "/api/browser/update" && request.method === "POST") {
        const ensured = await userStub.ensureBrowser({ userSub: resolved.user.sub });
        if (!ensured.ok) {
          return appendSetCookie(
            Response.json({ error: ensured.error }, { status: ensured.status }),
            resolved.setCookie,
          );
        }
        const record = ensured.instance;
        const acctTs = await userStub.getTailscaleInternalConfig().catch(() => null);
        const tsHeaders: Record<string, string> =
          acctTs && acctTs.version > 0
            ? {
                [TRUSTED_TS_VERSION_HEADER]: String(acctTs.version),
                [TRUSTED_TS_AUTHKEY_HEADER]: acctTs.authKey,
                [TRUSTED_TS_EXIT_NODE_HEADER]: acctTs.exitNode,
              }
            : {};
        const containerStub = env.BROWSISH.getByName(record.instance_id);
        const updateRes = await containerStub.fetch(
          new Request("http://container/_browsish/internal/update", {
            method: "POST",
            headers: {
              [TRUSTED_INSTANCE_HEADER]: record.instance_id,
              [TRUSTED_MODE_HEADER]: "rw",
              [TRUSTED_ORIGIN_HEADER]: url.origin,
              ...(record.start_url ? { [TRUSTED_START_URL_HEADER]: record.start_url } : {}),
              ...tsHeaders,
            },
          }),
        );
        return appendSetCookie(updateRes, resolved.setCookie);
      }

      if (url.pathname === "/api/browser/reset" && request.method === "POST") {
        const record = await userStub.getBrowser(resolved.user.sub);
        if (!record) {
          return appendSetCookie(
            Response.json({ ok: true, reset: true }),
            resolved.setCookie,
          );
        }
        try {
          await destroyInstance(env, record.instance_id);
          await bindInstanceOwner(env, record.instance_id, resolved.user.sub);
        } catch (err) {
          console.error(err);
          return appendSetCookie(
            Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 502 },
            ),
            resolved.setCookie,
          );
        }
        return appendSetCookie(
          Response.json(
            { ok: true, reset: true },
            {
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          ),
          resolved.setCookie,
        );
      }

      return appendSetCookie(
        Response.json({ error: "Not found" }, { status: 404 }),
        resolved.setCookie,
      );
    }

    if (!url.pathname.startsWith("/i/")) {
      return new Response("Not found\n", {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    return serveCapabilityLink(request, env, ctx, url, bouncer, issuerHost);
  },

  /** Mail Email Routing sends here: the privacy address (privacy_mail.ts). */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await receivePrivacyMail(message, env);
  },
} satisfies ExportedHandler<Env>;
