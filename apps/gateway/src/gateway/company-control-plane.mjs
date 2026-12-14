import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { buildNativeEnv } from "./native-client.mjs";
import { stripInternalPromptWrappers } from "./strings.mjs";
import {
  listProvisionedActorHomes,
  syncActorCompanyKeyToHome,
} from "./actor-workspace.mjs";
import {
  buildRubricSummary,
  isLegacyAuthorPlaybookDescription,
  normalizeAutonomyTier,
  parseContractRubric,
  toInlineRubricSummary,
} from "./contract-rubric.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_SERVE_PORT = 3229;
const DEFAULT_APPROVE_WAIT_MS = 60_000;
const GRANT_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const APPROVAL_TTL_MS = 60 * 60 * 1000;
const MIN_REMAINING_GRANT_MS = 7 * 24 * 60 * 60 * 1000;
export const FOSSIL_MAX_BUFFER = 32 * 1024 * 1024;
export const DEFINITION_PROPOSE_RETRY_DELAY_MS = 300;

export const ACTOR_PROMOTION_ACTIONS = Object.freeze([
  "discover",
  "read",
  "create_view",
  "checkpoint",
  "status",
  "export_scope",
  "promote_capability",
]);

export const ACTOR_PROMOTION_PATHS = Object.freeze([
  "skills/",
  "rubrics/",
  "documents/",
  "ui/",
]);

const FORBIDDEN_SYNC_PREFIXES = [
  "memory/",
  "runtime/",
  "tasks/",
  "records/",
  "history/",
  "acceptances/",
  "activations/",
  "proposals/",
  "authority/",
  "company/",
  "omniform/",
  "execution/",
  "artifacts/",
];

export function toCompanySafeIdentity(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "actor";
}

function toSafeActorDirName(raw) {
  const trimmed = String(raw || "").trim();
  if (/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(trimmed)) return trimmed;
  return toCompanySafeIdentity(trimmed);
}

function lockOwnerOnlyDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {}
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {}
}

function lockOwnerOnlyTree(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  try {
    const stat = fs.lstatSync(rootDir);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      try {
        fs.chmodSync(rootDir, 0o700);
      } catch {}
      for (const entry of fs.readdirSync(rootDir)) {
        lockOwnerOnlyTree(path.join(rootDir, entry));
      }
    } else if (stat.isFile()) {
      try {
        fs.chmodSync(rootDir, 0o600);
      } catch {}
    }
  } catch {}
}

