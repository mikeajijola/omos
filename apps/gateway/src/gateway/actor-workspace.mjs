import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const INHERITED_FX_FILES = Object.freeze([
  "settings.json",
  "classifier.json",
  "auth.json",
  "chatgpt-auth.json",
  "grok-auth.json",
  "api-key",
]);

const STALE_LOOPBACK_NEO_URL_RE =
  /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):9010(?:\/|$)/i;
const ACTOR_PROXY_MCP_URL_RE =
  /^http:\/\/127\.0\.0\.1:\d+\/internal\/actor-browser-mcp\//i;

export function resolveGatewayPort(env = process.env) {
  const raw = env?.OMOS_GATEWAY_PORT || env?.PORT || 3220;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 65535
    ? parsed
    : 3220;
}

export const CANONICAL_ACTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidCanonicalActorId(actorId) {
  if (typeof actorId !== "string" || actorId.length === 0 || actorId.length > 64) {
    return false;
  }
  if (
    actorId === "local-owner" ||
    actorId === "__owner__" ||
    actorId.includes("..") ||
    actorId.includes("/") ||
    actorId.includes("\\") ||
    actorId.includes("%") ||
    /[\s\x00-\x1f\x7f]/.test(actorId)
  ) {
    return false;
  }
  return CANONICAL_ACTOR_ID_RE.test(actorId);
}

export function buildActorBrowserMcpProxyUrl(actorId, env = process.env) {
  const cleanActorId = typeof actorId === "string" ? actorId.trim() : "";
  if (!isScopedActorId(cleanActorId)) return null;
  const port = resolveGatewayPort(env);
  return `http://127.0.0.1:${port}/internal/actor-browser-mcp/${encodeURIComponent(cleanActorId)}`;
}

export function buildActorVaultProxyUrl(actorId, env = process.env) {
  const cleanActorId = typeof actorId === "string" ? actorId.trim() : "";
  if (!isValidCanonicalActorId(cleanActorId)) return null;
  const vaultUrl =
    typeof env?.VAULT_BROKER_URL === "string" ? env.VAULT_BROKER_URL.trim() : "";
  const vaultToken =
    typeof env?.VAULT_BROKER_TOKEN === "string"
      ? env.VAULT_BROKER_TOKEN.trim()
      : "";
  if (!vaultUrl || !vaultToken) return null;
  const port = resolveGatewayPort(env);
  return `http://127.0.0.1:${port}/internal/actor-vault/${encodeURIComponent(cleanActorId)}`;
}

