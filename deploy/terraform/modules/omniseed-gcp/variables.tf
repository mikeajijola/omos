variable "project_id" {
  description = "GCP project ID where the OmniSeedOS Fleet infrastructure will be provisioned."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a valid GCP project ID (6-30 lowercase letters, digits, or hyphens)."
  }
}

variable "region" {
  description = "GCP region (e.g. europe-west2)."
  type        = string
  default     = "europe-west2"

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]+$", var.region))
    error_message = "region must be a valid GCP region identifier (e.g. europe-west2)."
  }
}

variable "zone" {
  description = "GCP zone inside var.region (e.g. europe-west2-a)."
  type        = string
  default     = "europe-west2-a"

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]+-[a-z]$", var.zone))
    error_message = "zone must be a valid GCP zone identifier (e.g. europe-west2-a)."
  }
}

variable "name_prefix" {
  description = "Short DNS-safe prefix for all GCP resources (e.g. acme-omos)."
  type        = string
  default     = "omos-fleet"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,28}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be 3-30 lowercase alphanumeric characters or hyphens."
  }
}

variable "network" {
  description = "VPC network name or self_link."
  type        = string
  default     = "default"
}

variable "subnetwork" {
  description = "Optional subnetwork name or self_link."
  type        = string
  default     = null
}

variable "control_plane_machine_type" {
  description = "GCE machine type for the OmniSeedOS Control Plane VM."
  type        = string
  default     = "e2-standard-4"
}

variable "control_plane_disk_size_gb" {
  description = "Boot disk size (GiB) for the Control Plane VM."
  type        = number
  default     = 50

  validation {
    condition     = var.control_plane_disk_size_gb >= 30 && var.control_plane_disk_size_gb <= 1000
    error_message = "control_plane_disk_size_gb must be between 30 and 1000 GiB."
  }
}

variable "worker_machine_type" {
  description = "GCE machine type for autoscaled sandbox/browser worker nodes (e.g. e2-standard-4, n2-standard-8, n2-standard-16)."
  type        = string
  default     = "e2-standard-4"
}

variable "worker_disk_size_gb" {
  description = "Boot disk size (GiB) for each autoscaled worker VM."
  type        = number
  default     = 50

  validation {
    condition     = var.worker_disk_size_gb >= 30 && var.worker_disk_size_gb <= 1000
    error_message = "worker_disk_size_gb must be between 30 and 1000 GiB."
  }
}

variable "worker_spot" {
  description = "Use GCP Spot VMs for autoscaled worker nodes to reduce idle/burst compute spend."
  type        = bool
  default     = false
}

variable "min_workers" {
  description = "Minimum worker node count in the Managed Instance Group (0 enables true scale-to-zero)."
  type        = number
  default     = 0

  validation {
    condition     = var.min_workers >= 0 && var.min_workers <= 100
    error_message = "min_workers must be between 0 and 100."
  }
}

variable "max_workers" {
  description = "Maximum worker node count in the Managed Instance Group."
  type        = number
  default     = 10

  validation {
    condition     = var.max_workers >= var.min_workers && var.max_workers <= 200
    error_message = "max_workers must be >= min_workers and <= 200."
  }
}

variable "mig_scope" {
  description = "Managed Instance Group scope: 'zonal' (recommended for single-zone PD CSI attachment) or 'regional'."
  type        = string
  default     = "zonal"

  validation {
    condition     = contains(["zonal", "regional"], var.mig_scope)
    error_message = "mig_scope must be either 'zonal' or 'regional'."
  }
}

variable "enable_litestream_bucket" {
  description = "Provision a dedicated GCS bucket with HMAC S3-interop credentials for Litestream 1s WAL backups."
  type        = bool
  default     = true
}

variable "litestream_bucket_name" {
  description = "Optional globally unique GCS bucket name for Litestream backups (defaults to <project_id>-<name_prefix>-litestream)."
  type        = string
  default     = null
}

variable "litestream_retention_days" {
  description = "Object lifecycle retention period in days for Litestream WAL archives."
  type        = number
  default     = 30

  validation {
    condition     = var.litestream_retention_days >= 7 && var.litestream_retention_days <= 3650
    error_message = "litestream_retention_days must be between 7 and 3650 days."
  }
}

variable "k3s_version" {
  description = "Pinned k3s release version (e.g. v1.37.3+k3s1); empty uses latest stable."
  type        = string
  default     = "v1.37.3+k3s1"
}

variable "gvisor_release" {
  description = "gVisor release channel or date tag (default: latest)."
  type        = string
  default     = "latest"
}

variable "agent_sandbox_version" {
  description = "kubernetes-sigs/agent-sandbox CRD & controller release version."
  type        = string
  default     = "v0.2.1"
}

variable "ssh_public_key" {
  description = "Optional SSH public key installed on the Control Plane VM (enables direct root/ubuntu SSH key login when non-empty; empty keeps GCP OS Login enabled)."
  type        = string
  default     = ""
}

variable "ssh_allowed_cidrs" {
  description = "Optional CIDR blocks allowed to SSH (TCP 22) to cluster nodes. Empty disables public SSH."
  type        = list(string)
  default     = []
}

variable "k8s_api_allowed_cidrs" {
  description = "Optional CIDR blocks allowed to reach the k3s Kubernetes API (TCP 6443) directly on the Control Plane. Empty requires an SSH tunnel over port 22."
  type        = list(string)
  default     = []
}

variable "labels" {
  description = "Additional GCP labels applied to all provisioned resources."
  type        = map(string)
  default     = {}
}

variable "branding" {
  description = "Parametrised 11-field company branding defaults ready to pass directly into module.omniseed-fleet-k8s."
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

variable "channels" {
  description = "Non-secret Telegram and WhatsApp channel integration metadata ready to pass into module.omniseed-fleet-k8s (never pass tokens or API secrets here)."
  type = object({
    public_host = optional(string, "")
    telegram = optional(object({
      enabled            = optional(bool, true)
      bot_username       = optional(string, "")
      group_trust_mode   = optional(string, "owner_only")
      proactive_checkins = optional(bool, true)
    }), {})
    whatsapp = optional(object({
      enabled            = optional(bool, true)
      provider           = optional(string, "vonage")
      display_number     = optional(string, "")
      webhook_url        = optional(string, "")
      proactive_checkins = optional(bool, true)
    }), {})
  })
  default = {}

  validation {
    condition     = contains(["owner_only", "shared", "guest"], var.channels.telegram.group_trust_mode)
    error_message = "channels.telegram.group_trust_mode must be one of 'owner_only', 'shared', or 'guest'."
  }

  validation {
    condition     = contains(["vonage", "meta", "twilio"], var.channels.whatsapp.provider)
    error_message = "channels.whatsapp.provider must be one of 'vonage', 'meta', or 'twilio'."
  }
}
