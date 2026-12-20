import test from "node:test";
import assert from "node:assert/strict";
import { loadGcpConfig } from "../src/config.ts";
import { MemoryControlPlaneStore } from "../src/db/memory_store.ts";
import { GceVmPoolManager } from "../src/compute/gce_pool.ts";

class FakeComputeApi {
  constructor() {
    this.instances = new Map();
    this.nextIp = 10;
    this.created = [];
    this.deleted = [];
  }

  async createInstance(params) {
    const ip = `10.42.0.${this.nextIp++}`;
    const summary = {
      name: params.name,
      zone: params.zone,
      status: "RUNNING",
      internalIp: ip,
      externalIp: null,
      labels: params.labels,
    };
    this.instances.set(params.name, summary);
    this.created.push(summary);
    return summary;
  }

  async getInstance(_zone, name) {
    return this.instances.get(name) ?? null;
  }

  async listManagedInstances() {
    return [...this.instances.values()];
  }

  async deleteInstance(_zone, name) {
    this.instances.delete(name);
    this.deleted.push(name);
  }
}

function makeFakeAgentFactory() {
  const states = new Map();
  return {
    states,
    factory: (host) => ({
      async health() {
        const st = states.get(host) ?? { state: "idle", instanceId: null };
        return {
          ok: true,
          state: st.state,
          instanceId: st.instanceId,
          imageRef: "img:v1",
          assignedAt: null,
          containerRunning: st.state === "assigned",
          uptimeSec: 5,
        };
      },
      async stop() {
        states.set(host, { state: "idle", instanceId: null });
        return { ok: true, usedBytes: 1024 };
      },
    }),
  };
}

test("GceVmPoolManager claims warm VM fast, replenishes standby pool, and cleans orphans", async () => {
  const config = loadGcpConfig({
    GCP_PROJECT: "demo-proj",
    GCP_REGION: "us-central1",
    GCP_ZONE: "us-central1-a",
    VM_AGENT_TOKEN: "tok",
    BROWSISH_CHROME_IMAGE: "img:v1",
    WARM_POOL_SIZE: "1",
  });
  const store = new MemoryControlPlaneStore();
  const compute = new FakeComputeApi();
  const agents = makeFakeAgentFactory();

  const pool = new GceVmPoolManager({
    config,
    store,
    compute,
    agentFactory: agents.factory,
    startupScript: "#!/bin/sh\ntrue\n",
  });

  // Initial reconcile creates 1 warm VM and promotes it when ready
  const r1 = await pool.reconcilePool();
  assert.equal(r1.createdWarm.length, 1);
  // Wait briefly for background readiness promotion
  await new Promise((r) => setTimeout(r, 30));
  const vmsAfterWarm = await store.listVms(["warm"]);
  assert.equal(vmsAfterWarm.length, 1);

  // Acquiring VM for browser claims the warm VM immediately
  const acquired = await pool.acquireVmForInstance("u-1111111111-browser");
  assert.equal(acquired.fromWarmPool, true);
  assert.equal(acquired.vm.vmName, vmsAfterWarm[0].vmName);
  assert.equal(acquired.vm.state, "assigned");

  // Background replenish spins up a replacement warm VM
  await new Promise((r) => setTimeout(r, 40));
  const allVms = await store.listVms();
  assert.equal(allVms.length, 2);

  // Inject an orphaned GCE VM unknown to DB and verify reconcile deletes it
  await compute.createInstance({
    name: "browsish-orphan-dead",
    zone: "us-central1-a",
    labels: { "browsish-managed": "true" },
  });
  const r2 = await pool.reconcilePool();
  assert.deepEqual(r2.deletedOrphans, ["browsish-orphan-dead"]);
  assert.ok(compute.deleted.includes("browsish-orphan-dead"));

  // Releasing browser VM stops agent and deletes VM
  const rel = await pool.releaseAndDeleteVm(acquired.vm.vmName);
  assert.equal(rel.usedBytes, 1024);
  assert.ok(compute.deleted.includes(acquired.vm.vmName));
});

test("GceVmPoolManager supports WARM_POOL_SIZE=0 pure on-demand cold boot", async () => {
  const config = loadGcpConfig({
    GCP_PROJECT: "demo-proj",
    VM_AGENT_TOKEN: "tok",
    BROWSISH_CHROME_IMAGE: "img:v1",
    WARM_POOL_SIZE: "0",
  });
  const store = new MemoryControlPlaneStore();
  const compute = new FakeComputeApi();
  const agents = makeFakeAgentFactory();

  const pool = new GceVmPoolManager({
    config,
    store,
    compute,
    agentFactory: agents.factory,
    startupScript: "#!/bin/sh\ntrue\n",
  });

  const r1 = await pool.reconcilePool();
  assert.equal(r1.createdWarm.length, 0);

  const acq = await pool.acquireVmForInstance("u-2222222222-browser");
  assert.equal(acq.fromWarmPool, false);
  assert.equal(acq.vm.state, "assigned");
  assert.equal(compute.created.length, 1);
});
