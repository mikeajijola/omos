output "control_plane_ip" {
  description = "Static external IPv4 address of the Control Plane VM (point public_host and admin_host DNS A records here)."
  value       = google_compute_address.control_plane.address
}

output "default_public_host" {
  description = "Zero-DNS sslip.io HTTPS hostname automatically derived from the static external IP (<ip>.sslip.io)."
  value       = local.default_public_host
}

output "default_admin_host" {
  description = "Zero-DNS sslip.io Fleet Admin HTTPS hostname automatically derived from the static external IP (admin.<ip>.sslip.io)."
  value       = local.default_admin_host
}

output "resolved_public_host" {
  description = "Resolved employee HTTPS hostname (var.channels.public_host when set, otherwise <control_plane_ip>.sslip.io)."
  value       = local.channels_public_host
}

output "resolved_admin_host" {
  description = "Resolved dedicated Fleet Admin HTTPS hostname (admin.<resolved_public_host>)."
  value       = local.resolved_admin_host
}

output "control_plane_internal_ip" {
  description = "Internal VPC IPv4 address of the Control Plane VM."
  value       = google_compute_instance.control_plane.network_interface[0].network_ip
}

output "control_plane_instance_name" {
  description = "GCE instance name of the Control Plane VM."
  value       = google_compute_instance.control_plane.name
}

output "k3s_server_url" {
  description = "Internal k3s API URL used by autoscaled worker nodes."
  value       = "https://${google_compute_instance.control_plane.network_interface[0].network_ip}:6443"
}

output "mig_name" {
  description = "Name of the worker Managed Instance Group."
  value       = local.mig_name
}

output "mig_self_link" {
  description = "Self-link of the worker Managed Instance Group."
  value       = var.mig_scope == "zonal" ? google_compute_instance_group_manager.workers_zonal[0].self_link : google_compute_region_instance_group_manager.workers_regional[0].self_link
}

output "worker_instance_template_id" {
  description = "ID of the worker GCE Instance Template."
  value       = google_compute_instance_template.worker.id
}

output "control_plane_service_account_email" {
  description = "Email of the least-privilege Control Plane GCP service account."
  value       = google_service_account.control_plane.email
}

output "worker_service_account_email" {
  description = "Email of the minimal-privilege Worker GCP service account."
  value       = google_service_account.worker.email
}

output "storage_class_name" {
  description = "Recommended portable CSI StorageClass for GCP Persistent Disks."
  value       = "omos-gcp-pd-balanced"
}

output "litestream_bucket_name" {
  description = "GCS bucket name for Litestream 1s WAL backups (empty string if disabled)."
  value       = var.enable_litestream_bucket ? google_storage_bucket.litestream[0].name : ""
}

output "litestream_s3_endpoint" {
  description = "GCS S3-interoperability endpoint for Litestream."
  value       = "https://storage.googleapis.com"
}

output "litestream_hmac_access_id" {
  description = "GCS HMAC Access ID for Litestream S3-interop."
  value       = var.enable_litestream_bucket ? google_storage_hmac_key.litestream[0].access_id : ""
  sensitive   = true
}

output "litestream_hmac_secret" {
  description = "GCS HMAC Secret for Litestream S3-interop."
  value       = var.enable_litestream_bucket ? google_storage_hmac_key.litestream[0].secret : ""
  sensitive   = true
}

output "autoscaler_config" {
  description = "Ready-to-pass Cluster Autoscaler configuration object for module.omniseed-fleet-k8s."
  value = {
    enabled                          = true
    provider                         = "gcp"
    min_workers                      = var.min_workers
    max_workers                      = var.max_workers
    scale_down_unneeded_time         = "10m"
    scale_down_utilization_threshold = 0.5
    gcp_project                      = var.project_id
    gcp_zone                         = var.zone
    gcp_mig_name                     = local.mig_name
  }
}

output "branding" {
  description = "Resolved 11-field company branding configuration ready to pass into module.omniseed-fleet-k8s."
  value       = local.branding
}

output "channels" {
  description = "Resolved non-secret channel integration metadata (zero credentials) ready to pass into module.omniseed-fleet-k8s."
  value       = local.channels
}
