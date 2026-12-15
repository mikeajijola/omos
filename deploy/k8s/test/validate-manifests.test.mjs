import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const K8S_DIR = path.resolve(__dirname, "..");
const DEPLOY_DIR = path.resolve(K8S_DIR, "..");
const REPO_ROOT = path.resolve(DEPLOY_DIR, "..");

/**
 * Pure zero-dependency YAML parser for Kubernetes manifests.
 * Supports multi-document YAML (---), block mappings, block sequences,
 * block scalars (|, |-, >, >-), quoted/unquoted scalars, and empty/inline
 * flow collections ({}, [], ["a", "b"]). Rejects tab indentation.
 */
function parseYamlDocuments(text, filename = "<input>") {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const docChunks = [];
  let current = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^---\s*(#.*)?$/.test(line)) {
      if (current.some((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"))) {
        docChunks.push(current);
      }
      current = [];
    } else if (/^\.\.\.\s*(#.*)?$/.test(line)) {
      if (current.some((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"))) {
        docChunks.push(current);
      }
      current = [];
    } else {
      current.push({ num: i + 1, text: line });
    }
  }
  if (current.some((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"))) {
    docChunks.push(current);
  }

  return docChunks.map((chunk) => parseChunk(chunk, filename));
}

function stripInlineComment(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && str[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(str[i - 1])) {
        return str.slice(0, i).trimEnd();
      }
    }
  }
  return str.trimEnd();
}

function parseScalar(raw) {
  const val = raw.trim();
  if (val === "" || val === "null" || val === "~") return null;
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "{}") return {};
  if (val === "[]") return [];
  if (val.startsWith("[") && val.endsWith("]")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+$/.test(val)) return Number.parseInt(val, 10);
  if (/^-?\d+\.\d+$/.test(val)) return Number.parseFloat(val);
  return val;
}

function findKeyColon(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      if (i + 1 === str.length || str[i + 1] === " ") {
        return i;
      }
    }
  }
  return -1;
}

function parseChunk(lines, filename) {
  let idx = 0;

  function skipEmpty() {
    while (idx < lines.length) {
      const trimmed = lines[idx].text.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        idx++;
      } else {
        break;
      }
    }
  }

  function indentOf(lineText, lineNum) {
    let n = 0;
    while (n < lineText.length && lineText[n] === " ") n++;
    if (lineText[n] === "\t") {
      throw new Error(`${filename}:${lineNum}: tab characters are forbidden in YAML indentation`);
    }
    return n;
  }

  function parseBlockScalar(parentIndent) {
    const buf = [];
    let blockIndent = null;
    while (idx < lines.length) {
      const raw = lines[idx].text;
      if (raw.trim() === "") {
        buf.push("");
        idx++;
        continue;
      }
      let ind = 0;
      while (ind < raw.length && raw[ind] === " ") ind++;
      if (ind <= parentIndent) {
        if (raw[ind] === "\t") {
          throw new Error(`${filename}:${lines[idx].num}: tab characters are forbidden in YAML indentation`);
        }
        break;
      }
      if (blockIndent === null) blockIndent = ind;
      buf.push(raw.slice(Math.min(blockIndent, ind)));
      idx++;
    }
    return buf.join("\n") + "\n";
  }

  function parseNode(minIndent) {
    skipEmpty();
    if (idx >= lines.length) return null;
    const line = lines[idx];
    const ind = indentOf(line.text, line.num);
    if (ind < minIndent) return null;
    const trimmed = line.text.slice(ind);
    if (trimmed === "-" || trimmed.startsWith("- ")) {
      return parseSequence(ind);
    }
    return parseMapping(ind);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (true) {
      skipEmpty();
      if (idx >= lines.length) break;
      const line = lines[idx];
      const ind = indentOf(line.text, line.num);
      if (ind < seqIndent) break;
      if (ind > seqIndent) {
        throw new Error(`${filename}:${line.num}: unexpected sequence indentation`);
      }
      const restRaw = line.text.slice(ind);
      if (!(restRaw === "-" || restRaw.startsWith("- "))) break;

      const afterDash = restRaw === "-" ? "" : restRaw.slice(2);
      const afterDashNoComment = stripInlineComment(afterDash);
      idx++;

      if (afterDashNoComment === "") {
        arr.push(parseNode(seqIndent + 1));
      } else if (/^[|>][+-]?$/.test(afterDashNoComment.trim())) {
        arr.push(parseBlockScalar(seqIndent));
      } else {
        const colonIdx = findKeyColon(afterDashNoComment);
        if (colonIdx !== -1) {
          const itemIndent = seqIndent + 2;
          const obj = {};
          const key = parseScalar(afterDashNoComment.slice(0, colonIdx));
          const valStr = afterDashNoComment.slice(colonIdx + 1).trim();
          if (valStr === "") {
            obj[key] = parseNode(itemIndent + 1);
          } else if (/^[|>][+-]?$/.test(valStr)) {
            obj[key] = parseBlockScalar(itemIndent);
          } else {
            obj[key] = parseScalar(valStr);
          }
          // Parse any sibling keys belonging to this sequence item mapping.
          const extra = parseMapping(itemIndent, obj);
          arr.push(extra);
        } else {
          arr.push(parseScalar(afterDashNoComment));
        }
      }
    }
    return arr;
  }

  function parseMapping(mapIndent, target = {}) {
    while (true) {
      skipEmpty();
      if (idx >= lines.length) break;
      const line = lines[idx];
      const ind = indentOf(line.text, line.num);
      if (ind < mapIndent) break;
      if (ind > mapIndent) {
        throw new Error(`${filename}:${line.num}: unexpected mapping indentation`);
      }
      const trimmed = line.text.slice(ind);
      if (trimmed === "-" || trimmed.startsWith("- ")) break;

      const clean = stripInlineComment(trimmed);
      const colonIdx = findKeyColon(clean);
      if (colonIdx === -1) {
        throw new Error(`${filename}:${line.num}: expected key: value mapping, got "${trimmed}"`);
      }

      const key = String(parseScalar(clean.slice(0, colonIdx)));
      const valStr = clean.slice(colonIdx + 1).trim();
      idx++;

      if (valStr === "") {
        skipEmpty();
        if (idx < lines.length) {
          const nextInd = indentOf(lines[idx].text, lines[idx].num);
          const nextTrim = lines[idx].text.slice(nextInd);
          if (nextInd > mapIndent || (nextInd === mapIndent && (nextTrim === "-" || nextTrim.startsWith("- ")))) {
            target[key] = parseNode(nextInd);
          } else {
            target[key] = null;
          }
        } else {
          target[key] = null;
        }
      } else if (/^[|>][+-]?$/.test(valStr)) {
        target[key] = parseBlockScalar(mapIndent);
      } else {
        target[key] = parseScalar(valStr);
      }
    }
    return target;
  }

  skipEmpty();
  return parseNode(0);
}

