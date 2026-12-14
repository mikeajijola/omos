import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEPLOY_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DEPLOY_DIR, "..");
const AUTOSCALER_DIR = path.join(DEPLOY_DIR, "k8s", "autoscaler");
const TF_DIR = path.join(DEPLOY_DIR, "terraform");
const PULUMI_DIR = path.join(DEPLOY_DIR, "pulumi");

/**
 * Pure zero-dependency YAML parser for Kubernetes manifests (mirrors k8s/test).
 */
function parseYamlDocuments(text, filename = "<input>") {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let current = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^---\s*(#.*)?$/.test(line) || /^\.\.\.\s*(#.*)?$/.test(line)) {
      if (current.some((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"))) {
        chunks.push(current);
      }
      current = [];
    } else {
      current.push({ num: i + 1, text: line });
    }
  }
  if (current.some((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"))) {
    chunks.push(current);
  }
  return chunks.map((chunk) => parseChunk(chunk, filename));
}

function stripInlineComment(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && str[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(str[i - 1]))) {
      return str.slice(0, i).trimEnd();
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
    return inner ? inner.split(",").map((part) => parseScalar(part)) : [];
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
    else if (ch === ":" && !inSingle && !inDouble && (i + 1 === str.length || str[i + 1] === " ")) {
      return i;
    }
  }
  return -1;
}

function parseChunk(lines, filename) {
  let idx = 0;
  const indentOf = (s, lineNum) => {
    let n = 0;
    while (n < s.length && s[n] === " ") n++;
    if (s[n] === "\t") {
      throw new Error(`${filename}:${lineNum}: tab characters are forbidden in YAML indentation`);
    }
    return n;
  };
  const skipEmpty = () => {
    while (idx < lines.length) {
      const t = lines[idx].text.trim();
      if (t === "" || t.startsWith("#")) idx++;
      else break;
    }
  };
  const parseBlockScalar = (parentIndent) => {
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
  };
  const parseNode = (minIndent) => {
    skipEmpty();
    if (idx >= lines.length) return null;
    const ind = indentOf(lines[idx].text, lines[idx].num);
    if (ind < minIndent) return null;
    const trimmed = lines[idx].text.slice(ind);
    return trimmed === "-" || trimmed.startsWith("- ") ? parseSequence(ind) : parseMapping(ind);
  };
  const parseSequence = (seqIndent) => {
    const arr = [];
    while (true) {
      skipEmpty();
      if (idx >= lines.length) break;
      const line = lines[idx];
      const ind = indentOf(line.text, line.num);
      if (ind < seqIndent) break;
      if (ind > seqIndent) throw new Error(`${filename}:${line.num}: unexpected sequence indentation`);
      const restRaw = line.text.slice(ind);
      if (!(restRaw === "-" || restRaw.startsWith("- "))) break;
      const afterDash = stripInlineComment(restRaw === "-" ? "" : restRaw.slice(2));
      idx++;
      if (afterDash === "") arr.push(parseNode(seqIndent + 1));
      else if (/^[|>][+-]?$/.test(afterDash.trim())) arr.push(parseBlockScalar(seqIndent));
      else {
        const colonIdx = findKeyColon(afterDash);
        if (colonIdx !== -1) {
          const itemIndent = seqIndent + 2;
          const obj = {};
          const key = String(parseScalar(afterDash.slice(0, colonIdx)));
          const valStr = afterDash.slice(colonIdx + 1).trim();
          if (valStr === "") obj[key] = parseNode(itemIndent + 1);
          else if (/^[|>][+-]?$/.test(valStr)) obj[key] = parseBlockScalar(itemIndent);
          else obj[key] = parseScalar(valStr);
          arr.push(parseMapping(itemIndent, obj));
        } else {
          arr.push(parseScalar(afterDash));
        }
      }
    }
    return arr;
  };
  const parseMapping = (mapIndent, target = {}) => {
    while (true) {
      skipEmpty();
      if (idx >= lines.length) break;
      const line = lines[idx];
      const ind = indentOf(line.text, line.num);
      if (ind < mapIndent) break;
      if (ind > mapIndent) throw new Error(`${filename}:${line.num}: unexpected mapping indentation`);
      const trimmed = line.text.slice(ind);
      if (trimmed === "-" || trimmed.startsWith("- ")) break;
      const clean = stripInlineComment(trimmed);
      const colonIdx = findKeyColon(clean);
      if (colonIdx === -1) throw new Error(`${filename}:${line.num}: expected key: value, got "${trimmed}"`);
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
          } else target[key] = null;
        } else target[key] = null;
      } else if (/^[|>][+-]?$/.test(valStr)) {
        target[key] = parseBlockScalar(mapIndent);
      } else {
        target[key] = parseScalar(valStr);
      }
    }
    return target;
  };
  skipEmpty();
  return parseNode(0);
}

function collectFiles(dir, ext) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".terraform" || entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...collectFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Checks balanced {}, [], () in HCL files while ignoring comments, quoted strings, and heredocs.
 */
function assertBalancedHcl(content, relPath) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const stack = [];
  let heredocDelim = null;
  const pairs = { "{": "}", "[": "]", "(": ")" };
  const closers = new Set(["}", "]", ")"]);

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    if (heredocDelim) {
      if (line.trim() === heredocDelim) {
        heredocDelim = null;
      }
      continue;
    }

    let inString = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1];

      if (inString) {
        if (ch === "\\" && next !== undefined) {
          i++;
          continue;
        }
        if (ch === '"') inString = false;
        continue;
      }

      if (ch === "#" || (ch === "/" && next === "/")) break;
      if (ch === "<" && next === "<") {
        const match = /^<<-?([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(line.slice(i));
        if (match) {
          heredocDelim = match[1];
          break;
        }
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (pairs[ch]) {
        stack.push({ ch, line: ln + 1 });
      } else if (closers.has(ch)) {
        const top = stack.pop();
        assert.ok(top && pairs[top.ch] === ch, `${relPath}:${ln + 1}: unbalanced '${ch}'`);
      }
    }
    assert.equal(inString, false, `${relPath}:${ln + 1}: unterminated string literal`);
  }

  assert.equal(heredocDelim, null, `${relPath}: unterminated heredoc (${heredocDelim})`);
  assert.equal(stack.length, 0, `${relPath}: unclosed delimiter(s): ${JSON.stringify(stack)}`);
}

const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{12,}/,
  /sk-proj-[A-Za-z0-9_-]{12,}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  new RegExp("-----BEGIN (RSA |EC |OPENSSH )?PRIVATE " + "KEY-----"),
];

function assertNoHardcodedSecrets(text, label) {
  for (const pat of SECRET_PATTERNS) {
    assert.equal(pat.test(text), false, `${label}: detected potential hardcoded secret (${pat})`);
  }
}

