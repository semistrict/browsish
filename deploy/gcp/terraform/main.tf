locals {
  zone        = var.zone != "" ? var.zone : "${var.region}-a"
  bucket_name = "${var.name_prefix}-data-${var.project_id}"
  vpc_name    = "${var.name_prefix}-vpc"
  subnet_name = "${var.name_prefix}-subnet-${var.region}"
  apis = [
    "artifactregistry.googleapis.com",
    "cloudscheduler.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
    "storage.googleapis.com",
  ]
}

resource "google_project_service" "enabled" {
  for_each           = toset(local.apis)
  service            = each.value
  disable_on_destroy = false
}

# ------------------------------------------------------------------------------
# Artifact Registry (control plane + browsish-chrome images)
# ------------------------------------------------------------------------------

resource "google_artifact_registry_repository" "browsish" {
  location      = var.region
  repository_id = var.name_prefix
  format        = "DOCKER"
  description   = "Browsish control-plane and browsish-chrome container images"
  depends_on    = [google_project_service.enabled]
}

# ------------------------------------------------------------------------------
# VPC, Subnet, Cloud NAT, and Firewall
# ------------------------------------------------------------------------------

resource "google_compute_network" "vpc" {
  name                    = local.vpc_name
  auto_create_subnetworks = false
  depends_on              = [google_project_service.enabled]
}

resource "google_compute_subnetwork" "subnet" {
  name                     = local.subnet_name
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = "10.42.0.0/20"
  private_ip_google_access = true
}

resource "google_compute_router" "router" {
  count   = var.enable_cloud_nat ? 1 : 0
  name    = "${var.name_prefix}-router"
  region  = var.region
  network = google_compute_network.vpc.id
}

resource "google_compute_router_nat" "nat" {
  count                              = var.enable_cloud_nat ? 1 : 0
  name                               = "${var.name_prefix}-nat"
  router                             = google_compute_router.router[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
}

# Allow Cloud Run Direct VPC Egress (in the same subnet) to reach GCE browser VMs on
# browsish (4747), MCP bridge (4748), exitd (4749), and vm-agent (4751).
resource "google_compute_firewall" "allow_control_plane_to_browser_vms" {
  name    = "${var.name_prefix}-allow-cp-to-vms"
  network = google_compute_network.vpc.name

  allow {
    protocol = "tcp"
    ports    = ["4747", "4748", "4749", "4751"]
  }

  source_ranges = [google_compute_subnetwork.subnet.ip_cidr_range]
  target_tags   = ["browsish-browser"]
}

# Allow IAP SSH tunneling strictly to temporary image-builder VMs during `vm/build-image.sh`.
resource "google_compute_firewall" "allow_iap_ssh_builder" {
  name    = "${var.name_prefix}-allow-iap-ssh-builder"
  network = google_compute_network.vpc.name

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["browsish-img-builder"]
}

# ------------------------------------------------------------------------------
# Private Services Access + Cloud SQL for PostgreSQL 16
# ------------------------------------------------------------------------------

resource "google_compute_global_address" "private_service_range" {
  name          = "${var.name_prefix}-psa-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 20
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_vpc_connection" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]
  depends_on              = [google_project_service.enabled]
}

resource "random_password" "db_password" {
  length  = 32
  special = false
}

resource "google_sql_database_instance" "postgres" {
  name                = "${var.name_prefix}-pg"
  region              = var.region
  database_version    = "POSTGRES_16"
  deletion_protection = var.db_deletion_protection

  settings {
    edition           = "ENTERPRISE"
    tier              = var.db_tier
    availability_type = "ZONAL"
    disk_autoresize   = true
    disk_size         = 20

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = google_compute_network.vpc.id
      enable_private_path_for_google_cloud_services = true
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
  }

  depends_on = [google_service_networking_connection.private_vpc_connection]
}

resource "google_sql_database" "browsish" {
  name     = "browsish"
  instance = google_sql_database_instance.postgres.name
}

resource "google_sql_user" "browsish" {
  name     = "browsish"
  instance = google_sql_database_instance.postgres.name
  password = random_password.db_password.result
}

# ------------------------------------------------------------------------------
# Google Cloud Storage (cladefs cells, recordings, reports, diagnostics) + HMAC
# ------------------------------------------------------------------------------

resource "google_storage_bucket" "data" {
  name                        = local.bucket_name
  location                    = var.region
  uniform_bucket_level_access = true
  force_destroy               = false

  # Expire problem reports after 7 days (matching deploy/cloudflare R2 lifecycle rules).
  lifecycle_rule {
    condition {
      age            = 7
      matches_prefix = ["reports/", "reports-index/"]
    }
    action {
      type = "Delete"
    }
  }

  depends_on = [google_project_service.enabled]
}

resource "google_service_account" "cladefs_storage" {
  account_id   = "${var.name_prefix}-cladefs"
  display_name = "Browsish cladefs GCS Storage SA"
  depends_on   = [google_project_service.enabled]
}

resource "google_storage_bucket_iam_member" "cladefs_bucket_admin" {
  bucket = google_storage_bucket.data.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.cladefs_storage.email}"
}

