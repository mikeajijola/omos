import {
  buildK8sFleetResources,
  renderWorkerCloudInit,
  resolveFleetConfig,
  type OmniSeedFleetArgs,
  type SynthesizedResource,
} from "./k8s.ts";

export function buildHetznerFleetResources(name: string, args: OmniSeedFleetArgs): SynthesizedResource[] {
  const cfg = resolveFleetConfig(name, { ...args, cloud: "hetzner" });
  const networkName = `${cfg.name}-net`;
  const cpFirewallName = `${cfg.name}-cp-fw`;
  const workerFirewallName = `${cfg.name}-workers-fw`;
  const workerNodeGroup = `${cfg.name}-workers`;
  const controlPlanePrivateIp = "10.42.1.10";

  const hetznerResources: SynthesizedResource[] = [
    {
      type: "hcloud:index/network:Network",
      name: networkName,
      provider: "hetzner",
      properties: {
        name: networkName,
        ipRange: "10.42.0.0/16",
      },
    },
    {
      type: "hcloud:index/networkSubnet:NetworkSubnet",
      name: `${cfg.name}-subnet`,
      provider: "hetzner",
      properties: {
        networkId: `\${ref:${networkName}}`,
        type: "cloud",
        networkZone: cfg.networkZone,
        ipRange: "10.42.1.0/24",
      },
      dependsOn: [networkName],
    },
    {
      type: "hcloud:index/firewall:Firewall",
      name: cpFirewallName,
      provider: "hetzner",
      properties: {
        name: cpFirewallName,
        rules: [
          { direction: "in", protocol: "tcp", port: "80", sourceIps: ["0.0.0.0/0", "::/0"] },
          { direction: "in", protocol: "tcp", port: "443", sourceIps: ["0.0.0.0/0", "::/0"] },
          { direction: "in", protocol: "tcp", port: "6443", sourceIps: ["10.42.0.0/16"] },
          { direction: "in", protocol: "tcp", port: "10250", sourceIps: ["10.42.0.0/16"] },
          { direction: "in", protocol: "udp", port: "8472", sourceIps: ["10.42.0.0/16"] },
        ],
      },
    },
    {
      type: "hcloud:index/firewall:Firewall",
      name: workerFirewallName,
      provider: "hetzner",
      properties: {
        name: workerFirewallName,
        rules: [
          { direction: "in", protocol: "tcp", port: "10250", sourceIps: ["10.42.0.0/16"] },
          { direction: "in", protocol: "udp", port: "8472", sourceIps: ["10.42.0.0/16"] },
        ],
      },
    },
    {
      type: "hcloud:index/server:Server",
      name: `${cfg.name}-control-plane`,
      provider: "hetzner",
      properties: {
        name: `${cfg.name}-control-plane`,
        serverType: cfg.autoscaling.controlPlaneMachineType,
        image: "ubuntu-24.04",
        location: cfg.location,
        sshKeys: cfg.sshKeyNames,
        firewallIds: [`\${ref:${cpFirewallName}}`],
        privateIp: controlPlanePrivateIp,
        workerCloudInitTemplate: renderWorkerCloudInit({
          k3sUrlExpr: `https://${controlPlanePrivateIp}:6443`,
          k3sTokenExpr: "${PULUMI_SECRET:K3S_TOKEN}",
          k3sVersion: cfg.k3sVersion,
          gvisorRelease: cfg.gvisorRelease,
        }),
      },
      dependsOn: [`${cfg.name}-subnet`, cpFirewallName],
    },
  ];

  const k8sResources = buildK8sFleetResources(name, { ...args, cloud: "hetzner" }, {
    csiProvisioner: "csi.hetzner.cloud",
    autoscaler: {
      enabled: true,
      provider: "hetzner",
      nodesArg: `${cfg.autoscaling.minWorkers}:${cfg.autoscaling.maxWorkers}:${cfg.autoscaling.machineType}:${cfg.location}:${workerNodeGroup}`,
      secretName: "hetzner-autoscaler-secret",
      networkName,
      firewallName: workerFirewallName,
      sshKeyName: cfg.sshKeyNames[0],
    },
  });

  return [...hetznerResources, ...k8sResources];
}
