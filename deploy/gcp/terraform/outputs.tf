output "cloud_run_url" {
  description = "Default HTTPS URL of the Cloud Run control-plane service."
  value       = google_cloud_run_v2_service.control_plane.uri
}

output "artifact_registry_url" {
  description = "Docker repository prefix for control-plane and browsish-chrome images."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.browsish.repository_id}"
}

output "gcs_bucket" {
  description = "Cloud Storage bucket holding cladefs cells, recordings, reports, and diagnostics."
  value       = google_storage_bucket.data.name
}

output "cloud_sql_connection_name" {
  description = "Cloud SQL PostgreSQL instance connection name."
  value       = google_sql_database_instance.postgres.connection_name
}

output "cloud_sql_private_ip" {
  description = "Private VPC IP of the Cloud SQL PostgreSQL instance."
  value       = google_sql_database_instance.postgres.private_ip_address
}

output "vpc_network" {
  value = google_compute_network.vpc.name
}

output "vpc_subnetwork" {
  value = google_compute_subnetwork.subnet.name
}

output "browser_vm_service_account" {
  value = google_service_account.browser_vm.email
}
