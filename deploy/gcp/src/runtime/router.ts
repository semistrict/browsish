// Google Cloud (Cloud Run) HTTP & WebSocket authorization router for Browsish.
// Provides feature parity with deploy/cloudflare/src/index.ts using @browsish/control-plane,
// Cloud SQL PostgreSQL (ControlPlaneStore), GCS (ObjectStore), and GCE VMs (GcpInstanceManager).

import type { BouncerUser } from "@bouncer/client";
import {
  isBrowserNavigation,
  isLinkPreviewBot,
  renderAgentGuide,
  renderExpiredLinkText,
  renderLinkPreview,
} from "@browsish/control-plane/agent_guide";
import {
  constantTimeEqual,
  isOwnedUserInstanceId,
  isSameOriginMutation,
  RECORDING_DOWNLOAD_DEFAULT_TTL_SEC,
  RECORDING_DOWNLOAD_MAX_TTL_SEC,
  signRecordingDownloadToken,
  verifyRecordingDownloadToken,
} from "@browsish/control-plane/auth";
import {
  bouncerClientFor,
  formatBouncerDisplayName,
  handleBouncerRequest,
  MCP_RESOURCE_PATH,
  mcpBearerResource,
  resolveLoopinOrigin,
} from "@browsish/control-plane/bouncer";
import { LOOPIN_PANEL_PATH, serveLoopinPanel } from "@browsish/control-plane/loopin_panel";
import {
  INSTANCE_ID_RE,
  isSite,
  LINK_TTL_SEC,
  sanitizeStartUrl,
  TAB_KEY_RE,
  tabLinkReaches,
  verifyLinkToken,
  type AccessMode,
  type VerifiedLink,
} from "@browsish/control-plane/capability_link";
import { buildInjectedClientSnippet } from "@browsish/control-plane/client_snippet";
import {
  ACCESS_REFRESH_LEAD_SEC,
  ACCESS_TOKEN_PARAM,
  admitLink,
  carriesDeviceCookies,
  DEVICE_GRANT_PARAM,
  homeScreenStartUrl,
  TOKEN_PATH,
  withoutDeviceCredentials,
  type Admission,
} from "@browsish/control-plane/device_grants";
import {
  handleHandoffRequest,
  isHandoffPath,
  parseHandoffExtensionIds,
} from "@browsish/control-plane/handoff";
import {
  parseIspEgressPool,
  toPublicIspPeer,
  validateIspEgressMode,
} from "@browsish/control-plane/isp_egress";
import {
  mintShortLinkUrl,
  resolveShortLink,
  shardOfInstance,
  SHORT_LINK_RE,
} from "@browsish/control-plane/link_registry";
import {
  lookupSpender,
  RateLimited,
  rateLimitedResponse,
} from "@browsish/control-plane/lookup_guard";
import {
  handleMcpHttpRequest,
  mcpCorsHeaders,
  type McpBackend,
  type McpInstanceSummary,
  type McpRecordingSummary,
  type McpToolResult,
} from "@browsish/control-plane/mcp";
import { reportTools } from "@browsish/control-plane/mcp_reports";
import { createAdaptiveMediaStream } from "@browsish/control-plane/media_stream";
import type { ObjectStore } from "@browsish/control-plane/object_store";
import { PRIVACY_PATH, renderPrivacyPage } from "@browsish/control-plane/privacy_page";
import {
  renderAppIconPng,
  renderManifest,
  renderServiceWorker,
} from "@browsish/control-plane/pwa";
import { formatRemainingDuration, isPrivilegedQuotaUser } from "@browsish/control-plane/quota";
import {
  downloadPreflight,
  serveObjectDownload,
  type SignedDownload,
} from "@browsish/control-plane/r2_download";
import { receiveReport } from "@browsish/control-plane/report_intake";
import {
  REPORT_FILE_PATH,
  reportFileUrl,
  resolveReportFileLink,
} from "@browsish/control-plane/report_links";
import {
  getReport,
  listReports,
  setReportStatus,
  type ReportFileName,
  type ReportStatus,
} from "@browsish/control-plane/reports";
import {
  ADMIN_REPORTS_PATH,
  renderReportDetail,
  renderReportList,
} from "@browsish/control-plane/reports_admin";
import { validateExitNodeTarget, validateTailscaleAuthKey } from "@browsish/control-plane/tailscale";
import {
  friendlyAuthError,
  renderBootingPage,
  renderExpiredLinkPage,
  renderLoginPage,
  renderQuotaExceededPage,
  renderTabClosedPage,
  renderWaitlistPage,
} from "@browsish/control-plane/ui";
import {
  parseShortcutTargetUrl,
  shortcutUsageResponse,
} from "@browsish/control-plane/url_shortcut";
import {
  RESIZE_SUGGESTION_COOLDOWN_MS,
  shimSoftwareCanvasFallback,
} from "@browsish/control-plane/viewport_guard";
import { validatePushSubscription } from "@browsish/control-plane/webpush";
import type { GcpConfig } from "../config.ts";
import type { ControlPlaneStore, GceVmRecord } from "../db/store.ts";
import {
  BROWSISH_MCP_PORT,
  BROWSISH_PORT,
  computeNotifySecret,
  type GcpInstanceManager,
} from "./instance_manager.ts";

const SHARE_LINKS_PATH = "/_browsish/share-links";
const SHARED_TABS_PATH = "/_browsish/shared-tabs";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

function stripCredentialSearchParams(search: string): string {
  if (!search) return "";
  const params = new URLSearchParams(search);
  params.delete(ACCESS_TOKEN_PARAM);
  params.delete(DEVICE_GRANT_PARAM);
  const str = params.toString();
  return str ? `?${str}` : "";
}

export interface AuthorizedWsUpgrade {
  vm: GceVmRecord;
  instanceId: string;
  innerPath: string;
  search: string;
  mode: AccessMode;
  tabId: number | null;
  site: string | null;
  ownerSub: string | null;
  isExitNode: boolean;
}

export class GcpControlPlaneRouter {
  private readonly config: GcpConfig;
  private readonly store: ControlPlaneStore;
  private readonly bucket: ObjectStore;
  private readonly instances: GcpInstanceManager;
  private readonly fetchFn: typeof fetch;
  private readonly linkCache = new Map<string, VerifiedLink>();

  constructor(params: {
    config: GcpConfig;
    store: ControlPlaneStore;
    bucket: ObjectStore;
    instances: GcpInstanceManager;
    fetchFn?: typeof fetch;
  }) {
    this.config = params.config;
    this.store = params.store;
    this.bucket = params.bucket;
    this.instances = params.instances;
    this.fetchFn = params.fetchFn ?? fetch;
  }

  private originOf(request: Request): string {
    return this.config.publicOrigin || new URL(request.url).origin;
  }

  private hasBouncerOriginKey(): boolean {
    return Boolean(this.config.BOUNCER_ORIGIN_SEED?.trim());
  }

  private bouncerFor(request: Request) {
    if (!this.hasBouncerOriginKey()) return null;
    return bouncerClientFor(this.config, this.originOf(request));
  }

  private async getSessionUser(request: Request): Promise<BouncerUser | null> {
    const client = this.bouncerFor(request);
    if (!client) return null;
    try {
      const session = await client.getSession(request);
      return session?.user ?? null;
    } catch {
      return null;
    }
  }

  private async ensureUserQuota(user: BouncerUser) {
    return this.store.ensureQuota({
      userSub: user.sub,
      isAdmin: isPrivilegedQuotaUser(user),
      newUserLimitMinutes: this.config.newUserLimitMinutes,
    });
  }

