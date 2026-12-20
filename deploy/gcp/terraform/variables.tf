variable "project_id" {
  description = "Google Cloud project ID for the Browsish deployment."
  type        = string
}

variable "region" {
  description = "Primary GCP region (Cloud Run, Cloud SQL, GCS, Artifact Registry, VPC subnet)."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "GCE zone for browser VMs. Defaults to <region>-a when empty."
  type        = string
  default     = ""
}

variable "name_prefix" {
  description = "Resource name prefix (lowercase alphanumeric + hyphens)."
  type        = string
  default     = "browsish"
}

variable "domain" {
  description = "Optional custom domain (e.g. browsish.example.com). Leave empty to use the Cloud Run *.run.app URL."
  type        = string
  default     = ""
}

variable "control_plane_image" {
  description = "Container image URI for the Browsish Cloud Run control plane (deploy/gcp/Dockerfile)."
  type        = string
}

variable "browser_chrome_image" {
  description = "Container image URI for browsish-chrome run inside GCE browser VMs (deploy/cloudflare/Dockerfile)."
  type        = string
}

variable "gce_image_family" {
  description = "GCE image family created by deploy/gcp/vm/build-image.sh."
  type        = string
  default     = "browsish-browser"
}

variable "gce_machine_type" {
  description = "GCE machine type per browser VM (e2-standard-4 = 4 vCPU / 16 GiB RAM)."
  type        = string
  default     = "e2-standard-4"
}

variable "gce_disk_size_gb" {
  description = "Boot disk size in GB for each browser VM."
  type        = number
  default     = 30
}

variable "gce_assign_public_ip" {
  description = "Assign ephemeral public IPs directly to browser VMs instead of routing egress through Cloud NAT."
  type        = bool
  default     = false
}

variable "enable_cloud_nat" {
  description = "Provision Cloud Router + Cloud NAT for private browser VMs (recommended when gce_assign_public_ip = false)."
  type        = bool
  default     = true
}

variable "warm_pool_size" {
  description = "Number of warm standby GCE VMs kept ready for fast launch (1 recommended, 0 for cold-boot on demand)."
  type        = number
  default     = 1
}

variable "max_total_vms" {
  description = "Hard cap on concurrent GCE browser VMs (0 = unlimited)."
  type        = number
  default     = 0
}

variable "cloud_run_min_instances" {
  description = "Minimum Cloud Run control-plane instances (1 avoids control-plane cold starts; 0 scales to zero)."
  type        = number
  default     = 0
}

variable "cloud_run_max_instances" {
  description = "Maximum Cloud Run control-plane instances."
  type        = number
  default     = 10
}

variable "db_tier" {
  description = "Cloud SQL PostgreSQL machine tier (e.g. db-f1-micro for dev, db-custom-2-4096 for prod)."
  type        = string
  default     = "db-f1-micro"
}

variable "db_deletion_protection" {
  description = "Prevent accidental deletion of the Cloud SQL PostgreSQL instance."
  type        = bool
  default     = true
}

variable "bouncer_origin_seed" {
  description = "ML-DSA-65 origin seed (bqs_... from `pnpm --filter browsish-cloudflare run origin-key`). Stored in Secret Manager."
  type        = string
  sensitive   = true
  default     = ""
}

variable "bouncer_issuer" {
  description = "Bouncer OIDC issuer URL."
  type        = string
  default     = "https://bouncer.semistrict.com"
}

variable "bouncer_waitlist" {
  description = "Enable invite-only waitlist (true/false)."
  type        = bool
  default     = false
}

variable "bouncer_waitlist_mode" {
  description = "Waitlist UI mode: 'bouncer' or 'app'."
  type        = string
  default     = "bouncer"
}

variable "bouncer_admins" {
  description = "Comma-separated admin email addresses."
  type        = string
  default     = ""
}

variable "loopin_origin" {
  description = "Optional Loopin backend origin for Bouncer cross-app delegation (only set if that Loopin backend trusts this deployment's origin)."
  type        = string
  default     = ""
}

variable "new_user_limit_minutes" {
  description = "Free trial minutes for new non-admin users (0 = unlimited)."
  type        = number
  default     = 10
}

variable "isp_egress_pool" {
  description = "Optional JSON / WireGuard config for built-in ISP WireGuard egress. Stored in Secret Manager."
  type        = string
  sensitive   = true
  default     = ""
}

variable "handoff_cors_origins" {
  description = "Optional comma-separated CORS origins for Loopin session handoff."
  type        = string
  default     = ""
}

variable "privacy_operator" {
  description = "Operator name displayed on /privacy."
  type        = string
  default     = ""
}

variable "privacy_email" {
  description = "Contact email displayed on /privacy."
  type        = string
  default     = ""
}
