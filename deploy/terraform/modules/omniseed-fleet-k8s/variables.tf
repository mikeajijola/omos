variable "public_host" {
  description = "Primary employee-facing HTTPS hostname (e.g. app.acme.example.com). Must never serve /admin."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.public_host)) && !startswith(var.public_host, "admin.")
    error_message = "public_host must be a valid DNS hostname and must not start with 'admin.' (use admin_host for the dedicated Fleet Admin origin)."
  }
}

variable "admin_host" {
  description = "Dedicated Fleet Admin Console HTTPS hostname (defaults to admin.<public_host> when null or empty). Enforces strict 3-origin cookie isolation."
  type        = string
  default     = null

  validation {
    condition     = var.admin_host == null ? true : (trimspace(var.admin_host) == "" ? true : (can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.admin_host)) && var.admin_host != var.public_host))
    error_message = "admin_host must be empty, null, or a valid DNS hostname distinct from public_host."
  }
}

variable "assistant_name" {
  description = "Backward-compatible display name alias for the OmniSeedOS assistant (used when branding.assistant_name is empty)."
  type        = string
  default     = "OmniSeed"

  validation {
    condition     = length(trimspace(var.assistant_name)) >= 2 && length(var.assistant_name) <= 80
    error_message = "assistant_name must be between 2 and 80 characters."
  }
}

variable "branding" {
  description = "Parametrised 11-field company branding defaults seeded into the omos-branding-defaults ConfigMap across Web UI, Telegram, and WhatsApp."
  type = object({
    company_name     = optional(string, "OmniSeed")
    assistant_name   = optional(string, "")
    tagline          = optional(string, "Private AI Workspace")
    logo_url         = optional(string, "")
    favicon_url      = optional(string, "")
    accent_color     = optional(string, "#1e4d3a")
    surface_color    = optional(string, "#f8f7f4")
    welcome_headline = optional(string, "")
    welcome_subtext  = optional(string, "")
    channel_greeting = optional(string, "")
    support_email    = optional(string, "")
  })
  default = {}

  validation {
    condition     = can(regex("^#[0-9a-fA-F]{6}$", var.branding.accent_color))
    error_message = "branding.accent_color must be a strict 6-digit hex color matching ^#[0-9a-fA-F]{6}$ (e.g. #1e4d3a)."
  }

  validation {
    condition     = can(regex("^#[0-9a-fA-F]{6}$", var.branding.surface_color))
    error_message = "branding.surface_color must be a strict 6-digit hex color matching ^#[0-9a-fA-F]{6}$ (e.g. #f8f7f4)."
  }

  validation {
    condition = (
      trimspace(var.branding.logo_url) == "" ||
      (
        (
          can(regex("^/api/branding/[A-Za-z0-9._~/?=&%-]+$", trimspace(var.branding.logo_url))) ||
          can(regex("^https://[^\\s/$.?#][^\\s]*$", trimspace(var.branding.logo_url)))
        ) &&
        !strcontains(trimspace(var.branding.logo_url), "..") &&
        !can(regex("(?i)(javascript:|data:text/html|data:image/svg\\+xml)", trimspace(var.branding.logo_url)))
      )
    )
    error_message = "branding.logo_url must be empty, a /api/branding/... path, or an https:// URL (never javascript:, data:text/html, or data:image/svg+xml)."
  }

  validation {
    condition = (
      trimspace(var.branding.favicon_url) == "" ||
      (
        (
          can(regex("^/api/branding/[A-Za-z0-9._~/?=&%-]+$", trimspace(var.branding.favicon_url))) ||
          can(regex("^https://[^\\s/$.?#][^\\s]*$", trimspace(var.branding.favicon_url)))
        ) &&
        !strcontains(trimspace(var.branding.favicon_url), "..") &&
        !can(regex("(?i)(javascript:|data:text/html|data:image/svg\\+xml)", trimspace(var.branding.favicon_url)))
      )
    )
    error_message = "branding.favicon_url must be empty, a /api/branding/... path, or an https:// URL (never javascript:, data:text/html, or data:image/svg+xml)."
  }
}

variable "namespace_system" {
  description = "Kubernetes namespace for the OmniSeedOS Control Plane."
  type        = string
  default     = "omos-system"

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", var.namespace_system))
    error_message = "namespace_system must be a valid RFC 1123 Kubernetes namespace label."
  }
}

variable "namespace_sandboxes" {
  description = "Kubernetes namespace for gVisor-isolated per-actor Agent Sandboxes and BrowserOS Neo surfaces."
  type        = string
  default     = "omos-sandboxes"

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", var.namespace_sandboxes)) && var.namespace_sandboxes != var.namespace_system
    error_message = "namespace_sandboxes must be a valid RFC 1123 label distinct from namespace_system."
  }
}