# cladefsd checks storage.buckets.get on startup to detect GCS zonal vs regional buckets.
resource "google_storage_bucket_iam_member" "cladefs_bucket_reader" {
  bucket = google_storage_bucket.data.name
  role   = "roles/storage.legacyBucketReader"
  member = "serviceAccount:${google_service_account.cladefs_storage.email}"
}

resource "google_service_account_key" "cladefs" {
  service_account_id = google_service_account.cladefs_storage.name
  depends_on = [
    google_storage_bucket_iam_member.cladefs_bucket_admin,
    google_storage_bucket_iam_member.cladefs_bucket_reader,
  ]
}

# ------------------------------------------------------------------------------
# Service Accounts (Control Plane, Browser VMs, Cloud Scheduler)
# ------------------------------------------------------------------------------

resource "google_service_account" "control_plane" {
  account_id   = "${var.name_prefix}-cp"
  display_name = "Browsish Cloud Run Control Plane"
  depends_on   = [google_project_service.enabled]
}

resource "google_service_account" "browser_vm" {
  account_id   = "${var.name_prefix}-vm"
  display_name = "Browsish GCE Browser VM (pull-only)"
  depends_on   = [google_project_service.enabled]
}

resource "google_service_account" "scheduler" {
  account_id   = "${var.name_prefix}-sched"
  display_name = "Browsish Cloud Scheduler Reconciler"
  depends_on   = [google_project_service.enabled]
}

# Control plane IAM: manage GCE VMs, read/write GCS bucket, connect to Cloud SQL, access secrets.
resource "google_project_iam_member" "cp_compute_admin" {
  project = var.project_id
  role    = "roles/compute.instanceAdmin.v1"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_sql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_storage_bucket_iam_member" "cp_gcs_admin" {
  bucket = google_storage_bucket.data.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_service_account_iam_member" "cp_use_vm_sa" {
  service_account_id = google_service_account.browser_vm.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control_plane.email}"
}

# Browser VM IAM: pull-only from Artifact Registry (no DB, no Secret Manager, no Compute Admin).
resource "google_artifact_registry_repository_iam_member" "vm_ar_reader" {
  location   = google_artifact_registry_repository.browsish.location
  repository = google_artifact_registry_repository.browsish.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.browser_vm.email}"
}

# ------------------------------------------------------------------------------
# Secret Manager
# ------------------------------------------------------------------------------

resource "random_id" "shared_secret" {
  byte_length = 32
}

resource "random_id" "cladefs_master_key" {
  byte_length = 32
}

resource "random_id" "vm_agent_token" {
  byte_length = 32
}

resource "random_id" "cron_secret" {
  byte_length = 24
}