function hasBinary(bin) {
  try {
    execFileSync("which", [bin], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe("Cluster Autoscaler & CSI Manifests (k8s/autoscaler/)", () => {
  it("parses gcp-mig-autoscaler.yaml with least-privilege RBAC and required MIG flags", () => {
    const file = path.join(AUTOSCALER_DIR, "gcp-mig-autoscaler.yaml");
    const raw = fs.readFileSync(file, "utf8");
    assertNoHardcodedSecrets(raw, "k8s/autoscaler/gcp-mig-autoscaler.yaml");
    const docs = parseYamlDocuments(raw, "k8s/autoscaler/gcp-mig-autoscaler.yaml");

    const sa = docs.find((d) => d.kind === "ServiceAccount");
    const cr = docs.find((d) => d.kind === "ClusterRole");
    const crb = docs.find((d) => d.kind === "ClusterRoleBinding");
    const deploy = docs.find((d) => d.kind === "Deployment");

    assert.ok(sa && cr && crb && deploy, "Missing required ServiceAccount, ClusterRole, ClusterRoleBinding, or Deployment");
    assert.equal(cr.rules.some((r) => r.resources.includes("*") || r.verbs.includes("*")), false, "ClusterRole must not use wildcards");
    assert.equal(cr.rules.some((r) => r.resources.includes("secrets")), false, "ClusterRole must not read secrets");

    const c = deploy.spec.template.spec.containers[0];
    assert.match(c.image, /^registry\.k8s\.io\/autoscaling\/cluster-autoscaler:/);
    assert.ok(c.command.includes("--cloud-provider=gce"));
    assert.ok(
      c.command.includes(
        "--nodes=${MIN_WORKERS}:${MAX_WORKERS}:https://www.googleapis.com/compute/v1/projects/${GCP_PROJECT}/zones/${GCP_ZONE}/instanceGroups/${MIG_NAME}",
      ),
    );
    assert.ok(c.command.includes("--scale-down-unneeded-time=10m"));
    assert.ok(c.command.includes("--scale-down-utilization-threshold=0.5"));
    assert.ok(c.command.includes("--skip-nodes-with-local-storage=false"));
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    assert.equal(c.securityContext.allowPrivilegeEscalation, false);
    assert.equal(deploy.spec.template.spec.nodeSelector["node-role.kubernetes.io/control-plane"], "true");
  });

  it("parses hetzner-autoscaler.yaml with --cloud-provider=hetzner and Secret-backed HCLOUD_TOKEN & HCLOUD_CLOUD_INIT", () => {
    const file = path.join(AUTOSCALER_DIR, "hetzner-autoscaler.yaml");
    const raw = fs.readFileSync(file, "utf8");
    assertNoHardcodedSecrets(raw, "k8s/autoscaler/hetzner-autoscaler.yaml");
    const docs = parseYamlDocuments(raw, "k8s/autoscaler/hetzner-autoscaler.yaml");

    const cr = docs.find((d) => d.kind === "ClusterRole");
    const deploy = docs.find((d) => d.kind === "Deployment");
    assert.ok(cr && deploy);
    assert.equal(cr.rules.some((r) => r.resources.includes("*") || r.resources.includes("secrets")), false);

    const c = deploy.spec.template.spec.containers[0];
    assert.match(c.image, /^registry\.k8s\.io\/autoscaling\/cluster-autoscaler:/);
    assert.ok(c.command.includes("--cloud-provider=hetzner"));
    assert.ok(c.command.includes("--scale-down-unneeded-time=10m"));
    assert.ok(c.command.includes("--scale-down-utilization-threshold=0.5"));
    assert.ok(c.command.includes("--skip-nodes-with-local-storage=false"));

    const envByName = new Map(c.env.map((e) => [e.name, e]));
    assert.equal(envByName.get("HCLOUD_TOKEN")?.valueFrom?.secretKeyRef?.key, "HCLOUD_TOKEN");
    assert.equal(envByName.get("HCLOUD_CLOUD_INIT")?.valueFrom?.secretKeyRef?.key, "HCLOUD_CLOUD_INIT");
    assert.equal(envByName.get("HCLOUD_TOKEN")?.value, undefined, "HCLOUD_TOKEN must never be plaintext");
  });

  it("validates storageclass-csi.yaml enforces WaitForFirstConsumer, allowVolumeExpansion=true, and reclaimPolicy=Retain", () => {
    const file = path.join(AUTOSCALER_DIR, "storageclass-csi.yaml");
    const raw = fs.readFileSync(file, "utf8");
    const docs = parseYamlDocuments(raw, "k8s/autoscaler/storageclass-csi.yaml");

    const gcpSc = docs.find((d) => d.kind === "StorageClass" && d.metadata.name === "omos-gcp-pd-balanced");
    const hzSc = docs.find((d) => d.kind === "StorageClass" && d.metadata.name === "omos-hetzner-volumes");
    assert.ok(gcpSc, "Missing omos-gcp-pd-balanced StorageClass");
    assert.ok(hzSc, "Missing omos-hetzner-volumes StorageClass");

    assert.equal(gcpSc.provisioner, "pd.csi.storage.gke.io");
    assert.equal(hzSc.provisioner, "csi.hetzner.cloud");

    for (const sc of [gcpSc, hzSc]) {
      assert.equal(sc.volumeBindingMode, "WaitForFirstConsumer");
      assert.equal(sc.allowVolumeExpansion, true);
      assert.equal(sc.reclaimPolicy, "Retain");
    }
  });

  it("verifies worker-cloud-init.sh is executable, passes bash -n, installs gVisor + 10-gvisor.toml, and labels k3s-agent", () => {
    const scriptPath = path.join(AUTOSCALER_DIR, "worker-cloud-init.sh");
    assert.ok(fs.existsSync(scriptPath), "worker-cloud-init.sh must exist");
    assert.ok((fs.statSync(scriptPath).mode & 0o111) !== 0, "worker-cloud-init.sh must be executable");

    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });

    const content = fs.readFileSync(scriptPath, "utf8");
    assertNoHardcodedSecrets(content, "k8s/autoscaler/worker-cloud-init.sh");
    for (const token of [
      "runsc",
      "containerd-shim-runsc-v1",
      "sha512sum",
      "10-gvisor.toml",
      "io.containerd.runsc.v1",
      "omos.io/workload=sandbox-browser",
      "omos.io/node-pool=sandboxes",
      "k3s-agent",
    ]) {
      assert.ok(content.includes(token), `worker-cloud-init.sh missing expected token: ${token}`);
    }
  });
});

describe("Terraform Modules & Examples (infra/terraform/)", () => {
  it("all .tf files have balanced HCL syntax and zero hardcoded secrets", () => {
    const tfFiles = collectFiles(TF_DIR, ".tf");
    assert.ok(tfFiles.length >= 13, `Expected at least 13 .tf files, found ${tfFiles.length}`);

    for (const file of tfFiles) {
      const rel = path.relative(REPO_ROOT, file);
      const content = fs.readFileSync(file, "utf8");
      assertBalancedHcl(content, rel);
      assertNoHardcodedSecrets(content, rel);
    }
  });

  it("omniseed-fleet-k8s enforces 3-origin separation, OMOS_BROWSER_ALLOW_LOCAL_FALLBACK=0, PriorityClass, autoscaler bounds, and required outputs", () => {
    const modDir = path.join(TF_DIR, "modules", "omniseed-fleet-k8s");
    const mainTf = fs.readFileSync(path.join(modDir, "main.tf"), "utf8");
    const varsTf = fs.readFileSync(path.join(modDir, "variables.tf"), "utf8");
    const outsTf = fs.readFileSync(path.join(modDir, "outputs.tf"), "utf8");

    // 3-origin separation: employee host strips /admin* -> 404, dedicated {$ADMIN_HOST}
    assert.ok(mainTf.includes("handle /admin*"));
    assert.ok(mainTf.includes('respond "Not Found" 404'));
    assert.ok(mainTf.includes("{$ADMIN_HOST} {"));

    // Gateway security invariants
    assert.ok(mainTf.includes('name  = "OMOS_RUNNER_MODE"') && mainTf.includes('value = "k8s-sandbox"'));
    assert.ok(mainTf.includes('name  = "OMOS_BROWSER_ALLOW_LOCAL_FALLBACK"') && mainTf.includes('value = "0"'));
    assert.ok(mainTf.includes("omos-control-plane-critical"));
    assert.ok(mainTf.includes("omos-sandbox-workload"));
    assert.ok(mainTf.includes('volume_binding_mode    = "WaitForFirstConsumer"'));
    assert.ok(mainTf.includes('reclaim_policy         = "Retain"'));

    // Variable validation & sensitive secrets
    assert.ok(varsTf.includes("var.autoscaler.min_workers >= 0 && var.autoscaler.max_workers >= var.autoscaler.min_workers"));
    assert.ok(varsTf.includes("sensitive   = true"));

    // Required outputs
    for (const outName of [
      "employee_url",
      "admin_url",
      "whatsapp_webhook_url",
      "namespace_system",
      "namespace_sandboxes",
      "branding",
      "channels",
      "models",
      "classifier",
    ]) {
      assert.ok(outsTf.includes(`output "${outName}"`), `omniseed-fleet-k8s missing output "${outName}"`);
    }

    // Declarative models config variable, gateway env wiring, and non-sensitive output
    assert.ok(varsTf.includes('variable "models"'), "omniseed-fleet-k8s missing models variable");
    assert.ok(mainTf.includes("models_env = concat("), "omniseed-fleet-k8s missing local.models_env");
    assert.ok(mainTf.includes("for_each = local.models_env"), "omniseed-fleet-k8s gateway missing dynamic env for models");
    for (const envKey of [
      "OMOS_MODEL",
      "OMOS_REVIEW_MODEL",
      "OMOS_CONTRACT_REVIEW_MODEL",
      "OMOS_TRUNK_CONTRACT_REVIEW",
    ]) {
      assert.ok(mainTf.includes(envKey), `omniseed-fleet-k8s missing models env ${envKey}`);
    }

    // Optional classifier/decision model config variable, validation, gateway env wiring, and output
    assert.ok(varsTf.includes('variable "classifier"'), "omniseed-fleet-k8s missing classifier variable");
    assert.ok(varsTf.includes('contains(["", "systemone", "openai"], trimspace(var.classifier.api))'), "omniseed-fleet-k8s missing classifier.api validation");
    assert.ok(varsTf.includes('contains(["", "ollaya", "heuristic"], trimspace(var.classifier.contract_select))'), "omniseed-fleet-k8s missing classifier.contract_select validation");
    assert.ok(mainTf.includes("classifier_env = concat("), "omniseed-fleet-k8s missing local.classifier_env");
    assert.ok(mainTf.includes('for_each = local.classifier_env'), "omniseed-fleet-k8s gateway missing dynamic env for classifier");
    for (const envKey of [
      "OMOS_CLASSIFIER_URL",
      "OMOS_CLASSIFIER_API",
      "OMOS_CLASSIFIER_MODEL",
      "OMOS_CONTRACT_SELECT",
      "OMOS_TOOL_SELECT",
    ]) {
      assert.ok(mainTf.includes(envKey), `omniseed-fleet-k8s missing classifier env ${envKey}`);
    }

    // Gateway /tmp EmptyDir >= 2Gi, live Fossil Litestream replication, and recursive actors/*/.fx initContainer perms
    assert.ok(
      /name\s*=\s*"tmp"[\s\S]{0,120}size_limit\s*=\s*"2Gi"/.test(mainTf),
      "omniseed-fleet-k8s gateway /tmp EmptyDir must use size_limit = 2Gi",
    );
    assert.ok(
      mainTf.includes("/data/omos-home/.fx/instances/company.fossil") &&
        mainTf.includes("/data/omos-home/.fx/instances/personal.fossil"),
      "omniseed-fleet-k8s must replicate live company.fossil and personal.fossil instances",
    );
    assert.ok(
      mainTf.includes("path: omos/instances/company.fossil") &&
        mainTf.includes("path: omos/instances/personal.fossil"),
      "omniseed-fleet-k8s must target omos/instances/{company,personal}.fossil in object storage",
    );
    assert.ok(
      mainTf.includes("meta-path: /tmp/litestream-meta/company") &&
        mainTf.includes("meta-path: /tmp/litestream-meta/personal") &&
        mainTf.includes("meta-path: /tmp/litestream-meta/actor-%s"),
      "omniseed-fleet-k8s must keep Litestream meta-path under /tmp/litestream-meta/",
    );
    assert.equal(
      mainTf.includes("/data/workspace/omos/omos.fossil") || mainTf.includes("threads.sqlite"),
      false,
      "omniseed-fleet-k8s must not reference stale omos.fossil or threads.sqlite paths",
    );
    assert.ok(
      mainTf.includes("/data/omos-home/actors/*/.fx/instances/personal.fossil") &&
        mainTf.includes("/tmp/litestream-runtime.yml") &&
        mainTf.includes("path: omos/actors/%s/personal.fossil"),
      "omniseed-fleet-k8s litestream sidecar must dynamically discover per-actor personal.fossil DBs",
    );
    assert.ok(
      /name\s*=\s*"litestream"[\s\S]*?mount_path\s*=\s*"\/tmp"/.test(mainTf),
      "omniseed-fleet-k8s litestream sidecar must mount /tmp",
    );
    const tfRestoreIdx = mainTf.indexOf(
      "litestream restore -config /etc/litestream/litestream.yml -if-replica-exists -if-db-not-exists /data/omos-home/.fx/instances/company.fossil",
    );
    const tfChmodIdx = mainTf.indexOf("chmod 0700 /data/omos-home/.fx/instances");
    assert.ok(
      tfRestoreIdx > 0 && tfChmodIdx > tfRestoreIdx,
      "omniseed-fleet-k8s litestream-restore must restore company.fossil before locking 0700/0600 permissions",
    );
    assert.ok(
      mainTf.includes("/data/omos-home/actors/*/.fx"),
      "omniseed-fleet-k8s gateway initContainer must lock /data/omos-home/actors/*/.fx",
    );
    assert.ok(
      mainTf.includes('find "$fx_root" -type d -exec chmod g-s {} +') &&
        mainTf.includes('find "$fx_root" -type d -exec chmod 0700 {} +') &&
        mainTf.includes('find "$fx_root" -type f -exec chmod 0600 {} +'),
      "omniseed-fleet-k8s gateway initContainer must recursively apply g-s, 0700, and 0600",
    );

    // 11-field branding variable, ConfigMap, and env_from mounts on gateway, telegram-bot, whatsapp-bot
    assert.ok(varsTf.includes('variable "branding"'), "omniseed-fleet-k8s missing branding variable");
    assert.ok(varsTf.includes("^#[0-9a-fA-F]{6}$"), "omniseed-fleet-k8s missing strict hex validation");
    assert.ok(mainTf.includes('resource "kubernetes_config_map_v1" "branding_defaults"'));
    assert.ok(mainTf.includes('name      = "omos-branding-defaults"'));
    for (const key of [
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
    ]) {
      assert.ok(mainTf.includes(key), `omniseed-fleet-k8s branding_defaults missing key ${key}`);
    }
    const brandingMounts = mainTf.match(/name = kubernetes_config_map_v1\.branding_defaults\.metadata\[0\]\.name/g) || [];
    assert.equal(
      brandingMounts.length,
      3,
      `Expected branding_defaults mounted via env_from on gateway, telegram-bot, and whatsapp-bot (found ${brandingMounts.length})`,
    );

    // Typed channels variable, validation, omos-channels-config ConfigMap, provider Secrets, and non-sensitive output
    assert.ok(varsTf.includes('variable "channels"'), "omniseed-fleet-k8s missing typed channels variable");
    assert.ok(
      varsTf.includes('contains(["owner_only", "shared", "guest"], var.channels.telegram.group_trust_mode)'),
      "omniseed-fleet-k8s missing telegram.group_trust_mode validation",
    );
    assert.ok(
      varsTf.includes('contains(["vonage", "meta", "twilio"], var.channels.whatsapp.provider)'),
      "omniseed-fleet-k8s missing whatsapp.provider validation",
    );
    assert.ok(mainTf.includes('resource "kubernetes_config_map_v1" "channels_config"'));
    assert.ok(mainTf.includes('name      = "omos-channels-config"'));
    for (const key of [
      "OMOS_TELEGRAM_ENABLED",
      "OMOS_TELEGRAM_BOT_USERNAME",
      "OMOS_TELEGRAM_GROUP_TRUST_MODE",
      "OMOS_TELEGRAM_PROACTIVE_CHECKINS",
      "OMOS_WHATSAPP_ENABLED",
      "OMOS_WHATSAPP_PROVIDER",
      "OMOS_WHATSAPP_DISPLAY_NUMBER",
      "OMOS_WHATSAPP_WEBHOOK_URL",
      "OMOS_WHATSAPP_PROACTIVE_CHECKINS",
    ]) {
      assert.ok(mainTf.includes(key), `omniseed-fleet-k8s channels_config missing key ${key}`);
    }
    const channelsMounts = mainTf.match(/name = kubernetes_config_map_v1\.channels_config\.metadata\[0\]\.name/g) || [];
    assert.equal(
      channelsMounts.length,
      3,
      `Expected channels_config mounted via env_from on gateway, telegram-bot, and whatsapp-bot (found ${channelsMounts.length})`,
    );
    const ipv4FirstMatches = mainTf.match(/value\s*=\s*"--dns-result-order=ipv4first"/g) || [];
    assert.equal(
      ipv4FirstMatches.length,
      2,
      `Expected NODE_OPTIONS=--dns-result-order=ipv4first on both telegram-bot and whatsapp-bot in omniseed-fleet-k8s (found ${ipv4FirstMatches.length})`,
    );
    for (const secretKey of [
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_ALLOWED_USER_ID",
      "WHATSAPP_PROVIDER",
      "VONAGE_API_KEY",
      "VONAGE_API_SECRET",
      "VONAGE_APPLICATION_ID",
      "VONAGE_PRIVATE_KEY",
      "VONAGE_WHATSAPP_NUMBER",
      "VONAGE_SANDBOX",
      "VONAGE_SIGNATURE_SECRET",
      "META_WHATSAPP_TOKEN",
      "META_PHONE_NUMBER_ID",
      "META_VERIFY_TOKEN",
      "META_APP_SECRET",
      "TWILIO_ACCOUNT_SID",
      "TWILIO_AUTH_TOKEN",
      "TWILIO_WHATSAPP_FROM",
    ]) {
      assert.ok(mainTf.includes(secretKey), `omniseed-fleet-k8s missing channel secret key ${secretKey}`);
    }

    // Ensure channels_output local never exposes any credential field
    const channelsOutBlock = mainTf.match(/channels_output\s*=\s*\{[\s\S]*?\n  \}/)?.[0] || "";
    assert.ok(channelsOutBlock.length > 0, "omniseed-fleet-k8s missing channels_output local");
    for (const forbidden of [
      "bot_token",
      "api_key",
      "api_secret",
      "private_key",
      "signature_secret",
      "access_token",
      "verify_token",
      "app_secret",
      "auth_token",
      "allowed_user_id",
    ]) {
      assert.equal(
        channelsOutBlock.includes(forbidden),
        false,
        `channels_output must never leak sensitive field ${forbidden}`,
      );
    }
  });

  it("omniseed-gcp and omniseed-hetzner enforce min_workers..max_workers bounds, branding, channels, kube-env, and expose autoscaler_config", () => {
    for (const mod of ["omniseed-gcp", "omniseed-hetzner"]) {
      const modDir = path.join(TF_DIR, "modules", mod);
      const varsTf = fs.readFileSync(path.join(modDir, "variables.tf"), "utf8");
      const mainTf = fs.readFileSync(path.join(modDir, "main.tf"), "utf8");
      const outsTf = fs.readFileSync(path.join(modDir, "outputs.tf"), "utf8");

      assert.ok(varsTf.includes('variable "min_workers"'), `${mod} missing min_workers`);
      assert.ok(varsTf.includes('variable "max_workers"'), `${mod} missing max_workers`);
      assert.ok(varsTf.includes("var.max_workers >= var.min_workers"), `${mod} missing min/max validation`);
      assert.ok(varsTf.includes('variable "branding"'), `${mod} missing branding variable`);
      assert.ok(varsTf.includes("^#[0-9a-fA-F]{6}$"), `${mod} missing branding hex color validation`);
      assert.ok(varsTf.includes('variable "channels"'), `${mod} missing channels metadata variable`);
      assert.ok(
        varsTf.includes('contains(["owner_only", "shared", "guest"], var.channels.telegram.group_trust_mode)'),
        `${mod} missing channels.telegram.group_trust_mode validation`,
      );
      assert.ok(
        varsTf.includes('contains(["vonage", "meta", "twilio"], var.channels.whatsapp.provider)'),
        `${mod} missing channels.whatsapp.provider validation`,
      );
      assert.ok(mainTf.includes("worker-cloud-init.sh"), `${mod} must reference worker-cloud-init.sh`);
      assert.ok(outsTf.includes('output "autoscaler_config"'), `${mod} missing autoscaler_config output`);
      assert.ok(outsTf.includes('output "storage_class_name"'), `${mod} missing storage_class_name output`);
      assert.ok(outsTf.includes('output "branding"'), `${mod} missing branding output`);
      assert.ok(outsTf.includes('output "channels"'), `${mod} missing channels output`);
    }

    const gcpMain = fs.readFileSync(path.join(TF_DIR, "modules", "omniseed-gcp", "main.tf"), "utf8");
    assert.ok(gcpMain.includes("kube-env"), "omniseed-gcp worker template missing kube-env metadata");
    assert.ok(gcpMain.includes("KUBELET_TEST_ARGS:"), "omniseed-gcp kube-env missing KUBELET_TEST_ARGS");
    assert.ok(
      gcpMain.includes(
        "AUTOSCALER_ENV_VARS: node_labels=omos.io/workload=sandbox-browser,omos.io/node-pool=sandboxes;os=linux;os_distribution=ubuntu",
      ),
      "omniseed-gcp kube-env missing AUTOSCALER_ENV_VARS",
    );

    const acmeMain = fs.readFileSync(path.join(TF_DIR, "examples", "acme-gcp", "main.tf"), "utf8");
    const acmeReadme = fs.readFileSync(path.join(TF_DIR, "examples", "acme-gcp", "README.md"), "utf8");
    assert.match(acmeMain, /public_host\s*=\s*"app\.acme\.example\.com"/);
    assert.match(acmeMain, /admin_host\s*=\s*"admin\.acme\.example\.com"/);
    assert.match(acmeMain, /channels\s*=\s*\{/);
    assert.match(acmeMain, /provider\s*=\s*"vonage"/);
    assert.match(acmeMain, /vonage\s*=\s*\{/);
    assert.ok(acmeMain.includes('bot_username       = "AcmeAssistantBot"'));
    assert.ok(acmeMain.includes('output "channels"'));
    assert.ok(acmeMain.includes('company_name     = "Acme Legal"'));
    assert.ok(acmeMain.includes('accent_color     = "#1e4d3a"'));
    assert.ok(acmeMain.includes('tagline          = "Private AI workspace for modern teams"'));
    assert.ok(acmeMain.includes('support_email    = "support@acme.example.com"'));
    assert.ok(acmeReadme.includes("terraform init"));
    assert.ok(acmeReadme.includes("terraform apply"));
    assert.ok(acmeReadme.includes("/brand set"));
    assert.ok(acmeReadme.includes("omos-channels-config"));
  });

  it("deploy/k8s/base/control-plane.yaml defines omos-branding-defaults and omos-channels-config mounted on gateway, telegram-bot, and whatsapp-bot", () => {
    const cpFile = path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml");
    const raw = fs.readFileSync(cpFile, "utf8");
    const docs = parseYamlDocuments(raw, "deploy/k8s/base/control-plane.yaml");

    const cm = docs.find((d) => d.kind === "ConfigMap" && d.metadata?.name === "omos-branding-defaults");
    assert.ok(cm, "Missing ConfigMap omos-branding-defaults in k8s/base/control-plane.yaml");
    assert.equal(cm.metadata.namespace, "omos-system");

    const expectedDefaults = {
      OMOS_COMPANY_NAME: "OmniSeed",
      OMOS_ASSISTANT_NAME: "OmniSeed",
      OMOS_BRAND_TAGLINE: "Private AI Workspace",
      OMOS_BRAND_LOGO_URL: "",
      OMOS_BRAND_FAVICON_URL: "",
      OMOS_BRAND_ACCENT: "#1e4d3a",
      OMOS_BRAND_SURFACE: "#f8f7f4",
      OMOS_BRAND_WELCOME_HEADLINE: "",
      OMOS_BRAND_WELCOME_SUBTEXT: "",
      OMOS_BRAND_CHANNEL_GREETING: "",
      OMOS_BRAND_SUPPORT_EMAIL: "",
    };
    for (const [key, val] of Object.entries(expectedDefaults)) {
      assert.equal(cm.data[key], val, `omos-branding-defaults.${key} mismatch`);
    }

    const chCm = docs.find((d) => d.kind === "ConfigMap" && d.metadata?.name === "omos-channels-config");
    assert.ok(chCm, "Missing ConfigMap omos-channels-config in k8s/base/control-plane.yaml");
    assert.equal(chCm.metadata.namespace, "omos-system");

    const expectedChannelDefaults = {
      OMOS_TELEGRAM_ENABLED: "1",
      OMOS_TELEGRAM_BOT_USERNAME: "",
      OMOS_TELEGRAM_GROUP_TRUST_MODE: "owner_only",
      OMOS_TELEGRAM_PROACTIVE_CHECKINS: "1",
      OMOS_WHATSAPP_ENABLED: "1",
      OMOS_WHATSAPP_PROVIDER: "vonage",
      OMOS_WHATSAPP_DISPLAY_NUMBER: "",
      OMOS_WHATSAPP_WEBHOOK_URL: "",
      OMOS_WHATSAPP_PROACTIVE_CHECKINS: "1",
    };
    for (const [key, val] of Object.entries(expectedChannelDefaults)) {
      assert.equal(chCm.data[key], val, `omos-channels-config.${key} mismatch`);
    }

    for (const [kind, name] of [
      ["StatefulSet", "gateway"],
      ["Deployment", "telegram-bot"],
      ["Deployment", "whatsapp-bot"],
    ]) {
      const workload = docs.find((d) => d.kind === kind && d.metadata?.name === name);
      assert.ok(workload, `Missing ${kind}/${name}`);
      const container = workload.spec.template.spec.containers.find((c) => c.name === name);
      assert.ok(container, `Missing container ${name}`);
      const hasBrandMount = (container.envFrom || []).some(
        (ef) => ef.configMapRef?.name === "omos-branding-defaults" && ef.configMapRef?.optional === true,
      );
      assert.equal(hasBrandMount, true, `${name} must mount omos-branding-defaults via optional envFrom`);
      const hasChannelsMount = (container.envFrom || []).some(
        (ef) => ef.configMapRef?.name === "omos-channels-config" && ef.configMapRef?.optional === true,
      );
      assert.equal(hasChannelsMount, true, `${name} must mount omos-channels-config via optional envFrom`);
      if (name === "telegram-bot" || name === "whatsapp-bot") {
        const botEnv = new Map((container.env || []).map((e) => [e.name, e.value]));
        assert.equal(
          botEnv.get("NODE_OPTIONS"),
          "--dns-result-order=ipv4first",
          `control-plane.yaml ${name} must set NODE_OPTIONS=--dns-result-order=ipv4first`,
        );
      }
    }

    // Gateway container in base control-plane.yaml exposes optional models & classifier env vars with safe defaults
    const gwWorkload = docs.find((d) => d.kind === "StatefulSet" && d.metadata?.name === "gateway");
    const gwContainer = gwWorkload.spec.template.spec.containers.find((c) => c.name === "gateway");
    const gwEnv = new Map((gwContainer.env || []).map((e) => [e.name, e.value]));
    assert.equal(gwEnv.get("OMOS_TRUNK_CONTRACT_REVIEW"), "1", "control-plane.yaml gateway OMOS_TRUNK_CONTRACT_REVIEW must default to 1");
    for (const key of [
      "OMOS_MODEL",
      "OMOS_REVIEW_MODEL",
      "OMOS_CONTRACT_REVIEW_MODEL",
      "OMOS_CLASSIFIER_URL",
      "OMOS_CLASSIFIER_API",
      "OMOS_CLASSIFIER_MODEL",
      "OMOS_CONTRACT_SELECT",
      "OMOS_TOOL_SELECT",
    ]) {
      assert.equal(gwEnv.has(key), true, `control-plane.yaml gateway missing optional env ${key}`);
      assert.equal(gwEnv.get(key), "", `control-plane.yaml gateway ${key} should default to empty string`);
    }
    const gwTmpVol = (gwWorkload.spec.template.spec.volumes || []).find((v) => v.name === "tmp");
    assert.equal(gwTmpVol?.emptyDir?.sizeLimit, "2Gi", "control-plane.yaml gateway /tmp emptyDir sizeLimit must be 2Gi");
    const gwInitContainer = gwWorkload.spec.template.spec.initContainers.find((c) => c.name === "litestream-restore");
    const gwInitArgs = gwInitContainer.args.join("\n");
    assert.ok(
      gwInitArgs.includes("/data/omos-home/actors/*/.fx"),
      "control-plane.yaml gateway initContainer must lock /data/omos-home/actors/*/.fx",
    );
    assert.ok(
      gwInitArgs.includes("/data/omos-home/.fx/instances/company.fossil") &&
        gwInitArgs.includes("/data/omos-home/.fx/instances/personal.fossil"),
      "control-plane.yaml gateway initContainer must restore live company.fossil and personal.fossil",
    );
    assert.equal(
      gwInitArgs.includes("/data/workspace/omos/omos.fossil") || gwInitArgs.includes("threads.sqlite"),
      false,
      "control-plane.yaml gateway initContainer must not restore stale legacy DB paths",
    );
    assert.ok(
      (gwInitContainer.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"),
      "control-plane.yaml litestream-restore must mount /tmp",
    );
    const gwLitestream = gwWorkload.spec.template.spec.containers.find((c) => c.name === "litestream");
    const gwLitestreamArgs = gwLitestream.args.join("\n");
    assert.ok(
      gwLitestreamArgs.includes("/data/omos-home/actors/*/.fx/instances/personal.fossil") &&
        gwLitestreamArgs.includes("/tmp/litestream-runtime.yml") &&
        gwLitestreamArgs.includes("meta-path: /tmp/litestream-meta/actor-%s"),
      "control-plane.yaml litestream sidecar must dynamically discover per-actor personal.fossil DBs",
    );
    assert.ok(
      (gwLitestream.volumeMounts || []).some((m) => m.name === "tmp" && m.mountPath === "/tmp"),
      "control-plane.yaml litestream sidecar must mount /tmp",
    );
  });

  it("passes `terraform fmt -check -recursive` when terraform CLI is installed", () => {
    if (!hasBinary("terraform")) {
      return;
    }
    execFileSync("terraform", ["fmt", "-check", "-recursive", TF_DIR], { stdio: "pipe" });
  });
});

describe("Pulumi TypeScript Package Integrity (infra/pulumi/)", () => {
  it("has valid package.json, tsconfig.json, zero hardcoded secrets, and clean TypeScript syntax", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PULUMI_DIR, "package.json"), "utf8"));
    const tsconfig = JSON.parse(fs.readFileSync(path.join(PULUMI_DIR, "tsconfig.json"), "utf8"));

    assert.equal(pkg.name, "@omniseed/pulumi");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.peerDependenciesMeta["@pulumi/pulumi"].optional, true);
    assert.equal(pkg.peerDependenciesMeta["@pulumi/gcp"].optional, true);
    assert.equal(pkg.peerDependenciesMeta["@pulumi/hcloud"].optional, true);
    assert.equal(pkg.peerDependenciesMeta["@pulumi/kubernetes"].optional, true);
    assert.equal(tsconfig.compilerOptions.strict, true);

    const tsFiles = collectFiles(path.join(PULUMI_DIR, "src"), ".ts");
    assert.deepEqual(
      tsFiles.map((f) => path.basename(f)),
      ["fleet.ts", "gcp.ts", "hetzner.ts", "index.ts", "k8s.ts"],
    );

    for (const f of tsFiles) {
      assertNoHardcodedSecrets(fs.readFileSync(f, "utf8"), path.relative(REPO_ROOT, f));
    }

    // Dynamic import verifies Node v22 parses & executes every TS module cleanly
    const mod = await import(path.join(PULUMI_DIR, "src", "index.ts"));
    assert.equal(typeof mod.OmniSeedFleet, "function");
    assert.equal(typeof mod.buildGcpFleetResources, "function");
    assert.equal(typeof mod.buildHetznerFleetResources, "function");
    assert.equal(typeof mod.buildK8sFleetResources, "function");

    if (hasBinary("tsc")) {
      execFileSync("tsc", ["--noEmit", "-p", path.join(PULUMI_DIR, "tsconfig.json")], { stdio: "pipe" });
    }
  });
});