function readDocs(relPath) {
  const fullPath = path.join(K8S_DIR, relPath);
  assert.ok(fs.existsSync(fullPath), `Expected file to exist: k8s/${relPath}`);
  const raw = fs.readFileSync(fullPath, "utf8");
  const docs = parseYamlDocuments(raw, `k8s/${relPath}`);
  assert.ok(docs.length > 0, `Expected at least one YAML document in k8s/${relPath}`);
  return { raw, docs };
}

function envToMap(envList = []) {
  const map = new Map();
  for (const entry of envList) {
    map.set(entry.name, entry.value ?? entry.valueFrom);
  }
  return map;
}

const ALL_MANIFEST_FILES = [
  "android-redroid.yaml",
  "base/kustomization.yaml",
  "base/namespaces.yaml",
  "base/rbac.yaml",
  "base/litestream-config.yaml",
  "base/control-plane.yaml",
  "base/android-redroid.yaml",
  "base/sandboxes.yaml",
  "base/network-policies.yaml",
  "base/secrets.example.yaml",
  "overlays/k3s-single-node/kustomization.yaml",
  "overlays/k3s-single-node/patch-warmpools.yaml",
  "overlays/k3s-single-node/patch-storageclass.yaml",
  "overlays/k3s-single-node/patch-runtime-runc.yaml",
  "overlays/multi-node/kustomization.yaml",
  "overlays/multi-node/pdb.yaml",
  "overlays/multi-node/patch-warmpools.yaml",
  "overlays/multi-node/patch-ha-control-plane.yaml",
  "overlays/multi-node/patch-sandbox-affinity.yaml",
  "overlays/multi-node/patch-openbao-vault.yaml",
];

describe("Kubernetes YAML structure & Kustomize integrity", () => {
  it("parses all base and overlay YAML files cleanly with valid Kubernetes headers", () => {
    for (const rel of ALL_MANIFEST_FILES) {
      const { docs } = readDocs(rel);
      for (const doc of docs) {
        assert.equal(typeof doc, "object", `Document in ${rel} must be an object`);
        assert.ok(doc.apiVersion, `Missing apiVersion in ${rel}`);
        assert.ok(doc.kind, `Missing kind in ${rel}`);
        if (doc.kind !== "Kustomization") {
          assert.ok(doc.metadata?.name, `Missing metadata.name in ${rel} (${doc.kind})`);
        }
      }
    }
  });

  it("base kustomization references existing resources with zero duplicate resource IDs", () => {
    const { docs: [kust] } = readDocs("base/kustomization.yaml");
    assert.equal(kust.kind, "Kustomization");
    assert.ok(Array.isArray(kust.resources) && kust.resources.length >= 7);
    assert.ok(
      !kust.resources.includes("secrets.example.yaml"),
      "secrets.example.yaml must not be included in base/kustomization.yaml"
    );

    const seen = new Set();
    for (const res of kust.resources) {
      const { docs } = readDocs(path.join("base", res));
      for (const doc of docs) {
        const key = `${doc.apiVersion}|${doc.kind}|${doc.metadata?.namespace ?? "<cluster>"}|${doc.metadata?.name}`;
        assert.ok(!seen.has(key), `Duplicate resource in k8s/base: ${key}`);
        seen.add(key);
      }
    }
  });

  it("contains zero hard-coded GCP/AWS/Azure proprietary vendor lock-in across all manifests", () => {
    const forbiddenPatterns = [
      /cloud\.google\.com\//i,
      /eks\.amazonaws\.com\//i,
      /service\.beta\.kubernetes\.io\/aws-/i,
      /service\.beta\.kubernetes\.io\/azure-/i,
      /pd\.csi\.storage\.gke\.io/i,
      /ebs\.csi\.aws\.com/i,
      /disk\.csi\.azure\.com/i,
      /gke-autopilot/i,
      /gcp-kms/i,
      /aws-kms/i,
      /azure-keyvault/i,
    ];

    for (const rel of ALL_MANIFEST_FILES) {
      const { raw } = readDocs(rel);
      for (const pat of forbiddenPatterns) {
        assert.equal(
          pat.test(raw),
          false,
          `Found proprietary cloud vendor lock-in (${pat}) in k8s/${rel}`
        );
      }
    }
  });
});

describe("Android Redroid hardening", () => {
  for (const rel of ["android-redroid.yaml", "base/android-redroid.yaml"]) {
    it(`${rel} includes ro.lmk.use_psi=false, androidboot.use_memfd=1, and bounded limits`, () => {
      const { docs } = readDocs(rel);
      const sts = docs.find((d) => d.kind === "StatefulSet" && d.metadata.name === "android-redroid");
      assert.ok(sts, `StatefulSet android-redroid missing in ${rel}`);
      const redroid = sts.spec.template.spec.containers.find((c) => c.name === "redroid");
      assert.ok(redroid, `redroid container missing in ${rel}`);
      assert.ok(redroid.args.includes("ro.lmk.use_psi=false"), "Missing ro.lmk.use_psi=false");
      assert.ok(redroid.args.includes("androidboot.use_memfd=1"), "Missing androidboot.use_memfd=1");
      assert.equal(redroid.resources?.limits?.cpu, "1000m");
      assert.equal(redroid.resources?.limits?.memory, "1536Mi");
    });
  }
});

