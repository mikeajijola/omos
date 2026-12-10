import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RUNNER_MODES = Object.freeze(["local", "k8s-sandbox"]);

export const SANDBOX_TEMPLATES = Object.freeze({
  private: "omos-worker-private",
  shared: "omos-worker-shared",
  untrusted: "omos-reader-untrusted",
});

const DEFAULT_API_GROUP = "extensions.agents.x-k8s.io";
const DEFAULT_API_VERSION = "v1alpha1";
const DEFAULT_NAMESPACE = "omos";
const DEFAULT_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_LEASE_TTL_MS = 45_000;

export class StaleExecutionGenerationError extends Error {
  constructor(contractId, providedGeneration, activeGeneration, detail = null) {
    const suffix = detail
      ? detail
      : `generation ${providedGeneration} is stale (active generation is ${activeGeneration})`;
    super(`StaleExecutionGeneration: contract ${contractId} ${suffix}`);
    this.name = "StaleExecutionGenerationError";
    this.code = "StaleExecutionGeneration";
    this.status = 409;
    this.contractId = contractId;
    this.providedGeneration = providedGeneration;
    this.activeGeneration = activeGeneration;
  }
}

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function sanitizeK8sName(value, maxLength = 63) {
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 63;
  const cleaned = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "default".slice(0, limit);
  const sliced = cleaned.slice(0, limit).replace(/-+$/g, "");
  return sliced || "default".slice(0, limit);
}

export function deterministicClaimName({
  kind = "worker",
  contractId,
  generation = 1,
  actorId = "",
}) {
  const cleanKind = sanitizeK8sName(kind, 24);
  const shortHash = createHash("sha256")
    .update(`${cleanKind}::${String(contractId)}::${String(actorId || "")}::g${generation}`)
    .digest("hex")
    .slice(0, 12);
  return sanitizeK8sName(`omos-${cleanKind}-${shortHash}`, 63);
}

export function resolveSandboxTemplate(trustTier) {
  if (typeof trustTier !== "string") {
    throw httpError(
      400,
      `Invalid trustTier: expected one of ${Object.keys(SANDBOX_TEMPLATES).join(", ")}`,
      "InvalidTrustTier",
    );
  }
  const normalized = trustTier.trim().toLowerCase();
  const templateRef = SANDBOX_TEMPLATES[normalized];
  if (!templateRef) {
    throw httpError(
      400,
      `Invalid trustTier "${trustTier}": expected one of ${Object.keys(SANDBOX_TEMPLATES).join(", ")}`,
      "InvalidTrustTier",
    );
  }
  return { trustTier: normalized, templateRef };
}

function normalizeRunnerMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return "local";
  }
  const clean = String(raw).trim().toLowerCase();
  if (!RUNNER_MODES.includes(clean)) {
    throw httpError(
      400,
      `Invalid OMOS_RUNNER_MODE "${raw}": expected one of ${RUNNER_MODES.join(", ")}`,
      "InvalidRunnerMode",
    );
  }
  return clean;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

export class K8sSandboxDispatcher {
  constructor({
    runnerMode = null,
    namespace = null,
    apiGroup = null,
    apiVersion = null,
    apiUrl = null,
    token = null,
    tokenPath = DEFAULT_TOKEN_PATH,
    transport = null,
    stateDir = null,
    stateFile = null,
    defaultLeaseTtlMs = DEFAULT_LEASE_TTL_MS,
    env = process.env,
    now = () => Date.now(),
  } = {}) {
    this.env = env;
    this.now = now;
    this.runnerMode = normalizeRunnerMode(
      runnerMode ?? env?.OMOS_RUNNER_MODE ?? "local",
    );
    this.namespace = sanitizeK8sName(
      namespace || env?.OMOS_SANDBOX_NAMESPACE || env?.POD_NAMESPACE || DEFAULT_NAMESPACE,
      63,
    );
    this.apiGroup = String(
      apiGroup || env?.OMOS_SANDBOX_API_GROUP || DEFAULT_API_GROUP,
    ).trim();
    this.apiVersion = String(
      apiVersion || env?.OMOS_SANDBOX_API_VERSION || DEFAULT_API_VERSION,
    ).trim();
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
    this.defaultLeaseTtlMs =
      Number.isFinite(defaultLeaseTtlMs) && defaultLeaseTtlMs > 0
        ? Math.floor(defaultLeaseTtlMs)
        : DEFAULT_LEASE_TTL_MS;
    this.stateFile =
      stateFile || (stateDir ? path.join(stateDir, "sandbox-leases.json") : null);
    this.leases = new Map();
    this._loadState();
  }

