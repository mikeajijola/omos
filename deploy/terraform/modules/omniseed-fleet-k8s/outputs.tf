output "employee_url" {
  description = "HTTPS URL of the employee-facing OmniSeedOS Fleet workspace."
  value       = "https://${var.public_host}"
}

output "admin_url" {
  description = "HTTPS URL of the isolated Fleet Admin Console origin."
  value       = "https://${local.admin_host}"
}

output "whatsapp_webhook_url" {
  description = "HTTPS webhook endpoint for Vonage, Meta Cloud API, or Twilio WhatsApp events."
  value       = "https://${var.public_host}/webhook/whatsapp"
}

output "namespace_system" {
  description = "Kubernetes namespace hosting the OmniSeedOS Control Plane."
  value       = kubernetes_namespace_v1.system.metadata[0].name
}

output "namespace_sandboxes" {
  description = "Kubernetes namespace hosting gVisor Agent Sandboxes and per-actor browser surfaces."
  value       = kubernetes_namespace_v1.sandboxes.metadata[0].name
}

output "storage_class_name" {
  description = "Configured CSI StorageClass name for persistent employee disks."
  value       = var.storage_class_name
}

output "autoscaler_enabled" {
  description = "Whether the Kubernetes Cluster Autoscaler is deployed."
  value       = local.autoscaler_active
}

output "branding" {
  description = "Resolved 11-field company branding defaults seeded into the omos-branding-defaults ConfigMap."
  value       = local.branding
}

output "channels" {
  description = "Resolved non-secret Telegram and WhatsApp channel integration metadata seeded into omos-channels-config (zero credentials exposed)."
  value       = local.channels_output
}

output "models" {
  description = "Resolved default LLM and independent contract/security review model configuration for the fleet."
  value       = local.models
}

output "classifier" {
  description = "Resolved optional decision/classifier model configuration for capability-map routing, contract selection, and tool selection."
  value       = local.classifier
}