function readJsonObjectSync(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function shouldRewriteActorBrowserUrl(url, proxyUrl) {
  if (typeof url !== "string" || !url.trim()) return true;
  const trimmed = url.trim();
  if (trimmed === proxyUrl) return false;
  if (STALE_LOOPBACK_NEO_URL_RE.test(trimmed)) return true;
  if (ACTOR_PROXY_MCP_URL_RE.test(trimmed)) return true;
  return false;
}

export function syncActorMcpConfigSync({
  actorId,
  baseHomeDir = null,
  env = process.env,
} = {}) {
  const paths = resolveActorHomePaths({ actorId, baseHomeDir });
  if (!paths.scoped) return { updated: false, path: null, url: null };

  const proxyUrl = buildActorBrowserMcpProxyUrl(paths.actorId, env);
  if (!proxyUrl) return { updated: false, path: null, url: null };

  const baseMcpPath = path.join(paths.baseHomeDir, ".fx", "mcp.json");
  const actorMcpPath = path.join(paths.fxDir, "mcp.json");
  const baseJson = readJsonObjectSync(baseMcpPath);
  const existingRaw = fs.existsSync(actorMcpPath)
    ? fs.readFileSync(actorMcpPath, "utf8")
    : null;
  const actorJson = readJsonObjectSync(actorMcpPath);

  if (!baseJson && !actorJson) {
    return { updated: false, path: actorMcpPath, url: null };
  }

  const merged = actorJson
    ? structuredClone(actorJson)
    : structuredClone(baseJson);

  for (const key of ["mcp", "mcpServers"]) {
    const baseServers =
      baseJson &&
      baseJson[key] &&
      typeof baseJson[key] === "object" &&
      !Array.isArray(baseJson[key])
        ? baseJson[key]
        : null;
    if (baseServers) {
      if (
        !merged[key] ||
        typeof merged[key] !== "object" ||
        Array.isArray(merged[key])
      ) {
        merged[key] = {};
      }
      for (const [serverName, baseServer] of Object.entries(baseServers)) {
        if (!merged[key][serverName] && baseServer && typeof baseServer === "object") {
          merged[key][serverName] = structuredClone(baseServer);
        }
      }
    }
    const targetServers =
      merged[key] &&
      typeof merged[key] === "object" &&
      !Array.isArray(merged[key])
        ? merged[key]
        : null;
    if (
      targetServers &&
      targetServers["browseros-neo"] &&
      typeof targetServers["browseros-neo"] === "object"
    ) {
      const entry = targetServers["browseros-neo"];
      if (!actorJson || shouldRewriteActorBrowserUrl(entry.url, proxyUrl)) {
        entry.url = proxyUrl;
      }
    }
  }

  const nextRaw = JSON.stringify(merged, null, 2) + "\n";
  if (existingRaw === nextRaw) {
    try {
      const stat = fs.statSync(actorMcpPath);
      if ((stat.mode & 0o777) !== 0o600) {
        fs.chmodSync(actorMcpPath, 0o600);
      }
    } catch {}
    return { updated: false, path: actorMcpPath, url: proxyUrl };
  }

  writeFileAtomicSync(actorMcpPath, nextRaw, 0o600);
  return { updated: true, path: actorMcpPath, url: proxyUrl };
}

export function refreshProvisionedActorMcpConfigs({
  baseHomeDir = null,
  env = process.env,
} = {}) {
  const homes = listProvisionedActorHomes(baseHomeDir);
  let updated = 0;
  for (const homeDir of homes) {
    const actorId = path.basename(homeDir);
    if (!isScopedActorId(actorId)) continue;
    try {
      const result = syncActorMcpConfigSync({ actorId, baseHomeDir, env });
      if (result.updated) updated += 1;
    } catch {}
  }
  return { scanned: homes.length, updated };
}

export const UI_HOST_LOG_MAX_BYTES = 25 * 1024 * 1024;
export const UI_HOST_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const UI_HOST_REPLAY_MAX_BYTES = 50 * 1024 * 1024;
export const UI_HOST_ACTIVE_GRACE_MS = 10 * 60 * 1000;
export const UI_HOST_LOG_MAX_DEPTH = 2;

function isProtectedFossilFile(name) {
  const lower = String(name || "").toLowerCase();
  return (
    lower.endsWith(".fossil") ||
    lower.endsWith(".fossil-wal") ||
    lower.endsWith(".fossil-shm") ||
    lower.endsWith(".fossil-journal") ||
    lower.includes(".fossil.")
  );
}

function isCommandReplayFile(name) {
  return (
    typeof name === "string" &&
    name.startsWith("fx-command-replay-") &&
    name.endsWith(".bin")
  );
}

/**
 * Bounded startup retention pruning for stale or oversized `.fx/ui-host/`
 * (recursing up to depth 2 for `.fx/ui-host/<workspace-hash>/*.ndjson`) plus
 * command-replay and session tool-results artifacts across the host home and
 * all provisioned actor homes. Leaves recent active files (< 10m old) and all
 * `.fossil` databases untouched, and never follows symlinks.
 */
export function pruneUiHostLogs({
  baseHomeDir = null,
  maxBytes = UI_HOST_LOG_MAX_BYTES,
  replayMaxBytes = UI_HOST_REPLAY_MAX_BYTES,
  maxAgeMs = UI_HOST_LOG_MAX_AGE_MS,
  activeGraceMs = UI_HOST_ACTIVE_GRACE_MS,
  maxDepth = UI_HOST_LOG_MAX_DEPTH,
  maxFilesPerDir = 5000,
  now = Date.now(),
} = {}) {
  const resolvedBase = path.resolve(
    baseHomeDir || process.env.HOME || os.homedir(),
  );
  const homeDirs = [resolvedBase, ...listProvisionedActorHomes(resolvedBase)];
  let scanned = 0;
  let removed = 0;
  let reclaimedBytes = 0;
  const prunedFiles = [];

  const maybePruneFile = (fullPath, name, fileMaxBytes) => {
    if (isProtectedFossilFile(name)) return;
    scanned += 1;
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
    } catch {
      return;
    }
    const ageMs = Math.max(0, now - stat.mtimeMs);
    if (activeGraceMs > 0 && ageMs < activeGraceMs) return;
    const isTooOld = ageMs > maxAgeMs;
    const isOversized = stat.size > fileMaxBytes;
    if (!isTooOld && !isOversized) return;
    try {
      fs.unlinkSync(fullPath);
      removed += 1;
      reclaimedBytes += stat.size;
      prunedFiles.push(fullPath);
    } catch {}
  };

  const scanDirRecursive = (dirPath, depth, limitDepth, matchFileLimit) => {
    if (!fs.existsSync(dirPath)) return;
    let dirStat;
    try {
      dirStat = fs.lstatSync(dirPath);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;
    } catch {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    let inspectedInDir = 0;
    for (const entry of entries) {
      if (inspectedInDir >= maxFilesPerDir) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (depth < limitDepth) {
          inspectedInDir += 1;
          scanDirRecursive(fullPath, depth + 1, limitDepth, matchFileLimit);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (isProtectedFossilFile(entry.name)) continue;
      const fileMaxBytes = matchFileLimit(entry.name);
      if (fileMaxBytes === null) continue;
      inspectedInDir += 1;
      maybePruneFile(fullPath, entry.name, fileMaxBytes);
    }
  };

  for (const homeDir of homeDirs) {
    const fxDir = path.join(homeDir, ".fx");
    if (!fs.existsSync(fxDir)) continue;

    // 1. `.fx/ui-host/` up to depth 2 (catches `.fx/ui-host/<workspace-hash>/*.ndjson`).
    scanDirRecursive(
      path.join(fxDir, "ui-host"),
      0,
      maxDepth,
      (name) => {
        if (name.endsWith(".ndjson")) return maxBytes;
        if (isCommandReplayFile(name)) return replayMaxBytes;
        return null;
      },
    );

    // 2. Direct `fx-command-replay-*.bin` files under `.fx/`.
    scanDirRecursive(fxDir, 0, 0, (name) =>
      isCommandReplayFile(name) ? replayMaxBytes : null,
    );

    // 3. `.fx/command-replay/` up to depth 2.
    scanDirRecursive(
      path.join(fxDir, "command-replay"),
      0,
      maxDepth,
      (name) =>
        isCommandReplayFile(name) || name.endsWith(".bin")
          ? replayMaxBytes
          : null,
    );

    // 4. `.fx/sessions/<session-id>/` replay bins and `tool-results/` artifacts.
    const sessionsDir = path.join(fxDir, "sessions");
    if (fs.existsSync(sessionsDir)) {
      let sessionEntries = [];
      try {
        const sStat = fs.lstatSync(sessionsDir);
        if (sStat.isDirectory() && !sStat.isSymbolicLink()) {
          sessionEntries = fs.readdirSync(sessionsDir, { withFileTypes: true });
        }
      } catch {
        sessionEntries = [];
      }
      let inspectedSessions = 0;
      for (const sessionEntry of sessionEntries) {
        if (inspectedSessions >= maxFilesPerDir) break;
        if (sessionEntry.isSymbolicLink() || !sessionEntry.isDirectory()) continue;
        inspectedSessions += 1;
        const sessionPath = path.join(sessionsDir, sessionEntry.name);
        scanDirRecursive(sessionPath, 0, 0, (name) =>
          isCommandReplayFile(name) ? replayMaxBytes : null,
        );
        scanDirRecursive(
          path.join(sessionPath, "tool-results"),
          0,
          1,
          (name) => (isProtectedFossilFile(name) ? null : replayMaxBytes),
        );
      }
    }
  }

  return {
    scanned,
    removed,
    reclaimedBytes,
    prunedFiles,
  };
}

const activeActorInits = new Map();

export function toCompanySafeActorIdentity(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "actor";
}

export function toSafeActorDirName(raw) {
  const trimmed = String(raw || "").trim();
  if (
    trimmed &&
    trimmed !== "." &&
    trimmed !== ".." &&
    /^[a-z0-9][a-z0-9._-]{0,62}$/i.test(trimmed) &&
    !trimmed.includes("..")
  ) {
    return trimmed;
  }
  return toCompanySafeActorIdentity(trimmed);
}

export function isScopedActorId(actorId) {
  if (typeof actorId !== "string") return false;
  const trimmed = actorId.trim();
  if (!trimmed) return false;
  if (trimmed === "local-owner" || trimmed === "__owner__") return false;
  return true;
}

export function resolveActorHomePaths({
  actorId = null,
  baseHomeDir = null,
} = {}) {
  const resolvedBase = path.resolve(
    baseHomeDir || process.env.HOME || os.homedir(),
  );
  if (!isScopedActorId(actorId)) {
    const fxDir = path.join(resolvedBase, ".fx");
    return {
      actorId: "local-owner",
      safeActorId: null,
      scoped: false,
      baseHomeDir: resolvedBase,
      homeDir: resolvedBase,
      fxDir,
      instancesDir: path.join(fxDir, "instances"),
      sessionsDir: path.join(fxDir, "sessions"),
      skillsDir: path.join(fxDir, "skills"),
      rubricsDir: path.join(fxDir, "rubrics"),
      workspaceDir: path.join(fxDir, "workspace"),
      companyKeysDir: path.join(fxDir, "company-keys"),
      personalFossilPath: path.join(fxDir, "instances", "personal.fossil"),
      workspaceBindingPath: path.join(fxDir, "omos-workspace.json"),
      settingsPath: path.join(fxDir, "settings.json"),
    };
  }
  const cleanActorId = actorId.trim();
  const safeActorId = toSafeActorDirName(cleanActorId);
  const homeDir = path.join(resolvedBase, "actors", safeActorId);
  const fxDir = path.join(homeDir, ".fx");
  return {
    actorId: cleanActorId,
    safeActorId,
    scoped: true,
    baseHomeDir: resolvedBase,
    homeDir,
    fxDir,
    instancesDir: path.join(fxDir, "instances"),
    sessionsDir: path.join(fxDir, "sessions"),
    skillsDir: path.join(fxDir, "skills"),
    rubricsDir: path.join(fxDir, "rubrics"),
    workspaceDir: path.join(fxDir, "workspace"),
    companyKeysDir: path.join(fxDir, "company-keys"),
    personalFossilPath: path.join(fxDir, "instances", "personal.fossil"),
    workspaceBindingPath: path.join(fxDir, "omos-workspace.json"),
    settingsPath: path.join(fxDir, "settings.json"),
  };
}

function lockOwnerOnlyDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {}
}

function writeFileAtomicSync(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  lockOwnerOnlyDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

function copyFileIfNewerSync(srcPath, dstPath, mode = 0o600) {
  if (!fs.existsSync(srcPath)) return false;
  let srcStat;
  try {
    srcStat = fs.statSync(srcPath);
    if (!srcStat.isFile()) return false;
  } catch {
    return false;
  }
  let needsCopy = true;
  if (fs.existsSync(dstPath)) {
    try {
      const dstStat = fs.statSync(dstPath);
      if (
        dstStat.isFile() &&
        dstStat.mtimeMs >= srcStat.mtimeMs &&
        dstStat.size === srcStat.size
      ) {
        needsCopy = false;
        try {
          if ((dstStat.mode & 0o777) !== mode) {
            fs.chmodSync(dstPath, mode);
          }
        } catch {}
      }
    } catch {
      needsCopy = true;
    }
  }
  if (!needsCopy) return false;
  const raw = fs.readFileSync(srcPath);
  writeFileAtomicSync(dstPath, raw, mode);
  try {
    fs.utimesSync(dstPath, srcStat.atime, srcStat.mtime);
  } catch {}
  return true;
}

function mirrorDirectoryFilesSync(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  let copied = 0;
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  lockOwnerOnlyDir(dstDir);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const srcChild = path.join(srcDir, entry.name);
    const dstChild = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copied += mirrorDirectoryFilesSync(srcChild, dstChild);
    } else if (entry.isFile()) {
      if (copyFileIfNewerSync(srcChild, dstChild, 0o600)) {
        copied += 1;
      }
    }
  }
  return copied;
}

