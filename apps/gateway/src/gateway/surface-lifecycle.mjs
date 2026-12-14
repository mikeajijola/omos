import fs from "node:fs";
import path from "node:path";
import { sanitizeK8sName } from "./sandbox-dispatcher.mjs";

export const SURFACE_TYPES = Object.freeze(["browser", "phone"]);
export const SURFACE_MODES = Object.freeze(["local", "k8s-sandbox"]);

const DEFAULT_SURFACE_NAMESPACE = "omos-system";
const DEFAULT_SANDBOX_NAMESPACE = "omos-sandboxes";
const ACTOR_MCP_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function sanitizeMcpDnsLabel(raw, maxLen = 40) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

export function resolveActorBrowserMcpUrl(
  actorId = null,
  {
    env = process.env,
    template = undefined,
    runnerMode = undefined,
    namespace = undefined,
  } = {},
) {
  const cleanActorId = typeof actorId === "string" ? actorId.trim() : "";
  if (
    !cleanActorId ||
    cleanActorId === "local-owner" ||
    cleanActorId.includes("..") ||
    !ACTOR_MCP_SLUG_RE.test(cleanActorId)
  ) {
    return null;
  }
  const cleanTemplate =
    typeof template === "string"
      ? template.trim()
      : template === null
        ? ""
        : typeof env?.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE === "string"
          ? env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE.trim()
          : "";
  const mode = String(runnerMode ?? env?.OMOS_RUNNER_MODE ?? "local")
    .trim()
    .toLowerCase();
  if (!cleanTemplate && mode !== "k8s-sandbox") {
    return null;
  }
  const label = sanitizeMcpDnsLabel(cleanActorId, 40);
  if (!label) return null;

  let ns = sanitizeMcpDnsLabel(
    namespace ||
      env?.OMOS_SURFACES_NAMESPACE ||
      env?.OMOS_SURFACE_NAMESPACE ||
      env?.OMOS_SYSTEM_NAMESPACE ||
      DEFAULT_SANDBOX_NAMESPACE,
    63,
  );
  if (cleanTemplate) {
    try {
      const parsed = new URL(cleanTemplate.replaceAll("{actorId}", label));
      const match = /^[^.]+\.([a-z0-9-]+)\.svc\.cluster\.local$/i.exec(
        parsed.hostname,
      );
      if (match?.[1]) {
        ns = sanitizeMcpDnsLabel(match[1], 63) || ns;
      }
    } catch {}
  }
  ns = ns || DEFAULT_SANDBOX_NAMESPACE;
  return `http://neo-${label}.${ns}.svc.cluster.local:9010/mcp`;
}
const DEFAULT_NEO_IMAGE = "ghcr.io/browseros-ai/neo:latest";
const DEFAULT_ANDROID_IMAGE = "redroid/redroid:14.0.0_64only-latest";
const DEFAULT_IDLE_TIMEOUT_MINUTES = 15;
const DEFAULT_STORAGE_SIZE = "10Gi";
const DEFAULT_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

function normalizeActorId(actorId) {
  if (typeof actorId !== "string" || !actorId.trim()) {
    throw httpError(400, "actorId is required", "InvalidActorId");
  }
  return actorId.trim();
}

function normalizeSurfaceType(type) {
  if (typeof type !== "string" || !type.trim()) {
    throw httpError(
      400,
      `Invalid surface type: expected one of ${SURFACE_TYPES.join(", ")}`,
      "InvalidSurfaceType",
    );
  }
  const clean = type.trim().toLowerCase();
  if (!SURFACE_TYPES.includes(clean)) {
    throw httpError(
      400,
      `Invalid surface type "${type}": expected one of ${SURFACE_TYPES.join(", ")}`,
      "InvalidSurfaceType",
    );
  }
  return clean;
}

function normalizeSurfaceMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return "local";
  }
  const clean = String(raw).trim().toLowerCase();
  if (!SURFACE_MODES.includes(clean)) {
    throw httpError(
      400,
      `Invalid surface mode "${raw}": expected one of ${SURFACE_MODES.join(", ")}`,
      "InvalidSurfaceMode",
    );
  }
  return clean;
}

function normalizeIdleTimeoutMinutes(value, fallback = DEFAULT_IDLE_TIMEOUT_MINUTES) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw httpError(
      400,
      "idleTimeoutMinutes must be a positive number",
      "InvalidIdleTimeout",
    );
  }
  return parsed;
}

