output "control_plane_ip" {
  description = "Public IPv4 address of the Hetzner Control Plane server."
  value       = hcloud_server.control_plane.ipv4_address
}

output "control_plane_private_ip" {
  description = "Private Hetzner network IPv4 address of the Control Plane server."
  value       = var.control_plane_private_ip
}

output "control_plane_server_id" {
  description = "Hetzner Cloud server ID of the Control Plane."
  value       = hcloud_server.control_plane.id
}

output "k3s_server_url" {
  description = "Private k3s API endpoint used by autoscaled Hetzner worker nodes."
  value       = "https://${var.control_plane_private_ip}:6443"
}

output "network_id" {
  description = "Hetzner private network ID."
  value       = hcloud_network.fleet.id
}

output "network_name" {
  description = "Hetzner private network name passed to Cluster Autoscaler HCLOUD_NETWORK."
  value       = hcloud_network.fleet.name
}

output "worker_firewall_name" {
  description = "Hetzner worker firewall name passed to Cluster Autoscaler HCLOUD_FIREWALL."
  value       = hcloud_firewall.workers.name
}

output "storage_class_name" {
  description = "Recommended portable CSI StorageClass for Hetzner Cloud Volumes."
  value       = "omos-hetzner-volumes"
}

output "worker_cloud_init_b64" {
  description = "Base64-encoded worker-cloud-init.sh for HCLOUD_CLOUD_INIT (sensitive: contains k3s join token)."
  value       = base64encode(local.worker_cloud_init)
  sensitive   = true
}

output "autoscaler_node_group_spec" {
  description = "Exact Hetzner Cluster Autoscaler --nodes argument."
  value       = "${var.min_workers}:${var.max_workers}:${var.worker_server_type}:${var.location}:${local.worker_node_group}"
}

output "autoscaler_config" {
  description = "Ready-to-pass Cluster Autoscaler configuration object for module.omniseed-fleet-k8s."
  value = {
    enabled                          = true
    provider                         = "hetzner"
    min_workers                      = var.min_workers
    max_workers                      = var.max_workers
    scale_down_unneeded_time         = "10m"
    scale_down_utilization_threshold = 0.5
    hetzner_server_type              = var.worker_server_type
    hetzner_location                 = var.location
    hetzner_node_group               = local.worker_node_group
    hetzner_network                  = hcloud_network.fleet.name
    hetzner_firewall                 = hcloud_firewall.workers.name
    hetzner_ssh_key                  = length(var.ssh_key_names) > 0 ? var.ssh_key_names[0] : ""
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