export function syncActorCompanyKeyToHome({ actorId, baseHomeDir }) {
  const paths = resolveActorHomePaths({ actorId, baseHomeDir });
  if (!paths.scoped) return false;
  const companyActor = toCompanySafeActorIdentity(paths.actorId);
  const keyHandle = `actor-${companyActor}`.slice(0, 64);
  const srcKey = path.join(
    paths.baseHomeDir,
    ".fx",
    "company-keys",
    `${keyHandle}.seed`,
  );
  if (!fs.existsSync(srcKey)) return false;
  lockOwnerOnlyDir(paths.companyKeysDir);
  const dstKey = path.join(paths.companyKeysDir, `${keyHandle}.seed`);
  return copyFileIfNewerSync(srcKey, dstKey, 0o600);
}

function hasValidBinding(bindingPath, expectedRepoPath) {
  if (!fs.existsSync(bindingPath)) return { exists: false, valid: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(bindingPath, "utf8"));
    const repoMatch = parsed?.repository === expectedRepoPath;
    const hasWorkspaceId =
      typeof parsed?.workspace_id === "string" &&
      parsed.workspace_id.trim().length > 0;
    return {
      exists: true,
      repoMatch,
      hasWorkspaceId,
      valid: repoMatch && hasWorkspaceId,
    };
  } catch {
    return { exists: true, repoMatch: false, hasWorkspaceId: false, valid: false };
  }
}