  private appendSetCookie(res: Response, cookies: readonly string[]): Response {
    if (cookies.length === 0) return res;
    const headers = new Headers(res.headers);
    for (const c of cookies) headers.append("Set-Cookie", c);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  private async verifyCapabilityToken(
    request: Request,
    token: string,
  ): Promise<VerifiedLink | null> {
    if (SHORT_LINK_RE.test(token)) {
      const cached = this.linkCache.get(token);
      if (cached) return cached;
      const spend = lookupSpender(this.store.lookupLimiter(100, 60), request);
      const resolved = await resolveShortLink(this.store.linkRegistry(), token, spend);
      if (resolved) this.linkCache.set(token, resolved);
      return resolved;
    }
    if (!this.config.sharedSecret) return null;
    return verifyLinkToken(this.config.sharedSecret, token);
  }

  private async readBodyGrant(request: Request): Promise<string | null> {
    if (request.method !== "POST") return null;
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    try {
      if (ct.includes("application/json")) {
        const body = (await request.clone().json()) as Record<string, unknown>;
        const raw = body.refresh_token ?? body.device_grant ?? body.grant;
        return typeof raw === "string" ? raw.trim() || null : null;
      }
      if (ct.includes("application/x-www-form-urlencoded")) {
        const text = await request.clone().text();
        const params = new URLSearchParams(text);
        return (params.get("refresh_token") ?? params.get("device_grant") ?? params.get("grant"))?.trim() || null;
      }
    } catch {
      return null;
    }
    return null;
  }

  private deviceTokenResponse(admission: Admission, fromCookies: boolean): Response {
    const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
    if (!admission.admitted) {
      return this.appendSetCookie(
        Response.json(
          { error: admission.unavailable ? "Grant storage unavailable" : "Invalid or expired grant" },
          { status: admission.unavailable ? 503 : 401, headers: noStore },
        ),
        admission.setCookies,
      );
    }
    const tokens = admission.tokens;
    if (!tokens) {
      return this.appendSetCookie(Response.json({ ok: true }, { status: 200, headers: noStore }), admission.setCookies);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const res = Response.json(
      {
        access_token: tokens.access,
        expires_in: Math.max(0, tokens.accessExpiresAt - nowSec),
        ...(fromCookies
          ? {}
          : {
              refresh_token: tokens.grant,
              refresh_token_expires_in: Math.max(0, tokens.grantExpiresAt - nowSec),
            }),
      },
      { status: 200, headers: noStore },
    );
    return this.appendSetCookie(res, admission.setCookies);
  }

  private async resolveSignedDownload(pathname: string): Promise<SignedDownload | null> {
    if (!this.config.sharedSecret) return null;
    if (pathname.startsWith(`${REPORT_FILE_PATH}/`)) {
      const token = pathname.slice(REPORT_FILE_PATH.length + 1);
      return resolveReportFileLink(this.config.sharedSecret, token);
    }
    const recPrefix = "/api/recordings/download/";
    if (pathname.startsWith(recPrefix)) {
      const token = pathname.slice(recPrefix.length);
      const verified = await verifyRecordingDownloadToken(this.config.sharedSecret, token);
      if (!verified) return null;
      return {
        key: verified.r2Key,
        contentType: verified.contentType,
        filename: verified.filename,
      };
    }
    return null;
  }

  private createUserMcpBackend(user: BouncerUser, origin: string): McpBackend {
    const getOrCreateBrowser = async () => {
      const quota = await this.ensureUserQuota(user);
      if (quota.exhausted) {
        throw new Error("Trial quota exhausted");
      }
      const ensured = await this.store.ensureBrowser({ userSub: user.sub });
      await this.instances.bindOwner(ensured.record.instance_id, user.sub);
      return ensured.record;
    };

    const toSummary = async (rec: {
      slug: string;
      instance_id: string;
      label: string;
      start_url: string | null;
      created_at: number;
      last_opened_at: number;
    }): Promise<McpInstanceSummary> => {
      const st = await this.instances.getStatus(rec.instance_id);
      const rwUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
        instanceId: rec.instance_id,
        mode: "rw",
        startUrl: rec.start_url,
        tab: null,
        site: null,
      });
      const roUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
        instanceId: rec.instance_id,
        mode: "r",
        startUrl: rec.start_url,
        tab: null,
        site: null,
      });
      return {
        slug: rec.slug,
        instanceId: rec.instance_id,
        label: rec.label,
        startUrl: rec.start_url,
        createdAt: rec.created_at,
        lastOpenedAt: rec.last_opened_at,
        owned: true,
        selected: true,
        running: st.running,
        needsUpgrade: false,
        snapshotSizeBytes: st.snapshot?.sizeBytes ?? 0,
        activeClients: st.activeClients,
        readWriteUrl: rwUrl,
        readUrl: roUrl,
      };
    };

    const toRecSummary = (r: {
      recording_id: string;
      instance_id: string;
      instance_slug: string;
      instance_label: string;
      format: string;
      content_type: string;
      size_bytes: number;
      duration_ms: number;
      fps: number;
      created_at: number;
    }): McpRecordingSummary => ({
      recordingId: r.recording_id,
      instanceSlug: r.instance_slug,
      instanceLabel: r.instance_label,
      instanceId: r.instance_id,
      format: r.format,
      contentType: r.content_type,
      sizeBytes: r.size_bytes,
      durationMs: r.duration_ms,
      fps: r.fps,
      createdAt: r.created_at,
    });

    return {
      getBrowserStatus: async (params) => {
        const rec = await getOrCreateBrowser();
        if (params?.wake) {
          await this.instances.ensureRunning(rec.instance_id, {
            ownerSub: user.sub,
            startUrl: rec.start_url,
            origin,
          });
        }
        const st = await this.instances.getStatus(rec.instance_id);
        let tabs: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }> = [];
        let activeTabId = 0;
        const vm = await this.instances.getRunningVm(rec.instance_id);
        if (vm) {
          try {
            const res = await this.fetchFn(`${this.instances.vmHttpBase(vm)}/api/tabs`, {
              signal: AbortSignal.timeout(3_000),
            });
            if (res.ok) {
              const data = (await res.json()) as {
                tabs?: Array<{ tab_id: number; title: string; url: string; is_loading?: boolean }>;
                active_tab_id?: number;
              };
              if (Array.isArray(data.tabs)) tabs = data.tabs;
              if (typeof data.active_tab_id === "number") activeTabId = data.active_tab_id;
            }
          } catch {
            // ignore
          }
        }
        return {
          browser: await toSummary(rec),
          idleMs: st.running ? st.idleMs : null,
          tabs,
          activeTabId,
        };
      },

      snapshotBrowser: async () => {
        const rec = await getOrCreateBrowser();
        await this.instances.ensureRunning(rec.instance_id, { ownerSub: user.sub, origin });
        const snap = await this.instances.takeLiveSnapshot(rec.instance_id, "mcp");
        return {
          browser: await toSummary(rec),
          snapshot: {
            snapshot_id: String(snap.savedAt),
            size_bytes: snap.sizeBytes ?? 0,
            updated_at: snap.savedAt,
          },
        };
      },

      sleepBrowser: async () => {
        const rec = await getOrCreateBrowser();
        const vm = await this.instances.getRunningVm(rec.instance_id);
        if (!vm) {
          return { browser: await toSummary(rec), alreadyStopped: true, snapshot: null };
        }
        const snap = await this.instances.sleepInstance(rec.instance_id, "mcp");
        return {
          browser: await toSummary(rec),
          alreadyStopped: false,
          snapshot: snap
            ? {
                snapshot_id: String(snap.savedAt),
                size_bytes: snap.sizeBytes ?? 0,
                updated_at: snap.savedAt,
              }
            : null,
        };
      },

      resetBrowser: async () => {
        const rec = await getOrCreateBrowser();
        await this.instances.destroyInstance(rec.instance_id);
        await this.instances.bindOwner(rec.instance_id, user.sub);
        return { browser: await toSummary(rec), reset: true };
      },

      startVideoRecording: async (params) => {
        const rec = await getOrCreateBrowser();
        const vm = await this.instances.ensureMcpBridgeRunning(rec.instance_id);
        const res = await this.fetchFn(`${this.instances.vmHttpBase(vm, BROWSISH_MCP_PORT)}/recording/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15_000),
        });
        const data = (await res.json()) as Record<string, unknown>;
        if (!res.ok) throw new Error(String(data.error ?? `Recording start failed (${res.status})`));
        return {
          recordingId: String(data.recordingId),
          instanceSlug: rec.slug,
          instanceId: rec.instance_id,
          format: String(data.format ?? params.format ?? "mp4"),
          contentType: String(data.contentType ?? "video/mp4"),
          fps: Number(data.fps ?? params.fps ?? 15),
          quality: Number(data.quality ?? params.quality ?? 75),
          maxDurationSec: Number(data.maxDurationSec ?? params.maxDurationSec ?? 120),
          startedAt: Number(data.startedAt ?? Date.now()),
          targetUrl: String(data.targetUrl ?? ""),
          targetTitle: String(data.targetTitle ?? ""),
        };
      },

      stopVideoRecording: async (params) => {
        const rec = await getOrCreateBrowser();
        const vm = await this.instances.ensureMcpBridgeRunning(rec.instance_id);
        const res = await this.fetchFn(`${this.instances.vmHttpBase(vm, BROWSISH_MCP_PORT)}/recording/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ recordingId: params.recordingId ?? undefined }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) {
          throw new Error(`Recording stop failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
        }
        const recId = res.headers.get("x-recording-id") || params.recordingId || `rec-${Date.now()}`;
        const format = res.headers.get("x-recording-format") || "mp4";
        const contentType = res.headers.get("content-type") || (format === "webm" ? "video/webm" : "video/mp4");
        const durationMs = Number(res.headers.get("x-recording-duration-ms") || "0");
        const fps = Number(res.headers.get("x-recording-fps") || "15");
        const framesWritten = Number(res.headers.get("x-recording-frames-written") || "0");
        const cdpFramesReceived = Number(res.headers.get("x-recording-cdp-frames") || "0");
        const bytes = new Uint8Array(await res.arrayBuffer());
        const r2Key = `recordings/${encodeURIComponent(rec.instance_id)}/${encodeURIComponent(recId)}.${format}`;
        await this.bucket.put(r2Key, bytes, { httpMetadata: { contentType } });
        const storedRec = {
          recording_id: recId,
          instance_id: rec.instance_id,
          instance_slug: rec.slug,
          instance_label: rec.label,
          r2_key: r2Key,
          format,
          content_type: contentType,
          size_bytes: bytes.byteLength,
          duration_ms: durationMs,
          fps,
          created_at: Date.now(),
        };
        await this.store.addRecording(user.sub, storedRec);
        const ttl = Math.max(
          60,
          Math.min(params.expiresInSeconds ?? RECORDING_DOWNLOAD_DEFAULT_TTL_SEC, RECORDING_DOWNLOAD_MAX_TTL_SEC),
        );
        const exp = Math.floor(Date.now() / 1000) + ttl;
        const token = await signRecordingDownloadToken(this.config.sharedSecret, {
          recordingId: recId,
          r2Key,
          contentType,
          filename: `${recId}.${format}`,
          exp,
        });
        return {
          recording: toRecSummary(storedRec),
          downloadUrl: `${origin}/api/recordings/download/${token}`,
          expiresAt: exp * 1000,
          framesWritten,
          cdpFramesReceived,
        };
      },

      listRecordings: async (params) => {
        const list = await this.store.listRecordings(user.sub);
        const limit = params.limit ? Math.max(1, Math.min(params.limit, 100)) : 50;
        return {
          recordings: list.slice(0, limit).map(toRecSummary),
          activeRecordings: [],
        };
      },

      getRecordingUrl: async (params) => {
        const found = await this.store.getRecording(user.sub, params.recordingId);
        if (!found) throw new Error(`Recording not found: ${params.recordingId}`);
        const ttl = Math.max(
          60,
          Math.min(params.expiresInSeconds ?? RECORDING_DOWNLOAD_DEFAULT_TTL_SEC, RECORDING_DOWNLOAD_MAX_TTL_SEC),
        );
        const exp = Math.floor(Date.now() / 1000) + ttl;
        const token = await signRecordingDownloadToken(this.config.sharedSecret, {
          recordingId: found.recording_id,
          r2Key: found.r2_key,
          contentType: found.content_type,
          filename: `${found.recording_id}.${found.format}`,
          exp,
        });
        const suffix = params.download ? "?download=1" : "";
        return {
          recording: toRecSummary(found),
          downloadUrl: `${origin}/api/recordings/download/${token}${suffix}`,
          expiresAt: exp * 1000,
        };
      },

      deleteRecording: async (recordingId) => {
        const deleted = await this.store.deleteRecording(user.sub, recordingId);
        if (deleted) {
          await this.bucket.delete(deleted.r2_key).catch(() => {});
        }
        return { recordingId, deleted: Boolean(deleted) };
      },

      getTailscaleStatus: async () => {
        const pub = await this.store.getTailscalePublicConfig(user.sub);
        const rec = await this.store.getBrowser(user.sub);
        const live =
          rec && (await this.instances.getRunningVm(rec.instance_id))
            ? await this.instances.getTailscaleStatus(rec.instance_id).catch(() => null)
            : null;
        return { account: pub, live };
      },

      configureTailscale: async (params) => {
        if (params.authKey !== undefined) {
          const check = validateTailscaleAuthKey(params.authKey);
          if (!check.ok) throw new Error(check.error);
        }
        if (params.exitNode !== undefined) {
          const check = validateExitNodeTarget(params.exitNode);
          if (!check.ok) throw new Error(check.error);
        }
        const pub = await this.store.setTailscaleConfig(user.sub, {
          authKey: params.authKey,
          exitNode: params.exitNode,
        });
        const rec = await this.store.getBrowser(user.sub);
        if (rec) {
          if (params.wakeIfNeeded) {
            await this.instances.ensureRunning(rec.instance_id, { ownerSub: user.sub, origin });
          }
          await this.instances.syncAccountTailscale(rec.instance_id, user.sub).catch(() => {});
        }
        return { account: pub };
      },

      disconnectTailscale: async () => {
        const pub = await this.store.clearTailscaleConfig(user.sub);
        const rec = await this.store.getBrowser(user.sub);
        if (rec) {
          await this.instances.syncAccountTailscale(rec.instance_id, user.sub).catch(() => {});
        }
        return { account: pub };
      },

      callContainerTool: async (params) => {
        const rec = await getOrCreateBrowser();
        const vm = await this.instances.ensureMcpBridgeRunning(rec.instance_id);
        await this.instances.touchActivity(rec.instance_id, true);
        const res = await this.fetchFn(`${this.instances.vmHttpBase(vm, BROWSISH_MCP_PORT)}/tool`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: params.name, arguments: params.arguments }),
          signal: AbortSignal.timeout(90_000),
        });
        const data = (await res.json()) as McpToolResult & { error?: string };
        if (!res.ok) {
          return {
            instanceSlug: rec.slug,
            instanceLabel: rec.label,
            result: {
              content: [{ type: "text", text: data.error || `Container tool failed (${res.status})` }],
              isError: true,
            },
          };
        }
        return { instanceSlug: rec.slug, instanceLabel: rec.label, result: data };
      },
    };
  }

  private async handleAdminReports(request: Request, url: URL): Promise<Response> {
    const user = await this.getSessionUser(request);
    const origin = this.originOf(request);
    if (!user) {
      return Response.redirect(
        `${origin}/auth/login?return_to=${encodeURIComponent(url.pathname + url.search)}`,
        302,
      );
    }
    if (!user.isAdmin) {
      return new Response("Forbidden\n", { status: 403 });
    }
    const subPath = url.pathname.slice(ADMIN_REPORTS_PATH.length);

    if (request.method === "GET" && (subPath === "" || subPath === "/")) {
      const statusParam = url.searchParams.get("status");
      const status: ReportStatus | undefined =
        statusParam === "resolved" ? "resolved" : statusParam === "all" ? undefined : "open";
      const cursor = url.searchParams.get("cursor") || undefined;
      const list = await listReports(this.bucket, { status, limit: 50, cursor });
      return renderReportList({
        reports: list.reports,
        filter: status ?? "all",
        nextCursor: list.cursor,
      });
    }

    const detailMatch = /^\/([0-9a-z]{13})$/.exec(subPath);
    if (request.method === "GET" && detailMatch) {
      const report = await getReport(this.bucket, detailMatch[1]);
      if (!report) return new Response("Report not found\n", { status: 404 });
      const signedUrls = new Map<string, string>();
      if (this.config.sharedSecret) {
        for (const name of Object.keys(report.files) as ReportFileName[]) {
          signedUrls.set(name, await reportFileUrl(this.config.sharedSecret, origin, report.id, name));
        }
      }
      return renderReportDetail({
        report,
        fileHref: (name) => signedUrls.get(name) ?? `${ADMIN_REPORTS_PATH}/${report.id}/${encodeURIComponent(name)}`,
        replayHref: null,
      });
    }

    const statusMatch = /^\/([0-9a-z]{13})\/status$/.exec(subPath);
    if (request.method === "POST" && statusMatch) {
      if (!isSameOriginMutation(request, url)) {
        return new Response("Forbidden origin\n", { status: 403 });
      }
      const form = await request.formData();
      const nextStatus: ReportStatus = form.get("status") === "resolved" ? "resolved" : "open";
      const note = String(form.get("note") ?? "");
      await setReportStatus(
        this.bucket,
        statusMatch[1],
        nextStatus,
        note,
        user.username || user.sub,
        new Date().toISOString(),
      );
      return Response.redirect(`${origin}${ADMIN_REPORTS_PATH}/${statusMatch[1]}`, 303);
    }

    return new Response("Not found\n", { status: 404 });
  }

  private async handleAccountApis(request: Request, url: URL): Promise<Response> {
    const user = await this.getSessionUser(request);
    if (!user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    const origin = this.originOf(request);
    if (request.method !== "GET" && request.method !== "HEAD" && !isSameOriginMutation(request, url)) {
      return Response.json({ error: "Invalid origin" }, { status: 403 });
    }

    // /api/instances
    if (url.pathname === "/api/instances") {
      if (request.method === "GET") {
        const [instances, quota] = await Promise.all([
          this.store.listInstances(user.sub),
          this.ensureUserQuota(user),
        ]);
        const enriched = await Promise.all(
          instances.map(async (inst) => {
            const st = await this.instances.getStatus(inst.instance_id);
            const openUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
              instanceId: inst.instance_id,
              mode: "rw",
              startUrl: inst.start_url,
              tab: null,
              site: null,
            });
            return { ...inst, running: st.running, asleep: st.asleep, activeClients: st.activeClients, openUrl };
          }),
        );
        return Response.json({ instances: enriched, quota });
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { label?: string; startUrl?: string };
        const ensured = await this.store.ensureBrowser({
          userSub: user.sub,
          label: body.label,
          startUrl: sanitizeStartUrl(body.startUrl ?? null),
        });
        await this.instances.bindOwner(ensured.record.instance_id, user.sub);
        const openUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
          instanceId: ensured.record.instance_id,
          mode: "rw",
          startUrl: ensured.record.start_url,
          tab: null,
          site: null,
        });
        return Response.json(
          { instance: ensured.record, created: ensured.created, openUrl },
          { status: ensured.created ? 201 : 200 },
        );
      }
    }

    // Single-browser account API (`/api/browser`, `/api/browser/open|sleep|update|reset`)
    if (url.pathname === "/api/browser" || url.pathname.startsWith("/api/browser/")) {
      const noStoreHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
      if (url.pathname === "/api/browser" && request.method === "GET") {
        const [ensured, quota] = await Promise.all([
          this.store.ensureBrowser({ userSub: user.sub }),
          this.ensureUserQuota(user),
        ]);
        if (ensured.created) {
          await this.instances.bindOwner(ensured.record.instance_id, user.sub);
        }
        const st = await this.instances.getStatus(ensured.record.instance_id);
        const readWriteUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
          instanceId: ensured.record.instance_id,
          mode: "rw",
          startUrl: ensured.record.start_url,
          tab: null,
          site: null,
        });
        return Response.json(
          {
            browser: {
              slug: ensured.record.slug,
              instanceId: ensured.record.instance_id,
              label: ensured.record.label,
              startUrl: ensured.record.start_url,
              createdAt: ensured.record.created_at,
              lastOpenedAt: ensured.record.last_opened_at,
              owned: true,
              running: st.running,
              needsUpgrade: false,
              snapshotSizeBytes: st.snapshot?.sizeBytes ?? null,
              activeClients: st.activeClients,
              readWriteUrl,
              readUrl: null,
            },
            quota,
          },
          { headers: noStoreHeaders },
        );
      }
      if (url.pathname === "/api/browser/open" && request.method === "POST") {
        const ensured = await this.store.ensureBrowser({ userSub: user.sub });
        if (ensured.created) {
          await this.instances.bindOwner(ensured.record.instance_id, user.sub);
        }
        await this.store.touchInstanceOpened(user.sub, ensured.record.instance_id);
        const readWriteUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
          instanceId: ensured.record.instance_id,
          mode: "rw",
          startUrl: ensured.record.start_url,
          tab: null,
          site: null,
        });
        return Response.json({ ok: true, readWriteUrl, readUrl: null }, { headers: noStoreHeaders });
      }
      if (url.pathname === "/api/browser/sleep" && request.method === "POST") {
        const record = await this.store.getBrowser(user.sub);
        if (!record) return Response.json({ error: "Browser not found" }, { status: 404 });
        const snapshot = await this.instances.sleepInstance(record.instance_id, "manual");
        return Response.json({ ok: true, snapshot }, { headers: noStoreHeaders });
      }
      if (url.pathname === "/api/browser/update" && request.method === "POST") {
        const ensured = await this.store.ensureBrowser({ userSub: user.sub });
        if (ensured.created) {
          await this.instances.bindOwner(ensured.record.instance_id, user.sub);
        }
        await this.instances.sleepInstance(ensured.record.instance_id, "upgrade");
        await this.instances.ensureRunning(ensured.record.instance_id, {
          ownerSub: user.sub,
          startUrl: ensured.record.start_url,
          origin,
        });
        return Response.json({ ok: true, updated: true }, { headers: noStoreHeaders });
      }
      if (url.pathname === "/api/browser/reset" && request.method === "POST") {
        const record = await this.store.getBrowser(user.sub);
        if (record) {
          await this.instances.destroyInstance(record.instance_id);
          await this.instances.bindOwner(record.instance_id, user.sub);
        }
        return Response.json({ ok: true, reset: true }, { headers: noStoreHeaders });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const instMatch = /^\/api\/instances\/([^/]+)(?:\/(open|sleep))?$/.exec(url.pathname);
    if (instMatch) {
      const slug = decodeURIComponent(instMatch[1]);
      const action = instMatch[2] || "";
      const instances = await this.store.listInstances(user.sub);
      const found = instances.find((i) => i.slug === slug);
      if (!found) return Response.json({ error: "Not found" }, { status: 404 });

      if (request.method === "PATCH" && !action) {
        const body = (await request.json().catch(() => ({}))) as { label?: string };
        const updated = await this.store.renameInstance(user.sub, slug, body.label || found.label);
        return Response.json({ instance: updated });
      }
      if (request.method === "DELETE" && !action) {
        await this.instances.destroyInstance(found.instance_id);
        await this.store.deleteInstance(user.sub, slug);
        return Response.json({ deleted: true });
      }
      if (request.method === "POST" && action === "open") {
        await this.store.touchInstanceOpened(user.sub, found.instance_id);
        const openUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
          instanceId: found.instance_id,
          mode: "rw",
          startUrl: found.start_url,
          tab: null,
          site: null,
        });
        return Response.json({ openUrl });
      }
      if (request.method === "POST" && action === "sleep") {
        const snapshot = await this.instances.sleepInstance(found.instance_id, "user");
        return Response.json({ ok: true, snapshot });
      }
    }

    // Account Tailscale (`/api/tailscale`, `/api/tailscale/ip`, plus legacy `/api/tailscale/status|connect|disconnect`)
    if (
      (url.pathname === "/api/tailscale" || url.pathname === "/api/tailscale/status") &&
      request.method === "GET"
    ) {
      const [pub, browser] = await Promise.all([
        this.store.getTailscalePublicConfig(user.sub),
        this.store.getBrowser(user.sub),
      ]);
      const runningVm = browser ? await this.instances.getRunningVm(browser.instance_id) : null;
      const live = runningVm && browser
        ? await this.instances.getTailscaleStatus(browser.instance_id).catch(() => null)
        : null;
      return Response.json(
        {
          ...pub,
          runningBrowsers: runningVm ? 1 : 0,
          totalBrowsers: browser ? 1 : 0,
          backendState:
            (live as { backendState?: string } | null)?.backendState ??
            (pub.configured ? "Configured" : "Disconnected"),
          activeExitNode: (live as { activeExitNode?: string | null } | null)?.activeExitNode ?? null,
          egressIp: (live as { egressIp?: string | null } | null)?.egressIp ?? null,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (url.pathname === "/api/tailscale/ip" && request.method === "GET") {
      const browser = await this.store.getBrowser(user.sub);
      const runningVm = browser ? await this.instances.getRunningVm(browser.instance_id) : null;
      const live = runningVm && browser
        ? await this.instances.getTailscaleStatus(browser.instance_id).catch(() => null)
        : null;
      return Response.json(
        {
          ip: (live as { egressIp?: string | null } | null)?.egressIp ?? null,
          checkedRunning: Boolean(runningVm),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (
      (url.pathname === "/api/tailscale" || url.pathname === "/api/tailscale/connect") &&
      request.method === "POST"
    ) {
      const body = (await request.json().catch(() => ({}))) as { authKey?: string; exitNode?: string };
      if (body.authKey !== undefined) {
        const v = validateTailscaleAuthKey(body.authKey);
        if (!v.ok) return Response.json({ error: v.error }, { status: 400 });
      }
      if (body.exitNode !== undefined) {
        const v = validateExitNodeTarget(body.exitNode);
        if (!v.ok) return Response.json({ error: v.error }, { status: 400 });
      }
      const pub = await this.store.setTailscaleConfig(user.sub, {
        authKey: body.authKey,
        exitNode: body.exitNode,
      });
      const browser = await this.store.getBrowser(user.sub);
      if (browser) {
        await this.instances.syncAccountTailscale(browser.instance_id, user.sub).catch(() => {});
      }
      return Response.json(pub, { headers: { "Cache-Control": "no-store" } });
    }
    if (
      (url.pathname === "/api/tailscale" && request.method === "DELETE") ||
      (url.pathname === "/api/tailscale/disconnect" && request.method === "POST")
    ) {
      const pub = await this.store.clearTailscaleConfig(user.sub);
      const browser = await this.store.getBrowser(user.sub);
      if (browser) {
        await this.instances.syncAccountTailscale(browser.instance_id, user.sub).catch(() => {});
      }
      return Response.json(pub, { headers: { "Cache-Control": "no-store" } });
    }

    // Account ISP Egress (`/api/isp-egress`, `/api/isp-egress/ip`)
    if (url.pathname === "/api/isp-egress/ip" && request.method === "GET") {
      const browser = await this.store.getBrowser(user.sub);
      const runningVm = browser ? await this.instances.getRunningVm(browser.instance_id) : null;
      const status = runningVm && browser
        ? await this.instances.getIspEgressStatus(browser.instance_id).catch(() => null)
        : null;
      return Response.json(
        { ip: (status as { egressIp?: string | null } | null)?.egressIp ?? null },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (url.pathname === "/api/isp-egress") {
      const pool = parseIspEgressPool(this.config.ispEgressPool);
      if (request.method === "GET") {
        const cfg = await this.store.getIspEgressConfig(user.sub);
        return Response.json({
          available: pool.peers.length > 0,
          mode: cfg.mode,
          peers: pool.peers.map(toPublicIspPeer),
        });
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { mode?: string };
        const validated = validateIspEgressMode(body.mode);
        if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });
        const cfg = await this.store.setIspEgressConfig(user.sub, validated.value);
        const browser = await this.store.getBrowser(user.sub);
        if (browser && (await this.instances.getRunningVm(browser.instance_id))) {
          await this.instances.applyIspEgressMode(browser.instance_id, user.sub, validated.value).catch(() => {});
        }
        return Response.json({ mode: cfg.mode, peers: pool.peers.map(toPublicIspPeer) });
      }
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  }

  private async serveInstanceRequest(params: {
    request: Request;
    url: URL;
    link: VerifiedLink;
    token: string;
    innerPath: string;
    user: BouncerUser | null;
    isOwner: boolean;
    admission: Extract<Admission, { admitted: true }>;
  }): Promise<Response> {
    const { request, url, link, token, innerPath, user, isOwner, admission } = params;
    const origin = this.originOf(request);
    const basePath = `/i/${token}/`;
    const mode = link.mode;
    const isTabLink = Boolean(link.tab);
    const tabId = link.tab ? Number(link.tab.split(".")[1]) : null;
    const instanceId = link.instanceId;

    const finalize = (res: Response) => this.appendSetCookie(res, admission.setCookies);

    // Tab link route enforcement (exact parity with Cloudflare Worker).
    if (isTabLink && !tabLinkReaches(request.method, innerPath)) {
      return finalize(new Response("Not allowed on tab link\n", { status: 403 }));
    }

    // Read-only mutation guard.
    if (mode === "r" && request.method !== "GET" && request.method !== "HEAD") {
      if (innerPath !== "/api/reports" && innerPath !== "/api/reports/freeze") {
        return finalize(new Response("Read-only session\n", { status: 403 }));
      }
    }

    // PWA manifest, service worker, icons
    if (innerPath === "/manifest.webmanifest" && request.method === "GET") {
      let startUrl = basePath;
      if (admission.device && this.config.sharedSecret) {
        startUrl = await homeScreenStartUrl(
          this.config.sharedSecret,
          token,
          this.store.deviceGrantsFor(instanceId),
          admission.device,
          request.headers.get("cookie"),
        );
      }
      return finalize(
        new Response(renderManifest(basePath, instanceId, startUrl), {
          status: 200,
          headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-store" },
        }),
      );
    }
    if (innerPath === "/sw.js" && request.method === "GET") {
      return finalize(
        new Response(renderServiceWorker(basePath), {
          status: 200,
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Service-Worker-Allowed": basePath,
            "Cache-Control": "no-cache",
          },
        }),
      );
    }
    const iconMatch = /^\/icon-(180|192|512)\.png$/.exec(innerPath);
    if (iconMatch && request.method === "GET") {
      const bytes = await renderAppIconPng(Number(iconMatch[1]));
      return finalize(
        new Response(Buffer.from(bytes), {
          status: 200,
          headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
        }),
      );
    }

    // Per-instance control endpoints
    if (innerPath === "/_browsish/status" && request.method === "GET") {
      const st = await this.instances.getStatus(instanceId);
      return finalize(Response.json(st, { headers: { "Cache-Control": "no-store" } }));
    }

    if (innerPath === "/_browsish/boot" && request.method === "POST") {
      if (isTabLink) return finalize(new Response("Forbidden\n", { status: 403 }));
      try {
        await this.instances.ensureRunning(instanceId, {
          ownerSub: isOwner && user ? user.sub : undefined,
          startUrl: link.startUrl,
          origin,
        });
        return finalize(Response.json(await this.instances.getStatus(instanceId)));
      } catch (err) {
        if ((err as { code?: string })?.code === "QUOTA_EXHAUSTED") {
          return finalize(Response.json({ error: "quota_exhausted" }, { status: 402 }));
        }
        return finalize(
          Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          ),
        );
      }
    }

    if (innerPath === "/_browsish/sleep" && request.method === "POST") {
      if (mode !== "rw" || isTabLink) return finalize(new Response("Forbidden\n", { status: 403 }));
      const snapshot = await this.instances.sleepInstance(instanceId, "manual");
      return finalize(Response.json({ ok: true, snapshot }));
    }

    if (innerPath === "/_browsish/snapshot" && request.method === "POST") {
      if (mode !== "rw" || isTabLink) return finalize(new Response("Forbidden\n", { status: 403 }));
      const snapshot = await this.instances.takeLiveSnapshot(instanceId, "manual");
      return finalize(Response.json({ ok: true, snapshot }));
    }

    if (innerPath === LOOPIN_PANEL_PATH) {
      const bouncer = bouncerClientFor(this.config, origin);
      const res = await serveLoopinPanel(request, {
        loopinOrigin: resolveLoopinOrigin(this.config, origin, bouncer.privateApp),
        isOwner: isOwner && user !== null && mode === "rw" && !isTabLink,
        origin,
        bouncer,
        callBrowser: (change) => this.instances.callLoopin(instanceId, change),
      });
      return finalize(res);
    }

    if (innerPath === SHARE_LINKS_PATH && request.method === "GET") {
      const vm = await this.instances.getRunningVm(instanceId);
      let tabKey = link.tab;
      let site: string | null = link.site;
      const unlockSite = url.searchParams.get("site") === "any";
      if (!tabKey && vm) {
        const tabParam = url.searchParams.get("tab");
        const tabRes = await this.fetchFn(`${this.instances.vmHttpBase(vm)}/api/tabs`, {
          signal: AbortSignal.timeout(3_000),
        }).catch(() => null);
        if (tabRes?.ok) {
          const data = (await tabRes.json()) as {
            boot_id?: string;
            active_tab_id?: number;
            tabs?: Array<{ tab_id: number; site?: string | null }>;
          };
          const chosenId = tabParam ? Number(tabParam) : data.active_tab_id;
          const entry = data.tabs?.find((t) => t.tab_id === chosenId);
          if (data.boot_id && entry) {
            tabKey = `${data.boot_id}.${entry.tab_id}`;
            if (!unlockSite && typeof entry.site === "string" && isSite(entry.site)) {
              site = entry.site;
            }
          }
        }
      }
      if (unlockSite && !link.site) site = null;
      const readUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
        instanceId,
        mode: "r",
        startUrl: null,
        tab: tabKey,
        site,
      });
      const writeUrl =
        mode === "rw"
          ? await mintShortLinkUrl(this.store.linkRegistry(), origin, {
              instanceId,
              mode: "rw",
              startUrl: null,
              tab: tabKey,
              site,
            })
          : null;
      return finalize(Response.json({ readUrl, writeUrl, tab: tabKey, site }));
    }

    if (innerPath === SHARED_TABS_PATH && request.method === "GET") {
      if (isTabLink) return finalize(Response.json({ tabs: [] }));
      const vm = await this.instances.getRunningVm(instanceId);
      const bootId = vm?.bootId;
      if (!bootId) return finalize(Response.json({ tabs: [] }));
      const shard = shardOfInstance(instanceId);
      const tabs = (await this.store.linkRegistry().listSharedTabs?.(shard, instanceId, bootId)) ?? [];
      return finalize(Response.json({ tabs }));
    }

    // Problem reports
    if (innerPath === "/api/reports/freeze" && request.method === "POST") {
      const r = await this.instances.freezeReferenceFrames(instanceId);
      return finalize(new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } }));
    }
    if (innerPath === "/api/reports" && request.method === "POST") {
      const res = await receiveReport(request, {
        bucket: this.bucket,
        instance: { instanceId, mode, tabLink: isTabLink },
        reporter: user?.username ?? user?.sub ?? null,
        admit: () => this.instances.admitReportSlot(instanceId),
        browserSide: (reportId, viewer) => this.instances.reportBrowserSide(instanceId, reportId, viewer),
        nowMs: Date.now(),
      });
      return finalize(res);
    }

    // Web Push subscription endpoints
    if (innerPath === "/_browsish/push/vapid" && request.method === "GET") {
      const keys = await this.instances.getOrCreateVapidKeys(instanceId);
      return finalize(Response.json({ publicKey: keys.publicKeyB64 }));
    }
    if (innerPath === "/_browsish/push/subscribe" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const valid = validatePushSubscription(body);
      if (!valid.ok) return finalize(Response.json({ error: valid.error }, { status: 400 }));
      await this.store.upsertPushSubscription(instanceId, valid.subscription);
      return finalize(Response.json({ ok: true }));
    }

    // Per-instance Tailscale & ISP Egress endpoints
    if (innerPath === "/_browsish/tailscale/status" && request.method === "GET") {
      const vm = await this.instances.getRunningVm(instanceId);
      if (!vm) return finalize(Response.json({ error: "asleep" }, { status: 503 }));
      return finalize(Response.json(await this.instances.getTailscaleStatus(instanceId)));
    }
    if (innerPath === "/api/isp-egress" && request.method === "GET") {
      const pool = parseIspEgressPool(this.config.ispEgressPool);
      const vm = await this.instances.getRunningVm(instanceId);
      const status = vm ? await this.instances.getIspEgressStatus(instanceId).catch(() => null) : null;
      return finalize(Response.json({ available: pool.peers.length > 0, peers: pool.peers.map(toPublicIspPeer), status }));
    }

    // Tab link: never wakes a sleeping browser.
    if (isTabLink) {
      const up = await this.instances.isUpForTabLink(instanceId, link.tab!, link.site);
      if (!up) {
        return finalize(renderTabClosedPage());
      }
    }

    // Check asleep state vs wake on deliberate page navigation.
    let vm = await this.instances.getRunningVm(instanceId);
    if (!vm) {
      const isPageLoad = request.method === "GET" && (innerPath === "/" || innerPath === "/index.html");
      if (!isPageLoad) {
        return finalize(Response.json({ error: "asleep" }, { status: 503 }));
      }
      if (isBrowserNavigation(request.headers)) {
        void this.instances
          .ensureRunning(instanceId, {
            ownerSub: isOwner && user ? user.sub : undefined,
            startUrl: link.startUrl,
            origin,
          })
          .catch(() => {});
        const progress = this.instances.getProgress(instanceId);
        return finalize(
          renderBootingPage({
            basePath,
            initialStage: progress?.stage ?? "vm",
            initialDetail: progress?.detail ?? "Starting browser VM…",
          }),
        );
      }
      vm = await this.instances.ensureRunning(instanceId, {
        ownerSub: isOwner && user ? user.sub : undefined,
        startUrl: link.startUrl,
        origin,
      });
    }

    const cleanSearch = stripCredentialSearchParams(url.search);

    // Adaptive binary media stream proxy
    if (innerPath === "/media-stream" && request.method === "GET") {
      const upstreamUrl = `${this.instances.vmHttpBase(vm)}/media-stream${cleanSearch}`;
      const upstreamRes = await this.fetchFn(upstreamUrl, {
        headers: {
          ...(tabId !== null ? { "x-browsish-tab": String(tabId) } : {}),
          ...(link.site ? { "x-browsish-site": link.site } : {}),
        },
      });
      if (!upstreamRes.ok || !upstreamRes.body) {
        return finalize(new Response(upstreamRes.body, { status: upstreamRes.status, headers: upstreamRes.headers }));
      }
      if (upstreamRes.headers.get("x-browsish-lane") === "audio") {
        return finalize(new Response(upstreamRes.body, { headers: upstreamRes.headers }));
      }
      const stream = createAdaptiveMediaStream(upstreamRes.body);
      return finalize(
        new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": upstreamRes.headers.get("content-type") || "application/octet-stream",
            "Cache-Control": "no-store",
          },
        }),
      );
    }

    // Proxy HTTP request to the GCE VM's `browsish-chrome` server on port 4747.
    const fwdHeaders = new Headers();
    request.headers.forEach((v, k) => {
      if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) fwdHeaders.set(k, v);
    });
    const parsedOrigin = new URL(origin);
    fwdHeaders.set("x-forwarded-host", parsedOrigin.host);
    fwdHeaders.set("x-forwarded-proto", parsedOrigin.protocol.replace(":", ""));
    fwdHeaders.set("x-forwarded-prefix", basePath.replace(/\/$/, ""));
    const strippedCookie = withoutDeviceCredentials(request.headers.get("cookie"));
    if (strippedCookie) fwdHeaders.set("cookie", strippedCookie);
    else fwdHeaders.delete("cookie");
    if (tabId !== null) fwdHeaders.set("x-browsish-tab", String(tabId));
    if (link.site) fwdHeaders.set("x-browsish-site", link.site);
    if (mode === "r") fwdHeaders.set("x-browsish-readonly", "1");

    const targetUrl = `${this.instances.vmHttpBase(vm)}${innerPath}${cleanSearch}`;
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstreamRes = await this.fetchFn(targetUrl, {
      method: request.method,
      headers: fwdHeaders,
      ...(hasBody ? { body: request.body, duplex: "half" as const } : {}),
      redirect: "manual",
    } as RequestInit);

    const outHeaders = new Headers(upstreamRes.headers);
    const ct = (outHeaders.get("content-type") || "").toLowerCase();

    // Inject the shared Browsish client UI snippet + PWA head tags into </head> (before client bundle runs).
    if (ct.includes("text/html") && (innerPath === "/" || innerPath === "/index.html")) {
      const html = await upstreamRes.text();
      const pwaHeadTags =
        (mode === "rw" && !isTabLink
          ? `<link rel="manifest" href="${basePath}manifest.webmanifest" crossorigin="use-credentials" />\n` +
            `<link rel="apple-touch-icon" sizes="180x180" href="${basePath}icon-180.png" />\n`
          : "") +
        `<style>@media (max-width: 600px), (pointer: coarse) and (max-height: 520px) { #app { padding-top: env(safe-area-inset-top, 0px); } }</style>\n`;
      const quota = user ? await this.store.getQuotaSummary(user.sub).catch(() => null) : null;
      const storedVp = await this.instances.getStoredViewportState(instanceId);
      const nowSec = Math.floor(Date.now() / 1000);
      const snippet = buildInjectedClientSnippet({
        basePath,
        mode,
        instanceId,
        shareLinksPath: `${basePath}${SHARE_LINKS_PATH.slice(1)}`,
        sharedTabsPath: isTabLink ? null : `${basePath}${SHARED_TABS_PATH.slice(1)}`,
        tabLink: isTabLink,
        linkSite: link.site,
        linkTtlMinutes: Math.round(LINK_TTL_SEC / 60),
        tokenPath: `${basePath}${TOKEN_PATH.slice(1)}`,
        accessExpiresIn:
          admission.accessExpiresAt !== null ? Math.max(0, admission.accessExpiresAt - nowSec) : null,
        accessRefreshLeadSec: ACCESS_REFRESH_LEAD_SEC,
        hasDashboard: Boolean(user && isOwner),
        account:
          user && isOwner
            ? {
                identity: formatBouncerDisplayName(user),
                avatarUrl: user.avatar?.url ?? null,
                isAdmin: user.isAdmin,
                issuerHost: new URL(this.config.BOUNCER_ISSUER || "https://bouncer.semistrict.com").host,
                mcpUrl: `${origin}${MCP_RESOURCE_PATH}`,
                trialLabel:
                  quota?.tier === "trial" && quota.remainingMs !== null
                    ? formatRemainingDuration(quota.remainingMs)
                    : null,
                trialExhausted: Boolean(quota?.exhausted),
              }
            : null,
        needsUpgrade: false,
        browserViewport: storedVp,
        resizeCooldownMs: RESIZE_SUGGESTION_COOLDOWN_MS,
      });
      const bustHtml = html.replace(
        /(<script\b[^>]*\bsrc="\.\/assets\/index-[^"?]+\.js)(")/,
        "$1?v=sw1$2",
      );
      const injected = bustHtml.includes("</head>")
        ? bustHtml.replace("</head>", `${pwaHeadTags}${snippet}\n</head>`)
        : `${pwaHeadTags}${snippet}\n${bustHtml}`;
      outHeaders.delete("content-length");
      outHeaders.set("referrer-policy", "no-referrer");
      outHeaders.set("cache-control", "no-store");
      return finalize(new Response(injected, { status: upstreamRes.status, headers: outHeaders }));
    }

    if (
      innerPath.startsWith("/assets/index-") &&
      innerPath.endsWith(".js") &&
      upstreamRes.status === 200
    ) {
      const originalJs = await upstreamRes.text();
      const patchedJs = shimSoftwareCanvasFallback(originalJs);
      outHeaders.set("referrer-policy", "no-referrer");
      if (patchedJs !== originalJs) {
        outHeaders.delete("content-length");
        outHeaders.delete("etag");
        outHeaders.set("cache-control", "no-store");
      }
      return finalize(new Response(patchedJs, { status: upstreamRes.status, headers: outHeaders }));
    }

    return finalize(new Response(upstreamRes.body, { status: upstreamRes.status, headers: outHeaders }));
  }

  /**
   * Main HTTP request handler (Web Fetch API standard).
   */
  async handleHttp(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = this.originOf(request);

    // 1. Health check for Cloud Run startup/liveness probes (`/healthz`) and external checks (`/_browsish/health`).
    if ((url.pathname === "/healthz" || url.pathname === "/_browsish/health") && request.method === "GET") {
      return Response.json({ ok: true, platform: "gcp" });
    }

    // 2. Internal Cloud Scheduler reconcile trigger (idle sleep + warm pool maintenance).
    if (url.pathname === "/internal/cron/reconcile" && request.method === "POST") {
      if (this.config.cronSecret) {
        const auth = request.headers.get("authorization") || "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const headerToken = request.headers.get("x-browsish-cron-secret") || bearer;
        if (!(await constantTimeEqual(headerToken, this.config.cronSecret))) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
      }
      const summary = await this.instances.reconcileAll();
      return Response.json({ ok: true, ...summary });
    }

    // 3. Privacy policy page.
    if (url.pathname === PRIVACY_PATH && request.method === "GET") {
      const signInHost = new URL(this.config.BOUNCER_ISSUER || "https://bouncer.semistrict.com").host;
      return renderPrivacyPage(this.config, signInHost);
    }

    // 4. Bouncer OIDC routes (`/.well-known/bouncer.json`, `/auth/*`, OAuth PRM).
    const bouncerClient = this.bouncerFor(request);
    if (bouncerClient) {
      const bouncerRes = await handleBouncerRequest(bouncerClient, request);
      if (bouncerRes) return bouncerRes;
    }

    // 5. Streamable HTTP MCP (`/mcp`).
    if (url.pathname === MCP_RESOURCE_PATH) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: mcpCorsHeaders() });
      }
      if (!bouncerClient) {
        return Response.json({ error: "Bouncer not configured" }, { status: 503, headers: mcpCorsHeaders() });
      }
      const verified = await bouncerClient.verifyBearerRequest(request, {
        resource: mcpBearerResource(bouncerClient),
      });
      if (!verified.ok) return verified.response;
      const user = verified.user;
      const extraTools =
        user.isAdmin && this.config.sharedSecret
          ? reportTools({
              bucket: this.bucket,
              secret: this.config.sharedSecret,
              origin,
              actor: user.username || user.sub,
            })
          : undefined;
      return handleMcpHttpRequest(request, {
        backend: this.createUserMcpBackend(user, origin),
        ...(extraTools ? { extraTools } : {}),
      });
    }

    // 6. Loopin Extension session handoff (`/api/handoff/*`).
    if (isHandoffPath(url.pathname)) {
      if (!bouncerClient) return Response.json({ error: "Bouncer not configured" }, { status: 503 });
      return handleHandoffRequest(request, {
        bouncer: bouncerClient,
        corsOrigins: this.config.handoffCorsOrigins,
        backend: {
          ensureUserQuota: (u) => this.ensureUserQuota(u),
          ensureUserBrowser: async (userSub) => {
            const ensured = await this.store.ensureBrowser({ userSub });
            await this.instances.bindOwner(ensured.record.instance_id, userSub);
            return { ok: true, instance: ensured.record, created: ensured.created };
          },
          forwardPubkey: async (inst, userSub) => {
            const vm = await this.instances.ensureRunning(inst.instance_id, { ownerSub: userSub, origin });
            return this.fetchFn(`${this.instances.vmHttpBase(vm)}/api/handoff/pubkey`);
          },
          forwardSession: async (inst, userSub, body, contentType) => {
            const vm = await this.instances.ensureRunning(inst.instance_id, { ownerSub: userSub, origin });
            return this.fetchFn(`${this.instances.vmHttpBase(vm)}/api/handoff/session`, {
              method: "POST",
              headers: { "Content-Type": contentType },
              body: Buffer.from(body),
            });
          },
          buildOpenUrl: (inst) =>
            mintShortLinkUrl(this.store.linkRegistry(), origin, {
              instanceId: inst.instance_id,
              mode: "rw",
              startUrl: inst.start_url,
              tab: null,
              site: null,
            }),
        },
      });
    }

    // 7. Signed downloads (GCS recordings + report files, supporting HEAD & HTTP Range).
    if (url.pathname.startsWith("/api/recordings/download/") || url.pathname.startsWith(`${REPORT_FILE_PATH}/`)) {
      if (request.method === "OPTIONS") return downloadPreflight();
      const file = await this.resolveSignedDownload(url.pathname);
      if (!file) return new Response("Invalid or expired download link\n", { status: 403 });
      return serveObjectDownload(request, this.bucket, file);
    }

    // 8. Container Web Push notification webhook (`/_browsish/notify`).
    if (url.pathname === "/_browsish/notify" && request.method === "POST") {
      if (!this.config.sharedSecret) return Response.json({ error: "Not configured" }, { status: 503 });
      const rawInst = request.headers.get("x-browsish-instance") || "";
      const presented = request.headers.get("x-browsish-notify-secret") || "";
      if (!INSTANCE_ID_RE.test(rawInst)) return Response.json({ error: "Invalid instance" }, { status: 400 });
      const expected = await computeNotifySecret(this.config.sharedSecret, rawInst);
      if (!(await constantTimeEqual(presented, expected))) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        title?: string;
        body?: string;
        url?: string;
        origin?: string;
      };
      const result = await this.instances.fanoutWebPush(rawInst, {
        title: String(body.title || "Browsish"),
        body: String(body.body || ""),
        url: body.url,
        origin: body.origin,
      });
      return Response.json({ ok: true, ...result });
    }

    // 9. Admin reports UI (`/admin/reports`).
    if (url.pathname === ADMIN_REPORTS_PATH || url.pathname.startsWith(`${ADMIN_REPORTS_PATH}/`)) {
      return this.handleAdminReports(request, url);
    }

    // 10. Per-user account APIs (`/api/browser*`, `/api/instances*`, `/api/tailscale*`, `/api/isp-egress*`).
    if (
      url.pathname === "/api/browser" ||
      url.pathname.startsWith("/api/browser/") ||
      url.pathname === "/api/instances" ||
      url.pathname.startsWith("/api/instances/") ||
      url.pathname === "/api/tailscale" ||
      url.pathname.startsWith("/api/tailscale/") ||
      url.pathname === "/api/isp-egress" ||
      url.pathname.startsWith("/api/isp-egress/")
    ) {
      return this.handleAccountApis(request, url);
    }

    // 11. URL shortcuts (`/u/<url>`).
    if (url.pathname === "/u" || url.pathname.startsWith("/u/")) {
      const target = parseShortcutTargetUrl(url, "/u/");
      if (!target) return shortcutUsageResponse();
      const user = await this.getSessionUser(request);
      if (!user) {
        return Response.redirect(
          `${origin}/auth/login?return_to=${encodeURIComponent(url.pathname + url.search)}`,
          302,
        );
      }
      const ensured = await this.store.ensureBrowser({ userSub: user.sub, startUrl: target });
      await this.instances.bindOwner(ensured.record.instance_id, user.sub);
      const openUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
        instanceId: ensured.record.instance_id,
        mode: "rw",
        startUrl: target,
        tab: null,
        site: null,
      });
      return Response.redirect(openUrl, 302);
    }

    // 12. Capability link routes (`/i/<token>/...`).
    const capMatch = /^\/i\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (capMatch) {
      const token = capMatch[1];
      const rest = capMatch[2] || "";
      if (!rest) {
        return Response.redirect(`${origin}/i/${token}/${url.search}`, 302);
      }

      // Chat link preview bot card (never boots browser, never issues device grant).
      if (request.method === "GET" && rest === "/" && isLinkPreviewBot(request.headers.get("user-agent"))) {
        return new Response(renderLinkPreview(), {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }

      let link: VerifiedLink | null;
      try {
        link = await this.verifyCapabilityToken(request, token);
      } catch (err) {
        if (err instanceof RateLimited) return rateLimitedResponse();
        throw err;
      }
      if (!link) {
        return new Response("Invalid browser link\n", { status: 404 });
      }

      const user = await this.getSessionUser(request);
      const isOwner = Boolean(user && (await isOwnedUserInstanceId(user.sub, link.instanceId)));
      const basePath = `/i/${token}/`;
      const isTokenEndpoint = rest === TOKEN_PATH;
      const bodyGrant = isTokenEndpoint ? await this.readBodyGrant(request) : null;

      if (isTokenEndpoint && !isSameOriginMutation(request, url) && !bodyGrant) {
        return Response.json({ error: "Cross-origin token refresh refused" }, { status: 403 });
      }

      const isPageLoad = request.method === "GET" && (rest === "/" || rest === "/index.html");
      const secFetchSite = request.headers.get("sec-fetch-site");
      const directLaunch = !secFetchSite || secFetchSite === "none";

      let admission: Admission;
      try {
        admission = await admitLink(
          {
            secret: this.config.sharedSecret,
            token,
            link,
            grants: this.store.deviceGrantsFor(link.instanceId),
          },
          {
            kind: isTokenEndpoint ? "token" : isPageLoad ? "page" : "other",
            cookieHeader: request.headers.get("cookie"),
            accessParam: url.searchParams.get(ACCESS_TOKEN_PARAM),
            grantParam: url.searchParams.get(DEVICE_GRANT_PARAM),
            bodyGrant,
            directLaunch,
            ownedBySession: isOwner,
            secure: origin.startsWith("https://"),
          },
        );
      } catch (err) {
        if (err instanceof RateLimited) return rateLimitedResponse();
        throw err;
      }

      if (admission.admitted && admission.tokens && SHORT_LINK_RE.test(token)) {
        void this.store.linkRegistry().markOpened(token[0], token).catch(() => {});
      }

      if (isTokenEndpoint) {
        return this.deviceTokenResponse(admission, carriesDeviceCookies(request.headers.get("cookie")) && !bodyGrant);
      }

      if (!admission.admitted) {
        if (isPageLoad && !isBrowserNavigation(request.headers)) {
          return new Response(
            renderExpiredLinkText({
              origin,
              token,
              ttlMinutes: Math.round(LINK_TTL_SEC / 60),
            }),
            { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } },
          );
        }
        return this.appendSetCookie(
          renderExpiredLinkPage({ ttlMinutes: Math.round(LINK_TTL_SEC / 60), linkPath: basePath }),
          admission.setCookies,
        );
      }

      // Non-browser GET of `/i/<token>/` -> return plain-text Agent Guide.
      if (isPageLoad && !isBrowserNavigation(request.headers)) {
        const guide = renderAgentGuide({
          origin,
          token,
          instanceId: link.instanceId,
          mode: link.mode,
          tab: link.tab,
          site: link.site,
          opensUntil: link.opensUntil,
          tokens: admission.tokens,
          isDevice: Boolean(admission.device || admission.tokens),
        });
        return this.appendSetCookie(
          new Response(guide, {
            status: 200,
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
          }),
          admission.setCookies,
        );
      }

      // Strip `?device_grant=` after redeeming Home Screen start URL.
      if (isPageLoad && url.searchParams.has(DEVICE_GRANT_PARAM)) {
        const clean = new URL(url.toString());
        clean.searchParams.delete(DEVICE_GRANT_PARAM);
        return this.appendSetCookie(Response.redirect(clean.toString(), 302), admission.setCookies);
      }

      return this.serveInstanceRequest({
        request,
        url,
        link,
        token,
        innerPath: rest,
        user,
        isOwner,
        admission,
      });
    }

    // 13. Root `/` — Bouncer sign-in, waitlist, or redirect signed-in user directly into their browser.
    if (url.pathname === "/" && request.method === "GET") {
      const issuerHost = new URL(this.config.BOUNCER_ISSUER || "https://bouncer.semistrict.com").host;
      const user = await this.getSessionUser(request);
      if (!user) {
        const bouncerError = url.searchParams.get("bouncer_error");
        const authErr = friendlyAuthError(bouncerError);
        const returnTo = url.searchParams.get("return_to") || "/";
        const bouncer = bouncerClientFor(this.config, origin);
        const extensionIds = resolveLoopinOrigin(this.config, origin, bouncer.privateApp)
          ? parseHandoffExtensionIds(this.config.handoffCorsOrigins)
          : [];
        return renderLoginPage({
          issuerHost,
          waitlist: (this.config.BOUNCER_WAITLIST || "").toLowerCase() === "true",
          newUserLimitMinutes: this.config.newUserLimitMinutes,
          errorMessage: authErr,
          returnTo,
          extensionIds,
          autoAuth: !bouncerError && !url.searchParams.has("signed_out"),
        });
      }
      if (user.waitlisted) {
        return renderWaitlistPage({
          session: user,
          issuerHost,
        });
      }
      const quota = await this.ensureUserQuota(user);
      if (quota.exhausted) {
        return renderQuotaExceededPage(quota);
      }
      const ensured = await this.store.ensureBrowser({ userSub: user.sub });
      await this.instances.bindOwner(ensured.record.instance_id, user.sub);
      await this.store.touchInstanceOpened(user.sub, ensured.record.instance_id);
      const openUrl = await mintShortLinkUrl(this.store.linkRegistry(), origin, {
        instanceId: ensured.record.instance_id,
        mode: "rw",
        startUrl: ensured.record.start_url,
        tab: null,
        site: null,
      });
      return Response.redirect(openUrl, 302);
    }

    return new Response("Not found\n", { status: 404 });
  }

  /**
   * Authorizes an incoming WebSocket upgrade request on `/i/<token>/(ws|api/events|api/cdp|api/exit-node)`.
   */
  async authorizeWsUpgrade(request: Request): Promise<
    | { ok: true; target: AuthorizedWsUpgrade }
    | { ok: false; status: number; message: string }
  > {
    const url = new URL(request.url);
    const capMatch = /^\/i\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!capMatch) return { ok: false, status: 404, message: "Not found" };
    const token = capMatch[1];
    const innerPath = capMatch[2];
    const isExitNode = innerPath === "/api/exit-node";
    if (!["/ws", "/api/events", "/api/cdp", "/api/exit-node"].includes(innerPath)) {
      return { ok: false, status: 404, message: "Unknown WebSocket endpoint" };
    }

    let link: VerifiedLink | null;
    try {
      link = await this.verifyCapabilityToken(request, token);
    } catch (err) {
      if (err instanceof RateLimited) return { ok: false, status: 429, message: "Too many requests" };
      throw err;
    }
    if (!link) return { ok: false, status: 404, message: "Invalid link" };

    const isTabLink = Boolean(link.tab);
    if (isTabLink && !tabLinkReaches("GET", innerPath)) {
      return { ok: false, status: 403, message: "Forbidden on tab link" };
    }
    if ((innerPath === "/api/cdp" || isExitNode) && link.mode !== "rw") {
      return { ok: false, status: 403, message: "Read-only session" };
    }

    const user = await this.getSessionUser(request);
    const isOwner = Boolean(user && (await isOwnedUserInstanceId(user.sub, link.instanceId)));
    const admission = await admitLink(
      {
        secret: this.config.sharedSecret,
        token,
        link,
        grants: this.store.deviceGrantsFor(link.instanceId),
      },
      {
        kind: "other",
        cookieHeader: request.headers.get("cookie"),
        accessParam: url.searchParams.get(ACCESS_TOKEN_PARAM),
        grantParam: null,
        bodyGrant: null,
        directLaunch: false,
        ownedBySession: isOwner,
        secure: this.originOf(request).startsWith("https://"),
      },
    );
    if (!admission.admitted) {
      return { ok: false, status: 401, message: "Unauthorized" };
    }

    // Reconnecting sockets / exit-node never wake a sleeping browser.
    const vm = await this.instances.getRunningVm(link.instanceId);
    if (!vm) {
      return { ok: false, status: 503, message: "Browser is asleep" };
    }
    if (isTabLink && !(await this.instances.isUpForTabLink(link.instanceId, link.tab!, link.site))) {
      return { ok: false, status: 410, message: "Tab closed" };
    }

    return {
      ok: true,
      target: {
        vm,
        instanceId: link.instanceId,
        innerPath,
        search: stripCredentialSearchParams(url.search),
        mode: link.mode,
        tabId: link.tab ? Number(link.tab.split(".")[1]) : null,
        site: link.site,
        ownerSub: isOwner && user ? user.sub : null,
        isExitNode,
      },
    };
  }
}

export { TAB_KEY_RE, BROWSISH_PORT };
