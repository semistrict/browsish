// GCE Browser VM Pool Manager: 1 browser per GCE VM with a configurable warm standby pool
// (default 1 warm VM for fast launch; 0 for pure on-demand cold boot).
//
// Coordinates across stateless Cloud Run instances via PostgreSQL (`gce_vms` + `FOR UPDATE SKIP
// LOCKED`) and the Google Compute Engine v1 REST API.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GcpConfig } from "../config.ts";
import type { ControlPlaneStore, GceVmRecord } from "../db/store.ts";
import { MetadataTokenProvider, type GcpTokenProvider } from "./gcp_auth.ts";
import { VmAgentClient } from "./vm_agent_client.ts";

const COMPUTE_BASE = "https://compute.googleapis.com/compute/v1";
const VM_MANAGED_LABEL_KEY = "browsish-managed";
const VM_MANAGED_LABEL_VAL = "true";
const PROVISION_STALE_MS = 10 * 60_000;
const AGENT_READY_TIMEOUT_MS = 120_000;

export interface GceInstanceSummary {
  name: string;
  zone: string;
  status: string; // PROVISIONING | STAGING | RUNNING | STOPPING | TERMINATED
  internalIp: string | null;
  externalIp: string | null;
  labels: Record<string, string>;
}

export interface ComputeApiClient {
  createInstance(params: {
    name: string;
    zone: string;
    machineType: string;
    sourceImage: string;
    diskSizeGb: number;
    network: string;
    subnetwork: string;
    serviceAccount?: string;
    assignPublicIp: boolean;
    labels: Record<string, string>;
    metadata: Record<string, string>;
    tags: string[];
  }): Promise<GceInstanceSummary>;
  getInstance(zone: string, name: string): Promise<GceInstanceSummary | null>;
  listManagedInstances(zone: string): Promise<GceInstanceSummary[]>;
  deleteInstance(zone: string, name: string): Promise<void>;
}

function extractIps(inst: Record<string, unknown>): { internalIp: string | null; externalIp: string | null } {
  const nics = Array.isArray(inst.networkInterfaces)
    ? (inst.networkInterfaces as Array<Record<string, unknown>>)
    : [];
  const nic = nics[0];
  const internalIp = typeof nic?.networkIP === "string" ? nic.networkIP : null;
  const configs = Array.isArray(nic?.accessConfigs)
    ? (nic.accessConfigs as Array<Record<string, unknown>>)
    : [];
  const externalIp = typeof configs[0]?.natIP === "string" ? configs[0].natIP : null;
  return { internalIp, externalIp };
}

