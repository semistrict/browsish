// Per-instance browser lifecycle manager for Google Cloud (Cloud Run + Cloud SQL + GCS + GCE).
// Mirrors Cloudflare's BrowsishContainer Durable Object lifecycle using Postgres advisory locks,
// GCE VMs via GceVmPoolManager, cladefs over GCS S3 Interop, and the VM HTTP control agent.

import { base64UrlEncode } from "@bouncer/client";
import { hmacSha256 } from "@browsish/control-plane/auth";
import { parseChromiumFrames } from "@browsish/control-plane/chromium_frames";
import {
  idleVerdict,
  type ActivityReading,
} from "@browsish/control-plane/idle_policy";
import {
  generateWireGuardKeypair,
  ISP_EGRESS_MODE_AUTO,
  ISP_EGRESS_MODE_DIRECT,
  parseIspEgressPool,
  parseWireGuardCtlStatus,
  releaseIspHubLease,
  resolveIspPeerForContainer,
  selectIspPeerForUser,
  serializePeerForContainer,
  type IspEgressHubPeer,
  type WireGuardCtlStatus,
  type WireGuardKeypair,
} from "@browsish/control-plane/isp_egress";
import type { ObjectStore } from "@browsish/control-plane/object_store";
import {
  bootDiagnosticsKeys,
  computeDirectBootBreakdown,
  formatLaunchIo,
  healthzProbeSchedule,
  ProfileVolume,
  profileVolumeBootEnv,
} from "@browsish/control-plane/profile_volume";
import {
  FREEZES_PER_HOUR,
  reportFileKey,
  reportedTabId,
  REPORTS_PER_HOUR,
  type BrowserSide,
  type ReportFileName,
  type ViewerReport,
} from "@browsish/control-plane/reports";
import { readCapped } from "@browsish/control-plane/report_intake";
import {
  needsTailscaleAccountSync,
  parseTailscaleCtlStatus,
  sanitizeTailscaleHostname,
  type TailscaleSummary,
} from "@browsish/control-plane/tailscale";
import type { StoredViewportState, ViewportMetrics } from "@browsish/control-plane/viewport_guard";
import { isSignificantlyDifferentViewport } from "@browsish/control-plane/viewport_guard";
import {
  generateVapidKeyPair,
  sendWebPush,
  type PushPayload,
  type StoredPushSubscription,
  type VapidKeys,
} from "@browsish/control-plane/webpush";

export async function computeNotifySecret(sharedSecret: string, instanceId: string): Promise<string> {
  return base64UrlEncode(await hmacSha256(sharedSecret, `browsish:notify:v1:${instanceId}`));
}
import type { GcpConfig } from "../config.ts";
import type { GceVmPoolManager } from "../compute/gce_pool.ts";
import type { ControlPlaneStore, GceVmRecord } from "../db/store.ts";

export const BROWSISH_PORT = 4747;
export const BROWSISH_MCP_PORT = 4748;
export const BROWSISH_EXIT_NODE_PORT = 4749;

const READY_TIMEOUT_MS = 90_000;
const MAX_REPORT_SIDE_BYTES = 20 * 1024 * 1024;
const DIAGNOSTICS_DELAY_MS = 25_000;

export interface ContainerActivity {
  active_clients?: number;
  last_activity_ms?: number;
  last_input_ms?: number | null;
}

export interface SnapshotRecord {
  savedAt: number;
  sizeBytes: number | null;
  reason: string;
}

export interface InstanceStatusPayload {
  instanceId: string;
  running: boolean;
  ready: boolean;
  asleep: boolean;
  asleepSinceMs: number | null;
  vmName: string | null;
  zone: string | null;
  activeImageRef: string | null;
  bootId: string | null;
  activeClients: number;
  idleMs: number;
  inputIdleMs: number | null;
  lastActivityMs: number;
  lastInputMs: number | null;
  snapshot: SnapshotRecord | null;
  bootProgress: { stage: string; detail: string; startedAt: number; error: string | null } | null;
}

export interface LoopinDelegatedAuth {
  user: Record<string, unknown>;
  accessToken: string;
  expiresAt: number;
}

export class GcpInstanceManager {
  private readonly config: GcpConfig;
  private readonly store: ControlPlaneStore;
  private readonly bucket: ObjectStore;
  private readonly pool: GceVmPoolManager;
  private readonly fetchFn: typeof fetch;
  private readonly bootProgressMap = new Map<
    string,
    { stage: string; detail: string; startedAt: number; error: string | null }
  >();
  private readonly closeSocketsCallbacks = new Set<(instanceId: string, code: number, reason: string) => void>();

  constructor(params: {
    config: GcpConfig;
    store: ControlPlaneStore;
    bucket: ObjectStore;
    pool: GceVmPoolManager;
    fetchFn?: typeof fetch;
  }) {
    this.config = params.config;
    this.store = params.store;
    this.bucket = params.bucket;
    this.pool = params.pool;
    this.fetchFn = params.fetchFn ?? fetch;
  }

  onCloseInstanceSockets(cb: (instanceId: string, code: number, reason: string) => void): void {
    this.closeSocketsCallbacks.add(cb);
  }

