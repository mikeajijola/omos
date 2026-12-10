#!/usr/bin/env bash
# Platform-agnostic, idempotent bootstrap script for single-node k3s + gVisor
# (runsc) + kubernetes-sigs/agent-sandbox + binder_linux (for Android Redroid)
# on any Ubuntu/Debian Linux VM (bare metal, Hetzner, AWS, Azure, GCP, etc.).
#
# Usage:
#   sudo ./scripts/k3s-bootstrap.sh
#
# Optional environment overrides:
#   K3S_VERSION                 Pin k3s version (e.g. v1.31.4+k3s1)
#   INSTALL_K3S_EXEC            Extra k3s server flags
#   GVISOR_RELEASE              gVisor release tag (default: latest)
#   GVISOR_BASE_URL             Override gVisor binary mirror base URL
#   AGENT_SANDBOX_VERSION       kubernetes-sigs/agent-sandbox tag (default: v0.2.1)
#   AGENT_SANDBOX_CORE_URL      Override core manifest URL
#   AGENT_SANDBOX_EXTENSIONS_URL Override extensions (WarmPool/Template/Claim) URL
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Error: please run as root (e.g. sudo $0)." >&2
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

K3S_VERSION="${K3S_VERSION:-}"
INSTALL_K3S_EXEC="${INSTALL_K3S_EXEC:---write-kubeconfig-mode 644 --disable traefik}"
GVISOR_RELEASE="${GVISOR_RELEASE:-latest}"
GVISOR_BASE_URL="${GVISOR_BASE_URL:-https://storage.googleapis.com/gvisor/releases/release}"
AGENT_SANDBOX_VERSION="${AGENT_SANDBOX_VERSION:-v0.2.1}"
AGENT_SANDBOX_BASE="https://github.com/kubernetes-sigs/agent-sandbox/releases/download/${AGENT_SANDBOX_VERSION}"
AGENT_SANDBOX_CORE_URL="${AGENT_SANDBOX_CORE_URL:-${AGENT_SANDBOX_BASE}/manifest.yaml}"
AGENT_SANDBOX_EXTENSIONS_URL="${AGENT_SANDBOX_EXTENSIONS_URL:-${AGENT_SANDBOX_BASE}/extensions.yaml}"
SKIP_OMOS_NAMESPACES="${SKIP_OMOS_NAMESPACES:-0}"

