import { buildGcpFleetResources } from "./gcp.ts";
import { buildHetznerFleetResources } from "./hetzner.ts";
import {
  buildK8sFleetResources,
  resolveFleetConfig,
  type OmniSeedFleetArgs,
  type ResolvedBrandingConfig,
  type ResolvedChannelsOutput,
  type ResolvedClassifierConfig,
  type ResolvedFleetConfig,
  type ResolvedModelsConfig,
  type SynthesizedResource,
} from "./k8s.ts";

export interface RegisteredResource {
  urn: string;
  parentUrn: string;
  resource: SynthesizedResource;
}

export interface ResourceEngine {
  registerComponent(type: string, name: string): string;
  registerResource(parentUrn: string, resource: SynthesizedResource): RegisteredResource;
  registerOutputs(componentUrn: string, outputs: Record<string, unknown>): void;
}

export class MemoryResourceEngine implements ResourceEngine {
  readonly components: Map<string, { type: string; name: string; outputs: Record<string, unknown> }> = new Map();
  readonly resources: RegisteredResource[] = [];

  registerComponent(type: string, name: string): string {
    const urn = `urn:pulumi:omniseed::fleet::${type}::${name}`;
    this.components.set(urn, { type, name, outputs: {} });
    return urn;
  }

  registerResource(parentUrn: string, resource: SynthesizedResource): RegisteredResource {
    const urn = `urn:pulumi:omniseed::fleet::${resource.type}::${resource.name}`;
    const entry: RegisteredResource = { urn, parentUrn, resource };
    this.resources.push(entry);
    return entry;
  }

  registerOutputs(componentUrn: string, outputs: Record<string, unknown>): void {
    const comp = this.components.get(componentUrn);
    if (comp) {
      comp.outputs = { ...outputs };
    }
  }
}

export interface OmniSeedFleetOptions {
  engine?: ResourceEngine;
}

export interface FleetPlan {
  componentUrn: string;
  name: string;
  cloud: ResolvedFleetConfig["cloud"];
  config: ResolvedFleetConfig;
  outputs: {
    employeeUrl: string;
    adminUrl: string;
    whatsappWebhookUrl: string;
    namespaceSystem: string;
    namespaceSandboxes: string;
    storageClassName: string;
    autoscalerProvider: "gcp" | "hetzner" | "none";
    branding: ResolvedBrandingConfig;
    channels: ResolvedChannelsOutput;
    models: ResolvedModelsConfig;
    classifier: ResolvedClassifierConfig;
  };
  resources: SynthesizedResource[];
}

export class OmniSeedFleet {
  static readonly COMPONENT_TYPE = "omniseed:fleet:OmniSeedFleet";

  readonly urn: string;
  readonly name: string;
  readonly config: ResolvedFleetConfig;
  readonly resources: SynthesizedResource[];
  readonly registered: RegisteredResource[];

  readonly employeeUrl: string;
  readonly adminUrl: string;
  readonly whatsappWebhookUrl: string;
  readonly namespaceSystem: string;
  readonly namespaceSandboxes: string;
  readonly storageClassName: string;
  readonly autoscalerProvider: "gcp" | "hetzner" | "none";
  readonly branding: ResolvedBrandingConfig;
  readonly channels: ResolvedChannelsOutput;
  readonly models: ResolvedModelsConfig;
  readonly classifier: ResolvedClassifierConfig;

  constructor(name: string, args: OmniSeedFleetArgs, opts: OmniSeedFleetOptions = {}) {
    const engine = opts.engine ?? new MemoryResourceEngine();
    this.config = resolveFleetConfig(name, args);
    this.name = this.config.name;
    this.urn = engine.registerComponent(OmniSeedFleet.COMPONENT_TYPE, this.name);

    if (this.config.cloud === "gcp") {
      this.resources = buildGcpFleetResources(this.name, args);
      this.autoscalerProvider = "gcp";
    } else if (this.config.cloud === "hetzner") {
      this.resources = buildHetznerFleetResources(this.name, args);
      this.autoscalerProvider = "hetzner";
    } else {
      this.resources = buildK8sFleetResources(this.name, args);
      this.autoscalerProvider = "none";
    }

    this.registered = this.resources.map((res) => engine.registerResource(this.urn, res));

    this.employeeUrl = `https://${this.config.publicHost}`;
    this.adminUrl = `https://${this.config.adminHost}`;
    this.whatsappWebhookUrl = `https://${this.config.publicHost}/webhook/whatsapp`;
    this.namespaceSystem = this.config.namespaceSystem;
    this.namespaceSandboxes = this.config.namespaceSandboxes;
    this.storageClassName = this.config.storage.className;
    this.branding = { ...this.config.branding };
    this.channels = {
      telegram: {
        enabled: this.config.channels.telegram.enabled,
        botUsername: this.config.channels.telegram.botUsername,
        groupTrustMode: this.config.channels.telegram.groupTrustMode,
        proactiveCheckins: this.config.channels.telegram.proactiveCheckins,
      },
      whatsapp: {
        enabled: this.config.channels.whatsapp.enabled,
        provider: this.config.channels.whatsapp.provider,
        displayNumber: this.config.channels.whatsapp.displayNumber,
        webhookUrl: this.config.channels.whatsapp.webhookUrl,
        proactiveCheckins: this.config.channels.whatsapp.proactiveCheckins,
      },
    };
    this.models = { ...this.config.models };
    this.classifier = { ...this.config.classifier };

    engine.registerOutputs(this.urn, {
      employeeUrl: this.employeeUrl,
      adminUrl: this.adminUrl,
      whatsappWebhookUrl: this.whatsappWebhookUrl,
      namespaceSystem: this.namespaceSystem,
      namespaceSandboxes: this.namespaceSandboxes,
      storageClassName: this.storageClassName,
      autoscalerProvider: this.autoscalerProvider,
      branding: this.branding,
      channels: this.channels,
      models: this.models,
      classifier: this.classifier,
    });
  }

  toPlan(): FleetPlan {
    return {
      componentUrn: this.urn,
      name: this.name,
      cloud: this.config.cloud,
      config: this.config,
      outputs: {
        employeeUrl: this.employeeUrl,
        adminUrl: this.adminUrl,
        whatsappWebhookUrl: this.whatsappWebhookUrl,
        namespaceSystem: this.namespaceSystem,
        namespaceSandboxes: this.namespaceSandboxes,
        storageClassName: this.storageClassName,
        autoscalerProvider: this.autoscalerProvider,
        branding: this.branding,
        channels: this.channels,
        models: this.models,
        classifier: this.classifier,
      },
      resources: this.resources,
    };
  }
}
