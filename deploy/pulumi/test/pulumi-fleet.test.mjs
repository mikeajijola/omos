import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MemoryResourceEngine,
  OmniSeedFleet,
  buildGcpFleetResources,
  buildHetznerFleetResources,
  buildK8sFleetResources,
} from "../src/index.ts";

function findK8s(resources, kind, name) {
  return resources.find(
    (r) =>
      r.provider === "kubernetes" &&
      r.kind === kind &&
      (name ? r.properties?.metadata?.name === name : true),
  );
}

function envMap(container) {
  const map = new Map();
  for (const e of container.env || []) {
    map.set(e.name, e.value ?? e.valueFrom);
  }
  return map;
}

const ALL_BRANDING_ENV_KEYS = [
  "OMOS_COMPANY_NAME",
  "OMOS_ASSISTANT_NAME",
  "OMOS_BRAND_TAGLINE",
  "OMOS_BRAND_LOGO_URL",
  "OMOS_BRAND_FAVICON_URL",
  "OMOS_BRAND_ACCENT",
  "OMOS_BRAND_SURFACE",
  "OMOS_BRAND_WELCOME_HEADLINE",
  "OMOS_BRAND_WELCOME_SUBTEXT",
  "OMOS_BRAND_CHANNEL_GREETING",
  "OMOS_BRAND_SUPPORT_EMAIL",
];

function assertBrandingConfigMapMounted(resources, expectedWorkloads) {
  const brandCm = findK8s(resources, "ConfigMap", "omos-branding-defaults");
  assert.ok(brandCm, "Missing ConfigMap omos-branding-defaults");
  for (const key of ALL_BRANDING_ENV_KEYS) {
    assert.equal(key in brandCm.properties.data, true, `omos-branding-defaults missing key ${key}`);
  }
  for (const [kind, name] of expectedWorkloads) {
    const workload = findK8s(resources, kind, name);
    assert.ok(workload, `Missing ${kind}/${name}`);
    const container = workload.properties.spec.template.spec.containers.find((c) => c.name === name);
    assert.ok(container, `Missing container ${name}`);
    const hasMount = (container.envFrom || []).some((ef) => ef.configMapRef?.name === "omos-branding-defaults");
    assert.equal(hasMount, true, `${name} must mount omos-branding-defaults via envFrom`);
  }
  return brandCm;
}

const ALL_CHANNEL_CONFIG_KEYS = [
  "OMOS_TELEGRAM_ENABLED",
  "OMOS_TELEGRAM_BOT_USERNAME",
  "OMOS_TELEGRAM_GROUP_TRUST_MODE",
  "OMOS_TELEGRAM_PROACTIVE_CHECKINS",
  "OMOS_WHATSAPP_ENABLED",
  "OMOS_WHATSAPP_PROVIDER",
  "OMOS_WHATSAPP_DISPLAY_NUMBER",
  "OMOS_WHATSAPP_WEBHOOK_URL",
  "OMOS_WHATSAPP_PROACTIVE_CHECKINS",
];

function assertChannelsConfigMapMounted(resources, expectedWorkloads) {
  const chCm = findK8s(resources, "ConfigMap", "omos-channels-config");
  assert.ok(chCm, "Missing ConfigMap omos-channels-config");
  for (const key of ALL_CHANNEL_CONFIG_KEYS) {
    assert.equal(key in chCm.properties.data, true, `omos-channels-config missing key ${key}`);
  }
  for (const [kind, name] of expectedWorkloads) {
    const workload = findK8s(resources, kind, name);
    assert.ok(workload, `Missing ${kind}/${name}`);
    const container = workload.properties.spec.template.spec.containers.find((c) => c.name === name);
    assert.ok(container, `Missing container ${name}`);
    const hasMount = (container.envFrom || []).some((ef) => ef.configMapRef?.name === "omos-channels-config");
    assert.equal(hasMount, true, `${name} must mount omos-channels-config via envFrom`);
  }
  return chCm;
}

