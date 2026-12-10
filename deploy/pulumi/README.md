# `@omniseed/pulumi`

Platform-agnostic Pulumi TypeScript ComponentResource SDK for deploying **OmniSeedOS Fleets** across **GCP**, **Hetzner Cloud**, or **any existing Kubernetes cluster** with zero vendor lock-in.

## Features

- **Single `OmniSeedFleet` ComponentResource** supporting `cloud: "gcp" | "hetzner" | "kubernetes"`
- **Strict 3-Origin Security**: employee workspace (`publicHost`) strips `/admin*` with `404`; Fleet Admin Console lives exclusively on `adminHost` with isolated 8-hour host-only cookies
- **Scale-to-Zero Autoscaling**: official `registry.k8s.io/autoscaling/cluster-autoscaler` wired to GCP Managed Instance Groups (`--cloud-provider=gce`) or Hetzner Cloud (`--cloud-provider=hetzner`) with `0 <-> N` worker scaling
- **Portable CSI Storage**: `WaitForFirstConsumer`, `allowVolumeExpansion: true`, `reclaimPolicy: Retain` so per-employee 10 GiB browser/Fossil disks survive node scale-down
- **gVisor 3-Tier Sandboxes + Zero-Trust NetworkPolicies**: `omos-worker-private`, `omos-worker-shared`, `omos-reader-untrusted`, `OMOS_BROWSER_ALLOW_LOCAL_FALLBACK=0`, and `PriorityClass` starvation protection
- **Parametrised 11-Field Company Branding**: typed `BrandingConfig` with strict `#RRGGBB` hex and XSS-safe URL validation, seeded into `omos-branding-defaults` across `gateway`, `telegram-bot`, and `whatsapp-bot` (and live-editable at runtime from Web Fleet Admin, Telegram `/brand set`, and WhatsApp `/brand set`)
- **Typed Channel Integrations (Telegram + Vonage / Meta / Twilio WhatsApp)**: strongly typed `ChannelsConfig` synthesizes the non-secret `omos-channels-config` ConfigMap across `gateway`, `telegram-bot`, and `whatsapp-bot`, isolates all tokens/keys strictly into `omos-telegram-secret` and `omos-whatsapp-secret`, and exports non-sensitive `fleet.channels` metadata with zero credential leakage
- **Zero-Credential Dry-Run & CI Synthesis**: built-in mockable `ResourceEngine` plus pure manifest builders (`buildGcpFleetResources`, `buildHetznerFleetResources`, `buildK8sFleetResources`)

## Usage

```ts
import { OmniSeedFleet } from "@omniseed/pulumi";

const fleet = new OmniSeedFleet("acme", {
  cloud: "gcp", // "gcp" | "hetzner" | "kubernetes"
  projectId: "acme-omniseed-prod",
  region: "europe-west2",
  zone: "europe-west2-a",
  publicHost: "app.acme.example.com",
  adminHost: "admin.acme.example.com",
  branding: {
    companyName: "Acme Legal",
    assistantName: "Acme Legal Assistant",
    tagline: "Private AI workspace for modern teams",
    logoUrl: "https://acme.example.com/assets/logo.png",
    faviconUrl: "https://acme.example.com/assets/logo.png",
    accentColor: "#1e4d3a",
    surfaceColor: "#faf8f5",
    welcomeHeadline: "Welcome to Acme Legal",
    welcomeSubtext: "Private AI workspace for modern teams. Activate your private AI workspace and dedicated browser.",
    channelGreeting: "Hi! I am Acme Legal Assistant. Ask anything about your matters or type /help for commands.",
    supportEmail: "support@acme.example.com",
  },
  autoscaling: {
    minWorkers: 0,
    maxWorkers: 10,
    machineType: "e2-standard-4",
    idleSleepMinutes: 15,
  },
  channels: {
    telegram: {
      enabled: true,
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      botUsername: "AcmeAssistantBot",
      allowedUserIds: ["123456789"],
      groupTrustMode: "owner_only", // "owner_only" | "shared" | "guest"
      proactiveCheckins: true,
    },
    whatsapp: {
      enabled: true,
      provider: "vonage", // "vonage" | "meta" | "twilio"
      displayNumber: "+447700900123",
      proactiveCheckins: true,
      vonage: {
        apiKey: process.env.VONAGE_API_KEY,
        apiSecret: process.env.VONAGE_API_SECRET,
        applicationId: process.env.VONAGE_APPLICATION_ID,
        privateKey: process.env.VONAGE_PRIVATE_KEY,
        whatsappNumber: "+447700900123",
        sandbox: false,
        signatureSecret: process.env.VONAGE_SIGNATURE_SECRET,
      },
    },
  },
  storage: {
    className: "omos-gcp-pd-balanced",
    sizeGb: 10,
  },
});

export const employeeUrl = fleet.employeeUrl;
export const adminUrl = fleet.adminUrl;
export const whatsappWebhookUrl = fleet.whatsappWebhookUrl;
export const branding = fleet.branding;
export const channels = fleet.channels;
```

## Testing

```bash
node --test infra/pulumi/test/pulumi-fleet.test.mjs
```
