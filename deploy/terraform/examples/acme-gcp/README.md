# Acme Legal GCP Production Fleet (Terraform Example)

End-to-end Terraform deployment example for **Acme Legal** running OmniSeedOS Fleet on Google Cloud Platform with:

- **Control Plane VM** (`e2-standard-4`, Ubuntu 24.04 LTS, k3s + gVisor + `kubernetes-sigs/agent-sandbox`)
- **0 <-> 10 Worker Managed Instance Group (MIG)** (`e2-standard-4`, automatic scale-to-zero via Kubernetes Cluster Autoscaler)
- **Strict 3-Origin Separation**:
  - Employee workspace: `https://app.acme.example.com` (`/admin*` returns `404`)
  - Fleet Admin Console: `https://admin.acme.example.com` (isolated host-only 8-hour admin cookie)
  - WhatsApp webhook (Vonage): `https://app.acme.example.com/webhook/whatsapp/vonage`
- **Portable Persistent Disks**: `omos-gcp-pd-balanced` CSI StorageClass (`WaitForFirstConsumer`, `allowVolumeExpansion: true`, `reclaimPolicy: Retain`) so every employee's 10 GiB browser/Fossil disk survives worker scale-down to 0.
- **1-Second Continuous WAL Backups**: GCS bucket + HMAC S3-interop credentials wired into the gateway's Litestream sidecar.
- **Parametrised 11-Field Company Branding**: Seeded at deploy time via Terraform into the `omos-branding-defaults` ConfigMap (`Acme Legal`, `#1e4d3a`, `#faf8f5`, `Private AI workspace for modern teams`, `support@acme.example.com`, logo/favicon, welcome copy, and channel greeting) and mounted across `gateway`, `telegram-bot`, and `whatsapp-bot`.
- **Typed Channel Integrations (Telegram + Pluggable WhatsApp)**: First-class `channels` block seeds non-secret metadata into `omos-channels-config` (mounted on `gateway`, `telegram-bot`, and `whatsapp-bot`) and wires sensitive credentials strictly into `omos-telegram-secret` and `omos-whatsapp-secret`. Switch WhatsApp providers (`vonage`, `meta`, or `twilio`) with zero vendor lock-in.

## Channel Integrations (Telegram + Vonage / Meta / Twilio WhatsApp)

Non-secret channel metadata (`OMOS_TELEGRAM_ENABLED`, `OMOS_TELEGRAM_BOT_USERNAME`, `OMOS_TELEGRAM_GROUP_TRUST_MODE`, `OMOS_TELEGRAM_PROACTIVE_CHECKINS`, `OMOS_WHATSAPP_ENABLED`, `OMOS_WHATSAPP_PROVIDER`, `OMOS_WHATSAPP_DISPLAY_NUMBER`, `OMOS_WHATSAPP_WEBHOOK_URL`, and `OMOS_WHATSAPP_PROACTIVE_CHECKINS`) is emitted into `omos-channels-config` and surfaced in the Settings -> Channels UI for self-serve `/pair CODE` onboarding.

Credentials are never placed in ConfigMaps or Terraform outputs:

```hcl
channels = {
  telegram = {
    enabled            = true
    bot_token          = var.telegram_bot_token
    bot_username       = "AcmeAssistantBot"
    allowed_user_ids   = [var.telegram_allowed_user_id]
    group_trust_mode   = "owner_only" # "owner_only" | "shared" | "guest"
    proactive_checkins = true
  }
  whatsapp = {
    enabled            = true
    provider           = "vonage" # "vonage" | "meta" | "twilio"
    display_number     = var.vonage_whatsapp_number
    proactive_checkins = true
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
```

## Company Branding (Deploy-Time Seed + Live Runtime Edits)

Terraform seeds all 11 Acme Legal branding fields (`OMOS_COMPANY_NAME`, `OMOS_ASSISTANT_NAME`, `OMOS_BRAND_TAGLINE`, `OMOS_BRAND_LOGO_URL`, `OMOS_BRAND_FAVICON_URL`, `OMOS_BRAND_ACCENT`, `OMOS_BRAND_SURFACE`, `OMOS_BRAND_WELCOME_HEADLINE`, `OMOS_BRAND_WELCOME_SUBTEXT`, `OMOS_BRAND_CHANNEL_GREETING`, and `OMOS_BRAND_SUPPORT_EMAIL`) into `omos-branding-defaults` on initial deploy.

After deployment, branding remains live-editable without re-running Terraform from any owner admin surface:

- **Web Fleet Admin**: `https://admin.acme.example.com` (Company Branding panel)
- **Telegram**: `/brand set <field> <value>` (for example, `/brand set tagline Private AI workspace for modern teams`)
- **Vonage WhatsApp**: `/brand set <field> <value>`

Live edits persist in the gateway `BrandingStore` and override the ConfigMap defaults immediately across the Web UI, Telegram, and WhatsApp.

## Prerequisites

1. Terraform `>= 1.6.0`
2. Authenticated GCP CLI (`gcloud auth application-default login`)
3. DNS access for `acme.example.com`

## Quick Start

### 1. Export secrets via environment variables (never commit secrets to git)

```bash
export TF_VAR_gcp_project_id="acme-omniseed-prod"
export TF_VAR_gateway_token="$(openssl rand -hex 32)"
export TF_VAR_vault_master_key="$(openssl rand -base64 32)"
export TF_VAR_vault_broker_token="$(openssl rand -hex 32)"
export TF_VAR_telegram_bot_token="123456:your-telegram-token"
export TF_VAR_telegram_allowed_user_id="123456789"
export TF_VAR_llm_secrets='{"ANTHROPIC_API_KEY":"sk-ant-...","GEMINI_API_KEY":"AIza..."}'
export TF_VAR_vonage_api_key="your-vonage-api-key"
export TF_VAR_vonage_api_secret="your-vonage-api-secret"
export TF_VAR_vonage_application_id="your-vonage-app-uuid"
export TF_VAR_vonage_whatsapp_number="+447700900123"
export TF_VAR_vonage_signature_secret="your-vonage-signature-secret"
```

### 2. Provision GCP infrastructure (Phase 1)

```bash
terraform init
terraform apply -target=module.gcp_infra
```

Point DNS `A` records for both `app.acme.example.com` and `admin.acme.example.com` to the printed `control_plane_ip`.

### 3. Fetch kubeconfig from the Control Plane VM

```bash
CP_IP="$(terraform output -raw control_plane_ip)"
gcloud compute ssh acme-omos-control-plane --zone europe-west2-a \
  --command "sudo cat /etc/rancher/k3s/k3s.yaml" \
  | sed "s/127\.0\.0\.1/${CP_IP}/g" > ~/.kube/acme-omos.yaml
chmod 600 ~/.kube/acme-omos.yaml
```

### 4. Deploy the OmniSeedOS Fleet & Cluster Autoscaler (Phase 2)

```bash
terraform apply
```

### 5. Verify health

```bash
KUBECONFIG=~/.kube/acme-omos.yaml kubectl -n omos-system get pods
KUBECONFIG=~/.kube/acme-omos.yaml kubectl -n omos-sandboxes get sandboxtemplates,sandboxwarmpools
KUBECONFIG=~/.kube/acme-omos.yaml kubectl -n kube-system get deploy cluster-autoscaler
curl -fsS https://app.acme.example.com/api/host/health
```