describe("@omniseed/pulumi OmniSeedFleet SDK", () => {
  it("synthesizes a complete GCP fleet (Control Plane VM, 0<->10 MIG, PD CSI, Cluster Autoscaler, 3-origin Caddy, gVisor sandboxes)", () => {
    const engine = new MemoryResourceEngine();
    const fleet = new OmniSeedFleet(
      "acme",
      {
        cloud: "gcp",
        projectId: "acme-prod-01",
        region: "europe-west2",
        zone: "europe-west2-a",
        publicHost: "app.acme.example.com",
        adminHost: "admin.acme.example.com",
        assistantName: "Acme Legal Assistant",
        autoscaling: {
          minWorkers: 0,
          maxWorkers: 10,
          machineType: "e2-standard-4",
          idleSleepMinutes: 15,
        },
        channels: {
          telegram: { enabled: true },
          whatsapp: { provider: "vonage" },
        },
        storage: {
          className: "omos-gcp-pd-balanced",
          sizeGb: 10,
        },
      },
      { engine },
    );

    assert.equal(fleet.employeeUrl, "https://app.acme.example.com");
    assert.equal(fleet.adminUrl, "https://admin.acme.example.com");
    assert.equal(fleet.whatsappWebhookUrl, "https://app.acme.example.com/webhook/whatsapp");
    assert.equal(fleet.namespaceSystem, "omos-system");
    assert.equal(fleet.namespaceSandboxes, "omos-sandboxes");
    assert.equal(fleet.storageClassName, "omos-gcp-pd-balanced");
    assert.equal(fleet.autoscalerProvider, "gcp");

    // Engine captured component, all child resources, and registered outputs
    assert.equal(engine.components.size, 1);
    assert.equal(engine.resources.length, fleet.resources.length);
    for (const reg of engine.resources) {
      assert.equal(reg.parentUrn, fleet.urn);
    }

    const plan = fleet.toPlan();
    assert.equal(plan.cloud, "gcp");
    assert.equal(plan.outputs.employeeUrl, "https://app.acme.example.com");

    // GCP cloud resources
    const mig = fleet.resources.find((r) => r.type === "gcp:compute/instanceGroupManager:InstanceGroupManager");
    assert.ok(mig, "Expected GCP zonal MIG");
    assert.equal(mig.properties.minWorkers, 0);
    assert.equal(mig.properties.maxWorkers, 10);
    assert.equal(mig.properties.targetSize, 0);

    const workerTmpl = fleet.resources.find((r) => r.type === "gcp:compute/instanceTemplate:InstanceTemplate");
    assert.ok(workerTmpl);
    assert.match(String(workerTmpl.properties.metadata["startup-script"]), /10-gvisor\.toml/);
    assert.match(String(workerTmpl.properties.metadata["startup-script"]), /omos\.io\/workload=sandbox-browser/);
    assert.match(String(workerTmpl.properties.metadata["kube-env"]), /KUBELET_TEST_ARGS:/);
    assert.match(
      String(workerTmpl.properties.metadata["kube-env"]),
      /AUTOSCALER_ENV_VARS: node_labels=omos\.io\/workload=sandbox-browser,omos\.io\/node-pool=sandboxes;os=linux;os_distribution=ubuntu/,
    );

    // Branding defaults ConfigMap mounted across gateway, telegram-bot, whatsapp-bot
    const brandCm = assertBrandingConfigMapMounted(fleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]);
    assert.equal(brandCm.properties.data.OMOS_ASSISTANT_NAME, "Acme Legal Assistant");
    assert.equal(fleet.branding.assistantName, "Acme Legal Assistant");
    assert.equal(plan.outputs.branding.companyName, "OmniSeed");

    const litestreamBucket = fleet.resources.find((r) => r.type === "gcp:storage/bucket:Bucket");
    assert.ok(litestreamBucket);
    assert.equal(litestreamBucket.properties.uniformBucketLevelAccess, true);

    // CSI StorageClass
    const sc = findK8s(fleet.resources, "StorageClass", "omos-gcp-pd-balanced");
    assert.ok(sc);
    assert.equal(sc.properties.provisioner, "pd.csi.storage.gke.io");
    assert.equal(sc.properties.volumeBindingMode, "WaitForFirstConsumer");
    assert.equal(sc.properties.allowVolumeExpansion, true);
    assert.equal(sc.properties.reclaimPolicy, "Retain");

    // Cluster Autoscaler deployment wired to GCP MIG
    const ca = findK8s(fleet.resources, "Deployment", "cluster-autoscaler");
    assert.ok(ca);
    const caCmd = ca.properties.spec.template.spec.containers[0].command;
    assert.ok(caCmd.includes("--cloud-provider=gce"));
    assert.ok(
      caCmd.includes(
        "--nodes=0:10:https://www.googleapis.com/compute/v1/projects/acme-prod-01/zones/europe-west2-a/instanceGroups/acme-workers-mig",
      ),
    );
    assert.ok(caCmd.includes("--scale-down-unneeded-time=10m"));
    assert.ok(caCmd.includes("--scale-down-utilization-threshold=0.5"));
    assert.ok(caCmd.includes("--skip-nodes-with-local-storage=false"));

    // Gateway security & PriorityClass invariants
    const gw = findK8s(fleet.resources, "StatefulSet", "gateway");
    assert.ok(gw);
    assert.equal(gw.properties.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    const gwEnv = envMap(gw.properties.spec.template.spec.containers[0]);
    assert.equal(gwEnv.get("OMOS_RUNNER_MODE"), "k8s-sandbox");
    assert.equal(gwEnv.get("OMOS_BROWSER_ALLOW_LOCAL_FALLBACK"), "0");
    assert.equal(gwEnv.get("OMOS_MAX_ACTOR_STEPS"), "0");
    assert.equal(gwEnv.get("OMOS_SURFACE_STORAGE_CLASS"), "omos-gcp-pd-balanced");
    assert.equal(gwEnv.get("OMOS_SURFACE_STORAGE_SIZE"), "10Gi");
    assert.equal(gwEnv.get("OMOS_SURFACE_IDLE_TIMEOUT_MINUTES"), "15");
    assert.equal(gwEnv.get("OMOS_ADMIN_HOST"), "admin.acme.example.com");

    // 3-origin Caddyfile strips /admin* on employee host
    const caddyCm = findK8s(fleet.resources, "ConfigMap", "caddy-config");
    assert.ok(caddyCm);
    const caddyfile = String(caddyCm.properties.data.Caddyfile);
    assert.ok(caddyfile.includes("handle /admin*"));
    assert.ok(caddyfile.includes('respond "Not Found" 404'));
    assert.ok(caddyfile.includes("{$ADMIN_HOST} {"));
    assert.ok(caddyfile.includes("handle /webhook/whatsapp*"));

    // 3-tier gVisor sandboxes
    const rc = findK8s(fleet.resources, "RuntimeClass", "gvisor");
    assert.equal(rc?.properties.handler, "runsc");
    for (const tmplName of ["omos-worker-private", "omos-worker-shared", "omos-reader-untrusted"]) {
      const tmpl = findK8s(fleet.resources, "SandboxTemplate", tmplName);
      assert.ok(tmpl, `Missing SandboxTemplate ${tmplName}`);
      assert.equal(tmpl.properties.spec.podTemplate.spec.runtimeClassName, "gvisor");
      assert.equal(tmpl.properties.spec.podTemplate.spec.priorityClassName, "omos-sandbox-workload");
    }
  });

  it("synthesizes a Hetzner Cloud fleet with private network, firewalls, Hetzner CSI, and --cloud-provider=hetzner autoscaler", () => {
    const fleet = new OmniSeedFleet("eu-legal", {
      cloud: "hetzner",
      location: "fsn1",
      publicHost: "app.eulegal.de",
      adminHost: "admin.eulegal.de",
      autoscaling: { minWorkers: 0, maxWorkers: 8, machineType: "ccx23", idleSleepMinutes: 20 },
      channels: { telegram: { enabled: true }, whatsapp: { enabled: false } },
      storage: { className: "omos-hetzner-volumes", sizeGb: 20 },
    });

    assert.equal(fleet.autoscalerProvider, "hetzner");
    assert.equal(fleet.storageClassName, "omos-hetzner-volumes");

    // Zero GCP resources in Hetzner plan
    assert.equal(fleet.resources.some((r) => r.provider === "gcp"), false);

    const net = fleet.resources.find((r) => r.type === "hcloud:index/network:Network");
    assert.ok(net);
    const cp = fleet.resources.find((r) => r.type === "hcloud:index/server:Server");
    assert.ok(cp);
    assert.equal(cp.properties.location, "fsn1");

    const sc = findK8s(fleet.resources, "StorageClass", "omos-hetzner-volumes");
    assert.ok(sc);
    assert.equal(sc.properties.provisioner, "csi.hetzner.cloud");
    assert.equal(sc.properties.volumeBindingMode, "WaitForFirstConsumer");
    assert.equal(sc.properties.reclaimPolicy, "Retain");
    assert.equal(sc.properties.allowVolumeExpansion, true);

    const ca = findK8s(fleet.resources, "Deployment", "cluster-autoscaler");
    assert.ok(ca);
    const container = ca.properties.spec.template.spec.containers[0];
    assert.ok(container.command.includes("--cloud-provider=hetzner"));
    assert.ok(container.command.includes("--nodes=0:8:ccx23:fsn1:eu-legal-workers"));
    const caEnv = envMap(container);
    assert.equal(caEnv.get("HCLOUD_TOKEN")?.secretKeyRef?.name, "hetzner-autoscaler-secret");
    assert.equal(caEnv.get("HCLOUD_CLOUD_INIT")?.secretKeyRef?.key, "HCLOUD_CLOUD_INIT");

    // WhatsApp disabled -> no whatsapp-bot Deployment
    assert.equal(findK8s(fleet.resources, "Deployment", "whatsapp-bot"), undefined);

    // Branding ConfigMap mounted on gateway and telegram-bot in Hetzner mode
    assertBrandingConfigMapMounted(fleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
    ]);
  });

  it("synthesizes a cloud-agnostic Kubernetes-only fleet with zero GCP or Hetzner lock-in", () => {
    const fleet = new OmniSeedFleet("onprem", {
      cloud: "kubernetes",
      publicHost: "ai.corp.internal",
      adminHost: "admin.ai.corp.internal",
      channels: { telegram: { enabled: true }, whatsapp: { enabled: true, provider: "vonage" } },
      storage: { className: "ceph-rbd", sizeGb: 15 },
    });

    assert.equal(fleet.autoscalerProvider, "none");
    assert.equal(fleet.resources.every((r) => r.provider === "kubernetes"), true);
    assert.equal(findK8s(fleet.resources, "Deployment", "cluster-autoscaler"), undefined);
    assertBrandingConfigMapMounted(fleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]);

    const serialized = JSON.stringify(fleet.resources);
    assert.equal(/pd\.csi\.storage\.gke\.io|csi\.hetzner\.cloud|googleapis\.com/.test(serialized), false);
  });

  it("supports full 11-field parametrised branding across all 3 cloud modes and rejects invalid hex colors or unsafe URLs", () => {
    const acmeBranding = {
      companyName: "Acme Legal",
      assistantName: "Acme Legal Assistant",
      tagline: "Legal support made simple",
      logoUrl: "https://acme.example.com/assets/logo.png",
      faviconUrl: "/api/branding/logo?v=1",
      accentColor: "#023225",
      surfaceColor: "#faf8f5",
      welcomeHeadline: "Welcome to Acme Legal",
      welcomeSubtext: "Legal support made simple. Activate your private AI workspace and dedicated browser.",
      channelGreeting: "Hi! I am Acme Legal Assistant. Ask anything about your matters or type /help for commands.",
      supportEmail: "support@acme.example.com",
    };

    for (const cloud of ["gcp", "hetzner", "kubernetes"]) {
      const fleet = new OmniSeedFleet(`brand-${cloud}`, {
        cloud,
        publicHost: "app.acme.example.com",
        adminHost: "admin.acme.example.com",
        branding: acmeBranding,
        channels: { telegram: { enabled: true }, whatsapp: { enabled: true, provider: "vonage" } },
      });

      assert.deepEqual(fleet.branding, acmeBranding);
      const cm = assertBrandingConfigMapMounted(fleet.resources, [
        ["StatefulSet", "gateway"],
        ["Deployment", "telegram-bot"],
        ["Deployment", "whatsapp-bot"],
      ]);
      assert.equal(cm.properties.data.OMOS_COMPANY_NAME, "Acme Legal");
      assert.equal(cm.properties.data.OMOS_ASSISTANT_NAME, "Acme Legal Assistant");
      assert.equal(cm.properties.data.OMOS_BRAND_TAGLINE, "Legal support made simple");
      assert.equal(cm.properties.data.OMOS_BRAND_LOGO_URL, acmeBranding.logoUrl);
      assert.equal(cm.properties.data.OMOS_BRAND_FAVICON_URL, "/api/branding/logo?v=1");
      assert.equal(cm.properties.data.OMOS_BRAND_ACCENT, "#023225");
      assert.equal(cm.properties.data.OMOS_BRAND_SURFACE, "#faf8f5");
      assert.equal(cm.properties.data.OMOS_BRAND_WELCOME_HEADLINE, "Welcome to Acme Legal");
      assert.equal(cm.properties.data.OMOS_BRAND_WELCOME_SUBTEXT, acmeBranding.welcomeSubtext);
      assert.equal(cm.properties.data.OMOS_BRAND_CHANNEL_GREETING, acmeBranding.channelGreeting);
      assert.equal(cm.properties.data.OMOS_BRAND_SUPPORT_EMAIL, "support@acme.example.com");
    }

    // Rejects invalid hex colors
    for (const badColor of ["green", "#123", "#12345g", ""]) {
      assert.throws(
        () =>
          buildK8sFleetResources("bad-accent", {
            cloud: "kubernetes",
            publicHost: "app.example.com",
            branding: { accentColor: badColor },
          }),
        /branding\.accentColor/,
      );
      assert.throws(
        () =>
          buildK8sFleetResources("bad-surface", {
            cloud: "kubernetes",
            publicHost: "app.example.com",
            branding: { surfaceColor: badColor },
          }),
        /branding\.surfaceColor/,
      );
    }

    // Rejects XSS / unsafe / non-https branding URLs
    for (const badUrl of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:image/svg+xml,<svg/>",
      "data:text/html,<script>alert(1)</script>",
      "http://insecure.example.com/logo.png",
      "/api/branding/../etc/passwd",
    ]) {
      assert.throws(
        () =>
          buildK8sFleetResources("bad-logo", {
            cloud: "kubernetes",
            publicHost: "app.example.com",
            branding: { logoUrl: badUrl },
          }),
        /branding\.logoUrl/,
      );
      assert.throws(
        () =>
          buildK8sFleetResources("bad-favicon", {
            cloud: "kubernetes",
            publicHost: "app.example.com",
            branding: { faviconUrl: badUrl },
          }),
        /branding\.faviconUrl/,
      );
    }
  });

  it("synthesizes typed channels ConfigMap & provider Secrets for Vonage, Meta, Twilio, and Telegram while never leaking credentials", () => {
    const secretsSent = {
      botToken: "999999:tg-super-secret-token",
      apiSecret: "vonage-super-secret-val",
      privateKey: "vonage-pem-secret-payload",
      signatureSecret: "vonage-hmac-secret-val",
      accessToken: "meta-super-secret-token",
      verifyToken: "meta-verify-secret-val",
      appSecret: "meta-app-secret-val",
      authToken: "twilio-super-secret-auth",
    };

    // 1. Vonage + Telegram (with leading @ stripped from botUsername and list allowedUserIds)
    const vonageFleet = new OmniSeedFleet("ch-vonage", {
      cloud: "gcp",
      publicHost: "app.acme.example.com",
      channels: {
        telegram: {
          enabled: true,
          botToken: secretsSent.botToken,
          botUsername: "@AcmeAssistantBot",
          allowedUserIds: ["111222333", "444555666"],
          groupTrustMode: "shared",
          proactiveCheckins: false,
        },
        whatsapp: {
          enabled: true,
          provider: "vonage",
          proactiveCheckins: true,
          vonage: {
            apiKey: "vonage-key-123",
            apiSecret: secretsSent.apiSecret,
            applicationId: "vonage-app-uuid-1",
            privateKey: secretsSent.privateKey,
            whatsappNumber: "+447700900123",
            sandbox: true,
            signatureSecret: secretsSent.signatureSecret,
          },
        },
      },
    });

    const vonageCm = assertChannelsConfigMapMounted(vonageFleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]);
    for (const botName of ["telegram-bot", "whatsapp-bot"]) {
      const botDeploy = findK8s(vonageFleet.resources, "Deployment", botName);
      assert.ok(botDeploy, `Missing Deployment/${botName}`);
      const botContainer = botDeploy.properties.spec.template.spec.containers.find((c) => c.name === botName);
      assert.equal(
        envMap(botContainer).get("NODE_OPTIONS"),
        "--dns-result-order=ipv4first",
        `Pulumi ${botName} must set NODE_OPTIONS=--dns-result-order=ipv4first`,
      );
    }
    assert.deepEqual(vonageCm.properties.data, {
      OMOS_TELEGRAM_ENABLED: "1",
      OMOS_TELEGRAM_BOT_USERNAME: "AcmeAssistantBot",
      OMOS_TELEGRAM_GROUP_TRUST_MODE: "shared",
      OMOS_TELEGRAM_PROACTIVE_CHECKINS: "0",
      OMOS_WHATSAPP_ENABLED: "1",
      OMOS_WHATSAPP_PROVIDER: "vonage",
      OMOS_WHATSAPP_DISPLAY_NUMBER: "+447700900123",
      OMOS_WHATSAPP_WEBHOOK_URL: "https://app.acme.example.com/webhook/whatsapp/vonage",
      OMOS_WHATSAPP_PROACTIVE_CHECKINS: "1",
    });

    const tgSecret = findK8s(vonageFleet.resources, "Secret", "omos-telegram-secret");
    assert.ok(tgSecret, "Missing omos-telegram-secret");
    assert.equal(tgSecret.properties.stringData.TELEGRAM_BOT_TOKEN, secretsSent.botToken);
    assert.equal(tgSecret.properties.stringData.TELEGRAM_ALLOWED_USER_ID, "111222333,444555666");

    const vonageSecret = findK8s(vonageFleet.resources, "Secret", "omos-whatsapp-secret");
    assert.ok(vonageSecret, "Missing omos-whatsapp-secret for Vonage");
    assert.deepEqual(vonageSecret.properties.stringData, {
      WHATSAPP_PROVIDER: "vonage",
      VONAGE_API_KEY: "vonage-key-123",
      VONAGE_API_SECRET: secretsSent.apiSecret,
      VONAGE_APPLICATION_ID: "vonage-app-uuid-1",
      VONAGE_PRIVATE_KEY: secretsSent.privateKey,
      VONAGE_WHATSAPP_NUMBER: "+447700900123",
      VONAGE_SANDBOX: "1",
      VONAGE_SIGNATURE_SECRET: secretsSent.signatureSecret,
    });

    assert.deepEqual(vonageFleet.channels, {
      telegram: {
        enabled: true,
        botUsername: "AcmeAssistantBot",
        groupTrustMode: "shared",
        proactiveCheckins: false,
      },
      whatsapp: {
        enabled: true,
        provider: "vonage",
        displayNumber: "+447700900123",
        webhookUrl: "https://app.acme.example.com/webhook/whatsapp/vonage",
        proactiveCheckins: true,
      },
    });
    assert.deepEqual(vonageFleet.toPlan().outputs.channels, vonageFleet.channels);

    // Non-sensitive outputs & ConfigMap must NEVER leak any secret value
    const nonSecretDump = JSON.stringify({
      channels: vonageFleet.channels,
      planOutputs: vonageFleet.toPlan().outputs,
      planConfig: vonageFleet.toPlan().config,
      cmData: vonageCm.properties.data,
    });
    for (const secretVal of [
      secretsSent.botToken,
      secretsSent.apiSecret,
      secretsSent.privateKey,
      secretsSent.signatureSecret,
    ]) {
      assert.equal(nonSecretDump.includes(secretVal), false, `Leaked secret in non-secret output/ConfigMap`);
    }

    // 2. Meta Cloud API (with comma-separated allowedUserIds string)
    const metaFleet = new OmniSeedFleet("ch-meta", {
      cloud: "kubernetes",
      publicHost: "ai.corp.example.com",
      channels: {
        telegram: {
          enabled: true,
          botToken: secretsSent.botToken,
          botUsername: "CorpBot",
          allowedUserIds: "1001, 1002",
          groupTrustMode: "guest",
        },
        whatsapp: {
          enabled: true,
          provider: "meta",
          displayNumber: "+14155550199",
          meta: {
            accessToken: secretsSent.accessToken,
            phoneNumberId: "10987654321",
            verifyToken: secretsSent.verifyToken,
            appSecret: secretsSent.appSecret,
          },
        },
      },
    });

    const metaCm = assertChannelsConfigMapMounted(metaFleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]);
    assert.equal(metaCm.properties.data.OMOS_WHATSAPP_PROVIDER, "meta");
    assert.equal(metaCm.properties.data.OMOS_WHATSAPP_DISPLAY_NUMBER, "+14155550199");
    assert.equal(metaCm.properties.data.OMOS_WHATSAPP_WEBHOOK_URL, "https://ai.corp.example.com/webhook/whatsapp/meta");
    assert.equal(metaCm.properties.data.OMOS_TELEGRAM_GROUP_TRUST_MODE, "guest");

    const metaTgSecret = findK8s(metaFleet.resources, "Secret", "omos-telegram-secret");
    assert.equal(metaTgSecret.properties.stringData.TELEGRAM_ALLOWED_USER_ID, "1001,1002");

    const metaSecret = findK8s(metaFleet.resources, "Secret", "omos-whatsapp-secret");
    assert.deepEqual(metaSecret.properties.stringData, {
      WHATSAPP_PROVIDER: "meta",
      META_WHATSAPP_TOKEN: secretsSent.accessToken,
      META_PHONE_NUMBER_ID: "10987654321",
      META_VERIFY_TOKEN: secretsSent.verifyToken,
      META_APP_SECRET: secretsSent.appSecret,
    });

    const metaOutDump = JSON.stringify({
      channels: metaFleet.channels,
      planOutputs: metaFleet.toPlan().outputs,
      planConfig: metaFleet.toPlan().config,
      cmData: metaCm.properties.data,
    });
    for (const secretVal of [secretsSent.botToken, secretsSent.accessToken, secretsSent.verifyToken, secretsSent.appSecret]) {
      assert.equal(metaOutDump.includes(secretVal), false, "Leaked Meta/Telegram secret in non-secret output/ConfigMap");
    }

    // 3. Twilio WhatsApp (displayNumber falls back to twilio.whatsappFrom)
    const twilioFleet = new OmniSeedFleet("ch-twilio", {
      cloud: "hetzner",
      publicHost: "app.eulegal.de",
      channels: {
        telegram: { enabled: true },
        whatsapp: {
          enabled: true,
          provider: "twilio",
          proactiveCheckins: false,
          twilio: {
            accountSid: "AC1234567890abcdef",
            authToken: secretsSent.authToken,
            whatsappFrom: "whatsapp:+4915123456789",
          },
        },
      },
    });

    const twilioCm = assertChannelsConfigMapMounted(twilioFleet.resources, [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]);
    assert.equal(twilioCm.properties.data.OMOS_WHATSAPP_PROVIDER, "twilio");
    assert.equal(twilioCm.properties.data.OMOS_WHATSAPP_DISPLAY_NUMBER, "whatsapp:+4915123456789");
    assert.equal(twilioCm.properties.data.OMOS_WHATSAPP_WEBHOOK_URL, "https://app.eulegal.de/webhook/whatsapp/twilio");
    assert.equal(twilioCm.properties.data.OMOS_WHATSAPP_PROACTIVE_CHECKINS, "0");

    const twilioSecret = findK8s(twilioFleet.resources, "Secret", "omos-whatsapp-secret");
    assert.deepEqual(twilioSecret.properties.stringData, {
      WHATSAPP_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: "AC1234567890abcdef",
      TWILIO_AUTH_TOKEN: secretsSent.authToken,
      TWILIO_WHATSAPP_FROM: "whatsapp:+4915123456789",
    });

    const twilioOutDump = JSON.stringify({
      channels: twilioFleet.channels,
      planOutputs: twilioFleet.toPlan().outputs,
      planConfig: twilioFleet.toPlan().config,
      cmData: twilioCm.properties.data,
    });
    assert.equal(twilioOutDump.includes(secretsSent.authToken), false, "Leaked Twilio authToken in non-secret output");

    // 4. Strict validation rejects invalid whatsapp.provider and telegram.groupTrustMode
    assert.throws(
      () =>
        buildK8sFleetResources("bad-wa-provider", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          channels: { whatsapp: { provider: "signal" } },
        }),
      /channels\.whatsapp\.provider/,
    );
    assert.throws(
      () =>
        buildK8sFleetResources("bad-tg-trust", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          channels: { telegram: { groupTrustMode: "open" } },
        }),
      /channels\.telegram\.groupTrustMode/,
    );
  });

  it("enforces strict security and autoscaling validation rules and embeds zero plaintext secrets", () => {
    // Rejects /admin on employee host or duplicate adminHost
    assert.throws(
      () =>
        buildK8sFleetResources("bad1", {
          cloud: "kubernetes",
          publicHost: "admin.example.com",
        }),
      /must not start with "admin\."/,
    );
    assert.throws(
      () =>
        buildK8sFleetResources("bad2", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          adminHost: "app.example.com",
        }),
      /distinct from publicHost/,
    );

    // Rejects inverted autoscaling bounds
    assert.throws(
      () =>
        buildGcpFleetResources("bad3", {
          cloud: "gcp",
          publicHost: "app.example.com",
          autoscaling: { minWorkers: 5, maxWorkers: 2 },
        }),
      /maxWorkers/,
    );
    assert.throws(
      () =>
        buildHetznerFleetResources("bad4", {
          cloud: "hetzner",
          publicHost: "app.example.com",
          autoscaling: { minWorkers: -1, maxWorkers: 5 },
        }),
      /minWorkers/,
    );

    // Verify zero real API key patterns in synthesized plans
    const allPlans = [
      ...buildGcpFleetResources("sec-gcp", { cloud: "gcp", publicHost: "app.sec.example.com" }),
      ...buildHetznerFleetResources("sec-hz", { cloud: "hetzner", publicHost: "app.sec.example.com" }),
      ...buildK8sFleetResources("sec-k8s", { cloud: "kubernetes", publicHost: "app.sec.example.com" }),
    ];
    const dump = JSON.stringify(allPlans);
    for (const secretPattern of [/sk-ant-[A-Za-z0-9]/, /sk-proj-[A-Za-z0-9]/, /AIza[0-9A-Za-z_-]{20,}/, /ghp_[A-Za-z0-9]{20,}/]) {
      assert.equal(secretPattern.test(dump), false, `Found hardcoded secret matching ${secretPattern}`);
    }
  });

  it("supports optional platform-agnostic classifier config across all 3 clouds and validates URL, api, and contractSelect", () => {
    // 1. Default (unconfigured) emits no classifier env vars and exposes safe empty defaults
    const defaultFleet = new OmniSeedFleet("cls-default", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
    });
    assert.deepEqual(defaultFleet.classifier, {
      url: "",
      api: "",
      model: "",
      contractSelect: "",
      toolSelect: false,
    });
    assert.deepEqual(defaultFleet.toPlan().outputs.classifier, defaultFleet.classifier);
    const defaultGw = findK8s(defaultFleet.resources, "StatefulSet", "gateway");
    const defaultEnv = envMap(defaultGw.properties.spec.template.spec.containers[0]);
    assert.equal(defaultEnv.has("OMOS_CLASSIFIER_URL"), false);
    assert.equal(defaultEnv.has("OMOS_CLASSIFIER_API"), false);
    assert.equal(defaultEnv.has("OMOS_CLASSIFIER_MODEL"), false);
    assert.equal(defaultEnv.has("OMOS_CONTRACT_SELECT"), false);
    assert.equal(defaultEnv.has("OMOS_TOOL_SELECT"), false);

    // 2. Configured classifier emits all 5 env vars on gateway across gcp, hetzner, and kubernetes
    const classifierCfg = {
      url: "http://ollaya.omos-system.svc.cluster.local:11435",
      api: "openai",
      model: "winnow:e4b",
      contractSelect: "ollaya",
      toolSelect: true,
    };
    for (const cloud of ["gcp", "hetzner", "kubernetes"]) {
      const fleet = new OmniSeedFleet(`cls-${cloud}`, {
        cloud,
        publicHost: "app.acme.example.com",
        classifier: classifierCfg,
      });
      assert.deepEqual(fleet.classifier, classifierCfg);
      assert.deepEqual(fleet.toPlan().outputs.classifier, classifierCfg);

      const gw = findK8s(fleet.resources, "StatefulSet", "gateway");
      assert.ok(gw, `Missing gateway StatefulSet for ${cloud}`);
      const gwEnv = envMap(gw.properties.spec.template.spec.containers[0]);
      assert.equal(gwEnv.get("OMOS_CLASSIFIER_URL"), classifierCfg.url);
      assert.equal(gwEnv.get("OMOS_CLASSIFIER_API"), "openai");
      assert.equal(gwEnv.get("OMOS_CLASSIFIER_MODEL"), "winnow:e4b");
      assert.equal(gwEnv.get("OMOS_CONTRACT_SELECT"), "ollaya");
      assert.equal(gwEnv.get("OMOS_TOOL_SELECT"), "1");
    }

    // Also accepts "systemone" as a valid classifier.api value
    const sysOneFleet = new OmniSeedFleet("cls-sysone", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
      classifier: { api: "systemone" },
    });
    assert.equal(sysOneFleet.classifier.api, "systemone");
    const sysOneGw = findK8s(sysOneFleet.resources, "StatefulSet", "gateway");
    assert.equal(
      envMap(sysOneGw.properties.spec.template.spec.containers[0]).get("OMOS_CLASSIFIER_API"),
      "systemone",
    );

    // 3. Rejects unsafe / non-http(s) classifier URLs, invalid api, and invalid contractSelect
    for (const badUrl of [
      "javascript:alert(1)",
      "ftp://classifier.example.com",
      "file:///etc/passwd",
      "not-a-valid-url",
      "http://ollaya:11435/bad space",
    ]) {
      assert.throws(
        () =>
          buildK8sFleetResources("bad-cls-url", {
            cloud: "kubernetes",
            publicHost: "app.example.com",
            classifier: { url: badUrl },
          }),
        /classifier\.url/,
      );
    }

    assert.throws(
      () =>
        buildK8sFleetResources("bad-cls-api", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          classifier: { api: "anthropic" },
        }),
      /classifier\.api/,
    );

    assert.throws(
      () =>
        buildK8sFleetResources("bad-cls-select", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          classifier: { contractSelect: "unknown-mode" },
        }),
      /classifier\.contractSelect/,
    );
  });

  it("supports declarative models config across all 3 clouds, emits OMOS_* model env vars cleanly, and exposes fleet.models", () => {
    // 1. Default (unconfigured) enables trunk contract review ("1") and omits empty model names
    const defaultFleet = new OmniSeedFleet("models-default", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
    });
    assert.deepEqual(defaultFleet.models, {
      defaultModel: "",
      reviewModel: "",
      contractReviewModel: "",
      contractReviewEnabled: true,
    });
    assert.deepEqual(defaultFleet.toPlan().outputs.models, defaultFleet.models);
    const defaultGw = findK8s(defaultFleet.resources, "StatefulSet", "gateway");
    const defaultEnv = envMap(defaultGw.properties.spec.template.spec.containers[0]);
    assert.equal(defaultEnv.get("OMOS_TRUNK_CONTRACT_REVIEW"), "1");
    assert.equal(defaultEnv.has("OMOS_MODEL"), false);
    assert.equal(defaultEnv.has("OMOS_REVIEW_MODEL"), false);
    assert.equal(defaultEnv.has("OMOS_CONTRACT_REVIEW_MODEL"), false);

    // 2. Configured models emit all 4 env vars on gateway across gcp, hetzner, and kubernetes
    const modelsCfg = {
      defaultModel: "gemini-2.5-pro",
      reviewModel: "gemini-2.5-pro",
      contractReviewModel: "gemini-2.5-pro",
      contractReviewEnabled: true,
    };
    for (const cloud of ["gcp", "hetzner", "kubernetes"]) {
      const fleet = new OmniSeedFleet(`models-${cloud}`, {
        cloud,
        publicHost: "app.acme.example.com",
        models: modelsCfg,
      });
      assert.deepEqual(fleet.models, modelsCfg);
      assert.deepEqual(fleet.toPlan().outputs.models, modelsCfg);

      const gw = findK8s(fleet.resources, "StatefulSet", "gateway");
      assert.ok(gw, `Missing gateway StatefulSet for ${cloud}`);
      const gwEnv = envMap(gw.properties.spec.template.spec.containers[0]);
      assert.equal(gwEnv.get("OMOS_MODEL"), "gemini-2.5-pro");
      assert.equal(gwEnv.get("OMOS_REVIEW_MODEL"), "gemini-2.5-pro");
      assert.equal(gwEnv.get("OMOS_CONTRACT_REVIEW_MODEL"), "gemini-2.5-pro");
      assert.equal(gwEnv.get("OMOS_TRUNK_CONTRACT_REVIEW"), "1");
    }

    // 3. Disabling contractReviewEnabled sets OMOS_TRUNK_CONTRACT_REVIEW="0" and trims whitespace
    const disabledFleet = new OmniSeedFleet("models-disabled", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
      models: {
        defaultModel: "  claude-sonnet-4-5  ",
        reviewModel: "   ",
        contractReviewEnabled: false,
      },
    });
    assert.deepEqual(disabledFleet.models, {
      defaultModel: "claude-sonnet-4-5",
      reviewModel: "",
      contractReviewModel: "",
      contractReviewEnabled: false,
    });
    const disabledGw = findK8s(disabledFleet.resources, "StatefulSet", "gateway");
    const disabledEnv = envMap(disabledGw.properties.spec.template.spec.containers[0]);
    assert.equal(disabledEnv.get("OMOS_MODEL"), "claude-sonnet-4-5");
    assert.equal(disabledEnv.has("OMOS_REVIEW_MODEL"), false);
    assert.equal(disabledEnv.has("OMOS_CONTRACT_REVIEW_MODEL"), false);
    assert.equal(disabledEnv.get("OMOS_TRUNK_CONTRACT_REVIEW"), "0");
  });

  it("replicates live company.fossil, personal.fossil, and dynamically discovered per-actor personal.fossil DBs with /tmp meta-path", () => {
    for (const cloud of ["gcp", "hetzner", "kubernetes"]) {
      const fleet = new OmniSeedFleet(`ls-${cloud}`, {
        cloud,
        publicHost: "app.acme.example.com",
      });

      const lsCm = findK8s(fleet.resources, "ConfigMap", "litestream-config");
      assert.ok(lsCm, `Missing litestream-config ConfigMap for ${cloud}`);
      const lsCfg = String(lsCm.properties.data["litestream.yml"]);
      assert.ok(lsCfg.includes("/data/omos-home/.fx/instances/company.fossil"));
      assert.ok(lsCfg.includes("/data/omos-home/.fx/instances/personal.fossil"));
      assert.ok(lsCfg.includes("path: omos/instances/company.fossil"));
      assert.ok(lsCfg.includes("path: omos/instances/personal.fossil"));
      assert.ok(lsCfg.includes("meta-path: /tmp/litestream-meta/company"));
      assert.ok(lsCfg.includes("meta-path: /tmp/litestream-meta/personal"));
      assert.ok(lsCfg.includes("retention: 168h"));
      assert.ok(lsCfg.includes("snapshot-interval: 6h"));
      assert.ok(lsCfg.includes("sync-interval: 5s"));
      assert.equal(lsCfg.includes("sync-interval: 1s"), false);
      assert.equal(lsCfg.includes("/data/workspace/omos/omos.fossil"), false);
      assert.equal(lsCfg.includes("threads.sqlite"), false);

      const caddyCm = findK8s(fleet.resources, "ConfigMap", "caddy-config");
      assert.ok(caddyCm, `Missing caddy-config ConfigMap for ${cloud}`);
      assert.ok(String(caddyCm.properties.data.Caddyfile).includes("keepalive 60s"));

      const caddyPvc = findK8s(fleet.resources, "PersistentVolumeClaim", "caddy-data");
      assert.ok(caddyPvc, `Missing caddy-data PersistentVolumeClaim for ${cloud}`);
      assert.deepEqual(caddyPvc.properties.spec.accessModes, ["ReadWriteOnce"]);
      assert.equal(caddyPvc.properties.spec.resources.requests.storage, "1Gi");

      const caddyDeploy = findK8s(fleet.resources, "Deployment", "caddy");
      assert.ok(caddyDeploy, `Missing caddy Deployment for ${cloud}`);
      assert.equal(caddyDeploy.properties.spec.strategy.type, "Recreate");

      const telegramDeploy = findK8s(fleet.resources, "Deployment", "telegram-bot");
      assert.ok(telegramDeploy, `Missing telegram-bot Deployment for ${cloud}`);
      assert.equal(
        telegramDeploy.properties.spec.strategy.type,
        "Recreate",
        `telegram-bot must use Recreate rollout strategy to avoid getUpdates dual-poller conflicts (${cloud})`,
      );
      assert.ok(
        (caddyDeploy.properties.spec.template.spec.containers[0].volumeMounts || []).some(
          (m) => m.name === "caddy-data" && m.mountPath === "/data",
        ),
        `Caddy must mount caddy-data at /data (${cloud})`,
      );
      assert.ok(
        (caddyDeploy.properties.spec.template.spec.volumes || []).some(
          (v) => v.name === "caddy-data" && v.persistentVolumeClaim?.claimName === "caddy-data",
        ),
        `Caddy must attach caddy-data PVC (${cloud})`,
      );

      const gw = findK8s(fleet.resources, "StatefulSet", "gateway");
      assert.ok(gw, `Missing gateway StatefulSet for ${cloud}`);
      const podSpec = gw.properties.spec.template.spec;

      const tmpVol = (podSpec.volumes || []).find((v) => v.name === "tmp");
      assert.equal(tmpVol?.emptyDir?.sizeLimit, "2Gi");

      const initRestore = (podSpec.initContainers || []).find((c) => c.name === "litestream-restore");
      assert.ok(initRestore, `Missing litestream-restore initContainer for ${cloud}`);
      const initScript = initRestore.args.join("\n");
      assert.ok(initScript.includes("/data/omos-home/.fx/instances/company.fossil"));
      assert.ok(initScript.includes("/data/omos-home/.fx/instances/personal.fossil"));
      assert.ok(
        initScript.indexOf("/data/omos-home/.fx/instances/company.fossil") <
          initScript.indexOf("chmod 0700 /data/omos-home/.fx/instances"),
        `litestream-restore must restore DBs before locking 0700/0600 permissions (${cloud})`,
      );
      assert.equal(initScript.includes("/data/workspace/omos/omos.fossil"), false);
      assert.equal(initScript.includes("threads.sqlite"), false);
      assert.ok((initRestore.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"));

      const sidecar = (podSpec.containers || []).find((c) => c.name === "litestream");
      assert.ok(sidecar, `Missing litestream sidecar for ${cloud}`);
      const sidecarScript = sidecar.args.join("\n");
      assert.ok(sidecarScript.includes("/data/omos-home/actors/*/.fx/instances/personal.fossil"));
      assert.ok(sidecarScript.includes("/tmp/litestream-runtime.yml"));
      assert.ok(sidecarScript.includes("meta-path: /tmp/litestream-meta/actor-%s"));
      assert.ok(sidecarScript.includes("path: omos/actors/%s/personal.fossil"));
      assert.ok(sidecarScript.includes("trap cleanup TERM INT"));
      assert.ok((sidecar.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"));
    }
  });
});
