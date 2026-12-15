export type CloudProvider = "gcp" | "hetzner" | "kubernetes";

export type TelegramGroupTrustMode = "owner_only" | "shared" | "guest";

export type WhatsAppProvider = "vonage" | "meta" | "twilio";

export type VaultBackend = "local-envelope" | "openbao";

export type SandboxRuntime = "gvisor" | "runc";

export interface AutoscalingConfig {
  minWorkers?: number;
  maxWorkers?: number;
  machineType?: string;
  controlPlaneMachineType?: string;
  idleSleepMinutes?: number;
  scaleDownUnneededTime?: string;
  scaleDownUtilizationThreshold?: number;
  spot?: boolean;
  migScope?: "zonal" | "regional";
}

export interface TelegramChannelConfig {
  enabled?: boolean;
  botToken?: string;
  botUsername?: string;
  allowedUserIds?: string[] | string;
  groupTrustMode?: TelegramGroupTrustMode;
  proactiveCheckins?: boolean;
  secretName?: string;
}

export interface VonageWhatsAppConfig {
  apiKey?: string;
  apiSecret?: string;
  applicationId?: string;
  privateKey?: string;
  whatsappNumber?: string;
  sandbox?: boolean;
  signatureSecret?: string;
}

export interface MetaWhatsAppConfig {
  accessToken?: string;
  phoneNumberId?: string;
  verifyToken?: string;
  appSecret?: string;
}

export interface TwilioWhatsAppConfig {
  accountSid?: string;
  authToken?: string;
  whatsappFrom?: string;
}

export interface WhatsAppChannelConfig {
  enabled?: boolean;
  provider?: WhatsAppProvider;
  displayNumber?: string;
  proactiveCheckins?: boolean;
  vonage?: VonageWhatsAppConfig;
  meta?: MetaWhatsAppConfig;
  twilio?: TwilioWhatsAppConfig;
  secretName?: string;
}

export interface ChannelsConfig {
  telegram?: TelegramChannelConfig;
  whatsapp?: WhatsAppChannelConfig;
}

export interface ResolvedChannelsOutput {
  telegram: {
    enabled: boolean;
    botUsername: string;
    groupTrustMode: TelegramGroupTrustMode;
    proactiveCheckins: boolean;
  };
  whatsapp: {
    enabled: boolean;
    provider: WhatsAppProvider;
    displayNumber: string;
    webhookUrl: string;
    proactiveCheckins: boolean;
  };
}

export interface StorageConfig {
  className?: string;
  sizeGb?: number;
  createStorageClass?: boolean;
  reclaimPolicy?: "Retain" | "Delete";
}

export interface WarmPoolConfig {
  private?: number;
  shared?: number;
  untrusted?: number;
}

export interface LitestreamConfig {
  enabled?: boolean;
  bucket?: string;
  endpoint?: string;
  region?: string;
  retentionDays?: number;
}

export interface BrandingConfig {
  companyName?: string;
  assistantName?: string;
  tagline?: string;
  logoUrl?: string;
  faviconUrl?: string;
  accentColor?: string;
  surfaceColor?: string;
  welcomeHeadline?: string;
  welcomeSubtext?: string;
  channelGreeting?: string;
  supportEmail?: string;
}

export type ResolvedBrandingConfig = Required<BrandingConfig>;

export interface ModelsConfig {
  defaultModel?: string;
  reviewModel?: string;
  contractReviewModel?: string;
  contractReviewEnabled?: boolean;
}

export type ResolvedModelsConfig = Required<ModelsConfig>;

export type ClassifierApi = "" | "systemone" | "openai";

export interface ClassifierConfig {
  url?: string;
  api?: ClassifierApi;
  model?: string;
  contractSelect?: string;
  toolSelect?: boolean;
}

export type ResolvedClassifierConfig = Required<ClassifierConfig>;

export interface ImageConfig {
  gateway?: string;
  telegramBot?: string;
  whatsappBot?: string;
  vaultBroker?: string;
  sandboxWorker?: string;
  neo?: string;
  caddy?: string;
  litestream?: string;
  autoscaler?: string;
}

export interface OmniSeedFleetArgs {
  cloud: CloudProvider;
  projectId?: string;
  region?: string;
  zone?: string;
  location?: string;
  networkZone?: "eu-central" | "us-east" | "us-west" | "ap-southeast";
  publicHost: string;
  adminHost?: string;
  assistantName?: string;
  branding?: BrandingConfig;
  namespaceSystem?: string;
  namespaceSandboxes?: string;
  vaultBackend?: VaultBackend;
  sandboxRuntime?: SandboxRuntime;
  adminAllowedCidrs?: string[];
  sshAllowedCidrs?: string[];
  sshKeyNames?: string[];
  autoscaling?: AutoscalingConfig;
  channels?: ChannelsConfig;
  storage?: StorageConfig;
  warmPools?: WarmPoolConfig;
  litestream?: LitestreamConfig;
  models?: ModelsConfig;
  classifier?: ClassifierConfig;
  images?: ImageConfig;
  k3sVersion?: string;
  gvisorRelease?: string;
}

export interface SynthesizedResource {
  type: string;
  name: string;
  provider: CloudProvider;
  apiVersion?: string;
  kind?: string;
  namespace?: string;
  properties: Record<string, unknown>;
  dependsOn?: string[];
}

export interface ResolvedFleetConfig {
  name: string;
  cloud: CloudProvider;
  projectId: string;
  region: string;
  zone: string;
  location: string;
  networkZone: "eu-central" | "us-east" | "us-west" | "ap-southeast";
  publicHost: string;
  adminHost: string;
  assistantName: string;
  branding: ResolvedBrandingConfig;
  namespaceSystem: string;
  namespaceSandboxes: string;
  vaultBackend: VaultBackend;
  sandboxRuntime: SandboxRuntime;
  adminAllowedCidrs: string[];
  sshAllowedCidrs: string[];
  sshKeyNames: string[];
  autoscaling: {
    minWorkers: number;
    maxWorkers: number;
    machineType: string;
    controlPlaneMachineType: string;
    idleSleepMinutes: number;
    scaleDownUnneededTime: string;
    scaleDownUtilizationThreshold: number;
    spot: boolean;
    migScope: "zonal" | "regional";
  };
  channels: {
    telegram: {
      enabled: boolean;
      botUsername: string;
      groupTrustMode: TelegramGroupTrustMode;
      proactiveCheckins: boolean;
      secretName: string;
    };
    whatsapp: {
      enabled: boolean;
      provider: WhatsAppProvider;
      displayNumber: string;
      webhookUrl: string;
      proactiveCheckins: boolean;
      secretName: string;
    };
  };
  storage: {
    className: string;
    sizeGb: number;
    createStorageClass: boolean;
    reclaimPolicy: "Retain" | "Delete";
  };
  warmPools: {
    private: number;
    shared: number;
    untrusted: number;
  };
  litestream: {
    enabled: boolean;
    bucket: string;
    endpoint: string;
    region: string;
    retentionDays: number;
  };
  models: ResolvedModelsConfig;
  classifier: ResolvedClassifierConfig;
  images: Required<ImageConfig>;
  k3sVersion: string;
  gvisorRelease: string;
}

export interface K8sFleetOptions {
  autoscaler?: {
    enabled: boolean;
    provider: "gcp" | "hetzner" | "none";
    nodesArg?: string;
    secretName?: string;
    networkName?: string;
    firewallName?: string;
    sshKeyName?: string;
  };
  csiProvisioner?: "pd.csi.storage.gke.io" | "csi.hetzner.cloud" | null;
}

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const UNSAFE_BRAND_URL_RE = /(?:javascript:|data:text\/html|data:image\/svg\+xml)/i;
const INTERNAL_BRANDING_PATH_RE = /^\/api\/branding\/[A-Za-z0-9._~/?=&%-]+$/;

export const DEFAULT_BRANDING: ResolvedBrandingConfig = Object.freeze({
  companyName: "OmniSeed",
  assistantName: "OmniSeed",
  tagline: "Private AI Workspace",
  logoUrl: "",
  faviconUrl: "",
  accentColor: "#1e4d3a",
  surfaceColor: "#f8f7f4",
  welcomeHeadline: "",
  welcomeSubtext: "",
  channelGreeting: "",
  supportEmail: "",
});

function validateHexColor(fieldName: string, raw: string): string {
  const value = String(raw ?? "").trim();
  if (!HEX_COLOR_RE.test(value)) {
    throw new Error(`Invalid ${fieldName} "${raw}": must be a strict 6-digit hex color matching ^#[0-9a-fA-F]{6}$.`);
  }
  return value;
}

function validateBrandUrl(fieldName: string, raw: string): string {
  const value = String(raw ?? "").trim();
  if (value === "") return "";
  if (UNSAFE_BRAND_URL_RE.test(value)) {
    throw new Error(
      `Unsafe ${fieldName} "${raw}": javascript:, data:text/html, and data:image/svg+xml URLs are forbidden.`,
    );
  }
  if (INTERNAL_BRANDING_PATH_RE.test(value) && !value.includes("..")) {
    return value;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      `Invalid ${fieldName} "${raw}": must be empty, a /api/branding/... path, or a valid https:// URL.`,
    );
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error(
      `Invalid ${fieldName} "${raw}": external branding URLs must use https:// (got "${parsed.protocol}").`,
    );
  }
  return value;
}