describe("Caddyfile v2.8+ Clean Proxy Directives", () => {
  it("omits redundant header_up X-Forwarded-Host {host} across Terraform, K8s, Docker, and Pulumi Caddyfiles while preserving telegram-bot and gateway upstreams", () => {
    const targets = [
      path.join(DEPLOY_DIR, "terraform", "modules", "omniseed-fleet-k8s", "main.tf"),
      path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"),
      path.join(DEPLOY_DIR, "docker", "Caddyfile"),
      path.join(DEPLOY_DIR, "pulumi", "src", "k8s.ts"),
    ];
    for (const filePath of targets) {
      const rel = path.relative(REPO_ROOT, filePath);
      const text = fs.readFileSync(filePath, "utf8");
      assert.equal(
        text.includes("header_up X-Forwarded-Host"),
        false,
        `${rel}: must not specify redundant header_up X-Forwarded-Host (Caddy v2.8+ sets X-Forwarded-Host automatically on reverse_proxy and forward_auth)`,
      );
      assert.ok(
        text.includes("reverse_proxy telegram-bot:8090"),
        `${rel}: must still reverse_proxy telegram-bot:8090`,
      );
      assert.ok(
        text.includes("forward_auth telegram-bot:8090"),
        `${rel}: must still forward_auth telegram-bot:8090`,
      );
      assert.ok(
        text.includes("reverse_proxy gateway:3220"),
        `${rel}: must still reverse_proxy gateway:3220`,
      );
    }
  });

  it("formats all Caddyfile templates canonically (tab indentation, zero consecutive blank lines, single trailing newline)", async () => {
    function assertCanonicalCaddyfile(text, label) {
      assert.ok(text.endsWith("\n"), `${label}: must end with a single trailing newline`);
      assert.equal(text.endsWith("\n\n"), false, `${label}: must not end with trailing blank line`);
      let nesting = 0;
      let prevBlank = false;
      const lines = text.slice(0, -1).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNo = i + 1;
        if (line === "") {
          assert.equal(prevBlank, false, `${label}:${lineNo}: consecutive blank lines are not allowed`);
          prevBlank = true;
          continue;
        }
        prevBlank = false;
        assert.equal(line.replace(/[ \t]+$/, ""), line, `${label}:${lineNo}: trailing whitespace is not allowed`);
        const stripped = line.replace(/^[ \t]+/, "");
        const indent = line.slice(0, line.length - stripped.length);
        if (stripped.startsWith("}")) {
          nesting = Math.max(0, nesting - 1);
        }
        assert.equal(
          indent,
          "\t".repeat(nesting),
          `${label}:${lineNo}: expected ${nesting} tab(s), got ${JSON.stringify(indent)} (${stripped.slice(0, 40)})`,
        );
        if (!stripped.startsWith("#")) {
          const code = stripped.split(" #", 1)[0].trimEnd();
          if (code.endsWith("{")) {
            nesting += 1;
          }
        }
      }
      assert.equal(nesting, 0, `${label}: unbalanced braces (final nesting=${nesting})`);
    }

    // 1. deploy/docker/Caddyfile
    assertCanonicalCaddyfile(
      fs.readFileSync(path.join(DEPLOY_DIR, "docker", "Caddyfile"), "utf8"),
      "deploy/docker/Caddyfile",
    );

    // 2. deploy/k8s/base/control-plane.yaml ConfigMap caddy-config
    const cpDocs = parseYamlDocuments(
      fs.readFileSync(path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"), "utf8"),
      "deploy/k8s/base/control-plane.yaml",
    );
    const caddyCm = cpDocs.find((d) => d.kind === "ConfigMap" && d.metadata?.name === "caddy-config");
    assert.ok(caddyCm?.data?.Caddyfile, "Missing caddy-config Caddyfile");
    assertCanonicalCaddyfile(caddyCm.data.Caddyfile, "deploy/k8s/base/control-plane.yaml");

    // 3. deploy/terraform/modules/omniseed-fleet-k8s/main.tf (with & without admin_allowed_cidrs)
    const tfMain = fs.readFileSync(
      path.join(TF_DIR, "modules", "omniseed-fleet-k8s", "main.tf"),
      "utf8",
    );
    const tfMatch = /caddyfile = <<-CADDY\n([\s\S]*?)\n  CADDY/.exec(tfMain);
    assert.ok(tfMatch?.[1], "Missing caddyfile heredoc in main.tf");
    const tfBase =
      tfMatch[1]
        .split("\n")
        .map((l) => (l.startsWith("    ") ? l.slice(4) : l))
        .join("\n") + "\n";
    assertCanonicalCaddyfile(
      tfBase
        .replace("${local.acme_email_block}", "")
        .replace("${local.admin_cidr_block}", ""),
      "deploy/terraform/modules/omniseed-fleet-k8s/main.tf (empty CIDRs)",
    );
    assertCanonicalCaddyfile(
      tfBase
        .replace("${local.acme_email_block}", "\n\temail ops@example.com")
        .replace(
          "${local.admin_cidr_block}",
          '\n\n\t@blocked not remote_ip 10.0.0.0/8\n\trespond @blocked "Forbidden" 403',
        ),
      "deploy/terraform/modules/omniseed-fleet-k8s/main.tf (with CIDRs + ACME email)",
    );

    // 4. deploy/pulumi/src/k8s.ts renderCaddyfile (with & without adminAllowedCidrs)
    const { renderCaddyfile, resolveFleetConfig } = await import(path.join(PULUMI_DIR, "src", "k8s.ts"));
    assertCanonicalCaddyfile(
      renderCaddyfile(resolveFleetConfig("fmt-empty", { cloud: "kubernetes", publicHost: "app.example.com" })),
      "deploy/pulumi/src/k8s.ts (empty CIDRs)",
    );
    assertCanonicalCaddyfile(
      renderCaddyfile(
        resolveFleetConfig("fmt-cidrs", {
          cloud: "kubernetes",
          publicHost: "app.example.com",
          adminAllowedCidrs: ["10.0.0.0/8", "192.168.0.0/16"],
        }),
      ),
      "deploy/pulumi/src/k8s.ts (with CIDRs)",
    );
  });

  it("configures SSE flush_interval -1 and quiets benign reverse_proxy client-disconnect warns without hiding ERROR logs across all 4 Caddyfiles", async () => {
    function assertSseAndLogHygiene(text, label) {
      assert.ok(
        text.includes("exclude http.handlers.reverse_proxy"),
        `${label}: default logger must exclude http.handlers.reverse_proxy so benign client-abort warns are routed to the ERROR-level logger`,
      );
      assert.ok(
        text.includes("include http.handlers.reverse_proxy") && text.includes("level ERROR"),
        `${label}: reverse_proxy logger must include http.handlers.reverse_proxy at level ERROR (keeping 5xx/upstream errors visible)`,
      );
      assert.ok(
        text.includes("path /api/host/events /api/chat"),
        `${label}: must explicitly match SSE paths /api/host/events and /api/chat`,
      );
      assert.ok(
        text.includes("flush_interval -1"),
        `${label}: SSE proxy routes must set flush_interval -1 for zero-buffer streaming`,
      );
    }

    assertSseAndLogHygiene(
      fs.readFileSync(path.join(DEPLOY_DIR, "docker", "Caddyfile"), "utf8"),
      "deploy/docker/Caddyfile",
    );

    const cpDocs = parseYamlDocuments(
      fs.readFileSync(path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"), "utf8"),
      "deploy/k8s/base/control-plane.yaml",
    );
    const caddyCm = cpDocs.find((d) => d.kind === "ConfigMap" && d.metadata?.name === "caddy-config");
    assertSseAndLogHygiene(caddyCm.data.Caddyfile, "deploy/k8s/base/control-plane.yaml");

    const tfMain = fs.readFileSync(
      path.join(TF_DIR, "modules", "omniseed-fleet-k8s", "main.tf"),
      "utf8",
    );
    const tfMatch = /caddyfile = <<-CADDY\n([\s\S]*?)\n  CADDY/.exec(tfMain);
    assertSseAndLogHygiene(tfMatch[1], "deploy/terraform/modules/omniseed-fleet-k8s/main.tf");

    const { renderCaddyfile, resolveFleetConfig } = await import(path.join(PULUMI_DIR, "src", "k8s.ts"));
    assertSseAndLogHygiene(
      renderCaddyfile(resolveFleetConfig("sse-check", { cloud: "kubernetes", publicHost: "app.example.com" })),
      "deploy/pulumi/src/k8s.ts",
    );
  });

  it("persists Caddy /data ACME certificates on a 1Gi ReadWriteOnce caddy-data PVC with Recreate strategy across K8s base, Terraform, and Pulumi", async () => {
    // 1. K8s base control-plane.yaml
    const cpDocs = parseYamlDocuments(
      fs.readFileSync(path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"), "utf8"),
      "deploy/k8s/base/control-plane.yaml",
    );
    const caddyPvc = cpDocs.find((d) => d.kind === "PersistentVolumeClaim" && d.metadata?.name === "caddy-data");
    assert.ok(caddyPvc, "control-plane.yaml missing PersistentVolumeClaim caddy-data");
    assert.deepEqual(caddyPvc.spec?.accessModes, ["ReadWriteOnce"]);
    assert.equal(caddyPvc.spec?.resources?.requests?.storage, "1Gi");
    const caddyDeploy = cpDocs.find((d) => d.kind === "Deployment" && d.metadata?.name === "caddy");
    assert.ok(caddyDeploy, "control-plane.yaml missing Deployment caddy");
    assert.equal(caddyDeploy.spec?.strategy?.type, "Recreate");
    const k8sMount = caddyDeploy.spec?.template?.spec?.containers?.[0]?.volumeMounts?.find((m) => m.name === "caddy-data");
    assert.equal(k8sMount?.mountPath, "/data");
    const k8sVol = caddyDeploy.spec?.template?.spec?.volumes?.find((v) => v.name === "caddy-data");
    assert.equal(k8sVol?.persistentVolumeClaim?.claimName, "caddy-data");

    // 2. Terraform omniseed-fleet-k8s/main.tf
    const tfMain = fs.readFileSync(
      path.join(TF_DIR, "modules", "omniseed-fleet-k8s", "main.tf"),
      "utf8",
    );
    assert.match(
      tfMain,
      /resource\s+"kubernetes_persistent_volume_claim_v1"\s+"caddy_data"[\s\S]*?name\s*=\s*"caddy-data"[\s\S]*?access_modes\s*=\s*\["ReadWriteOnce"\][\s\S]*?storage\s*=\s*"1Gi"/,
      "main.tf missing 1Gi ReadWriteOnce kubernetes_persistent_volume_claim_v1.caddy_data",
    );
    const tfCaddyBlock = /resource\s+"kubernetes_deployment_v1"\s+"caddy"\s*\{[\s\S]*?\n\}/.exec(tfMain)?.[0] || "";
    assert.ok(tfCaddyBlock, "main.tf missing kubernetes_deployment_v1.caddy");
    assert.match(tfCaddyBlock, /strategy\s*\{\s*type\s*=\s*"Recreate"\s*\}/, "Terraform caddy deployment must use Recreate strategy");
    assert.match(tfCaddyBlock, /name\s*=\s*"caddy-data"[\s\S]*?mount_path\s*=\s*"\/data"/, "Terraform caddy must mount caddy-data at /data");
    assert.match(
      tfCaddyBlock,
      /name\s*=\s*"caddy-data"[\s\S]*?persistent_volume_claim\s*\{\s*claim_name\s*=\s*kubernetes_persistent_volume_claim_v1\.caddy_data\.metadata\[0\]\.name\s*\}/,
      "Terraform caddy-data volume must reference kubernetes_persistent_volume_claim_v1.caddy_data",
    );

    // 3. Pulumi deploy/pulumi/src/k8s.ts
    const { buildK8sFleetResources } = await import(path.join(PULUMI_DIR, "src", "index.ts"));
    const resources = buildK8sFleetResources("caddy-pvc-check", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
    });
    const pulumiPvc = resources.find(
      (r) => r.provider === "kubernetes" && r.kind === "PersistentVolumeClaim" && r.properties?.metadata?.name === "caddy-data",
    );
    assert.ok(pulumiPvc, "Pulumi missing PersistentVolumeClaim caddy-data");
    assert.deepEqual(pulumiPvc.properties.spec.accessModes, ["ReadWriteOnce"]);
    assert.equal(pulumiPvc.properties.spec.resources.requests.storage, "1Gi");
    const pulumiCaddy = resources.find(
      (r) => r.provider === "kubernetes" && r.kind === "Deployment" && r.properties?.metadata?.name === "caddy",
    );
    assert.ok(pulumiCaddy, "Pulumi missing Deployment caddy");
    assert.equal(pulumiCaddy.properties.spec.strategy.type, "Recreate");
    const pulumiMount = pulumiCaddy.properties.spec.template.spec.containers[0].volumeMounts.find((m) => m.name === "caddy-data");
    assert.equal(pulumiMount?.mountPath, "/data");
    const pulumiVol = pulumiCaddy.properties.spec.template.spec.volumes.find((v) => v.name === "caddy-data");
    assert.equal(pulumiVol?.persistentVolumeClaim?.claimName, "caddy-data");
  });

  it("sets Strict-Transport-Security (HSTS) on both employee and admin HTTPS site blocks across all 4 Caddyfiles", async () => {
    const HSTS_LINE =
      '\theader Strict-Transport-Security "max-age=31536000; includeSubDomains"';

    function assertHstsInBothSites(text, label) {
      const publicStart = text.indexOf("{$PUBLIC_HOST} {");
      const adminStart = text.indexOf("{$ADMIN_HOST} {");
      assert.ok(publicStart >= 0, `${label}: missing {$PUBLIC_HOST} site block`);
      assert.ok(adminStart > publicStart, `${label}: missing {$ADMIN_HOST} site block`);
      const publicBlock = text.slice(publicStart, adminStart);
      const adminBlock = text.slice(adminStart);
      assert.ok(
        publicBlock.includes(HSTS_LINE),
        `${label}: {$PUBLIC_HOST} block must include canonical HSTS header directive`,
      );
      assert.ok(
        adminBlock.includes(HSTS_LINE),
        `${label}: {$ADMIN_HOST} block must include canonical HSTS header directive`,
      );
    }

    assertHstsInBothSites(
      fs.readFileSync(path.join(DEPLOY_DIR, "docker", "Caddyfile"), "utf8"),
      "deploy/docker/Caddyfile",
    );

    const cpDocs = parseYamlDocuments(
      fs.readFileSync(path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"), "utf8"),
      "deploy/k8s/base/control-plane.yaml",
    );
    const caddyCm = cpDocs.find((d) => d.kind === "ConfigMap" && d.metadata?.name === "caddy-config");
    assertHstsInBothSites(caddyCm.data.Caddyfile, "deploy/k8s/base/control-plane.yaml");

    const tfMain = fs.readFileSync(
      path.join(TF_DIR, "modules", "omniseed-fleet-k8s", "main.tf"),
      "utf8",
    );
    const tfMatch = /caddyfile = <<-CADDY\n([\s\S]*?)\n  CADDY/.exec(tfMain);
    assertHstsInBothSites(tfMatch[1], "deploy/terraform/modules/omniseed-fleet-k8s/main.tf");

    const { renderCaddyfile, resolveFleetConfig } = await import(path.join(PULUMI_DIR, "src", "k8s.ts"));
    assertHstsInBothSites(
      renderCaddyfile(resolveFleetConfig("hsts-check", { cloud: "kubernetes", publicHost: "app.example.com" })),
      "deploy/pulumi/src/k8s.ts",
    );
  });

  it("enforces Recreate rollout strategy on telegram-bot across K8s base, Terraform, and Pulumi to prevent dual-poller getUpdates conflicts", async () => {
    // 1. K8s base control-plane.yaml
    const cpDocs = parseYamlDocuments(
      fs.readFileSync(path.join(DEPLOY_DIR, "k8s", "base", "control-plane.yaml"), "utf8"),
      "deploy/k8s/base/control-plane.yaml",
    );
    const k8sTg = cpDocs.find((d) => d.kind === "Deployment" && d.metadata?.name === "telegram-bot");
    assert.ok(k8sTg, "control-plane.yaml missing Deployment telegram-bot");
    assert.equal(k8sTg.spec?.strategy?.type, "Recreate");

    // 2. Terraform omniseed-fleet-k8s/main.tf
    const tfMain = fs.readFileSync(
      path.join(TF_DIR, "modules", "omniseed-fleet-k8s", "main.tf"),
      "utf8",
    );
    const tfTgBlock = /resource\s+"kubernetes_deployment_v1"\s+"telegram_bot"\s*\{[\s\S]*?\n\}/.exec(tfMain)?.[0] || "";
    assert.ok(tfTgBlock, "main.tf missing kubernetes_deployment_v1.telegram_bot");
    assert.match(
      tfTgBlock,
      /strategy\s*\{\s*type\s*=\s*"Recreate"\s*\}/,
      "Terraform telegram_bot deployment must use Recreate strategy",
    );

    // 3. Pulumi deploy/pulumi/src/k8s.ts
    const { buildK8sFleetResources } = await import(path.join(PULUMI_DIR, "src", "index.ts"));
    const resources = buildK8sFleetResources("telegram-recreate-check", {
      cloud: "kubernetes",
      publicHost: "app.example.com",
    });
    const pulumiTg = resources.find(
      (r) => r.provider === "kubernetes" && r.kind === "Deployment" && r.properties?.metadata?.name === "telegram-bot",
    );
    assert.ok(pulumiTg, "Pulumi missing Deployment telegram-bot");
    assert.equal(pulumiTg.properties.spec.strategy.type, "Recreate");
  });
});