locals {
  database_url = "postgresql://${google_sql_user.browsish.name}:${random_password.db_password.result}@${google_sql_database_instance.postgres.private_ip_address}:5432/${google_sql_database.browsish.name}"

  has_bouncer_origin_seed = nonsensitive(var.bouncer_origin_seed != "")
  has_isp_egress_pool     = nonsensitive(var.isp_egress_pool != "")

  secret_names = toset(concat(
    [
      "database-url",
      "shared-secret",
      "cladefs-master-key",
      "cladefs-gcp-sa-key",
      "vm-agent-token",
      "cron-secret",
    ],
    local.has_bouncer_origin_seed ? ["bouncer-origin-seed"] : [],
    local.has_isp_egress_pool ? ["isp-egress-pool"] : [],
  ))

  managed_secrets = merge(
    {
      database-url       = local.database_url
      shared-secret      = random_id.shared_secret.hex
      cladefs-master-key = random_id.cladefs_master_key.hex
      cladefs-gcp-sa-key = base64decode(google_service_account_key.cladefs.private_key)
      vm-agent-token     = random_id.vm_agent_token.hex
      cron-secret        = random_id.cron_secret.hex
    },
    local.has_bouncer_origin_seed ? { bouncer-origin-seed = var.bouncer_origin_seed } : {},
    local.has_isp_egress_pool ? { isp-egress-pool = var.isp_egress_pool } : {},
  )
}

resource "google_secret_manager_secret" "secrets" {
  for_each  = local.secret_names
  secret_id = "${var.name_prefix}-${each.key}"

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_version" "secret_versions" {
  for_each    = local.secret_names
  secret      = google_secret_manager_secret.secrets[each.key].id
  secret_data = local.managed_secrets[each.key]
}

resource "google_secret_manager_secret_iam_member" "cp_secret_access" {
  for_each  = local.secret_names
  secret_id = google_secret_manager_secret.secrets[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.control_plane.email}"
}

# ------------------------------------------------------------------------------
# Cloud Run Service (Browsish Control Plane)
# ------------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "control_plane" {
  name                = var.name_prefix
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account  = google_service_account.control_plane.email
    timeout          = "3600s"
    session_affinity = true

    scaling {
      min_instance_count = var.cloud_run_min_instances
      max_instance_count = var.cloud_run_max_instances
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.vpc.name
        subnetwork = google_compute_subnetwork.subnet.name
      }
    }

    containers {
      image = var.control_plane_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "2"
          memory = "1Gi"
        }
        cpu_idle = false
      }

      startup_probe {
        http_get {
          path = "/healthz"
        }
        initial_delay_seconds = 2
        period_seconds        = 5
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/healthz"
        }
        period_seconds = 30
      }

      # Plain-text environment configuration
      env {
        name  = "GCP_PROJECT"
        value = var.project_id
      }
      env {
        name  = "GCP_REGION"
        value = var.region
      }
      env {
        name  = "GCP_ZONE"
        value = local.zone
      }
      env {
        name  = "GCS_BUCKET"
        value = google_storage_bucket.data.name
      }
      env {
        name  = "CLADEFS_BUCKET_URL"
        value = "gs://${google_storage_bucket.data.name}/cladefs"
      }
      env {
        name  = "GCE_MACHINE_TYPE"
        value = var.gce_machine_type
      }
      env {
        name  = "GCE_IMAGE_FAMILY"
        value = var.gce_image_family
      }
      env {
        name  = "GCE_NETWORK"
        value = google_compute_network.vpc.name
      }
      env {
        name  = "GCE_SUBNETWORK"
        value = google_compute_subnetwork.subnet.name
      }
      env {
        name  = "GCE_SERVICE_ACCOUNT"
        value = google_service_account.browser_vm.email
      }
      env {
        name  = "GCE_DISK_SIZE_GB"
        value = tostring(var.gce_disk_size_gb)
      }
      env {
        name  = "GCE_ASSIGN_PUBLIC_IP"
        value = tostring(var.gce_assign_public_ip)
      }
      env {
        name  = "BROWSISH_CHROME_IMAGE"
        value = var.browser_chrome_image
      }
      env {
        name  = "WARM_POOL_SIZE"
        value = tostring(var.warm_pool_size)
      }
      env {
        name  = "MAX_TOTAL_VMS"
        value = tostring(var.max_total_vms)
      }
      env {
        name  = "RECONCILE_INTERVAL_MS"
        value = "0" # Driven deterministically by Cloud Scheduler below.
      }
      env {
        name  = "BOUNCER_ISSUER"
        value = var.bouncer_issuer
      }
      env {
        name  = "BOUNCER_WAITLIST"
        value = tostring(var.bouncer_waitlist)
      }
      env {
        name  = "BOUNCER_WAITLIST_MODE"
        value = var.bouncer_waitlist_mode
      }
      env {
        name  = "BOUNCER_ADMINS"
        value = var.bouncer_admins
      }
      env {
        name  = "LOOPIN_ORIGIN"
        value = var.loopin_origin != "" ? var.loopin_origin : "none"
      }
      env {
        name  = "BROWSISH_NEW_USER_LIMIT_MINUTES"
        value = tostring(var.new_user_limit_minutes)
      }

      dynamic "env" {
        for_each = var.domain != "" ? [1] : []
        content {
          name  = "BROWSISH_PUBLIC_ORIGIN"
          value = "https://${var.domain}"
        }
      }
      dynamic "env" {
        for_each = var.handoff_cors_origins != "" ? [1] : []
        content {
          name  = "HANDOFF_CORS_ORIGINS"
          value = var.handoff_cors_origins
        }
      }
      dynamic "env" {
        for_each = var.privacy_operator != "" ? [1] : []
        content {
          name  = "PRIVACY_OPERATOR"
          value = var.privacy_operator
        }
      }
      dynamic "env" {
        for_each = var.privacy_email != "" ? [1] : []
        content {
          name  = "PRIVACY_EMAIL"
          value = var.privacy_email
        }
      }

      # Secret Manager environment bindings
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["database-url"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "SHARED_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["shared-secret"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "CLADEFS_MASTER_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["cladefs-master-key"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "CLADEFS_GCP_SERVICE_ACCOUNT_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["cladefs-gcp-sa-key"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "VM_AGENT_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["vm-agent-token"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "CRON_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["cron-secret"].secret_id
            version = "latest"
          }
        }
      }

      dynamic "env" {
        for_each = local.has_bouncer_origin_seed ? [1] : []
        content {
          name = "BOUNCER_ORIGIN_SEED"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.secrets["bouncer-origin-seed"].secret_id
              version = "latest"
            }
          }
        }
      }

      dynamic "env" {
        for_each = local.has_isp_egress_pool ? [1] : []
        content {
          name = "ISP_EGRESS_POOL"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.secrets["isp-egress-pool"].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_version.secret_versions,
    google_secret_manager_secret_iam_member.cp_secret_access,
    google_sql_database.browsish,
    google_sql_user.browsish,
  ]
}