describe("Namespaces & least-privilege RBAC", () => {
  it("namespaces.yaml defines omos-system and restricted omos-sandboxes", () => {
    const { docs } = readDocs("base/namespaces.yaml");
    const sys = docs.find((d) => d.kind === "Namespace" && d.metadata.name === "omos-system");
    const sbx = docs.find((d) => d.kind === "Namespace" && d.metadata.name === "omos-sandboxes");
    assert.ok(sys, "Missing omos-system namespace");
    assert.ok(sbx, "Missing omos-sandboxes namespace");
    assert.equal(sbx.metadata.labels?.["pod-security.kubernetes.io/enforce"], "restricted");
  });

  it("rbac.yaml scopes omos-gateway to sandbox lifecycle only with zero cluster-admin or secret reads", () => {
    const { docs } = readDocs("base/rbac.yaml");
    assert.equal(docs.some((d) => d.kind === "ClusterRole" || d.kind === "ClusterRoleBinding"), false);

    const sa = docs.find((d) => d.kind === "ServiceAccount" && d.metadata.name === "omos-gateway");
    assert.ok(sa && sa.metadata.namespace === "omos-system");

    const role = docs.find((d) => d.kind === "Role" && d.metadata.namespace === "omos-sandboxes");
    assert.ok(role, "Missing Role in omos-sandboxes");

    const allResources = role.rules.flatMap((r) => r.resources);
    for (const required of [
      "sandboxclaims",
      "sandboxes",
      "pods",
      "persistentvolumeclaims",
      "services",
      "statefulsets",
      "statefulsets/scale",
      "networkpolicies",
    ]) {
      assert.ok(allResources.includes(required), `RBAC Role missing resource: ${required}`);
    }
    assert.equal(allResources.includes("secrets"), false, "RBAC Role must NEVER allow secret access");
    assert.equal(allResources.includes("*"), false, "RBAC Role must NEVER use wildcard resources");

    for (const rule of role.rules) {
      for (const verb of ["get", "list", "watch", "create", "patch", "delete"]) {
        assert.ok(rule.verbs.includes(verb), `RBAC Role missing verb: ${verb}`);
      }
      assert.equal(rule.verbs.includes("*"), false, "RBAC Role must NEVER use wildcard verbs");
    }

    const rb = docs.find((d) => d.kind === "RoleBinding" && d.metadata.namespace === "omos-sandboxes");
    assert.ok(rb);
    assert.equal(rb.roleRef.name, role.metadata.name);
    assert.equal(rb.subjects[0].name, "omos-gateway");
    assert.equal(rb.subjects[0].namespace, "omos-system");
  });
});

describe("Agent Sandbox templates & WarmPools (gVisor 3-tier trust)", () => {
  it("defines RuntimeClass gvisor -> runsc, PriorityClass omos-sandbox-workload, and all 3 hardened SandboxTemplate + SandboxWarmPool tiers", () => {
    const { docs } = readDocs("base/sandboxes.yaml");
    const rc = docs.find((d) => d.kind === "RuntimeClass" && d.metadata.name === "gvisor");
    assert.ok(rc, "Missing RuntimeClass gvisor");
    assert.equal(rc.handler, "runsc");

    const sbxPc = docs.find(
      (d) =>
        d.apiVersion === "scheduling.k8s.io/v1" &&
        d.kind === "PriorityClass" &&
        d.metadata.name === "omos-sandbox-workload"
    );
    assert.ok(sbxPc, "Missing PriorityClass omos-sandbox-workload");
    assert.equal(sbxPc.value, 100000);
    assert.equal(sbxPc.globalDefault, false);

    const expectedTiers = [
      { name: "omos-worker-private", tier: "private", readOnlyRoot: false },
      { name: "omos-worker-shared", tier: "shared", readOnlyRoot: false },
      { name: "omos-reader-untrusted", tier: "untrusted", readOnlyRoot: true },
    ];

    for (const { name, tier, readOnlyRoot } of expectedTiers) {
      const tmpl = docs.find((d) => d.kind === "SandboxTemplate" && d.metadata.name === name);
      assert.ok(tmpl, `Missing SandboxTemplate ${name}`);
      assert.equal(tmpl.apiVersion, "extensions.agents.x-k8s.io/v1alpha1");
      assert.equal(tmpl.metadata.namespace, "omos-sandboxes");

      const pool = docs.find(
        (d) => d.kind === "SandboxWarmPool" && d.spec?.sandboxTemplateRef?.name === name
      );
      assert.ok(pool, `Missing SandboxWarmPool for ${name}`);
      assert.equal(pool.apiVersion, "extensions.agents.x-k8s.io/v1alpha1");
      assert.equal(pool.metadata.namespace, "omos-sandboxes");
      assert.equal(pool.spec.replicas, 2);

      const podMeta = tmpl.spec.podTemplate.metadata;
      const podSpec = tmpl.spec.podTemplate.spec;
      assert.equal(podMeta.labels["omos.io/trust-tier"], tier);
      assert.equal(podSpec.priorityClassName, "omos-sandbox-workload");
      assert.equal(podSpec.runtimeClassName, "gvisor");
      assert.equal(podSpec.automountServiceAccountToken, false);
      assert.equal(podSpec.securityContext.runAsNonRoot, true);
      assert.equal(podSpec.securityContext.runAsUser, 1000);

      const container = podSpec.containers[0];
      assert.equal(container.securityContext.allowPrivilegeEscalation, false);
      assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);

      const env = envToMap(container.env);
      assert.equal(env.get("OMOS_MAX_ACTOR_STEPS"), "0");
      assert.equal(env.get("OMOS_NETPOL_GATE"), "1", `${name} must enable OMOS_NETPOL_GATE=1`);

      const volumes = podSpec.volumes || [];
      assert.equal(
        volumes.some((v) => v.name?.includes("vault")),
        false,
        `${name} must never mount Vault volumes`
      );

      if (readOnlyRoot) {
        assert.equal(container.securityContext.readOnlyRootFilesystem, true);
        assert.equal(
          volumes.some((v) => v.persistentVolumeClaim),
          false,
          "omos-reader-untrusted must have ZERO PVCs"
        );
        assert.equal(env.has("OMOS_GATEWAY_URL"), false);
        assert.equal(env.has("NEO_MCP_URL"), false);
      }

      if (tier === "shared") {
        assert.equal(env.has("NEO_MCP_URL"), false, "shared tier must not configure NEO_MCP_URL");
      }
    }
  });
});