function resolveBrandingConfig(args: OmniSeedFleetArgs): ResolvedBrandingConfig {
  const b = args.branding ?? {};
  const companyName = String(b.companyName ?? "").trim() || DEFAULT_BRANDING.companyName;
  const assistantName =
    String(b.assistantName ?? "").trim() || String(args.assistantName ?? "").trim() || DEFAULT_BRANDING.assistantName;
  const tagline = String(b.tagline ?? "").trim() || DEFAULT_BRANDING.tagline;
  const logoUrl = validateBrandUrl("branding.logoUrl", b.logoUrl ?? DEFAULT_BRANDING.logoUrl);
  const faviconUrl = validateBrandUrl("branding.faviconUrl", b.faviconUrl ?? DEFAULT_BRANDING.faviconUrl);
  const accentColor = validateHexColor(
    "branding.accentColor",
    b.accentColor !== undefined ? b.accentColor : DEFAULT_BRANDING.accentColor,
  );
  const surfaceColor = validateHexColor(
    "branding.surfaceColor",
    b.surfaceColor !== undefined ? b.surfaceColor : DEFAULT_BRANDING.surfaceColor,
  );

  return {
    companyName,
    assistantName,
    tagline,
    logoUrl,
    faviconUrl,
    accentColor,
    surfaceColor,
    welcomeHeadline: String(b.welcomeHeadline ?? "").trim(),
    welcomeSubtext: String(b.welcomeSubtext ?? "").trim(),
    channelGreeting: String(b.channelGreeting ?? "").trim(),
    supportEmail: String(b.supportEmail ?? "").trim(),
  };
}

function validateClassifierUrl(raw: string): string {
  const value = String(raw ?? "").trim();
  if (value === "") return "";
  if (/\s/.test(value)) {
    throw new Error(`Invalid classifier.url "${raw}": URL must not contain whitespace.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      `Invalid classifier.url "${raw}": must be empty or a valid http:// or https:// URL.`,
    );
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(
      `Invalid classifier.url "${raw}": must use http:// or https:// (got "${parsed.protocol}").`,
    );
  }
  return value;
}

function resolveModelsConfig(args: OmniSeedFleetArgs): ResolvedModelsConfig {
  const m = args.models ?? {};
  return {
    defaultModel: String(m.defaultModel ?? "").trim(),
    reviewModel: String(m.reviewModel ?? "").trim(),
    contractReviewModel: String(m.contractReviewModel ?? "").trim(),
    contractReviewEnabled: m.contractReviewEnabled ?? true,
  };
}

function resolveClassifierConfig(args: OmniSeedFleetArgs): ResolvedClassifierConfig {
  const c = args.classifier ?? {};
  const url = validateClassifierUrl(c.url ?? "");
  const apiRaw = String(c.api ?? "").trim();
  if (apiRaw !== "" && apiRaw !== "systemone" && apiRaw !== "openai") {
    throw new Error(
      `Invalid classifier.api "${apiRaw}": expected "", "systemone", or "openai".`,
    );
  }
  const api = apiRaw as ClassifierApi;
  const model = String(c.model ?? "").trim();
  const contractSelect = String(c.contractSelect ?? "").trim();
  if (contractSelect !== "" && !["ollaya", "heuristic"].includes(contractSelect)) {
    throw new Error(
      `Invalid classifier.contractSelect "${contractSelect}": expected "", "ollaya", or "heuristic".`,
    );
  }
  const toolSelect = Boolean(c.toolSelect);
  return { url, api, model, contractSelect, toolSelect };
}

export const DEFAULT_IMAGES: Required<ImageConfig> = Object.freeze({
  gateway: "ghcr.io/mikeajijola/omos-gateway:latest",
  telegramBot: "ghcr.io/mikeajijola/omos-telegram-bot:latest",
  whatsappBot: "ghcr.io/mikeajijola/omos-whatsapp-bot:latest",
  vaultBroker: "ghcr.io/mikeajijola/omos-vault-broker:latest",
  sandboxWorker: "ghcr.io/mikeajijola/omos-sandbox-worker:latest",
  neo: "ghcr.io/browseros-ai/neo:latest",
  caddy: "caddy:2-alpine",
  litestream: "litestream/litestream:0.3",
  autoscaler: "registry.k8s.io/autoscaling/cluster-autoscaler:v1.31.1",
});

export function sanitizeFleetPrefix(name: string): string {
  const clean = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  if (!clean || !/^[a-z]/.test(clean)) {
    throw new Error(`Invalid fleet name "${name}": must start with a letter and contain DNS-safe characters.`);
  }
  return clean;
}

export function resolveFleetConfig(name: string, args: OmniSeedFleetArgs): ResolvedFleetConfig {
  const fleetName = sanitizeFleetPrefix(name);

  if (!["gcp", "hetzner", "kubernetes"].includes(args.cloud)) {
    throw new Error(`Unsupported cloud "${String(args.cloud)}": expected "gcp", "hetzner", or "kubernetes".`);
  }

  const publicHost = String(args.publicHost || "").trim().toLowerCase();
  if (!HOSTNAME_RE.test(publicHost) || publicHost.includes("/") || publicHost.startsWith("admin.")) {
    throw new Error(
      `Invalid publicHost "${args.publicHost}": must be a valid DNS hostname without a path and must not start with "admin.".`,
    );
  }

  const adminHost = String(args.adminHost || `admin.${publicHost}`).trim().toLowerCase();
  if (!HOSTNAME_RE.test(adminHost) || adminHost.includes("/") || adminHost === publicHost) {
    throw new Error(
      `Invalid adminHost "${adminHost}": must be a valid DNS hostname strictly distinct from publicHost ("${publicHost}").`,
    );
  }

  const namespaceSystem = args.namespaceSystem || "omos-system";
  const namespaceSandboxes = args.namespaceSandboxes || "omos-sandboxes";
  if (!K8S_NAME_RE.test(namespaceSystem) || !K8S_NAME_RE.test(namespaceSandboxes) || namespaceSystem === namespaceSandboxes) {
    throw new Error("namespaceSystem and namespaceSandboxes must be valid, distinct RFC 1123 Kubernetes names.");
  }

  const minWorkers = args.autoscaling?.minWorkers ?? 0;
  const maxWorkers = args.autoscaling?.maxWorkers ?? 10;
  if (!Number.isInteger(minWorkers) || minWorkers < 0 || minWorkers > 100) {
    throw new Error(`Invalid autoscaling.minWorkers (${minWorkers}): must be an integer between 0 and 100.`);
  }
  if (!Number.isInteger(maxWorkers) || maxWorkers < minWorkers || maxWorkers > 200) {
    throw new Error(
      `Invalid autoscaling.maxWorkers (${maxWorkers}): must be an integer >= minWorkers (${minWorkers}) and <= 200.`,
    );
  }

  const idleSleepMinutes = args.autoscaling?.idleSleepMinutes ?? 15;
  if (!Number.isInteger(idleSleepMinutes) || idleSleepMinutes < 1 || idleSleepMinutes > 1440) {
    throw new Error(`Invalid autoscaling.idleSleepMinutes (${idleSleepMinutes}): must be between 1 and 1440.`);
  }

  const threshold = args.autoscaling?.scaleDownUtilizationThreshold ?? 0.5;
  if (typeof threshold !== "number" || threshold <= 0 || threshold > 1) {
    throw new Error("autoscaling.scaleDownUtilizationThreshold must be within (0, 1].");
  }

  const telegramGroupTrustMode = args.channels?.telegram?.groupTrustMode ?? "owner_only";
  if (!["owner_only", "shared", "guest"].includes(telegramGroupTrustMode)) {
    throw new Error(
      `Invalid channels.telegram.groupTrustMode "${String(telegramGroupTrustMode)}": expected "owner_only", "shared", or "guest".`,
    );
  }

  const telegramBotUsername = String(args.channels?.telegram?.botUsername ?? "")
    .trim()
    .replace(/^@+/, "");
  if (telegramBotUsername !== "" && !/^[A-Za-z0-9_]+$/.test(telegramBotUsername)) {
    throw new Error(
      `Invalid channels.telegram.botUsername "${String(args.channels?.telegram?.botUsername)}": expected letters, digits, and underscores only.`,
    );
  }

  const whatsappProvider = args.channels?.whatsapp?.provider ?? "vonage";
  if (!["vonage", "meta", "twilio"].includes(whatsappProvider)) {
    throw new Error(
      `Invalid channels.whatsapp.provider "${String(whatsappProvider)}": expected "vonage", "meta", or "twilio".`,
    );
  }

  const explicitWhatsappDisplayNumber = String(args.channels?.whatsapp?.displayNumber ?? "").trim();
  const fallbackWhatsappDisplayNumber =
    whatsappProvider === "vonage"
      ? String(args.channels?.whatsapp?.vonage?.whatsappNumber ?? "").trim()
      : whatsappProvider === "twilio"
        ? String(args.channels?.whatsapp?.twilio?.whatsappFrom ?? "").trim()
        : "";
  const whatsappDisplayNumber = explicitWhatsappDisplayNumber || fallbackWhatsappDisplayNumber;
  const whatsappWebhookUrl = `https://${publicHost}/webhook/whatsapp/${whatsappProvider}`;

  const sizeGb = args.storage?.sizeGb ?? 10;
  if (!Number.isInteger(sizeGb) || sizeGb < 5 || sizeGb > 500) {
    throw new Error(`Invalid storage.sizeGb (${sizeGb}): must be an integer between 5 and 500.`);
  }

  const defaultStorageClass =
    args.cloud === "gcp"
      ? "omos-gcp-pd-balanced"
      : args.cloud === "hetzner"
        ? "omos-hetzner-volumes"
        : "standard";

  const defaultMachineType = args.cloud === "hetzner" ? "cpx41" : "e2-standard-4";
  const region = args.region || (args.cloud === "hetzner" ? "eu-central" : "europe-west2");
  const zone = args.zone || `${region}-a`;
  const location = args.location || "fsn1";
  const projectId = args.projectId || `${fleetName}-project`;
  const branding = resolveBrandingConfig(args);
  const models = resolveModelsConfig(args);
  const classifier = resolveClassifierConfig(args);

  return {
    name: fleetName,
    cloud: args.cloud,
    projectId,
    region,
    zone,
    location,
    networkZone: args.networkZone || "eu-central",
    publicHost,
    adminHost,
    assistantName: branding.assistantName,
    branding,
    namespaceSystem,
    namespaceSandboxes,
    vaultBackend: args.vaultBackend || "local-envelope",
    sandboxRuntime: args.sandboxRuntime || "gvisor",
    adminAllowedCidrs: args.adminAllowedCidrs ? [...args.adminAllowedCidrs] : [],
    sshAllowedCidrs: args.sshAllowedCidrs ? [...args.sshAllowedCidrs] : [],
    sshKeyNames: args.sshKeyNames ? [...args.sshKeyNames] : [],
    autoscaling: {
      minWorkers,
      maxWorkers,
      machineType: args.autoscaling?.machineType || defaultMachineType,
      controlPlaneMachineType: args.autoscaling?.controlPlaneMachineType || defaultMachineType,
      idleSleepMinutes,
      scaleDownUnneededTime: args.autoscaling?.scaleDownUnneededTime || "10m",
      scaleDownUtilizationThreshold: threshold,
      spot: Boolean(args.autoscaling?.spot),
      migScope: args.autoscaling?.migScope || "zonal",
    },
    channels: {
      telegram: {
        enabled: args.channels?.telegram?.enabled ?? true,
        botUsername: telegramBotUsername,
        groupTrustMode: telegramGroupTrustMode,
        proactiveCheckins: args.channels?.telegram?.proactiveCheckins ?? true,
        secretName: args.channels?.telegram?.secretName || "omos-telegram-secret",
      },
      whatsapp: {
        enabled: args.channels?.whatsapp?.enabled ?? true,
        provider: whatsappProvider,
        displayNumber: whatsappDisplayNumber,
        webhookUrl: whatsappWebhookUrl,
        proactiveCheckins: args.channels?.whatsapp?.proactiveCheckins ?? true,
        secretName: args.channels?.whatsapp?.secretName || "omos-whatsapp-secret",
      },
    },
    storage: {
      className: args.storage?.className || defaultStorageClass,
      sizeGb,
      createStorageClass: args.storage?.createStorageClass ?? args.cloud !== "kubernetes",
      reclaimPolicy: args.storage?.reclaimPolicy || "Retain",
    },
    warmPools: {
      private: args.warmPools?.private ?? 2,
      shared: args.warmPools?.shared ?? 2,
      untrusted: args.warmPools?.untrusted ?? 2,
    },
    litestream: {
      enabled: args.litestream?.enabled ?? args.cloud === "gcp",
      bucket: args.litestream?.bucket || `${projectId}-${fleetName}-litestream`,
      endpoint: args.litestream?.endpoint || (args.cloud === "gcp" ? "https://storage.googleapis.com" : ""),
      region: args.litestream?.region || region,
      retentionDays: args.litestream?.retentionDays ?? 30,
    },
    models,
    classifier,
    images: {
      ...DEFAULT_IMAGES,
      ...(args.images || {}),
    },
    k3sVersion: args.k3sVersion || "",
    gvisorRelease: args.gvisorRelease || "latest",
  };
}