function normalizeTimestamp(value, fallbackFn) {
  if (value === undefined || value === null || value === "") {
    return fallbackFn();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw httpError(400, `Invalid timestamp "${value}"`, "InvalidTimestamp");
}

function surfaceKey(actorId, type) {
  return `${actorId}::${type}`;
}

export function buildNeoSurfaceManifests({
  actorId,
  namespace = DEFAULT_SURFACE_NAMESPACE,
  systemNamespace = DEFAULT_SURFACE_NAMESPACE,
  sandboxNamespace = DEFAULT_SANDBOX_NAMESPACE,
  image = DEFAULT_NEO_IMAGE,
  storageClassName = null,
  replicas = 0,
  storageSize = DEFAULT_STORAGE_SIZE,
} = {}) {
  const cleanActorId = normalizeActorId(actorId);
  const actorLabel = sanitizeK8sName(cleanActorId, 63);
  const slug = sanitizeK8sName(cleanActorId, 40);
  const cleanNamespace = sanitizeK8sName(
    namespace || DEFAULT_SURFACE_NAMESPACE,
    63,
  );
  const cleanSystemNamespace = sanitizeK8sName(
    systemNamespace || DEFAULT_SURFACE_NAMESPACE,
    63,
  );
  const cleanSandboxNamespace = sanitizeK8sName(
    sandboxNamespace || DEFAULT_SANDBOX_NAMESPACE,
    63,
  );
  const serviceName = sanitizeK8sName(`neo-${slug}`, 63);
  const pvcName = sanitizeK8sName(`neo-profile-${slug}`, 63);
  const networkPolicyName = sanitizeK8sName(`${serviceName}-isolation`, 63);
  const resolvedReplicas =
    Number.isInteger(replicas) && replicas >= 0 ? replicas : 0;

  const labels = {
    "app.kubernetes.io/name": serviceName,
    "app.kubernetes.io/instance": serviceName,
    "app.kubernetes.io/part-of": "omos",
    "app.kubernetes.io/component": "browser",
    "app.kubernetes.io/managed-by": "omos-gateway",
    "omos.io/surface": "browser",
    "omos.io/actor-id": actorLabel,
  };
  const selectorLabels = {
    "app.kubernetes.io/name": serviceName,
    "omos.io/surface": "browser",
    "omos.io/actor-id": actorLabel,
  };
  const annotations = {
    "omos.io/actor-id": cleanActorId,
  };

  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: serviceName,
      namespace: cleanNamespace,
      labels,
      annotations,
    },
    spec: {
      type: "ClusterIP",
      selector: selectorLabels,
      ports: [
        {
          name: "mcp",
          protocol: "TCP",
          port: 9010,
          targetPort: "mcp",
        },
        {
          name: "viewer",
          protocol: "TCP",
          port: 6080,
          targetPort: "viewer",
        },
      ],
    },
  };

  const pvcSpec = {
    accessModes: ["ReadWriteOnce"],
    ...(storageClassName ? { storageClassName: String(storageClassName) } : {}),
    resources: {
      requests: {
        storage: String(storageSize || DEFAULT_STORAGE_SIZE),
      },
    },
  };

  const statefulSet = {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: {
      name: serviceName,
      namespace: cleanNamespace,
      labels,
      annotations,
    },
    spec: {
      serviceName,
      replicas: resolvedReplicas,
      selector: {
        matchLabels: selectorLabels,
      },
      template: {
        metadata: {
          labels,
          annotations,
        },
        spec: {
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 30,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: {
              type: "RuntimeDefault",
            },
          },
          containers: [
            {
              name: "neo",
              image: String(image || DEFAULT_NEO_IMAGE),
              imagePullPolicy: "IfNotPresent",
              command: ["/usr/bin/tini", "--", "/bin/bash", "-ec"],
              args: [
                [
                  "export HOME=/data/home USER=neo DISPLAY=:1 XDG_RUNTIME_DIR=/tmp/neo-xdg XDG_CONFIG_HOME=/data/home/.config XDG_CACHE_HOME=/tmp/neo-cache LANG=C.UTF-8 BROWSERCLAW_DIR=/data/browserclaw BROWSERCLAW_CONFIG_FILE=/data/home/.config/browserclaw/neo.toml BROWSEROS_OUTPUT_DIR=/data/tool-output",
                  "mkdir -p /data/home/.config/gtk-3.0 /data/home/.config/gtk-4.0 /data/home/.config/browserclaw /data/profile/Default /data/downloads /data/tool-output /data/browserclaw /tmp/neo-xdg /tmp/neo-cache /tmp/.X11-unix",
                  "chmod 1777 /tmp/.X11-unix 2>/dev/null || true",
                  "ln -sfn /data/downloads /data/home/Downloads",
                  "printf '[Settings]\\ngtk-decoration-layout=:\\n' > /data/home/.config/gtk-3.0/settings.ini",
                  "printf '[Settings]\\ngtk-decoration-layout=:\\n' > /data/home/.config/gtk-4.0/settings.ini",
                  "printf '[tabs]\\nclose_after_minutes = 525600\\n' > /data/home/.config/browserclaw/neo.toml",
                  'if [ ! -s "/data/profile/Local State" ]; then jq -n \'.browseros.server.allow_remote_in_mcp = true\' > "/data/profile/Local State"; else jq \'.browseros.server.allow_remote_in_mcp = true\' "/data/profile/Local State" > /tmp/ls.tmp && mv /tmp/ls.tmp "/data/profile/Local State"; fi',
                  'if [ -s "/data/profile/Default/Preferences" ] && jq \'.session.restore_on_startup = 1 | .profile.exit_type = "Normal" | .profile.exited_cleanly = true\' "/data/profile/Default/Preferences" > /tmp/prefs.tmp 2>/dev/null; then mv /tmp/prefs.tmp "/data/profile/Default/Preferences"; else jq -n \'.session.restore_on_startup = 1 | .profile.exit_type = "Normal" | .profile.exited_cleanly = true\' > "/data/profile/Default/Preferences"; fi',
                  "rm -f /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie",
                  "Xvnc :1 -geometry 1600x1000 -depth 24 -SecurityTypes None -localhost -rfbport 5900 -AlwaysShared -nolisten tcp &",
                  "for _ in $(seq 1 100); do [ -S /tmp/.X11-unix/X1 ] && break; sleep 0.1; done",
                  "vncconfig -nowin &",
                  "openbox --config-file /etc/neo/openbox-rc.xml &",
                  "websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &",
                  "(for _ in $(seq 1 240); do curl -fsS http://127.0.0.1:9010/system/ready >/dev/null 2>&1 && break; sleep 0.5; done; curl -fsS -X PUT http://127.0.0.1:9010/api/v1/settings/agent -H 'Content-Type: application/json' -d '{\"humanHelpEnabled\":false,\"taskCleanupTipEnabled\":false}' >/dev/null 2>&1 || true) &",
                  "browserclaw --no-sandbox --disable-browseros-extensions --ignore-gpu-blocklist --disable-gpu-compositing --user-data-dir=/data/profile --no-first-run --no-default-browser-check --password-store=basic --restore-last-session --browseros-proxy-port=9010 --browseros-cdp-port=9110 --browseros-server-port=9210 --disable-browseros-server-updater --hide-crash-restore-bubble --start-maximized --disable-pinch --disable-browseros-features=VerticalTabs,HomeButton,SplitTabButton,TabSearchButton,BookmarkEditing,WebAppInstall,AvatarButton,ExtensionsToolbar,NewTabPage &",
                  "NEO_PID=$!; trap '/usr/local/bin/neo-quit 9110 >/dev/null 2>&1 || kill -TERM \"$NEO_PID\" 2>/dev/null || true' TERM INT; wait \"$NEO_PID\"",
                ].join("\n"),
              ],
              lifecycle: {
                preStop: {
                  exec: {
                    command: [
                      "/bin/sh",
                      "-c",
                      "/usr/local/bin/neo-quit 9110 >/dev/null 2>&1 || true; for _ in $(seq 1 40); do curl -fsS http://127.0.0.1:9110/json/version >/dev/null 2>&1 || break; sleep 0.25; done; sleep 1",
                    ],
                  },
                },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: {
                  drop: ["ALL"],
                },
              },
              ports: [
                {
                  name: "mcp",
                  containerPort: 9010,
                  protocol: "TCP",
                },
                {
                  name: "viewer",
                  containerPort: 6080,
                  protocol: "TCP",
                },
              ],
              env: [
                {
                  name: "BROWSERCLAW_HOSTED_MODE",
                  value: "0",
                },
                {
                  name: "BROWSERCLAW_CONFIG_FILE",
                  value: "/data/home/.config/browserclaw/neo.toml",
                },
                {
                  name: "OMOS_ACTOR_ID",
                  value: cleanActorId,
                },
              ],
              readinessProbe: {
                tcpSocket: { port: "mcp" },
                initialDelaySeconds: 10,
                periodSeconds: 10,
              },
              livenessProbe: {
                tcpSocket: { port: "mcp" },
                initialDelaySeconds: 20,
                periodSeconds: 20,
              },
              resources: {
                requests: {
                  cpu: "250m",
                  memory: "512Mi",
                },
                limits: {
                  cpu: "1000m",
                  memory: "1536Mi",
                },
              },
              volumeMounts: [
                {
                  name: pvcName,
                  mountPath: "/data",
                },
                {
                  name: "dshm",
                  mountPath: "/dev/shm",
                },
              ],
            },
          ],
          volumes: [
            {
              name: "dshm",
              emptyDir: {
                medium: "Memory",
                sizeLimit: "1Gi",
              },
            },
          ],
        },
      },
      volumeClaimTemplates: [
        {
          metadata: {
            name: pvcName,
            labels,
            annotations: {
              ...annotations,
              "omos.io/encrypted": "true",
            },
          },
          spec: pvcSpec,
        },
      ],
    },
  };

  // Per-Actor NetworkPolicy:
  // - MCP (9010): ONLY omos-system gateway + vault-broker AND omos-sandboxes
  //   pods matching omos.io/actor-id=<actorLabel> (zero cross-actor access).
  // - Viewer (6080): ONLY omos-system gateway + vault-broker.
  const networkPolicy = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: networkPolicyName,
      namespace: cleanNamespace,
      labels: {
        ...labels,
        "app.kubernetes.io/component": "network-policy",
      },
      annotations,
    },
    spec: {
      podSelector: {
        matchLabels: selectorLabels,
      },
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanSystemNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "gateway",
                },
              },
            },
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanSystemNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "vault-broker",
                },
              },
            },
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanSandboxNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "omos.io/actor-id": actorLabel,
                },
              },
            },
          ],
          ports: [
            {
              protocol: "TCP",
              port: 9010,
            },
          ],
        },
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanSystemNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "gateway",
                },
              },
            },
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanSystemNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "vault-broker",
                },
              },
            },
          ],
          ports: [
            {
              protocol: "TCP",
              port: 6080,
            },
          ],
        },
      ],
    },
  };

  return {
    serviceName,
    pvcName,
    statefulSet,
    service,
    networkPolicy,
  };
}