# Public HTTPS ingress (authentication is enforced by Bouncer OIDC & capability links).
resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  location = google_cloud_run_v2_service.control_plane.location
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_domain_mapping" "custom_domain" {
  count    = var.domain != "" ? 1 : 0
  location = var.region
  name     = var.domain

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = google_cloud_run_v2_service.control_plane.name
  }
}

# ------------------------------------------------------------------------------
# Cloud Scheduler: 2-minute idle shutdown, cladefs checkpoint & warm pool tick
# ------------------------------------------------------------------------------

resource "google_cloud_run_v2_service_iam_member" "scheduler_invoker" {
  location = google_cloud_run_v2_service.control_plane.location
  name     = google_cloud_run_v2_service.control_plane.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler.email}"
}

resource "google_cloud_scheduler_job" "reconcile" {
  name        = "${var.name_prefix}-reconcile"
  region      = var.region
  description = "Checks idle browsers, checkpoints cladefs to GCS, and maintains the GCE warm standby pool"
  schedule    = "*/2 * * * *"
  time_zone   = "Etc/UTC"

  http_target {
    http_method = "POST"
    uri         = "${google_cloud_run_v2_service.control_plane.uri}/internal/cron/reconcile"
    headers = {
      "X-Browsish-Cron-Secret" = random_id.cron_secret.hex
    }
    oidc_token {
      service_account_email = google_service_account.scheduler.email
      audience              = google_cloud_run_v2_service.control_plane.uri
    }
  }

  depends_on = [
    google_cloud_run_v2_service_iam_member.scheduler_invoker,
    google_project_service.enabled,
  ]
}