export function renderCaddyfile(config: ResolvedFleetConfig): string {
  const adminCidrLines =
    config.adminAllowedCidrs.length > 0
      ? [
          ``,
          `\t@blocked not remote_ip ${config.adminAllowedCidrs.join(" ")}`,
          `\trespond @blocked "Forbidden" 403`,
        ]
      : [];

  const acmeEmailLines = config.branding.supportEmail
    ? [`\temail ${config.branding.supportEmail}`]
    : [];

  return (
    [
      `{`,
      ...acmeEmailLines,
      `\tlog default {`,
      `\t\texclude http.handlers.reverse_proxy`,
      `\t}`,
      `\tlog reverse_proxy {`,
      `\t\toutput stderr`,
      `\t\tinclude http.handlers.reverse_proxy`,
      `\t\tlevel ERROR`,
      `\t}`,
      `}`,
      ``,
      `{$PUBLIC_HOST} {`,
      `\tencode zstd gzip`,
      `\theader Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
      `\tredir /neo /neo/ permanent`,
      ``,
      `\trequest_header -X-Omos-Actor-Id`,
      `\trequest_header -X-Omos-Actor-Name`,
      `\trequest_header -X-Omos-Actor-Role`,
      ``,
      `\t# Strict 3-origin separation: never serve /admin on the employee host.`,
      `\thandle /admin* {`,
      `\t\trespond "Not Found" 404`,
      `\t}`,
      ``,
      `\thandle /auth/* {`,
      `\t\treverse_proxy telegram-bot:8090`,
      `\t}`,
      ``,
      `\thandle /api/* {`,
      `\t\t@public_branding {`,
      `\t\t\tmethod GET HEAD`,
      `\t\t\tpath /api/branding /api/branding/logo`,
      `\t\t}`,
      `\t\thandle @public_branding {`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\t@api_sse_bearer {`,
      `\t\t\theader_regexp Authorization (?i)^Bearer\\s+\\S+`,
      `\t\t\tpath /api/host/events /api/chat`,
      `\t\t}`,
      `\t\thandle @api_sse_bearer {`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\tflush_interval -1`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\t@api_bearer {`,
      `\t\t\theader_regexp Authorization (?i)^Bearer\\s+\\S+`,
      `\t\t}`,
      `\t\thandle @api_bearer {`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\t@api_sse {`,
      `\t\t\tpath /api/host/events /api/chat`,
      `\t\t}`,
      `\t\thandle @api_sse {`,
      `\t\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\t\turi /auth-check`,
      `\t\t\t\tcopy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role`,
      `\t\t\t}`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\tflush_interval -1`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\thandle {`,
      `\t\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\t\turi /auth-check`,
      `\t\t\t\tcopy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role`,
      `\t\t\t}`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t}`,
      ``,
      `\thandle /vault/card/* {`,
      `\t\treverse_proxy vault-broker:3230`,
      `\t}`,
      ``,
      `\thandle /v1/sms/webhook {`,
      `\t\treverse_proxy vault-broker:3230`,
      `\t}`,
      ``,
      `\thandle /webhook/whatsapp* {`,
      `\t\treverse_proxy whatsapp-bot:3250`,
      `\t}`,
      ``,
      `\thandle /v1/* {`,
      `\t\trespond "Not Found" 404`,
      `\t}`,
      ``,
      `\thandle {`,
      `\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\turi /auth-check`,
      `\t\t\tcopy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role`,
      `\t\t}`,
      `\t\treverse_proxy gateway:3220 {`,
      `\t\t\ttransport http {`,
      `\t\t\t\tkeepalive 60s`,
      `\t\t\t}`,
      `\t\t}`,
      `\t}`,
      `}`,
      ``,
      `{$ADMIN_HOST} {`,
      `\tencode zstd gzip`,
      `\theader Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
      ``,
      `\trequest_header -X-Omos-Actor-Id`,
      `\trequest_header -X-Omos-Actor-Name`,
      `\trequest_header -X-Omos-Actor-Role`,
      ...adminCidrLines,
      ``,
      `\thandle /auth/* {`,
      `\t\treverse_proxy telegram-bot:8090`,
      `\t}`,
      ``,
      `\thandle /api/* {`,
      `\t\t@admin_public_branding {`,
      `\t\t\tmethod GET HEAD`,
      `\t\t\tpath /api/branding /api/branding/logo`,
      `\t\t}`,
      `\t\thandle @admin_public_branding {`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\t@admin_api_sse {`,
      `\t\t\tpath /api/host/events /api/chat`,
      `\t\t}`,
      `\t\thandle @admin_api_sse {`,
      `\t\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\t\turi /auth-check`,
      `\t\t\t}`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\tflush_interval -1`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t\thandle {`,
      `\t\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\t\turi /auth-check`,
      `\t\t\t}`,
      `\t\t\treverse_proxy gateway:3220 {`,
      `\t\t\t\ttransport http {`,
      `\t\t\t\t\tkeepalive 60s`,
      `\t\t\t\t}`,
      `\t\t\t}`,
      `\t\t}`,
      `\t}`,
      ``,
      `\thandle {`,
      `\t\tforward_auth telegram-bot:8090 {`,
      `\t\t\turi /auth-check`,
      `\t\t}`,
      `\t\treverse_proxy gateway:3220 {`,
      `\t\t\ttransport http {`,
      `\t\t\t\tkeepalive 60s`,
      `\t\t\t}`,
      `\t\t}`,
      `\t}`,
      `}`,
    ].join("\n") + "\n"
  );
}

export function renderWorkerCloudInit(opts: {
  k3sUrlExpr: string;
  k3sTokenExpr: string;
  k3sVersion?: string;
  gvisorRelease?: string;
}): string {
  return [
    `#!/usr/bin/env bash`,
    `set -euo pipefail`,
    `export K3S_URL="${opts.k3sUrlExpr}"`,
    `export K3S_TOKEN="${opts.k3sTokenExpr}"`,
    `export K3S_VERSION="${opts.k3sVersion || ""}"`,
    `export GVISOR_RELEASE="${opts.gvisorRelease || "latest"}"`,
    `export AUTO_DETECT_PROVIDER_ID="1"`,
    `# Installs gVisor (runsc + containerd-shim-runsc-v1), configures containerd v3 10-gvisor.toml,`,
    `# and joins k3s-agent with labels omos.io/workload=sandbox-browser and omos.io/node-pool=sandboxes.`,
    `mkdir -p /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d`,
    `cat > /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d/10-gvisor.toml <<'EOF'`,
    `[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]`,
    `  runtime_type = "io.containerd.runsc.v1"`,
    `EOF`,
    `export K3S_NODE_NAME="\${K3S_NODE_NAME:-\$(hostname -s)}"`,
    `curl -sfL https://get.k3s.io | K3S_NODE_NAME="$K3S_NODE_NAME" INSTALL_K3S_EXEC="agent --node-label=omos.io/workload=sandbox-browser --node-label=omos.io/node-pool=sandboxes" sh -`,
  ].join("\n");
}

function normalizeAllowedUserIds(raw: string[] | string | undefined): string {
  if (Array.isArray(raw)) {
    return raw
      .flatMap((entry) => String(entry ?? "").split(","))
      .map((entry) => entry.trim())
      .filter(Boolean)
      .join(",");
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .join(",");
  }
  return "";
}

export function buildK8sFleetResources(
  name: string,
  args: OmniSeedFleetArgs,
  options: K8sFleetOptions = {},
): SynthesizedResource[] {
  const cfg = resolveFleetConfig(name, args);
  const nsSys = cfg.namespaceSystem;
  const nsSbx = cfg.namespaceSandboxes;
  const resources: SynthesizedResource[] = [];

  const pushK8s = (
    type: string,
    resName: string,
    apiVersion: string,
    kind: string,
    properties: Record<string, unknown>,
    namespace?: string,
    dependsOn?: string[],
  ) => {
    resources.push({
      type,
      name: `${cfg.name}-${resName}`,
      provider: "kubernetes",
      apiVersion,
      kind,
      namespace,
      properties,
      dependsOn,
    });
  };

  // 1. Namespaces
  pushK8s("kubernetes:core/v1:Namespace", "ns-system", "v1", "Namespace", {
    metadata: {
      name: nsSys,
      labels: {
        "app.kubernetes.io/part-of": "omos",
        "kubernetes.io/metadata.name": nsSys,
        "omos.io/plane": "control-plane",
        "pod-security.kubernetes.io/enforce": "privileged",
        "pod-security.kubernetes.io/audit": "baseline",
        "pod-security.kubernetes.io/warn": "baseline",
      },
    },
  });

  pushK8s("kubernetes:core/v1:Namespace", "ns-sandboxes", "v1", "Namespace", {
    metadata: {
      name: nsSbx,
      labels: {
        "app.kubernetes.io/part-of": "omos",
        "kubernetes.io/metadata.name": nsSbx,
        "omos.io/plane": "sandbox",
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/enforce-version": "latest",
        "pod-security.kubernetes.io/audit": "restricted",
        "pod-security.kubernetes.io/warn": "restricted",
      },
    },
  });

  // 2. PriorityClasses
  pushK8s("kubernetes:scheduling.k8s.io/v1:PriorityClass", "pc-control-plane", "scheduling.k8s.io/v1", "PriorityClass", {
    metadata: { name: "omos-control-plane-critical" },
    value: 1000000,
    globalDefault: false,
    preemptionPolicy: "PreemptLowerPriority",
    description: "Guarantees Control Plane pods can never be starved by queued sandbox pods.",
  });

  pushK8s("kubernetes:scheduling.k8s.io/v1:PriorityClass", "pc-sandbox", "scheduling.k8s.io/v1", "PriorityClass", {
    metadata: { name: "omos-sandbox-workload" },
    value: 100000,
    globalDefault: false,
    preemptionPolicy: "PreemptLowerPriority",
    description: "Priority tier for per-actor Agent Sandbox workloads, strictly below Control Plane pods.",
  });

  // 3. Portable CSI StorageClass (WaitForFirstConsumer + allowVolumeExpansion + Retain)
  const csiProvisioner =
    options.csiProvisioner !== undefined
      ? options.csiProvisioner
      : cfg.cloud === "gcp"
        ? "pd.csi.storage.gke.io"
        : cfg.cloud === "hetzner"
          ? "csi.hetzner.cloud"
          : null;

  if (cfg.storage.createStorageClass && csiProvisioner) {
    pushK8s(
      "kubernetes:storage.k8s.io/v1:StorageClass",
      "storage-class",
      "storage.k8s.io/v1",
      "StorageClass",
      {
        metadata: {
          name: cfg.storage.className,
          labels: {
            "app.kubernetes.io/part-of": "omos",
            "app.kubernetes.io/component": "storage",
          },
        },
        provisioner: csiProvisioner,
        volumeBindingMode: "WaitForFirstConsumer",
        allowVolumeExpansion: true,
        reclaimPolicy: cfg.storage.reclaimPolicy,
        parameters:
          csiProvisioner === "pd.csi.storage.gke.io"
            ? { type: "pd-balanced", "replication-type": "none" }
            : { fsType: "ext4" },
      },
    );
  }

  // 4. Secret contracts (never embed plaintext secret values in non-secret ConfigMaps or outputs)
  pushK8s(
    "kubernetes:core/v1:Secret",
    "secret-gateway",
    "v1",
    "Secret",
    {
      metadata: { name: "omos-gateway-secret", namespace: nsSys },
      type: "Opaque",
      stringData: {
        PUBLIC_HOST: cfg.publicHost,
        ADMIN_HOST: cfg.adminHost,
        OMOS_ASSISTANT_NAME: cfg.assistantName,
        OMOS_GATEWAY_TOKEN: "${PULUMI_SECRET:OMOS_GATEWAY_TOKEN}",
      },
    },
    nsSys,
  );

  if (cfg.channels.telegram.enabled) {
    const tgArgs = args.channels?.telegram;
    pushK8s(
      "kubernetes:core/v1:Secret",
      "secret-telegram",
      "v1",
      "Secret",
      {
        metadata: { name: cfg.channels.telegram.secretName, namespace: nsSys },
        type: "Opaque",
        stringData: {
          TELEGRAM_BOT_TOKEN:
            tgArgs?.botToken !== undefined && tgArgs.botToken !== ""
              ? tgArgs.botToken
              : "${PULUMI_SECRET:TELEGRAM_BOT_TOKEN}",
          TELEGRAM_ALLOWED_USER_ID: normalizeAllowedUserIds(tgArgs?.allowedUserIds),
        },
      },
      nsSys,
    );
  }

  if (cfg.channels.whatsapp.enabled) {
    const waArgs = args.channels?.whatsapp;
    let waStringData: Record<string, string>;
    if (cfg.channels.whatsapp.provider === "vonage") {
      const v = waArgs?.vonage;
      waStringData = {
        WHATSAPP_PROVIDER: "vonage",
        VONAGE_API_KEY: v?.apiKey !== undefined && v.apiKey !== "" ? v.apiKey : "${PULUMI_SECRET:VONAGE_API_KEY}",
        VONAGE_API_SECRET:
          v?.apiSecret !== undefined && v.apiSecret !== "" ? v.apiSecret : "${PULUMI_SECRET:VONAGE_API_SECRET}",
        VONAGE_APPLICATION_ID:
          v?.applicationId !== undefined && v.applicationId !== ""
            ? v.applicationId
            : "${PULUMI_SECRET:VONAGE_APPLICATION_ID}",
        VONAGE_PRIVATE_KEY:
          v?.privateKey !== undefined && v.privateKey !== "" ? v.privateKey : "${PULUMI_SECRET:VONAGE_PRIVATE_KEY}",
        VONAGE_WHATSAPP_NUMBER: String(v?.whatsappNumber ?? "").trim(),
        VONAGE_SANDBOX: v?.sandbox ? "1" : "0",
        VONAGE_SIGNATURE_SECRET:
          v?.signatureSecret !== undefined && v.signatureSecret !== ""
            ? v.signatureSecret
            : "${PULUMI_SECRET:VONAGE_SIGNATURE_SECRET}",
      };
    } else if (cfg.channels.whatsapp.provider === "meta") {
      const m = waArgs?.meta;
      waStringData = {
        WHATSAPP_PROVIDER: "meta",
        META_WHATSAPP_TOKEN:
          m?.accessToken !== undefined && m.accessToken !== ""
            ? m.accessToken
            : "${PULUMI_SECRET:META_WHATSAPP_TOKEN}",
        META_PHONE_NUMBER_ID:
          m?.phoneNumberId !== undefined && m.phoneNumberId !== ""
            ? m.phoneNumberId
            : "${PULUMI_SECRET:META_PHONE_NUMBER_ID}",
        META_VERIFY_TOKEN:
          m?.verifyToken !== undefined && m.verifyToken !== ""
            ? m.verifyToken
            : "${PULUMI_SECRET:META_VERIFY_TOKEN}",
        META_APP_SECRET:
          m?.appSecret !== undefined && m.appSecret !== "" ? m.appSecret : "${PULUMI_SECRET:META_APP_SECRET}",
      };
    } else {
      const t = waArgs?.twilio;
      waStringData = {
        WHATSAPP_PROVIDER: "twilio",
        TWILIO_ACCOUNT_SID:
          t?.accountSid !== undefined && t.accountSid !== ""
            ? t.accountSid
            : "${PULUMI_SECRET:TWILIO_ACCOUNT_SID}",
        TWILIO_AUTH_TOKEN:
          t?.authToken !== undefined && t.authToken !== "" ? t.authToken : "${PULUMI_SECRET:TWILIO_AUTH_TOKEN}",
        TWILIO_WHATSAPP_FROM: String(t?.whatsappFrom ?? "").trim(),
      };
    }

    pushK8s(
      "kubernetes:core/v1:Secret",
      "secret-whatsapp",
      "v1",
      "Secret",
      {
        metadata: { name: cfg.channels.whatsapp.secretName, namespace: nsSys },
        type: "Opaque",
        stringData: waStringData,
      },
      nsSys,
    );
  }

  // 5. Least-privilege RBAC for gateway sandbox dispatcher
  pushK8s(
    "kubernetes:core/v1:ServiceAccount",
    "sa-gateway",
    "v1",
    "ServiceAccount",
    {
      metadata: { name: "omos-gateway", namespace: nsSys },
      automountServiceAccountToken: true,
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:rbac.authorization.k8s.io/v1:Role",
    "role-gateway-sandbox-manager",
    "rbac.authorization.k8s.io/v1",
    "Role",
    {
      metadata: { name: "omos-gateway-sandbox-manager", namespace: nsSbx },
      rules: [
        { apiGroups: ["extensions.agents.x-k8s.io"], resources: ["sandboxclaims"], verbs: ["get", "list", "watch", "create", "patch", "delete"] },
        { apiGroups: ["agents.x-k8s.io"], resources: ["sandboxes"], verbs: ["get", "list", "watch", "create", "patch", "delete"] },
        { apiGroups: ["apps"], resources: ["statefulsets", "statefulsets/scale"], verbs: ["get", "list", "watch", "create", "patch", "delete"] },
        { apiGroups: [""], resources: ["pods", "persistentvolumeclaims", "services"], verbs: ["get", "list", "watch", "create", "patch", "delete"] },
        { apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["get", "list", "watch", "create", "patch", "delete"] },
      ],
    },
    nsSbx,
  );

  pushK8s(
    "kubernetes:rbac.authorization.k8s.io/v1:RoleBinding",
    "rb-gateway-sandbox-manager",
    "rbac.authorization.k8s.io/v1",
    "RoleBinding",
    {
      metadata: { name: "omos-gateway-sandbox-manager", namespace: nsSbx },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "Role",
        name: "omos-gateway-sandbox-manager",
      },
      subjects: [{ kind: "ServiceAccount", name: "omos-gateway", namespace: nsSys }],
    },
    nsSbx,
  );

  // 6. ConfigMaps (Branding defaults, Channel integrations, Caddy 3-origin & Litestream 1s WAL)
  pushK8s(
    "kubernetes:core/v1:ConfigMap",
    "cm-branding-defaults",
    "v1",
    "ConfigMap",
    {
      metadata: {
        name: "omos-branding-defaults",
        namespace: nsSys,
        labels: {
          "app.kubernetes.io/name": "branding",
          "app.kubernetes.io/part-of": "omos",
          "app.kubernetes.io/component": "control-plane",
        },
      },
      data: {
        OMOS_COMPANY_NAME: cfg.branding.companyName,
        OMOS_ASSISTANT_NAME: cfg.branding.assistantName,
        OMOS_BRAND_TAGLINE: cfg.branding.tagline,
        OMOS_BRAND_LOGO_URL: cfg.branding.logoUrl,
        OMOS_BRAND_FAVICON_URL: cfg.branding.faviconUrl,
        OMOS_BRAND_ACCENT: cfg.branding.accentColor,
        OMOS_BRAND_SURFACE: cfg.branding.surfaceColor,
        OMOS_BRAND_WELCOME_HEADLINE: cfg.branding.welcomeHeadline,
        OMOS_BRAND_WELCOME_SUBTEXT: cfg.branding.welcomeSubtext,
        OMOS_BRAND_CHANNEL_GREETING: cfg.branding.channelGreeting,
        OMOS_BRAND_SUPPORT_EMAIL: cfg.branding.supportEmail,
      },
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:core/v1:ConfigMap",
    "cm-channels-config",
    "v1",
    "ConfigMap",
    {
      metadata: {
        name: "omos-channels-config",
        namespace: nsSys,
        labels: {
          "app.kubernetes.io/name": "channels",
          "app.kubernetes.io/part-of": "omos",
          "app.kubernetes.io/component": "control-plane",
        },
      },
      data: {
        OMOS_TELEGRAM_ENABLED: cfg.channels.telegram.enabled ? "1" : "0",
        OMOS_TELEGRAM_BOT_USERNAME: cfg.channels.telegram.botUsername,
        OMOS_TELEGRAM_GROUP_TRUST_MODE: cfg.channels.telegram.groupTrustMode,
        OMOS_TELEGRAM_PROACTIVE_CHECKINS: cfg.channels.telegram.proactiveCheckins ? "1" : "0",
        OMOS_WHATSAPP_ENABLED: cfg.channels.whatsapp.enabled ? "1" : "0",
        OMOS_WHATSAPP_PROVIDER: cfg.channels.whatsapp.provider,
        OMOS_WHATSAPP_DISPLAY_NUMBER: cfg.channels.whatsapp.displayNumber,
        OMOS_WHATSAPP_WEBHOOK_URL: cfg.channels.whatsapp.webhookUrl,
        OMOS_WHATSAPP_PROACTIVE_CHECKINS: cfg.channels.whatsapp.proactiveCheckins ? "1" : "0",
      },
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:core/v1:ConfigMap",
    "cm-caddy",
    "v1",
    "ConfigMap",
    {
      metadata: { name: "caddy-config", namespace: nsSys },
      data: {
        Caddyfile: renderCaddyfile(cfg),
      },
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:core/v1:ConfigMap",
    "cm-litestream",
    "v1",
    "ConfigMap",
    {
      metadata: { name: "litestream-config", namespace: nsSys },
      data: {
        "litestream.yml":
          [
            "dbs:",
            "  - path: /data/omos-home/.fx/instances/company.fossil",
            "    meta-path: /tmp/litestream-meta/company",
            "    replicas:",
            "      - type: s3",
            "        bucket: ${LITESTREAM_S3_BUCKET}",
            "        path: omos/instances/company.fossil",
            "        endpoint: ${LITESTREAM_S3_ENDPOINT}",
            "        region: ${LITESTREAM_S3_REGION}",
            "        force-path-style: true",
            "        sync-interval: 5s",
            "        retention: 168h",
            "        snapshot-interval: 6h",
            "  - path: /data/omos-home/.fx/instances/personal.fossil",
            "    meta-path: /tmp/litestream-meta/personal",
            "    replicas:",
            "      - type: s3",
            "        bucket: ${LITESTREAM_S3_BUCKET}",
            "        path: omos/instances/personal.fossil",
            "        endpoint: ${LITESTREAM_S3_ENDPOINT}",
            "        region: ${LITESTREAM_S3_REGION}",
            "        force-path-style: true",
            "        sync-interval: 5s",
            "        retention: 168h",
            "        snapshot-interval: 6h",
          ].join("\n") + "\n",
      },
    },
    nsSys,
  );

  // 7. Control Plane workloads
  const modelsEnv: Array<{ name: string; value: string }> = [
    {
      name: "OMOS_TRUNK_CONTRACT_REVIEW",
      value: cfg.models.contractReviewEnabled ? "1" : "0",
    },
  ];
  if (cfg.models.defaultModel) {
    modelsEnv.push({ name: "OMOS_MODEL", value: cfg.models.defaultModel });
  }
  if (cfg.models.reviewModel) {
    modelsEnv.push({ name: "OMOS_REVIEW_MODEL", value: cfg.models.reviewModel });
  }
  if (cfg.models.contractReviewModel) {
    modelsEnv.push({ name: "OMOS_CONTRACT_REVIEW_MODEL", value: cfg.models.contractReviewModel });
  }

  const classifierEnv: Array<{ name: string; value: string }> = [];
  if (cfg.classifier.url) {
    classifierEnv.push({ name: "OMOS_CLASSIFIER_URL", value: cfg.classifier.url });
  }
  if (cfg.classifier.api) {
    classifierEnv.push({ name: "OMOS_CLASSIFIER_API", value: cfg.classifier.api });
  }
  if (cfg.classifier.model) {
    classifierEnv.push({ name: "OMOS_CLASSIFIER_MODEL", value: cfg.classifier.model });
  }
  if (cfg.classifier.contractSelect) {
    classifierEnv.push({ name: "OMOS_CONTRACT_SELECT", value: cfg.classifier.contractSelect });
  }
  if (cfg.classifier.toolSelect) {
    classifierEnv.push({ name: "OMOS_TOOL_SELECT", value: "1" });
  }

  const litestreamRestoreScript = [
    "mkdir -p /data/workspace/omos /data/omos-home/.fx/instances /tmp/litestream-meta",
    'if [ -n "${LITESTREAM_S3_BUCKET:-}" ]; then',
    "  litestream restore -config /etc/litestream/litestream.yml -if-replica-exists -if-db-not-exists /data/omos-home/.fx/instances/company.fossil",
    "  litestream restore -config /etc/litestream/litestream.yml -if-replica-exists -if-db-not-exists /data/omos-home/.fx/instances/personal.fossil",
    "else",
    '  echo "LITESTREAM_S3_BUCKET not set; skipping automatic restore."',
    "fi",
    "chmod g-s /data/omos-home/.fx 2>/dev/null || true",
    "chmod 0700 /data/omos-home/.fx 2>/dev/null || true",
    "chmod g-s /data/omos-home/.fx/instances 2>/dev/null || true",
    "chmod 0700 /data/omos-home/.fx/instances 2>/dev/null || true",
    "[ -f /data/omos-home/.fx/settings.json ] && chmod 0600 /data/omos-home/.fx/settings.json 2>/dev/null || true",
    "[ -f /data/omos-home/.fx/settings.lock ] && chmod 0600 /data/omos-home/.fx/settings.lock 2>/dev/null || true",
    "for fx_root in /data/omos-home/.fx /data/omos-home/actors/*/.fx; do",
    '  if [ -d "$fx_root" ]; then',
    '    parent_dir="$(dirname "$fx_root")"',
    '    if [ "$parent_dir" != "/data/omos-home" ] && [ -d "$parent_dir" ]; then',
    '      chmod g-s "$parent_dir" 2>/dev/null || true',
    '      chmod 0700 "$parent_dir" 2>/dev/null || true',
    "    fi",
    '    find "$fx_root" -type d -exec chmod g-s {} + 2>/dev/null || true',
    '    find "$fx_root" -type d -exec chmod 0700 {} + 2>/dev/null || true',
    '    find "$fx_root" -type f -exec chmod 0600 {} + 2>/dev/null || true',
    "  fi",
    "done",
  ].join("\n");

  const litestreamSidecarScript = [
    'if [ -z "${LITESTREAM_S3_BUCKET:-}" ]; then',
    '  echo "LITESTREAM_S3_BUCKET not set; Litestream sidecar idle."',
    "  exec sleep infinity",
    "fi",
    "",
    'BASE_CFG="/etc/litestream/litestream.yml"',
    'RUNTIME_CFG="/tmp/litestream-runtime.yml"',
    "mkdir -p /tmp/litestream-meta",
    "",
    "list_actor_dbs() {",
    "  for db in /data/omos-home/actors/*/.fx/instances/personal.fossil; do",
    '    [ -f "$db" ] || continue',
    "    printf '%s\\n' \"$db\"",
    "  done | LC_ALL=C sort",
    "}",
    "",
    "build_cfg() {",
    '  tmp_cfg="${RUNTIME_CFG}.tmp"',
    '  cat "$BASE_CFG" > "$tmp_cfg"',
    "  printf '\\n' >> \"$tmp_cfg\"",
    "  list_actor_dbs | while IFS= read -r db; do",
    '    [ -n "$db" ] || continue',
    '    actor_id="${db#/data/omos-home/actors/}"',
    '    actor_id="${actor_id%%/*}"',
    '    case "$actor_id" in',
    '      ""|*[!A-Za-z0-9._-]*) continue ;;',
    "    esac",
    "    printf '  - path: %s\\n' \"$db\" >> \"$tmp_cfg\"",
    "    printf '    meta-path: /tmp/litestream-meta/actor-%s\\n' \"$actor_id\" >> \"$tmp_cfg\"",
    "    printf '    replicas:\\n' >> \"$tmp_cfg\"",
    "    printf '      - type: s3\\n' >> \"$tmp_cfg\"",
    "    printf '        bucket: ${LITESTREAM_S3_BUCKET}\\n' >> \"$tmp_cfg\"",
    "    printf '        path: omos/actors/%s/personal.fossil\\n' \"$actor_id\" >> \"$tmp_cfg\"",
    "    printf '        endpoint: ${LITESTREAM_S3_ENDPOINT}\\n' >> \"$tmp_cfg\"",
    "    printf '        region: ${LITESTREAM_S3_REGION}\\n' >> \"$tmp_cfg\"",
    "    printf '        force-path-style: true\\n' >> \"$tmp_cfg\"",
    "    printf '        sync-interval: 5s\\n' >> \"$tmp_cfg\"",
    "    printf '        retention: 168h\\n' >> \"$tmp_cfg\"",
    "    printf '        snapshot-interval: 6h\\n' >> \"$tmp_cfg\"",
    "  done",
    '  mv "$tmp_cfg" "$RUNTIME_CFG"',
    "}",
    "",
    'LS_PID=""',
    'SLEEP_PID=""',
    "STOPPING=0",
    "",
    "cleanup() {",
    "  STOPPING=1",
    '  if [ -n "$SLEEP_PID" ]; then',
    '    kill "$SLEEP_PID" 2>/dev/null || true',
    "  fi",
    '  if [ -n "$LS_PID" ]; then',
    '    kill -TERM "$LS_PID" 2>/dev/null || true',
    '    wait "$LS_PID" 2>/dev/null || true',
    "  fi",
    "  exit 0",
    "}",
    "trap cleanup TERM INT",
    "",
    'cur_fp="$(list_actor_dbs)"',
    "build_cfg",
    'litestream replicate -config "$RUNTIME_CFG" &',
    "LS_PID=$!",
    "",
    'while [ "$STOPPING" -eq 0 ]; do',
    "  sleep 30 &",
    "  SLEEP_PID=$!",
    '  wait "$SLEEP_PID" 2>/dev/null || true',
    '  SLEEP_PID=""',
    '  [ "$STOPPING" -eq 0 ] || break',
    '  if ! kill -0 "$LS_PID" 2>/dev/null; then',
    '    wait "$LS_PID" || exit $?',
    "    exit 1",
    "  fi",
    '  next_fp="$(list_actor_dbs)"',
    '  if [ "$next_fp" != "$cur_fp" ]; then',
    '    echo "Detected actor Fossil inventory change; reloading Litestream."',
    '    kill -TERM "$LS_PID" 2>/dev/null || true',
    '    wait "$LS_PID" 2>/dev/null || true',
    '    cur_fp="$next_fp"',
    "    build_cfg",
    '    litestream replicate -config "$RUNTIME_CFG" &',
    "    LS_PID=$!",
    "  fi",
    "done",
  ].join("\n");

  pushK8s(
    "kubernetes:apps/v1:StatefulSet",
    "sts-gateway",
    "apps/v1",
    "StatefulSet",
    {
      metadata: { name: "gateway", namespace: nsSys },
      spec: {
        serviceName: "gateway",
        replicas: 1,
        template: {
          metadata: { labels: { "app.kubernetes.io/name": "gateway", "app.kubernetes.io/part-of": "omos" } },
          spec: {
            priorityClassName: "omos-control-plane-critical",
            serviceAccountName: "omos-gateway",
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
            initContainers: [
              {
                name: "litestream-restore",
                image: cfg.images.litestream,
                command: ["/bin/sh", "-ec"],
                args: [litestreamRestoreScript],
                envFrom: [{ secretRef: { name: "omos-litestream-secret", optional: true } }],
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                volumeMounts: [
                  { name: "omos-workspace", mountPath: "/data/workspace" },
                  { name: "omos-home", mountPath: "/data/omos-home" },
                  { name: "litestream-config", mountPath: "/etc/litestream/litestream.yml", subPath: "litestream.yml", readOnly: true },
                  { name: "tmp", mountPath: "/tmp" },
                ],
              },
            ],
            containers: [
              {
                name: "gateway",
                image: cfg.images.gateway,
                ports: [{ name: "http", containerPort: 3220 }],
                env: [
                  { name: "OMOS_RUNNER_MODE", value: "k8s-sandbox" },
                  { name: "OMOS_SANDBOX_NAMESPACE", value: nsSbx },
                  { name: "OMOS_SURFACES_NAMESPACE", value: nsSbx },
                  { name: "OMOS_SURFACE_STORAGE_CLASS", value: cfg.storage.className },
                  { name: "OMOS_SURFACE_STORAGE_SIZE", value: `${cfg.storage.sizeGb}Gi` },
                  { name: "OMOS_SURFACE_IDLE_TIMEOUT_MINUTES", value: String(cfg.autoscaling.idleSleepMinutes) },
                  { name: "OMOS_BROWSER_ALLOW_LOCAL_FALLBACK", value: "0" },
                  { name: "OMOS_DISABLE_OWNER_WORKSPACE_ACCESS", value: "1" },
                  { name: "OMOS_MAX_ACTOR_STEPS", value: "0" },
                  { name: "OMOS_MAX_AGENT_STEPS", value: "0" },
                  ...modelsEnv,
                  ...classifierEnv,
                  { name: "OMOS_ADMIN_HOST", value: cfg.adminHost },
                  { name: "OMOS_GATEWAY_PUBLIC_ORIGIN", value: `https://${cfg.publicHost}` },
                  { name: "OMOS_UI_PUBLIC_ORIGIN", value: `https://${cfg.publicHost}` },
                  { name: "OMOS_ASSISTANT_NAME", value: cfg.assistantName },
                  {
                    name: "OMOS_GATEWAY_TOKEN",
                    valueFrom: { secretKeyRef: { name: "omos-gateway-secret", key: "OMOS_GATEWAY_TOKEN" } },
                  },
                ],
                envFrom: [
                  { configMapRef: { name: "omos-branding-defaults" } },
                  { configMapRef: { name: "omos-channels-config" } },
                  { secretRef: { name: "omos-llm-secrets", optional: true } },
                ],
                readinessProbe: { httpGet: { path: "/api/host/health", port: "http" } },
                livenessProbe: { httpGet: { path: "/api/host/health", port: "http" } },
                volumeMounts: [
                  { name: "omos-workspace", mountPath: "/data/workspace" },
                  { name: "omos-home", mountPath: "/data/omos-home" },
                  { name: "tmp", mountPath: "/tmp" },
                ],
              },
              {
                name: "litestream",
                image: cfg.images.litestream,
                command: ["/bin/sh", "-ec"],
                args: [litestreamSidecarScript],
                envFrom: [{ secretRef: { name: "omos-litestream-secret", optional: true } }],
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                volumeMounts: [
                  { name: "omos-workspace", mountPath: "/data/workspace" },
                  { name: "omos-home", mountPath: "/data/omos-home" },
                  { name: "litestream-config", mountPath: "/etc/litestream/litestream.yml", subPath: "litestream.yml", readOnly: true },
                  { name: "tmp", mountPath: "/tmp" },
                ],
              },
            ],
            volumes: [
              { name: "litestream-config", configMap: { name: "litestream-config" } },
              { name: "tmp", emptyDir: { sizeLimit: "2Gi" } },
            ],
          },
        },
        volumeClaimTemplates: [
          {
            metadata: { name: "omos-workspace" },
            spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "20Gi" } } },
          },
          {
            metadata: { name: "omos-home" },
            spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "10Gi" } } },
          },
        ],
      },
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:core/v1:PersistentVolumeClaim",
    "pvc-caddy-data",
    "v1",
    "PersistentVolumeClaim",
    {
      metadata: {
        name: "caddy-data",
        namespace: nsSys,
        labels: {
          "app.kubernetes.io/name": "caddy",
          "app.kubernetes.io/part-of": "omos",
          "app.kubernetes.io/component": "edge",
        },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: "1Gi" } },
      },
    },
    nsSys,
  );

  pushK8s(
    "kubernetes:apps/v1:Deployment",
    "deploy-caddy",
    "apps/v1",
    "Deployment",
    {
      metadata: { name: "caddy", namespace: nsSys },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        template: {
          metadata: { labels: { "app.kubernetes.io/name": "caddy", "app.kubernetes.io/part-of": "omos" } },
          spec: {
            priorityClassName: "omos-control-plane-critical",
            automountServiceAccountToken: false,
            containers: [
              {
                name: "caddy",
                image: cfg.images.caddy,
                ports: [
                  { name: "http", containerPort: 80 },
                  { name: "https", containerPort: 443 },
                ],
                env: [
                  { name: "PUBLIC_HOST", value: cfg.publicHost },
                  { name: "ADMIN_HOST", value: cfg.adminHost },
                ],
                volumeMounts: [
                  {
                    name: "caddy-config",
                    mountPath: "/etc/caddy/Caddyfile",
                    subPath: "Caddyfile",
                    readOnly: true,
                  },
                  { name: "caddy-data", mountPath: "/data" },
                  { name: "caddy-state", mountPath: "/config" },
                ],
              },
            ],
            volumes: [
              { name: "caddy-config", configMap: { name: "caddy-config" } },
              { name: "caddy-data", persistentVolumeClaim: { claimName: "caddy-data" } },
              { name: "caddy-state", emptyDir: { sizeLimit: "64Mi" } },
            ],
          },
        },
      },
    },
    nsSys,
  );

  if (cfg.channels.telegram.enabled) {
    pushK8s(
      "kubernetes:apps/v1:Deployment",
      "deploy-telegram-bot",
      "apps/v1",
      "Deployment",
      {
        metadata: { name: "telegram-bot", namespace: nsSys },
        spec: {
          replicas: 1,
          strategy: { type: "Recreate" },
          template: {
            metadata: { labels: { "app.kubernetes.io/name": "telegram-bot", "app.kubernetes.io/part-of": "omos" } },
            spec: {
              priorityClassName: "omos-control-plane-critical",
              automountServiceAccountToken: false,
              containers: [
                {
                  name: "telegram-bot",
                  image: cfg.images.telegramBot,
                  ports: [{ name: "http", containerPort: 8090 }],
                  env: [
                    { name: "NODE_OPTIONS", value: "--dns-result-order=ipv4first" },
                    { name: "OMOS_GATEWAY_URL", value: "http://gateway:3220" },
                    { name: "PUBLIC_HOST", value: cfg.publicHost },
                    { name: "ADMIN_HOST", value: cfg.adminHost },
                    { name: "OMOS_FLEET_MULTI_ACTOR", value: "1" },
                    {
                      name: "TELEGRAM_BOT_TOKEN",
                      valueFrom: { secretKeyRef: { name: cfg.channels.telegram.secretName, key: "TELEGRAM_BOT_TOKEN", optional: true } },
                    },
                    {
                      name: "TELEGRAM_ALLOWED_USER_ID",
                      valueFrom: {
                        secretKeyRef: { name: cfg.channels.telegram.secretName, key: "TELEGRAM_ALLOWED_USER_ID", optional: true },
                      },
                    },
                  ],
                  envFrom: [
                    { configMapRef: { name: "omos-branding-defaults" } },
                    { configMapRef: { name: "omos-channels-config" } },
                  ],
                },
              ],
            },
          },
        },
      },
      nsSys,
    );
  }

  if (cfg.channels.whatsapp.enabled) {
    pushK8s(
      "kubernetes:apps/v1:Deployment",
      "deploy-whatsapp-bot",
      "apps/v1",
      "Deployment",
      {
        metadata: { name: "whatsapp-bot", namespace: nsSys },
        spec: {
          replicas: 1,
          template: {
            metadata: { labels: { "app.kubernetes.io/name": "whatsapp-bot", "app.kubernetes.io/part-of": "omos" } },
            spec: {
              priorityClassName: "omos-control-plane-critical",
              automountServiceAccountToken: false,
              containers: [
                {
                  name: "whatsapp-bot",
                  image: cfg.images.whatsappBot,
                  ports: [{ name: "http", containerPort: 3250 }],
                  env: [
                    { name: "NODE_OPTIONS", value: "--dns-result-order=ipv4first" },
                    { name: "OMOS_GATEWAY_URL", value: "http://gateway:3220" },
                    { name: "WHATSAPP_ENABLED", value: "1" },
                    { name: "WHATSAPP_PROVIDER", value: cfg.channels.whatsapp.provider },
                  ],
                  envFrom: [
                    { configMapRef: { name: "omos-branding-defaults" } },
                    { configMapRef: { name: "omos-channels-config" } },
                    { secretRef: { name: cfg.channels.whatsapp.secretName, optional: true } },
                  ],
                },
              ],
            },
          },
        },
      },
      nsSys,
    );
  }

  pushK8s(
    "kubernetes:apps/v1:StatefulSet",
    "sts-vault-broker",
    "apps/v1",
    "StatefulSet",
    {
      metadata: { name: "vault-broker", namespace: nsSys },
      spec: {
        serviceName: "vault-broker",
        replicas: 1,
        template: {
          metadata: { labels: { "app.kubernetes.io/name": "vault-broker", "app.kubernetes.io/part-of": "omos" } },
          spec: {
            priorityClassName: "omos-control-plane-critical",
            automountServiceAccountToken: false,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
            containers: [
              {
                name: "vault-broker",
                image: cfg.images.vaultBroker,
                ports: [{ name: "http", containerPort: 3230 }],
                env: [
                  { name: "VAULT_BACKEND", value: cfg.vaultBackend },
                  { name: "GATEWAY_URL", value: "http://gateway:3220" },
                  { name: "VAULT_PUBLIC_ORIGIN", value: `https://${cfg.publicHost}` },
                  { name: "VAULT_NEO_NAMESPACE", value: nsSbx },
                  { name: "VAULT_MASTER_KEY", valueFrom: { secretKeyRef: { name: "omos-vault-secret", key: "VAULT_MASTER_KEY" } } },
                ],
                envFrom: [
                  { configMapRef: { name: "omos-branding-defaults", optional: true } },
                ],
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
          },
        },
      },
    },
    nsSys,
  );

  // 8. gVisor RuntimeClass + 3-tier SandboxTemplate & SandboxWarmPool
  pushK8s("kubernetes:node.k8s.io/v1:RuntimeClass", "rc-gvisor", "node.k8s.io/v1", "RuntimeClass", {
    metadata: { name: "gvisor" },
    handler: "runsc",
  });

  const tiers: Array<{ key: "private" | "shared" | "untrusted"; name: string; readOnly: boolean }> = [
    { key: "private", name: "omos-worker-private", readOnly: false },
    { key: "shared", name: "omos-worker-shared", readOnly: false },
    { key: "untrusted", name: "omos-reader-untrusted", readOnly: true },
  ];

  for (const tier of tiers) {
    pushK8s(
      "kubernetes:extensions.agents.x-k8s.io/v1alpha1:SandboxTemplate",
      `tmpl-${tier.key}`,
      "extensions.agents.x-k8s.io/v1alpha1",
      "SandboxTemplate",
      {
        metadata: { name: tier.name, namespace: nsSbx, labels: { "omos.io/trust-tier": tier.key } },
        spec: {
          podTemplate: {
            metadata: { labels: { "omos.io/trust-tier": tier.key, "omos.io/sandbox-profile": tier.name } },
            spec: {
              priorityClassName: "omos-sandbox-workload",
              runtimeClassName: cfg.sandboxRuntime,
              automountServiceAccountToken: false,
              securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
              containers: [
                {
                  name: tier.key === "untrusted" ? "reader" : "worker",
                  image: cfg.images.sandboxWorker,
                  env: [
                    { name: "OMOS_TRUST_TIER", value: tier.key },
                    { name: "OMOS_NETPOL_GATE", value: "1" },
                    { name: "OMOS_MAX_ACTOR_STEPS", value: "0" },
                    { name: "OMOS_MAX_AGENT_STEPS", value: "0" },
                  ],
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: tier.readOnly,
                    capabilities: { drop: ["ALL"] },
                  },
                },
              ],
            },
          },
        },
      },
      nsSbx,
    );

    pushK8s(
      "kubernetes:extensions.agents.x-k8s.io/v1alpha1:SandboxWarmPool",
      `pool-${tier.key}`,
      "extensions.agents.x-k8s.io/v1alpha1",
      "SandboxWarmPool",
      {
        metadata: { name: `${tier.name}-pool`, namespace: nsSbx, labels: { "omos.io/trust-tier": tier.key } },
        spec: {
          replicas: cfg.warmPools[tier.key],
          sandboxTemplateRef: { name: tier.name },
        },
      },
      nsSbx,
    );
  }

  // 9. Zero-trust NetworkPolicies
  const rfc1918AndMetadataExcept = [
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "127.0.0.0/8",
  ];

  pushK8s(
    "kubernetes:networking.k8s.io/v1:NetworkPolicy",
    "netpol-default-deny",
    "networking.k8s.io/v1",
    "NetworkPolicy",
    {
      metadata: { name: "sandboxes-default-deny-all", namespace: nsSbx },
      spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
    },
    nsSbx,
  );

  pushK8s(
    "kubernetes:networking.k8s.io/v1:NetworkPolicy",
    "netpol-allow-dns",
    "networking.k8s.io/v1",
    "NetworkPolicy",
    {
      metadata: { name: "sandboxes-allow-dns", namespace: nsSbx },
      spec: {
        podSelector: {},
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              {
                namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
                podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
              },
            ],
            ports: [
              { protocol: "UDP", port: 53 },
              { protocol: "TCP", port: 53 },
            ],
          },
        ],
      },
    },
    nsSbx,
  );

  pushK8s(
    "kubernetes:networking.k8s.io/v1:NetworkPolicy",
    "netpol-browser-surfaces",
    "networking.k8s.io/v1",
    "NetworkPolicy",
    {
      metadata: { name: "browser-surfaces-egress", namespace: nsSbx },
      spec: {
        podSelector: { matchLabels: { "omos.io/surface": "browser" } },
        policyTypes: ["Egress"],
        egress: [{ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: rfc1918AndMetadataExcept } }] }],
      },
    },
    nsSbx,
  );

  pushK8s(
    "kubernetes:networking.k8s.io/v1:NetworkPolicy",
    "netpol-vault-ingress",
    "networking.k8s.io/v1",
    "NetworkPolicy",
    {
      metadata: { name: "vault-broker-ingress-isolation", namespace: nsSys },
      spec: {
        podSelector: { matchLabels: { "app.kubernetes.io/name": "vault-broker" } },
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              { podSelector: { matchLabels: { "app.kubernetes.io/name": "gateway" } } },
              { podSelector: { matchLabels: { "app.kubernetes.io/name": "telegram-bot" } } },
              { podSelector: { matchLabels: { "app.kubernetes.io/name": "caddy" } } },
            ],
            ports: [{ protocol: "TCP", port: 3230 }],
          },
        ],
      },
    },
    nsSys,
  );

  // 10. Optional Cluster Autoscaler (GCP MIG or Hetzner Cloud)
  if (options.autoscaler?.enabled && options.autoscaler.provider !== "none" && options.autoscaler.nodesArg) {
    const providerFlag = options.autoscaler.provider === "gcp" ? "gce" : "hetzner";
    const secretName = options.autoscaler.secretName || "hetzner-autoscaler-secret";

    pushK8s(
      "kubernetes:core/v1:ServiceAccount",
      "sa-autoscaler",
      "v1",
      "ServiceAccount",
      { metadata: { name: "cluster-autoscaler", namespace: "kube-system" } },
      "kube-system",
    );

    pushK8s(
      "kubernetes:rbac.authorization.k8s.io/v1:ClusterRole",
      "cr-autoscaler",
      "rbac.authorization.k8s.io/v1",
      "ClusterRole",
      {
        metadata: { name: "omos-cluster-autoscaler" },
        rules: [
          { apiGroups: [""], resources: ["nodes"], verbs: ["watch", "list", "get", "update"] },
          { apiGroups: [""], resources: ["pods", "services", "persistentvolumeclaims", "persistentvolumes"], verbs: ["watch", "list", "get"] },
          { apiGroups: [""], resources: ["pods/eviction"], verbs: ["create"] },
          { apiGroups: ["apps"], resources: ["daemonsets", "replicasets", "statefulsets"], verbs: ["watch", "list", "get"] },
          { apiGroups: ["storage.k8s.io"], resources: ["storageclasses", "csinodes", "volumeattachments"], verbs: ["watch", "list", "get"] },
          { apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["create", "get", "update"] },
        ],
      },
    );

    pushK8s(
      "kubernetes:rbac.authorization.k8s.io/v1:ClusterRoleBinding",
      "crb-autoscaler",
      "rbac.authorization.k8s.io/v1",
      "ClusterRoleBinding",
      {
        metadata: { name: "omos-cluster-autoscaler" },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "omos-cluster-autoscaler" },
        subjects: [{ kind: "ServiceAccount", name: "cluster-autoscaler", namespace: "kube-system" }],
      },
    );

    const env =
      options.autoscaler.provider === "hetzner"
        ? [
            { name: "HCLOUD_TOKEN", valueFrom: { secretKeyRef: { name: secretName, key: "HCLOUD_TOKEN" } } },
            { name: "HCLOUD_CLOUD_INIT", valueFrom: { secretKeyRef: { name: secretName, key: "HCLOUD_CLOUD_INIT" } } },
            { name: "HCLOUD_IMAGE", value: "ubuntu-24.04" },
            ...(options.autoscaler.networkName ? [{ name: "HCLOUD_NETWORK", value: options.autoscaler.networkName }] : []),
            ...(options.autoscaler.firewallName ? [{ name: "HCLOUD_FIREWALL", value: options.autoscaler.firewallName }] : []),
            ...(options.autoscaler.sshKeyName ? [{ name: "HCLOUD_SSH_KEY", value: options.autoscaler.sshKeyName }] : []),
          ]
        : [];

    pushK8s(
      "kubernetes:apps/v1:Deployment",
      "deploy-cluster-autoscaler",
      "apps/v1",
      "Deployment",
      {
        metadata: {
          name: "cluster-autoscaler",
          namespace: "kube-system",
          labels: {
            "app.kubernetes.io/name": "cluster-autoscaler",
            "omos.io/autoscaler-provider": options.autoscaler.provider,
          },
        },
        spec: {
          replicas: 1,
          template: {
            metadata: {
              labels: { "app.kubernetes.io/name": "cluster-autoscaler" },
              annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" },
            },
            spec: {
              priorityClassName: "system-cluster-critical",
              serviceAccountName: "cluster-autoscaler",
              nodeSelector: { "node-role.kubernetes.io/control-plane": "true" },
              containers: [
                {
                  name: "cluster-autoscaler",
                  image: cfg.images.autoscaler,
                  command: [
                    "./cluster-autoscaler",
                    "--v=2",
                    "--stderrthreshold=info",
                    `--cloud-provider=${providerFlag}`,
                    `--nodes=${options.autoscaler.nodesArg}`,
                    `--scale-down-unneeded-time=${cfg.autoscaling.scaleDownUnneededTime}`,
                    `--scale-down-utilization-threshold=${cfg.autoscaling.scaleDownUtilizationThreshold}`,
                    "--skip-nodes-with-local-storage=false",
                    "--skip-nodes-with-system-pods=false",
                    "--balance-similar-node-groups",
                    "--expander=least-waste",
                    "--leader-elect=true",
                    "--leader-elect-resource-lock=leases",
                  ],
                  env,
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: true,
                    capabilities: { drop: ["ALL"] },
                  },
                },
              ],
            },
          },
        },
      },
      "kube-system",
    );
  }

  return resources;
}
