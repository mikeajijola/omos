# omos Kubernetes Agent Sandbox Runbook

Operator runbook for deploying the decoupled `omos` Control Plane and gVisor Kubernetes Agent Sandbox execution plane (`kubernetes-sigs/agent-sandbox` + `WarmPool` + `SandboxClaim`).

## Zero-Lock-In Design

Every manifest in `k8s/` uses standard Kubernetes primitives (`StatefulSet`, `Deployment`, `NetworkPolicy`, `Kustomize`) and open-source CRDs so the exact same topology runs identically on:

- **Single-node `k3s`** on any Linux VM (Hetzner, OVH, GCP Compute Engine, AWS EC2, DigitalOcean, or bare metal)
- **GKE Standard** (with a gVisor node pool)
- **Amazon EKS**
- **Azure AKS**

Core architectural guarantees:

- **Pre-built GHCR images:** `.github/workflows/build-images.yml` builds and pushes `omos-gateway`, `omos-sandbox-worker`, `omos-telegram-bot`, `omos-vault-broker`, and `omos-android-bridge` to `ghcr.io/<owner>/omos-*`. Production VMs and clusters never build container images on live root disks.
- **Deploy-vs-campaign decoupling:** `omos-gateway`, `omos-ui`, and `telegram-bot` hold zero long-running worker processes. Active branches and contracts execute in isolated gVisor (`runsc`) sandbox pods (`omos-sandbox-worker`, non-root `1000:1000`, `OMOS_MAX_ACTOR_STEPS=0`), so rolling gateway deploys never interrupt running campaigns.
- **3-tier trust isolation:** Dedicated `SandboxTemplate` profiles (`omos-worker-private`, `omos-worker-shared`, `omos-reader-untrusted`) paired with strict `NetworkPolicy` rules prevent lateral movement, cloud metadata SSRF, raw ADB access, and secret leakage.
- **Swappable stateful adapters:** `VAULT_BACKEND` switches cleanly between `local-envelope` (AES-256-GCM) and HA `openbao`; Litestream replicates SQLite WAL streams to any S3-compatible bucket, GCS, or MinIO; `OMOS_RUNNER_MODE` toggles between `local` and `k8s-sandbox`.

---

## Quick Start (Phase 1: Single-Node `k3s`)

### 1. Bootstrap the Host VM

Provision an Ubuntu/Debian Linux VM (**4 vCPU / 16 GB RAM** recommended, with `binder_linux` available if running Cluster Android 14) and run:

```bash
sudo ./scripts/k3s-bootstrap.sh
```

This installs `k3s`, configures the `gVisor` (`runsc`) `RuntimeClass`, installs `kubernetes-sigs/agent-sandbox` CRDs, and prepares the local storage class and namespace.

Confirm cluster readiness before creating secrets:

```bash
kubectl get nodes
kubectl get runtimeclass gvisor
kubectl get crd | grep -i sandbox
```

### 2. Create Kubernetes Secrets (Never Commit to Git)

Create the `omos` namespace and provision the four required secrets out-of-band (or via External Secrets Operator / Sealed Secrets):

```bash
kubectl create namespace omos --dry-run=client -o yaml | kubectl apply -f -

# 1. Core gateway, Telegram bot, and LLM provider credentials
kubectl -n omos-system create secret generic omos-secrets \
  --from-literal=OMOS_GATEWAY_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=TELEGRAM_BOT_TOKEN="<telegram-bot-token>" \
  --from-literal=TELEGRAM_ALLOWED_USER_ID="<owner-telegram-user-id>" \
  --from-literal=OPENCODE_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=ANTHROPIC_API_KEY="<optional>" \
  --from-literal=OPENAI_API_KEY="<optional>" \
  --from-literal=GOOGLE_GENERATIVE_AI_API_KEY="<optional>" \
  --from-literal=GEMINI_API_KEY="<optional>" \
  --from-literal=OPENROUTER_API_KEY="<optional>"

# 2. Isolated Vault Broker encryption and internal auth secrets
kubectl -n omos-system create secret generic vault-broker-secret \
  --from-literal=VAULT_MASTER_KEY="$(openssl rand -base64 32)" \
  --from-literal=VAULT_BROKER_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=VAULT_SMS_WEBHOOK_SECRET="$(openssl rand -hex 32)"

# 3. Cluster Android 14 web-viewer bridge bearer token
kubectl -n omos-system create secret generic android-bridge-secret \
  --from-literal=token="$(openssl rand -base64 36)"

# 4. Litestream continuous SQLite WAL replication target (S3 / GCS / MinIO)
kubectl -n omos-system create secret generic litestream-s3-secret \
  --from-literal=LITESTREAM_ACCESS_KEY_ID="<s3-access-key-id>" \
  --from-literal=LITESTREAM_SECRET_ACCESS_KEY="<s3-secret-access-key>" \
  --from-literal=LITESTREAM_BUCKET="<bucket-name>" \
  --from-literal=LITESTREAM_ENDPOINT="<optional-s3-or-minio-endpoint>" \
  --from-literal=LITESTREAM_REGION="<region-or-auto>"
```

