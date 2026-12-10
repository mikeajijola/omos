#!/usr/bin/env bash
# Platform-agnostic, idempotent OmniSeedOS Fleet worker node cloud-init script.
#
# Installs gVisor (runsc + containerd-shim-runsc-v1), configures the k3s
# containerd v3 drop-in (10-gvisor.toml), and joins the worker node to the
# k3s control plane with sandbox/browser scheduling labels:
#   - omos.io/workload=sandbox-browser
#   - omos.io/node-pool=sandboxes
#
# Works identically on GCP Managed Instance Groups, Hetzner Cloud Autoscaler,
# AWS Auto Scaling Groups, or bare-metal Linux workers.
#
# Required inputs (via environment or template substitution):
#   K3S_URL                    Control plane API URL (e.g. https://10.0.0.2:6443)
#   K3S_TOKEN                  Cluster join token
#
# Optional overrides:
#   K3S_VERSION                Pin k3s version (e.g. v1.31.4+k3s1)
#   GVISOR_RELEASE             gVisor release tag (default: latest)
#   GVISOR_BASE_URL            gVisor binary mirror base URL
#   WORKER_EXTRA_LABELS        Comma-separated extra key=value labels
#   WORKER_NODE_TAINTS         Comma-separated node taints (optional)
#   CLOUD_PROVIDER_ID          Explicit kubelet --provider-id (optional)
#   AUTO_DETECT_PROVIDER_ID    Auto-detect gce:// or hcloud:// provider-id (default: 1)
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Error: worker-cloud-init.sh must run as root." >&2
  exit 1
fi

K3S_URL="${K3S_URL:-}"
K3S_TOKEN="${K3S_TOKEN:-}"
K3S_VERSION="${K3S_VERSION:-}"
GVISOR_RELEASE="${GVISOR_RELEASE:-latest}"
GVISOR_BASE_URL="${GVISOR_BASE_URL:-https://storage.googleapis.com/gvisor/releases/release}"
WORKER_EXTRA_LABELS="${WORKER_EXTRA_LABELS:-}"
WORKER_NODE_TAINTS="${WORKER_NODE_TAINTS:-}"
CLOUD_PROVIDER_ID="${CLOUD_PROVIDER_ID:-}"
AUTO_DETECT_PROVIDER_ID="${AUTO_DETECT_PROVIDER_ID:-1}"

if [[ -z "$K3S_URL" || -z "$K3S_TOKEN" ]]; then
  echo "Error: K3S_URL and K3S_TOKEN must be set before joining a worker node." >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|aarch64) ;;
  *)
    echo "Error: unsupported CPU architecture '$ARCH' (expected x86_64 or aarch64)." >&2
    exit 1
    ;;
esac