export function buildAndroidSurfaceManifests({
  actorId,
  namespace = DEFAULT_SURFACE_NAMESPACE,
  image = DEFAULT_ANDROID_IMAGE,
  storageClassName = null,
  replicas = 0,
  storageSize = DEFAULT_STORAGE_SIZE,
} = {}) {
  const cleanActorId = normalizeActorId(actorId);
  const actorLabel = sanitizeK8sName(cleanActorId, 63);
  const slug = sanitizeK8sName(cleanActorId, 40);
  const cleanNamespace = sanitizeK8sName(
    namespace || DEFAULT_SURFACE_NAMESPACE,
    63,
  );
  const serviceName = sanitizeK8sName(`android-${slug}`, 63);
  const pvcName = sanitizeK8sName(`android-data-${slug}`, 63);
  const networkPolicyName = sanitizeK8sName(`${serviceName}-adb-isolation`, 63);
  const resolvedReplicas =
    Number.isInteger(replicas) && replicas >= 0 ? replicas : 0;

  const labels = {
    "app.kubernetes.io/name": serviceName,
    "app.kubernetes.io/instance": serviceName,
    "app.kubernetes.io/part-of": "omos-android-phone",
    "app.kubernetes.io/component": "emulator",
    "app.kubernetes.io/managed-by": "omos-gateway",
    "omos.io/surface": "phone",
    "omos.io/actor-id": actorLabel,
  };
  const selectorLabels = {
    "app.kubernetes.io/name": serviceName,
    "omos.io/surface": "phone",
    "omos.io/actor-id": actorLabel,
  };
  const annotations = {
    "omos.io/actor-id": cleanActorId,
  };

  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: serviceName,
      namespace: cleanNamespace,
      labels,
      annotations,
    },
    spec: {
      type: "ClusterIP",
      selector: selectorLabels,
      ports: [
        {
          name: "adb",
          protocol: "TCP",
          port: 5555,
          targetPort: "adb",
        },
      ],
    },
  };

  const pvcSpec = {
    accessModes: ["ReadWriteOnce"],
    ...(storageClassName ? { storageClassName: String(storageClassName) } : {}),
    resources: {
      requests: {
        storage: String(storageSize || DEFAULT_STORAGE_SIZE),
      },
    },
  };

  const statefulSet = {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: {
      name: serviceName,
      namespace: cleanNamespace,
      labels,
      annotations,
    },
    spec: {
      serviceName,
      replicas: resolvedReplicas,
      selector: {
        matchLabels: selectorLabels,
      },
      template: {
        metadata: {
          labels,
          annotations,
        },
        spec: {
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 30,
          containers: [
            {
              name: "redroid",
              image: String(image || DEFAULT_ANDROID_IMAGE),
              imagePullPolicy: "IfNotPresent",
              args: [
                "androidboot.use_memfd=1",
                "androidboot.redroid_gpu_mode=guest",
                "androidboot.redroid_width=720",
                "androidboot.redroid_height=1280",
                "androidboot.redroid_dpi=320",
                "androidboot.redroid_fps=15",
                "ro.lmk.use_psi=false",
              ],
              ports: [
                {
                  name: "adb",
                  containerPort: 5555,
                  protocol: "TCP",
                },
              ],
              securityContext: {
                privileged: true,
              },
              volumeMounts: [
                {
                  name: pvcName,
                  mountPath: "/data",
                },
              ],
              startupProbe: {
                tcpSocket: { port: "adb" },
                initialDelaySeconds: 10,
                periodSeconds: 5,
                failureThreshold: 36,
              },
              readinessProbe: {
                tcpSocket: { port: "adb" },
                periodSeconds: 10,
                timeoutSeconds: 3,
              },
              resources: {
                requests: {
                  cpu: "250m",
                  memory: "768Mi",
                },
                limits: {
                  cpu: "1000m",
                  memory: "1536Mi",
                },
              },
            },
          ],
        },
      },
      volumeClaimTemplates: [
        {
          metadata: {
            name: pvcName,
            labels,
            annotations: {
              ...annotations,
              "omos.io/encrypted": "true",
            },
          },
          spec: pvcSpec,
        },
      ],
    },
  };

  // Strict ADB Isolation: ONLY android-bridge pods in omos-system can reach
  // TCP 5555. ZERO sandbox access!
  const networkPolicy = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: networkPolicyName,
      namespace: cleanNamespace,
      labels: {
        ...labels,
        "app.kubernetes.io/component": "network-policy",
      },
      annotations,
    },
    spec: {
      podSelector: {
        matchLabels: selectorLabels,
      },
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": cleanNamespace,
                },
              },
              podSelector: {
                matchLabels: {
                  "app.kubernetes.io/name": "android-bridge",
                },
              },
            },
          ],
          ports: [
            {
              protocol: "TCP",
              port: 5555,
            },
          ],
        },
      ],
    },
  };

  return {
    serviceName,
    pvcName,
    statefulSet,
    service,
    networkPolicy,
  };
}

