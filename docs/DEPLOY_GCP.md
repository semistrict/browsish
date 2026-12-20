# Deploying Browsish on Google Cloud (Cloud Run + Cloud SQL + GCS + GCE)

`deploy/gcp/` deploys Browsish natively on Google Cloud with feature parity to [deploy/cloudflare/](../deploy/cloudflare/), sharing all control-plane logic through [`@browsish/control-plane`](../packages/control-plane/).

## Architecture

| Responsibility | Google Cloud Service | Implementation |
| --- | --- | --- |
| Control plane (HTTP router, Bouncer OIDC, MCP, capability links, WebSocket proxy, UI injection) | **Cloud Run Service** (`deploy/gcp/Dockerfile`) | [`deploy/gcp/src/server.ts`](../deploy/gcp/src/server.ts), [`router.ts`](../deploy/gcp/src/runtime/router.ts), [`ws_proxy.ts`](../deploy/gcp/src/runtime/ws_proxy.ts) |
| State (users, instances, trial quotas, short links, rotating device grants, VM pool, rate limits) | **Cloud SQL for PostgreSQL 16** (Private IP on VPC) | [`deploy/gcp/src/db/schema.ts`](../deploy/gcp/src/db/schema.ts), [`store.ts`](../deploy/gcp/src/db/store.ts) |
| Object storage & cladefs profile volumes | **Cloud Storage (GCS)** + scoped `browsish-cladefs` SA key | [`deploy/gcp/src/storage/gcs.ts`](../deploy/gcp/src/storage/gcs.ts) + native `gs://` `cladefsd` (GCS gRPC + conditional writes) |
| Isolated browser runtimes (`browsish-chrome`) | **GCE VMs** (1 browser per VM, configurable warm standby pool) | [`deploy/gcp/src/compute/gce_pool.ts`](../deploy/gcp/src/compute/gce_pool.ts), [`deploy/gcp/vm/browsish-vm-agent.mjs`](../deploy/gcp/vm/browsish-vm-agent.mjs) |
| Idle shutdown, cladefs checkpoints, warm-pool maintenance | **Cloud Scheduler** (`*/2 * * * *` → `POST /internal/cron/reconcile`) | [`deploy/gcp/src/runtime/instance_manager.ts`](../deploy/gcp/src/runtime/instance_manager.ts) |
| Secrets | **Secret Manager** | Provisioned in [`deploy/gcp/terraform/main.tf`](../deploy/gcp/terraform/main.tf) |

### Why GCE VMs for `browsish-chrome`?

Each browser runs in its own GCE VM with a real Linux kernel inside a private VPC subnet (reached by Cloud Run over **Direct VPC Egress** on TCP `4747`/`4748`/`4749`/`4751`). This preserves full parity with Cloudflare Containers:

- **cladefs profile volumes** (`/dev/fuse` + `losetup` + kernel XFS) backed natively by GCS (`gs://<bucket>/cladefs`, using `cladefsd`'s built-in GCS gRPC client and native conditional writes).
- **Kernel WireGuard ISP egress** (`ISP_EGRESS_POOL`), **Tailscale kernel exit nodes**, and **`browsish-exitd`** desktop exit nodes (`/dev/net/tun` + `ip rule` policy routing on `uid 1000`).
- **Fast launch via warm standby pool (`WARM_POOL_SIZE`):** defaults to `1` pre-booted GCE VM from a pre-baked image (containing Docker, `browsish-vm-agent`, and the pre-pulled `browsish-chrome` image), so opening a browser claims the warm VM immediately and starts Chromium in seconds while replenishing the standby VM asynchronously. Set `warm_pool_size = 0` to pay zero idle VM cost and cold-boot GCE VMs on demand.

### Security Isolation

- Browser VMs have a dedicated pull-only service account (`browsish-vm`: Artifact Registry Reader only — no DB, Secret Manager, GCS API, or Compute Admin permissions).
- [`deploy/gcp/vm/startup.sh`](../deploy/gcp/vm/startup.sh) installs `iptables` rules blocking Chrome (`uid 1000`) from reaching the GCE metadata server (`169.254.169.254`) or the local VM control agent (`TCP 4751`).
- Cladefs GCS HMAC credentials and `CLADEFS_MASTER_KEY` are sent per-boot over the authenticated internal VM agent (`VM_AGENT_TOKEN`) and immediately unset by `entrypoint.sh` before Chrome launches.
- Cloud SQL has no public IP (`ipv4_enabled = false`) and is reachable only over Private Services Access from the Cloud Run Direct VPC subnet.

## Prerequisites

- Google Cloud project with billing enabled and `gcloud` authenticated (`gcloud auth login` & `gcloud auth application-default login`).
- OpenTofu (`tofu`) or Terraform (`terraform >= 1.6`).
- Docker (for building `linux/amd64` images) and `pnpm` / Node 22.
- A built Linux Chrome bundle (`./chromium/build_single_binary.sh --chrome` → `target/release/browsish-chrome`) or an existing `browsish-chrome` image URI.

## First-Time Deployment

1. **Generate a Bouncer ML-DSA-65 origin key** (optional if only using signed capability links):

   ```bash
   pnpm --filter browsish-cloudflare run origin-key
   ```

2. **Create `deploy/gcp/terraform/terraform.tfvars`** (gitignored):

   ```bash
   cp deploy/gcp/terraform/terraform.tfvars.example deploy/gcp/terraform/terraform.tfvars
   # Edit project_id, region, zone, domain (optional), bouncer_origin_seed, bouncer_admins, warm_pool_size
   ```

3. **Ship everything end-to-end with [`scripts/ship-gcp.sh`](../scripts/ship-gcp.sh):**

   ```bash
   GCP_PROJECT=your-gcp-project-id \
   GCP_REGION=us-central1 \
   scripts/ship-gcp.sh --chrome target/release/browsish-chrome
   ```

   This single command:
   1. Typechecks and tests `@browsish/control-plane` and `browsish-gcp`.
   2. Builds and pushes `browsish-chrome:<sha>` and `control-plane:<sha>` to Artifact Registry.
   3. Runs `tofu apply` / `terraform apply` to provision VPC, Cloud NAT, Cloud SQL PostgreSQL 16, GCS bucket + 7-day report lifecycle + cladefs HMAC key, Secret Manager secrets, Cloud Run service, and the 2-minute Cloud Scheduler reconcile job.
   4. Bakes a fresh pre-pulled GCE browser VM image in family `browsish-browser` via [`deploy/gcp/vm/build-image.sh`](../deploy/gcp/vm/build-image.sh).
   5. Verifies `GET /healthz` on the deployed Cloud Run URL.

## Subsequent Updates

- **Control-plane / router / UI snippet changes only** (no Chrome rebuild):
  ```bash
  GCP_PROJECT=your-gcp-project-id scripts/ship-gcp.sh \
    --chrome-image us-central1-docker.pkg.dev/your-gcp-project-id/browsish/browsish-chrome:<existing-tag>
  ```
- **Skip Terraform and roll out a new Cloud Run revision directly:**
  ```bash
  GCP_PROJECT=your-gcp-project-id scripts/ship-gcp.sh --skip-terraform \
    --chrome-image us-central1-docker.pkg.dev/your-gcp-project-id/browsish/browsish-chrome:<existing-tag>
  ```
- **Local development (in-memory store + bucket, no GCP required):**
  ```bash
  SHARED_SECRET=$(openssl rand -hex 32) pnpm --filter browsish-gcp run start
  ```