describe("Zero-trust NetworkPolicies", () => {
  it("enforces default-deny, DNS restriction, metadata/RFC1918 blocks, and vault/android isolation", () => {
    const { docs } = readDocs("base/network-policies.yaml");
    const policies = docs.filter((d) => d.kind === "NetworkPolicy");

    // 1. Default deny all in omos-sandboxes
    const defaultDeny = policies.find(
      (p) => p.metadata.namespace === "omos-sandboxes" && p.metadata.name === "sandboxes-default-deny-all"
    );
    assert.ok(defaultDeny, "Missing default-deny-all NetworkPolicy in omos-sandboxes");
    assert.deepEqual(defaultDeny.spec.podSelector, {});
    assert.deepEqual(defaultDeny.spec.policyTypes, ["Ingress", "Egress"]);
    assert.equal(defaultDeny.spec.ingress, undefined);
    assert.equal(defaultDeny.spec.egress, undefined);

    // 2. DNS strictly to kube-system CoreDNS
    const dns = policies.find((p) => p.metadata.name === "sandboxes-allow-dns");
    assert.ok(dns);
    assert.equal(dns.spec.egress[0].to[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"], "kube-system");
    const dnsPorts = dns.spec.egress[0].ports.map((p) => `${p.protocol}:${p.port}`);
    assert.ok(dnsPorts.includes("UDP:53") && dnsPorts.includes("TCP:53"));

    // 3. All 3 sandbox tiers block RFC1918 + 169.254.0.0/16 cloud metadata
    const requiredBlocks = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"];
    for (const name of ["sandbox-private-egress", "sandbox-shared-egress", "sandbox-untrusted-egress"]) {
      const pol = policies.find((p) => p.metadata.name === name);
      assert.ok(pol, `Missing NetworkPolicy ${name}`);
      const internetRule = pol.spec.egress.find((e) => e.to?.some((t) => t.ipBlock?.cidr === "0.0.0.0/0"));
      assert.ok(internetRule, `${name} missing 0.0.0.0/0 egress ipBlock`);
      const except = internetRule.to[0].ipBlock.except || [];
      for (const cidr of requiredBlocks) {
        assert.ok(except.includes(cidr), `${name} must exclude ${cidr}`);
      }
      if (name === "sandbox-untrusted-egress") {
        assert.ok(except.includes("127.0.0.0/8"), "untrusted must exclude 127.0.0.0/8");
        assert.equal(pol.spec.egress.length, 1, "untrusted must only allow public HTTP/HTTPS egress");
        const ports = internetRule.ports.map((p) => p.port).sort((a, b) => a - b);
        assert.deepEqual(ports, [80, 443]);
      }
      if (name === "sandbox-shared-egress") {
        const targets = pol.spec.egress.flatMap((e) =>
          (e.to || []).map((t) => t.podSelector?.matchLabels?.["app.kubernetes.io/name"]).filter(Boolean)
        );
        assert.deepEqual(targets, ["gateway"]);
      }
      if (name === "sandbox-private-egress") {
        const targets = pol.spec.egress
          .flatMap((e) =>
            (e.to || []).map((t) => t.podSelector?.matchLabels?.["app.kubernetes.io/name"]).filter(Boolean)
          )
          .sort();
        assert.deepEqual(targets, ["gateway", "neo"]);
      }
    }

    // 4. vault-broker:3230 restricted ONLY to gateway, telegram-bot, caddy
    const vaultPol = policies.find(
      (p) => p.metadata.namespace === "omos-system" && p.metadata.name === "vault-broker-ingress-isolation"
    );
    assert.ok(vaultPol);
    const vaultAllowed = vaultPol.spec.ingress[0].from
      .map((f) => f.podSelector?.matchLabels?.["app.kubernetes.io/name"])
      .sort();
    assert.deepEqual(vaultAllowed, ["caddy", "gateway", "telegram-bot"]);
    assert.equal(vaultPol.spec.ingress[0].ports[0].port, 3230);

    // 5. android:5555 locked exclusively to android-bridge
    const androidPol = policies.find(
      (p) => p.metadata.namespace === "omos-system" && p.metadata.name === "android-redroid-adb-isolation"
    );
    assert.ok(androidPol);
    assert.equal(androidPol.spec.ingress.length, 1);
    assert.equal(androidPol.spec.ingress[0].from.length, 1);
    assert.equal(androidPol.spec.ingress[0].from[0].podSelector.matchLabels["app.kubernetes.io/name"], "android-bridge");
    assert.equal(androidPol.spec.ingress[0].ports[0].port, 5555);
  });
});

describe("Control Plane & Litestream configuration", () => {
  it("gateway has /api/host/health probes, PriorityClass, strict zero fallback, .fx perm fix, and Litestream init/sidecar", () => {
    const { docs } = readDocs("base/control-plane.yaml");
    const { docs: sbxDocs } = readDocs("base/sandboxes.yaml");

    const cpPc = docs.find(
      (d) =>
        d.apiVersion === "scheduling.k8s.io/v1" &&
        d.kind === "PriorityClass" &&
        d.metadata.name === "omos-control-plane-critical"
    );
    assert.ok(cpPc, "Missing PriorityClass omos-control-plane-critical");
    assert.equal(cpPc.value, 1000000);
    assert.equal(cpPc.globalDefault, false);

    const sbxPc = sbxDocs.find(
      (d) => d.kind === "PriorityClass" && d.metadata.name === "omos-sandbox-workload"
    );
    assert.ok(sbxPc && cpPc.value > sbxPc.value, "Control Plane PriorityClass must outrank sandbox workloads");

    const gw = docs.find((d) => d.kind === "StatefulSet" && d.metadata.name === "gateway");
    assert.ok(gw);
    assert.equal(gw.spec.replicas, 1);
    assert.equal(gw.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    assert.equal(gw.spec.template.spec.serviceAccountName, "omos-gateway");

    const initRestore = gw.spec.template.spec.initContainers.find((c) => c.name === "litestream-restore");
    assert.ok(initRestore, "Missing litestream-restore initContainer");
    const initArgs = initRestore.args.join("\n");
    assert.ok(initArgs.includes("-if-replica-exists -if-db-not-exists"));
    assert.ok(
      initArgs.includes("/data/omos-home/.fx/instances/company.fossil") &&
        initArgs.includes("/data/omos-home/.fx/instances/personal.fossil"),
      "initContainer must restore live company.fossil and personal.fossil instances"
    );
    assert.equal(
      initArgs.includes("/data/workspace/omos/omos.fossil") || initArgs.includes("threads.sqlite"),
      false,
      "initContainer must not reference stale omos.fossil or threads.sqlite paths"
    );
    assert.ok(
      initArgs.indexOf("/data/omos-home/.fx/instances/company.fossil") <
        initArgs.indexOf("chmod 0700 /data/omos-home/.fx/instances"),
      "initContainer must restore Fossil DBs before locking 0700/0600 permissions"
    );
    assert.ok(initArgs.includes("chmod g-s /data/omos-home/.fx"), "initContainer must clear setgid on .fx");
    assert.ok(initArgs.includes("chmod 0700 /data/omos-home/.fx"), "initContainer must lock .fx to 0700");
    assert.ok(
      initArgs.includes("chmod 0700 /data/omos-home/.fx/instances"),
      "initContainer must lock .fx/instances to 0700"
    );
    assert.ok(
      initArgs.includes("chmod 0600 /data/omos-home/.fx/settings.json"),
      "initContainer must lock settings.json to 0600"
    );
    assert.ok(
      initArgs.includes("/data/omos-home/actors/*/.fx"),
      "initContainer must recursively lock /data/omos-home/actors/*/.fx"
    );
    assert.ok(
      initArgs.includes('find "$fx_root" -type d -exec chmod g-s {} +') &&
        initArgs.includes('find "$fx_root" -type d -exec chmod 0700 {} +') &&
        initArgs.includes('find "$fx_root" -type f -exec chmod 0600 {} +'),
      "initContainer must recursively apply g-s, 0700, and 0600 across .fx trees"
    );
    assert.ok(
      (initRestore.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"),
      "initContainer must mount /tmp"
    );

    const tmpVol = gw.spec.template.spec.volumes.find((v) => v.name === "tmp");
    assert.ok(tmpVol, "gateway must declare tmp emptyDir volume");
    assert.equal(tmpVol.emptyDir.sizeLimit, "2Gi", "gateway tmp emptyDir sizeLimit must be 2Gi");

    const sidecar = gw.spec.template.spec.containers.find((c) => c.name === "litestream");
    assert.ok(sidecar, "Missing litestream sidecar container");
    const sidecarArgs = sidecar.args.join("\n");
    assert.ok(sidecarArgs.includes('litestream replicate -config "$RUNTIME_CFG"'));
    assert.ok(
      sidecarArgs.includes("/data/omos-home/actors/*/.fx/instances/personal.fossil"),
      "litestream sidecar must dynamically discover per-actor personal.fossil DBs"
    );
    assert.ok(
      sidecarArgs.includes("meta-path: /tmp/litestream-meta/actor-%s") &&
        sidecarArgs.includes("path: omos/actors/%s/personal.fossil"),
      "litestream sidecar must isolate per-actor meta-path under /tmp/litestream-meta/ and replicate to omos/actors/<actorId>/personal.fossil"
    );
    assert.ok(
      (sidecar.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"),
      "litestream sidecar must mount /tmp"
    );

    const main = gw.spec.template.spec.containers.find((c) => c.name === "gateway");
    assert.equal(main.readinessProbe.httpGet.path, "/api/host/health");
    assert.equal(main.livenessProbe.httpGet.path, "/api/host/health");
    assert.equal(main.resources.requests.cpu, "500m");
    assert.equal(main.resources.limits.cpu, "2000m");
    assert.equal(main.resources.requests.memory, "512Mi");
    assert.equal(main.resources.limits.memory, "4Gi");

    const env = envToMap(main.env);
    assert.equal(env.get("NODE_OPTIONS"), "--max-old-space-size=2048");
    assert.equal(env.get("OMOS_RUNNER_MODE"), "k8s-sandbox");
    assert.equal(env.get("OMOS_SANDBOX_NAMESPACE"), "omos-sandboxes");
    assert.equal(env.get("OMOS_SURFACES_NAMESPACE"), "omos-sandboxes");
    assert.equal(env.get("OMOS_SURFACE_NAMESPACE"), "omos-sandboxes");
    assert.equal(env.get("OMOS_MAX_ACTOR_STEPS"), "0");
    assert.equal(env.get("OMOS_MAX_AGENT_STEPS"), "0");
    assert.equal(env.get("OMOS_ADMIN_HOST"), "admin.$(PUBLIC_HOST)");
    assert.equal(env.get("AUTH_REVOKE_WEBHOOK_URL"), "http://telegram-bot:8090/internal/actor-revoked");
    assert.equal(
      env.get("OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE"),
      "http://neo-{actorId}.omos-sandboxes.svc.cluster.local:6080"
    );
    assert.equal(env.get("OMOS_BROWSER_ALLOW_LOCAL_FALLBACK"), "0");
    assert.equal(env.get("OMOS_MAX_CLIENT_VIEWS"), "10000");
    assert.equal(env.get("OMOS_EAGER_SANDBOX_MINT"), "0");
    assert.equal(env.get("OMOS_DISABLE_OWNER_WORKSPACE_ACCESS"), "1");
    assert.equal(env.get("OMOS_TRUNK_CONTRACT_REVIEW"), "1");
    assert.equal(env.get("OMOS_MODEL"), "");
    assert.equal(env.get("OMOS_REVIEW_MODEL"), "");
    assert.equal(env.get("OMOS_CONTRACT_REVIEW_MODEL"), "");
    assert.equal(env.get("OMOS_CLASSIFIER_API"), "");
    assert.equal(
      env.get("NODE_EXTRA_CA_CERTS"),
      "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
    );

    // Gateway entrypoint.sh enforces chmod g-s & 0700/0600 on ~/.fx and actors/*/.fx
    const gwEntrypointPath = path.join(REPO_ROOT, "apps", "gateway", "entrypoint.sh");
    assert.ok(fs.existsSync(gwEntrypointPath), "apps/gateway/entrypoint.sh must exist");
    execFileSync("bash", ["-n", gwEntrypointPath], { stdio: "pipe" });
    const gwEntrypoint = fs.readFileSync(gwEntrypointPath, "utf8");
    assert.ok(
      gwEntrypoint.includes('chmod g-s "$FX_DIR"') ||
        (gwEntrypoint.includes('"$FX_DIR"') && gwEntrypoint.includes('chmod g-s "$d"')),
      "gateway/entrypoint.sh must run chmod g-s on $FX_DIR"
    );
    assert.ok(
      gwEntrypoint.includes('chmod 0700 "$FX_DIR"') ||
        (gwEntrypoint.includes('"$FX_DIR"') && gwEntrypoint.includes('chmod 0700 "$d"')),
      "gateway/entrypoint.sh must lock $FX_DIR to 0700"
    );
    assert.ok(
      gwEntrypoint.includes('chmod 0600 "$FX_DIR/settings.json"') ||
        (gwEntrypoint.includes('"$FX_DIR/settings.json"') && gwEntrypoint.includes('chmod 0600 "$f"')),
      "gateway/entrypoint.sh must lock settings.json to 0600"
    );
    assert.ok(
      gwEntrypoint.includes('"$HOME_DIR"/actors/*/.fx') &&
        gwEntrypoint.includes('find "$tree" -type d -exec chmod g-s {} +') &&
        gwEntrypoint.includes('find "$tree" -type d -exec chmod 0700 {} +') &&
        gwEntrypoint.includes('find "$tree" -type f -exec chmod 0600 {} +'),
      "gateway/entrypoint.sh must recursively lock actors/*/.fx with g-s, 0700, and 0600"
    );

    // Litestream config
    const { docs: [lsCm] } = readDocs("base/litestream-config.yaml");
    const lsCfg = lsCm.data["litestream.yml"];
    assert.ok(lsCfg.includes("/data/omos-home/.fx/instances/company.fossil"));
    assert.ok(lsCfg.includes("/data/omos-home/.fx/instances/personal.fossil"));
    assert.ok(lsCfg.includes("path: omos/instances/company.fossil"));
    assert.ok(lsCfg.includes("path: omos/instances/personal.fossil"));
    assert.ok(lsCfg.includes("meta-path: /tmp/litestream-meta/company"));
    assert.ok(lsCfg.includes("meta-path: /tmp/litestream-meta/personal"));
    assert.equal(lsCfg.includes("/data/workspace/omos/omos.fossil"), false);
    assert.equal(lsCfg.includes("threads.sqlite"), false);
    assert.ok(lsCfg.includes("sync-interval: 5s"));
    assert.equal(lsCfg.includes("sync-interval: 1s"), false);
    assert.ok(lsCfg.includes("retention: 168h"));
    assert.ok(lsCfg.includes("snapshot-interval: 6h"));
    assert.ok(lsCfg.includes("${LITESTREAM_S3_BUCKET}"));
    assert.ok(lsCfg.includes("${LITESTREAM_S3_ENDPOINT}"));
  });

  it("hardens vault-broker, configures neo /dev/shm, caddy Recreate+PVC+PDB, telegram-bot Recreate, and PriorityClass on all control-plane workloads", () => {
    const { docs } = readDocs("base/control-plane.yaml");

    const tg = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "telegram-bot");
    assert.ok(tg);
    assert.equal(tg.spec.strategy.type, "Recreate");
    assert.equal(tg.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    assert.equal(tg.spec.template.spec.containers[0].resources.limits.cpu, "1500m");
    assert.equal(tg.spec.template.spec.containers[0].resources.limits.memory, "1Gi");
    const tgEnv = envToMap(tg.spec.template.spec.containers[0].env);
    assert.equal(tgEnv.get("NODE_OPTIONS"), "--dns-result-order=ipv4first");
    assert.equal(tgEnv.get("OMOS_GATEWAY_URL"), "http://gateway:3220");
    assert.equal(tgEnv.get("VAULT_BROKER_URL"), "http://vault-broker:3230");
    assert.equal(tgEnv.get("ANDROID_BRIDGE_URL"), "http://android-bridge:3240");
    assert.equal(tgEnv.get("ADMIN_HOST"), "admin.$(PUBLIC_HOST)");
    assert.equal(tgEnv.get("OMOS_ACTOR_VERIFY_CACHE_MS"), "5000");
    assert.equal(tgEnv.get("OMOS_FLEET_MULTI_ACTOR"), "1");
    assert.equal(tgEnv.get("TELEGRAM_BOT_TOKEN")?.secretKeyRef?.optional, true);

    const wa = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "whatsapp-bot");
    assert.ok(wa, "Missing whatsapp-bot Deployment");
    assert.equal(wa.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    assert.equal(wa.spec.template.spec.securityContext.runAsUser, 1000);
    const waEnv = envToMap(wa.spec.template.spec.containers[0].env);
    assert.equal(waEnv.get("NODE_OPTIONS"), "--dns-result-order=ipv4first");
    assert.equal(waEnv.get("OMOS_GATEWAY_URL"), "http://gateway:3220");
    assert.equal(waEnv.get("WHATSAPP_ENABLED"), "1");
    assert.equal(waEnv.get("WHATSAPP_PROVIDER"), "vonage");
    const waSvc = docs.find((d) => d.kind === "Service" && d.metadata.name === "whatsapp-bot");
    assert.ok(waSvc, "Missing whatsapp-bot Service");
    assert.equal(waSvc.spec.ports[0].port, 3250);

    const caddyPvc = docs.find((d) => d.kind === "PersistentVolumeClaim" && d.metadata.name === "caddy-data");
    assert.ok(caddyPvc, "Missing caddy-data PersistentVolumeClaim");
    assert.deepEqual(caddyPvc.spec.accessModes, ["ReadWriteOnce"]);
    assert.equal(caddyPvc.spec.resources.requests.storage, "1Gi");

    const caddy = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "caddy");
    assert.ok(caddy);
    assert.equal(caddy.spec.strategy.type, "Recreate");
    const caddyDataMount = caddy.spec.template.spec.containers[0].volumeMounts.find((m) => m.name === "caddy-data");
    assert.equal(caddyDataMount?.mountPath, "/data");
    const caddyDataVol = caddy.spec.template.spec.volumes.find((v) => v.name === "caddy-data");
    assert.equal(caddyDataVol?.persistentVolumeClaim?.claimName, "caddy-data");
    assert.equal(caddy.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    assert.equal(caddy.spec.template.spec.containers[0].resources.limits.cpu, "1500m");
    assert.equal(caddy.spec.template.spec.containers[0].resources.limits.memory, "1Gi");
    const caddyEnv = envToMap(caddy.spec.template.spec.containers[0].env);
    assert.equal(caddyEnv.get("ADMIN_HOST"), "admin.$(PUBLIC_HOST)");
    const caddyPdb = docs.find((d) => d.kind === "PodDisruptionBudget" && d.metadata.name === "caddy-pdb");
    assert.ok(caddyPdb);

    const caddyCm = docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "caddy-config");
    const caddyfile = caddyCm.data.Caddyfile;
    for (const token of [
      "encode zstd gzip",
      "request_header -X-Omos-Actor-Id",
      "request_header -X-Omos-Actor-Name",
      "request_header -X-Omos-Actor-Role",
      "copy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role",
      "handle /admin*",
      'respond "Not Found" 404',
      "{$ADMIN_HOST} {",
      "@admin_token_login",
      "reverse_proxy telegram-bot:8090",
      "forward_auth telegram-bot:8090",
      "reverse_proxy gateway:3220",
      "/auth/*",
      "/api/*",
      "/vault/card/*",
      "/webhook/whatsapp*",
      "reverse_proxy whatsapp-bot:3250",
      "/phone/s/*",
      "/neo*",
      "keepalive 60s",
    ]) {
      assert.ok(caddyfile.includes(token), `Caddyfile missing ${token}`);
    }
    assert.equal(
      caddyfile.includes("header_up X-Forwarded-Host {host}"),
      false,
      "Caddyfile must not specify redundant header_up X-Forwarded-Host {host} (Caddy v2.8+ sets it automatically)",
    );

    const vault = docs.find((d) => d.kind === "StatefulSet" && d.metadata.name === "vault-broker");
    assert.ok(vault);
    assert.equal(vault.spec.template.spec.priorityClassName, "omos-control-plane-critical");
    assert.equal(vault.spec.template.spec.securityContext.runAsUser, 1000);
    const vaultC = vault.spec.template.spec.containers[0];
    assert.equal(vaultC.securityContext.readOnlyRootFilesystem, true);
    assert.equal(vaultC.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(vaultC.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(vault.spec.volumeClaimTemplates[0].metadata.name, "vault-data");
    assert.equal(vault.spec.volumeClaimTemplates[0].spec.resources.requests.storage, "1Gi");
    assert.equal(envToMap(vaultC.env).get("VAULT_BACKEND"), "local-envelope");
    assert.equal(envToMap(vaultC.env).get("GATEWAY_URL"), "http://gateway:3220");
    assert.equal(
      (vaultC.envFrom || []).some(
        (ef) => ef.configMapRef?.name === "omos-branding-defaults" && ef.configMapRef?.optional === true,
      ),
      true,
      "vault-broker must mount omos-branding-defaults via optional envFrom",
    );

    const neo = docs.find((d) => d.kind === "StatefulSet" && d.metadata.name === "neo");
    assert.ok(neo);
    assert.equal(neo.spec.replicas, 1);
    const shmVol = neo.spec.template.spec.volumes.find((v) => v.name === "dshm");
    assert.equal(shmVol.emptyDir.medium, "Memory");
    assert.equal(shmVol.emptyDir.sizeLimit, "1Gi");
    assert.ok(neo.spec.template.spec.containers[0].resources.limits.cpu);
    assert.ok(neo.spec.template.spec.containers[0].resources.limits.memory);
  });
});

describe("Kustomize overlays & k3s bootstrap script", () => {
  it("k3s-single-node overlay scales WarmPools to 1 and sets local-path storage", () => {
    const { docs: [kust] } = readDocs("overlays/k3s-single-node/kustomization.yaml");
    assert.ok(kust.resources.includes("../../base"));
    const { docs: pools } = readDocs("overlays/k3s-single-node/patch-warmpools.yaml");
    assert.equal(pools.length, 3);
    for (const p of pools) {
      assert.equal(p.spec.replicas, 1);
    }
    const { raw: scRaw } = readDocs("overlays/k3s-single-node/patch-storageclass.yaml");
    assert.ok(scRaw.includes("storageClassName: local-path"));
  });

  it("multi-node overlay scales WarmPools to 3, adds gateway PDB, affinity, and optional OpenBao patch", () => {
    const { docs: [kust] } = readDocs("overlays/multi-node/kustomization.yaml");
    assert.ok(kust.resources.includes("../../base"));
    assert.ok(kust.resources.includes("pdb.yaml"));

    const { docs: [gwPdb] } = readDocs("overlays/multi-node/pdb.yaml");
    assert.equal(gwPdb.kind, "PodDisruptionBudget");
    assert.equal(gwPdb.metadata.name, "gateway-pdb");

    const { docs: pools } = readDocs("overlays/multi-node/patch-warmpools.yaml");
    assert.equal(pools.length, 3);
    for (const p of pools) {
      assert.equal(p.spec.replicas, 3);
    }

    const { docs: aff } = readDocs("overlays/multi-node/patch-sandbox-affinity.yaml");
    assert.equal(aff.length, 3);
    for (const a of aff) {
      assert.ok(a.spec.podTemplate.spec.affinity.nodeAffinity);
      assert.ok(a.spec.podTemplate.spec.affinity.podAntiAffinity);
    }

    const { docs: [openbao] } = readDocs("overlays/multi-node/patch-openbao-vault.yaml");
    assert.equal(envToMap(openbao.spec.template.spec.containers[0].env).get("VAULT_BACKEND"), "openbao");
  });

  it("deploy/docker/scripts/k3s-bootstrap.sh is executable, passes bash -n, and configures all prerequisites", () => {
    const scriptPath = path.join(DEPLOY_DIR, "docker", "scripts", "k3s-bootstrap.sh");
    assert.ok(fs.existsSync(scriptPath), "deploy/docker/scripts/k3s-bootstrap.sh must exist");
    const stat = fs.statSync(scriptPath);
    assert.ok((stat.mode & 0o111) !== 0, "scripts/k3s-bootstrap.sh must be executable");

    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });

    const content = fs.readFileSync(scriptPath, "utf8");
    for (const keyword of [
      "binder_linux",
      "get.k3s.io",
      "runsc",
      "config.toml.tmpl",
      "agent-sandbox",
      "omos-system",
      "omos-sandboxes",
      "k8s/overlays/k3s-single-node",
    ]) {
      assert.ok(content.includes(keyword), `k3s-bootstrap.sh missing expected step: ${keyword}`);
    }
  });

  it("apps/gateway/scripts/worker-entrypoint.sh is executable, passes bash -n, is wired in Dockerfile.worker, and enforces boot-gate + breach watchdog", async () => {
    const entrypointPath = path.join(REPO_ROOT, "apps", "gateway", "scripts", "worker-entrypoint.sh");
    assert.ok(fs.existsSync(entrypointPath), "apps/gateway/scripts/worker-entrypoint.sh must exist");
    const stat = fs.statSync(entrypointPath);
    assert.ok((stat.mode & 0o111) !== 0, "apps/gateway/scripts/worker-entrypoint.sh must be executable");
    execFileSync("bash", ["-n", entrypointPath], { stdio: "pipe" });

    const dockerfilePath = path.join(REPO_ROOT, "apps", "gateway", "Dockerfile.worker");
    const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
    assert.ok(
      dockerfile.includes('ENTRYPOINT ["/usr/local/bin/worker-entrypoint.sh"]'),
      "Dockerfile.worker must configure worker-entrypoint.sh as ENTRYPOINT",
    );

    // 1. Local dev bypass (OMOS_NETPOL_GATE=0): execs immediately with stdin/stdout intact
    const bypassOut = execFileSync(entrypointPath, ["cat"], {
      input: "hello-stdio",
      env: { ...process.env, OMOS_NETPOL_GATE: "0" },
      encoding: "utf8",
    });
    assert.equal(bypassOut, "hello-stdio");

    // Reserve an unused local port by opening & immediately closing a server
    const getClosedPort = () =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const { port } = srv.address();
          srv.close(() => resolve(port));
        });
      });

    // 2. Boot gate passes when K8s API port is unreachable and preserves stdin for stdio workers
    const closedPort = await getClosedPort();
    const gatedOut = execFileSync(entrypointPath, ["cat"], {
      input: "gated-stdio-ok",
      env: {
        ...process.env,
        OMOS_NETPOL_GATE: "1",
        KUBERNETES_SERVICE_HOST: "127.0.0.1",
        KUBERNETES_SERVICE_PORT: String(closedPort),
        OMOS_NETPOL_GATE_TIMEOUT_SEC: "3",
        OMOS_NETPOL_WATCHDOG_INTERVAL_SEC: "5",
      },
      encoding: "utf8",
    });
    assert.equal(gatedOut, "gated-stdio-ok");

    // 3. Boot gate refuses to start and exits non-zero if K8s API stays reachable
    const openSrv = net.createServer((sock) => sock.end());
    await new Promise((resolve) => openSrv.listen(0, "127.0.0.1", resolve));
    const openPort = openSrv.address().port;
    try {
      let failed = false;
      try {
        execFileSync(entrypointPath, ["echo", "should-not-run"], {
          env: {
            ...process.env,
            OMOS_NETPOL_GATE: "1",
            KUBERNETES_SERVICE_HOST: "127.0.0.1",
            KUBERNETES_SERVICE_PORT: String(openPort),
            OMOS_NETPOL_GATE_TIMEOUT_SEC: "1",
            OMOS_NETPOL_PROBE_TIMEOUT_SEC: "1",
          },
          stdio: "pipe",
        });
      } catch (err) {
        failed = true;
        assert.notEqual(err.status, 0);
        assert.match(String(err.stderr), /NetworkPolicy boot gate timed out/i);
      }
      assert.equal(failed, true, "Boot gate must exit non-zero when K8s API remains reachable");
    } finally {
      await new Promise((resolve) => openSrv.close(resolve));
    }

    // 4. Watchdog terminates running worker if K8s API becomes reachable mid-run
    const breachPort = await getClosedPort();
    const child = spawn(entrypointPath, ["sleep", "30"], {
      env: {
        ...process.env,
        OMOS_NETPOL_GATE: "1",
        KUBERNETES_SERVICE_HOST: "127.0.0.1",
        KUBERNETES_SERVICE_PORT: String(breachPort),
        OMOS_NETPOL_GATE_TIMEOUT_SEC: "3",
        OMOS_NETPOL_WATCHDOG_INTERVAL_SEC: "1",
        OMOS_NETPOL_PROBE_TIMEOUT_SEC: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    await new Promise((resolve) => setTimeout(resolve, 400));
    const breachSrv = net.createServer((sock) => sock.end());
    await new Promise((resolve) => breachSrv.listen(breachPort, "127.0.0.1", resolve));
    try {
      const exitCode = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
      assert.notEqual(exitCode, 0, "Worker must be terminated non-zero on NetworkPolicy breach");
      assert.match(stderrBuf, /FATAL: NetworkPolicy gate breached/);
    } finally {
      await new Promise((resolve) => breachSrv.close(resolve));
    }
  });
});