  private notifyCloseSockets(instanceId: string, code: number, reason: string): void {
    for (const cb of this.closeSocketsCallbacks) {
      try {
        cb(instanceId, code, reason);
      } catch {
        // ignore listener errors
      }
    }
  }

  private setProgress(instanceId: string, stage: string, detail: string, error: string | null = null): void {
    const prev = this.bootProgressMap.get(instanceId);
    this.bootProgressMap.set(instanceId, {
      stage,
      detail,
      startedAt: prev?.startedAt ?? Date.now(),
      error,
    });
  }

  clearProgress(instanceId: string): void {
    this.bootProgressMap.delete(instanceId);
  }

  getProgress(instanceId: string) {
    return this.bootProgressMap.get(instanceId) ?? null;
  }

  async bindOwner(instanceId: string, ownerSub: string): Promise<void> {
    const existing = await this.store.getInstanceState(instanceId, "owner_sub");
    if (existing !== ownerSub) {
      await this.store.setInstanceState(instanceId, "owner_sub", ownerSub);
    }
  }

  async getOwnerSub(instanceId: string): Promise<string | null> {
    return this.store.getInstanceState(instanceId, "owner_sub");
  }

  async getRunningVm(instanceId: string): Promise<GceVmRecord | null> {
    const vm = await this.store.getVmForInstance(instanceId);
    if (!vm || vm.state !== "assigned" || !vm.internalIp) return null;
    const stopping = await this.store.getInstanceState(instanceId, "volume_stopping");
    if (stopping === "1") return null;
    return vm;
  }

  vmHttpBase(vm: GceVmRecord, port = BROWSISH_PORT): string {
    if (!vm.internalIp) throw new Error(`VM ${vm.vmName} has no internal IP`);
    return `http://${vm.internalIp}:${port}`;
  }