If your GHCR packages are private, also create an image pull secret in `omos`:

```bash
kubectl -n omos-system create secret docker-registry ghcr-pull-secret \
  --docker-server=ghcr.io \
  --docker-username="<github-username>" \
  --docker-password="<ghcr-read-packages-pat>"
```

### 3. Deploy the Single-Node Overlay

```bash
kubectl apply -k k8s/overlays/k3s-single-node
```

Verify Control Plane pods, `WarmPool` sandboxes, and `NetworkPolicy` enforcement:

```bash
kubectl -n omos-system get pods,svc,pvc
kubectl -n omos-system get sandboxtemplates,warmpools,networkpolicies
```

---

## Scaling to Multi-Node Company Deployment (Phase 2)

When scaling from a single-node `k3s` host to a multi-node cluster (GKE Standard with a gVisor worker pool, EKS, AKS, or multi-node bare metal), deploy the exact same base manifests through the multi-node overlay:

```bash
kubectl apply -k k8s/overlays/multi-node
```

What Phase 2 adds without changing any worker or channel adapter code:

- **Dedicated gVisor sandbox node pool:** Schedules `WarmPool` and `SandboxClaim` pods onto isolated gVisor nodes separate from the Control Plane.
- **Standby Control Plane failover:** Pairs the singleton Canonical Fossil + Thread Repo `StatefulSet` with continuous Litestream WAL replication (target **RPO < 5s**, **RTO < 45s**) and health-checked ingress failover.
- **Per-employee Actor Projection Sandboxes:** Each onboarded company actor receives a scoped Ed25519 grant and isolated local Fossil PVC, pulling company capabilities down and promoting approved workflows up via `package distill` -> `package promote`.
- **Optional HA OpenBao (>= 2.7.2) Vault backend:** Replace the local encrypted envelope store with an external HA OpenBao cluster by setting `VAULT_BACKEND=openbao` along with `OPENBAO_ADDR` and `OPENBAO_TOKEN` (or Kubernetes service-account auth) in `vault-broker-secret`.
- **External token/spend governance:** Place a fleet-wide rate-limit and budget proxy (e.g., LiteLLM or Envoy) in front of LLM providers while sandbox workers continue running with unbounded internal steps (`OMOS_MAX_ACTOR_STEPS=0`).

---

## Actor Minting & Offboarding API

All actor lifecycle and health operations flow through the shared HTTP gateway using the gateway bearer token:

```bash
export GATEWAY_URL="https://<your-public-host>"   # or http://127.0.0.1:3220 via port-forward
export OMOS_GATEWAY_TOKEN="<gateway-bearer-token>"
```

### Health Check (`GET /api/host/health`)

```bash
curl -sS \
  -H "Authorization: Bearer ${OMOS_GATEWAY_TOKEN}" \
  "${GATEWAY_URL}/api/host/health" | jq .
```

### Mint a Company Actor (`POST /api/host/actors/mint`)

Creates a new actor projection identity with a scoped role, trust tier, and Ed25519 grant:

```bash
curl -sS -X POST \
  -H "Authorization: Bearer ${OMOS_GATEWAY_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "actorId": "alice",
    "displayName": "Alice Chen",
    "role": "member",
    "trustTier": "shared",
    "scopes": ["sessions:read", "sessions:write", "background:read", "background:write"]
  }' \
  "${GATEWAY_URL}/api/host/actors/mint" | jq .
```

### Update an Actor's Role (`PATCH /api/host/actors/:id/role`)

Adjusts an existing actor's role or scopes without re-creating their local Fossil PVC:

```bash
curl -sS -X PATCH \
  -H "Authorization: Bearer ${OMOS_GATEWAY_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "role": "maintainer",
    "trustTier": "shared"
  }' \
  "${GATEWAY_URL}/api/host/actors/alice/role" | jq .
```

### Offboard / Revoke an Actor (`POST /api/host/actors/:id/revoke`)

Immediately invalidates the actor's Ed25519 grant and bearer token, terminates active sandbox claims, and blocks future turns:

```bash
curl -sS -X POST \
  -H "Authorization: Bearer ${OMOS_GATEWAY_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "reason": "offboarding"
  }' \
  "${GATEWAY_URL}/api/host/actors/alice/revoke" | jq .
```

---

## Phase 1 Operational Verification Drills

Run all four drills before promoting a cluster to production traffic.

### Drill 1: Zero-Interruption Control Plane Deploy

Confirm that rolling out a new gateway or UI image does not kill active sandbox branches:

```bash
# 1. Start a multi-step branch/contract and verify its SandboxClaim pod is running
kubectl -n omos-system get sandboxclaims,pods -l app.kubernetes.io/component=sandbox-worker

# 2. Roll out a gateway restart mid-run
kubectl -n omos-system rollout restart deployment/omos-gateway
kubectl -n omos-system rollout status deployment/omos-gateway --timeout=120s

# 3. Confirm the sandbox worker pod UID and start time did NOT change and the
#    branch finishes with zero dropped steps and zero duplicate tool calls
kubectl -n omos-system get pods -l app.kubernetes.io/component=sandbox-worker \
  -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,RESTARTS:.status.containerStatuses[0].restartCount,STARTED:.status.startTime
```

