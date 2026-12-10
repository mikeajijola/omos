variable "name_prefix" {
  description = "Short DNS-safe prefix for all Hetzner Cloud resources (e.g. acme-omos)."
  type        = string
  default     = "omos-fleet"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,28}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be 3-30 lowercase alphanumeric characters or hyphens."
  }
}

variable "location" {
  description = "Hetzner Cloud datacenter location (e.g. fsn1, nbg1, hel1, ash, hil, sin)."
  type        = string
  default     = "fsn1"

  validation {
    condition     = contains(["fsn1", "nbg1", "hel1", "ash", "hil", "sin"], var.location)
    error_message = "location must be a valid Hetzner Cloud location (fsn1, nbg1, hel1, ash, hil, or sin)."
  }
}

variable "network_zone" {
  description = "Hetzner private network zone (eu-central, us-east, us-west, ap-southeast)."
  type        = string
  default     = "eu-central"

  validation {
    condition     = contains(["eu-central", "us-east", "us-west", "ap-southeast"], var.network_zone)
    error_message = "network_zone must be one of eu-central, us-east, us-west, or ap-southeast."
  }
}

variable "network_cidr" {
  description = "Private VPC IPv4 CIDR for the Hetzner Cloud cluster network."
  type        = string
  default     = "10.42.0.0/16"

  validation {
    condition     = can(cidrhost(var.network_cidr, 0))
    error_message = "network_cidr must be a valid IPv4 CIDR block."
  }
}

variable "subnet_cidr" {
  description = "Subnet IPv4 CIDR inside network_cidr."
  type        = string
  default     = "10.42.1.0/24"

  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0))
    error_message = "subnet_cidr must be a valid IPv4 CIDR block."
  }
}

variable "control_plane_private_ip" {
  description = "Fixed private IPv4 address for the Control Plane server inside subnet_cidr."
  type        = string
  default     = "10.42.1.10"
}

variable "control_plane_server_type" {
  description = "Hetzner Cloud server type for the Control Plane (e.g. cpx41, ccx23)."
  type        = string
  default     = "cpx41"

  validation {
    condition     = can(regex("^(cx|cpx|ccx|cax)[0-9]{2}$", var.control_plane_server_type))
    error_message = "control_plane_server_type must be a valid Hetzner server type (e.g. cpx41, ccx23)."
  }
}

variable "worker_server_type" {
  description = "Hetzner Cloud server type for autoscaled sandbox/browser worker nodes (e.g. cpx41, ccx23, ccx33)."
  type        = string
  default     = "cpx41"

  validation {
    condition     = can(regex("^(cx|cpx|ccx|cax)[0-9]{2}$", var.worker_server_type))
    error_message = "worker_server_type must be a valid Hetzner server type (e.g. cpx41, ccx23)."
  }
}

variable "image" {
  description = "Hetzner OS image for Control Plane and autoscaled workers."
  type        = string
  default     = "ubuntu-24.04"
}

variable "min_workers" {
  description = "Minimum worker node count managed by Hetzner Cluster Autoscaler (0 enables true scale-to-zero)."
  type        = number
  default     = 0

  validation {
    condition     = var.min_workers >= 0 && var.min_workers <= 100
    error_message = "min_workers must be between 0 and 100."
  }
}

variable "max_workers" {
  description = "Maximum worker node count managed by Hetzner Cluster Autoscaler."
  type        = number
  default     = 10

  validation {
    condition     = var.max_workers >= var.min_workers && var.max_workers <= 200
    error_message = "max_workers must be >= min_workers and <= 200."
  }
}

variable "ssh_key_names" {
  description = "Optional list of existing Hetzner Cloud SSH key names attached to Control Plane and worker nodes."
  type        = list(string)
  default     = []
}

variable "ssh_allowed_cidrs" {
  description = "Optional CIDR ranges permitted to SSH (TCP 22) to the Control Plane. Empty disables public SSH."
  type        = list(string)
  default     = []
}

variable "k3s_version" {
  description = "Optional pinned k3s release version (e.g. v1.31.4+k3s1)."
  type        = string
  default     = ""
}

variable "gvisor_release" {
  description = "gVisor release tag (default: latest)."
  type        = string
  default     = "latest"
}

variable "labels" {
  description = "Additional Hetzner Cloud labels applied to all provisioned resources."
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
