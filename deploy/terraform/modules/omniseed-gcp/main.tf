locals {
  cp_tag     = "${var.name_prefix}-control-plane"
  worker_tag = "${var.name_prefix}-worker"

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

  default_public_host  = "${google_compute_address.control_plane.address}.sslip.io"
  default_admin_host   = "admin.${google_compute_address.control_plane.address}.sslip.io"
  channels_public_host = trimspace(var.channels.public_host) != "" ? trimspace(var.channels.public_host) : local.default_public_host
  resolved_admin_host  = "admin.${local.channels_public_host}"
  channels_wa_provider = var.channels.whatsapp.provider
  channels_wa_webhook_url = (
    trimspace(var.channels.whatsapp.webhook_url) != ""
    ? trimspace(var.channels.whatsapp.webhook_url)
    : "https://${local.channels_public_host}/webhook/whatsapp/${local.channels_wa_provider}"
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

  worker_kube_env = <<-YAML
    KUBELET_TEST_ARGS: --node-labels=omos.io/workload=sandbox-browser,omos.io/node-pool=sandboxes
    AUTOSCALER_ENV_VARS: node_labels=omos.io/workload=sandbox-browser,omos.io/node-pool=sandboxes;os=linux;os_distribution=ubuntu
  YAML

  common_labels = merge(
    {
      "app"        = "omniseed-fleet"
      "managed-by" = "terraform"
      "fleet"      = var.name_prefix
    },
    var.labels,
  )

  ubuntu_image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
  bucket_name  = coalesce(var.litestream_bucket_name, "${var.project_id}-${var.name_prefix}-litestream")
  mig_name     = "${var.name_prefix}-workers-mig"

  k3s_bootstrap_script = file("${path.module}/../../../docker/scripts/k3s-bootstrap.sh")
  worker_cloud_init_sh = file("${path.module}/../../../k8s/autoscaler/worker-cloud-init.sh")

  ssh_public_key_clean = trimspace(var.ssh_public_key)

  control_plane_ssh_bootstrap_script = <<-SSH_BASH
    install -d -m 0700 /root/.ssh
    touch /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys
    grep -qxF '${replace(local.ssh_public_key_clean, "'", "'\\''")}' /root/.ssh/authorized_keys || printf '%s\n' '${replace(local.ssh_public_key_clean, "'", "'\\''")}' >> /root/.ssh/authorized_keys
    install -d -m 0755 /etc/ssh/sshd_config.d
    printf 'PermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/99-omos-root-key.conf
    systemctl reload ssh || systemctl reload sshd || true
  SSH_BASH

  control_plane_ssh_bootstrap = local.ssh_public_key_clean != "" ? local.control_plane_ssh_bootstrap_script : ""

  control_plane_metadata = local.ssh_public_key_clean != "" ? {
    enable-oslogin = "FALSE"
    ssh-keys       = "ubuntu:${local.ssh_public_key_clean}\nroot:${local.ssh_public_key_clean}"
    } : {
    enable-oslogin = "TRUE"
  }

  control_plane_startup = <<-BASH
    #!/usr/bin/env bash
    set -euo pipefail

    ${local.control_plane_ssh_bootstrap}

    export K3S_TOKEN="${random_password.k3s_token.result}"
    export K3S_VERSION="${var.k3s_version}"
    export GVISOR_RELEASE="${var.gvisor_release}"
    export AGENT_SANDBOX_VERSION="${var.agent_sandbox_version}"
    export SKIP_OMOS_NAMESPACES="1"
    export INSTALL_K3S_EXEC="--write-kubeconfig-mode 644 --disable traefik --tls-san ${google_compute_address.control_plane.address} --kubelet-arg=provider-id=gce://${var.project_id}/${var.zone}/${var.name_prefix}-control-plane --node-label omos.io/plane=control-plane"

    cat > /usr/local/sbin/omos-k3s-bootstrap.sh <<'BOOTSTRAP_EOF'
    ${local.k3s_bootstrap_script}
    BOOTSTRAP_EOF
    chmod 0755 /usr/local/sbin/omos-k3s-bootstrap.sh
    /usr/local/sbin/omos-k3s-bootstrap.sh
  BASH

  worker_startup = <<-BASH
    #!/usr/bin/env bash
    set -euo pipefail

    export K3S_URL="https://${google_compute_instance.control_plane.network_interface[0].network_ip}:6443"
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
}

resource "random_password" "k3s_token" {
  length  = 48
  special = false
}

###############################################################################
# 1. Least-Privilege GCP Service Accounts
###############################################################################

resource "google_service_account" "control_plane" {
  project      = var.project_id
  account_id   = substr("${var.name_prefix}-cp", 0, 30)
  display_name = "OmniSeedOS Control Plane (${var.name_prefix})"
  description  = "Least-privilege service account for k3s control plane, Cluster Autoscaler MIG resize, and PD CSI volume attachment."
}

resource "google_service_account" "worker" {
  project      = var.project_id
  account_id   = substr("${var.name_prefix}-worker", 0, 30)
  display_name = "OmniSeedOS Sandbox Worker (${var.name_prefix})"
  description  = "Minimal-privilege service account for autoscaled gVisor sandbox/browser worker nodes."
}

resource "google_project_iam_member" "cp_compute_instance_admin" {
  project = var.project_id
  role    = "roles/compute.instanceAdmin.v1"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_sa_user" {
  project = var.project_id
  role    = "roles/iam.serviceAccountUser"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "cp_monitoring" {
  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_project_iam_member" "worker_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_project_iam_member" "worker_monitoring" {
  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.worker.email}"
}

###############################################################################
# 2. VPC Firewalls (80/443 public to edge + internal cluster mesh)
###############################################################################

resource "google_compute_firewall" "public_https" {
  project     = var.project_id
  name        = "${var.name_prefix}-allow-public-web"
  network     = var.network
  description = "Allow public HTTP/HTTPS (80/443) to the OmniSeedOS Caddy edge on the Control Plane."

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.cp_tag]
}

