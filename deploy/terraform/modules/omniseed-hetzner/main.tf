locals {
  branding = {
    company_name     = coalesce(trimspace(var.branding.company_name), "OmniSeed")
    assistant_name   = coalesce(trimspace(var.branding.assistant_name), "OmniSeed")
    tagline          = coalesce(trimspace(var.branding.tagline), "Private AI Workspace")
    logo_url         = trimspace(var.branding.logo_url)
    favicon_url      = trimspace(var.branding.favicon_url)
    accent_color     = var.branding.accent_color
    surface_color    = var.branding.surface_color
    welcome_headline = trimspace(var.branding.welcome_headline)
    welcome_subtext  = trimspace(var.branding.welcome_subtext)
    channel_greeting = trimspace(var.branding.channel_greeting)
    support_email    = trimspace(var.branding.support_email)
  }

  channels_public_host = trimspace(var.channels.public_host)
  channels_wa_provider = var.channels.whatsapp.provider
  channels_wa_webhook_url = (
    trimspace(var.channels.whatsapp.webhook_url) != ""
    ? trimspace(var.channels.whatsapp.webhook_url)
    : (local.channels_public_host != "" ? "https://${local.channels_public_host}/webhook/whatsapp/${local.channels_wa_provider}" : "")
  )

  channels = {
    telegram = {
      enabled            = var.channels.telegram.enabled
      bot_username       = replace(trimspace(var.channels.telegram.bot_username), "/^@+/", "")
      group_trust_mode   = var.channels.telegram.group_trust_mode
      proactive_checkins = var.channels.telegram.proactive_checkins
    }
    whatsapp = {
      enabled            = var.channels.whatsapp.enabled
      provider           = local.channels_wa_provider
      display_number     = trimspace(var.channels.whatsapp.display_number)
      webhook_url        = local.channels_wa_webhook_url
      proactive_checkins = var.channels.whatsapp.proactive_checkins
    }
  }

  common_labels = merge(
    {
      "app"        = "omniseed-fleet"
      "managed-by" = "terraform"
      "fleet"      = var.name_prefix
    },
    var.labels,
  )

  k3s_bootstrap_script = file("${path.module}/../../../docker/scripts/k3s-bootstrap.sh")
  worker_cloud_init_sh = file("${path.module}/../../../k8s/autoscaler/worker-cloud-init.sh")

  control_plane_cloud_init = <<-BASH
    #!/usr/bin/env bash
    set -euo pipefail

    export K3S_TOKEN="${random_password.k3s_token.result}"
    export K3S_VERSION="${var.k3s_version}"
    export GVISOR_RELEASE="${var.gvisor_release}"
    export SKIP_OMOS_NAMESPACES="1"
    export INSTALL_K3S_EXEC="--write-kubeconfig-mode 644 --disable traefik --advertise-address ${var.control_plane_private_ip} --node-ip ${var.control_plane_private_ip} --node-label node-role.kubernetes.io/control-plane=true --node-label omos.io/plane=control-plane"

    cat > /usr/local/sbin/omos-k3s-bootstrap.sh <<'BOOTSTRAP_EOF'
    ${local.k3s_bootstrap_script}
    BOOTSTRAP_EOF
    chmod 0755 /usr/local/sbin/omos-k3s-bootstrap.sh
    /usr/local/sbin/omos-k3s-bootstrap.sh
  BASH

  worker_cloud_init = <<-BASH
    #!/usr/bin/env bash
    set -euo pipefail

    export K3S_URL="https://${var.control_plane_private_ip}:6443"
    export K3S_TOKEN="${random_password.k3s_token.result}"
    export K3S_VERSION="${var.k3s_version}"
    export GVISOR_RELEASE="${var.gvisor_release}"
    export AUTO_DETECT_PROVIDER_ID="1"

    cat > /usr/local/sbin/omos-worker-cloud-init.sh <<'WORKER_EOF'
    ${local.worker_cloud_init_sh}
    WORKER_EOF
    chmod 0755 /usr/local/sbin/omos-worker-cloud-init.sh
    /usr/local/sbin/omos-worker-cloud-init.sh
  BASH

  worker_node_group = "${var.name_prefix}-workers"
}

resource "random_password" "k3s_token" {
  length  = 48
  special = false
}

###############################################################################
# 1. Private Network & Subnet
###############################################################################

resource "hcloud_network" "fleet" {
  name     = "${var.name_prefix}-net"
  ip_range = var.network_cidr
  labels   = local.common_labels
}

resource "hcloud_network_subnet" "fleet" {
  network_id   = hcloud_network.fleet.id
  type         = "cloud"
  network_zone = var.network_zone
  ip_range     = var.subnet_cidr
}

###############################################################################
# 2. Firewalls (80/443 Public Edge + Private Cluster Mesh)
###############################################################################

resource "hcloud_firewall" "control_plane" {
  name   = "${var.name_prefix}-cp-fw"
  labels = merge(local.common_labels, { "omos-role" = "control-plane" })

  rule {
    description = "Allow public HTTP (ACME + redirect)"
    direction   = "in"
    protocol    = "tcp"
    port        = "80"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }

  rule {
    description = "Allow public HTTPS to OmniSeedOS Caddy edge"
    direction   = "in"
    protocol    = "tcp"
    port        = "443"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }

  rule {
    description = "Allow private cluster k3s API & kubelet traffic"
    direction   = "in"
    protocol    = "tcp"
    port        = "6443"
    source_ips  = [var.network_cidr]
  }

  rule {
    description = "Allow private kubelet metrics/exec"
    direction   = "in"
    protocol    = "tcp"
    port        = "10250"
    source_ips  = [var.network_cidr]
  }

  rule {
    description = "Allow Flannel VXLAN mesh over private network"
    direction   = "in"
    protocol    = "udp"
    port        = "8472"
    source_ips  = [var.network_cidr]
  }

  dynamic "rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      description = "Allow restricted operator SSH"
      direction   = "in"
      protocol    = "tcp"
      port        = "22"
      source_ips  = var.ssh_allowed_cidrs
    }
  }
}

resource "hcloud_firewall" "workers" {
  name   = "${var.name_prefix}-workers-fw"
  labels = merge(local.common_labels, { "omos-role" = "worker" })

  rule {
    description = "Allow private kubelet communication from Control Plane"
    direction   = "in"
    protocol    = "tcp"
    port        = "10250"
    source_ips  = [var.network_cidr]
  }

  rule {
    description = "Allow Flannel VXLAN mesh over private network"
    direction   = "in"
    protocol    = "udp"
    port        = "8472"
    source_ips  = [var.network_cidr]
  }

  dynamic "rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      description = "Allow restricted operator SSH"
      direction   = "in"
      protocol    = "tcp"
      port        = "22"
      source_ips  = var.ssh_allowed_cidrs
    }
  }
}

###############################################################################
# 3. Control Plane Server (cpx41 / ccx23, Ubuntu 24.04)
###############################################################################

resource "hcloud_server" "control_plane" {
  name         = "${var.name_prefix}-control-plane"
  server_type  = var.control_plane_server_type
  image        = var.image
  location     = var.location
  ssh_keys     = var.ssh_key_names
  firewall_ids = [hcloud_firewall.control_plane.id]
  user_data    = local.control_plane_cloud_init
  labels       = merge(local.common_labels, { "omos-role" = "control-plane" })

  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  network {
    network_id = hcloud_network.fleet.id
    ip         = var.control_plane_private_ip
  }

  depends_on = [hcloud_network_subnet.fleet]
}