  _loadState() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      const entries = Array.isArray(raw?.leases) ? raw.leases : [];
      for (const lease of entries) {
        if (lease && typeof lease.contractId === "string" && lease.contractId) {
          this.leases.set(lease.contractId, lease);
        }
      }
    } catch {}
  }

  _persistState() {
    if (!this.stateFile) return;
    writeJsonAtomic(this.stateFile, {
      version: "omos.sandbox-leases/v1",
      updatedAt: new Date(this.now()).toISOString(),
      leases: [...this.leases.values()],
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

  _claimsBasePath() {
    return `/apis/${this.apiGroup}/${this.apiVersion}/namespaces/${this.namespace}/sandboxclaims`;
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
    const ok = Boolean(response?.ok ?? (response?.status >= 200 && response?.status < 300));
    if (!ok) {
      const status = Number.isInteger(response?.status) ? response.status : 502;
      const detail =
        (payload && typeof payload === "object" && (payload.message || payload.error)) ||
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

  _buildClaimManifest({
    claimName,
    contractId,
    branch,
    actorId,
    trustTier,
    templateRef,
    generation,
    pvcName,
  }) {
    const labels = {
      "app.kubernetes.io/managed-by": "omos-gateway",
      "omos.io/trust-tier": trustTier,
      "omos.io/contract-id": sanitizeK8sName(contractId, 63),
      "omos.io/generation": String(generation),
    };
    if (actorId) {
      labels["omos.io/actor-id"] = sanitizeK8sName(actorId, 63);
    }
    const annotations = {
      "omos.io/contract-id": String(contractId),
      "omos.io/branch": String(branch || "main"),
    };
    if (actorId) annotations["omos.io/actor-id"] = String(actorId);
    if (pvcName) annotations["omos.io/pvc-name"] = String(pvcName);
    return {
      apiVersion: `${this.apiGroup}/${this.apiVersion}`,
      kind: "SandboxClaim",
      metadata: {
        name: claimName,
        namespace: this.namespace,
        labels,
        annotations,
      },
      spec: {
        sandboxTemplateRef: {
          name: templateRef,
        },
        ...(pvcName ? { workspaceClaimName: String(pvcName) } : {}),
      },
    };
  }

  async claimSandbox({
    contractId,
    branch = "main",
    actorId = null,
    trustTier = "private",
    generation = 1,
    pvcName = null,
    leaseTtlMs = this.defaultLeaseTtlMs,
  }) {
    if (typeof contractId !== "string" || !contractId.trim()) {
      throw httpError(400, "contractId is required", "InvalidContractId");
    }
    const cleanContractId = contractId.trim();
    const { trustTier: normalizedTier, templateRef } =
      resolveSandboxTemplate(trustTier);
    if (!Number.isInteger(generation) || generation < 1) {
      throw httpError(
        400,
        "generation must be a positive integer",
        "InvalidGeneration",
      );
    }
    const existing = this.leases.get(cleanContractId);
    if (existing && generation < existing.generation) {
      throw new StaleExecutionGenerationError(
        cleanContractId,
        generation,
        existing.generation,
      );
    }
    const ttl =
      Number.isFinite(leaseTtlMs) && leaseTtlMs > 0
        ? Math.floor(leaseTtlMs)
        : this.defaultLeaseTtlMs;
    const kind = normalizedTier === "untrusted" ? "reader" : "worker";
    const claimName = deterministicClaimName({
      kind,
      contractId: cleanContractId,
      generation,
      actorId,
    });
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const lease = {
      claimName,
      contractId: cleanContractId,
      branch: String(branch || "main"),
      actorId: actorId ? String(actorId) : null,
      trustTier: normalizedTier,
      templateRef,
      generation,
      pvcName: pvcName ? String(pvcName) : null,
      status: "claimed",
      claimedAt: nowIso,
      updatedAt: nowIso,
      leaseExpiresAt: nowMs + ttl,
      runnerMode: this.runnerMode,
    };

    if (this.runnerMode === "k8s-sandbox") {
      const manifest = this._buildClaimManifest(lease);
      await this.k8sFetch(this._claimsBasePath(), {
        method: "POST",
        body: manifest,
      });
    }

    this.leases.set(cleanContractId, lease);
    this._persistState();
    return { ...lease };
  }

  getLease(contractId) {
    const lease = this.leases.get(String(contractId || "").trim());
    return lease ? { ...lease } : null;
  }

  assertGeneration(contractId, generation) {
    const cleanContractId = String(contractId || "").trim();
    const lease = this.leases.get(cleanContractId);
    if (!lease) {
      throw httpError(
        404,
        `Sandbox lease not found for contract ${cleanContractId}`,
        "SandboxLeaseNotFound",
      );
    }
    if (!Number.isInteger(generation) || generation < 1) {
      throw httpError(
        400,
        "generation must be a positive integer",
        "InvalidGeneration",
      );
    }
    if (lease.status === "released") {
      throw new StaleExecutionGenerationError(
        cleanContractId,
        generation,
        lease.generation,
        `sandbox lease has already been released (last generation ${lease.generation})`,
      );
    }
    if (generation !== lease.generation) {
      const detail =
        generation < lease.generation
          ? `generation ${generation} is stale (active generation is ${lease.generation})`
          : `generation ${generation} does not match active generation ${lease.generation}`;
      throw new StaleExecutionGenerationError(
        cleanContractId,
        generation,
        lease.generation,
        detail,
      );
    }
    return { ...lease };
  }

  heartbeat(contractId, generation, { leaseTtlMs = this.defaultLeaseTtlMs } = {}) {
    this.assertGeneration(contractId, generation);
    const cleanContractId = String(contractId || "").trim();
    const lease = this.leases.get(cleanContractId);
    const ttl =
      Number.isFinite(leaseTtlMs) && leaseTtlMs > 0
        ? Math.floor(leaseTtlMs)
        : this.defaultLeaseTtlMs;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    lease.leaseExpiresAt = nowMs + ttl;
    lease.lastHeartbeatAt = nowIso;
    lease.updatedAt = nowIso;
    this._persistState();
    return { ...lease };
  }

  async reconcileAndFence(
    contractId,
    { reason = "lease_expired", leaseTtlMs = this.defaultLeaseTtlMs } = {},
  ) {
    const cleanContractId = String(contractId || "").trim();
    const existing = this.leases.get(cleanContractId);
    if (!existing) {
      throw httpError(
        404,
        `Sandbox lease not found for contract ${cleanContractId}`,
        "SandboxLeaseNotFound",
      );
    }
    const previousGeneration = existing.generation;
    const previousClaimName = existing.claimName;
    const nextGeneration = previousGeneration + 1;

    // Atomically fence the old generation BEFORE any deletion or replacement
    // API call so a zombie pod from a crashed node is immediately rejected with
    // 409 StaleExecutionGeneration if it attempts to heartbeat or mutate state.
    existing.generation = nextGeneration;
    existing.status = "reconciling";
    existing.updatedAt = new Date(this.now()).toISOString();
    this._persistState();

    if (this.runnerMode === "k8s-sandbox" && previousClaimName) {
      try {
        await this.k8sFetch(
          `${this._claimsBasePath()}/${encodeURIComponent(previousClaimName)}`,
          { method: "DELETE" },
        );
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }

    const replacement = await this.claimSandbox({
      contractId: cleanContractId,
      branch: existing.branch,
      actorId: existing.actorId,
      trustTier: existing.trustTier,
      generation: nextGeneration,
      pvcName: existing.pvcName,
      leaseTtlMs,
    });

    return {
      contractId: cleanContractId,
      previousGeneration,
      generation: replacement.generation,
      previousClaimName,
      claimName: replacement.claimName,
      templateRef: replacement.templateRef,
      reason,
      lease: replacement,
    };
  }

  async hibernateSandbox(contractId) {
    const cleanContractId = String(contractId || "").trim();
    const lease = this.leases.get(cleanContractId);
    if (!lease) {
      throw httpError(
        404,
        `Sandbox lease not found for contract ${cleanContractId}`,
        "SandboxLeaseNotFound",
      );
    }
    const nowIso = new Date(this.now()).toISOString();
    if (this.runnerMode === "k8s-sandbox" && lease.claimName) {
      await this.k8sFetch(
        `${this._claimsBasePath()}/${encodeURIComponent(lease.claimName)}`,
        {
          method: "PATCH",
          body: {
            metadata: {
              annotations: {
                "omos.io/state": "hibernated",
                "omos.io/hibernated-at": nowIso,
              },
            },
            spec: {
              lifecycle: {
                state: "hibernated",
              },
            },
          },
        },
      );
    }
    lease.status = "hibernated";
    lease.hibernatedAt = nowIso;
    lease.updatedAt = nowIso;
    this._persistState();
    return { ...lease };
  }

  async releaseSandbox(contractId) {
    const cleanContractId = String(contractId || "").trim();
    const lease = this.leases.get(cleanContractId);
    if (!lease) {
      return {
        contractId: cleanContractId,
        released: false,
        reason: "not_found",
      };
    }
    const claimName = lease.claimName;
    const nowIso = new Date(this.now()).toISOString();
    // Fence immediately before network teardown so zombie pods cannot write.
    lease.status = "released";
    lease.releasedAt = nowIso;
    lease.updatedAt = nowIso;
    this._persistState();

    if (this.runnerMode === "k8s-sandbox" && claimName) {
      try {
        await this.k8sFetch(
          `${this._claimsBasePath()}/${encodeURIComponent(claimName)}`,
          { method: "DELETE" },
        );
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }
    return {
      contractId: cleanContractId,
      claimName,
      generation: lease.generation,
      released: true,
    };
  }

  listLeases({ includeReleased = false } = {}) {
    const items = [];
    for (const lease of this.leases.values()) {
      if (!includeReleased && lease.status === "released") continue;
      items.push({ ...lease });
    }
    return items;
  }

  findExpiredLeases(now = this.now()) {
    const expired = [];
    for (const lease of this.leases.values()) {
      if (lease.status !== "claimed") continue;
      if (Number.isFinite(lease.leaseExpiresAt) && lease.leaseExpiresAt <= now) {
        expired.push({ ...lease });
      }
    }
    return expired;
  }
}