resource "google_compute_firewall" "internal_cluster" {
  project     = var.project_id
  name        = "${var.name_prefix}-allow-internal-cluster"
  network     = var.network
  description = "Allow internal k3s API, Flannel VXLAN, WireGuard, kubelet, and pod-to-pod mesh traffic strictly between cluster nodes."

  allow {
    protocol = "tcp"
    ports    = ["0-65535"]
  }

  allow {
    protocol = "udp"
    ports    = ["0-65535"]
  }

  allow {
    protocol = "icmp"
  }

  source_tags = [local.cp_tag, local.worker_tag]
  target_tags = [local.cp_tag, local.worker_tag]
}

resource "google_compute_firewall" "optional_k8s_api" {
  count = length(var.k8s_api_allowed_cidrs) > 0 ? 1 : 0

  project     = var.project_id
  name        = "${var.name_prefix}-allow-k8s-api"
  network     = var.network
  description = "Allow restricted operator Kubernetes API (TCP 6443) access to the Control Plane from configured CIDR ranges."

  allow {
    protocol = "tcp"
    ports    = ["6443"]
  }

  source_ranges = var.k8s_api_allowed_cidrs
  target_tags   = [local.cp_tag]
}

resource "google_compute_firewall" "optional_ssh" {
  count = length(var.ssh_allowed_cidrs) > 0 ? 1 : 0

  project     = var.project_id
  name        = "${var.name_prefix}-allow-ssh"
  network     = var.network
  description = "Allow restricted operator SSH access from configured CIDR ranges."

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = var.ssh_allowed_cidrs
  target_tags   = [local.cp_tag, local.worker_tag]
}

###############################################################################
# 3. Control Plane Static IP & GCE VM (Ubuntu 24.04 + k3s-bootstrap.sh)
###############################################################################

resource "google_compute_address" "control_plane" {
  project = var.project_id
  name    = "${var.name_prefix}-cp-ip"
  region  = var.region
}