function writeFileAtomicSync(filePath, text, mode = 0o600) {
  const dir = path.dirname(filePath);
  lockOwnerOnlyDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, text, { mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonStringify(value) {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function shouldProposePersonalDefinition(
  personalDefRaw,
  nextPersonalDef,
  companyDefRaw = null,
) {
  if (typeof personalDefRaw === "string") {
    if (
      typeof companyDefRaw === "string" &&
      (personalDefRaw === companyDefRaw ||
        personalDefRaw.trim() === companyDefRaw.trim())
    ) {
      return false;
    }
    const serializedNext = JSON.stringify(nextPersonalDef);
    if (
      personalDefRaw === serializedNext ||
      personalDefRaw.trim() === serializedNext.trim()
    ) {
      return false;
    }
    try {
      const parsedOriginal = JSON.parse(personalDefRaw);
      const originalCanonical = canonicalJsonStringify(parsedOriginal);
      if (originalCanonical === canonicalJsonStringify(nextPersonalDef)) {
        return false;
      }
      if (typeof companyDefRaw === "string") {
        const parsedCompany = JSON.parse(companyDefRaw);
        if (originalCanonical === canonicalJsonStringify(parsedCompany)) {
          return false;
        }
      }
    } catch {}
  }
  return true;
}

function isAllowedSyncPath(relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) return false;
  const clean = relPath.replace(/\\/g, "/");
  if (clean.startsWith("/") || clean.includes("..")) return false;
  const lower = clean.toLowerCase();
  for (const prefix of FORBIDDEN_SYNC_PREFIXES) {
    if (lower === prefix.slice(0, -1) || lower.startsWith(prefix)) return false;
  }
  return (
    lower.startsWith("skills/") ||
    lower.startsWith("rubrics/") ||
    lower.startsWith("documents/") ||
    lower.startsWith("ui/")
  );
}

function resolveBinaryPath(explicitBinary) {
  const candidates = [
    explicitBinary,
    "/opt/fx",
    "/usr/local/bin/omos",
    "/usr/local/bin/fx",
  ].filter((p) => typeof p === "string" && p.trim());
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function resolveFossilPath(env = process.env) {
  const candidates = [
    env?.OMOS_FOSSIL_BIN,
    "/usr/local/bin/fossil",
    "/usr/bin/fossil",
    "fossil",
  ].filter((p) => typeof p === "string" && p.trim());
  for (const candidate of candidates) {
    if (candidate === "fossil") return candidate;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "fossil";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CompanyControlPlane {
  constructor({
    binary = null,
    env = process.env,
    homeDir = null,
    companyRepoPath = null,
    servePort = undefined,
    approveWaitTimeoutMs = undefined,
    definitionRetryDelayMs = undefined,
    logger = console,
  } = {}) {
    this.env = env || process.env;
    this.logger = logger || console;
    this.homeDir = homeDir || this.env.HOME || os.homedir();
    this.fxDir = path.join(this.homeDir, ".fx");
    this.companyRepoPath =
      companyRepoPath ||
      this.env.OMOS_COMPANY_FOSSIL_PATH ||
      path.join(this.fxDir, "instances", "company.fossil");
    this.companyHomeDir = path.join(this.fxDir, "company-control-plane-home");
    this.companyFxDir = path.join(this.companyHomeDir, ".fx");
    this.serveTokenPath = path.join(this.companyFxDir, "company-serve.token");
    this.decisionsPath = path.join(this.companyFxDir, "decisions.json");
    this.promoteDir = path.join(this.fxDir, "company-promote");
    this.catalogPath = path.join(this.fxDir, "company-capabilities.json");

    this.binary = resolveBinaryPath(binary);
    this.fossilBin = resolveFossilPath(this.env);
    const configuredPort =
      servePort !== undefined
        ? Number(servePort)
        : Number(this.env.OMOS_COMPANY_SERVE_PORT || DEFAULT_SERVE_PORT);
    this.requestedServePort =
      Number.isInteger(configuredPort) &&
      configuredPort >= 0 &&
      configuredPort <= 65535
        ? configuredPort
        : DEFAULT_SERVE_PORT;
    this.servePort = this.requestedServePort;
    this.approveWaitTimeoutMs =
      Number.isFinite(Number(approveWaitTimeoutMs)) &&
      Number(approveWaitTimeoutMs) > 0
        ? Number(approveWaitTimeoutMs)
        : Number(
            this.env.OMOS_COMPANY_APPROVE_WAIT_MS || DEFAULT_APPROVE_WAIT_MS,
          );
    this.definitionRetryDelayMs =
      definitionRetryDelayMs !== undefined &&
      Number.isFinite(Number(definitionRetryDelayMs)) &&
      Number(definitionRetryDelayMs) >= 0
        ? Number(definitionRetryDelayMs)
        : DEFINITION_PROPOSE_RETRY_DELAY_MS;

    this.enabled =
      this.env.OMOS_COMPANY_CONTROL_PLANE !== "0" && Boolean(this.binary);
    this.started = false;
    this.closing = false;
    this.workspaceId = null;
    this.issuer = null;
    this.endpoint = null;
    this.serveProcess = null;
    this.serveRestartTimer = null;
    this.serveRestartAttempts = 0;
    this._adminChain = Promise.resolve();
    this._actorConfigCache = new Map();
    this._actorHomeSyncState = new Map();
    this._supportsRubricGrantPath = true;
  }

  _serialize(fn) {
    const run = this._adminChain.then(fn, fn);
    this._adminChain = run.catch(() => {});
    return run;
  }

  _companyEnv(extra = {}) {
    const base = buildNativeEnv({
      ...this.env,
      HOME: this.companyHomeDir,
    });
    return {
      ...base,
      HOME: this.companyHomeDir,
      FX_DISABLE_KEYCHAIN: "1",
      FX_AUTO_UPGRADE: "0",
      FX_SOUND: "0",
      ...extra,
    };
  }

  _envForHome(targetHomeDir, extra = {}) {
    const resolvedHome = targetHomeDir || this.homeDir;
    const base = buildNativeEnv({
      ...this.env,
      HOME: resolvedHome,
    });
    return {
      ...base,
      HOME: resolvedHome,
      FX_DISABLE_KEYCHAIN: "1",
      FX_AUTO_UPGRADE: "0",
      FX_SOUND: "0",
      ...extra,
    };
  }

  _personalEnv(extra = {}) {
    return this._envForHome(this.homeDir, extra);
  }

  _syncSettingsToCompanyHome() {
    lockOwnerOnlyDir(this.companyHomeDir);
    lockOwnerOnlyDir(this.companyFxDir);
    const srcSettings = path.join(this.fxDir, "settings.json");
    const dstSettings = path.join(this.companyFxDir, "settings.json");
    if (fs.existsSync(srcSettings)) {
      try {
        const raw = fs.readFileSync(srcSettings, "utf8");
        writeFileAtomicSync(dstSettings, raw, 0o600);
      } catch {}
    }
    const dstLock = path.join(this.companyFxDir, "settings.lock");
    if (fs.existsSync(dstLock)) {
      try {
        fs.chmodSync(dstLock, 0o600);
      } catch {}
    }
  }

  _loadOrCreateServeToken() {
    lockOwnerOnlyDir(this.companyFxDir);
    if (fs.existsSync(this.serveTokenPath)) {
      try {
        const existing = fs.readFileSync(this.serveTokenPath, "utf8").trim();
        if (existing.length >= 32) {
          try {
            fs.chmodSync(this.serveTokenPath, 0o600);
          } catch {}
          return existing;
        }
      } catch {}
    }
    const token = randomBytes(32).toString("hex");
    writeFileAtomicSync(this.serveTokenPath, token + "\n", 0o600);
    return token;
  }

  async _runOmosJson(args, { env = this._companyEnv(), timeout = 30_000 } = {}) {
    if (!this.binary) {
      throw new Error("omos binary is unavailable");
    }
    const { stdout, stderr } = await execFileAsync(this.binary, args, {
      env,
      timeout,
      maxBuffer: FOSSIL_MAX_BUFFER,
    });
    const text = String(stdout || "").trim();
    if (!text) {
      throw new Error(
        `omos ${args.join(" ")} produced empty output (${String(stderr || "").trim()})`,
      );
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(
        `omos ${args.join(" ")} emitted non-JSON output: ${text.slice(0, 300)}`,
      );
    }
  }

  async _runCompanyAdmin(payload, { retries = 10, retryDelayMs = 250 } = {}) {
    lockOwnerOnlyDir(this.companyFxDir);
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const reqPath = path.join(
        this.companyFxDir,
        `admin-req-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.json`,
      );
      writeFileAtomicSync(reqPath, JSON.stringify(payload), 0o600);
      try {
        const snap = await this._runOmosJson([
          "fossil",
          "company",
          reqPath,
          "--json",
        ]);
        return snap?.model_data ?? snap;
      } catch (err) {
        lastError = err;
        const msg = `${err?.message || ""} ${err?.stderr || ""}`;
        const transient =
          /WorkspaceExecutionBusy|WorkspaceBusy|DatabaseLocked|SQLITE_BUSY/i.test(
            msg,
          );
        if (!transient || attempt >= retries) throw err;
        await sleep(retryDelayMs);
      } finally {
        try {
          fs.unlinkSync(reqPath);
        } catch {}
      }
    }
    throw lastError;
  }

  async _runFossil(args, { binaryOutput = false } = {}) {
    const { stdout } = await execFileAsync(this.fossilBin, args, {
      env: {
        PATH: this.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: this.companyHomeDir,
      },
      timeout: 15_000,
      maxBuffer: FOSSIL_MAX_BUFFER,
      encoding: binaryOutput ? "buffer" : "utf8",
    });
    return stdout;
  }

  async _fossilCat(filePath, revision, repoPath = this.companyRepoPath) {
    return this._runFossil([
      "cat",
      filePath,
      "-r",
      revision,
      "-R",
      repoPath,
    ]);
  }

  async _fossilCatBuffer(filePath, revision, repoPath = this.companyRepoPath) {
    return this._runFossil(
      ["cat", filePath, "-r", revision, "-R", repoPath],
      { binaryOutput: true },
    );
  }

  async _fossilLs(revision, repoPath = this.companyRepoPath) {
    try {
      const out = await this._runFossil([
        "ls",
        "-r",
        revision,
        "-R",
        repoPath,
      ]);
      return String(out || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async _fossilBranchRevision(branch, repoPath = this.companyRepoPath) {
    try {
      const out = await this._runFossil([
        "timeline",
        "ancestors",
        branch,
        "--type",
        "ci",
        "--limit",
        "1",
        "--format",
        "%H",
        "--quiet",
        "-R",
        repoPath,
      ]);
      const first = String(out || "")
        .split(/\r?\n/)[0]
        ?.trim();
      return first && /^[0-9a-f]{40,64}$/i.test(first) ? first : null;
    } catch {
      return null;
    }
  }

  async _fossilPathRevision(branch, relPath, repoPath = this.companyRepoPath) {
    try {
      const out = await this._runFossil([
        "timeline",
        "ancestors",
        branch,
        "--path",
        relPath,
        "--type",
        "ci",
        "--limit",
        "1",
        "--format",
        "%H",
        "--quiet",
        "-R",
        repoPath,
      ]);
      const first = String(out || "")
        .split(/\r?\n/)[0]
        ?.trim();
      return first && /^[0-9a-f]{40,64}$/i.test(first) ? first : null;
    } catch {
      return null;
    }
  }

  _loadDecisions() {
    try {
      if (!fs.existsSync(this.decisionsPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.decisionsPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  _saveDecisionMeta(taskId, meta) {
    const all = this._loadDecisions();
    all[taskId] = {
      ...(all[taskId] || {}),
      ...meta,
    };
    writeFileAtomicSync(
      this.decisionsPath,
      JSON.stringify(all, null, 2) + "\n",
      0o600,
    );
  }

  async _ensureCompanyInitialized() {
    lockOwnerOnlyDir(this.fxDir);
    lockOwnerOnlyDir(path.dirname(this.companyRepoPath));
    lockOwnerOnlyDir(path.join(this.fxDir, "company-keys"));
    lockOwnerOnlyDir(this.promoteDir);
    lockOwnerOnlyDir(this.companyHomeDir);
    lockOwnerOnlyDir(this.companyFxDir);
    // Repair Kubernetes fsGroup group-write/setgid bits on private key/authority trees after pod restarts.
    lockOwnerOnlyTree(path.join(this.fxDir, "company-keys"));
    lockOwnerOnlyTree(path.join(this.companyFxDir, "company-keys"));
    lockOwnerOnlyTree(path.join(this.companyFxDir, "authority"));
    this._syncSettingsToCompanyHome();

    const bindingPath = path.join(this.companyFxDir, "omos-workspace.json");
    if (!fs.existsSync(this.companyRepoPath)) {
      await this._runOmosJson([
        "fossil",
        "init",
        this.companyRepoPath,
        "--json",
      ]);
    } else {
      let needsUse = true;
      if (fs.existsSync(bindingPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(bindingPath, "utf8"));
          if (parsed?.repository === this.companyRepoPath) needsUse = false;
        } catch {}
      }
      if (needsUse) {
        await this._runOmosJson([
          "fossil",
          "use",
          this.companyRepoPath,
          "--json",
        ]);
      }
    }

    // Ensure local operator key handle exists for control-plane administration.
    await this._runOmosJson([
      "fossil",
      "company-key",
      "company-operator",
      "--json",
    ]);

    // Initialize company authority idempotently.
    let status;
    try {
      status = await this._runCompanyAdmin({
        version: "omos.company-admin/v1",
        action: "status",
      });
    } catch {
      status = await this._runCompanyAdmin({
        version: "omos.company-admin/v1",
        action: "initialize",
      });
    }

    // Ensure promotion policy is explicitly set to require_human_approval.
    try {
      const policyRes = await this._runCompanyAdmin({
        version: "omos.company-admin/v1",
        action: "inspect_promotion_policy",
      });
      if (policyRes?.policy?.mode !== "require_human_approval") {
        const rev = policyRes?.revision || status?.revision || null;
        await this._runCompanyAdmin({
          version: "omos.company-admin/v1",
          action: "set_promotion_policy",
          revision: rev,
          mode: "require_human_approval",
        });
      }
    } catch (err) {
      this.logger?.warn?.(
        `[company-control-plane] promotion policy check warning: ${err?.message || err}`,
      );
    }

    const latestStatus = await this._runCompanyAdmin({
      version: "omos.company-admin/v1",
      action: "status",
    });
    this.workspaceId = latestStatus?.authority?.workspace || null;
    this.issuer = latestStatus?.authority?.issuer || null;
    return latestStatus;
  }

  async _startServeLoop() {
    if (this.closing) return;
    if (this.serveProcess && this.serveProcess.exitCode === null) return;

    this._syncSettingsToCompanyHome();
    const token = this._loadOrCreateServeToken();
    const child = spawn(
      this.binary,
      ["fossil", "serve", String(this.requestedServePort), "--write", "--json"],
      {
        cwd: this.companyHomeDir,
        env: this._companyEnv({ OMOS_WORKSPACE_TOKEN: token }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.serveProcess = child;

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf = (stderrBuf + String(chunk)).slice(-4096);
    });

    const readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `Timed out waiting for company fossil serve to listen on 127.0.0.1:${this.requestedServePort}. ${stderrBuf}`,
          ),
        );
      }, 15_000);
      timer.unref?.();

      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (settled) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed?.service === "omos.workspace-api/v1" && parsed.port) {
            settled = true;
            clearTimeout(timer);
            this.servePort = Number(parsed.port);
            this.endpoint = `http://127.0.0.1:${this.servePort}`;
            if (parsed.workspace && !this.workspaceId) {
              this.workspaceId = parsed.workspace;
            }
            this.serveRestartAttempts = 0;
            resolve(parsed);
          }
        } catch {}
      });

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.once("exit", (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              `company fossil serve exited before ready (${signal || code}). ${stderrBuf}`,
            ),
          );
        }
      });
    });

    child.on("exit", (code, signal) => {
      if (this.serveProcess === child) {
        this.serveProcess = null;
      }
      if (this.closing || !this.started) return;
      this.serveRestartAttempts += 1;
      const delayMs = Math.min(
        5000,
        500 * Math.pow(2, Math.min(this.serveRestartAttempts - 1, 4)),
      );
      this.logger?.warn?.(
        `[company-control-plane] fossil serve exited (${signal || code}); restarting in ${delayMs}ms`,
      );
      this.serveRestartTimer = setTimeout(() => {
        this.serveRestartTimer = null;
        void this._startServeLoop().catch((err) => {
          this.logger?.error?.(
            `[company-control-plane] fossil serve restart failed: ${err?.message || err}`,
          );
        });
      }, delayMs);
      this.serveRestartTimer.unref?.();
    });

    await readyPromise;
  }

  async start() {
    if (!this.enabled) {
      return { enabled: false };
    }
    if (this.started && this.serveProcess && this.serveProcess.exitCode === null) {
      return {
        enabled: true,
        workspaceId: this.workspaceId,
        issuer: this.issuer,
        endpoint: this.endpoint,
        port: this.servePort,
        repository: this.companyRepoPath,
      };
    }
    await this._serialize(async () => {
      await this._ensureCompanyInitialized();
      await this._startServeLoop();
      this.started = true;
    });
    return {
      enabled: true,
      workspaceId: this.workspaceId,
      issuer: this.issuer,
      endpoint: this.endpoint,
      port: this.servePort,
      repository: this.companyRepoPath,
    };
  }

  async close() {
    this.closing = true;
    this.started = false;
    if (this.serveRestartTimer) {
      clearTimeout(this.serveRestartTimer);
      this.serveRestartTimer = null;
    }
    const child = this.serveProcess;
    this.serveProcess = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        child.once("exit", finish);
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          finish();
        }, 3000).unref?.();
      });
    }
  }

  getActorPromoteConfigPath(actorId) {
    const dirName = toSafeActorDirName(actorId || "local-owner");
    return path.join(this.promoteDir, dirName, "CONFIG.json");
  }

  async ensureActorPromotionConfig(
    actorId,
    { name = null, role = null, fleetRole = null } = {},
  ) {
    if (!this.enabled) return null;
    if (!this.started) {
      await this.start();
    }
    const cleanActorId = String(actorId || "local-owner").trim() || "local-owner";
    const companyActor = toCompanySafeIdentity(cleanActorId);
    const keyHandle = `actor-${companyActor}`.slice(0, 64);
    const configPath = this.getActorPromoteConfigPath(cleanActorId);

    const cached = this._actorConfigCache.get(cleanActorId);
    if (
      cached &&
      cached.endpoint === this.endpoint &&
      cached.workspaceId === this.workspaceId &&
      fs.existsSync(configPath)
    ) {
      return cached;
    }

    return this._serialize(async () => {
      // Create or reuse actor Ed25519 key in the MAIN profile (~/.fx/company-keys)
      // so fossil_workspace(action: "promote_capability") inside ui-host can load it.
      const mainKeysDir = path.join(this.fxDir, "company-keys");
      lockOwnerOnlyDir(mainKeysDir);
      lockOwnerOnlyTree(mainKeysDir);
      const keyInfo = await this._runOmosJson(
        ["fossil", "company-key", keyHandle, "--json"],
        { env: this._personalEnv() },
      );
      const publicKey = keyInfo?.public_key;
      if (!publicKey) {
        throw new Error(`Failed to create company-key for ${keyHandle}`);
      }
      // If this scoped actor already has an isolated actor home under
      // `<baseHome>/actors/<safeActorId>/`, mirror their own Ed25519 signing seed
      // (0600) so `fossil_workspace(action: "promote_capability")` inside their
      // isolated ui-host process can sign promotions cleanly.
      try {
        const actorHomeDir = path.join(
          this.homeDir,
          "actors",
          toSafeActorDirName(cleanActorId),
        );
        if (
          cleanActorId !== "local-owner" &&
          fs.existsSync(path.join(actorHomeDir, ".fx"))
        ) {
          syncActorCompanyKeyToHome({
            actorId: cleanActorId,
            baseHomeDir: this.homeDir,
          });
        }
      } catch {}

      const status = await this._runCompanyAdmin({
        version: "omos.company-admin/v1",
        action: "status",
      });
      const authority = status?.authority;
      const currentRev = status?.revision;
      const grants = Array.isArray(authority?.grants) ? authority.grants : [];
      const nowMs = Date.now();

      const requiredGrantPaths = this._supportsRubricGrantPath
        ? [...ACTOR_PROMOTION_PATHS]
        : ACTOR_PROMOTION_PATHS.filter((p) => p !== "rubrics/");
      const hasAllActions = (grant) =>
        Array.isArray(grant?.actions) &&
        ACTOR_PROMOTION_ACTIONS.every((a) => grant.actions.includes(a));
      const hasAllPaths = (grant) =>
        Array.isArray(grant?.paths) &&
        requiredGrantPaths.every((p) => grant.paths.includes(p));

      let activeGrant = grants.find(
        (g) =>
          g &&
          !g.revoked &&
          g.actor === companyActor &&
          g.public_key === publicKey &&
          g.human_approval === true &&
          Number(g.expires_ms) > nowMs + MIN_REMAINING_GRANT_MS &&
          hasAllActions(g) &&
          hasAllPaths(g),
      );

      if (!activeGrant) {
        const existingIds = new Set(grants.map((g) => g.id));
        let version = 1;
        let grantId = `grant-${companyActor}-v${version}`;
        while (existingIds.has(grantId)) {
          version += 1;
          grantId = `grant-${companyActor}-v${version}`;
        }
        const grantSpec = {
          id: grantId,
          actor: companyActor,
          public_key: publicKey,
          paths: [...requiredGrantPaths],
          actions: [...ACTOR_PROMOTION_ACTIONS],
          expires_ms: nowMs + GRANT_TTL_MS,
          human_approval: true,
        };
        let granted;
        try {
          granted = await this._runCompanyAdmin({
            version: "omos.company-admin/v1",
            action: "grant",
            revision: currentRev,
            grant: grantSpec,
          });
        } catch (err) {
          const msg = `${err?.message || ""} ${err?.stderr || ""}`;
          if (
            this._supportsRubricGrantPath &&
            /InvalidCompanyScope/i.test(msg)
          ) {
            this._supportsRubricGrantPath = false;
            const legacyPaths = ACTOR_PROMOTION_PATHS.filter(
              (p) => p !== "rubrics/",
            );
            this.logger?.warn?.(
              `[company-control-plane] installed omos binary rejected rubrics/ grant scope; retrying with legacy grant paths`,
            );
            grantSpec.paths = legacyPaths;
            granted = await this._runCompanyAdmin({
              version: "omos.company-admin/v1",
              action: "grant",
              revision: currentRev,
              grant: grantSpec,
            });
          } else {
            throw err;
          }
        }
        const updatedGrants = Array.isArray(granted?.authority?.grants)
          ? granted.authority.grants
          : [];
        activeGrant =
          updatedGrants.find((g) => g.id === grantId) || grantSpec;
      }

      const config = {
        version: "omos.capability-promote-request/v1",
        endpoint: this.endpoint,
        workspace: authority.workspace,
        actor: companyActor,
        grant: activeGrant.id,
        key_handle: keyHandle,
        issuer: authority.issuer,
        deadline_ms: 300_000,
      };
      writeFileAtomicSync(
        configPath,
        JSON.stringify(config, null, 2) + "\n",
        0o600,
      );

      const result = {
        actorId: cleanActorId,
        companyActor,
        name: name || null,
        role: role || null,
        fleetRole: fleetRole || null,
        grantId: activeGrant.id,
        keyHandle,
        publicKey,
        configPath,
        endpoint: this.endpoint,
        workspaceId: authority.workspace,
        issuer: authority.issuer,
      };
      this._actorConfigCache.set(cleanActorId, result);
      return result;
    });
  }

  _findCompanyStateFile(subdir, filename) {
    const fossilDir = path.join(this.companyFxDir, "fossil");
    if (!fs.existsSync(fossilDir)) return null;
    try {
      for (const entry of fs.readdirSync(fossilDir)) {
        const candidate = path.join(fossilDir, entry, subdir, filename);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
    return null;
  }

  async _readTaskRecord(taskId) {
    const localPath = this._findCompanyStateFile("tasks", `${taskId}.json`);
    if (localPath) {
      try {
        return JSON.parse(fs.readFileSync(localPath, "utf8"));
      } catch {}
    }
    try {
      const raw = await this._fossilCat(`tasks/${taskId}.json`, `task/${taskId}`);
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async _readReviewJob(taskId, jobId) {
    if (!jobId) return null;
    const localPath = this._findCompanyStateFile(
      "review-jobs",
      `${jobId}.json`,
    );
    if (localPath) {
      try {
        return JSON.parse(fs.readFileSync(localPath, "utf8"));
      } catch {}
    }
    try {
      const raw = await this._fossilCat(
        `review-jobs/${jobId}.json`,
        `task/${taskId}`,
      );
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async _findPublishedTrunkRevision(taskId, graphHash) {
    const trunkFiles = await this._fossilLs("trunk");
    const promoRecords = trunkFiles.filter((p) =>
      p.startsWith("records/omos_capability_promotion/"),
    );
    for (const recPath of promoRecords) {
      try {
        const raw = await this._fossilCat(recPath, "trunk");
        const parsed = JSON.parse(raw);
        if (
          parsed?.task === taskId ||
          (graphHash && parsed?.data?.graph_hash === graphHash)
        ) {
          const rev = await this._fossilPathRevision("trunk", recPath);
          if (rev) return rev;
        }
      } catch {}
    }
    return this._fossilBranchRevision("trunk");
  }

  async _inspectProposalRubric({
    taskId,
    capabilityId,
    primaryCapObj = null,
    files = [],
    status = "pending",
  }) {
    const candidatePaths = [];
    const pushPath = (p) => {
      if (typeof p !== "string") return;
      const clean = p.trim().replace(/\\/g, "/");
      if (
        clean.startsWith("rubrics/") &&
        clean.endsWith(".json") &&
        isAllowedSyncPath(clean) &&
        !candidatePaths.includes(clean)
      ) {
        candidatePaths.push(clean);
      }
    };

    pushPath(primaryCapObj?.rubric_path);
    for (const filePath of files) {
      pushPath(filePath);
    }
    if (
      capabilityId &&
      (candidatePaths.length === 0 && files.length === 0)
    ) {
      pushPath(`rubrics/${capabilityId}.json`);
    } else if (
      capabilityId &&
      files.some((f) => f === `rubrics/${capabilityId}.json`)
    ) {
      pushPath(`rubrics/${capabilityId}.json`);
    }

    let rubric = null;
    for (const rubricPath of candidatePaths) {
      let raw = null;
      try {
        raw = await this._fossilCat(rubricPath, `task/${taskId}`);
      } catch {}
      if (!raw && status === "approved") {
        try {
          raw = await this._fossilCat(rubricPath, "trunk");
        } catch {}
      }
      if (raw) {
        const parsed = parseContractRubric(raw);
        if (parsed) {
          rubric = parsed;
          break;
        }
      }
    }

    const rubricSummary = buildRubricSummary({
      rubric,
      inlineSummary: primaryCapObj?.rubric_summary || null,
      outcome: primaryCapObj?.outcome || "",
      autonomyTier: primaryCapObj?.autonomy_tier || "",
    });
    return { rubric, rubricSummary };
  }

  async _commitFilesToFossilTrunk(repoPath, payloads) {
    if (!repoPath || !Array.isArray(payloads) || payloads.length === 0) {
      return { committed: false, files: [] };
    }
    const existingFiles = new Set(await this._fossilLs("trunk", repoPath));
    const toWrite = [];
    for (const item of payloads) {
      if (!item?.relPath || !isAllowedSyncPath(item.relPath)) continue;
      const buf = Buffer.isBuffer(item.content)
        ? item.content
        : Buffer.from(String(item.content || ""), "utf8");
      if (existingFiles.has(item.relPath)) {
        try {
          const current = await this._fossilCatBuffer(
            item.relPath,
            "trunk",
            repoPath,
          );
          if (Buffer.isBuffer(current) && Buffer.compare(current, buf) === 0) {
            continue;
          }
        } catch {}
      }
      toWrite.push({
        relPath: item.relPath,
        content: buf,
        isNew: !existingFiles.has(item.relPath),
      });
    }
    if (toWrite.length === 0) {
      return { committed: false, files: [] };
    }

    let repoUser = "";
    try {
      const defUserOut = await this._runFossil([
        "user",
        "default",
        "-R",
        repoPath,
      ]);
      repoUser = String(defUserOut || "")
        .split(/\r?\n/)[0]
        ?.trim() || "";
    } catch {}
    if (!repoUser) {
      try {
        const listOut = await this._runFossil(["user", "list", "-R", repoPath]);
        const firstLine = String(listOut || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !/^(anonymous|developer|nobody|reader)\b/i.test(l));
        if (firstLine) {
          repoUser = firstLine.split(/\s+/)[0] || "";
        }
      } catch {}
    }

    const checkoutDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "omos-rubric-sync-"),
    );
    const fossilEnv = {
      PATH: this.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: checkoutDir,
      ...(repoUser ? { USER: repoUser } : {}),
    };
    try {
      await execFileAsync(
        this.fossilBin,
        ["open", repoPath, "trunk", "--force"],
        {
          cwd: checkoutDir,
          env: fossilEnv,
          timeout: 15_000,
          maxBuffer: FOSSIL_MAX_BUFFER,
        },
      );
      for (const item of toWrite) {
        const dest = path.join(checkoutDir, item.relPath);
        await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await fsp.writeFile(dest, item.content, { mode: 0o600 });
        if (item.isNew) {
          await execFileAsync(this.fossilBin, ["add", item.relPath], {
            cwd: checkoutDir,
            env: fossilEnv,
            timeout: 15_000,
            maxBuffer: FOSSIL_MAX_BUFFER,
          });
        }
      }
      const commitArgs = [
        "commit",
        "-m",
        "Sync approved company contract rubrics",
        ...(repoUser ? ["--user", repoUser] : []),
        "--no-warnings",
      ];
      await execFileAsync(this.fossilBin, commitArgs, {
        cwd: checkoutDir,
        env: fossilEnv,
        timeout: 20_000,
        maxBuffer: FOSSIL_MAX_BUFFER,
      });
      try {
        await execFileAsync(this.fossilBin, ["close", "--force"], {
          cwd: checkoutDir,
          env: fossilEnv,
          timeout: 10_000,
          maxBuffer: FOSSIL_MAX_BUFFER,
        });
      } catch {}
      return { committed: true, files: toWrite.map((t) => t.relPath) };
    } finally {
      await fsp.rm(checkoutDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async _inspectSingleView(view, { statusRes, decisions, approvalsSet }) {
    const taskId = view?.task;
    if (!taskId) return null;
    const task = await this._readTaskRecord(taskId);
    if (!task || !task.capability_promotion) return null;

    const promo = task.capability_promotion;
    let payload = null;
    try {
      const rawPlan = await this._fossilCat(promo.plan, `task/${taskId}`);
      payload = JSON.parse(rawPlan);
    } catch {}

    const planCapabilities = Array.isArray(payload?.plan?.capabilities)
      ? payload.plan.capabilities
      : [];
    const planRealisations = Array.isArray(payload?.plan?.realisations)
      ? payload.plan.realisations
      : [];
    const primaryCapObj = planCapabilities[0] || null;
    const capabilityId =
      primaryCapObj?.id ||
      (Array.isArray(promo.capabilities) ? promo.capabilities[0] : "") ||
      "";
    const primaryRealObj =
      planRealisations.find((r) => r?.capability === capabilityId) ||
      planRealisations[0] ||
      null;
    const realisationId = primaryRealObj?.id || "";
    const files = Array.isArray(payload?.files)
      ? payload.files
          .map((f) => f?.path)
          .filter((p) => typeof p === "string" && p.length > 0)
      : [];

    const approvalFilePath = `company/approvals/${taskId}.json`;
    let approvalDecision = null;
    if (approvalsSet.has(approvalFilePath)) {
      try {
        const rawApp = await this._fossilCat(approvalFilePath, "omos-company");
        const appRecord = JSON.parse(rawApp);
        if (typeof appRecord?.payload === "string") {
          approvalDecision = JSON.parse(appRecord.payload);
        }
      } catch {}
    }

    let status = "pending";
    let trunkRevision = null;
    let candidateHash = "";
    let decidedAt = null;
    const decisionMeta = decisions[taskId] || null;
    let decidedBy = decisionMeta?.decidedBy || null;

    if (task.state === "accepted") {
      status = "approved";
      trunkRevision = await this._findPublishedTrunkRevision(
        taskId,
        promo.graph_hash,
      );
      if (approvalDecision?.decided_ms) {
        decidedAt = new Date(approvalDecision.decided_ms).toISOString();
      } else if (decisionMeta?.decidedAt) {
        decidedAt = decisionMeta.decidedAt;
      }
      if (!decidedBy) decidedBy = approvalDecision?.operator || "owner";
    } else if (approvalDecision && approvalDecision.approved === false) {
      status = "rejected";
      if (approvalDecision.decided_ms) {
        decidedAt = new Date(approvalDecision.decided_ms).toISOString();
      } else if (decisionMeta?.decidedAt) {
        decidedAt = decisionMeta.decidedAt;
      }
      if (!decidedBy) decidedBy = approvalDecision.operator || "owner";
    } else if (approvalDecision && approvalDecision.approved === true) {
      status = "approved";
      if (approvalDecision.decided_ms) {
        decidedAt = new Date(approvalDecision.decided_ms).toISOString();
      } else if (decisionMeta?.decidedAt) {
        decidedAt = decisionMeta.decidedAt;
      }
      if (!decidedBy) decidedBy = approvalDecision.operator || "owner";
    } else if (decisionMeta?.decision === "rejected") {
      status = "rejected";
      decidedAt = decisionMeta.decidedAt || null;
      if (!decidedBy) decidedBy = "owner";
    } else {
      status = "pending";
      try {
        const inspected = await this._runCompanyAdmin({
          version: "omos.company-admin/v1",
          action: "inspect_proposal",
          revision: statusRes?.revision || null,
          view: view.id,
        });
        candidateHash = inspected?.candidate_hash || "";
      } catch {}
    }

    const { rubric, rubricSummary } = await this._inspectProposalRubric({
      taskId,
      capabilityId,
      primaryCapObj,
      files,
      status,
    });

    const rawObjective = stripInternalPromptWrappers(
      task?.definition?.objective || "",
    );
    const preferredOutcome =
      rubricSummary?.outcome || primaryCapObj?.outcome || "";
    const rawCapDesc = primaryCapObj?.description || "";
    const summary =
      (rawObjective && !isLegacyAuthorPlaybookDescription(rawObjective)
        ? rawObjective
        : "") ||
      preferredOutcome ||
      (rawCapDesc && !isLegacyAuthorPlaybookDescription(rawCapDesc)
        ? rawCapDesc
        : "") ||
      rawObjective ||
      rawCapDesc ||
      `Promote capability ${capabilityId}`;
    const createdAtMs = Number(view.created_at_ms || task.created_at_ms || 0);
    const createdAt =
      Number.isFinite(createdAtMs) && createdAtMs > 0
        ? new Date(createdAtMs).toISOString()
        : new Date().toISOString();

    return {
      id: `company:${taskId}`,
      kind: "capability_promotion",
      taskId,
      viewId: view.id,
      capabilityId,
      capabilities: Array.isArray(promo.capabilities)
        ? promo.capabilities
        : capabilityId
          ? [capabilityId]
          : [],
      realisationId,
      candidateHash,
      graphHash: promo.graph_hash || "",
      actorId: view.actor,
      requestedBy: view.actor,
      fromTier: "personal",
      targetTier: "company",
      fromBranch: `task/${taskId}`,
      summary,
      action: `Promote capability ${capabilityId}${realisationId ? ` (${realisationId})` : ""}`,
      files,
      rubric,
      rubricSummary,
      status,
      createdAt,
      decidedAt,
      decidedBy,
      trunkRevision,
      ...(decisionMeta?.reason ? { reason: decisionMeta.reason } : {}),
      ...(decisionMeta?.superseded ? { superseded: true } : {}),
    };
  }

  async listAllProposals({ status = null } = {}) {
    if (!this.enabled || !fs.existsSync(this.companyRepoPath)) return [];
    if (!this.started) {
      await this.start();
    }
    const entries = await this._fossilLs("omos-company");
    const viewFiles = entries.filter(
      (p) => p.startsWith("company/views/") && p.endsWith(".json"),
    );
    if (viewFiles.length === 0) return [];
    const approvalsSet = new Set(
      entries.filter(
        (p) => p.startsWith("company/approvals/") && p.endsWith(".json"),
      ),
    );
    const statusRes = await this._runCompanyAdmin({
      version: "omos.company-admin/v1",
      action: "status",
    });
    const decisions = this._loadDecisions();
    const proposals = [];
    for (const viewPath of viewFiles) {
      let view;
      try {
        view = JSON.parse(await this._fossilCat(viewPath, "omos-company"));
      } catch {
        continue;
      }
      const item = await this._inspectSingleView(view, {
        statusRes,
        decisions,
        approvalsSet,
      });
      if (!item) continue;
      if (status && item.status !== status) continue;
      proposals.push(item);
    }
    proposals.sort(
      (a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0),
    );
    return proposals;
  }

  async listPendingProposals() {
    return this.listAllProposals({ status: "pending" });
  }

  async _waitForPublication(taskId) {
    const deadline = Date.now() + this.approveWaitTimeoutMs;
    while (Date.now() < deadline) {
      const task = await this._readTaskRecord(taskId);
      if (task?.state === "accepted") {
        const trunkRevision = await this._findPublishedTrunkRevision(
          taskId,
          task.capability_promotion?.graph_hash,
        );
        return { accepted: true, task, trunkRevision };
      }
      if (task?.review_job) {
        const job = await this._readReviewJob(taskId, task.review_job);
        if (
          job &&
          ["failed", "changes_required"].includes(job.state)
        ) {
          throw new Error(
            `Company promotion verification ended in state "${job.state}": ${job.reason || "review did not fulfill contract"}`,
          );
        }
      }
      await sleep(400);
    }
    throw new Error(
      `Timed out waiting for company promotion ${taskId} to publish onto company.fossil trunk`,
    );
  }

  async decideProposal(
    proposalIdOrTaskId,
    decision,
    { decidedBy = null, reason = null } = {},
  ) {
    if (!this.enabled) {
      throw new Error("Company control plane is disabled");
    }
    if (!this.started) {
      await this.start();
    }
    const rawId = String(proposalIdOrTaskId || "").trim();
    const taskId = rawId.startsWith("company:")
      ? rawId.slice("company:".length)
      : rawId;
    if (!taskId) {
      throw Object.assign(new Error("Proposal taskId is required"), {
        status: 400,
      });
    }
    const normDecision = String(decision || "").trim().toLowerCase();
    const isApprove = normDecision === "approved" || normDecision === "approve";
    const isDeny =
      normDecision === "rejected" ||
      normDecision === "reject" ||
      normDecision === "denied" ||
      normDecision === "deny" ||
      normDecision === "cancelled" ||
      normDecision === "canceled" ||
      normDecision === "cancel";
    if (!isApprove && !isDeny) {
      throw Object.assign(
        new Error('decision must be "approved" or "rejected"'),
        { status: 400 },
      );
    }

    return this._serialize(async () => {
      // Locate the view for this taskId on omos-company branch.
      const entries = await this._fossilLs("omos-company");
      const viewFiles = entries.filter(
        (p) => p.startsWith("company/views/") && p.endsWith(".json"),
      );
      let matchedView = null;
      for (const vp of viewFiles) {
        try {
          const parsed = JSON.parse(await this._fossilCat(vp, "omos-company"));
          if (parsed?.task === taskId || parsed?.id === taskId) {
            matchedView = parsed;
            break;
          }
        } catch {}
      }
      if (!matchedView) {
        throw Object.assign(
          new Error(`Company promotion proposal "${rawId}" not found`),
          { status: 404 },
        );
      }

      const statusRes = await this._runCompanyAdmin({
        version: "omos.company-admin/v1",
        action: "status",
      });
      const currentRev = statusRes?.revision;
      const grants = Array.isArray(statusRes?.authority?.grants)
        ? statusRes.authority.grants
        : [];
      const matchingGrant = grants.find((g) => g.id === matchedView.grant);
      const isReconciliationRequired = (err) =>
        /CompanyReconciliationRequired/i.test(
          `${err?.message || ""} ${err?.stderr || ""}`,
        );

      let candidateHash = "";
      let staleDismissed = false;
      try {
        const inspected = await this._runCompanyAdmin({
          version: "omos.company-admin/v1",
          action: "inspect_proposal",
          revision: currentRev,
          view: matchedView.id,
        });
        candidateHash = inspected?.candidate_hash || "";
        if (!candidateHash && !isDeny) {
          throw new Error(
            `Unable to inspect candidate_hash for proposal ${matchedView.task}`,
          );
        }
      } catch (err) {
        if (isDeny && isReconciliationRequired(err)) {
          staleDismissed = true;
        } else {
          throw err;
        }
      }

      if (!staleDismissed) {
        if (!candidateHash) {
          throw new Error(
            `Unable to inspect candidate_hash for proposal ${matchedView.task}`,
          );
        }
        const nowMs = Date.now();
        const maxExpiry = matchingGrant?.expires_ms
          ? Math.min(nowMs + APPROVAL_TTL_MS, Number(matchingGrant.expires_ms))
          : nowMs + APPROVAL_TTL_MS;
        const expiresMs = Math.max(nowMs + 60_000, maxExpiry);

        this._syncSettingsToCompanyHome();
        await this._startServeLoop();

        try {
          await this._runCompanyAdmin({
            version: "omos.company-admin/v1",
            action: isApprove ? "approve" : "deny",
            revision: currentRev,
            view: matchedView.id,
            candidate_hash: candidateHash,
            expires_ms: expiresMs,
          });
        } catch (err) {
          if (isDeny && isReconciliationRequired(err)) {
            staleDismissed = true;
          } else {
            throw err;
          }
        }
      }

      const decidedAt = new Date().toISOString();
      const normalizedStatus = isApprove ? "approved" : "rejected";
      const effectiveReason =
        (typeof reason === "string" && reason.trim()) ||
        (staleDismissed
          ? "Superseded by newer company trunk revision"
          : null);
      this._saveDecisionMeta(matchedView.task, {
        decision: normalizedStatus,
        decidedBy: decidedBy || "owner",
        reason: effectiveReason,
        decidedAt,
        ...(staleDismissed ? { superseded: true } : {}),
      });

      let trunkRevision = null;
      if (isApprove) {
        const published = await this._waitForPublication(matchedView.task);
        trunkRevision = published.trunkRevision;
        await this.syncApprovedCapabilities();
      }

      const task = await this._readTaskRecord(matchedView.task);
      const promo = task?.capability_promotion || {};
      let payload = null;
      try {
        if (promo.plan) {
          payload = JSON.parse(
            await this._fossilCat(promo.plan, `task/${matchedView.task}`),
          );
        }
      } catch {}
      const planCaps = Array.isArray(payload?.plan?.capabilities)
        ? payload.plan.capabilities
        : [];
      const planReals = Array.isArray(payload?.plan?.realisations)
        ? payload.plan.realisations
        : [];
      const capabilityId =
        planCaps[0]?.id ||
        (Array.isArray(promo.capabilities) ? promo.capabilities[0] : "") ||
        "";
      const realisationId =
        planReals.find((r) => r?.capability === capabilityId)?.id ||
        planReals[0]?.id ||
        "";
      const files = Array.isArray(payload?.files)
        ? payload.files.map((f) => f?.path).filter(Boolean)
        : [];
      const { rubric, rubricSummary } = await this._inspectProposalRubric({
        taskId: matchedView.task,
        capabilityId,
        primaryCapObj: planCaps[0] || null,
        files,
        status: normalizedStatus,
      });
      const rawObjective = stripInternalPromptWrappers(
        task?.definition?.objective || "",
      );
      const preferredOutcome =
        rubricSummary?.outcome || planCaps[0]?.outcome || "";
      const summary =
        (rawObjective && !isLegacyAuthorPlaybookDescription(rawObjective)
          ? rawObjective
          : "") ||
        preferredOutcome ||
        planCaps[0]?.description ||
        rawObjective ||
        `Promote capability ${capabilityId}`;

      return {
        ok: true,
        id: `company:${matchedView.task}`,
        kind: "capability_promotion",
        taskId: matchedView.task,
        viewId: matchedView.id,
        capabilityId,
        capabilities: Array.isArray(promo.capabilities)
          ? promo.capabilities
          : capabilityId
            ? [capabilityId]
            : [],
        realisationId,
        candidateHash,
        graphHash: promo.graph_hash || "",
        actorId: matchedView.actor,
        requestedBy: matchedView.actor,
        fromTier: "personal",
        targetTier: "company",
        fromBranch: `task/${matchedView.task}`,
        summary,
        action: `Promote capability ${capabilityId}${realisationId ? ` (${realisationId})` : ""}`,
        files,
        rubric,
        rubricSummary,
        status: normalizedStatus,
        trunkRevision,
        decidedAt,
        decidedBy: decidedBy || "owner",
        ...(effectiveReason ? { reason: effectiveReason } : {}),
        ...(staleDismissed ? { superseded: true } : {}),
        createdAt: matchedView.created_at_ms
          ? new Date(matchedView.created_at_ms).toISOString()
          : decidedAt,
      };
    });
  }

  async _loadApprovedCompanyBundle() {
    if (!this.enabled || !fs.existsSync(this.companyRepoPath)) {
      return null;
    }
    const trunkRev = await this._fossilBranchRevision("trunk");
    const companyDefRaw = await this._fossilCat("omniform/company.json", "trunk");
    const companyDef = JSON.parse(companyDefRaw);
    const companySpec = companyDef?.spec || {};
    const trunkFiles = await this._fossilLs("trunk");

    // Identify all promoted capability IDs recorded on company.fossil trunk.
    const promotedCapIds = new Set();
    for (const file of trunkFiles) {
      if (!file.startsWith("records/omos_capability_promotion/")) continue;
      try {
        const rec = JSON.parse(await this._fossilCat(file, "trunk"));
        const caps = Array.isArray(rec?.data?.capabilities)
          ? rec.data.capabilities
          : [];
        for (const c of caps) {
          if (typeof c === "string" && c.trim()) promotedCapIds.add(c.trim());
        }
      } catch {}
    }

    const companyCaps = Array.isArray(companySpec.capabilities)
      ? companySpec.capabilities
      : [];
    const companyReals = Array.isArray(companySpec.realisations)
      ? companySpec.realisations
      : [];
    const companySkillResources = Array.isArray(companySpec.resources?.skills)
      ? companySpec.resources.skills
      : [];
    const companyHierarchy = Array.isArray(
      companySpec.semantic?.capabilityHierarchy,
    )
      ? companySpec.semantic.capabilityHierarchy
      : [];

    const skillFilesOnTrunk = trunkFiles.filter(
      (f) => f.startsWith("skills/") && isAllowedSyncPath(f),
    );
    const skillPayloads = [];
    for (const relPath of skillFilesOnTrunk) {
      try {
        const content = await this._fossilCatBuffer(relPath, "trunk");
        skillPayloads.push({ relPath, content });
      } catch {}
    }

    const rubricFilesOnTrunk = trunkFiles.filter(
      (f) =>
        f.startsWith("rubrics/") &&
        f.endsWith(".json") &&
        isAllowedSyncPath(f),
    );
    const rubricPayloads = [];
    const rubricByPath = new Map();
    for (const relPath of rubricFilesOnTrunk) {
      try {
        const content = await this._fossilCatBuffer(relPath, "trunk");
        rubricPayloads.push({ relPath, content });
        const parsed = parseContractRubric(content.toString("utf8"));
        if (parsed) rubricByPath.set(relPath, parsed);
      } catch {}
    }

    const catalogEntries = [];
    for (const cap of companyCaps) {
      if (!cap?.id) continue;
      if (promotedCapIds.size > 0 && !promotedCapIds.has(cap.id)) continue;
      const reals = companyReals.filter((r) => r?.capability === cap.id);
      const rubricPath =
        (typeof cap.rubric_path === "string" && cap.rubric_path.trim()) ||
        (rubricByPath.has(`rubrics/${cap.id}.json`)
          ? `rubrics/${cap.id}.json`
          : "");
      const parsedRubric = rubricPath ? rubricByPath.get(rubricPath) || null : null;
      const outcome = parsedRubric?.outcome || cap.outcome || "";
      const autonomyTier =
        parsedRubric?.autonomy_tier ||
        normalizeAutonomyTier(cap.autonomy_tier) ||
        "";
      const inlineSummary = toInlineRubricSummary(
        parsedRubric,
        cap.rubric_summary || null,
      );
      catalogEntries.push({
        id: cap.id,
        name: cap.name || cap.id,
        description: cap.description || "",
        ...(outcome ? { outcome } : {}),
        ...(autonomyTier ? { autonomy_tier: autonomyTier } : {}),
        ...(rubricPath ? { rubric_path: rubricPath } : {}),
        ...(inlineSummary ? { rubric_summary: inlineSummary } : {}),
        realisations: reals.map((r) => ({
          id: r.id,
          name: r.name || r.id,
          description: r.description || "",
        })),
      });
    }

    return {
      trunkRev,
      companyDefRaw,
      promotedCapIds,
      companyCaps,
      companyReals,
      companySkillResources,
      companyHierarchy,
      skillPayloads,
      rubricPayloads,
      catalogEntries,
    };
  }

  async _syncBundleToTargetHome(targetHomeDir, bundle) {
    const targetFxDir = path.join(targetHomeDir, ".fx");
    const filesMaterialized = [];
    const targetWorkspaceDir = path.join(targetFxDir, "workspace");
    const syncPayloads = [
      ...(bundle.skillPayloads || []),
      ...(bundle.rubricPayloads || []),
    ];
    for (const { relPath, content } of syncPayloads) {
      if (!isAllowedSyncPath(relPath)) continue;
      try {
        const dest = path.join(targetFxDir, relPath);
        await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await fsp.writeFile(dest, content, { mode: 0o600 });
        filesMaterialized.push(relPath);
        if (relPath.startsWith("skills/") || relPath.startsWith("rubrics/")) {
          const workspaceDest = path.join(targetWorkspaceDir, relPath);
          await fsp.mkdir(path.dirname(workspaceDest), {
            recursive: true,
            mode: 0o700,
          });
          await fsp.writeFile(workspaceDest, content, { mode: 0o600 });
        }
      } catch {}
    }

    let proposedDef = false;
    let rubricsCommitted = [];
    let personalRepo = null;
    const bindingPath = path.join(targetFxDir, "omos-workspace.json");
    if (fs.existsSync(bindingPath)) {
      try {
        const binding = JSON.parse(fs.readFileSync(bindingPath, "utf8"));
        if (typeof binding?.repository === "string" && binding.repository.trim()) {
          personalRepo = binding.repository.trim();
        }
      } catch {}
    }
    if (!personalRepo) {
      const candidate = path.join(targetFxDir, "instances", "personal.fossil");
      if (fs.existsSync(candidate)) personalRepo = candidate;
    }

    if (
      personalRepo &&
      personalRepo !== this.companyRepoPath &&
      fs.existsSync(personalRepo)
    ) {
      try {
        for (let attempt = 0; attempt <= 1; attempt += 1) {
          const personalDefRaw = await this._fossilCat(
            "omniform/company.json",
            "trunk",
            personalRepo,
          );
          const alreadyMatchesCompanyRaw =
            typeof bundle.companyDefRaw === "string" &&
            (personalDefRaw === bundle.companyDefRaw ||
              personalDefRaw.trim() === bundle.companyDefRaw.trim());

          if (alreadyMatchesCompanyRaw) {
            break;
          }

          const personalDef = JSON.parse(personalDefRaw);
          const pSpec = (personalDef.spec = personalDef.spec || {});
          pSpec.capabilities = Array.isArray(pSpec.capabilities)
            ? pSpec.capabilities
            : [];
          pSpec.realisations = Array.isArray(pSpec.realisations)
            ? pSpec.realisations
            : [];
          pSpec.resources =
            pSpec.resources && typeof pSpec.resources === "object"
              ? pSpec.resources
              : {};
          pSpec.resources.skills = Array.isArray(pSpec.resources.skills)
            ? pSpec.resources.skills
            : [];

          const existingCapsById = new Map(
            pSpec.capabilities
              .filter((c) => c?.id)
              .map((c) => [c.id, c]),
          );
          const existingCapIds = new Set(existingCapsById.keys());
          const existingRealIds = new Set(pSpec.realisations.map((r) => r?.id));
          const existingSkillResIds = new Set(
            pSpec.resources.skills.map((r) => r?.id),
          );

          let changed = false;
          const addedCapIds = new Set();
          for (const cap of bundle.companyCaps) {
            if (!cap?.id) continue;
            if (bundle.promotedCapIds.size > 0 && !bundle.promotedCapIds.has(cap.id))
              continue;
            if (!existingCapIds.has(cap.id)) {
              pSpec.capabilities.push(cap);
              existingCapIds.add(cap.id);
              existingCapsById.set(cap.id, cap);
              addedCapIds.add(cap.id);
              changed = true;
              continue;
            }
            // Merge upgraded rubric metadata onto an already-synced company capability.
            const existingCap = existingCapsById.get(cap.id);
            if (existingCap) {
              for (const field of [
                "outcome",
                "autonomy_tier",
                "rubric_path",
                "rubric_summary",
              ]) {
                if (cap[field] === undefined) continue;
                if (cap[field] === null && existingCap[field] === undefined) continue;
                if (
                  canonicalJsonStringify(existingCap[field]) !==
                  canonicalJsonStringify(cap[field])
                ) {
                  existingCap[field] = cap[field];
                  changed = true;
                }
              }
            }
          }

          if (addedCapIds.size > 0) {
            const neededResourceIds = new Set();
            for (const real of bundle.companyReals) {
              if (!real?.id || !addedCapIds.has(real.capability)) continue;
              if (!existingRealIds.has(real.id)) {
                pSpec.realisations.push(real);
                existingRealIds.add(real.id);
                changed = true;
              }
              for (const part of real.participants || []) {
                if (part?.resource) neededResourceIds.add(part.resource);
              }
            }
            for (const res of bundle.companySkillResources) {
              if (!res?.id || !neededResourceIds.has(res.id)) continue;
              if (!existingSkillResIds.has(res.id)) {
                pSpec.resources.skills.push(res);
                existingSkillResIds.add(res.id);
                changed = true;
              }
            }
            if (bundle.companyHierarchy.length > 0) {
              pSpec.semantic =
                pSpec.semantic && typeof pSpec.semantic === "object"
                  ? pSpec.semantic
                  : {};
              pSpec.semantic.capabilityHierarchy = Array.isArray(
                pSpec.semantic.capabilityHierarchy,
              )
                ? pSpec.semantic.capabilityHierarchy
                : [];
              const existingHier = new Set(
                pSpec.semantic.capabilityHierarchy.map((h) => h?.capability),
              );
              for (const entry of bundle.companyHierarchy) {
                if (
                  entry?.capability &&
                  addedCapIds.has(entry.capability) &&
                  !existingHier.has(entry.capability)
                ) {
                  pSpec.semantic.capabilityHierarchy.push(entry);
                  existingHier.add(entry.capability);
                }
              }
            }
          }

          if (
            !changed ||
            !shouldProposePersonalDefinition(
              personalDefRaw,
              personalDef,
              bundle.companyDefRaw,
            )
          ) {
            break;
          }

          const defPath = path.join(
            this.companyFxDir,
            `sync-personal-def-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.json`,
          );
          writeFileAtomicSync(defPath, JSON.stringify(personalDef), 0o600);
          let shouldRetryRevision = false;
          try {
            await this._runOmosJson(
              ["fossil", "definition", "propose", defPath, "--json"],
              { env: this._envForHome(targetHomeDir) },
            );
            proposedDef = true;
          } catch (proposeErr) {
            const msg = `${proposeErr?.code || ""} ${proposeErr?.message || ""} ${proposeErr?.stderr || ""}`;
            if (/WorkspaceRevisionChanged/i.test(msg) && attempt < 1) {
              shouldRetryRevision = true;
            } else {
              const isNoopMetadataSync =
                addedCapIds.size === 0 &&
                /FossilCommandFailed|nothing has changed|no changes/i.test(msg);
              if (!isNoopMetadataSync) {
                throw proposeErr;
              }
            }
          } finally {
            try {
              fs.unlinkSync(defPath);
            } catch {}
          }
          if (shouldRetryRevision) {
            await sleep(this.definitionRetryDelayMs);
            continue;
          }
          break;
        }
      } catch (err) {
        this.logger?.warn?.(
          `[company-control-plane] personal workspace sync warning (${targetHomeDir}): ${err?.message || err}`,
        );
      }

      if (Array.isArray(bundle.rubricPayloads) && bundle.rubricPayloads.length > 0) {
        try {
          const commitRes = await this._commitFilesToFossilTrunk(
            personalRepo,
            bundle.rubricPayloads,
          );
          rubricsCommitted = commitRes.files;
        } catch (err) {
          this.logger?.warn?.(
            `[company-control-plane] personal rubric fossil sync warning (${targetHomeDir}): ${err?.message || err}`,
          );
        }
      }
    }

    this._recordActorHomeSyncFingerprint(targetHomeDir, Boolean(personalRepo && fs.existsSync(personalRepo)));

    return {
      homeDir: targetHomeDir,
      filesMaterialized,
      proposedDef,
      rubricsCommitted,
    };
  }

  _companyRepoFingerprint() {
    try {
      const st = fs.statSync(this.companyRepoPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  _hasActorPersonalRepo(actorHomeDir) {
    if (!actorHomeDir) return false;
    const fxDir = path.join(actorHomeDir, ".fx");
    const bindingPath = path.join(fxDir, "omos-workspace.json");
    if (fs.existsSync(bindingPath)) {
      try {
        const binding = JSON.parse(fs.readFileSync(bindingPath, "utf8"));
        if (typeof binding?.repository === "string" && binding.repository.trim()) {
          return fs.existsSync(binding.repository.trim());
        }
      } catch {}
    }
    return fs.existsSync(path.join(fxDir, "instances", "personal.fossil"));
  }

  _recordActorHomeSyncFingerprint(actorHomeDir, personalExists) {
    const companyFp = this._companyRepoFingerprint();
    if (!actorHomeDir || !companyFp) return;
    this._actorHomeSyncState.set(path.resolve(actorHomeDir), {
      companyFp,
      personalExists: Boolean(personalExists),
      syncedAt: Date.now(),
    });
  }

  async syncApprovedCapabilitiesToActorHome(actorHomeDir, { force = false } = {}) {
    if (!actorHomeDir || !this.enabled || !fs.existsSync(this.companyRepoPath)) {
      return {
        homeDir: actorHomeDir || null,
        filesMaterialized: [],
        proposedDef: false,
      };
    }
    const resolvedHome = path.resolve(actorHomeDir);
    const companyFp = this._companyRepoFingerprint();
    const personalExists = this._hasActorPersonalRepo(resolvedHome);
    if (!force && companyFp) {
      const cached = this._actorHomeSyncState.get(resolvedHome);
      if (
        cached &&
        cached.companyFp === companyFp &&
        cached.personalExists === personalExists
      ) {
        return {
          homeDir: actorHomeDir,
          filesMaterialized: [],
          proposedDef: false,
          cached: true,
        };
      }
    }
    const bundle = await this._loadApprovedCompanyBundle();
    if (!bundle) {
      return {
        homeDir: actorHomeDir,
        filesMaterialized: [],
        proposedDef: false,
      };
    }
    return this._syncBundleToTargetHome(actorHomeDir, bundle);
  }

  async syncApprovedCapabilities() {
    const bundle = await this._loadApprovedCompanyBundle();
    if (!bundle) {
      return {
        synced: 0,
        capabilities: [],
        filesMaterialized: [],
        syncedActorHomes: [],
      };
    }

    // 1. Sync into the default host personal home (~/.fx/skills/ + default personal.fossil).
    const defaultResult = await this._syncBundleToTargetHome(
      this.homeDir,
      bundle,
    );

    // 2. Write canonical company capability catalog snapshot for quick discovery.
    writeFileAtomicSync(
      this.catalogPath,
      JSON.stringify(
        {
          version: "omos.company-capabilities-sync/v1",
          workspace: this.workspaceId,
          trunkRevision: bundle.trunkRev,
          syncedAt: new Date().toISOString(),
          capabilities: bundle.catalogEntries,
          files: defaultResult.filesMaterialized,
        },
        null,
        2,
      ) + "\n",
      0o600,
    );

    // 3. Sync approved capabilities (skills/ + omniform/company.json) into EVERY
    // provisioned per-actor isolated home under `<homeDir>/actors/*` so every
    // employee immediately discovers and recycles newly approved Company Contracts.
    const actorHomes = listProvisionedActorHomes(this.homeDir);
    const syncedActorHomes = [];
    for (const actorHome of actorHomes) {
      const res = await this._syncBundleToTargetHome(actorHome, bundle);
      syncedActorHomes.push(res);
    }

    this.logger?.info?.(
      `[company-control-plane] synced ${bundle.catalogEntries.length} approved capabilities (${defaultResult.filesMaterialized.length} files) to host and ${syncedActorHomes.length} actor homes`,
    );

    return {
      synced: bundle.catalogEntries.length,
      trunkRevision: bundle.trunkRev,
      capabilities: bundle.catalogEntries.map((c) => c.id),
      filesMaterialized: defaultResult.filesMaterialized,
      proposedPersonalDef: defaultResult.proposedDef,
      syncedActorHomes,
    };
  }
}

export function createCompanyControlPlane(options = {}) {
  return new CompanyControlPlane(options);
}