log() {
  printf '\n[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

# ------------------------------------------------------------------------------
# 1. Kernel module: binder_linux (required for Cluster Android 14 Redroid)
# ------------------------------------------------------------------------------
setup_binder_linux() {
  log "Step 1/5: Checking binder_linux kernel module (for Android Redroid)..."

  if ! modinfo binder_linux >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      local kver
      kver="$(uname -r)"
      log "binder_linux not found; attempting to install linux-modules-extra-${kver}..."
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq "linux-modules-extra-${kver}" || \
        echo "Warning: linux-modules-extra-${kver} unavailable; Android Redroid requires a kernel with binder_linux." >&2
    else
      echo "Warning: binder_linux kernel module not found and apt-get unavailable." >&2
    fi
  fi

  if modinfo binder_linux >/dev/null 2>&1; then
    modprobe binder_linux devices="binder,hwbinder,vndbinder" || true
    install -d -m 0755 /etc/modules-load.d /etc/modprobe.d
    printf 'binder_linux\n' > /etc/modules-load.d/omos-binder.conf
    printf 'options binder_linux devices="binder,hwbinder,vndbinder"\n' > /etc/modprobe.d/omos-binder.conf
    log "binder_linux loaded and persisted."
  else
    log "Skipping binder_linux persistence (module unavailable on current kernel)."
  fi
}

# ------------------------------------------------------------------------------
# 2. Install k3s (Flannel + built-in NetworkPolicy controller enabled)
# ------------------------------------------------------------------------------
install_k3s() {
  log "Step 2/5: Installing/verifying k3s with NetworkPolicy enforcement..."

  if command -v k3s >/dev/null 2>&1 && systemctl is-active --quiet k3s; then
    log "k3s is already installed and running ($(k3s --version | head -n1))."
  else
    local k3s_env=()
    if [[ -n "$K3S_VERSION" ]]; then
      k3s_env+=("INSTALL_K3S_VERSION=${K3S_VERSION}")
    fi
    # k3s enables Flannel and kube-router NetworkPolicy enforcement by default.
    # Disabling Traefik leaves ports 80/443 free for the omos Caddy LoadBalancer.
    curl -sfL https://get.k3s.io | env "${k3s_env[@]}" INSTALL_K3S_EXEC="${INSTALL_K3S_EXEC}" sh -
  fi

  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml

  log "Waiting for k3s node to become Ready..."
  for _ in $(seq 1 60); do
    if k3s kubectl get nodes --no-headers 2>/dev/null | grep -q ' Ready '; then
      k3s kubectl get nodes
      return 0
    fi
    sleep 2
  done

  echo "Error: k3s node did not become Ready in time." >&2
  exit 1
}

# ------------------------------------------------------------------------------
# 3. Install gVisor (runsc) & configure k3s containerd runtime handler
# ------------------------------------------------------------------------------
install_gvisor() {
  log "Step 3/5: Installing gVisor (runsc) and configuring k3s containerd..."

  local url="${GVISOR_BASE_URL}/${GVISOR_RELEASE}/${ARCH}"
  if ! command -v runsc >/dev/null 2>&1 || ! command -v containerd-shim-runsc-v1 >/dev/null 2>&1; then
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
        # Legacy pre-2026-07 standalone binary layout fallback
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
    log "Installed runsc ($(runsc --version | head -n1))."
  else
    log "gVisor runsc already installed ($(runsc --version | head -n1))."
  fi

  local tmpl_dir="/var/lib/rancher/k3s/agent/etc/containerd"
  local tmpl_file="${tmpl_dir}/config.toml.tmpl"
  local base_config="${tmpl_dir}/config.toml"
  local dropin_dir="${tmpl_dir}/config-v3.toml.d"
  local dropin_file="${dropin_dir}/10-gvisor.toml"
  install -d -m 0755 "$tmpl_dir"

  if [[ -f "$base_config" ]] && grep -q 'config-v3\.toml\.d' "$base_config"; then
    install -d -m 0755 "$dropin_dir"
    if [[ ! -f "$dropin_file" ]] || ! grep -q 'runtimes\.runsc' "$dropin_file"; then
      cat > "$dropin_file" <<'EOF'
# Added by omos scripts/k3s-bootstrap.sh for gVisor SandboxTemplate isolation
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
EOF
      log "Configured ${dropin_file} with containerd v3 runsc handler; restarting k3s..."
      systemctl restart k3s
      for _ in $(seq 1 60); do
        if k3s kubectl get nodes --no-headers 2>/dev/null | grep -q ' Ready '; then
          break
        fi
        sleep 2
      done
    else
      log "k3s containerd v3 drop-in already configures runsc."
    fi
  else
    if [[ ! -f "$tmpl_file" ]] && [[ -f "$base_config" ]]; then
      cp "$base_config" "$tmpl_file"
    fi

    if [[ ! -f "$tmpl_file" ]] || ! grep -q 'runtimes\.runsc' "$tmpl_file"; then
      cat >> "$tmpl_file" <<'EOF'

# Added by omos scripts/k3s-bootstrap.sh for gVisor SandboxTemplate isolation
[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
EOF
      log "Updated ${tmpl_file} with runsc handler; restarting k3s..."
      systemctl restart k3s
      for _ in $(seq 1 60); do
        if k3s kubectl get nodes --no-headers 2>/dev/null | grep -q ' Ready '; then
          break
        fi
        sleep 2
      done
    else
      log "k3s containerd template already configures runsc."
    fi
  fi
}

# ------------------------------------------------------------------------------
# 4. Install kubernetes-sigs/agent-sandbox CRDs & controller
# ------------------------------------------------------------------------------
install_agent_sandbox() {
  log "Step 4/5: Installing kubernetes-sigs/agent-sandbox (${AGENT_SANDBOX_VERSION})..."

  k3s kubectl apply -f "${AGENT_SANDBOX_CORE_URL}"
  k3s kubectl apply -f "${AGENT_SANDBOX_EXTENSIONS_URL}"

  log "Waiting for agent-sandbox CRDs to become Established..."
  for crd in \
    sandboxes.agents.x-k8s.io \
    sandboxtemplates.extensions.agents.x-k8s.io \
    sandboxwarmpools.extensions.agents.x-k8s.io \
    sandboxclaims.extensions.agents.x-k8s.io; do
    k3s kubectl wait --for=condition=Established --timeout=90s "crd/${crd}"
  done
}

# ------------------------------------------------------------------------------
# 5. Create namespaces & print secret creation + Kustomize apply commands
# ------------------------------------------------------------------------------
setup_namespaces_and_summary() {
  if [[ "$SKIP_OMOS_NAMESPACES" == "1" ]]; then
    log "Step 5/5: Skipping omos-system / omos-sandboxes namespace creation (SKIP_OMOS_NAMESPACES=1; managed by Terraform/Pulumi)."
  else
    log "Step 5/5: Creating omos-system and omos-sandboxes namespaces..."

    k3s kubectl create namespace omos-system --dry-run=client -o yaml | k3s kubectl apply -f -
    k3s kubectl label namespace omos-system \
      app.kubernetes.io/part-of=omos \
      omos.io/plane=control-plane \
      pod-security.kubernetes.io/enforce=privileged \
      --overwrite

    k3s kubectl create namespace omos-sandboxes --dry-run=client -o yaml | k3s kubectl apply -f -
    k3s kubectl label namespace omos-sandboxes \
      app.kubernetes.io/part-of=omos \
      omos.io/plane=sandbox \
      pod-security.kubernetes.io/enforce=restricted \
      pod-security.kubernetes.io/audit=restricted \
      pod-security.kubernetes.io/warn=restricted \
      --overwrite
  fi

  cat <<'EOF'

================================================================================
k3s + gVisor (runsc) + kubernetes-sigs/agent-sandbox bootstrap complete!
================================================================================

NEXT STEPS (create secrets out-of-band; NEVER commit secrets to git):

1. Create required secrets in namespace omos-system (see k8s/base/secrets.example.yaml):

   kubectl -n omos-system create secret generic omos-gateway-secret \
     --from-literal=OMOS_GATEWAY_TOKEN="$(openssl rand -hex 32)" \
     --from-literal=PUBLIC_HOST="omos.example.com"

   kubectl -n omos-system create secret generic omos-llm-secrets \
     --from-literal=ANTHROPIC_API_KEY="sk-ant-..." \
     --from-literal=OPENAI_API_KEY="sk-..." \
     --from-literal=GOOGLE_GENERATIVE_AI_API_KEY="" \
     --from-literal=GEMINI_API_KEY="" \
     --from-literal=OPENROUTER_API_KEY=""

   kubectl -n omos-system create secret generic omos-vault-secret \
     --from-literal=VAULT_MASTER_KEY="$(openssl rand -base64 32)" \
     --from-literal=VAULT_BROKER_TOKEN="$(openssl rand -hex 32)" \
     --from-literal=VAULT_SMS_WEBHOOK_SECRET="$(openssl rand -hex 24)"

   kubectl -n omos-system create secret generic omos-telegram-secret \
     --from-literal=TELEGRAM_BOT_TOKEN="123456:REPLACE_ME" \
     --from-literal=TELEGRAM_ALLOWED_USER_ID="123456789" \
     --from-literal=OPENCODE_PASSWORD="$(openssl rand -base64 24)"

   kubectl -n omos-system create secret generic android-bridge-secret \
     --from-literal=token="$(openssl rand -base64 36)"

   # Optional: enable 1s continuous Litestream replication to any S3-compatible bucket
   # (MinIO, Cloudflare R2, AWS S3, or GCS S3-interop):
   kubectl -n omos-system create secret generic omos-litestream-secret \
     --from-literal=LITESTREAM_S3_BUCKET="your-omos-backups-bucket" \
     --from-literal=LITESTREAM_S3_ENDPOINT="https://s3.example.com" \
     --from-literal=LITESTREAM_S3_REGION="us-east-1" \
     --from-literal=LITESTREAM_ACCESS_KEY_ID="REPLACE_ME" \
     --from-literal=LITESTREAM_SECRET_ACCESS_KEY="REPLACE_ME"

2. Apply the single-node k3s Kustomize overlay:

   kubectl apply -k k8s/overlays/k3s-single-node

3. Verify rollout & gVisor warm pools:

   kubectl -n omos-system get pods
   kubectl -n omos-sandboxes get sandboxtemplates,sandboxwarmpools,pods
EOF
}

main() {
  setup_binder_linux
  install_k3s
  install_gvisor
  install_agent_sandbox
  setup_namespaces_and_summary
}

main "$@"