resource "google_compute_instance" "control_plane" {
  project                   = var.project_id
  name                      = "${var.name_prefix}-control-plane"
  machine_type              = var.control_plane_machine_type
  zone                      = var.zone
  tags                      = [local.cp_tag]
  labels                    = merge(local.common_labels, { "omos-role" = "control-plane" })
  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = local.ubuntu_image
      size  = var.control_plane_disk_size_gb
      type  = "pd-balanced"
    }
  }

  network_interface {
    network    = var.network
    subnetwork = var.subnetwork

    access_config {
      nat_ip = google_compute_address.control_plane.address
    }
  }

  service_account {
    email  = google_service_account.control_plane.email
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = local.control_plane_metadata

  metadata_startup_script = local.control_plane_startup

  lifecycle {
    ignore_changes = [metadata_startup_script]
  }
}

###############################################################################
# 4. Autoscaled Worker Instance Template & Managed Instance Group (0 <-> N)
###############################################################################

resource "google_compute_instance_template" "worker" {
  project      = var.project_id
  name_prefix  = "${var.name_prefix}-worker-"
  machine_type = var.worker_machine_type
  region       = var.region
  tags         = [local.worker_tag]
  labels       = merge(local.common_labels, { "omos-role" = "worker" })

  disk {
    source_image = local.ubuntu_image
    auto_delete  = true
    boot         = true
    disk_type    = "pd-balanced"
    disk_size_gb = var.worker_disk_size_gb
  }

  network_interface {
    network    = var.network
    subnetwork = var.subnetwork

    access_config {}
  }

  dynamic "scheduling" {
    for_each = var.worker_spot ? [1] : []
    content {
      preemptible                 = true
      automatic_restart           = false
      provisioning_model          = "SPOT"
      instance_termination_action = "DELETE"
    }
  }

  service_account {
    email  = google_service_account.worker.email
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = {
    enable-oslogin = "TRUE"
    kube-env       = local.worker_kube_env
    startup-script = local.worker_startup
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_instance_group_manager" "workers_zonal" {
  count = var.mig_scope == "zonal" ? 1 : 0

  project            = var.project_id
  name               = local.mig_name
  zone               = var.zone
  base_instance_name = "${var.name_prefix}-worker"
  target_size        = var.min_workers

  version {
    name              = "primary"
    instance_template = google_compute_instance_template.worker.id
  }

  update_policy {
    type                  = "PROACTIVE"
    minimal_action        = "REPLACE"
    max_surge_fixed       = 1
    max_unavailable_fixed = 0
  }

  lifecycle {
    ignore_changes = [target_size]
  }
}

resource "google_compute_region_instance_group_manager" "workers_regional" {
  count = var.mig_scope == "regional" ? 1 : 0

  project            = var.project_id
  name               = local.mig_name
  region             = var.region
  base_instance_name = "${var.name_prefix}-worker"
  target_size        = var.min_workers

  version {
    name              = "primary"
    instance_template = google_compute_instance_template.worker.id
  }

  update_policy {
    type                  = "PROACTIVE"
    minimal_action        = "REPLACE"
    max_surge_fixed       = 3
    max_unavailable_fixed = 0
  }

  lifecycle {
    ignore_changes = [target_size]
  }
}

###############################################################################
# 5. Optional GCS Bucket & S3-Interop HMAC Key for Litestream 1s WAL Backups
###############################################################################

resource "google_storage_bucket" "litestream" {
  count = var.enable_litestream_bucket ? 1 : 0

  project                     = var.project_id
  name                        = local.bucket_name
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  labels                      = local.common_labels

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      age = var.litestream_retention_days
    }
    action {
      type = "Delete"
    }
  }
}

resource "google_storage_bucket_iam_member" "litestream_writer" {
  count = var.enable_litestream_bucket ? 1 : 0

  bucket = google_storage_bucket.litestream[0].name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.control_plane.email}"
}

resource "google_storage_hmac_key" "litestream" {
  count = var.enable_litestream_bucket ? 1 : 0

  project               = var.project_id
  service_account_email = google_service_account.control_plane.email
}