variable "gateway_token" {
  description = "Shared bearer token protecting internal Control Plane RPCs (minimum 24 chars)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.gateway_token) >= 24
    error_message = "gateway_token must be at least 24 characters long."
  }
}

variable "llm_secrets" {
  description = "Map of LLM provider API keys (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "vault_backend" {
  description = "Zero-Exposure Vault Broker storage backend: 'local-envelope' (AES-256-GCM on PVC) or 'openbao'."
  type        = string
  default     = "local-envelope"

  validation {
    condition     = contains(["local-envelope", "openbao"], var.vault_backend)
    error_message = "vault_backend must be either 'local-envelope' or 'openbao'."
  }
}

variable "vault_master_key" {
  description = "Base64-encoded 32-byte master key for AES-256-GCM envelope encryption in vault-broker."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.vault_master_key) >= 32
    error_message = "vault_master_key must be at least 32 characters (e.g. openssl rand -base64 32)."
  }
}

variable "vault_broker_token" {
  description = "Bearer token authenticating internal callers to vault-broker."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.vault_broker_token) >= 24
    error_message = "vault_broker_token must be at least 24 characters long."
  }
}

variable "vault_sms_webhook_secret" {
  description = "Optional HMAC secret for signed inbound SMS OTP webhooks."
  type        = string
  default     = ""
  sensitive   = true
}

variable "openbao_addr" {
  description = "Optional OpenBao server URL when vault_backend = 'openbao'."
  type        = string
  default     = ""
}

variable "openbao_token" {
  description = "Optional OpenBao authentication token when vault_backend = 'openbao'."
  type        = string
  default     = ""
  sensitive   = true
}

variable "channels" {
  description = "Unified typed channel integrations for Telegram and pluggable WhatsApp (Vonage, Meta Cloud API, or Twilio). All credentials remain sensitive and are wired exclusively into Kubernetes Secrets; falls back to legacy flat variables when unset."
  type = object({
    telegram = optional(object({
      enabled            = optional(bool, null)
      bot_token          = optional(string, "")
      bot_username       = optional(string, "")
      allowed_user_ids   = optional(list(string), [])
      group_trust_mode   = optional(string, "owner_only")
      proactive_checkins = optional(bool, true)
    }), {})
    whatsapp = optional(object({
      enabled            = optional(bool, null)
      provider           = optional(string, null)
      display_number     = optional(string, "")
      proactive_checkins = optional(bool, true)
      vonage = optional(object({
        api_key          = optional(string, "")
        api_secret       = optional(string, "")
        application_id   = optional(string, "")
        private_key      = optional(string, "")
        whatsapp_number  = optional(string, "")
        sandbox          = optional(bool, false)
        signature_secret = optional(string, "")
      }), {})
      meta = optional(object({
        access_token    = optional(string, "")
        phone_number_id = optional(string, "")
        verify_token    = optional(string, "")
        app_secret      = optional(string, "")
      }), {})
      twilio = optional(object({
        account_sid   = optional(string, "")
        auth_token    = optional(string, "")
        whatsapp_from = optional(string, "")
      }), {})
    }), {})
  })
  default   = {}
  sensitive = true

  validation {
    condition     = contains(["owner_only", "shared", "guest"], var.channels.telegram.group_trust_mode)
    error_message = "channels.telegram.group_trust_mode must be one of 'owner_only', 'shared', or 'guest'."
  }

  validation {
    condition     = var.channels.whatsapp.provider == null ? true : contains(["vonage", "meta", "twilio"], var.channels.whatsapp.provider)
    error_message = "channels.whatsapp.provider must be one of 'vonage', 'meta', or 'twilio'."
  }

  validation {
    condition = (
      trimspace(replace(trimspace(var.channels.telegram.bot_username), "/^@+/", "")) == "" ||
      can(regex("^[A-Za-z0-9_]+$", replace(trimspace(var.channels.telegram.bot_username), "/^@+/", "")))
    )
    error_message = "channels.telegram.bot_username must be empty or a valid Telegram bot username (letters, digits, and underscores)."
  }
}

variable "enable_telegram" {
  description = "Backward-compatible fallback toggle to deploy the Telegram channel adapter when channels.telegram.enabled is unset."
  type        = bool
  default     = true
}

variable "telegram_bot_token" {
  description = "Backward-compatible fallback Telegram Bot API token (sensitive) used when channels.telegram.bot_token is empty."
  type        = string
  default     = ""
  sensitive   = true
}

variable "telegram_allowed_user_id" {
  description = "Backward-compatible fallback numeric Telegram user ID (or comma-separated list) used when channels.telegram.allowed_user_ids is empty."
  type        = string
  default     = ""
  sensitive   = true
}