export class SurfaceLifecycleManager {
  constructor({
    mode = null,
    runnerMode = null,
    namespace = null,
    sandboxNamespace = null,
    neoImage = null,
    androidImage = null,
    storageClassName = null,
    defaultIdleTimeoutMinutes = DEFAULT_IDLE_TIMEOUT_MINUTES,
    apiUrl = null,
    token = null,
    tokenPath = DEFAULT_TOKEN_PATH,
    transport = null,
    stateDir = null,
    stateFile = null,
    env = process.env,
    now = () => Date.now(),
  } = {}) {
    this.env = env;
    this.now = now;
    this.mode = normalizeSurfaceMode(
      mode ?? runnerMode ?? env?.OMOS_SURFACE_MODE ?? env?.OMOS_RUNNER_MODE ?? "local",
    );
    this.systemNamespace = sanitizeK8sName(
      env?.OMOS_SYSTEM_NAMESPACE || DEFAULT_SURFACE_NAMESPACE,
      63,
    );
    this.namespace = sanitizeK8sName(
      namespace ||
        env?.OMOS_SURFACE_NAMESPACE ||
        env?.OMOS_SURFACES_NAMESPACE ||
        env?.OMOS_SYSTEM_NAMESPACE ||
        DEFAULT_SURFACE_NAMESPACE,
      63,
    );
    this.sandboxNamespace = sanitizeK8sName(
      sandboxNamespace ||
        env?.OMOS_SANDBOX_NAMESPACE ||
        DEFAULT_SANDBOX_NAMESPACE,
      63,
    );
    this.neoImage = String(
      neoImage || env?.OMOS_NEO_IMAGE || DEFAULT_NEO_IMAGE,
    ).trim();
    this.androidImage = String(
      androidImage || env?.OMOS_ANDROID_IMAGE || DEFAULT_ANDROID_IMAGE,
    ).trim();
    this.storageClassName =
      storageClassName || env?.OMOS_SURFACE_STORAGE_CLASS || null;
    this.defaultIdleTimeoutMinutes = normalizeIdleTimeoutMinutes(
      defaultIdleTimeoutMinutes,
      DEFAULT_IDLE_TIMEOUT_MINUTES,
    );
    this.apiUrl =
      apiUrl ||
      env?.K8S_API_URL ||
      (env?.KUBERNETES_SERVICE_HOST
        ? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT || "443"}`
        : null);
    this.token = token || env?.K8S_API_TOKEN || null;
    this.tokenPath = tokenPath;
    this.hasCustomTransport = typeof transport === "function";
    this.transport =
      typeof transport === "function"
        ? transport
        : (url, init) => globalThis.fetch(url, init);
    this.stateFile =
      stateFile || (stateDir ? path.join(stateDir, "surfaces.json") : null);
    this.surfaces = new Map();
    this._loadState();
  }

  _loadState() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      const entries = Array.isArray(raw?.surfaces) ? raw.surfaces : [];
      for (const entry of entries) {
        if (
          entry &&
          typeof entry.actorId === "string" &&
          entry.actorId &&
          SURFACE_TYPES.includes(entry.type)
        ) {
          this.surfaces.set(surfaceKey(entry.actorId, entry.type), entry);
        }
      }
    } catch {}
  }

  _persistState() {
    if (!this.stateFile) return;
    writeJsonAtomic(this.stateFile, {
      version: "omos.surface-lifecycle/v1",
      updatedAt: new Date(this.now()).toISOString(),
      surfaces: this.listSurfaces(),
    });
  }

  _readBearerToken() {
    if (this.token) return this.token;
    if (this.tokenPath && fs.existsSync(this.tokenPath)) {
      try {
        const value = fs.readFileSync(this.tokenPath, "utf8").trim();
        if (value) return value;
      } catch {}
    }
    return null;
  }

  _resolveBaseUrl() {
    if (this.apiUrl) return String(this.apiUrl).replace(/\/+$/, "");
    if (this.hasCustomTransport) return "https://kubernetes.default.svc";
    throw httpError(
      500,
      "Kubernetes API URL is not configured (set K8S_API_URL or run in-cluster)",
      "K8sApiNotConfigured",
    );
  }

  async k8sFetch(apiPath, { method = "GET", body, headers = {} } = {}) {
    const baseUrl = this._resolveBaseUrl();
    const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    const url = `${baseUrl}${normalizedPath}`;
    const token = this._readBearerToken();
    const requestHeaders = {
      accept: "application/json",
      ...headers,
    };
    if (token && !requestHeaders.authorization && !requestHeaders.Authorization) {
      requestHeaders.authorization = `Bearer ${token}`;
    }
    let serializedBody;
    if (body !== undefined) {
      if (
        !requestHeaders["content-type"] &&
        !requestHeaders["Content-Type"]
      ) {
        requestHeaders["content-type"] =
          method === "PATCH"
            ? "application/merge-patch+json"
            : "application/json";
      }
      serializedBody = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await this.transport(url, {
      method,
      headers: requestHeaders,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    });
    let payload = null;
    if (response && typeof response.text === "function") {
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
        }
      }
    } else if (response && typeof response.json === "function") {
      try {
        payload = await response.json();
      } catch {}
    }
    const ok = Boolean(
      response?.ok ?? (response?.status >= 200 && response?.status < 300),
    );
    if (!ok) {
      const status = Number.isInteger(response?.status) ? response.status : 502;
      const detail =
        (payload &&
          typeof payload === "object" &&
          (payload.message || payload.error)) ||
        (typeof payload === "string" && payload) ||
        `HTTP ${status}`;
      const err = httpError(
        status,
        `Kubernetes API ${method} ${normalizedPath} failed: ${detail}`,
        "K8sApiError",
      );
      err.responseBody = payload;
      throw err;
    }
    return payload;
  }

  _routingDescriptor(type, serviceName, namespace) {
    const host =
      this.mode === "k8s-sandbox"
        ? `${serviceName}.${namespace}.svc.cluster.local`
        : serviceName;
    if (type === "browser") {
      return {
        mcpUrl: `http://${host}:9010/mcp`,
        viewerOrigin: `http://${host}:6080`,
      };
    }
    const bridgeHost =
      this.mode === "k8s-sandbox"
        ? `android-bridge.${namespace}.svc.cluster.local`
        : "android-bridge";
    return {
      adbHost: `${host}:5555`,
      viewerOrigin: `http://${bridgeHost}:3240`,
    };
  }

  async _createK8sResourceIdempotent(apiPath, body) {
    try {
      return await this.k8sFetch(apiPath, { method: "POST", body });
    } catch (error) {
      if (error?.status === 409) {
        return null;
      }
      throw error;
    }
  }

  async _reconcileK8sResource(
    collectionPath,
    resourceName,
    createBody,
    patchBody,
    { preferPatch = true } = {},
  ) {
    const itemPath = `${collectionPath}/${encodeURIComponent(resourceName)}`;
    if (preferPatch) {
      try {
        return await this.k8sFetch(itemPath, {
          method: "PATCH",
          body: patchBody,
        });
      } catch (error) {
        if (error?.status === 404) {
          return this._createK8sResourceIdempotent(collectionPath, createBody);
        }
        throw error;
      }
    }
    const created = await this._createK8sResourceIdempotent(
      collectionPath,
      createBody,
    );
    if (created === null) {
      return this.k8sFetch(itemPath, {
        method: "PATCH",
        body: patchBody,
      });
    }
    return created;
  }

  _buildSurfaceManifests(
    cleanActorId,
    cleanType,
    { namespace = this.namespace, storageClassName = this.storageClassName, replicas = 0 } = {},
  ) {
    return cleanType === "browser"
      ? buildNeoSurfaceManifests({
          actorId: cleanActorId,
          namespace,
          systemNamespace: this.systemNamespace,
          sandboxNamespace: this.sandboxNamespace,
          image: this.neoImage,
          storageClassName,
          replicas,
        })
      : buildAndroidSurfaceManifests({
          actorId: cleanActorId,
          namespace,
          image: this.androidImage,
          storageClassName,
          replicas,
        });
  }

  async _reconcileSurfaceK8sResources(
    manifests,
    namespace,
    { preferPatch = true } = {},
  ) {
    // Strictly preserve existing volumeClaimTemplates, PVCs, selector, serviceName,
    // and current replica count when patching an existing StatefulSet in-place.
    const servicePatch = {
      metadata: {
        labels: manifests.service.metadata.labels,
        annotations: manifests.service.metadata.annotations,
      },
      spec: {
        selector: manifests.service.spec.selector,
        ports: manifests.service.spec.ports,
      },
    };
    const statefulSetPatch = {
      metadata: {
        labels: manifests.statefulSet.metadata.labels,
        annotations: manifests.statefulSet.metadata.annotations,
      },
      spec: {
        template: manifests.statefulSet.spec.template,
        ...(manifests.statefulSet.spec.updateStrategy
          ? { updateStrategy: manifests.statefulSet.spec.updateStrategy }
          : {}),
      },
    };
    const networkPolicyPatch = {
      metadata: {
        labels: manifests.networkPolicy.metadata.labels,
        annotations: manifests.networkPolicy.metadata.annotations,
      },
      spec: manifests.networkPolicy.spec,
    };

    await this._reconcileK8sResource(
      `/api/v1/namespaces/${namespace}/services`,
      manifests.service.metadata.name,
      manifests.service,
      servicePatch,
      { preferPatch },
    );
    await this._reconcileK8sResource(
      `/apis/apps/v1/namespaces/${namespace}/statefulsets`,
      manifests.statefulSet.metadata.name,
      manifests.statefulSet,
      statefulSetPatch,
      { preferPatch },
    );
    await this._reconcileK8sResource(
      `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`,
      manifests.networkPolicy.metadata.name,
      manifests.networkPolicy,
      networkPolicyPatch,
      { preferPatch },
    );
  }

  async _deleteK8sResourceIfExists(apiPath) {
    try {
      return await this.k8sFetch(apiPath, { method: "DELETE" });
    } catch (error) {
      if (error?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async provisionSurface(
    actorId,
    type,
    {
      idleTimeoutMinutes = this.defaultIdleTimeoutMinutes,
      storageClassName = this.storageClassName,
      reconcile = false,
      now = undefined,
    } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanType = normalizeSurfaceType(type);
    const shouldReconcile = reconcile === true;
    const timeoutMin = normalizeIdleTimeoutMinutes(
      idleTimeoutMinutes,
      this.defaultIdleTimeoutMinutes,
    );
    const nowMs = normalizeTimestamp(now, this.now);
    const nowIso = new Date(nowMs).toISOString();
    const key = surfaceKey(cleanActorId, cleanType);
    const existing = this.surfaces.get(key);
    if (existing) {
      if (!shouldReconcile) {
        if (existing.idleTimeoutMinutes !== timeoutMin) {
          existing.idleTimeoutMinutes = timeoutMin;
          existing.updatedAt = nowIso;
          this._persistState();
        }
        return { ...existing };
      }

      const targetNamespace = existing.namespace || this.namespace;
      const manifests = this._buildSurfaceManifests(cleanActorId, cleanType, {
        namespace: targetNamespace,
        storageClassName,
        replicas: Number.isInteger(existing.replicas) ? existing.replicas : 0,
      });
      if (this.mode === "k8s-sandbox") {
        await this._reconcileSurfaceK8sResources(manifests, targetNamespace, {
          preferPatch: true,
        });
      }
      existing.idleTimeoutMinutes = timeoutMin;
      existing.reconciledAt = nowIso;
      existing.updatedAt = nowIso;
      this._persistState();
      return { ...existing, reconciled: true, created: false };
    }

    const manifests = this._buildSurfaceManifests(cleanActorId, cleanType, {
      namespace: this.namespace,
      storageClassName,
      replicas: 0,
    });

    if (this.mode === "k8s-sandbox") {
      if (shouldReconcile) {
        await this._reconcileSurfaceK8sResources(manifests, this.namespace, {
          preferPatch: false,
        });
      } else {
        await this._createK8sResourceIdempotent(
          `/api/v1/namespaces/${this.namespace}/services`,
          manifests.service,
        );
        await this._createK8sResourceIdempotent(
          `/apis/apps/v1/namespaces/${this.namespace}/statefulsets`,
          manifests.statefulSet,
        );
        await this._createK8sResourceIdempotent(
          `/apis/networking.k8s.io/v1/namespaces/${this.namespace}/networkpolicies`,
          manifests.networkPolicy,
        );
      }
    }

    const routing = this._routingDescriptor(
      cleanType,
      manifests.serviceName,
      this.namespace,
    );
    const record = {
      actorId: cleanActorId,
      type: cleanType,
      serviceName: manifests.serviceName,
      pvcName: manifests.pvcName,
      networkPolicyName: manifests.networkPolicy.metadata.name,
      namespace: this.namespace,
      mode: this.mode,
      status: "sleeping",
      replicas: 0,
      idleTimeoutMinutes: timeoutMin,
      lastActivityAt: nowMs,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(shouldReconcile ? { reconciledAt: nowIso } : {}),
      sleptReason: "provisioned_dormant",
      ...routing,
    };

    this.surfaces.set(key, record);
    this._persistState();
    return {
      ...record,
      created: true,
      ...(shouldReconcile ? { reconciled: true } : {}),
    };
  }

  async provisionBrowserSurface(actorId, options = {}) {
    return this.provisionSurface(actorId, "browser", options);
  }

  async wakeSurface(
    actorId,
    type,
    {
      now = undefined,
      autoProvision = undefined,
      idleTimeoutMinutes = this.defaultIdleTimeoutMinutes,
    } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanType = normalizeSurfaceType(type);
    const nowMs = normalizeTimestamp(now, this.now);
    const nowIso = new Date(nowMs).toISOString();
    const key = surfaceKey(cleanActorId, cleanType);

    let record = this.surfaces.get(key);
    if (!record) {
      const canAutoProvision =
        cleanType === "browser"
          ? autoProvision !== false
          : autoProvision === true;
      if (!canAutoProvision) {
        throw httpError(
          403,
          cleanType === "phone"
            ? `Phone surface for actor "${cleanActorId}" requires explicit opt-in provisioning before wake`
            : `Surface "${cleanType}" for actor "${cleanActorId}" is not provisioned`,
          cleanType === "phone"
            ? "PhoneOptInRequired"
            : "SurfaceNotProvisioned",
        );
      }
      await this.provisionSurface(cleanActorId, cleanType, {
        idleTimeoutMinutes,
        now: nowMs,
      });
      record = this.surfaces.get(key);
    }

    if (this.mode === "k8s-sandbox" && record.replicas !== 1) {
      await this.k8sFetch(
        `/apis/apps/v1/namespaces/${record.namespace}/statefulsets/${encodeURIComponent(record.serviceName)}/scale`,
        {
          method: "PATCH",
          body: {
            spec: {
              replicas: 1,
            },
          },
        },
      );
    }

    record.status = "awake";
    record.replicas = 1;
    record.lastActivityAt = nowMs;
    record.wokeAt = nowIso;
    record.sleptReason = null;
    record.updatedAt = nowIso;
    this._persistState();
    return { ...record };
  }

  async wakeBrowserSurface(actorId, options = {}) {
    return this.wakeSurface(actorId, "browser", {
      autoProvision: true,
      ...options,
    });
  }

  async sleepSurface(
    actorId,
    type,
    { reason = "idle", now = undefined } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanType = normalizeSurfaceType(type);
    const nowMs = normalizeTimestamp(now, this.now);
    const nowIso = new Date(nowMs).toISOString();
    const key = surfaceKey(cleanActorId, cleanType);
    const record = this.surfaces.get(key);
    if (!record) {
      throw httpError(
        404,
        `Surface "${cleanType}" not found for actor "${cleanActorId}"`,
        "SurfaceNotFound",
      );
    }

    if (this.mode === "k8s-sandbox" && record.replicas !== 0) {
      // Scale StatefulSet to 0 while keeping the actor's PVC 100% intact.
      await this.k8sFetch(
        `/apis/apps/v1/namespaces/${record.namespace}/statefulsets/${encodeURIComponent(record.serviceName)}/scale`,
        {
          method: "PATCH",
          body: {
            spec: {
              replicas: 0,
            },
          },
        },
      );
    }

    record.status = "sleeping";
    record.replicas = 0;
    record.sleptReason = String(reason || "idle");
    record.sleptAt = nowIso;
    record.updatedAt = nowIso;
    this._persistState();
    return { ...record };
  }

  touchActivity(actorId, type, { now = undefined } = {}) {
    const cleanActorId = normalizeActorId(actorId);
    const cleanType = normalizeSurfaceType(type);
    const nowMs = normalizeTimestamp(now, this.now);
    const nowIso = new Date(nowMs).toISOString();
    const key = surfaceKey(cleanActorId, cleanType);
    const record = this.surfaces.get(key);
    if (!record) {
      throw httpError(
        404,
        `Surface "${cleanType}" not found for actor "${cleanActorId}"`,
        "SurfaceNotFound",
      );
    }
    record.lastActivityAt = nowMs;
    record.updatedAt = nowIso;
    this._persistState();
    return { ...record };
  }

  async reapIdleSurfaces(now = undefined) {
    const nowMs = normalizeTimestamp(now, this.now);
    const slept = [];
    for (const record of [...this.surfaces.values()]) {
      if (record.status !== "awake") continue;
      const idleDeadline =
        Number(record.lastActivityAt || 0) +
        Number(record.idleTimeoutMinutes || this.defaultIdleTimeoutMinutes) *
          60_000;
      if (idleDeadline <= nowMs) {
        const updated = await this.sleepSurface(record.actorId, record.type, {
          reason: "idle",
          now: nowMs,
        });
        slept.push(updated);
      }
    }
    return slept;
  }

  async teardownActorSurfaces(
    actorId,
    { deletePvc = false, reason = "actor_revoked", now = undefined } = {},
  ) {
    const cleanActorId = normalizeActorId(actorId);
    const nowMs = normalizeTimestamp(now, this.now);
    const nowIso = new Date(nowMs).toISOString();
    const matching = [...this.surfaces.values()].filter(
      (record) => record.actorId === cleanActorId,
    );
    const tornDown = [];
    for (const record of matching) {
      if (this.mode === "k8s-sandbox") {
        await this._deleteK8sResourceIfExists(
          `/apis/apps/v1/namespaces/${record.namespace}/statefulsets/${encodeURIComponent(record.serviceName)}`,
        );
        await this._deleteK8sResourceIfExists(
          `/api/v1/namespaces/${record.namespace}/services/${encodeURIComponent(record.serviceName)}`,
        );
        if (record.networkPolicyName) {
          await this._deleteK8sResourceIfExists(
            `/apis/networking.k8s.io/v1/namespaces/${record.namespace}/networkpolicies/${encodeURIComponent(record.networkPolicyName)}`,
          );
        }
        if (deletePvc && record.pvcName) {
          await this._deleteK8sResourceIfExists(
            `/api/v1/namespaces/${record.namespace}/persistentvolumeclaims/${encodeURIComponent(record.pvcName)}`,
          );
        }
      }
      this.surfaces.delete(surfaceKey(record.actorId, record.type));
      tornDown.push({
        ...record,
        status: "deleted",
        replicas: 0,
        pvcDeleted: Boolean(deletePvc),
        teardownReason: String(reason || "actor_revoked"),
        deletedAt: nowIso,
      });
    }
    if (tornDown.length > 0) {
      this._persistState();
    }
    return {
      actorId: cleanActorId,
      deletePvc: Boolean(deletePvc),
      count: tornDown.length,
      surfaces: tornDown,
    };
  }

  getSurface(actorId, type) {
    if (typeof actorId !== "string" || !actorId.trim()) return null;
    if (typeof type !== "string" || !type.trim()) return null;
    const key = surfaceKey(actorId.trim(), type.trim().toLowerCase());
    const record = this.surfaces.get(key);
    return record ? { ...record } : null;
  }

  listSurfaces({ actorId = null, type = null } = {}) {
    const cleanActorId =
      typeof actorId === "string" && actorId.trim() ? actorId.trim() : null;
    const cleanType =
      typeof type === "string" && type.trim()
        ? normalizeSurfaceType(type)
        : null;
    const list = [];
    for (const record of this.surfaces.values()) {
      if (cleanActorId && record.actorId !== cleanActorId) continue;
      if (cleanType && record.type !== cleanType) continue;
      list.push({ ...record });
    }
    list.sort((a, b) => {
      if (a.actorId !== b.actorId) return a.actorId.localeCompare(b.actorId);
      return a.type.localeCompare(b.type);
    });
    return list;
  }
}