log() {
  printf '\n[%s] [omos-worker] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

# ------------------------------------------------------------------------------
# 1. Base OS packages & sysctl tuning for high-density sandbox/browser pods
# ------------------------------------------------------------------------------
prepare_host() {
  log "Step 1/4: Preparing worker OS packages & kernel limits..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq ca-certificates curl open-iscsi util-linux >/dev/null 2>&1 || true
  fi

  install -d -m 0755 /etc/sysctl.d
  cat > /etc/sysctl.d/99-omos-worker.conf <<'EOF'
fs.inotify.max_user_instances = 1024
fs.inotify.max_user_watches = 524288
net.ipv4.ip_forward = 1
vm.max_map_count = 262144
EOF
  sysctl --system >/dev/null 2>&1 || true
}

# ------------------------------------------------------------------------------
# 2. Install gVisor (runsc + containerd-shim-runsc-v1) with SHA-512 verification
# ------------------------------------------------------------------------------
install_gvisor() {
  log "Step 2/4: Installing gVisor (runsc + containerd-shim-runsc-v1)..."

  if command -v runsc >/dev/null 2>&1 && command -v containerd-shim-runsc-v1 >/dev/null 2>&1; then
    log "gVisor already installed ($(runsc --version | head -n1))."
    return 0
  fi

  local url="${GVISOR_BASE_URL}/${GVISOR_RELEASE}/${ARCH}"
  local tmpdir archive
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "${tmpdir:-}"' RETURN

  (
    cd "$tmpdir"
    if command -v zstd >/dev/null 2>&1; then
      archive="gvisor.tar.zstd"
    else
      archive="gvisor.tar.bz2"
    fi

    if curl -fsSLO "${url}/${archive}" && curl -fsSLO "${url}/${archive}.sha512"; then
      sha512sum -c "${archive}.sha512"
      if [[ "$archive" == *.zstd ]]; then
        tar --zstd -xf "$archive" -C /usr/local/bin
      else
        tar -xjf "$archive" -C /usr/local/bin
      fi
      chmod 0755 /usr/local/bin/runsc /usr/local/bin/containerd-shim-runsc-v1
      if [[ -d /usr/local/bin/gvisor-bin ]]; then
        chmod -R a+rX /usr/local/bin/gvisor-bin
      fi
    else
      curl -fsSLO "${url}/runsc"
      curl -fsSLO "${url}/runsc.sha512"
      curl -fsSLO "${url}/containerd-shim-runsc-v1"
      curl -fsSLO "${url}/containerd-shim-runsc-v1.sha512"
      sha512sum -c runsc.sha512
      sha512sum -c containerd-shim-runsc-v1.sha512
      install -m 0755 runsc /usr/local/bin/runsc
      install -m 0755 containerd-shim-runsc-v1 /usr/local/bin/containerd-shim-runsc-v1
    fi
  )

  log "Installed gVisor ($(runsc --version | head -n1))."
}

# ------------------------------------------------------------------------------
# 3. Pre-configure k3s containerd v3 drop-in (10-gvisor.toml)
# ------------------------------------------------------------------------------
configure_containerd_gvisor() {
  log "Step 3/4: Configuring k3s containerd v3 10-gvisor.toml drop-in..."

  local tmpl_dir="/var/lib/rancher/k3s/agent/etc/containerd"
  local dropin_dir="${tmpl_dir}/config-v3.toml.d"
  local dropin_file="${dropin_dir}/10-gvisor.toml"
  local base_config="${tmpl_dir}/config.toml"
  local tmpl_file="${tmpl_dir}/config.toml.tmpl"

  install -d -m 0755 "$dropin_dir"
  cat > "$dropin_file" <<'EOF'
# Managed by omos k8s/autoscaler/worker-cloud-init.sh for gVisor SandboxTemplate isolation
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
EOF

  # Legacy containerd v2 fallback if k3s generates a non-v3 config.toml
  if [[ -f "$base_config" ]] && ! grep -q 'config-v3\.toml\.d' "$base_config"; then
    if [[ ! -f "$tmpl_file" ]]; then
      cp "$base_config" "$tmpl_file"
    fi
    if ! grep -q 'runtimes\.runsc' "$tmpl_file"; then
      cat >> "$tmpl_file" <<'EOF'

# Managed by omos k8s/autoscaler/worker-cloud-init.sh for gVisor SandboxTemplate isolation
[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
EOF
    fi
  fi
}

# ------------------------------------------------------------------------------
# 4. Auto-detect cloud provider-id (for Cluster Autoscaler node matching) & join k3s-agent
# ------------------------------------------------------------------------------
detect_provider_id() {
  if [[ -n "$CLOUD_PROVIDER_ID" || "$AUTO_DETECT_PROVIDER_ID" != "1" ]]; then
    return 0
  fi

  # GCP Compute Engine metadata check
  local gcp_project gcp_zone gcp_name
  if gcp_project="$(curl -fsS --max-time 2 -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/project/project-id 2>/dev/null)" && \
     gcp_zone="$(curl -fsS --max-time 2 -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/instance/zone 2>/dev/null)" && \
     gcp_name="$(curl -fsS --max-time 2 -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/instance/name 2>/dev/null)"; then
    gcp_zone="${gcp_zone##*/}"
    CLOUD_PROVIDER_ID="gce://${gcp_project}/${gcp_zone}/${gcp_name}"
    log "Detected GCP provider-id: ${CLOUD_PROVIDER_ID}"
    return 0
  fi

  # Hetzner Cloud metadata check
  local hcloud_id
  if hcloud_id="$(curl -fsS --max-time 2 http://169.254.169.254/hetzner/v1/metadata/instance-id 2>/dev/null)" && [[ -n "$hcloud_id" ]]; then
    CLOUD_PROVIDER_ID="hcloud://${hcloud_id}"
    log "Detected Hetzner Cloud provider-id: ${CLOUD_PROVIDER_ID}"
    return 0
  fi
}

join_k3s_agent() {
  log "Step 4/4: Joining k3s-agent with label omos.io/workload=sandbox-browser..."

  detect_provider_id

  local agent_args=(
    "agent"
    "--node-label=omos.io/workload=sandbox-browser"
    "--node-label=omos.io/node-pool=sandboxes"
  )

  if [[ -n "$WORKER_EXTRA_LABELS" ]]; then
    local IFS=','
    for lbl in $WORKER_EXTRA_LABELS; do
      [[ -n "$lbl" ]] && agent_args+=("--node-label=${lbl}")
    done
  fi

  if [[ -n "$WORKER_NODE_TAINTS" ]]; then
    local IFS=','
    for taint in $WORKER_NODE_TAINTS; do
      [[ -n "$taint" ]] && agent_args+=("--node-taint=${taint}")
    done
  fi

  if [[ -n "$CLOUD_PROVIDER_ID" ]]; then
    agent_args+=("--kubelet-arg=provider-id=${CLOUD_PROVIDER_ID}")
  fi

  if systemctl is-active --quiet k3s-agent 2>/dev/null; then
    log "k3s-agent is already active; ensuring containerd gVisor config is reloaded."
    configure_containerd_gvisor
    systemctl restart k3s-agent
  else
  local k3s_node_name="${K3S_NODE_NAME:-$(hostname -s)}"
  local k3s_env=(
      "K3S_URL=${K3S_URL}"
      "K3S_TOKEN=${K3S_TOKEN}"
      "K3S_NODE_NAME=${k3s_node_name}"
    )
    if [[ -n "$K3S_VERSION" ]]; then
      k3s_env+=("INSTALL_K3S_VERSION=${K3S_VERSION}")
    fi

    curl -sfL https://get.k3s.io | env "${k3s_env[@]}" INSTALL_K3S_EXEC="${agent_args[*]}" sh -
    # Re-verify containerd drop-in after k3s-agent creates /var/lib/rancher/k3s/agent/etc/containerd
    configure_containerd_gvisor
    systemctl restart k3s-agent
  fi

  for _ in $(seq 1 30); do
    if systemctl is-active --quiet k3s-agent; then
      log "k3s-agent is active and ready for sandbox/browser workloads."
      return 0
    fi
    sleep 2
  done

  echo "Error: k3s-agent failed to become active." >&2
  exit 1
}

main() {
  prepare_host
  install_gvisor
  configure_containerd_gvisor
  join_k3s_agent
}

main "$@"