function resolveRealBinary(binary, companyControlPlane) {
  const candidates = [binary, companyControlPlane?.binary].filter(
    (p) => typeof p === "string" && p.trim(),
  );
  for (const candidate of candidates) {
    try {
      if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

function buildInitEnv(baseEnv, actorHome, workspaceDir) {
  return {
    PATH: baseEnv?.PATH || process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: actorHome,
    OMOS_WORKSPACE_DIR: workspaceDir,
    FX_DISABLE_KEYCHAIN: "1",
    FX_AUTO_UPGRADE: "0",
    FX_SOUND: "0",
  };
}

export function listProvisionedActorHomes(baseHomeDir) {
  const resolvedBase = path.resolve(
    baseHomeDir || process.env.HOME || os.homedir(),
  );
  const actorsRoot = path.join(resolvedBase, "actors");
  if (!fs.existsSync(actorsRoot)) return [];
  const homes = [];
  let entries;
  try {
    entries = fs.readdirSync(actorsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    const candidate = path.join(actorsRoot, entry.name);
    if (fs.existsSync(path.join(candidate, ".fx"))) {
      homes.push(candidate);
    }
  }
  return homes.sort();
}

/**
 * Provision (idempotently) a dedicated isolated HOME & personal.fossil directory
 * for a scoped fleet actor under `<baseHomeDir>/actors/<safeActorId>/`.
 *
 * For `local-owner` / single-tenant mode (no scoped actorId), returns the base
 * home paths untouched for 100% backward compatibility.
 */
export async function ensureActorNativeHome({
  actorId = null,
  baseHomeDir = null,
  companyControlPlane = null,
  binary = null,
  env = process.env,
} = {}) {
  const paths = resolveActorHomePaths({ actorId, baseHomeDir });
  if (!paths.scoped) {
    return {
      ...paths,
      settingsCopied: false,
      fossilInitialized: fs.existsSync(paths.personalFossilPath),
      capabilitiesSynced: false,
    };
  }

  const runProvision = async () => {
    const actorsRoot = path.join(paths.baseHomeDir, "actors");
    lockOwnerOnlyDir(actorsRoot);
    lockOwnerOnlyDir(paths.homeDir);
    lockOwnerOnlyDir(paths.fxDir);
    lockOwnerOnlyDir(paths.instancesDir);
    lockOwnerOnlyDir(paths.sessionsDir);
    lockOwnerOnlyDir(paths.skillsDir);
    lockOwnerOnlyDir(paths.rubricsDir);
    lockOwnerOnlyDir(paths.workspaceDir);
    lockOwnerOnlyDir(paths.companyKeysDir);

    const baseFxDir = path.join(paths.baseHomeDir, ".fx");
    let settingsCopied = false;
    for (const filename of INHERITED_FX_FILES) {
      const copied = copyFileIfNewerSync(
        path.join(baseFxDir, filename),
        path.join(paths.fxDir, filename),
        0o600,
      );
      if (filename === "settings.json") {
        settingsCopied = copied;
      }
    }

    // Sync per-actor MCP config pointing browseros-neo at the loopback proxy
    // route so each employee's native runner reaches their dedicated Neo pod.
    syncActorMcpConfigSync({
      actorId: paths.actorId,
      baseHomeDir: paths.baseHomeDir,
      env,
    });

    const settingsLock = path.join(paths.fxDir, "settings.lock");
    if (fs.existsSync(settingsLock)) {
      try {
        fs.chmodSync(settingsLock, 0o600);
      } catch {}
    }

    // Mirror only this actor's own Ed25519 signing seed if already generated.
    syncActorCompanyKeyToHome({
      actorId: paths.actorId,
      baseHomeDir: paths.baseHomeDir,
    });

    // Mirror any portable playbooks and contract rubrics materialized in the
    // host ~/.fx/skills/, ~/.fx/rubrics/, and ~/.agents/skills/ trees so
    // approved contracts resolve cleanly in scoped actor homes.
    const hostSkillsDir = path.join(baseFxDir, "skills");
    if (fs.existsSync(hostSkillsDir)) {
      mirrorDirectoryFilesSync(hostSkillsDir, paths.skillsDir);
      mirrorDirectoryFilesSync(
        hostSkillsDir,
        path.join(paths.workspaceDir, "skills"),
      );
    }
    const hostRubricsDir = path.join(baseFxDir, "rubrics");
    if (fs.existsSync(hostRubricsDir)) {
      mirrorDirectoryFilesSync(hostRubricsDir, paths.rubricsDir);
      mirrorDirectoryFilesSync(
        hostRubricsDir,
        path.join(paths.workspaceDir, "rubrics"),
      );
    }
    const hostAgentSkillsDir = path.join(paths.baseHomeDir, ".agents", "skills");
    if (fs.existsSync(hostAgentSkillsDir)) {
      mirrorDirectoryFilesSync(
        hostAgentSkillsDir,
        path.join(paths.homeDir, ".agents", "skills"),
      );
    }

    const realBinary = resolveRealBinary(binary, companyControlPlane);
    let fossilInitialized = fs.existsSync(paths.personalFossilPath);
    const bindingState = hasValidBinding(
      paths.workspaceBindingPath,
      paths.personalFossilPath,
    );

    if (realBinary) {
      const initEnv = buildInitEnv(env, paths.homeDir, paths.workspaceDir);
      if (!fossilInitialized) {
        // Clear any placeholder binding written without a workspace_id before init.
        if (bindingState.exists && !bindingState.hasWorkspaceId) {
          try {
            await fsp.unlink(paths.workspaceBindingPath);
          } catch {}
        }
        try {
          await execFileAsync(
            realBinary,
            ["fossil", "init", paths.personalFossilPath, "--json"],
            {
              cwd: paths.workspaceDir,
              env: initEnv,
              timeout: 30_000,
              maxBuffer: 8 * 1024 * 1024,
            },
          );
          fossilInitialized = fs.existsSync(paths.personalFossilPath);
        } catch (err) {
          if (fs.existsSync(paths.personalFossilPath)) {
            fossilInitialized = true;
          } else {
            throw err;
          }
        }
      } else if (!bindingState.valid) {
        await execFileAsync(
          realBinary,
          ["fossil", "use", paths.personalFossilPath, "--json"],
          {
            cwd: paths.workspaceDir,
            env: initEnv,
            timeout: 20_000,
            maxBuffer: 8 * 1024 * 1024,
          },
        );
      }
    } else if (!bindingState.repoMatch) {
      // No native binary (e.g. unit tests with mock clients): write binding path
      // pointing to this actor's dedicated isolated personal.fossil.
      writeFileAtomicSync(
        paths.workspaceBindingPath,
        JSON.stringify({ repository: paths.personalFossilPath }, null, 2) +
          "\n",
        0o600,
      );
    }

    // Sync any currently approved canonical capabilities from CompanyControlPlane
    // into this actor's isolated home (skills/ + omniform/company.json when personal.fossil exists).
    let capabilitiesSynced = false;
    if (
      companyControlPlane?.enabled &&
      typeof companyControlPlane.syncApprovedCapabilitiesToActorHome ===
        "function"
    ) {
      try {
        await companyControlPlane.syncApprovedCapabilitiesToActorHome(
          paths.homeDir,
        );
        capabilitiesSynced = true;
      } catch {
        // Best-effort sync on actor bootstrap never blocks chat execution.
      }
    }

    return {
      ...paths,
      settingsCopied,
      fossilInitialized,
      capabilitiesSynced,
    };
  };

  // Serialize concurrent provisioning for the exact same actor home so two
  // simultaneous turns for a brand-new employee never race `fossil init`.
  const existing = activeActorInits.get(paths.homeDir);
  if (existing) {
    return existing;
  }
  const pending = runProvision().finally(() => {
    if (activeActorInits.get(paths.homeDir) === pending) {
      activeActorInits.delete(paths.homeDir);
    }
  });
  activeActorInits.set(paths.homeDir, pending);
  return pending;
}