  async isWarmAndReady(instanceId: string): Promise<boolean> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) return false;
    const activeImage = await this.store.getInstanceState(instanceId, "active_image_ref");
    return Boolean(activeImage);
  }

  async isAsleep(instanceId: string): Promise<boolean> {
    const vm = await this.getRunningVm(instanceId);
    if (vm) return false;
    const asleepSince = await this.store.getInstanceState(instanceId, "asleep_since_ms");
    return Boolean(asleepSince);
  }

  async isUpForTabLink(instanceId: string, tab: string, site: string | null): Promise<boolean> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) return false;
    try {
      const res = await this.fetchFn(`${this.vmHttpBase(vm)}/api/tabs`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return false;
      }
      const data = (await res.json()) as {
        boot_id?: unknown;
        tabs?: Array<{ tab_id?: unknown; site?: unknown }>;
      };
      if (typeof data?.boot_id !== "string" || !tab.startsWith(`${data.boot_id}.`)) return false;
      if (site === null) return true;
      const tabId = Number(tab.slice(data.boot_id.length + 1));
      const entry = Array.isArray(data.tabs) ? data.tabs.find((t) => t.tab_id === tabId) : undefined;
      return entry !== undefined && "site" in entry;
    } catch {
      return false;
    }
  }

  async touchActivity(instanceId: string, isInput = false): Promise<void> {
    const now = String(Date.now());
    await this.store.setInstanceState(instanceId, "last_activity_ms", now);
    if (isInput) {
      await this.store.setInstanceState(instanceId, "last_input_ms", now);
    }
  }

  async getStoredViewportState(instanceId: string): Promise<StoredViewportState | null> {
    const raw = await this.store.getInstanceState(instanceId, "last_viewport_state");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredViewportState>;
      if (
        typeof parsed.w === "number" &&
        typeof parsed.h === "number" &&
        typeof parsed.lastSizeChangeAt === "number" &&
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
    } catch {
      // ignore corrupt state
    }
    return null;
  }

  async recordViewportState(
    instanceId: string,
    vp: ViewportMetrics,
    explicitResize: boolean,
  ): Promise<void> {
    const now = Date.now();
    const w = Math.round(vp.w);
    const h = Math.round(vp.h);
    const dpr = vp.dpr > 0 ? vp.dpr : 1;
    if (w < 100 || h < 100) return;
    const prev = await this.getStoredViewportState(instanceId);
    if (!prev) {
      await this.store.setInstanceState(
        instanceId,
        "last_viewport_state",
        JSON.stringify({ w, h, dpr, lastSizeChangeAt: now } satisfies StoredViewportState),
      );
      return;
    }
    const diff = isSignificantlyDifferentViewport(prev, { w, h });
    if (explicitResize || !diff) {
      await this.store.setInstanceState(
        instanceId,
        "last_viewport_state",
        JSON.stringify({
          w,
          h,
          dpr,
          lastSizeChangeAt: explicitResize && diff ? now : prev.lastSizeChangeAt,
        } satisfies StoredViewportState),
      );
    }
  }

  private async waitForHealthz(vm: GceVmRecord, timeoutMs = READY_TIMEOUT_MS): Promise<boolean> {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) {
      const elapsed = Date.now() - startedAt;
      const { probeTimeoutMs, retryIntervalMs } = healthzProbeSchedule(elapsed);
      try {
        const res = await this.fetchFn(`${this.vmHttpBase(vm)}/healthz`, {
          signal: AbortSignal.timeout(Math.min(probeTimeoutMs, Math.max(200, deadline - Date.now()))),
        });
        await res.body?.cancel();
        if (res.ok) return true;
      } catch {
        // Still starting.
      }
      await new Promise((r) => setTimeout(r, retryIntervalMs));
    }
    return false;
  }

  private hasCladefsConfig(): boolean {
    return Boolean(
      this.config.CLADEFS_BUCKET_URL &&
        this.config.CLADEFS_S3_ENDPOINT &&
        this.config.CLADEFS_AWS_ACCESS_KEY_ID &&
        this.config.CLADEFS_AWS_SECRET_ACCESS_KEY &&
        this.config.CLADEFS_MASTER_KEY,
    );
  }

  private async getOrCreateWgKeypair(instanceId: string): Promise<WireGuardKeypair> {
    const raw = await this.store.getInstanceState(instanceId, "isp_wg_keypair");
    if (raw) {
      try {
        const kp = JSON.parse(raw) as Partial<WireGuardKeypair>;
        if (kp.privateKey && kp.publicKey) {
          return { privateKey: kp.privateKey, publicKey: kp.publicKey };
        }
      } catch {
        // regenerate below
      }
    }
    const kp = generateWireGuardKeypair();
    await this.store.setInstanceState(instanceId, "isp_wg_keypair", JSON.stringify(kp));
    return kp;
  }

  private async resolveIspPeerForBoot(
    instanceId: string,
    ownerSub: string | null,
  ): Promise<{ wgConfig?: string; activePeerId?: string }> {
    const pool = parseIspEgressPool(this.config.ispEgressPool);
    if (pool.peers.length === 0) return {};
    const acctMode = ownerSub
      ? (await this.store.getIspEgressConfig(ownerSub)).mode
      : ISP_EGRESS_MODE_AUTO;
    if (acctMode === ISP_EGRESS_MODE_DIRECT) return {};
    const chosen = selectIspPeerForUser(pool, ownerSub ?? instanceId, acctMode);
    if (!chosen) return {};
    const kp = await this.getOrCreateWgKeypair(instanceId);
    const resolved = await resolveIspPeerForContainer(chosen, {
      clientId: instanceId,
      getOrCreateKeypair: () => kp,
      fetchFn: this.fetchFn,
    });
    if (chosen.kind === "hub") {
      await this.store.setInstanceState(instanceId, "isp_hub_peer_id", chosen.id);
    }
    await this.store.setInstanceState(instanceId, "isp_active_peer_id", resolved.id);
    return {
      wgConfig: serializePeerForContainer(resolved),
      activePeerId: resolved.id,
    };
  }

  private async releaseActiveIspLease(instanceId: string): Promise<void> {
    const hubId = await this.store.getInstanceState(instanceId, "isp_hub_peer_id");
    if (!hubId) return;
    await this.store.deleteInstanceState(instanceId, "isp_hub_peer_id");
    const pool = parseIspEgressPool(this.config.ispEgressPool);
    const hub = pool.peers.find((p): p is IspEgressHubPeer => p.kind === "hub" && p.id === hubId);
    if (hub) {
      await releaseIspHubLease(hub, instanceId, { fetchFn: this.fetchFn }).catch(() => {});
    }
  }

  /**
   * Ensures a browser instance has a healthy GCE VM + running `browsish-chrome` container,
   * attaching its cladefs profile volume from GCS on boot.
   */
  async ensureRunning(
    instanceId: string,
    options?: {
      startUrl?: string | null;
      ownerSub?: string | null;
      origin?: string | null;
    },
  ): Promise<GceVmRecord> {
    const fast = await this.getRunningVm(instanceId);
    if (fast) {
      try {
        const res = await this.fetchFn(`${this.vmHttpBase(fast)}/healthz`, {
          signal: AbortSignal.timeout(1_500),
        });
        await res.body?.cancel();
        if (res.ok) return fast;
      } catch {
        // Fall through to locked boot / recovery.
      }
    }

    return this.store.withInstanceLock(instanceId, async () => {
      // Re-check inside lock.
      const existing = await this.getRunningVm(instanceId);
      if (existing) {
        try {
          const res = await this.fetchFn(`${this.vmHttpBase(existing)}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          });
          await res.body?.cancel();
          if (res.ok) return existing;
        } catch {
          // Dead container or VM; replace below.
        }
      }

      const ownerSub = options?.ownerSub ?? (await this.getOwnerSub(instanceId));
      if (ownerSub) {
        await this.bindOwner(instanceId, ownerSub);
        const lease = await this.store.checkAndStartLease(ownerSub, instanceId);
        if (!lease.allowed) {
          throw Object.assign(new Error("Trial quota exhausted"), {
            code: "QUOTA_EXHAUSTED",
            quota: lease.summary,
          });
        }
      }

      const bootStartMs = Date.now();
      this.setProgress(instanceId, "vm", "Acquiring browser VM…");

      const desiredImage = this.config.browsishChromeImage;
      const { vm, fromWarmPool } = await this.pool.acquireVmForInstance(instanceId, desiredImage);
      const agent = this.pool.agentFor(vm);

      try {
        const env: Record<string, string> = {};
        if (options?.startUrl) env.BROWSISH_START_URL = options.startUrl;

        const effectiveOrigin = options?.origin || this.config.publicOrigin;
        if (effectiveOrigin && this.config.sharedSecret) {
          env.BROWSISH_NOTIFY_URL = `${effectiveOrigin}/_browsish/notify`;
          env.BROWSISH_NOTIFY_INSTANCE = instanceId;
          env.BROWSISH_NOTIFY_SECRET = await computeNotifySecret(this.config.sharedSecret, instanceId);
        }

        // Built-in ISP WireGuard egress
        const isp = await this.resolveIspPeerForBoot(instanceId, ownerSub);
        if (isp.wgConfig) env.BROWSISH_WG_CONFIG = isp.wgConfig;

        // Account-wide Tailscale auto-connect on boot
        if (ownerSub) {
          const ts = await this.store.getTailscaleInternalConfig(ownerSub);
          if (ts.configured && ts.authKey) {
            env.BROWSISH_TS_AUTHKEY = ts.authKey;
            env.BROWSISH_TS_HOSTNAME = sanitizeTailscaleHostname(`browsish-${instanceId.slice(-8)}`);
            if (ts.exitNode) env.BROWSISH_TS_EXIT_NODE = ts.exitNode;
          }
        }

        // Cladefs profile volume over GCS S3 Interoperability
        let bootEnvForExec: Record<string, string> | undefined;
        let existingCell = await this.store.getInstanceState(instanceId, "volume_cell");
        const needsFormat = (await this.store.getInstanceState(instanceId, "volume_needs_format")) === "1";
        const useCladefs = this.hasCladefsConfig();
        let directAttach = false;

        if (useCladefs) {
          const token = await this.store.allocatePlacementToken(instanceId);
          directAttach = Boolean(existingCell && !needsFormat);
          bootEnvForExec = profileVolumeBootEnv(
            this.config,
            token,
            directAttach ? existingCell! : undefined,
          );
          Object.assign(env, bootEnvForExec);
          if (!directAttach) {
            env.BROWSISH_WAIT_FOR_MIGRATION = "1";
          }
        }

        this.setProgress(
          instanceId,
          "container",
          fromWarmPool ? "Starting browser on warm VM…" : "Starting browser container…",
        );

        await agent.assign({
          instanceId,
          imageRef: desiredImage || undefined,
          env,
          waitForHealthzMs: directAttach || !useCladefs ? 0 : 0,
        });

        // First boot (or unformatted cell): create + format + attach cladefs cell, then release Chrome.
        if (useCladefs && !directAttach) {
          this.setProgress(instanceId, "volume", "Creating profile volume in GCS…");
          const vol = new ProfileVolume(agent.asExecRunner(), bootEnvForExec);
          if (!existingCell) {
            existingCell = await vol.create();
            await this.store.setInstanceState(instanceId, "volume_cell", existingCell);
            await this.store.setInstanceState(instanceId, "volume_needs_format", "1");
          }
          await vol.attach(existingCell, true, { release: true });
          await this.store.deleteInstanceState(instanceId, "volume_needs_format");
        }

        this.setProgress(instanceId, "chrome", "Waiting for Chromium…");
        const healthy = await this.waitForHealthz(vm, READY_TIMEOUT_MS);
        if (!healthy) {
          throw new Error(`Browser on ${vm.vmName} did not pass /healthz within ${READY_TIMEOUT_MS}ms`);
        }

        // Capture boot_id from /api/tabs for tab links.
        let bootId: string | null = null;
        try {
          const tabRes = await this.fetchFn(`${this.vmHttpBase(vm)}/api/tabs`, {
            signal: AbortSignal.timeout(3_000),
          });
          if (tabRes.ok) {
            const tabData = (await tabRes.json()) as { boot_id?: unknown };
            if (typeof tabData.boot_id === "string") bootId = tabData.boot_id;
          }
        } catch {
          // ignore
        }

        const now = Date.now();
        await this.store.updateVm(vm.vmName, { bootId, lastHeartbeatAt: now });
        await this.store.setInstanceState(instanceId, "active_image_ref", desiredImage || "default");
        await this.store.setInstanceState(instanceId, "last_activity_ms", String(now));
        await this.store.setInstanceState(instanceId, "last_input_ms", String(now));
        await this.store.deleteInstanceState(instanceId, "asleep_since_ms");
        await this.store.deleteInstanceState(instanceId, "volume_stopping");
        this.clearProgress(instanceId);

        const totalMs = now - bootStartMs;
        if (useCladefs && directAttach) {
          const execStart = Date.now();
          const timing = await new ProfileVolume(agent.asExecRunner()).readBootTiming().catch(() => null);
          const breakdown = timing
            ? computeDirectBootBreakdown({ totalMs, timing, execDelayMs: Date.now() - execStart })
            : null;
          console.log(
            `Cold boot ready in ${totalMs}ms (vm=${vm.vmName} warm=${fromWarmPool}` +
              (breakdown
                ? ` vmBoot=${breakdown.vmBootMs}ms attach=${breakdown.attachMs}ms launch=${breakdown.launchMs}ms`
                : "") +
              (timing ? ` launch=${formatLaunchIo(timing.launchIo)}` : "") +
              ")",
          );
          this.scheduleDiagnosticsCapture(instanceId, vm);
        } else {
          console.log(`Cold boot ready in ${totalMs}ms (vm=${vm.vmName} warm=${fromWarmPool})`);
        }

        return (await this.store.getVmByName(vm.vmName)) ?? vm;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setProgress(instanceId, "error", "Browser failed to start", msg);
        await this.pool.forceDeleteVm(vm.vmName).catch(() => {});
        throw err;
      }
    });
  }

  private scheduleDiagnosticsCapture(instanceId: string, vm: GceVmRecord): void {
    const timer = setTimeout(() => {
      void this.captureBootDiagnostics(instanceId, vm).catch(() => {});
    }, DIAGNOSTICS_DELAY_MS);
    timer.unref?.();
  }

  private async captureBootDiagnostics(instanceId: string, vm: GceVmRecord): Promise<void> {
    const current = await this.getRunningVm(instanceId);
    if (!current || current.vmName !== vm.vmName) return;
    const keys = bootDiagnosticsKeys(instanceId);
    const vol = new ProfileVolume(this.pool.agentFor(vm).asExecRunner());
    const bootLog = await vol.bootLog().catch(() => null);
    if (bootLog) {
      await this.bucket.put(keys.bootLog, bootLog, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
      });
    }
    const existingSurvey = await this.bucket.head(keys.survey);
    if (!existingSurvey) {
      const survey = await vol.survey().catch(() => null);
      if (survey) {
        await this.bucket.put(keys.survey, survey, {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
      }
    }
  }

  async sleepInstance(instanceId: string, reason: string): Promise<SnapshotRecord | null> {
    return this.store.withInstanceLock(instanceId, async () => {
      const vm = await this.store.getVmForInstance(instanceId);
      const now = Date.now();
      await this.store.setInstanceState(instanceId, "asleep_since_ms", String(now));
      await this.store.setInstanceState(instanceId, "volume_stopping", "1");
      this.notifyCloseSockets(instanceId, 4011, "browsish:asleep");

      let snapshot: SnapshotRecord | null = null;
      if (vm) {
        const { usedBytes } = await this.pool.releaseAndDeleteVm(vm.vmName, {
          quiesce: true,
          detachVolume: this.hasCladefsConfig(),
        });
        snapshot = { savedAt: Date.now(), sizeBytes: usedBytes, reason };
        await this.store.setInstanceState(instanceId, "snapshot_meta", JSON.stringify(snapshot));
      }

      await this.releaseActiveIspLease(instanceId);
      const ownerSub = await this.getOwnerSub(instanceId);
      if (ownerSub) {
        await this.store.endLease(ownerSub, instanceId).catch(() => {});
      }
      await this.store.deleteInstanceState(instanceId, "active_image_ref");
      await this.store.deleteInstanceState(instanceId, "volume_stopping");
      return snapshot;
    });
  }

  async destroyInstance(instanceId: string): Promise<void> {
    await this.sleepInstance(instanceId, "destroy").catch(() => {});
    await this.store.clearInstanceAllState(instanceId);
  }

  async takeLiveSnapshot(instanceId: string, reason = "manual"): Promise<SnapshotRecord> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) throw new Error("Browser is not running");
    let usedBytes: number | null = null;
    if (this.hasCladefsConfig()) {
      usedBytes = await new ProfileVolume(this.pool.agentFor(vm).asExecRunner()).sync();
    }
    const snap: SnapshotRecord = { savedAt: Date.now(), sizeBytes: usedBytes, reason };
    await this.store.setInstanceState(instanceId, "snapshot_meta", JSON.stringify(snap));
    return snap;
  }

  async queryActivity(vm: GceVmRecord): Promise<ContainerActivity | null> {
    try {
      const res = await this.fetchFn(`${this.vmHttpBase(vm)}/api/activity`, {
        signal: AbortSignal.timeout(3_000),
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

  async readActivity(instanceId: string, activity: ContainerActivity | null): Promise<ActivityReading> {
    const storedAct = Number((await this.store.getInstanceState(instanceId, "last_activity_ms")) ?? "0") || 0;
    const lastActivityMs = Math.max(storedAct, activity?.last_activity_ms ?? 0);
    if (lastActivityMs > storedAct) {
      await this.store.setInstanceState(instanceId, "last_activity_ms", String(lastActivityMs));
    }
    const storedInp = Number((await this.store.getInstanceState(instanceId, "last_input_ms")) ?? "0") || 0;
    const containerInp = activity?.last_input_ms;
    const lastInputMs =
      typeof containerInp === "number" ? Math.max(storedInp, containerInp) : storedInp > 0 ? storedInp : null;
    if (lastInputMs !== null && lastInputMs > storedInp) {
      await this.store.setInstanceState(instanceId, "last_input_ms", String(lastInputMs));
    }
    return {
      activeClients: activity?.active_clients ?? 0,
      lastActivityMs,
      lastInputMs,
    };
  }

  async getStatus(instanceId: string): Promise<InstanceStatusPayload> {
    const vm = await this.getRunningVm(instanceId);
    const stateMap = await this.store.getInstanceStateMap(instanceId);
    const activity = vm ? await this.queryActivity(vm) : null;
    const reading = await this.readActivity(instanceId, activity);
    const now = Date.now();
    const asleepSince = stateMap.asleep_since_ms ? Number(stateMap.asleep_since_ms) : null;
    let snapshot: SnapshotRecord | null = null;
    if (stateMap.snapshot_meta) {
      try {
        snapshot = JSON.parse(stateMap.snapshot_meta) as SnapshotRecord;
      } catch {
        snapshot = null;
      }
    }
    return {
      instanceId,
      running: Boolean(vm),
      ready: Boolean(vm && stateMap.active_image_ref),
      asleep: !vm && asleepSince !== null,
      asleepSinceMs: !vm ? asleepSince : null,
      vmName: vm?.vmName ?? null,
      zone: vm?.zone ?? null,
      activeImageRef: stateMap.active_image_ref ?? null,
      bootId: vm?.bootId ?? null,
      activeClients: reading.activeClients,
      idleMs: reading.lastActivityMs > 0 ? Math.max(0, now - reading.lastActivityMs) : 0,
      inputIdleMs: reading.lastInputMs !== null ? Math.max(0, now - reading.lastInputMs) : null,
      lastActivityMs: reading.lastActivityMs,
      lastInputMs: reading.lastInputMs,
      snapshot,
      bootProgress: this.getProgress(instanceId),
    };
  }

  async execCtl(
    instanceId: string,
    args: string[],
    env?: Record<string, string>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) throw new Error("Browser is not running");
    return this.pool.agentFor(vm).execCommand(["/usr/local/bin/browsish-ctl", ...args], { env });
  }

  async ensureMcpBridgeRunning(instanceId: string): Promise<GceVmRecord> {
    const vm = await this.ensureRunning(instanceId);
    try {
      const res = await this.fetchFn(`${this.vmHttpBase(vm, BROWSISH_MCP_PORT)}/healthz`, {
        signal: AbortSignal.timeout(1_500),
      });
      await res.body?.cancel();
      if (res.ok) return vm;
    } catch {
      // Not started yet.
    }
    const r = await this.execCtl(instanceId, ["mcp-start"]);
    if (r.exitCode !== 0) {
      throw new Error(`Failed to start MCP bridge: ${r.stderr.slice(-400)}`);
    }
    return vm;
  }

  async pushLoopinAuth(instanceId: string, auth: LoopinDelegatedAuth | null): Promise<boolean> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) return false;
    try {
      if (!auth) {
        const res = await this.fetchFn(`${this.vmHttpBase(vm, BROWSISH_MCP_PORT)}/loopin-auth`, {
          method: "DELETE",
          signal: AbortSignal.timeout(2_000),
        });
        await res.body?.cancel();
        return res.ok;
      }
      await this.ensureMcpBridgeRunning(instanceId);
      const res = await this.fetchFn(`${this.vmHttpBase(vm, BROWSISH_MCP_PORT)}/loopin-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(auth),
        signal: AbortSignal.timeout(3_000),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  async getTailscaleStatus(instanceId: string): Promise<TailscaleSummary> {
    const r = await this.execCtl(instanceId, ["ts-status"]);
    return parseTailscaleCtlStatus(r.stdout);
  }

  async getIspEgressStatus(instanceId: string): Promise<WireGuardCtlStatus> {
    const r = await this.execCtl(instanceId, ["wg-status"]);
    return parseWireGuardCtlStatus(r.stdout);
  }

  async syncAccountTailscale(instanceId: string, ownerSub: string): Promise<void> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) return;
    const cfg = await this.store.getTailscaleInternalConfig(ownerSub);
    const appliedVersion = Number(
      (await this.store.getInstanceState(instanceId, "ts_account_version")) ?? "0",
    );
    const status = await this.getTailscaleStatus(instanceId).catch(() => null);
    const versionMismatch = appliedVersion !== cfg.version;
    const unhealthy = cfg.configured && status ? needsTailscaleAccountSync(status, cfg.exitNode) : false;
    if (!versionMismatch && !unhealthy) return;

    if (!cfg.configured || !cfg.authKey) {
      await this.execCtl(instanceId, ["ts-disconnect"]).catch(() => {});
    } else {
      const host = sanitizeTailscaleHostname(instanceId);
      await this.execCtl(
        instanceId,
        ["ts-boot-connect", host, cfg.exitNode || ""],
        { BROWSISH_TS_AUTHKEY: cfg.authKey },
      ).catch(() => {});
    }
    await this.store.setInstanceState(instanceId, "ts_account_version", String(cfg.version));
  }

  async applyIspEgressMode(instanceId: string, ownerSub: string, mode: string): Promise<WireGuardCtlStatus> {
    const vm = await this.getRunningVm(instanceId);
    if (!vm) throw new Error("Browser is not running");
    await this.releaseActiveIspLease(instanceId);
    if (mode === ISP_EGRESS_MODE_DIRECT) {
      await this.execCtl(instanceId, ["wg-down"]);
      await this.store.deleteInstanceState(instanceId, "isp_active_peer_id");
      return this.getIspEgressStatus(instanceId);
    }
    const pool = parseIspEgressPool(this.config.ispEgressPool);
    const chosen = selectIspPeerForUser(pool, ownerSub, mode);
    if (!chosen) {
      await this.execCtl(instanceId, ["wg-down"]);
      return this.getIspEgressStatus(instanceId);
    }
    const kp = await this.getOrCreateWgKeypair(instanceId);
    const resolved = await resolveIspPeerForContainer(chosen, {
      clientId: instanceId,
      getOrCreateKeypair: () => kp,
      fetchFn: this.fetchFn,
    });
    if (chosen.kind === "hub") {
      await this.store.setInstanceState(instanceId, "isp_hub_peer_id", chosen.id);
    }
    await this.store.setInstanceState(instanceId, "isp_active_peer_id", resolved.id);
    const wgConf = serializePeerForContainer(resolved);
    await this.execCtl(instanceId, ["wg-up-env"], { BROWSISH_WG_CONFIG: wgConf });
    return this.getIspEgressStatus(instanceId);
  }

  async admitReportSlot(instanceId: string): Promise<boolean> {
    return this.store.consumeRateLimit(`report:${instanceId}`, REPORTS_PER_HOUR, 3600);
  }

  async freezeReferenceFrames(instanceId: string): Promise<{ ok: boolean; status: number; body: string }> {
    const allowed = await this.store.consumeRateLimit(`freeze:${instanceId}`, FREEZES_PER_HOUR, 3600);
    if (!allowed) {
      return { ok: false, status: 429, body: JSON.stringify({ error: "Too many freezes this hour" }) };
    }
    const vm = await this.getRunningVm(instanceId);
    if (!vm) {
      return { ok: false, status: 503, body: JSON.stringify({ error: "Browser is not running" }) };
    }
    const res = await this.fetchFn(`${this.vmHttpBase(vm)}/api/reference-frames/freeze`, {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
    });
    return { ok: res.ok, status: res.status, body: await res.text() };
  }

  async reportBrowserSide(
    instanceId: string,
    reportId: string,
    viewer: ViewerReport,
  ): Promise<{
    owner: string | null;
    browser: BrowserSide;
    files: Partial<Record<ReportFileName, { bytes: number }>>;
  }> {
    const owner = await this.getOwnerSub(instanceId);
    const vm = await this.getRunningVm(instanceId);
    const files: Partial<Record<ReportFileName, { bytes: number }>> = {};
    const activeImageRef = await this.store.getInstanceState(instanceId, "active_image_ref");
    const browser: BrowserSide = {
      running: Boolean(vm),
      activeImageRef,
      currentImageRef: this.config.browsishChromeImage || activeImageRef,
      bootStage: this.getProgress(instanceId)?.stage ?? null,
      tabs: [],
      missing: {},
    };
    if (!vm) return { owner, browser, files };

    const base = this.vmHttpBase(vm);
    try {
      const tRes = await this.fetchFn(`${base}/api/tabs`, { signal: AbortSignal.timeout(4_000) });
      if (tRes.ok) {
        const tJson = (await tRes.json()) as { tabs?: unknown[] };
        if (Array.isArray(tJson.tabs)) browser.tabs = tJson.tabs;
      }
    } catch {
      // ignore tabs fetch error
    }

    const tabId = reportedTabId(viewer);
    const q = tabId !== null ? `?tab_id=${tabId}` : "";

    if (viewer.includeVisuals) {
      try {
        const sRes = await this.fetchFn(`${base}/api/screenshot${q}`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (sRes.ok && sRes.body) {
          const bytes = await readCapped(sRes.body, MAX_REPORT_SIDE_BYTES);
          if (bytes && bytes.byteLength > 0) {
            await this.bucket.put(reportFileKey(reportId, "reference.png"), bytes, {
              httpMetadata: { contentType: "image/png" },
            });
            files["reference.png"] = { bytes: bytes.byteLength };
          }
        }
      } catch (err) {
        browser.missing["reference.png"] = err instanceof Error ? err.message : "screenshot failed";
      }

      if (viewer.chromiumFreeze) {
        try {
          const fRes = await this.fetchFn(
            `${base}/api/reference-frames/${encodeURIComponent(viewer.chromiumFreeze)}`,
            { signal: AbortSignal.timeout(10_000) },
          );
          if (fRes.ok && fRes.body) {
            const bytes = await readCapped(fRes.body, MAX_REPORT_SIDE_BYTES);
            if (bytes && parseChromiumFrames(bytes)) {
              await this.bucket.put(reportFileKey(reportId, "chromium.brf"), bytes, {
                httpMetadata: { contentType: "application/octet-stream" },
              });
              files["chromium.brf"] = { bytes: bytes.byteLength };
            }
          }
        } catch (err) {
          browser.missing["chromium.brf"] = err instanceof Error ? err.message : "frames fetch failed";
        }
      }
    }

    if (viewer.includePage) {
      try {
        const mRes = await this.fetchFn(`${base}/api/mhtml${q}`, {
          signal: AbortSignal.timeout(15_000),
        });
        if (mRes.ok && mRes.body) {
          const bytes = await readCapped(mRes.body, MAX_REPORT_SIDE_BYTES);
          if (bytes && bytes.byteLength > 0) {
            await this.bucket.put(reportFileKey(reportId, "page.mhtml"), bytes, {
              httpMetadata: { contentType: "multipart/related" },
            });
            files["page.mhtml"] = { bytes: bytes.byteLength };
          }
        }
      } catch (err) {
        browser.missing["page.mhtml"] = err instanceof Error ? err.message : "mhtml failed";
      }
    }

    return { owner, browser, files };
  }

  async getOrCreateVapidKeys(instanceId: string): Promise<VapidKeys> {
    const existing = await this.store.getInstanceState(instanceId, "vapid_keys_json");
    if (existing) {
      try {
        return JSON.parse(existing) as VapidKeys;
      } catch {
        // regenerate below
      }
    }
    const keys = await generateVapidKeyPair();
    await this.store.setInstanceState(instanceId, "vapid_keys_json", JSON.stringify(keys));
    return keys;
  }

  async fanoutWebPush(
    instanceId: string,
    payload: PushPayload,
  ): Promise<{ sent: number; failed: number }> {
    const subs = await this.store.listPushSubscriptions(instanceId);
    if (subs.length === 0) return { sent: 0, failed: 0 };
    const vapid = await this.getOrCreateVapidKeys(instanceId);
    const subject = this.config.PRIVACY_EMAIL
      ? `mailto:${this.config.PRIVACY_EMAIL}`
      : "mailto:noreply@browsish.local";
    let sent = 0;
    let failed = 0;
    await Promise.all(
      subs.map(async (sub: StoredPushSubscription) => {
        try {
          const res = await sendWebPush(sub, payload, vapid, subject);
          if (res.ok) sent += 1;
          else failed += 1;
          if (res.gone) {
            await this.store.deletePushSubscription(instanceId, sub.endpoint);
          }
        } catch {
          failed += 1;
        }
      }),
    );
    return { sent, failed };
  }

  /**
   * Periodic fleet reconciler (invoked by Cloud Scheduler every 2 min and/or in-process timer):
   * - Evaluates idle policy & trial quota on all running browsers, sleeping idle/exhausted ones
   * - Checkpoints live cladefs volumes to GCS
   * - Collects expired unopened short links
   * - Reconciles GCE VMs and tops up the warm standby pool
   */
  async reconcileAll(): Promise<{
    slept: Array<{ instanceId: string; reason: string }>;
    checkpointed: string[];
    pool: Awaited<ReturnType<GceVmPoolManager["reconcilePool"]>>;
  }> {
    const slept: Array<{ instanceId: string; reason: string }> = [];
    const checkpointed: string[] = [];
    const now = Date.now();

    const assignedVms = await this.store.listVms(["assigned"]);
    for (const vm of assignedVms) {
      if (!vm.instanceId) continue;
      const instanceId = vm.instanceId;
      try {
        // 1. Check owner trial quota heartbeat
        const ownerSub = await this.getOwnerSub(instanceId);
        if (ownerSub) {
          const beat = await this.store.heartbeatLease(ownerSub, instanceId);
          if (!beat.allowed) {
            await this.sleepInstance(instanceId, "quota_exhausted");
            slept.push({ instanceId, reason: "quota_exhausted" });
            continue;
          }
        }

        // 2. Check idle shutdown verdict (`idle_policy.ts`)
        const activity = await this.queryActivity(vm);
        const reading = await this.readActivity(instanceId, activity);
        const verdict = idleVerdict(now, reading);
        if (verdict.sleep) {
          await this.sleepInstance(instanceId, verdict.rule);
          slept.push({ instanceId, reason: verdict.rule });
          continue;
        }

        // 3. Periodic cladefs checkpoint to GCS so crash recovery loses at most ~1s
        if (this.hasCladefsConfig() && vm.internalIp) {
          await this.takeLiveSnapshot(instanceId, "periodic_checkpoint").catch(() => {});
          checkpointed.push(instanceId);
        }
      } catch (err) {
        console.error(`reconcileAll error for ${instanceId} (${vm.vmName}):`, err);
      }
    }

    await this.store.collectExpiredLinks().catch(() => {});
    const pool = await this.pool.reconcilePool();
    return { slept, checkpointed, pool };
  }
}

export async function signNotifyHmac(secret: string, instanceId: string): Promise<string> {
  return computeNotifySecret(secret, instanceId);
}
