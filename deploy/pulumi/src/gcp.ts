import {
  buildK8sFleetResources,
  renderWorkerCloudInit,
  resolveFleetConfig,
  type OmniSeedFleetArgs,
  type SynthesizedResource,
} from "./k8s.ts";

export function buildGcpFleetResources(name: string, args: OmniSeedFleetArgs): SynthesizedResource[] {
  const cfg = resolveFleetConfig(name, { ...args, cloud: "gcp" });
  const cpTag = `${cfg.name}-control-plane`;
  const workerTag = `${cfg.name}-worker`;
  const migName = `${cfg.name}-workers-mig`;

  const gcpResources: SynthesizedResource[] = [
    {
      type: "gcp:serviceaccount/account:Account",
      name: `${cfg.name}-sa-control-plane`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        accountId: `${cfg.name}-cp`.slice(0, 30),
        displayName: `OmniSeedOS Control Plane (${cfg.name})`,
      },
    },
    {
      type: "gcp:serviceaccount/account:Account",
      name: `${cfg.name}-sa-worker`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        accountId: `${cfg.name}-worker`.slice(0, 30),
        displayName: `OmniSeedOS Sandbox Worker (${cfg.name})`,
      },
    },
    {
      type: "gcp:compute/firewall:Firewall",
      name: `${cfg.name}-fw-public-web`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        network: "default",
        allows: [{ protocol: "tcp", ports: ["80", "443"] }],
        sourceRanges: ["0.0.0.0/0"],
        targetTags: [cpTag],
      },
    },
    {
      type: "gcp:compute/firewall:Firewall",
      name: `${cfg.name}-fw-internal-cluster`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        network: "default",
        allows: [
          { protocol: "tcp", ports: ["6443", "10250", "2379-2380"] },
          { protocol: "udp", ports: ["8472", "51820-51821"] },
        ],
        sourceTags: [cpTag, workerTag],
        targetTags: [cpTag, workerTag],
      },
    },
    {
      type: "gcp:compute/address:Address",
      name: `${cfg.name}-cp-ip`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        region: cfg.region,
      },
    },
    {
      type: "gcp:compute/instance:Instance",
      name: `${cfg.name}-control-plane`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        zone: cfg.zone,
        machineType: cfg.autoscaling.controlPlaneMachineType,
        tags: [cpTag],
        bootDisk: {
          initializeParams: {
            image: "ubuntu-os-cloud/ubuntu-2404-lts-amd64",
            size: 50,
            type: "pd-balanced",
          },
        },
        shieldedInstanceConfig: {
          enableSecureBoot: true,
          enableVtpm: true,
          enableIntegrityMonitoring: true,
        },
        metadata: { "enable-oslogin": "TRUE" },
      },
      dependsOn: [`${cfg.name}-cp-ip`, `${cfg.name}-sa-control-plane`],
    },
    {
      type: "gcp:compute/instanceTemplate:InstanceTemplate",
      name: `${cfg.name}-worker-template`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        region: cfg.region,
        machineType: cfg.autoscaling.machineType,
        tags: [workerTag],
        disks: [
          {
            sourceImage: "ubuntu-os-cloud/ubuntu-2404-lts-amd64",
            autoDelete: true,
            boot: true,
            diskType: "pd-balanced",
            diskSizeGb: 50,
          },
        ],
        scheduling: cfg.autoscaling.spot
          ? { preemptible: true, automaticRestart: false, provisioningModel: "SPOT" }
          : { preemptible: false, automaticRestart: true },
        metadata: {
          "enable-oslogin": "TRUE",
          "kube-env": [
            "KUBELET_TEST_ARGS: --node-labels=omos.io/workload=sandbox-browser,omos.io/node-pool=sandboxes",
            "AUTOSCALER_ENV_VARS: node_labels=omos.io/workload=sandbox-browser,omos.io/node-pool=sandboxes;os=linux;os_distribution=ubuntu",
          ].join("\n"),
          "startup-script": renderWorkerCloudInit({
            k3sUrlExpr: `https://${cfg.name}-control-plane.internal:6443`,
            k3sTokenExpr: "${PULUMI_SECRET:K3S_TOKEN}",
            k3sVersion: cfg.k3sVersion,
            gvisorRelease: cfg.gvisorRelease,
          }),
        },
      },
      dependsOn: [`${cfg.name}-control-plane`, `${cfg.name}-sa-worker`],
    },
    {
      type:
        cfg.autoscaling.migScope === "regional"
          ? "gcp:compute/regionInstanceGroupManager:RegionInstanceGroupManager"
          : "gcp:compute/instanceGroupManager:InstanceGroupManager",
      name: migName,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        name: migName,
        ...(cfg.autoscaling.migScope === "regional" ? { region: cfg.region } : { zone: cfg.zone }),
        baseInstanceName: `${cfg.name}-worker`,
        targetSize: cfg.autoscaling.minWorkers,
        minWorkers: cfg.autoscaling.minWorkers,
        maxWorkers: cfg.autoscaling.maxWorkers,
      },
      dependsOn: [`${cfg.name}-worker-template`],
    },
  ];

  if (cfg.litestream.enabled) {
    gcpResources.push({
      type: "gcp:storage/bucket:Bucket",
      name: `${cfg.name}-litestream-bucket`,
      provider: "gcp",
      properties: {
        project: cfg.projectId,
        name: cfg.litestream.bucket,
        location: cfg.region,
        uniformBucketLevelAccess: true,
        publicAccessPrevention: "enforced",
        versioning: { enabled: true },
        lifecycleRules: [{ condition: { age: cfg.litestream.retentionDays }, action: { type: "Delete" } }],
      },
    });
  }

  const migUrl = `https://www.googleapis.com/compute/v1/projects/${cfg.projectId}/zones/${cfg.zone}/instanceGroups/${migName}`;
  const k8sResources = buildK8sFleetResources(name, { ...args, cloud: "gcp" }, {
    csiProvisioner: "pd.csi.storage.gke.io",
    autoscaler: {
      enabled: true,
      provider: "gcp",
      nodesArg: `${cfg.autoscaling.minWorkers}:${cfg.autoscaling.maxWorkers}:${migUrl}`,
    },
  });

  return [...gcpResources, ...k8sResources];
}