function parseGceInstance(raw: Record<string, unknown>, fallbackZone: string): GceInstanceSummary {
  const zoneUrl = typeof raw.zone === "string" ? raw.zone : fallbackZone;
  const zone = zoneUrl.includes("/") ? zoneUrl.slice(zoneUrl.lastIndexOf("/") + 1) : zoneUrl;
  const { internalIp, externalIp } = extractIps(raw);
  return {
    name: String(raw.name ?? ""),
    zone,
    status: String(raw.status ?? "UNKNOWN"),
    internalIp,
    externalIp,
    labels:
      raw.labels && typeof raw.labels === "object"
        ? Object.fromEntries(Object.entries(raw.labels as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : {},
  };
}

export class GceRestComputeApi implements ComputeApiClient {
  private readonly project: string;
  private readonly region: string;
  private readonly tokenProvider: GcpTokenProvider;
  private readonly fetchFn: typeof fetch;

  constructor(
    project: string,
    region: string,
    tokenProvider: GcpTokenProvider = new MetadataTokenProvider(),
    fetchFn: typeof fetch = fetch,
  ) {
    this.project = project;
    this.region = region;
    this.tokenProvider = tokenProvider;
    this.fetchFn = fetchFn;
  }

  private async request(
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const token = await this.tokenProvider.getAccessToken();
    const res = await this.fetchFn(`${COMPUTE_BASE}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  }

  private async waitZoneOperation(zone: string, opName: string, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { status, data } = await this.request(
        "GET",
        `/projects/${encodeURIComponent(this.project)}/zones/${encodeURIComponent(zone)}/operations/${encodeURIComponent(opName)}`,
      );
      if (status >= 400) {
        throw new Error(`GCE operation ${opName} poll failed (${status}): ${JSON.stringify(data).slice(0, 300)}`);
      }
      if (data.status === "DONE") {
        if (data.error) {
          throw new Error(`GCE operation ${opName} failed: ${JSON.stringify(data.error).slice(0, 400)}`);
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`Timed out waiting for GCE operation ${opName}`);
  }

  async createInstance(params: {
    name: string;
    zone: string;
    machineType: string;
    sourceImage: string;
    diskSizeGb: number;
    network: string;
    subnetwork: string;
    serviceAccount?: string;
    assignPublicIp: boolean;
    labels: Record<string, string>;
    metadata: Record<string, string>;
    tags: string[];
  }): Promise<GceInstanceSummary> {
    const networkUrl = params.network.includes("/")
      ? params.network
      : `projects/${this.project}/global/networks/${params.network}`;
    const subnetworkUrl = params.subnetwork.includes("/")
      ? params.subnetwork
      : `projects/${this.project}/regions/${this.region}/subnetworks/${params.subnetwork}`;

    const body = {
      name: params.name,
      machineType: `zones/${params.zone}/machineTypes/${params.machineType}`,
      labels: params.labels,
      tags: { items: params.tags },
      disks: [
        {
          boot: true,
          autoDelete: true,
          initializeParams: {
            sourceImage: params.sourceImage,
            diskSizeGb: String(params.diskSizeGb),
            diskType: `zones/${params.zone}/diskTypes/pd-balanced`,
          },
        },
      ],
      networkInterfaces: [
        {
          network: networkUrl,
          subnetwork: subnetworkUrl,
          ...(params.assignPublicIp
            ? { accessConfigs: [{ name: "External NAT", type: "ONE_TO_ONE_NAT" }] }
            : {}),
        },
      ],
      metadata: {
        items: Object.entries(params.metadata).map(([key, value]) => ({ key, value })),
      },
      ...(params.serviceAccount
        ? {
            serviceAccounts: [
              {
                email: params.serviceAccount,
                scopes: ["https://www.googleapis.com/auth/cloud-platform"],
              },
            ],
          }
        : {}),
      shieldedInstanceConfig: {
        enableSecureBoot: false,
        enableVtpm: true,
        enableIntegrityMonitoring: true,
      },
    };

    const { status, data } = await this.request(
      "POST",
      `/projects/${encodeURIComponent(this.project)}/zones/${encodeURIComponent(params.zone)}/instances`,
      body,
    );
    if (status >= 400) {
      throw new Error(`GCE createInstance ${params.name} failed (${status}): ${JSON.stringify(data).slice(0, 400)}`);
    }
    if (typeof data.name === "string") {
      await this.waitZoneOperation(params.zone, data.name);
    }
    const inst = await this.getInstance(params.zone, params.name);
    if (!inst) {
      throw new Error(`GCE instance ${params.name} not found after creation`);
    }
    return inst;
  }

  async getInstance(zone: string, name: string): Promise<GceInstanceSummary | null> {
    const { status, data } = await this.request(
      "GET",
      `/projects/${encodeURIComponent(this.project)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`,
    );
    if (status === 404) return null;
    if (status >= 400) {
      throw new Error(`GCE getInstance ${name} failed (${status}): ${JSON.stringify(data).slice(0, 300)}`);
    }
    return parseGceInstance(data, zone);
  }

  async listManagedInstances(zone: string): Promise<GceInstanceSummary[]> {
    const filter = encodeURIComponent(`labels.${VM_MANAGED_LABEL_KEY}="${VM_MANAGED_LABEL_VAL}"`);
    const { status, data } = await this.request(
      "GET",
      `/projects/${encodeURIComponent(this.project)}/zones/${encodeURIComponent(zone)}/instances?filter=${filter}`,
    );
    if (status >= 400) {
      throw new Error(`GCE listManagedInstances failed (${status}): ${JSON.stringify(data).slice(0, 300)}`);
    }
    const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
    return items.map((item) => parseGceInstance(item, zone));
  }

  async deleteInstance(zone: string, name: string): Promise<void> {
    const { status, data } = await this.request(
      "DELETE",
      `/projects/${encodeURIComponent(this.project)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`,
    );
    if (status === 404) return;
    if (status >= 400) {
      throw new Error(`GCE deleteInstance ${name} failed (${status}): ${JSON.stringify(data).slice(0, 300)}`);
    }
  }
}

function loadDefaultStartupScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = path.resolve(here, "../../vm/startup.sh");
  try {
    return fs.readFileSync(scriptPath, "utf8");
  } catch {
    return "#!/usr/bin/env bash\nsystemctl enable --now browsish-vm-agent.service\n";
  }
}

export class GceVmPoolManager {
  private readonly config: GcpConfig;
  private readonly store: ControlPlaneStore;
  private readonly compute: ComputeApiClient;
  private readonly agentFactory: (host: string) => VmAgentClient;
  private readonly startupScript: string;
  private replenishPromise: Promise<void> | null = null;

  constructor(params: {
    config: GcpConfig;
    store: ControlPlaneStore;
    compute: ComputeApiClient;
    agentFactory?: (host: string) => VmAgentClient;
    startupScript?: string;
  }) {
    this.config = params.config;
    this.store = params.store;
    this.compute = params.compute;
    this.agentFactory =
      params.agentFactory ??
      ((host: string) => new VmAgentClient(host, this.config.vmAgentPort, this.config.vmAgentToken));
    this.startupScript = params.startupScript ?? loadDefaultStartupScript();
  }

  agentFor(vm: GceVmRecord): VmAgentClient {
    if (!vm.internalIp) {
      throw new Error(`VM ${vm.vmName} has no internal IP`);
    }
    return this.agentFactory(vm.internalIp);
  }

  private generateVmName(kind: "warm" | "cold"): string {
    const rand = crypto.randomBytes(4).toString("hex");
    return `browsish-${kind}-${rand}`;
  }

  private sourceImageUrl(): string {
    if (this.config.gceImageFamily.includes("/")) return this.config.gceImageFamily;
    return `projects/${this.config.gcpProject}/global/images/family/${this.config.gceImageFamily}`;
  }

  private async waitForAgentReady(
    vm: GceVmRecord,
    timeoutMs = AGENT_READY_TIMEOUT_MS,
  ): Promise<void> {
    const agent = this.agentFor(vm);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const h = await agent.health(2_500);
        if (h.ok) return;
      } catch {
        // VM still booting docker / browsish-vm-agent.
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`Timed out waiting for browsish-vm-agent on ${vm.vmName} (${vm.internalIp})`);
  }

  private async createBrowserVm(params: {
    kind: "warm" | "cold";
    instanceId: string | null;
    imageRef: string | null;
  }): Promise<GceVmRecord> {
    if (this.config.maxTotalVms > 0) {
      const existing = await this.store.listVms(["provisioning", "warm", "assigned"]);
      if (existing.length >= this.config.maxTotalVms) {
        throw new Error(`GCE VM pool capacity reached (${this.config.maxTotalVms} VMs)`);
      }
    }

    const vmName = this.generateVmName(params.kind);
    const now = Date.now();
    await this.store.insertVm({
      vmName,
      zone: this.config.gcpZone,
      internalIp: null,
      externalIp: null,
      state: "provisioning",
      instanceId: params.instanceId,
      imageRef: params.imageRef,
      bootId: null,
      assignedAt: params.instanceId ? now : null,
      createdAt: now,
    });

    try {
      const created = await this.compute.createInstance({
        name: vmName,
        zone: this.config.gcpZone,
        machineType: this.config.gceMachineType,
        sourceImage: this.sourceImageUrl(),
        diskSizeGb: this.config.gceDiskSizeGb,
        network: this.config.gceNetwork,
        subnetwork: this.config.gceSubnetwork,
        serviceAccount: this.config.gceServiceAccount || undefined,
        assignPublicIp: this.config.gceAssignPublicIp,
        labels: {
          [VM_MANAGED_LABEL_KEY]: VM_MANAGED_LABEL_VAL,
          "browsish-role": params.kind,
        },
        metadata: {
          "startup-script": this.startupScript,
          "browsish-agent-token": this.config.vmAgentToken,
          "browsish-chrome-image": params.imageRef || this.config.browsishChromeImage,
        },
        tags: ["browsish-browser"],
      });

      const updated = await this.store.updateVm(vmName, {
        internalIp: created.internalIp,
        externalIp: created.externalIp,
        lastHeartbeatAt: Date.now(),
      });
      if (!updated) throw new Error(`VM record ${vmName} disappeared during creation`);
      return updated;
    } catch (err) {
      await this.compute.deleteInstance(this.config.gcpZone, vmName).catch(() => {});
      await this.store.deleteVmRecord(vmName).catch(() => {});
      throw err;
    }
  }

  /**
   * Acquires a ready GCE VM for `instanceId`:
   * 1. Returns existing healthy assigned VM if one already exists.
   * 2. Atomically claims an idle `warm` standby VM (and triggers async warm-pool replenishment).
   * 3. Falls back to creating a fresh GCE VM on demand (also used when `warmPoolSize === 0`).
   */
  async acquireVmForInstance(instanceId: string, imageRef?: string): Promise<{
    vm: GceVmRecord;
    fromWarmPool: boolean;
  }> {
    const desiredImage = imageRef || this.config.browsishChromeImage || null;

    // 1. Reuse existing assigned VM if still healthy.
    const existing = await this.store.getVmForInstance(instanceId);
    if (existing && existing.state === "assigned" && existing.internalIp) {
      try {
        const h = await this.agentFor(existing).health(2_500);
        if (h.ok) {
          return { vm: existing, fromWarmPool: false };
        }
      } catch {
        // Stale/dead VM: clean up and allocate a fresh one below.
        await this.forceDeleteVm(existing.vmName).catch(() => {});
      }
    }

    // 2. Try claiming a ready warm standby VM atomically.
    const claimed = await this.store.claimWarmVm(instanceId, desiredImage);
    if (claimed && claimed.internalIp) {
      try {
        const h = await this.agentFor(claimed).health(3_000);
        if (h.ok && h.state === "idle") {
          this.triggerReplenish();
          return { vm: claimed, fromWarmPool: true };
        }
      } catch {
        // Warm VM died before claim; discard and fall back to cold boot.
      }
      await this.forceDeleteVm(claimed.vmName).catch(() => {});
    }

    // 3. Cold-boot a fresh GCE VM on demand.
    const coldVm = await this.createBrowserVm({
      kind: "cold",
      instanceId,
      imageRef: desiredImage,
    });
    await this.waitForAgentReady(coldVm);
    const assigned = await this.store.updateVm(coldVm.vmName, {
      state: "assigned",
      assignedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    });
    this.triggerReplenish();
    return { vm: assigned ?? coldVm, fromWarmPool: false };
  }

  /**
   * Cleanly stops Chrome, flushes/detaches cladefs to GCS, and deletes the GCE VM.
   */
  async releaseAndDeleteVm(
    vmName: string,
    options?: { quiesce?: boolean; detachVolume?: boolean },
  ): Promise<{ usedBytes: number | null }> {
    const vm = await this.store.getVmByName(vmName);
    let usedBytes: number | null = null;
    if (vm) {
      await this.store.updateVm(vmName, { state: "stopping", lastHeartbeatAt: Date.now() });
      if (vm.internalIp) {
        try {
          const stopRes = await this.agentFor(vm).stop({
            quiesce: options?.quiesce ?? true,
            detachVolume: options?.detachVolume ?? true,
          });
          usedBytes = stopRes.usedBytes;
        } catch (err) {
          console.error(`GceVmPoolManager: agent stop failed on ${vmName}:`, err);
        }
      }
      await this.forceDeleteVm(vmName);
    }
    this.triggerReplenish();
    return { usedBytes };
  }

  async forceDeleteVm(vmName: string): Promise<void> {
    const vm = await this.store.getVmByName(vmName);
    const zone = vm?.zone ?? this.config.gcpZone;
    await this.store.updateVm(vmName, { state: "deleting" }).catch(() => {});
    await this.compute.deleteInstance(zone, vmName).catch((err) => {
      console.error(`GceVmPoolManager: deleteInstance ${vmName} failed:`, err);
    });
    await this.store.deleteVmRecord(vmName);
  }

  triggerReplenish(): void {
    if (this.config.warmPoolSize <= 0) return;
    if (this.replenishPromise) return;
    this.replenishPromise = this.replenishWarmPool()
      .then(() => undefined)
      .catch((err) => console.error("Warm pool replenishment error:", err))
      .finally(() => {
        this.replenishPromise = null;
      });
  }

  async replenishWarmPool(): Promise<{ created: string[]; promoted: string[] }> {
    const created: string[] = [];
    const promoted: string[] = [];
    if (this.config.warmPoolSize <= 0) return { created, promoted };

    const vms = await this.store.listVms(["provisioning", "warm"]);

    // Promote any unassigned provisioning VM whose agent is now healthy.
    for (const vm of vms) {
      if (vm.state === "provisioning" && vm.instanceId === null && vm.internalIp) {
        try {
          const h = await this.agentFor(vm).health(2_000);
          if (h.ok && h.state === "idle") {
            await this.store.updateVm(vm.vmName, { state: "warm", lastHeartbeatAt: Date.now() });
            promoted.push(vm.vmName);
          }
        } catch {
          // Still booting.
        }
      }
    }

    const currentWarmAndBooting = (await this.store.listVms(["provisioning", "warm"])).filter(
      (v) => v.instanceId === null,
    );
    const needed = Math.max(0, this.config.warmPoolSize - currentWarmAndBooting.length);
    for (let i = 0; i < needed; i++) {
      const vm = await this.createBrowserVm({
        kind: "warm",
        instanceId: null,
        imageRef: this.config.browsishChromeImage || null,
      });
      created.push(vm.vmName);
      // Wait briefly in background so the next reconcile or caller sees it ready quickly.
      void this.waitForAgentReady(vm)
        .then(async () => {
          const cur = await this.store.getVmByName(vm.vmName);
          if (cur && cur.state === "provisioning" && cur.instanceId === null) {
            await this.store.updateVm(vm.vmName, { state: "warm", lastHeartbeatAt: Date.now() });
          }
        })
        .catch(() => {});
    }

    return { created, promoted };
  }

  /**
   * Reconciles GCE reality against Postgres:
   * - Deletes orphaned managed GCE VMs not in DB or stuck in `deleting`.
   * - Removes DB records whose GCE VMs no longer exist.
   * - Reaps stale `provisioning` VMs older than 10 minutes.
   * - Tops up warm standby pool to `config.warmPoolSize`.
   */
  async reconcilePool(): Promise<{
    deletedOrphans: string[];
    prunedMissing: string[];
    promotedWarm: string[];
    createdWarm: string[];
  }> {
    const now = Date.now();
    const deletedOrphans: string[] = [];
    const prunedMissing: string[] = [];

    const [dbVms, gceVms] = await Promise.all([
      this.store.listVms(),
      this.compute.listManagedInstances(this.config.gcpZone),
    ]);
    const dbByName = new Map(dbVms.map((v) => [v.vmName, v]));
    const gceByName = new Map(gceVms.map((v) => [v.name, v]));

    // 1. Delete GCE VMs that are unknown to DB or stuck in deleting.
    for (const gce of gceVms) {
      const db = dbByName.get(gce.name);
      if (!db || db.state === "deleting") {
        await this.compute.deleteInstance(gce.zone, gce.name).catch(() => {});
        if (db) await this.store.deleteVmRecord(db.vmName);
        deletedOrphans.push(gce.name);
      }
    }

    // 2. Prune DB records whose GCE VM vanished, or reap stuck provisioning VMs.
    for (const db of dbVms) {
      const gce = gceByName.get(db.vmName);
      if (!gce || gce.status === "TERMINATED") {
        await this.store.deleteVmRecord(db.vmName);
        prunedMissing.push(db.vmName);
        continue;
      }
      if (db.state === "provisioning" && now - db.createdAt > PROVISION_STALE_MS) {
        await this.forceDeleteVm(db.vmName);
        deletedOrphans.push(db.vmName);
        continue;
      }
      if (gce.internalIp && db.internalIp !== gce.internalIp) {
        await this.store.updateVm(db.vmName, {
          internalIp: gce.internalIp,
          externalIp: gce.externalIp,
          lastHeartbeatAt: now,
        });
      }
    }

    // 3. Trim excess unassigned standby VMs when warmPoolSize was lowered (e.g. set to 0).
    const idleStandby = (await this.store.listVms(["warm", "provisioning"])).filter(
      (v) => v.instanceId === null,
    );
    const excessCount = Math.max(0, idleStandby.length - this.config.warmPoolSize);
    for (const vm of idleStandby.slice(0, excessCount)) {
      await this.forceDeleteVm(vm.vmName).catch(() => {});
      deletedOrphans.push(vm.vmName);
    }

    // 4. Promote ready warm VMs and replenish up to warmPoolSize.
    const { created: createdWarm, promoted: promotedWarm } = await this.replenishWarmPool();
    return { deletedOrphans, prunedMissing, promotedWarm, createdWarm };
  }
}