variable "opencode_password" {
  description = "Fallback owner web auth passphrase (sensitive)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "enable_whatsapp" {
  description = "Backward-compatible fallback toggle to deploy the multi-provider WhatsApp channel adapter when channels.whatsapp.enabled is unset."
  type        = bool
  default     = true
}

variable "whatsapp_provider" {
  description = "Backward-compatible fallback WhatsApp API provider ('vonage', 'meta', or 'twilio') used when channels.whatsapp.provider is unset."
  type        = string
  default     = "vonage"

  validation {
    condition     = contains(["vonage", "meta", "twilio"], var.whatsapp_provider)
    error_message = "whatsapp_provider must be one of 'vonage', 'meta', or 'twilio'."
  }
}

variable "whatsapp_secrets" {
  description = "Backward-compatible fallback map of provider-specific WhatsApp credentials used when typed channels.whatsapp.{vonage|meta|twilio} fields are empty."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "litestream" {
  description = "Optional S3-compatible Litestream 1s WAL backup configuration (works with GCS S3-interop, Cloudflare R2, MinIO, AWS S3)."
  type = object({
    bucket            = optional(string, "")
    endpoint          = optional(string, "")
    region            = optional(string, "us-east-1")
    access_key_id     = optional(string, "")
    secret_access_key = optional(string, "")
  })
  default   = {}
  sensitive = true
}

variable "storage_class_name" {
  description = "CSI StorageClass for per-actor 10Gi browser/Fossil persistent disks (e.g. 'omos-gcp-pd-balanced' or 'omos-hetzner-volumes')."
  type        = string
  default     = "omos-gcp-pd-balanced"

  validation {
    condition     = length(trimspace(var.storage_class_name)) > 0
    error_message = "storage_class_name must not be empty."
  }
}

variable "create_storage_class" {
  description = "Whether to create a portable CSI StorageClass (WaitForFirstConsumer, allowVolumeExpansion=true, reclaimPolicy=Retain)."
  type        = bool
  default     = false
}

variable "storage_csi_provider" {
  description = "CSI provider when create_storage_class = true: 'gcp' (pd.csi.storage.gke.io) or 'hetzner' (csi.hetzner.cloud)."
  type        = string
  default     = "gcp"

  validation {
    condition     = contains(["gcp", "hetzner"], var.storage_csi_provider)
    error_message = "storage_csi_provider must be 'gcp' or 'hetzner'."
  }
}

variable "surface_storage_size_gb" {
  description = "Persistent volume size in GiB for each employee's isolated BrowserOS Neo + Fossil disk."
  type        = number
  default     = 10

  validation {
    condition     = var.surface_storage_size_gb >= 5 && var.surface_storage_size_gb <= 500
    error_message = "surface_storage_size_gb must be between 5 and 500 GiB."
  }
}

variable "idle_sleep_minutes" {
  description = "Minutes of inactivity before an employee browser surface scales cleanly to 0 while retaining its CSI disk."
  type        = number
  default     = 15

  validation {
    condition     = var.idle_sleep_minutes >= 1 && var.idle_sleep_minutes <= 1440
    error_message = "idle_sleep_minutes must be between 1 and 1440."
  }
}

variable "sandbox_runtime_class" {
  description = "Kubernetes RuntimeClass for Agent Sandboxes ('gvisor' recommended for production kernel isolation)."
  type        = string
  default     = "gvisor"

  validation {
    condition     = contains(["gvisor", "runc"], var.sandbox_runtime_class)
    error_message = "sandbox_runtime_class must be 'gvisor' or 'runc'."
  }
}

variable "enable_agent_sandbox_crds" {
  description = "Deploy kubernetes-sigs/agent-sandbox SandboxTemplate and SandboxWarmPool CRs for all 3 trust tiers."
  type        = bool
  default     = true
}

variable "warm_pool_replicas" {
  description = "Pre-warmed SandboxWarmPool replica counts per trust tier."
  type = object({
    private   = optional(number, 2)
    shared    = optional(number, 2)
    untrusted = optional(number, 2)
  })
  default = {
    private   = 2
    shared    = 2
    untrusted = 2
  }

  validation {
    condition     = var.warm_pool_replicas.private >= 0 && var.warm_pool_replicas.shared >= 0 && var.warm_pool_replicas.untrusted >= 0
    error_message = "warm_pool_replicas values must be >= 0."
  }
}

variable "admin_allowed_cidrs" {
  description = "Optional list of IP/VPN CIDR ranges permitted to access admin_host (empty list allows all authenticated owner sessions)."
  type        = list(string)
  default     = []
}

variable "image_pull_policy" {
  description = "Kubernetes imagePullPolicy for OmniSeedOS application containers ('IfNotPresent', 'Always', or 'Never')."
  type        = string
  default     = "IfNotPresent"

  validation {
    condition     = contains(["Always", "IfNotPresent", "Never"], var.image_pull_policy)
    error_message = "image_pull_policy must be one of 'Always', 'IfNotPresent', or 'Never'."
  }
}

variable "images" {
  description = "Container image overrides for OmniSeedOS Control Plane and Sandbox workloads."
  type = object({
    gateway        = optional(string, "ghcr.io/mikeajijola/omos-gateway:latest")
    telegram_bot   = optional(string, "ghcr.io/mikeajijola/omos-telegram-bot:latest")
    whatsapp_bot   = optional(string, "ghcr.io/mikeajijola/omos-whatsapp-bot:latest")
    vault_broker   = optional(string, "ghcr.io/mikeajijola/omos-vault-broker:latest")
    sandbox_worker = optional(string, "ghcr.io/mikeajijola/omos-sandbox-worker:latest")
    neo            = optional(string, "ghcr.io/browseros-ai/neo:latest")
    caddy          = optional(string, "caddy:2-alpine")
    litestream     = optional(string, "litestream/litestream:0.3")
    autoscaler     = optional(string, "registry.k8s.io/autoscaling/cluster-autoscaler:v1.31.1")
  })
  default = {}
}

variable "autoscaler" {
  description = "Optional Kubernetes Cluster Autoscaler configuration for scaling worker nodes from min_workers <-> max_workers."
  type = object({
    enabled                          = optional(bool, false)
    provider                         = optional(string, "none")
    min_workers                      = optional(number, 0)
    max_workers                      = optional(number, 10)
    scale_down_unneeded_time         = optional(string, "10m")
    scale_down_utilization_threshold = optional(number, 0.5)
    gcp_project                      = optional(string, "")
    gcp_zone                         = optional(string, "")
    gcp_mig_name                     = optional(string, "")
    hetzner_server_type              = optional(string, "cpx41")
    hetzner_location                 = optional(string, "fsn1")
    hetzner_node_group               = optional(string, "omos-workers")
    hetzner_network                  = optional(string, "")
    hetzner_firewall                 = optional(string, "")
    hetzner_ssh_key                  = optional(string, "")
  })
  default = {
    enabled     = false
    provider    = "none"
    min_workers = 0
    max_workers = 10
  }

  validation {
    condition     = contains(["none", "gcp", "hetzner"], var.autoscaler.provider)
    error_message = "autoscaler.provider must be one of 'none', 'gcp', or 'hetzner'."
  }

  validation {
    condition     = var.autoscaler.min_workers >= 0 && var.autoscaler.max_workers >= var.autoscaler.min_workers && var.autoscaler.max_workers <= 200
    error_message = "autoscaler bounds must satisfy 0 <= min_workers <= max_workers <= 200."
  }

  validation {
    condition     = var.autoscaler.scale_down_utilization_threshold > 0 && var.autoscaler.scale_down_utilization_threshold <= 1
    error_message = "autoscaler.scale_down_utilization_threshold must be between 0 (exclusive) and 1 (inclusive)."
  }
}

variable "hetzner_autoscaler_token" {
  description = "Hetzner Cloud API token for Cluster Autoscaler when autoscaler.provider = 'hetzner' (sensitive)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "hetzner_autoscaler_cloud_init_b64" {
  description = "Base64-encoded worker-cloud-init.sh for Hetzner Cloud Autoscaler (sensitive because it contains the k3s join token)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "models" {
  description = "Default LLM and independent contract/security review models for the fleet."
  type = object({
    default_model           = optional(string, "")
    review_model            = optional(string, "")
    contract_review_model   = optional(string, "")
    contract_review_enabled = optional(bool, true)
  })
  default = {}
}

variable "classifier" {
  description = "Optional self-hosted decision/classifier model for capability-map routing, contract selection, and tool selection (e.g. ollaya / winnow:e4b or any OpenAI/Ollama-compatible endpoint)."
  type = object({
    url             = optional(string, "")
    api             = optional(string, "") # "" | "systemone" | "openai"
    model           = optional(string, "")
    contract_select = optional(string, "") # e.g. "ollaya" | "heuristic" | ""
    tool_select     = optional(bool, false)
  })
  default = {}

  validation {
    condition = (
      trimspace(var.classifier.url) == "" ||
      can(regex("^https?://[^\\s/$.?#][^\\s]*$", trimspace(var.classifier.url)))
    )
    error_message = "classifier.url must be empty or a valid http:// or https:// URL without whitespace."
  }

  validation {
    condition     = contains(["", "systemone", "openai"], trimspace(var.classifier.api))
    error_message = "classifier.api must be empty, 'systemone', or 'openai'."
  }

  validation {
    condition     = contains(["", "ollaya", "heuristic"], trimspace(var.classifier.contract_select))
    error_message = "classifier.contract_select must be empty, 'ollaya', or 'heuristic'."
  }
}