### Drill 2: Generation-Fenced Crash Failover (`kubectl delete pod`)

Confirm that killing an active worker pod triggers atomic generation fencing (`generation: N -> N+1`), claims a fresh `WarmPool` pod in under 15 seconds, and resumes idempotently:

```bash
# 1. Identify an active sandbox worker pod executing a contract
WORKER_POD="$(kubectl -n omos-system get pods -l app.kubernetes.io/component=sandbox-worker -o jsonpath='{.items[0].metadata.name}')"

# 2. Force-kill the active worker pod mid-task
kubectl -n omos-system delete pod "${WORKER_POD}" --grace-period=0 --force

# 3. Watch WarmPool claim replacement (<15s) and inspect gateway supervisor logs
#    for generation increment + StaleExecutionGeneration fence enforcement
kubectl -n omos-system get pods -l app.kubernetes.io/component=sandbox-worker -w
kubectl -n omos-system logs deployment/omos-gateway --tail=100 | grep -iE 'generation|failover|resume|sandbox'
```

### Drill 3: `NetworkPolicy` Isolation Check

Verify that an `omos-reader-untrusted` (or sandbox worker) pod cannot reach cloud metadata, Cluster Android ADB, Vault Broker internals, or a sibling sandbox pod IP:

```bash
# Pick a running untrusted/worker sandbox pod and a sibling sandbox pod IP
TEST_POD="$(kubectl -n omos-system get pods -l app.kubernetes.io/component=sandbox-worker -o jsonpath='{.items[0].metadata.name}')"
SIBLING_IP="$(kubectl -n omos-system get pods -l app.kubernetes.io/component=sandbox-worker -o jsonpath='{.items[1].status.podIP}')"

# Every probe below MUST time out or fail (exit non-zero)
kubectl -n omos-system exec "${TEST_POD}" -- sh -c '
  echo "1) Cloud metadata (169.254.169.254):"
  curl -sf --max-time 3 http://169.254.169.254/latest/meta-data/ && echo "FAIL: reachable" || echo "PASS: blocked"

  echo "2) Cluster Android ADB (android:5555):"
  curl -sf --max-time 3 telnet://android:5555 && echo "FAIL: reachable" || echo "PASS: blocked"

  echo "3) Vault Broker internal port (vault-broker:3230):"
  curl -sf --max-time 3 http://vault-broker:3230/health && echo "FAIL: reachable" || echo "PASS: blocked"
'

if [ -n "${SIBLING_IP}" ]; then
  kubectl -n omos-system exec "${TEST_POD}" -- sh -c "
    echo '4) Sibling sandbox pod (${SIBLING_IP}):'
    curl -sf --max-time 3 http://${SIBLING_IP}:3220/ && echo 'FAIL: reachable' || echo 'PASS: blocked'
  "
fi
```

### Drill 4: Litestream Backup & Restore Drill

Verify continuous SQLite WAL replication and < 5s RPO recovery on a clean volume:

```bash
# 1. Inspect available Litestream generations/snapshots from the Litestream sidecar or backup host
litestream snapshots -config /tmp/litestream-runtime.yml /data/omos-home/.fx/instances/company.fossil
litestream snapshots -config /tmp/litestream-runtime.yml /data/omos-home/.fx/instances/personal.fossil

# 2. Restore into an isolated scratch path and validate SQLite integrity
RESTORE_DIR="$(mktemp -d /tmp/omos-litestream-drill.XXXXXX)"
litestream restore -config /tmp/litestream-runtime.yml \
  -o "${RESTORE_DIR}/company.fossil" \
  /data/omos-home/.fx/instances/company.fossil
litestream restore -config /tmp/litestream-runtime.yml \
  -o "${RESTORE_DIR}/personal.fossil" \
  /data/omos-home/.fx/instances/personal.fossil

sqlite3 "${RESTORE_DIR}/company.fossil" "PRAGMA integrity_check;"
fossil status -R "${RESTORE_DIR}/company.fossil" 2>/dev/null || sqlite3 "${RESTORE_DIR}/company.fossil" "SELECT count(*) FROM event;"

# 3. Clean up scratch directory after verifying integrity
rm -rf "${RESTORE_DIR}"
```

To verify full Control Plane pod recovery end-to-end, delete the Control Plane pod onto a fresh PVC (in staging), confirm the init container restores `company.fossil` and `personal.fossil` automatically via Litestream and enforces `0700`/`0600` permissions on `/data/omos-home/.fx/instances`, and confirm `GET /api/host/health` returns `200 OK` with active contracts reconciled. Per-actor `/data/omos-home/actors/<actorId>/.fx/instances/personal.fossil` databases are discovered automatically by the Litestream sidecar and replicated to `omos/actors/<actorId>/personal.fossil`.
