terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 5.30.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = ">= 2.27.0"
    }
  }
}

###############################################################################
# Variables (pass secrets via TF_VAR_* or gitignored terraform.tfvars)
###############################################################################

variable "gcp_project_id" {
  description = "GCP project ID for Acme Legal production infrastructure."
  type        = string
  default     = "acme-omniseed-prod"
}

variable "gcp_region" {
  description = "GCP region."
  type        = string
  default     = "europe-west2"
}

variable "gcp_zone" {
  description = "GCP zone inside gcp_region."
  type        = string
  default     = "europe-west2-a"
}

variable "kubeconfig_path" {
  description = "Path to kubeconfig fetched from the Control Plane VM after phase 1 apply."
  type        = string
  default     = "~/.kube/acme-omos.yaml"
}

variable "gateway_token" {
  description = "Shared bearer token protecting internal Control Plane RPCs."
  type        = string
  sensitive   = true
}

variable "vault_master_key" {
  description = "Base64-encoded 32-byte AES-256-GCM master key for vault-broker."
  type        = string
  sensitive   = true
}

variable "vault_broker_token" {
  description = "Bearer token authenticating internal callers to vault-broker."
  type        = string
  sensitive   = true
}

variable "llm_secrets" {
  description = "Map of LLM provider API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, etc.)."
  type        = map(string)
  sensitive   = true
}

variable "telegram_bot_token" {
  description = "Telegram Bot API token."
  type        = string
  sensitive   = true
}

variable "telegram_allowed_user_id" {
  description = "Numeric Telegram user ID of the Acme Legal Fleet Owner."
  type        = string
  sensitive   = true
}

variable "vonage_api_key" {
  description = "Vonage Messages API key for Acme Legal WhatsApp integration."
  type        = string
  default     = ""
  sensitive   = true
}

variable "vonage_api_secret" {
  description = "Vonage Messages API secret for Acme Legal WhatsApp integration."
  type        = string
  default     = ""
  sensitive   = true
}

variable "vonage_application_id" {
  description = "Vonage Application UUID for WhatsApp JWT signing."
  type        = string
  default     = ""
  sensitive   = true
}

variable "vonage_private_key" {
  description = "Vonage Application PEM private key for Messages API authentication."
  type        = string
  default     = ""
  sensitive   = true
}

variable "vonage_whatsapp_number" {
  description = "E.164 WhatsApp business number provisioned in Vonage (e.g. +447700900123)."
  type        = string
  default     = ""
}

variable "vonage_signature_secret" {
  description = "Vonage webhook HMAC signature secret for inbound message verification."
  type        = string
  default     = ""
  sensitive   = true
}

###############################################################################
# Providers
###############################################################################

provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region
  zone    = var.gcp_zone
}

provider "kubernetes" {
  config_path = pathexpand(var.kubeconfig_path)
}

###############################################################################
# 1. GCP Infrastructure (Control Plane VM + 0 <-> 10 Worker MIG + GCS Litestream)
###############################################################################

module "gcp_infra" {
  source = "../../modules/omniseed-gcp"

  project_id                 = var.gcp_project_id
  region                     = var.gcp_region
  zone                       = var.gcp_zone
  name_prefix                = "acme-omos"
  control_plane_machine_type = "e2-standard-4"
  worker_machine_type        = "e2-standard-4"
  min_workers                = 0
  max_workers                = 10
  mig_scope                  = "zonal"
  enable_litestream_bucket   = true

  branding = {
    company_name     = "Acme Legal"
    assistant_name   = "Acme Assistant"
    tagline          = "Private AI workspace for modern teams"
    logo_url         = "https://acme.example.com/assets/logo.png"
    favicon_url      = "https://acme.example.com/assets/favicon.png"
    accent_color     = "#1e4d3a"
    surface_color    = "#faf8f5"
    welcome_headline = "Welcome to Acme Legal"
    welcome_subtext  = "Activate your private AI workspace and dedicated browser."
    channel_greeting = "Hi! I am Acme Assistant. Ask anything about your work or type /help for commands."
    support_email    = "support@acme.example.com"
  }

  channels = {
    public_host = "app.acme.example.com"
    telegram = {
      enabled            = true
      bot_username       = "AcmeAssistantBot"
      group_trust_mode   = "owner_only"
      proactive_checkins = true
    }
    whatsapp = {
      enabled            = true
      provider           = "vonage"
      display_number     = var.vonage_whatsapp_number
      proactive_checkins = true
    }
  }
}

###############################################################################
# 2. OmniSeedOS Fleet Kubernetes Control Plane, Sandboxes & Cluster Autoscaler
###############################################################################

module "omniseed_fleet" {
  source = "../../modules/omniseed-fleet-k8s"

  public_host = "app.acme.example.com"
  admin_host  = "admin.acme.example.com"
  branding    = module.gcp_infra.branding

  gateway_token      = var.gateway_token
  llm_secrets        = var.llm_secrets
  vault_master_key   = var.vault_master_key
  vault_broker_token = var.vault_broker_token

  channels = {
    telegram = {
      enabled            = module.gcp_infra.channels.telegram.enabled
      bot_token          = var.telegram_bot_token
      bot_username       = module.gcp_infra.channels.telegram.bot_username
      allowed_user_ids   = [var.telegram_allowed_user_id]
      group_trust_mode   = module.gcp_infra.channels.telegram.group_trust_mode
      proactive_checkins = module.gcp_infra.channels.telegram.proactive_checkins
    }
    whatsapp = {
      enabled            = module.gcp_infra.channels.whatsapp.enabled
      provider           = "vonage"
      display_number     = module.gcp_infra.channels.whatsapp.display_number
      proactive_checkins = module.gcp_infra.channels.whatsapp.proactive_checkins
      vonage = {
        api_key          = var.vonage_api_key
        api_secret       = var.vonage_api_secret
        application_id   = var.vonage_application_id
        private_key      = var.vonage_private_key
        whatsapp_number  = var.vonage_whatsapp_number
        sandbox          = false
        signature_secret = var.vonage_signature_secret
      }
    }
  }

  storage_class_name      = module.gcp_infra.storage_class_name
  create_storage_class    = true
  storage_csi_provider    = "gcp"
  surface_storage_size_gb = 10
  idle_sleep_minutes      = 15

  litestream = {
    bucket            = module.gcp_infra.litestream_bucket_name
    endpoint          = module.gcp_infra.litestream_s3_endpoint
    region            = var.gcp_region
    access_key_id     = module.gcp_infra.litestream_hmac_access_id
    secret_access_key = module.gcp_infra.litestream_hmac_secret
  }

  autoscaler = module.gcp_infra.autoscaler_config
}

###############################################################################
# Outputs
###############################################################################

output "control_plane_ip" {
  description = "Point DNS A records for app.acme.example.com and admin.acme.example.com to this static IP."
  value       = module.gcp_infra.control_plane_ip
}

output "employee_url" {
  value = module.omniseed_fleet.employee_url
}

output "admin_url" {
  value = module.omniseed_fleet.admin_url
}

output "whatsapp_webhook_url" {
  value = module.omniseed_fleet.whatsapp_webhook_url
}

output "mig_name" {
  value = module.gcp_infra.mig_name
}

output "branding" {
  description = "Resolved 11-field Acme Legal branding defaults seeded into omos-branding-defaults."
  value       = module.omniseed_fleet.branding
}

output "channels" {
  description = "Resolved non-secret Acme Legal Telegram and WhatsApp channel integration metadata (zero credentials)."
  value       = module.omniseed_fleet.channels
}
