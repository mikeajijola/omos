import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";
import { hostDocument, welcomeDocument } from "./host-document.mjs";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { Artifacts } from "./artifacts.mjs";
import { changingUi } from "./ui-activity.mjs";
import { createGateway } from "./gateway/index.mjs";
import { bearerToken } from "./gateway/auth.mjs";
import {
  eventStream,
  resolveCompanyChannelsConfig,
} from "./gateway/routes.mjs";
import { WorkspaceBrowser } from "./workspace-browser.mjs";
import { parseWildcardAppHost } from "./gateway/identity-router.mjs";
import { compileSource, sha, templateFiles } from "./compiler.mjs";
import { scheduleBridge } from "./schedule-bridge.mjs";
import { WorkspaceProfile } from "./local-profile.mjs";
import {
  SUMMARY_INTENT_MAX_CHARS,
  SUMMARY_LARGE_LIST_MAX_EVIDENCE_PATHS,
  SUMMARY_LARGE_LIST_THRESHOLD,
  SUMMARY_MAX_EVIDENCE_PATHS,
  SUMMARY_MAX_HISTORY_FILES,
  SUMMARY_MAX_STEPS,
  SUMMARY_PREVIEW_MAX_CHARS,
  SUMMARY_STEP_LABEL_MAX_CHARS,
  SUMMARY_TITLE_MAX_CHARS,
  formatWorkTitle,
  parseWorkQueryOptions,
  resolveWorkStatus,
  resolveWorkSteps,
  sanitizeWorkObjective,
  selectSummaryTasks,
  shouldBypassContractsCache,
  shouldBypassWorkCache,
  trimWorkAmendments,
  trimWorkSummaryNode,
  trimWorkText,
} from "./gateway/work-status.mjs";
import {
  DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS,
  DEFAULT_POST_TURN_REFRESH_DELAY_MS,
  DEFAULT_STARTUP_PREWARM_CONCURRENCY,
  DEFAULT_STARTUP_PREWARM_DELAY_MS,
  DEFAULT_STARTUP_PREWARM_MAX_ACTORS,
  createFingerprintReadCache,
  fossilFingerprint,
  scheduleStartupCachePrewarm,
} from "./gateway/fossil-fingerprint.mjs";
import { handlePersonalDocumentsRequest } from "./gateway/personal-documents.mjs";
import { handleWorkspaceExportRequest } from "./gateway/workspace-export.mjs";
import {
  buildActorContractsPayload,
  invalidateCompanyContractsCache,
} from "./gateway/contracts-catalog.mjs";
import {
  isValidCanonicalActorId,
  pruneUiHostLogs,
  refreshProvisionedActorMcpConfigs,
  resolveActorHomePaths,
} from "./gateway/actor-workspace.mjs";
const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const TRUSTED_ACTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ACTOR_BROWSER_MCP_ROUTE_RE =
  /^\/internal\/actor-browser-mcp\/([^/]+)(\/.*)?$/;
const ACTOR_VAULT_ROUTE_RE = /^\/internal\/actor-vault\/([^/]+)(\/.*)?$/;
const VAULT_LOGIN_REQUEST_ID_RE = /^\/v1\/login-requests\/(req_[a-f0-9]{24})$/;
const VAULT_COMPANY_NAMESPACE_RE = /^company\/[a-z0-9][a-z0-9._-]{0,63}$/;
const VAULT_NEO_SERVICE_NAME_RE = /^neo(?:-[a-z0-9][a-z0-9-]{0,40})?$/;
const ACTOR_VAULT_MAX_BODY_BYTES = 128 * 1024;
const LOOPBACK_REMOTE_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);
const HOST_UI_TEMPLATE_COMMIT_RE =
  /^(Install verified workspace UI source|Auto-upgrade workspace UI template|Upgrade (UI template|Fleet Admin Console))/i;

export function isLoopbackRemoteAddress(remoteAddress) {
  if (typeof remoteAddress !== "string") return false;
  return LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress.trim());
}

function waitForTcpReady(host, port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      const retry = () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 350).unref?.();
      };
      socket.setTimeout(1200);
      socket.once("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.once("timeout", retry);
      socket.once("error", retry);
    };
    attempt();
  });
}

export async function handleActorBrowserMcpProxy(
  req,
  res,
  url,
  {
    workspaceBrowser = null,
    surfaces = null,
    resolveUpstream = null,
    wakeReadyTimeoutMs = 20_000,
  } = {},
) {
  const remoteAddress =
    req?.socket?.remoteAddress || req?.connection?.remoteAddress || "";
  const hasForwardedHeader = Boolean(
    req?.headers?.["x-forwarded-for"] || req?.headers?.forwarded,
  );
  if (!isLoopbackRemoteAddress(remoteAddress) || hasForwardedHeader) {
    return send(res, 403, {
      error: "Actor browser MCP proxy is restricted to loopback requests",
    });
  }

  const match = ACTOR_BROWSER_MCP_ROUTE_RE.exec(url.pathname);
  if (!match) {
    return send(res, 404, { error: "Unknown actor browser MCP route" });
  }

  let actorId;
  try {
    actorId = decodeURIComponent(match[1]).trim();
  } catch {
    return send(res, 400, { error: "Invalid actorId" });
  }
  if (
    !actorId ||
    actorId === "local-owner" ||
    actorId.includes("..") ||
    !TRUSTED_ACTOR_ID_RE.test(actorId)
  ) {
    return send(res, 400, { error: "Invalid actorId" });
  }

  const upstreamRaw =
    typeof resolveUpstream === "function"
      ? resolveUpstream(actorId)
      : workspaceBrowser?.resolveActorBrowserMcpUrl?.(actorId) || null;
  if (!upstreamRaw) {
    return send(res, 503, {
      error:
        "Dedicated BrowserOS neo MCP endpoint is not provisioned for this actor",
    });
  }

  let upstreamUrl;
  try {
    upstreamUrl = new URL(upstreamRaw);
    if (upstreamUrl.protocol !== "http:") {
      throw Error("Unsupported upstream protocol");
    }
  } catch {
    return send(res, 502, { error: "Invalid actor browser MCP upstream URL" });
  }

  const surfaceRecord = surfaces?.getSurface?.(actorId, "browser") || null;
  if (surfaceRecord && surfaceRecord.replicas === 0) {
    try {
      if (typeof surfaces.wakeBrowserSurface === "function") {
        await surfaces.wakeBrowserSurface(actorId);
      } else if (typeof surfaces.wakeSurface === "function") {
        await surfaces.wakeSurface(actorId, "browser", { autoProvision: true });
      }
      const ready = await waitForTcpReady(
        upstreamUrl.hostname,
        Number(upstreamUrl.port || 9010),
        wakeReadyTimeoutMs,
      );
      if (!ready) {
        return send(res, 503, {
          error:
            "Dedicated BrowserOS neo pod is waking up; retry in a few seconds",
        });
      }
    } catch (wakeError) {
      return send(res, 503, {
        error:
          wakeError?.message ||
          "Dedicated BrowserOS neo pod could not be woken",
      });
    }
  } else if (surfaceRecord && typeof surfaces?.touchActivity === "function") {
    try {
      surfaces.touchActivity(actorId, "browser");
    } catch {}
  }

  const subpath = match[2] && match[2] !== "/" ? match[2] : "";
  const basePathName = upstreamUrl.pathname.replace(/\/+$/, "") || "/mcp";
  const upstreamPath = `${basePathName}${subpath}${url.search}`;

  const headers = { ...req.headers };
  delete headers["x-forwarded-for"];
  delete headers["x-forwarded-host"];
  delete headers["x-forwarded-proto"];
  delete headers.forwarded;
  // BrowserOS neo enforces a loopback Host header (localhost:9010).
  headers.host = "localhost:9010";

  req.setTimeout?.(0);
  res.setTimeout?.(0);

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    const upstreamReq = http.request(
      {
        hostname: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 9010),
        path: upstreamPath,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }
        upstreamRes.on("end", finish);
        upstreamRes.on("close", finish);
        upstreamRes.on("error", () => {
          if (!res.writableEnded) res.end();
          finish();
        });
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.setTimeout(0);
    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        send(res, 502, {
          error: `Actor browser MCP proxy error: ${err.message}`,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      finish();
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
      finish();
    });
    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
      }
      finish();
    });

    req.pipe(upstreamReq);
  });
}

function resolveActorAuthorizedCompanyVaultScopes(actorId, actors) {
  const scopes = new Set();
  const actor =
    actors && typeof actors.getActor === "function"
      ? actors.getActor(actorId)
      : null;
  if (actor && String(actor.status || "").toLowerCase() === "revoked") {
    return { revoked: true, scopes };
  }
  const rawScopes =
    actor?.companyVaultScopes ||
    actor?.vaultScopes ||
    actor?.grant?.companyVaultScopes ||
    [];
  if (Array.isArray(rawScopes)) {
    for (const item of rawScopes) {
      if (typeof item !== "string") continue;
      const clean = item.trim();
      if (
        clean &&
        !clean.includes("..") &&
        VAULT_COMPANY_NAMESPACE_RE.test(clean)
      ) {
        scopes.add(clean);
      }
    }
  }
  return { revoked: false, scopes };
}

async function readBoundedJsonBody(req, maxBytes = ACTOR_VAULT_MAX_BODY_BYTES) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("Request body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error("Malformed JSON request body");
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("JSON body must be an object");
    err.status = 400;
    throw err;
  }
  return parsed;
}

export async function handleActorVaultProxy(
  req,
  res,
  url,
  { env = process.env, actors = null, fetchImpl = globalThis.fetch } = {},
) {
  const remoteAddress =
    req?.socket?.remoteAddress || req?.connection?.remoteAddress || "";
  const hasForwardedHeader = Boolean(
    req?.headers?.["x-forwarded-for"] || req?.headers?.forwarded,
  );
  if (!isLoopbackRemoteAddress(remoteAddress) || hasForwardedHeader) {
    return send(res, 403, {
      error: "Actor vault proxy is restricted to loopback requests",
    });
  }

  const match = ACTOR_VAULT_ROUTE_RE.exec(url.pathname);
  if (!match) {
    return send(res, 404, { error: "Unknown actor vault route" });
  }

  const rawActorSegment = match[1];
  if (rawActorSegment.includes("%") || !isValidCanonicalActorId(rawActorSegment)) {
    return send(res, 400, { error: "Invalid actorId" });
  }
  const actorId = rawActorSegment;

  const subpath = match[2] || "";
  if (
    !subpath ||
    subpath.includes("..") ||
    subpath.includes("\\") ||
    subpath.includes("//") ||
    /%2[ef]/i.test(subpath)
  ) {
    return send(res, 403, {
      error: "Vault proxy endpoint or method is forbidden",
    });
  }

  const method = String(req.method || "GET").toUpperCase();
  const isCreateLoginRequest =
    method === "POST" && subpath === "/v1/login-requests";
  const isGetLoginRequest =
    method === "GET" && VAULT_LOGIN_REQUEST_ID_RE.test(subpath);
  const isCreateCard = method === "POST" && subpath === "/v1/cards";
  const isListCredentials =
    method === "GET" &&
    (subpath === "/v1/credentials" || subpath === "/v1/handles");

  if (
    !isCreateLoginRequest &&
    !isGetLoginRequest &&
    !isCreateCard &&
    !isListCredentials
  ) {
    return send(res, 403, {
      error: "Vault proxy endpoint or method is forbidden",
    });
  }

  const vaultBaseUrl = String(env?.VAULT_BROKER_URL || "").trim();
  const vaultToken = String(env?.VAULT_BROKER_TOKEN || "").trim();
  if (!vaultBaseUrl || !vaultToken) {
    return send(res, 503, { error: "Vault broker is not configured" });
  }

  let upstreamBase;
  try {
    upstreamBase = new URL(vaultBaseUrl);
    if (
      upstreamBase.protocol !== "http:" &&
      upstreamBase.protocol !== "https:"
    ) {
      throw Error("Unsupported vault broker protocol");
    }
  } catch {
    return send(res, 502, { error: "Invalid vault broker upstream URL" });
  }

  const { revoked, scopes: authorizedCompanyScopes } =
    resolveActorAuthorizedCompanyVaultScopes(actorId, actors);
  if (revoked) {
    return send(res, 403, { error: "Actor is revoked" });
  }

  const personalNamespace = `personal/${actorId}`;
  const actorNeoSlug = actorId.replace(/[._]/g, "-").slice(0, 40);
  const actorNeoServiceName = `neo-${actorNeoSlug}`;

  const upstreamHeaders = {
    authorization: `Bearer ${vaultToken}`,
    "x-omos-actor-id": actorId,
    accept: "application/json",
  };

  let upstreamPath = subpath;
  let upstreamBody;

  if (isCreateLoginRequest) {
    let payload;
    try {
      payload = await readBoundedJsonBody(req);
    } catch (err) {
      return send(res, err?.status || 400, {
        error: err?.message || "Invalid JSON body",
      });
    }
    if (payload.neoMcpUrl !== undefined) {
      return send(res, 400, {
        error:
          "Arbitrary neoMcpUrl is forbidden; specify validated neoServiceName instead",
      });
    }
    const requestedNs =
      typeof payload.namespace === "string" && payload.namespace.trim()
        ? payload.namespace.trim()
        : personalNamespace;
    if (requestedNs !== personalNamespace) {
      if (!authorizedCompanyScopes.has(requestedNs)) {
        return send(res, 403, {
          error: `NamespaceForbidden: actor "${actorId}" cannot access namespace "${requestedNs}"`,
        });
      }
      upstreamHeaders["x-omos-company-scopes"] = requestedNs;
    }
    payload.namespace = requestedNs;
    if (requestedNs === personalNamespace) {
      const providedNeo =
        typeof payload.neoServiceName === "string"
          ? payload.neoServiceName.trim()
          : "";
      if (!providedNeo) {
        if (VAULT_NEO_SERVICE_NAME_RE.test(actorNeoServiceName)) {
          payload.neoServiceName = actorNeoServiceName;
        }
      } else if (providedNeo !== actorNeoServiceName) {
        return send(res, 403, {
          error: `NamespaceForbidden: neoServiceName "${providedNeo}" is not permitted for actor "${actorId}"`,
        });
      }
    }
    upstreamPath = "/v1/login-requests";
    upstreamBody = JSON.stringify(payload);
    upstreamHeaders["content-type"] = "application/json";
  } else if (isCreateCard) {
    let payload;
    try {
      payload = await readBoundedJsonBody(req);
    } catch (err) {
      return send(res, err?.status || 400, {
        error: err?.message || "Invalid JSON body",
      });
    }
    const requestedNs =
      typeof payload.namespace === "string" && payload.namespace.trim()
        ? payload.namespace.trim()
        : personalNamespace;
    if (requestedNs !== personalNamespace) {
      return send(res, 403, {
        error: `NamespaceForbidden: actor "${actorId}" can only mint cards in "${personalNamespace}"`,
      });
    }
    payload.namespace = personalNamespace;
    upstreamPath = "/v1/cards";
    upstreamBody = JSON.stringify(payload);
    upstreamHeaders["content-type"] = "application/json";
  } else if (isGetLoginRequest) {
    const qNs = url.searchParams.get("namespace");
    const cleanParams = new URLSearchParams();
    if (qNs && qNs.trim()) {
      const targetNs = qNs.trim();
      if (targetNs !== personalNamespace) {
        if (!authorizedCompanyScopes.has(targetNs)) {
          return send(res, 403, {
            error: `NamespaceForbidden: actor "${actorId}" cannot access namespace "${targetNs}"`,
          });
        }
        upstreamHeaders["x-omos-company-scopes"] = targetNs;
      }
      cleanParams.set("namespace", targetNs);
    }
    const qs = cleanParams.toString();
    upstreamPath = qs ? `${subpath}?${qs}` : subpath;
  } else if (isListCredentials) {
    const qNs = url.searchParams.get("namespace");
    const targetNs = qNs && qNs.trim() ? qNs.trim() : personalNamespace;
    if (targetNs !== personalNamespace) {
      if (!authorizedCompanyScopes.has(targetNs)) {
        return send(res, 403, {
          error: `NamespaceForbidden: actor "${actorId}" cannot access namespace "${targetNs}"`,
        });
      }
      upstreamHeaders["x-omos-company-scopes"] = targetNs;
    }
    const cleanParams = new URLSearchParams();
    cleanParams.set("namespace", targetNs);
    const siteParam = url.searchParams.get("site");
    if (siteParam && siteParam.trim()) {
      cleanParams.set("site", siteParam.trim());
    }
    upstreamPath = `/v1/handles?${cleanParams.toString()}`;
  }

  const targetUrl = new URL(
    upstreamPath,
    upstreamBase.toString().endsWith("/")
      ? upstreamBase.toString()
      : `${upstreamBase.toString()}/`,
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref?.();

  try {
    const upstreamRes = await fetchImpl(targetUrl, {
      method,
      headers: upstreamHeaders,
      ...(upstreamBody !== undefined ? { body: upstreamBody } : {}),
      signal: controller.signal,
    });
    const text = await upstreamRes.text();
    const contentType =
      upstreamRes.headers?.get?.("content-type") ||
      "application/json; charset=utf-8";
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(upstreamRes.status || 502, {
        "content-type": contentType,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(text);
    }
  } catch (err) {
    return send(res, 502, {
      error: `Actor vault proxy error: ${err?.message || "Upstream unavailable"}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function computeUiInventoryHash(files) {
  const inventory = (files || [])
    .map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes:
        typeof file.bytes === "number"
          ? file.bytes
          : Buffer.from(file.content || "", "base64").length,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha(JSON.stringify(inventory));
}

function resolveFossilBin(env = process.env, explicit = null) {
  const candidates = [
    explicit,
    env?.FOSSIL_BIN,
    "/usr/local/bin/fossil",
    "/usr/bin/fossil",
    "fossil",
  ].filter((c) => typeof c === "string" && c.trim());
  for (const candidate of candidates) {
    if (candidate === "fossil") return candidate;
    try {
      if (fsSync.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "fossil";
}

function resolveBoundFossilRepoPath(status, env = process.env) {
  const direct =
    typeof status?.repository === "string" ? status.repository.trim() : "";
  if (direct && fsSync.existsSync(direct)) {
    return direct;
  }
  const homeDir = env?.HOME || os.homedir();
  const bindingCandidates = [
    path.join(homeDir, ".omos", "omos-workspace.json"),
    path.join(homeDir, ".fx", "omos-workspace.json"),
  ];
  for (const bindingPath of bindingCandidates) {
    try {
      if (!fsSync.existsSync(bindingPath)) continue;
      const parsed = JSON.parse(fsSync.readFileSync(bindingPath, "utf8"));
      const repo =
        typeof parsed?.repository === "string" ? parsed.repository.trim() : "";
      if (repo && fsSync.existsSync(repo)) {
        return repo;
      }
    } catch {}
  }
  const defaultPersonal = path.join(
    homeDir,
    ".fx",
    "instances",
    "personal.fossil",
  );
  if (fsSync.existsSync(defaultPersonal)) {
    return defaultPersonal;
  }
  return null;
}

async function readUiTemplateVersion(stateDir) {
  const versionPath = path.join(stateDir, "ui-template-version.json");
  try {
    const raw = await fs.readFile(versionPath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.templateHash === "string" &&
      parsed.templateHash.trim()
    ) {
      return parsed;
    }
  } catch {}
  return null;
}

async function recordUiTemplateVersion(stateDir, record) {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const versionPath = path.join(stateDir, "ui-template-version.json");
  const tmpPath = `${versionPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2) + "\n", {
    mode: 0o600,
  });
  await fs.rename(tmpPath, versionPath);
}

async function runFossilCli(fossilBin, args, { cwd, env }) {
  const { stdout } = await execFileAsync(fossilBin, args, {
    cwd,
    env,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return String(stdout || "");
}

async function getFossilTrunkRevision(fossilBin, repoPath, env) {
  const tl = await runFossilCli(
    fossilBin,
    [
      "timeline",
      "ancestors",
      "trunk",
      "--type",
      "ci",
      "--limit",
      "1",
      "--format",
      "%H",
      "-R",
      repoPath,
    ],
    { cwd: path.dirname(repoPath), env },
  );
  const line = tl
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^[0-9a-f]{40,64}$/i.test(l));
  if (line) return line.toLowerCase();
  const out = await runFossilCli(
    fossilBin,
    ["info", "trunk", "-R", repoPath],
    { cwd: path.dirname(repoPath), env },
  );
  const match = out.match(/^(?:hash|uuid|checkout):\s+([0-9a-f]{40,64})/im);
  return match ? match[1].toLowerCase() : "";
}

async function hasOnlyHostUiCommits(fossilBin, repoPath, env) {
  const out = await runFossilCli(
    fossilBin,
    [
      "timeline",
      "ancestors",
      "trunk",
      "--path",
      "ui",
      "--type",
      "ci",
      "--limit",
      "32",
      "--format",
      "%H|%c",
      "-R",
      repoPath,
    ],
    { cwd: path.dirname(repoPath), env },
  );
  const entries = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40,64}\|/i.test(line));
  if (entries.length === 0) return false;
  for (const entry of entries) {
    const sep = entry.indexOf("|");
    const comment = sep >= 0 ? entry.slice(sep + 1).trim() : "";
    if (!HOST_UI_TEMPLATE_COMMIT_RE.test(comment)) {
      return false;
    }
  }
  return true;
}

export async function maybeAutoUpgradeUiTemplate({
  native,
  stateDir,
  env = process.env,
  loadTemplateFiles = templateFiles,
  validateTemplate = compileSource,
  fossilBin = null,
  logger = console,
} = {}) {
  if (String(env?.OMOS_UI_AUTO_UPGRADE ?? "1").trim() === "0") {
    return { status: "disabled" };
  }
  const status = await native.request("snapshot", { action: "fossil.status" });
  const trunkRevision =
    typeof status?.trunk_revision === "string"
      ? status.trunk_revision.trim()
      : "";
  if (!trunkRevision) {
    return { status: "skipped-no-trunk" };
  }
  let currentSource;
  try {
    currentSource = await native.request("ui.inspect", {
      revision: trunkRevision,
    });
  } catch (error) {
    if (error?.code === "UiNotInstalled") {
      return { status: "not-installed", trunkRevision };
    }
    throw error;
  }

  const currentFiles = Array.isArray(currentSource?.files)
    ? currentSource.files
    : [];
  const currentUiHash = computeUiInventoryHash(currentFiles);
  const files = await loadTemplateFiles();
  const templateHash = computeUiInventoryHash(files);
  const recorded = await readUiTemplateVersion(stateDir);

  if (currentUiHash === templateHash) {
    if (
      !recorded ||
      recorded.templateHash !== templateHash ||
      recorded.fossilRevision !== trunkRevision
    ) {
      await recordUiTemplateVersion(stateDir, {
        templateHash,
        fossilRevision: trunkRevision,
        upgradedAt: new Date().toISOString(),
      });
    }
    return {
      status: "up-to-date",
      templateHash,
      fossilRevision: trunkRevision,
    };
  }

  if (recorded && recorded.templateHash === templateHash) {
    logger?.log?.(
      JSON.stringify({
        service: "omos.ui-auto-upgrade/v1",
        action: "skipped-customized",
        reason: "trunk ui differs from recorded template hash",
        templateHash,
        currentUiHash,
        fossilRevision: trunkRevision,
      }),
    );
    return {
      status: "skipped-customized",
      templateHash,
      currentUiHash,
      fossilRevision: trunkRevision,
    };
  }

  const repoPath = resolveBoundFossilRepoPath(status, env);
  if (!repoPath) {
    return {
      status: "skipped-no-repo",
      templateHash,
      currentUiHash,
      fossilRevision: trunkRevision,
    };
  }

  const resolvedFossilBin = resolveFossilBin(env, fossilBin);
  const fossilBaseEnv = {
    PATH: env?.PATH || process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    USER: "omos",
  };

  if (recorded) {
    if (currentUiHash !== recorded.templateHash) {
      logger?.log?.(
        JSON.stringify({
          service: "omos.ui-auto-upgrade/v1",
          action: "skipped-customized",
          reason:
            "trunk ui has custom edits relative to previous recorded template",
          templateHash,
          recordedTemplateHash: recorded.templateHash,
          currentUiHash,
          fossilRevision: trunkRevision,
        }),
      );
      return {
        status: "skipped-customized",
        templateHash,
        recordedTemplateHash: recorded.templateHash,
        currentUiHash,
        fossilRevision: trunkRevision,
      };
    }
  } else {
    const cleanHostHistory = await hasOnlyHostUiCommits(
      resolvedFossilBin,
      repoPath,
      { ...fossilBaseEnv, HOME: os.tmpdir() },
    );
    if (!cleanHostHistory) {
      logger?.log?.(
        JSON.stringify({
          service: "omos.ui-auto-upgrade/v1",
          action: "skipped-customized",
          reason:
            "existing ui history includes non-template commits; preserving user edits",
          templateHash,
          currentUiHash,
          fossilRevision: trunkRevision,
        }),
      );
      return {
        status: "skipped-customized",
        templateHash,
        currentUiHash,
        fossilRevision: trunkRevision,
      };
    }
  }

  if (typeof validateTemplate === "function") {
    await validateTemplate(files);
  }

  const checkoutDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "omos-ui-auto-upgrade-"),
  );
  const checkoutEnv = { ...fossilBaseEnv, HOME: checkoutDir };
  try {
    await runFossilCli(
      resolvedFossilBin,
      ["open", repoPath, "trunk", "--force"],
      { cwd: checkoutDir, env: checkoutEnv },
    );

    const nextPaths = new Set(files.map((file) => file.path));
    const currentPaths = new Set(currentFiles.map((file) => file.path));
    const removedPaths = [...currentPaths].filter((p) => !nextPaths.has(p));
    const addedPaths = [...nextPaths].filter((p) => !currentPaths.has(p));

    for (const relPath of removedPaths) {
      await runFossilCli(resolvedFossilBin, ["rm", relPath], {
        cwd: checkoutDir,
        env: checkoutEnv,
      });
      await fs.rm(path.join(checkoutDir, relPath), { force: true });
    }

    for (const file of files) {
      const targetPath = path.join(checkoutDir, file.path);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, Buffer.from(file.content, "base64"));
    }

    for (let i = 0; i < addedPaths.length; i += 32) {
      const batch = addedPaths.slice(i, i + 32);
      await runFossilCli(resolvedFossilBin, ["add", "--", ...batch], {
        cwd: checkoutDir,
        env: checkoutEnv,
      });
    }

    const changes = (
      await runFossilCli(resolvedFossilBin, ["changes", "--hash", "--differ"], {
        cwd: checkoutDir,
        env: checkoutEnv,
      })
    ).trim();

    let newRevision = trunkRevision;
    if (changes) {
      const commitOut = await runFossilCli(
        resolvedFossilBin,
        [
          "commit",
          "-m",
          `Auto-upgrade workspace UI template (${templateHash.slice(0, 12)})`,
          "--user",
          "omos",
          "--no-warnings",
        ],
        { cwd: checkoutDir, env: checkoutEnv },
      );
      const revMatch = commitOut.match(/New_Version:\s+([0-9a-f]{40,64})/i);
      newRevision = revMatch
        ? revMatch[1].toLowerCase()
        : (await getFossilTrunkRevision(
            resolvedFossilBin,
            repoPath,
            checkoutEnv,
          )) || trunkRevision;
    }

    await recordUiTemplateVersion(stateDir, {
      templateHash,
      fossilRevision: newRevision,
      upgradedAt: new Date().toISOString(),
    });

    logger?.log?.(
      JSON.stringify({
        service: "omos.ui-auto-upgrade/v1",
        action: "upgraded",
        repository: repoPath,
        previousRevision: trunkRevision,
        fossilRevision: newRevision,
        templateHash,
        files: files.length,
        added: addedPaths.length,
        removed: removedPaths.length,
      }),
    );

    return {
      status: "upgraded",
      templateHash,
      previousRevision: trunkRevision,
      fossilRevision: newRevision,
      files: files.length,
    };
  } finally {
    await fs.rm(checkoutDir, { recursive: true, force: true }).catch(() => {});
  }
}
export function extractRequestActor(req) {
  const rawId = req?.headers?.["x-omos-actor-id"];
  const actorId = typeof rawId === "string" ? rawId.trim() : "";
  if (
    actorId &&
    actorId !== "local-owner" &&
    TRUSTED_ACTOR_ID_RE.test(actorId)
  ) {
    const rawName = req?.headers?.["x-omos-actor-name"];
    const name =
      typeof rawName === "string" && rawName.trim()
        ? rawName.trim().slice(0, 128)
        : actorId;
    const rawRole = req?.headers?.["x-omos-actor-role"];
    const role =
      typeof rawRole === "string" && rawRole.trim()
        ? rawRole.trim().slice(0, 64)
        : "member";
    return {
      actorId,
      name,
      role,
      isScopedEmployee: true,
    };
  }
  return {
    actorId: null,
    name: "Workspace owner",
    role: "owner",
    isScopedEmployee: false,
  };
}

const HOST_ACTOR_RESOURCE_RE = /^\/api\/host\/actors\/([^/]+)$/;
const HOST_ACTOR_ACTION_RE = /^\/api\/host\/actors\/([^/]+)\/([^/]+)$/;
const HOST_WORK_ACTOR_RE = /^\/api\/host\/(?:work|tasks)\/([^/]+)(?:\/|$)/;

/**
 * Determine which gateway read caches (if any) must be invalidated after a
 * non-GET /api/host/* (or shared gateway) mutation.
 *
 * Non-mutating operational endpoints (invite minting, activity pings, browser
 * surface wake/sleep/provision, Telegram pairing, and session/admin checks)
 * return all-false so warm /api/work and /api/contracts caches stay intact.
 */
export function resolveHostMutationCacheInvalidation(method, pathname) {
  const upperMethod = String(method || "GET").trim().toUpperCase();
  const cleanPath =
    String(pathname || "")
      .split("?")[0]
      .replace(/\/+$/, "") || "/";
  const none = {
    invalidateWork: false,
    invalidateContracts: false,
    invalidateCompanyContracts: false,
    invalidateNativeSnapshot: false,
    invalidateSessions: false,
    contractsScopeAll: false,
    actorId: null,
  };
  if (
    upperMethod === "GET" ||
    upperMethod === "HEAD" ||
    upperMethod === "OPTIONS"
  ) {
    return none;
  }

  // Operational, auth, pairing, surface lifecycle, and branding calls never
  // alter Fossil work or contracts read caches.
  if (
    cleanPath === "/api/host/health" ||
    cleanPath === "/api/host/state" ||
    cleanPath === "/api/host/surfaces" ||
    cleanPath.startsWith("/api/host/surfaces/") ||
    cleanPath === "/api/host/sandboxes" ||
    cleanPath.startsWith("/api/host/sandboxes/") ||
    cleanPath === "/api/host/fleet" ||
    cleanPath.startsWith("/api/host/fleet/") ||
    cleanPath.startsWith("/api/host/channels/") ||
    cleanPath.startsWith("/api/host/invites/") ||
    cleanPath.startsWith("/api/host/apps/") ||
    cleanPath.startsWith("/api/host/ai-gateway/") ||
    cleanPath === "/api/host/branding" ||
    cleanPath.startsWith("/api/host/branding/")
  ) {
    return none;
  }

  // Actor-specific sub-actions: /api/host/actors/:id/:action
  const actorAction = HOST_ACTOR_ACTION_RE.exec(cleanPath);
  if (actorAction) {
    const actorId = decodeURIComponent(actorAction[1]);
    const action = actorAction[2].toLowerCase();
    if (
      action === "invite" ||
      action === "activity" ||
      action === "verify-session" ||
      action === "channels" ||
      action === "schedule" ||
      action === "sandbox"
    ) {
      return none;
    }
    if (action === "role") {
      return {
        invalidateWork: false,
        invalidateContracts: true,
        invalidateCompanyContracts: false,
        invalidateNativeSnapshot: false,
        invalidateSessions: false,
        contractsScopeAll: false,
        actorId,
      };
    }
    if (action === "revoke" || action === "reset" || action === "delete") {
      return {
        invalidateWork: true,
        invalidateContracts: true,
        invalidateCompanyContracts: false,
        invalidateNativeSnapshot: true,
        invalidateSessions: true,
        contractsScopeAll: action !== "reset",
        actorId,
      };
    }
    return none;
  }

  // Actor creation / minting
  if (
    cleanPath === "/api/host/actors" ||
    cleanPath === "/api/host/actors/mint"
  ) {
    return {
      invalidateWork: false,
      invalidateContracts: true,
      invalidateCompanyContracts: false,
      invalidateNativeSnapshot: false,
      invalidateSessions: false,
      contractsScopeAll: true,
      actorId: null,
    };
  }

  // Actor resource delete or update: /api/host/actors/:id
  const actorResource = HOST_ACTOR_RESOURCE_RE.exec(cleanPath);
  if (actorResource) {
    const actorId = decodeURIComponent(actorResource[1]);
    if (upperMethod === "DELETE") {
      return {
        invalidateWork: true,
        invalidateContracts: true,
        invalidateCompanyContracts: false,
        invalidateNativeSnapshot: true,
        invalidateSessions: true,
        contractsScopeAll: true,
        actorId,
      };
    }
    return {
      invalidateWork: false,
      invalidateContracts: true,
      invalidateCompanyContracts: false,
      invalidateNativeSnapshot: false,
      invalidateSessions: false,
      contractsScopeAll: true,
      actorId,
    };
  }

  // Contract, approval, proposal, and capability mutations invalidate contractsCache.
  if (
    cleanPath === "/api/contracts" ||
    cleanPath.startsWith("/api/contracts/") ||
    cleanPath === "/api/host/contracts" ||
    cleanPath.startsWith("/api/host/contracts/") ||
    cleanPath === "/api/host/approvals" ||
    cleanPath.startsWith("/api/host/approvals/") ||
    cleanPath === "/api/host/proposals" ||
    cleanPath.startsWith("/api/host/proposals/") ||
    cleanPath === "/api/host/capabilities" ||
    cleanPath.startsWith("/api/host/capabilities/")
  ) {
    return {
      invalidateWork: false,
      invalidateContracts: true,
      invalidateCompanyContracts: true,
      invalidateNativeSnapshot: true,
      invalidateSessions: false,
      contractsScopeAll: true,
      actorId: null,
    };
  }

  // Company and company-sync mutations affect both contracts and work caches.
  if (
    cleanPath === "/api/host/company" ||
    cleanPath.startsWith("/api/host/company/")
  ) {
    return {
      invalidateWork: true,
      invalidateContracts: true,
      invalidateCompanyContracts: true,
      invalidateNativeSnapshot: true,
      invalidateSessions: false,
      contractsScopeAll: true,
      actorId: null,
    };
  }

  // Explicit work, task, agent, branch, recovery, and document upload mutations.
  if (
    cleanPath === "/api/host/work" ||
    cleanPath.startsWith("/api/host/work/") ||
    cleanPath === "/api/host/tasks" ||
    cleanPath.startsWith("/api/host/tasks/") ||
    cleanPath === "/api/host/agent" ||
    cleanPath === "/api/host/input" ||
    cleanPath === "/api/host/cancel" ||
    cleanPath === "/api/host/branches" ||
    cleanPath === "/api/host/recovery" ||
    cleanPath === "/api/host/admin-command" ||
    cleanPath === "/api/background" ||
    cleanPath.startsWith("/api/documents/uploads")
  ) {
    const scopedMatch = HOST_WORK_ACTOR_RE.exec(cleanPath);
    const affectsContracts =
      cleanPath === "/api/host/admin-command" ||
      cleanPath === "/api/host/recovery";
    return {
      invalidateWork: true,
      invalidateContracts: affectsContracts,
      invalidateCompanyContracts: affectsContracts,
      invalidateNativeSnapshot: true,
      invalidateSessions:
        cleanPath === "/api/host/agent" ||
        cleanPath === "/api/host/cancel" ||
        cleanPath === "/api/host/input" ||
        cleanPath === "/api/host/branches" ||
        cleanPath === "/api/host/recovery",
      contractsScopeAll: affectsContracts,
      actorId: scopedMatch ? decodeURIComponent(scopedMatch[1]) : null,
    };
  }

  return none;
}

export function shouldInvalidateReadCachesForHostMutation(method, pathname) {
  const plan = resolveHostMutationCacheInvalidation(method, pathname);
  return Boolean(plan.invalidateWork || plan.invalidateContracts);
}

const NATIVE_EVENT_MARK_WORK_STALE = new Set([
  "turn_start",
  "session",
  "tool_end",
  "input_required",
  "input_resolved",
]);

const NATIVE_EVENT_INVALIDATE_CONTRACTS = new Set([
  "contracts_changed",
  "company_changed",
  "definition_changed",
  "capability_changed",
  "approval_changed",
  "proposal_changed",
]);

const NATIVE_EVENT_INVALIDATE_BOOTSTRAP = new Set([
  "status_changed",
  "model_changed",
  "config_changed",
  "provider_changed",
]);

/**
 * Explicit allowlist classifying native host event types into read-cache actions.
 * Streaming, progress, notice, assistant, tool, thinking, heartbeat, status, and
 * unknown informational events always return "none" so warm work and contracts
 * SWR caches are never hard-wiped during live turns.
 */
export function classifyNativeEventCacheAction(eventType) {
  if (typeof eventType !== "string") return "none";
  const normalized = eventType.trim().toLowerCase();
  if (!normalized) return "none";
  if (normalized === "turn_end") return "turn_end";
  if (NATIVE_EVENT_MARK_WORK_STALE.has(normalized)) return "mark_work_stale";
  if (NATIVE_EVENT_INVALIDATE_CONTRACTS.has(normalized)) {
    return "invalidate_contracts";
  }
  return "none";
}

export function canActorEditOrganisationTimezone(requestActor) {
  if (!requestActor || !requestActor.isScopedEmployee) return true;
  const role = String(requestActor.role || "").trim().toLowerCase();
  return role === "owner" || role === "org_admin" || role === "admin";
}

export function isValidIanaTimezone(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}
async function body(req, max = 6 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Error("Request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}
function send(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(data));
}
function etagMatches(header, etag) {
  if (!header || !etag) return false;
  const raw = String(header).trim();
  if (raw === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return raw
    .split(",")
    .some((part) => part.trim().replace(/^W\//i, "") === target);
}
function sendCachedJson(
  req,
  res,
  { json, etag, cacheControl = "private, no-cache", vary = null },
) {
  const headers = {
    etag,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
  };
  if (vary) headers.vary = vary;
  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, {
    ...headers,
    "content-type": "application/json",
  });
  res.end(json);
}
export async function createApplication({
  binary,
  project,
  cacheRoot,
  env = process.env,
  install = true,
  publicOrigin = null,
  adminOrigin = null,
  wildcardAppDomain = null,
  basePath = null,
  token = null,
  createClient = null,
  repoDir = null,
  maxBranchRunners = undefined,
  idleTimeoutMs = undefined,
  busyRetryDelayMs = null,
  actorBrowserMcpResolver = null,
  now = () => Date.now(),
  buildContractsPayload = buildActorContractsPayload,
}) {
  // Ensure existing scoped actor homes point browseros-neo at this gateway's
  // loopback per-actor MCP proxy instead of a stale localhost:9010 endpoint.
  try {
    refreshProvisionedActorMcpConfigs({
      baseHomeDir: env.HOME || os.homedir(),
      env,
    });
  } catch {}
  // Prune stale (> 7 days) or oversized (> 25 MiB) ui-host ndjson logs at
  // startup across host and actor homes so runaway logs never fill PVCs.
  try {
    pruneUiHostLogs({
      baseHomeDir: env.HOME || os.homedir(),
    });
  } catch {}
  // The browser UI is one channel adapter in front of the shared gateway. All
  // native services come from it so every channel sees the same conversations.
  const gateway = await createGateway({
    binary,
    project,
    cacheRoot,
    repoDir,
    env,
    token: token || env.OMOS_GATEWAY_TOKEN || null,
    publicOrigin,
    createClient,
    maxBranchRunners,
    idleTimeoutMs,
    busyRetryDelayMs,
  });
  const { native, sessions, background } = gateway;
  const profile = new WorkspaceProfile(
    native,
    path.join(env.HOME || os.homedir(), ".fx", "ui-profile"),
  );
  const effectiveRunnerMode =
    gateway?.sandboxes?.runnerMode || env.OMOS_RUNNER_MODE || "local";
  const resolveFleetOwnerActorId = () => {
    const actors = gateway?.actors?.listActors?.();
    if (!Array.isArray(actors)) return null;
    const owner = actors.find(
      (a) =>
        a &&
        String(a.status || "").toLowerCase() === "active" &&
        String(a.fleetRole || a.role || "").toLowerCase() === "owner" &&
        typeof a.actorId === "string" &&
        a.actorId.trim() &&
        a.actorId.trim() !== "local-owner",
    );
    return owner ? owner.actorId.trim() : null;
  };
  const workspaceBrowser = new WorkspaceBrowser({
    origin: env.OMOS_BROWSER_VIEWER_ORIGIN || "http://127.0.0.1:6080",
    allowInternal: Boolean(
      env.OMOS_BROWSER_VIEWER_ORIGIN ||
        env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE ||
        effectiveRunnerMode === "k8s-sandbox",
    ),
    actorOriginTemplate: env.OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE || undefined,
    surfaces: gateway?.surfaces || null,
    runnerMode: effectiveRunnerMode,
    resolveOwnerActorId: resolveFleetOwnerActorId,
    env,
  });
  let backgroundTimer;
  const artifacts = new Artifacts({ native, cacheRoot });
  const projectionCache = new Map();
  const splitProjectionCache = new Map();
  const bundleAssets = new Map(); // hash -> { scriptBuf, cssBuf, bundleKey, scriptHash, cssHash }
  const bundleHashes = new WeakMap();
  const registerBundleAsset = (key, entry) => {
    if (!key) return;
    if (bundleAssets.has(key)) {
      bundleAssets.delete(key);
    }
    bundleAssets.set(key, entry);
    while (bundleAssets.size > 16) {
      bundleAssets.delete(bundleAssets.keys().next().value);
    }
  };
  const hashBundle = (current) => {
    const cached = bundleHashes.get(current);
    if (
      cached &&
      cached.script === current.script &&
      cached.css === current.css
    ) {
      registerBundleAsset(cached.bundleKey, cached);
      return cached;
    }
    const scriptText = String(current.script ?? "");
    const cssText = String(current.css ?? "");
    const scriptBuf = Buffer.from(scriptText, "utf8");
    const cssBuf = Buffer.from(cssText, "utf8");
    const scriptHash = sha(scriptBuf);
    const cssHash = sha(cssBuf);
    const bundleKey = sha(`${scriptHash}:${cssHash}`).slice(0, 32);
    const entry = {
      script: current.script,
      css: current.css,
      scriptBuf,
      cssBuf,
      scriptHash,
      cssHash,
      bundleKey,
    };
    bundleHashes.set(current, entry);
    registerBundleAsset(bundleKey, entry);
    return entry;
  };
  const brandingStore = gateway.branding;
  const getBranding = () => brandingStore.getBranding();
  const getAssistantName = () => brandingStore.getBranding().assistantName;
  const parsedWorkCacheMs = Number(env.OMOS_WORK_CACHE_MS);
  const workCacheTtlMs =
    env.OMOS_WORK_CACHE_MS !== undefined &&
    env.OMOS_WORK_CACHE_MS !== "" &&
    Number.isFinite(parsedWorkCacheMs) &&
    parsedWorkCacheMs >= 0
      ? parsedWorkCacheMs
      : DEFAULT_FINGERPRINT_CACHE_TTL_MS;
  const parsedWorkStaleMs = Number(env.OMOS_WORK_STALE_MS);
  const workCacheMaxStaleAgeMs =
    env.OMOS_WORK_STALE_MS !== undefined &&
    env.OMOS_WORK_STALE_MS !== "" &&
    Number.isFinite(parsedWorkStaleMs) &&
    parsedWorkStaleMs >= 0
      ? parsedWorkStaleMs
      : DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS;
  const workCache = createFingerprintReadCache({
    ttlMs: workCacheTtlMs,
    maxStaleAgeMs: workCacheMaxStaleAgeMs,
    staleWhileRevalidate: true,
    maxScopes: 10000,
    now,
  });
  const parsedContractsCacheMs = Number(env.OMOS_CONTRACTS_CACHE_MS);
  const contractsCacheTtlMs =
    env.OMOS_CONTRACTS_CACHE_MS !== undefined &&
    env.OMOS_CONTRACTS_CACHE_MS !== "" &&
    Number.isFinite(parsedContractsCacheMs) &&
    parsedContractsCacheMs >= 0
      ? parsedContractsCacheMs
      : DEFAULT_FINGERPRINT_CACHE_TTL_MS;
  const parsedContractsStaleMs = Number(env.OMOS_CONTRACTS_STALE_MS);
  const contractsCacheMaxStaleAgeMs =
    env.OMOS_CONTRACTS_STALE_MS !== undefined &&
    env.OMOS_CONTRACTS_STALE_MS !== "" &&
    Number.isFinite(parsedContractsStaleMs) &&
    parsedContractsStaleMs >= 0
      ? parsedContractsStaleMs
      : contractsCacheTtlMs;
  const contractsCache = createFingerprintReadCache({
    ttlMs: contractsCacheTtlMs,
    maxStaleAgeMs: contractsCacheMaxStaleAgeMs,
    staleWhileRevalidate: true,
    maxScopes: 10000,
    now,
  });
  const parsedSnapshotCacheMs = Number(env.OMOS_SNAPSHOT_CACHE_MS);
  const snapshotCacheTtlMs =
    env.OMOS_SNAPSHOT_CACHE_MS !== undefined &&
    env.OMOS_SNAPSHOT_CACHE_MS !== "" &&
    Number.isFinite(parsedSnapshotCacheMs) &&
    parsedSnapshotCacheMs >= 0
      ? parsedSnapshotCacheMs
      : 2000;
  const nativeSnapshotCache = {
    entries: new Map(),
    ttlMs: snapshotCacheTtlMs,
    _bucket(action) {
      let bucket = this.entries.get(action);
      if (!bucket) {
        bucket = { value: null, expiresAt: 0, inFlight: null, version: 0 };
        this.entries.set(action, bucket);
      }
      return bucket;
    },
    invalidate(action = null) {
      if (action) {
        const bucket = this.entries.get(action);
        if (bucket) {
          bucket.version += 1;
          bucket.value = null;
          bucket.expiresAt = 0;
          bucket.inFlight = null;
        }
        return;
      }
      for (const bucket of this.entries.values()) {
        bucket.version += 1;
        bucket.value = null;
        bucket.expiresAt = 0;
        bucket.inFlight = null;
      }
    },
    invalidateActor(actorId) {
      if (!actorId) {
        this.invalidate();
        return;
      }
      const suffix = `::${actorId}`;
      for (const [key, bucket] of this.entries.entries()) {
        if (key.endsWith(suffix)) {
          bucket.version += 1;
          bucket.value = null;
          bucket.expiresAt = 0;
          bucket.inFlight = null;
        }
      }
    },
    async get(action, { fresh = false, actorId = null } = {}) {
      const useActorIsolation = Boolean(
        actorId && native?.hasIsolatedActorRuntime?.(actorId),
      );
      const bucketKey = useActorIsolation ? `${action}::${actorId}` : action;
      const bucket = this._bucket(bucketKey);
      const now = Date.now();
      if (!fresh && this.ttlMs > 0 && bucket.value && now < bucket.expiresAt) {
        return bucket.value;
      }
      if (bucket.inFlight) {
        return bucket.inFlight;
      }
      const version = bucket.version;
      const promise = native
        .request(
          "snapshot",
          { action },
          useActorIsolation ? { actorId } : {},
        )
        .then((result) => {
          if (this.ttlMs > 0 && bucket.version === version) {
            bucket.value = result;
            bucket.expiresAt = Date.now() + this.ttlMs;
          }
          return result;
        })
        .finally(() => {
          if (bucket.inFlight === promise) bucket.inFlight = null;
        });
      bucket.inFlight = promise;
      return promise;
    },
  };
  const postTurnWorkRefreshTimers = new Map();
  const cancelPostTurnWorkRefresh = (actorId = null) => {
    if (actorId) {
      const key =
        typeof actorId === "string" && actorId.trim() && actorId.trim() !== "local-owner"
          ? actorId.trim()
          : "__owner__";
      const timer = postTurnWorkRefreshTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        postTurnWorkRefreshTimers.delete(key);
      }
      return;
    }
    for (const timer of postTurnWorkRefreshTimers.values()) {
      clearTimeout(timer);
    }
    postTurnWorkRefreshTimers.clear();
  };
  const invalidateReadCaches = (options = null) => {
    if (!options) {
      cancelPostTurnWorkRefresh();
      workCache.invalidate();
      contractsCache.invalidate();
      invalidateCompanyContractsCache();
      nativeSnapshotCache.invalidate();
      sessions.invalidateSnapshotCache?.();
      return;
    }
    const {
      invalidateWork = false,
      invalidateContracts = false,
      invalidateCompanyContracts = false,
      invalidateNativeSnapshot = false,
      invalidateSessions = false,
      contractsScopeAll = false,
      actorId = null,
    } = options;
    if (invalidateWork) {
      cancelPostTurnWorkRefresh(actorId);
      if (actorId && typeof workCache.invalidatePrefix === "function") {
        workCache.invalidatePrefix(`${actorId}::`);
      } else {
        workCache.invalidate();
      }
    }
    if (invalidateContracts) {
      if (actorId && !contractsScopeAll) {
        contractsCache.invalidate(actorId);
      } else {
        contractsCache.invalidate();
      }
    }
    if (invalidateCompanyContracts) {
      invalidateCompanyContractsCache();
    }
    if (invalidateNativeSnapshot) {
      if (actorId) {
        nativeSnapshotCache.invalidateActor(actorId);
      } else {
        nativeSnapshotCache.invalidate();
      }
    }
    if (invalidateSessions) {
      sessions.invalidateSnapshotCache?.();
    }
  };
  const invalidateReadCachesForHostMutation = (method, pathname, fallbackActorId = null) => {
    const plan = resolveHostMutationCacheInvalidation(method, pathname);
    if (
      !plan.invalidateWork &&
      !plan.invalidateContracts &&
      !plan.invalidateCompanyContracts &&
      !plan.invalidateNativeSnapshot &&
      !plan.invalidateSessions
    ) {
      return;
    }
    invalidateReadCaches({
      ...plan,
      actorId: plan.actorId || fallbackActorId || null,
    });
  };
  let appClosing = false;
  const parsedPostTurnRefreshMs = Number(env.OMOS_POST_TURN_WORK_REFRESH_MS);
  const postTurnWorkRefreshDelayMs =
    env.OMOS_POST_TURN_WORK_REFRESH_MS !== undefined &&
    env.OMOS_POST_TURN_WORK_REFRESH_MS !== "" &&
    Number.isFinite(parsedPostTurnRefreshMs) &&
    parsedPostTurnRefreshMs >= 0
      ? parsedPostTurnRefreshMs
      : DEFAULT_POST_TURN_REFRESH_DELAY_MS;
  const buildActorRequestContext = (actorId = null) => {
    const cleanActorId =
      typeof actorId === "string" &&
      actorId.trim() &&
      actorId.trim() !== "local-owner" &&
      TRUSTED_ACTOR_ID_RE.test(actorId.trim())
        ? actorId.trim()
        : null;
    if (!cleanActorId) {
      return {
        actorId: null,
        name: "Workspace owner",
        role: "owner",
        isScopedEmployee: false,
      };
    }
    const actorRecord =
      gateway?.actors?.getActor?.(cleanActorId) ||
      gateway?.actors
        ?.listActors?.()
        ?.find((item) => item?.actorId === cleanActorId) ||
      null;
    const roleRaw = actorRecord?.fleetRole || actorRecord?.role;
    return {
      actorId: cleanActorId,
      name:
        typeof actorRecord?.name === "string" && actorRecord.name.trim()
          ? actorRecord.name.trim().slice(0, 128)
          : cleanActorId,
      role:
        typeof roleRaw === "string" && roleRaw.trim()
          ? roleRaw.trim().slice(0, 64)
          : "member",
      isScopedEmployee: true,
    };
  };
  const schedulePostTurnWorkRefresh = (actorId = null) => {
    if (appClosing || native.offline) return;
    const requestActor = buildActorRequestContext(actorId);
    const scopeKey = requestActor.isScopedEmployee
      ? requestActor.actorId
      : "__owner__";
    const existingTimer = postTurnWorkRefreshTimers.get(scopeKey);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      postTurnWorkRefreshTimers.delete(scopeKey);
      if (appClosing || native.offline) return;
      void resolveWorkEntry({
        url: new URL("/api/work", "http://workspace.invalid"),
        requestActor,
        native,
        nativeSnapshotCache,
        sessions,
        background,
        gateway,
        workCache,
        env,
        prewarm: true,
        backgroundRevalidate: true,
      }).catch(() => {});
      void resolveContractsEntry({
        url: new URL("/api/contracts", "http://workspace.invalid"),
        requestActor,
        project,
        gateway,
        native,
        nativeSnapshotCache,
        contractsCache,
        buildContractsPayload,
        env,
        backgroundRevalidate: true,
      }).catch(() => {});
    }, postTurnWorkRefreshDelayMs);
    timer.unref?.();
    postTurnWorkRefreshTimers.set(scopeKey, timer);
  };
  const parsedBootstrapCacheMs = Number(env.OMOS_BOOTSTRAP_CACHE_MS);
  const bootstrapCacheTtlMs =
    Number.isFinite(parsedBootstrapCacheMs) && parsedBootstrapCacheMs >= 0
      ? parsedBootstrapCacheMs
      : 15000;
  const bootstrapMetaCache = {
    entry: null,
    expiresAt: 0,
    inFlight: null,
    version: 0,
    invalidate() {
      this.version += 1;
      this.entry = null;
      this.expiresAt = 0;
      this.inFlight = null;
    },
    async get() {
      const now = Date.now();
      if (
        bootstrapCacheTtlMs > 0 &&
        this.entry &&
        now < this.expiresAt
      ) {
        return this.entry;
      }
      if (this.inFlight) return this.inFlight;
      const version = this.version;
      const promise = Promise.all([
        native.request("snapshot", { action: "status" }),
        native.request("snapshot", { action: "models" }),
      ])
        .then(([status, models]) => {
          const result = { status, models };
          if (bootstrapCacheTtlMs > 0 && this.version === version) {
            this.entry = result;
            this.expiresAt = Date.now() + bootstrapCacheTtlMs;
          }
          return result;
        })
        .finally(() => {
          if (this.inFlight === promise) this.inFlight = null;
        });
      this.inFlight = promise;
      return promise;
    },
  };
  const uiStateDir =
    env?.OMOS_CONTROL_PLANE_DIR ||
    (cacheRoot
      ? path.join(cacheRoot, "control-plane")
      : repoDir
        ? path.join(path.dirname(repoDir), "control-plane")
        : path.join(env?.HOME || os.homedir(), ".fx", "control-plane"));
  const timezoneFilePath = path.join(uiStateDir, "organisation-timezone.json");
  const defaultTimezoneCandidate =
    env?.OMOS_ORG_TIMEZONE ||
    env?.TZ ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC";
  const defaultOrganisationTimezone = isValidIanaTimezone(
    defaultTimezoneCandidate,
  )
    ? String(defaultTimezoneCandidate).trim()
    : "UTC";
  let organisationTimezoneState = {
    timezone: defaultOrganisationTimezone,
    revision: 1,
    updatedAt: "",
  };
  try {
    if (fsSync.existsSync(timezoneFilePath)) {
      const raw = JSON.parse(fsSync.readFileSync(timezoneFilePath, "utf8"));
      if (raw && isValidIanaTimezone(raw.timezone)) {
        organisationTimezoneState = {
          timezone: raw.timezone.trim(),
          revision:
            Number.isInteger(raw.revision) && raw.revision > 0
              ? raw.revision
              : 1,
          updatedAt:
            typeof raw.updatedAt === "string" ? raw.updatedAt : "",
        };
      }
    }
  } catch {
    // Fall back to default organisation timezone if persisted state is unreadable.
  }
  const organisationTimezoneStore = {
    read(requestActor) {
      return {
        ...organisationTimezoneState,
        canEdit: canActorEditOrganisationTimezone(requestActor),
      };
    },
    async update(requestActor, data = {}) {
      if (!canActorEditOrganisationTimezone(requestActor)) {
        const err = new Error(
          "Only workspace owners and admins can change the organisation timezone",
        );
        err.statusCode = 403;
        throw err;
      }
      const nextTimezone =
        typeof data?.timezone === "string" ? data.timezone.trim() : "";
      if (!isValidIanaTimezone(nextTimezone)) {
        const err = new Error(
          "Choose a valid IANA timezone (for example Europe/London or UTC)",
        );
        err.statusCode = 400;
        throw err;
      }
      if (
        Number.isInteger(data?.expectedRevision) &&
        data.expectedRevision > 0 &&
        data.expectedRevision !== organisationTimezoneState.revision
      ) {
        const err = new Error(
          "Organisation timezone changed; reload and try again",
        );
        err.statusCode = 409;
        throw err;
      }
      const next = {
        timezone: nextTimezone,
        revision: organisationTimezoneState.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      await fs.mkdir(path.dirname(timezoneFilePath), {
        recursive: true,
        mode: 0o700,
      });
      const tmpFile = `${timezoneFilePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpFile, JSON.stringify(next, null, 2) + "\n", {
        mode: 0o600,
      });
      await fs.rename(tmpFile, timezoneFilePath);
      organisationTimezoneState = next;
      return {
        ...next,
        canEdit: true,
      };
    },
  };
  let startupError = "",
    initialRetry = null;
  try {
    let autoUpgradeResult = null;
    if (install && String(env?.OMOS_UI_AUTO_UPGRADE ?? "1").trim() !== "0") {
      try {
        autoUpgradeResult = await maybeAutoUpgradeUiTemplate({
          native,
          stateDir: uiStateDir,
          env,
        });
      } catch (upgradeError) {
        console.warn(
          JSON.stringify({
            service: "omos.ui-auto-upgrade/v1",
            action: "error",
            error: upgradeError?.message || String(upgradeError),
          }),
        );
      }
    }
    await artifacts.start({ install });
    if (
      install &&
      autoUpgradeResult?.status === "not-installed" &&
      artifacts.saved?.sourceHash &&
      artifacts.saved?.revision
    ) {
      await recordUiTemplateVersion(uiStateDir, {
        templateHash: artifacts.saved.sourceHash,
        fossilRevision: artifacts.saved.revision,
        upgradedAt: new Date().toISOString(),
      }).catch(() => {});
    }
  } catch (e) {
    startupError = e.message;
  }
  native.on("event", (event) => {
    const evType = event?.data?.type;
    const cacheAction = classifyNativeEventCacheAction(evType);
    if (cacheAction !== "none") {
      const rawTurnId = event?.turn;
      const canonicalTurnId =
        (rawTurnId && sessions.turnAliases?.get?.(rawTurnId)) || rawTurnId;
      const eventTurn = canonicalTurnId
        ? sessions.turns?.get?.(canonicalTurnId)
        : null;
      const rawEventActor =
        eventTurn?.actorId ||
        event?.actorId ||
        event?.actor_id ||
        event?.data?.actorId ||
        event?.data?.actor_id ||
        null;
      const eventActorId =
        typeof rawEventActor === "string" &&
        rawEventActor.trim() &&
        rawEventActor.trim() !== "local-owner" &&
        TRUSTED_ACTOR_ID_RE.test(rawEventActor.trim())
          ? rawEventActor.trim()
          : null;
      const scopePrefix = eventActorId ? `${eventActorId}::` : "__owner__::";

      if (cacheAction === "mark_work_stale") {
        workCache.markStalePrefix?.(scopePrefix);
        invalidateReadCaches({
          invalidateWork: false,
          invalidateContracts: false,
          invalidateCompanyContracts: false,
          invalidateNativeSnapshot: true,
          invalidateSessions: true,
          actorId: eventActorId,
        });
        bootstrapMetaCache.invalidate();
      } else if (cacheAction === "turn_end") {
        workCache.markStalePrefix?.(scopePrefix);
        invalidateReadCaches({
          invalidateWork: false,
          invalidateContracts: false,
          invalidateCompanyContracts: false,
          invalidateNativeSnapshot: true,
          invalidateSessions: true,
          actorId: eventActorId,
        });
        schedulePostTurnWorkRefresh(eventActorId);
        bootstrapMetaCache.invalidate();
      } else if (cacheAction === "invalidate_contracts") {
        invalidateReadCaches({
          invalidateWork: false,
          invalidateContracts: true,
          invalidateCompanyContracts: true,
          invalidateNativeSnapshot: true,
          invalidateSessions: false,
          contractsScopeAll: true,
          actorId: eventActorId,
        });
        bootstrapMetaCache.invalidate();
      }
    } else if (
      typeof evType === "string" &&
      NATIVE_EVENT_INVALIDATE_BOOTSTRAP.has(evType.trim().toLowerCase())
    ) {
      bootstrapMetaCache.invalidate();
    }
    if (evType !== "validate_ui") return;
    void (async () => {
      let receipt;
      try {
        const source = await native.request("ui.inspect", {
          revision: event.data.revision,
        });
        const validatingView = event.background_task
          ? [...views.values()].find(
              (view) => view.artifacts.session === event.parent_session,
            )?.artifacts
          : null;
        const build = await (validatingView || artifacts).validate(source);
        receipt = {
          version: "omos.ui-validation/v1",
          status: "passed",
          revision: event.data.revision,
          source_hash: build.sourceHash,
          bundle_hash: build.bundleHash,
          compiler_identity: build.compilerIdentity,
          files: build.inventory,
          scope:
            "The trusted external compiler built these exact workspace UI bytes with its pinned dependencies. This receipt does not establish visual correctness or external action success.",
        };
      } catch (error) {
        receipt = {
          version: "omos.ui-validation/v1",
          status: "failed",
          revision: event.data.revision,
          error: error.message,
        };
      }
      if (event.background_task)
        await background.request({
          action: "validation",
          task: event.background_task,
          generation: event.generation,
          request_id: event.data.request_id,
          receipt,
        });
      else
        await native.request("validation", {
          turn: event.turn,
          request_id: event.data.request_id,
          receipt,
        });
    })().catch((error) =>
      views
        .get(sessions.turns.get(event.turn)?.owner)
        ?.artifacts.emit("preview-error", { message: error.message }),
    );
  });
  artifacts.previewEnabled = false;
  const sourceService = artifacts,
    views = new Map();
  const uploads = new Map();
  const uploadRoot = path.join(cacheRoot, "uploads");
  await fs.mkdir(uploadRoot, { recursive: true, mode: 0o700 });
  sessions.on("session", (session, turn) => {
    const turnActorId =
      typeof turn?.actorId === "string" &&
      turn.actorId.trim() &&
      turn.actorId.trim() !== "local-owner"
        ? turn.actorId.trim()
        : null;
    const scopePrefix = turnActorId ? `${turnActorId}::` : "__owner__::";
    workCache.markStalePrefix?.(scopePrefix);
    invalidateReadCaches({
      invalidateWork: false,
      invalidateContracts: false,
      invalidateCompanyContracts: false,
      invalidateNativeSnapshot: true,
      invalidateSessions: true,
      actorId: turnActorId,
    });
    sourceService.session = session;
    const view = views.get(turn.owner);
    if (view) {
      view.artifacts.session = session;
      void view.artifacts.refresh();
      publish("session", { session }, turn.owner);
    }
  });
  const uiSessionSecret =
    (typeof env.OMOS_UI_SESSION_SECRET === "string" &&
    env.OMOS_UI_SESSION_SECRET.trim()
      ? env.OMOS_UI_SESSION_SECRET.trim()
      : null) ||
    (typeof token === "string" && token.trim() ? token.trim() : null) ||
    (typeof env.OMOS_GATEWAY_TOKEN === "string" &&
    env.OMOS_GATEWAY_TOKEN.trim()
      ? env.OMOS_GATEWAY_TOKEN.trim()
      : null);
  const cookie = uiSessionSecret
    ? createHmac("sha256", uiSessionSecret)
        .update("omos-ui-cookie-v1")
        .digest("hex")
    : randomBytes(32).toString("hex");
  const csrf = uiSessionSecret
    ? createHmac("sha256", uiSessionSecret)
        .update("omos-ui-csrf-v1")
        .digest("hex")
    : randomBytes(32).toString("hex");
  const parsedMaxClientViews = Number(env.OMOS_MAX_CLIENT_VIEWS);
  const maxClientViews =
    env.OMOS_MAX_CLIENT_VIEWS !== undefined &&
    env.OMOS_MAX_CLIENT_VIEWS !== "" &&
    Number.isFinite(parsedMaxClientViews) &&
    parsedMaxClientViews > 0
      ? Math.floor(parsedMaxClientViews)
      : 10000;
  const streams = new Map();
  const streamsByClient = new Map(); // client -> Set<res>
  const publish = (type, data, client = null) => {
    if (client) {
      const targetStreams = streamsByClient.get(client);
      if (!targetStreams || targetStreams.size === 0) return;
      const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const stream of targetStreams) stream.write(frame);
      return;
    }
    if (streams.size === 0) return;
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams.keys()) stream.write(frame);
  };
  brandingStore?.onChange?.(({ branding, cssVars }) => {
    projectionCache.clear();
    splitProjectionCache.clear();
    invalidateReadCaches();
    publish("branding", { branding, cssVars });
  });
  const pendingInputs = (client) =>
    [...sessions.turns.values()]
      .filter(
        (turn) =>
          turn.status === "waiting" &&
          (!client ||
            turn.owner === client ||
            views.get(client)?.artifacts.session === turn.session),
      )
      .map((turn) => ({
        session: turn.session,
        requests: turn.pending.filter((request) => !request.answer),
      }))
      .concat(
        background
          .pendingInputs()
          .filter(
            (item) =>
              !client || views.get(client)?.artifacts.session === item.session,
          ),
      );
  const inputSignatures = new Map();
  function publishInputs(client) {
    const pending = pendingInputs(client);
    const signature = JSON.stringify(pending);
    if (inputSignatures.get(client) === signature) return;
    inputSignatures.set(client, signature);
    publish("protected-input", pending, client);
  }
  const viewTargets = (view) => [
    ...view.toolTargets,
    ...view.buildTargets,
    ...[...view.backgroundTargets.values()].flat(),
  ];
  background.on("update", (worker) => {
    invalidateReadCaches();
    for (const [client, view] of views) {
      publishInputs(client);
      if (view.artifacts.session !== worker.session) continue;
      const targets =
        worker.record.state === "running" ? changingUi(worker.tools) : [];
      const previous = view.backgroundTargets.get(worker.record.task) || [];
      if (targets.length)
        view.backgroundTargets.set(worker.record.task, targets);
      else view.backgroundTargets.delete(worker.record.task);
      const writesUi = worker.tools.some(
        (tool) =>
          tool.data?.path?.startsWith("ui/") &&
          (["write_file", "edit_file"].includes(tool.title) ||
            (tool.title === "fossil_workspace" &&
              tool.data.action === "write")),
      );
      if (
        writesUi &&
        worker.record.state === "running" &&
        worker.record.worker_session
      ) {
        view.artifacts.previewSession = worker.record.worker_session;
        view.artifacts.previewEnabled = true;
        void view.artifacts.refresh();
      } else if (
        worker.record.state === "completed" &&
        view.artifacts.previewSession === worker.record.worker_session
      ) {
        view.artifacts.previewSession = null;
        void view.artifacts.refresh();
      }
      if (JSON.stringify(previous) !== JSON.stringify(targets))
        publish(
          "ui-activity",
          { targets: viewTargets(view), phase: worker.record.state },
          client,
        );
    }
  });
  function getView(client) {
    if (typeof client !== "string" || !/^[a-f0-9-]{36}$/.test(client))
      throw Error("Invalid browser client identity");
    if (views.has(client)) {
      const existing = views.get(client);
      existing.lastActiveAt = Date.now();
      views.delete(client);
      views.set(client, existing);
      return existing;
    }
    if (views.size >= maxClientViews) {
      let evictedKey = null;
      let evictedView = null;
      for (const [key, candidate] of views) {
        const activeStreams = streamsByClient.get(key);
        if (!activeStreams || activeStreams.size === 0) {
          evictedKey = key;
          evictedView = candidate;
          break;
        }
      }
      if (!evictedKey) throw Error("Too many connected browser clients");
      evictedView.artifacts.stop();
      views.delete(evictedKey);
      inputSignatures.delete(evictedKey);
    }
    const projection = new Artifacts({ native, cacheRoot });
    projection.saved = sourceService.saved;
    projection.current = sourceService.saved;
    projection.lastTrunk = sourceService.lastTrunk;
    projection.builds = sourceService.builds;
    projection.previewEnabled = false;
    projection.on("projection", (state) => {
      invalidateReadCaches();
      publish("projection", state, client);
    });
    projection.on("preview-error", (error) => {
      publish("preview-error", error, client);
      view.buildTargets = [];
      publish("ui-activity", { targets: [], phase: "failed" }, client);
    });
    projection.on("activity", (activity) => {
      view.buildTargets = activity.targets;
      view.buildSourceHash = activity.sourceHash;
      publish("ui-activity", activity, client);
    });
    const view = {
      artifacts: projection,
      buildTargets: [],
      toolTargets: [],
      backgroundTargets: new Map(),
      lastActiveAt: Date.now(),
    };
    views.set(client, view);
    return view;
  }
  sessions.on("update", (turn, event) => {
    for (const client of views.keys())
      if (
        turn.owner === client ||
        views.get(client).artifacts.session === turn.session
      ) {
        const view = views.get(client);
        if (turn.status === "failed") view.buildTargets = [];
        view.toolTargets = ["completed", "failed"].includes(turn.status)
          ? []
          : changingUi(turn.tools);
        if (["tool_start", "tool_end", "turn_end"].includes(event.data.type))
          publish(
            "ui-activity",
            {
              targets: viewTargets(view),
              phase: turn.status,
            },
            client,
          );
        if (
          ["input_required", "input_resolved", "turn_end"].includes(
            event.data.type,
          )
        )
          publishInputs(client);
        if (
          [
            "text_delta",
            "result",
            "turn_end",
            "session",
            "input_required",
          ].includes(event.data.type)
        )
          publish(
            "agent",
            {
              session: turn.session,
              status: turn.status,
              text: turn.text,
              error: turn.error || null,
            },
            client,
          );
      }
    const turnActorId =
      typeof turn?.actorId === "string" &&
      turn.actorId.trim() &&
      turn.actorId.trim() !== "local-owner"
        ? turn.actorId.trim()
        : null;
    const updateCacheAction = classifyNativeEventCacheAction(event?.data?.type);
    if (updateCacheAction === "turn_end") {
      const scopePrefix = turnActorId ? `${turnActorId}::` : "__owner__::";
      workCache.markStalePrefix?.(scopePrefix);
      invalidateReadCaches({
        invalidateWork: false,
        invalidateContracts: false,
        invalidateCompanyContracts: false,
        invalidateNativeSnapshot: true,
        invalidateSessions: true,
        actorId: turnActorId,
      });
      schedulePostTurnWorkRefresh(turnActorId);
      publish("message", { type: "activity" });
    } else if (updateCacheAction === "mark_work_stale") {
      const scopePrefix = turnActorId ? `${turnActorId}::` : "__owner__::";
      workCache.markStalePrefix?.(scopePrefix);
      invalidateReadCaches({
        invalidateWork: false,
        invalidateContracts: false,
        invalidateCompanyContracts: false,
        invalidateNativeSnapshot: true,
        invalidateSessions: true,
        actorId: turnActorId,
      });
      publish("message", { type: "activity" });
    }
    if (event.data.type === "tool_end") {
      const view = views.get(turn.owner);
      if (view) void view.artifacts.refresh();
    }
  });
  native.on("offline", (error) =>
    publish("offline", { message: error.message }),
  );
  const normalizedPublicOrigin = publicOrigin
    ? new URL(publicOrigin).origin
    : null;
  const publicHost = publicOrigin
    ? new URL(publicOrigin).host.toLowerCase()
    : null;
  const rawAdminOrigin =
    adminOrigin ||
    env.OMOS_ADMIN_ORIGIN ||
    (env.OMOS_ADMIN_HOST
      ? /^https?:\/\//i.test(String(env.OMOS_ADMIN_HOST).trim())
        ? String(env.OMOS_ADMIN_HOST).trim()
        : `https://${String(env.OMOS_ADMIN_HOST).trim()}`
      : null);
  const normalizedAdminOrigin = rawAdminOrigin
    ? new URL(rawAdminOrigin).origin
    : null;
  const adminHost = rawAdminOrigin
    ? new URL(rawAdminOrigin).host.toLowerCase()
    : null;
  const effectiveWildcardAppDomain =
    wildcardAppDomain ||
    env.OMOS_WILDCARD_APP_DOMAIN ||
    env.OMOS_WILDCARD_APP_HOST ||
    null;
  const isLoopbackHost = (host) => {
    try {
      const name = new URL("http://" + host).hostname;
      return ["127.0.0.1", "localhost", "[::1]"].includes(name);
    } catch {
      return false;
    }
  };
  const isPublicHost = (host) =>
    Boolean(
      publicHost &&
        typeof host === "string" &&
        host.toLowerCase() === publicHost,
    );
  const isAdminHost = (host) =>
    Boolean(
      adminHost &&
        typeof host === "string" &&
        host.toLowerCase() === adminHost,
    );
  const isWildcardAppHost = (host) =>
    Boolean(
      effectiveWildcardAppDomain &&
        typeof host === "string" &&
        parseWildcardAppHost(host, effectiveWildcardAppDomain),
    );
  const allowedHost = (host) => {
    if (typeof host !== "string" || !host.trim()) return false;
    return (
      isLoopbackHost(host) ||
      isPublicHost(host) ||
      isAdminHost(host) ||
      isWildcardAppHost(host)
    );
  };
  const isAdminOriginRequest = (req) =>
    Boolean(
      adminHost &&
        String(req.headers.host || "").toLowerCase() === adminHost,
    );
  const originMatchesHost = (req) => {
    const host = String(req.headers.host || "").toLowerCase();
    const origin =
      typeof req.headers.origin === "string"
        ? req.headers.origin.toLowerCase()
        : "";
    if (!host || !origin) return false;
    if (isAdminHost(host)) {
      return Boolean(
        normalizedAdminOrigin &&
          origin === normalizedAdminOrigin.toLowerCase(),
      );
    }
    if (isPublicHost(host)) {
      return Boolean(
        normalizedPublicOrigin &&
          origin === normalizedPublicOrigin.toLowerCase(),
      );
    }
    if (isWildcardAppHost(host)) {
      return origin === "https://" + host;
    }
    if (isLoopbackHost(host)) {
      return origin === "http://" + host;
    }
    return false;
  };
  const cookieName = (req) =>
    "omos_ui_" +
    sha(project + String(req.headers.host || "").toLowerCase()).slice(0, 12);
  function authorized(req, mutate = false) {
    if (!allowedHost(req.headers.host)) return false;
    const cookies = Object.fromEntries(
      String(req.headers.cookie || "")
        .split(";")
        .map((x) => {
          const i = x.indexOf("=");
          return i === -1
            ? [x.trim(), ""]
            : [x.slice(0, i).trim(), x.slice(i + 1).trim()];
        }),
    );
    const token = cookies[cookieName(req)] || "";
    if (
      token.length !== cookie.length ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(cookie))
    )
      return false;
    if (mutate) {
      if (
        !originMatchesHost(req) ||
        req.headers["x-omos-csrf"] !== csrf ||
        !String(req.headers["content-type"]).startsWith("application/json")
      )
        return false;
    }
    return true;
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      // Strictly loopback-only per-actor BrowserOS neo MCP Streamable HTTP proxy.
      if (url.pathname.startsWith("/internal/actor-browser-mcp/")) {
        return await handleActorBrowserMcpProxy(req, res, url, {
          workspaceBrowser,
          surfaces: gateway?.surfaces || null,
          resolveUpstream:
            typeof actorBrowserMcpResolver === "function"
              ? actorBrowserMcpResolver
              : (actorId) => workspaceBrowser.resolveActorBrowserMcpUrl(actorId),
        });
      }
      // Strictly loopback-only per-actor Vault Broker proxy (endpoint allowlist, server-side Bearer injection).
      if (url.pathname.startsWith("/internal/actor-vault/")) {
        return await handleActorVaultProxy(req, res, url, {
          env,
          actors: gateway?.actors || null,
        });
      }
      // Kubernetes liveness/readiness probe: fast, zero native IPC, works from
      // kubelet pod IP or loopback without browser host/cookie/CSRF checks.
      if (req.method === "GET" && url.pathname === "/api/host/health") {
        if (await gateway.handle(req, res, url)) return;
      }
      // Public company branding endpoints: accessible on Employee origin,
      // Admin origin, Welcome/Invite page, and channel bots.
      if (
        req.method === "GET" &&
        (url.pathname === "/api/branding" ||
          url.pathname === "/api/branding/logo")
      ) {
        if (await gateway.handle(req, res, url)) return;
      }
      // Scoped AI Metering Gateway proxy (/api/ai-gateway/*) authenticates via
      // revocable per-actor HMAC tokens (Bearer, x-api-key, x-goog-api-key, or ?key=).
      if (url.pathname.startsWith("/api/ai-gateway/")) {
        if (await gateway.handle(req, res, url)) return;
      }
      // Direct bearer-authenticated gateway calls (e.g. chat channels over an
      // internal Docker network or CLI clients) reach the shared gateway
      // contract directly without browser host/cookie/CSRF checks.
      if (url.pathname.startsWith("/api/") && bearerToken(req)) {
        if (await gateway.handle(req, res, url)) {
          if (req.method !== "GET") {
            invalidateReadCachesForHostMutation(req.method, url.pathname);
          }
          return;
        }
        if (
          url.pathname === "/api/timezone" &&
          gateway.auth.authorize(req)
        ) {
          const bearerActor = extractRequestActor(req);
          if (req.method === "GET") {
            return send(res, 200, organisationTimezoneStore.read(bearerActor));
          }
          if (req.method === "PUT" || req.method === "POST") {
            const payload = await body(req);
            return send(
              res,
              200,
              await organisationTimezoneStore.update(bearerActor, payload),
            );
          }
          return send(res, 405, { error: "Method not allowed" });
        }
        if (
          req.method === "GET" &&
          (url.pathname === "/api/native/schedule-series" ||
            url.pathname.startsWith("/api/native/schedule-series/")) &&
          gateway.auth.authorize(req)
        ) {
          const result = await scheduleBridge(native, {
            method: req.method,
            url,
            data: {},
          });
          if (result !== null) return send(res, 200, result);
        }
      }
      if (!allowedHost(req.headers.host))
        return send(res, 403, { error: "Unexpected host" });
      const adminRequest = isAdminOriginRequest(req);
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
        if (
          adminHost &&
          !adminRequest &&
          (url.pathname === "/admin" || url.pathname.startsWith("/admin/"))
        ) {
          return send(res, 404, { error: "Not found" });
        }
        const frameAncestors = adminRequest
          ? "frame-ancestors 'none'"
          : "frame-ancestors 'self' https://web.telegram.org";
        if (url.pathname === "/welcome" || url.pathname === "/welcome/") {
          const { branding, cssVars } = brandingStore.getPublicPayload();
          const inviteToken =
            url.searchParams.get("invite") ||
            url.searchParams.get("token") ||
            "";
          const invite =
            inviteToken && gateway?.actors
              ? gateway.actors.inspectInviteToken(inviteToken)
              : null;
          const html = welcomeDocument({
            branding,
            cssVars,
            invite,
            inviteToken,
          });
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data: blob:; font-src data:; base-uri 'none'; form-action 'self'; ${frameAncestors}`,
            ...(adminRequest ? { "x-frame-options": "DENY" } : {}),
            "x-content-type-options": "nosniff",
          });
          res.end(html);
          return;
        }
        const nonce = randomBytes(18).toString("base64");
        const source = await fs.readFile(
          path.join(root, "src/browser-host.js"),
          "utf8",
        );
        const { branding, cssVars } = brandingStore.getPublicPayload();
        const html = hostDocument({
          nonce,
          csrf,
          basePath,
          recoveryOnly: url.pathname === "/__recovery",
          startupError,
          source,
          branding,
          cssVars,
        });
        const secureCookie =
          String(req.headers["x-forwarded-proto"] || "")
            .split(",")[0]
            .trim()
            .toLowerCase() === "https";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": `${cookieName(req)}=${cookie}; HttpOnly; SameSite=Strict; Path=/${secureCookie ? "; Secure" : ""}`,
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-src 'self' blob:; connect-src 'self' data: blob:; img-src 'self' https: data: blob:; font-src data:; base-uri 'none'; form-action 'none'; ${frameAncestors}`,
          ...(adminRequest ? { "x-frame-options": "DENY" } : {}),
          "x-content-type-options": "nosniff",
        });
        res.end(html);
        return;
      }
      if (!authorized(req, req.method !== "GET"))
        return send(res, 403, {
          error: "Host authentication or origin check failed",
        });
      // Immutable static bundle assets: served from a single pre-encoded UTF-8
      // Buffer across all employees (both workspace & admin origins) with zero
      // per-user JSON serialization or 2.7 MB memory duplication!
      const bundleAssetMatch =
        req.method === "GET"
          ? /^\/api\/host\/bundle\/([a-f0-9]{16,64})\.(js|css)$/i.exec(
              url.pathname,
            )
          : null;
      if (bundleAssetMatch) {
        const reqHash = bundleAssetMatch[1].toLowerCase();
        const ext = bundleAssetMatch[2].toLowerCase();
        let asset = bundleAssets.get(reqHash);
        if (!asset) {
          for (const candidate of [
            sourceService.current,
            sourceService.saved,
            ...[...views.values()].map((v) => v.artifacts.current),
          ]) {
            if (!candidate) continue;
            const hashed = hashBundle(candidate);
            if (
              hashed.bundleKey === reqHash ||
              hashed.scriptHash === reqHash ||
              hashed.cssHash === reqHash ||
              (typeof candidate.bundleHash === "string" &&
                candidate.bundleHash.toLowerCase() === reqHash)
            ) {
              asset = hashed;
              registerBundleAsset(reqHash, hashed);
              break;
            }
          }
        }
        if (!asset) return send(res, 404, { error: "Bundle asset not found" });
        const etag = `"${reqHash}"`;
        const headers = {
          etag,
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        };
        if (etagMatches(req.headers["if-none-match"], etag)) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        const buf = ext === "js" ? asset.scriptBuf : asset.cssBuf;
        res.writeHead(200, {
          ...headers,
          "content-type":
            ext === "js"
              ? "application/javascript; charset=utf-8"
              : "text/css; charset=utf-8",
          "content-length": String(buf.length),
        });
        res.end(buf);
        return;
      }
      const requestActor = extractRequestActor(req);
      if (workspaceBrowser.matches(url)) {
        if (adminRequest)
          return send(res, 404, {
            error: "Personal workspace routes are disabled on the Admin origin",
          });
        return await workspaceBrowser.serve(req, res, url, {
          actorId: requestActor.actorId,
          actorRole: requestActor.role,
        });
      }
      if (adminHost && !adminRequest && isFleetAdminApiPath(url.pathname)) {
        return send(res, 403, {
          error: "Fleet Admin APIs are only accessible on the dedicated Admin origin",
        });
      }
      if (
        adminRequest &&
        ![
          "/api/host/state",
          "/api/host/events",
          "/api/host/projection",
          "/api/host/recovery",
          "/api/bridge",
          "/api/timezone",
        ].includes(url.pathname) &&
        !url.pathname.startsWith("/api/host/bundle/") &&
        !isFleetAdminApiPath(url.pathname) &&
        !url.pathname.startsWith("/api/host/ai-gateway/")
      ) {
        return send(res, 404, {
          error: "Personal workspace routes are disabled on the Admin origin",
        });
      }
      if (url.pathname === "/api/timezone") {
        if (req.method === "GET") {
          return send(res, 200, organisationTimezoneStore.read(requestActor));
        }
        if (req.method === "PUT" || req.method === "POST") {
          const payload = await body(req);
          return send(
            res,
            200,
            await organisationTimezoneStore.update(requestActor, payload),
          );
        }
        return send(res, 405, { error: "Method not allowed" });
      }
      if (url.pathname === "/api/workspace/export") {
        await handleWorkspaceExportRequest(req, res, {
          url,
          method: req.method,
          requestActor,
          isAdminOrigin: adminRequest,
          projectDir: project,
          homeDir: env.HOME || os.homedir(),
          personalDocuments: gateway?.personalDocuments || null,
          sessions,
          checkins: gateway?.checkins || null,
          env,
          branding: brandingStore,
          companyName: brandingStore?.getBranding?.()?.companyName || null,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/contracts") {
        return await handleContractsRequest({
          req,
          res,
          url,
          requestActor,
          isAdminOrigin: adminRequest,
          project,
          gateway,
          native,
          nativeSnapshotCache,
          contractsCache,
          buildContractsPayload,
          env,
        });
      }
      if (
        url.pathname === "/api/host/branding" ||
        url.pathname.startsWith("/api/host/branding/") ||
        url.pathname === "/api/host/admin-command"
      ) {
        const directContext = {
          principal: requestActor.isScopedEmployee
            ? {
                id: requestActor.actorId,
                actorId: requestActor.actorId,
                name: requestActor.name,
                role: requestActor.role,
                fleetRole: requestActor.role,
                source: "adapter",
                scopes: [],
              }
            : {
                id: "browser-admin",
                name: "browser-ui",
                source: "adapter",
                scopes: ["*"],
              },
          requestActor,
        };
        if (await gateway.handle(req, res, url, directContext)) {
          if (req.method !== "GET") {
            invalidateReadCachesForHostMutation(
              req.method,
              url.pathname,
              requestActor.isScopedEmployee ? requestActor.actorId : null,
            );
          }
          return;
        }
      }
      const client =
        req.headers["x-omos-client"] || url.searchParams.get("client");
      const view = getView(client),
        artifacts = view.artifacts;
      // Shared gateway routes (background, agent, input, cancel and turn events)
      // are served by the channel-agnostic layer. Cookie/CSRF already ran above,
      // so pass the browser client through as the authenticated principal.
      const context = {
        principal: requestActor.isScopedEmployee
          ? {
              id: client,
              actorId: requestActor.actorId,
              name: requestActor.name,
              role: requestActor.role,
              fleetRole: requestActor.role,
              source: "adapter",
              scopes: [],
            }
          : {
              id: client,
              name: "browser-ui",
              source: "adapter",
              scopes: ["*"],
            },
        requestActor,
        currentSession: artifacts.session,
        pendingInputs,
        onPrompt: () => {
          artifacts.previewEnabled = true;
        },
      };
      if (await gateway.handle(req, res, url, context)) {
        if (req.method !== "GET") {
          invalidateReadCachesForHostMutation(
            req.method,
            url.pathname,
            requestActor.isScopedEmployee ? requestActor.actorId : null,
          );
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/host/state") {
        await artifacts.refresh();
        return send(res, 200, {
          ...artifacts.publicState(),
          session: artifacts.session,
          uiActivity: { targets: viewTargets(view) },
        });
      }
      if (req.method === "GET" && url.pathname === "/api/host/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        streams.set(res, client);
        let clientStreams = streamsByClient.get(client);
        if (!clientStreams) {
          clientStreams = new Set();
          streamsByClient.set(client, clientStreams);
        }
        clientStreams.add(res);
        if (!artifacts.timer) {
          artifacts.timer = setInterval(() => void artifacts.refresh(), 5000);
          artifacts.timer.unref();
        }
        res.write(
          `event: projection\ndata: ${JSON.stringify(artifacts.publicState())}\n\n`,
        );
        inputSignatures.set(client, JSON.stringify(pendingInputs(client)));
        res.write(
          `event: protected-input\ndata: ${inputSignatures.get(client)}\n\n`,
        );
        res.write(
          `event: ui-activity\ndata: ${JSON.stringify({ targets: viewTargets(view), phase: "snapshot" })}\n\n`,
        );
        const beat = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(beat);
            return;
          }
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(beat);
          }
        }, 15_000);
        beat.unref?.();
        res.on("close", () => {
          clearInterval(beat);
          streams.delete(res);
          const set = streamsByClient.get(client);
          if (set) {
            set.delete(res);
            if (set.size === 0) {
              streamsByClient.delete(client);
              artifacts.stop();
            }
          }
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/host/projection") {
        if (!artifacts.current)
          return send(res, 503, {
            error: startupError || "No verified interface is available",
          });
        const { status, models } = await bootstrapMetaCache.get();
        const current = artifacts.current;
        const publicState = artifacts.publicState();
        const surfaceMode = adminRequest ? "admin" : "workspace";
        const split = url.searchParams.get("split") === "1";
        const { branding: currentBranding, cssVars: currentCssVars } =
          brandingStore.getPublicPayload();
        const liveAssistantName = currentBranding.assistantName;
        const liveCompanyName = currentBranding.companyName;
        const bootstrap = {
          status,
          models: models.models || [],
          activeSession: adminRequest ? null : artifacts.session,
          showToolTraces: env.OMOS_SHOW_TOOL_TRACES === "1",
          assistantName: liveAssistantName,
          companyName: liveCompanyName,
          branding: currentBranding,
          cssVars: currentCssVars,
          surfaceMode,
          adminHostConfigured: Boolean(adminHost),
          ...(adminRequest ? { adminHost } : {}),
          session: {
            userId: requestActor.actorId || "local-owner",
            actorId: requestActor.actorId || "local-owner",
            organisationId: current.workspace,
            name: requestActor.name,
            role: requestActor.role,
            isScopedEmployee: requestActor.isScopedEmployee,
            assistantName: liveAssistantName,
            companyName: liveCompanyName,
            demo: false,
          },
        };
        const { scriptHash, cssHash, bundleKey } = hashBundle(current);
        const projectionHash = sha(JSON.stringify(current.projection ?? null));
        const bootstrapHash = sha(JSON.stringify(bootstrap));
        const stateHash = sha(JSON.stringify(publicState));
        const cacheKey = sha(
          `${split ? "split" : "inline"}:${surfaceMode}:${publicState.revision || ""}:${stateHash}:${scriptHash}:${cssHash}:${projectionHash}:${bootstrapHash}`,
        );
        if (split) {
          let entry = splitProjectionCache.get(cacheKey);
          if (entry) {
            splitProjectionCache.delete(cacheKey);
            splitProjectionCache.set(cacheKey, entry);
          } else {
            const json = JSON.stringify({
              ...publicState,
              bundleHash: publicState.bundleHash || bundleKey,
              scriptUrl: `/api/host/bundle/${bundleKey}.js`,
              cssUrl: `/api/host/bundle/${bundleKey}.css`,
              projection: current.projection,
              bootstrap,
            });
            entry = { etag: `"${cacheKey.slice(0, 32)}"`, json };
            splitProjectionCache.set(cacheKey, entry);
            while (splitProjectionCache.size > 512)
              splitProjectionCache.delete(
                splitProjectionCache.keys().next().value,
              );
          }
          return sendCachedJson(req, res, {
            json: entry.json,
            etag: entry.etag,
            cacheControl: "private, no-cache",
            vary: "x-omos-client, host, x-omos-actor-id",
          });
        }
        let entry = projectionCache.get(cacheKey);
        if (entry) {
          projectionCache.delete(cacheKey);
          projectionCache.set(cacheKey, entry);
        } else {
          const json = JSON.stringify({
            ...publicState,
            script: current.script,
            css: current.css,
            projection: current.projection,
            bootstrap,
          });
          entry = { etag: `"${cacheKey.slice(0, 32)}"`, json };
          projectionCache.set(cacheKey, entry);
          while (projectionCache.size > 4)
            projectionCache.delete(projectionCache.keys().next().value);
        }
        return sendCachedJson(req, res, {
          json: entry.json,
          etag: entry.etag,
          cacheControl: "private, no-cache",
          vary: "x-omos-client, host, x-omos-actor-id",
        });
      }
      if (req.method === "POST" && url.pathname === "/api/host/recovery") {
        const action = await body(req);
        invalidateReadCaches();
        if (action.action === "saved") artifacts.fallback();
        else if (action.action === "retry") {
          if (!sourceService.saved) {
            initialRetry ||= sourceService.start({ install }).finally(() => {
              initialRetry = null;
            });
            await initialRetry;
            startupError = "";
          }
          await artifacts.retry();
        } else throw Error("Unknown recovery action");
        return send(res, 200, artifacts.publicState());
      }
      if (req.method === "POST" && url.pathname === "/api/host/state") {
        const state = await body(req);
        if (
          state.installedSource &&
          state.installedSource === view.buildSourceHash &&
          state.installedSource === artifacts.current?.sourceHash
        ) {
          view.buildTargets = [];
          view.buildSourceHash = null;
          publish(
            "ui-activity",
            { targets: viewTargets(view), phase: "installed" },
            client,
          );
        }
        if (state.session) {
          artifacts.session = state.session;
          if (state.preview === true) artifacts.previewEnabled = true;
          publishInputs(client);
          await artifacts.refresh();
        }
        return send(res, 200, { ok: true });
      }
      if (
        !adminRequest &&
        req.method === "GET" &&
        (url.pathname === "/api/native/schedule-series" ||
          url.pathname.startsWith("/api/native/schedule-series/"))
      ) {
        const result = await scheduleBridge(native, {
          method: req.method,
          url,
          data: {},
        });
        if (result !== null) return send(res, 200, result);
      }
      if (url.pathname === "/api/bridge") {
        const request = await body(req, 40 * 1024 * 1024);
        if (
          !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method) ||
          typeof request.url !== "string"
        )
          return send(res, 400, { error: "Invalid bridge request" });
        const bridgeUrl = new URL(request.url, "http://workspace.invalid");
        if (adminHost && !adminRequest && isFleetAdminApiPath(bridgeUrl.pathname)) {
          return send(res, 403, {
            error: "Fleet Admin APIs are only accessible on the dedicated Admin origin",
          });
        }
        if (adminRequest && !isAdminOriginAllowedBridgePath(bridgeUrl.pathname)) {
          return send(res, 404, {
            error: "Personal workspace routes are disabled on the Admin origin",
          });
        }
        const mutating = request.method !== "GET";
        const scopedBridgeActorId = requestActor.isScopedEmployee
          ? requestActor.actorId
          : null;
        const invalidateForBridgeMutation = () => {
          if (!mutating) return;
          const p = bridgeUrl.pathname;
          if (
            p.startsWith("/api/host/") ||
            p === "/api/contracts" ||
            p.startsWith("/api/contracts/")
          ) {
            invalidateReadCachesForHostMutation(
              request.method,
              p,
              scopedBridgeActorId,
            );
            return;
          }
          if (
            p === "/api/timezone" ||
            p === "/api/profile/photo" ||
            p.startsWith("/api/checkins") ||
            p === "/api/channels" ||
            p.startsWith("/api/channels/")
          ) {
            return;
          }
          if (
            p === "/api/conversations" ||
            p.startsWith("/api/conversations/")
          ) {
            sessions.invalidateSnapshotCache?.();
            return;
          }
          if (p === "/api/chat" || p.startsWith("/api/chat/")) {
            const scopePrefix = scopedBridgeActorId
              ? `${scopedBridgeActorId}::`
              : "__owner__::";
            workCache.markStalePrefix?.(scopePrefix);
            invalidateReadCaches({
              invalidateWork: false,
              invalidateContracts: false,
              invalidateCompanyContracts: false,
              invalidateNativeSnapshot: true,
              invalidateSessions: true,
              actorId: scopedBridgeActorId,
            });
            return;
          }
          if (
            p === "/api/background" ||
            p.startsWith("/api/documents/uploads") ||
            p === "/api/native/schedules" ||
            p.startsWith("/api/native/schedules/") ||
            p === "/api/native/schedule-series" ||
            p.startsWith("/api/native/schedule-series/")
          ) {
            invalidateReadCaches({
              invalidateWork: true,
              invalidateContracts: false,
              invalidateCompanyContracts: false,
              invalidateNativeSnapshot: true,
              invalidateSessions: true,
              actorId: scopedBridgeActorId,
            });
            return;
          }
          if (scopedBridgeActorId) {
            invalidateReadCaches({
              invalidateWork: true,
              invalidateContracts: true,
              invalidateCompanyContracts: false,
              invalidateNativeSnapshot: true,
              invalidateSessions: true,
              contractsScopeAll: false,
              actorId: scopedBridgeActorId,
            });
          } else {
            invalidateReadCaches();
          }
        };
        invalidateForBridgeMutation();
        try {
          return await routeBridge({
            url: bridgeUrl,
            method: request.method,
            data: request.body ? JSON.parse(request.body) : {},
            res,
            req,
            native,
            sessions,
            artifacts,
            project,
            client,
            uploads,
            uploadRoot,
            workspaceBrowser,
            profile,
            background,
            workCache,
            contractsCache,
            buildContractsPayload,
            nativeSnapshotCache,
            bootstrapMetaCache,
            gateway,
            context,
            requestActor,
            isAdminOrigin: adminRequest,
            env,
            normalizedPublicOrigin,
            assistantName: getAssistantName(),
            brandingStore,
            organisationTimezoneStore,
          });
        } finally {
          invalidateForBridgeMutation();
        }
      }
      send(res, 404, { error: "Unknown host route" });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = Number.isInteger(error?.statusCode)
        ? error.statusCode
        : Number.isInteger(error?.status)
          ? error.status
          : [
                "TurnInProgress",
                "WorkspaceRevisionChanged",
                "TaskAlreadyScheduled",
                "ScheduleIsRunning",
                "ScheduleIsFinal",
              ].includes(error.code)
            ? 409
            : 400;
      send(res, status, {
        error: error.message,
      });
    }
  });
  // Keep Node idle keep-alive sockets open longer than Caddy's 60s upstream
  // pool so the proxy always closes idle connections first (preventing 502s).
  server.keepAliveTimeout = 125_000;
  server.headersTimeout = 130_000;
  server.on("upgrade", (req, socket, head) => {
    if (!authorized(req) || isAdminOriginRequest(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      socket.destroy();
      return;
    }
    if (
      url.pathname !== "/api/browser/desktop/websockify" ||
      url.search ||
      !originMatchesHost(req) ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      !/^[A-Za-z0-9+/]{22}==$/.test(req.headers["sec-websocket-key"] || "") ||
      req.headers["sec-websocket-version"] !== "13"
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const requestActor = extractRequestActor(req);
    workspaceBrowser.upgrade(req, socket, head, {
      actorId: requestActor.actorId,
      actorRole: requestActor.role,
    });
  });
  // Adaptive background polling: 25s when idle (0 active turns and 0 active
  // background workers) to avoid fossil fork storms, speeding up to 3s only
  // while a turn, background worker, or pending worker control is active.
  const BACKGROUND_POLL_IDLE_MS = 25_000;
  const BACKGROUND_POLL_ACTIVE_MS = 3_000;
  let backgroundClosed = false;
  let backgroundTimerInterval = BACKGROUND_POLL_IDLE_MS;
  const hasActiveBackgroundActivity = () =>
    [...sessions.turns.values()].some((t) =>
      ["running", "waiting"].includes(t.status),
    ) ||
    [...background.workers.values()].some((w) =>
      ["queued", "starting", "running"].includes(w.record?.state),
    ) ||
    (background.controls?.size || 0) > 0;
  const scheduleBackgroundPoll = (delayMs = null) => {
    if (backgroundClosed) return;
    clearTimeout(backgroundTimer);
    const interval =
      delayMs ??
      (hasActiveBackgroundActivity()
        ? BACKGROUND_POLL_ACTIVE_MS
        : BACKGROUND_POLL_IDLE_MS);
    backgroundTimerInterval = interval;
    backgroundTimer = setTimeout(() => {
      if (backgroundClosed) return;
      const run = !native.offline
        ? background.refresh().catch(() => {})
        : Promise.resolve();
      void run.finally(() => scheduleBackgroundPoll());
    }, interval);
    backgroundTimer.unref();
  };
  const nudgeBackgroundPoll = () => {
    if (
      !backgroundClosed &&
      backgroundTimerInterval > BACKGROUND_POLL_ACTIVE_MS &&
      hasActiveBackgroundActivity()
    ) {
      scheduleBackgroundPoll(BACKGROUND_POLL_ACTIVE_MS);
    }
  };
  sessions.on("update", nudgeBackgroundPoll);
  background.on("update", nudgeBackgroundPoll);
  scheduleBackgroundPoll();
  const parsedPrewarmDelayMs = Number(env?.OMOS_CACHE_PREWARM_DELAY_MS);
  const prewarmDelayMs =
    env?.OMOS_CACHE_PREWARM_DELAY_MS !== undefined &&
    env?.OMOS_CACHE_PREWARM_DELAY_MS !== "" &&
    Number.isFinite(parsedPrewarmDelayMs) &&
    parsedPrewarmDelayMs >= 0
      ? parsedPrewarmDelayMs
      : DEFAULT_STARTUP_PREWARM_DELAY_MS;
  const parsedPrewarmConcurrency = Number(env?.OMOS_CACHE_PREWARM_CONCURRENCY);
  const prewarmConcurrency =
    env?.OMOS_CACHE_PREWARM_CONCURRENCY !== undefined &&
    env?.OMOS_CACHE_PREWARM_CONCURRENCY !== "" &&
    Number.isFinite(parsedPrewarmConcurrency) &&
    parsedPrewarmConcurrency >= 1
      ? Math.floor(parsedPrewarmConcurrency)
      : DEFAULT_STARTUP_PREWARM_CONCURRENCY;
  const prewarmEnabled =
    String(env?.OMOS_CACHE_PREWARM ?? "1").trim() !== "0";
  const startupPrewarmer = prewarmEnabled
    ? scheduleStartupCachePrewarm({
        delayMs: prewarmDelayMs,
        maxTargets: DEFAULT_STARTUP_PREWARM_MAX_ACTORS,
        concurrency: prewarmConcurrency,
        isClosed: () => backgroundClosed || Boolean(native.offline),
        listTargets: () => {
          const targets = [];
          const seen = new Set();
          const revoked = new Set();
          const actors = gateway?.actors?.listActors?.();
          if (Array.isArray(actors)) {
            for (const actor of actors) {
              if (!actor) continue;
              const actorId =
                typeof actor.actorId === "string" ? actor.actorId.trim() : "";
              if (
                actor.status &&
                String(actor.status).toLowerCase() !== "active"
              ) {
                if (actorId) revoked.add(actorId);
                continue;
              }
              if (
                !actorId ||
                actorId === "local-owner" ||
                !TRUSTED_ACTOR_ID_RE.test(actorId) ||
                seen.has(actorId)
              ) {
                continue;
              }
              seen.add(actorId);
              targets.push({
                actorId,
                name:
                  typeof actor.name === "string" && actor.name.trim()
                    ? actor.name.trim().slice(0, 128)
                    : actorId,
                role:
                  typeof (actor.fleetRole || actor.role) === "string" &&
                  String(actor.fleetRole || actor.role).trim()
                    ? String(actor.fleetRole || actor.role).trim().slice(0, 64)
                    : "member",
                isScopedEmployee: true,
              });
            }
          }
          // Also include any active provisioned actor homes on disk not yet in registry.
          try {
            const actorsRoot = path.join(env?.HOME || os.homedir(), "actors");
            if (fsSync.existsSync(actorsRoot)) {
              for (const entry of fsSync.readdirSync(actorsRoot, {
                withFileTypes: true,
              })) {
                if (!entry.isDirectory()) continue;
                const actorId = entry.name.trim();
                if (
                  !actorId ||
                  actorId === "local-owner" ||
                  !TRUSTED_ACTOR_ID_RE.test(actorId) ||
                  seen.has(actorId) ||
                  revoked.has(actorId)
                ) {
                  continue;
                }
                const personalFossil = path.join(
                  actorsRoot,
                  actorId,
                  ".fx",
                  "instances",
                  "personal.fossil",
                );
                if (!fsSync.existsSync(personalFossil)) continue;
                seen.add(actorId);
                targets.push({
                  actorId,
                  name: actorId,
                  role: "member",
                  isScopedEmployee: true,
                });
              }
            }
          } catch {}
          targets.push({
            actorId: null,
            name: "Workspace owner",
            role: "owner",
            isScopedEmployee: false,
          });
          return targets;
        },
        warmTarget: async (requestActor) => {
          if (backgroundClosed || native.offline) return;
          await Promise.allSettled([
            resolveWorkEntry({
              url: new URL("/api/work", "http://workspace.invalid"),
              requestActor,
              native,
              nativeSnapshotCache,
              sessions,
              background,
              gateway,
              workCache,
              env,
              prewarm: true,
            }),
            resolveContractsEntry({
              url: new URL("/api/contracts", "http://workspace.invalid"),
              requestActor,
              project,
              gateway,
              native,
              nativeSnapshotCache,
              contractsCache,
              buildContractsPayload,
              env,
            }),
          ]);
        },
      })
    : null;
  const close = async () => {
    appClosing = true;
    backgroundClosed = true;
    startupPrewarmer?.cancel();
    for (const timer of postTurnWorkRefreshTimers.values()) {
      clearTimeout(timer);
    }
    postTurnWorkRefreshTimers.clear();
    clearTimeout(backgroundTimer);
    sessions.off("update", nudgeBackgroundPoll);
    background.off("update", nudgeBackgroundPoll);
    workspaceBrowser.close();
    artifacts.stop();
    for (const view of views.values()) view.artifacts.stop();
    for (const stream of streams.keys()) stream.end();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await gateway.close();
  };
  return {
    server,
    gateway,
    native,
    artifacts,
    sessions,
    views,
    branding: brandingStore,
    workCache,
    contractsCache,
    startupPrewarmer,
    close,
    startupError,
  };
}
function isFleetAdminApiPath(pathname) {
  return (
    pathname === "/api/host/actors" ||
    pathname.startsWith("/api/host/actors/") ||
    pathname.startsWith("/api/host/channels/") ||
    pathname.startsWith("/api/host/invites/") ||
    pathname === "/api/host/sandboxes" ||
    pathname.startsWith("/api/host/sandboxes/") ||
    pathname === "/api/host/surfaces" ||
    pathname.startsWith("/api/host/surfaces/") ||
    pathname.startsWith("/api/host/fleet/") ||
    pathname === "/api/host/ai-gateway/usage" ||
    pathname === "/api/host/ai-gateway/token" ||
    pathname === "/api/host/proposals" ||
    pathname.startsWith("/api/host/proposals/") ||
    pathname.startsWith("/api/checkins/admin/") ||
    pathname === "/api/host/branding" ||
    pathname.startsWith("/api/host/branding/") ||
    pathname === "/api/host/admin-command"
  );
}
function isAdminOriginAllowedBridgePath(pathname) {
  return (
    pathname === "/api/session" ||
    pathname === "/api/timezone" ||
    pathname === "/api/branding" ||
    isFleetAdminApiPath(pathname) ||
    pathname.startsWith("/api/host/ai-gateway/")
  );
}
async function routeBridge({
  url,
  method,
  data,
  res,
  req,
  native,
  sessions,
  artifacts,
  project,
  client,
  uploads,
  uploadRoot,
  workspaceBrowser,
  profile,
  background,
  workCache,
  contractsCache = null,
  buildContractsPayload = buildActorContractsPayload,
  nativeSnapshotCache = null,
  bootstrapMetaCache = null,
  gateway,
  context,
  requestActor = extractRequestActor(req),
  isAdminOrigin = false,
  env = process.env,
  normalizedPublicOrigin = null,
  assistantName = "OmniSeed",
  brandingStore = null,
  organisationTimezoneStore = null,
}) {
  const pathname = url.pathname;
  const isFleetHostRoute =
    pathname === "/api/branding" ||
    pathname === "/api/host/branding" ||
    pathname.startsWith("/api/host/branding/") ||
    pathname === "/api/host/admin-command" ||
    pathname === "/api/host/actors" ||
    pathname.startsWith("/api/host/actors/") ||
    pathname.startsWith("/api/host/channels/") ||
    pathname.startsWith("/api/host/invites/") ||
    pathname === "/api/host/sandboxes" ||
    pathname.startsWith("/api/host/sandboxes/") ||
    pathname === "/api/host/surfaces" ||
    pathname.startsWith("/api/host/surfaces/") ||
    pathname.startsWith("/api/host/fleet/") ||
    pathname.startsWith("/api/host/ai-gateway/") ||
    pathname === "/api/host/proposals" ||
    pathname.startsWith("/api/host/proposals/");
  if (isFleetHostRoute && gateway) {
    const rawBody =
      method === "GET"
        ? ""
        : JSON.stringify(data && typeof data === "object" ? data : {});
    const syntheticReq = {
      method,
      url: url.pathname + url.search,
      headers: {
        ...req.headers,
        "content-type": "application/json",
      },
      async *[Symbol.asyncIterator]() {
        if (rawBody) yield Buffer.from(rawBody, "utf8");
      },
    };
    const handled = await gateway.handle(syntheticReq, res, url, context);
    if (handled) return;
  }
  if (pathname === "/api/background") {
    if (method === "GET") {
      const session = url.searchParams.get("session");
      return send(res, 200, {
        workers:
          (await background.refresh(session),
          session
            ? background.forSession(session)
            : [...background.workers.values()]),
      });
    }
    if (method === "POST") {
      if (!["steer", "cancel", "resume"].includes(data.action))
        return send(res, 409, {
          error:
            "Use the protected worker request outside the workspace interface.",
        });
      return send(res, 200, await background.request(data));
    }
  }
  if (pathname.startsWith("/api/checkins") && gateway?.checkins) {
    const normalizedRole = String(requestActor.role || "").trim().toLowerCase();
    const isAdminActor =
      !requestActor.isScopedEmployee ||
      normalizedRole === "owner" ||
      normalizedRole === "admin" ||
      normalizedRole === "org_admin";
    const handled = await gateway.checkins.handleCheckinRequest(req, res, {
      url,
      method,
      actorId: requestActor.actorId || "local-owner",
      isAdmin: isAdminActor,
      allowActorOverride: false,
      readBody: () => data,
    });
    if (handled) return;
  }
  if (
    pathname.startsWith("/api/documents/uploads") &&
    gateway?.personalDocuments
  ) {
    const handled = await handlePersonalDocumentsRequest(req, res, {
      url,
      method,
      data,
      actorId: requestActor.actorId || "owner",
      store: gateway.personalDocuments,
    });
    if (handled) return;
  }
  if (pathname === "/api/workspace/export") {
    const handled = await handleWorkspaceExportRequest(req, res, {
      url,
      method,
      requestActor,
      isAdminOrigin,
      projectDir: project,
      homeDir: env.HOME || os.homedir(),
      personalDocuments: gateway?.personalDocuments || null,
      sessions,
      checkins: gateway?.checkins || null,
      env,
      branding: brandingStore,
      companyName: brandingStore?.getBranding?.()?.companyName || null,
    });
    if (handled) return;
  }
  if (pathname === "/api/channels" || pathname === "/api/channels/pair") {
    const companyChannels = resolveCompanyChannelsConfig(env);
    const resolveSelfServeActor = () => {
      if (requestActor.isScopedEmployee && requestActor.actorId) {
        const record = gateway?.actors?.getActor(requestActor.actorId) || null;
        return {
          actorId: requestActor.actorId,
          actorName: record?.name || requestActor.name || requestActor.actorId,
          fleetMode: true,
        };
      }
      const activeOwner = gateway?.actors
        ? gateway.actors
            .listActors()
            .find((a) => a.status === "active" && a.fleetRole === "owner") ||
          null
        : null;
      if (activeOwner) {
        return {
          actorId: activeOwner.actorId,
          actorName: activeOwner.name,
          fleetMode: true,
        };
      }
      return {
        actorId: null,
        actorName: requestActor.name || "Workspace owner",
        fleetMode: false,
      };
    };
    const resolved = resolveSelfServeActor();

    if (pathname === "/api/channels" && method === "GET") {
      if (!resolved.actorId) {
        return send(res, 200, {
          actorId: null,
          actorName: resolved.actorName,
          fleetMode: false,
          message:
            "No active fleet actor profile is minted yet. Mint an owner or employee actor in Fleet Admin to enable self-serve channel pairing.",
          companyChannels,
          bindings: [],
          web: {
            connected: true,
            origin: normalizedPublicOrigin,
          },
        });
      }
      return send(res, 200, {
        actorId: resolved.actorId,
        actorName: resolved.actorName,
        fleetMode: true,
        companyChannels,
        bindings: gateway?.actors
          ? gateway.actors.listActorChannels(resolved.actorId)
          : [],
        web: {
          connected: true,
          origin: normalizedPublicOrigin,
        },
      });
    }

    if (pathname === "/api/channels/pair" && method === "POST") {
      if (!gateway?.actors) {
        return send(res, 503, { error: "Actor mint service is not configured" });
      }
      if (!resolved.actorId) {
        return send(res, 409, {
          actorId: null,
          fleetMode: false,
          error:
            "No active fleet actor profile is available to pair channels. Mint an owner or employee actor in Fleet Admin first.",
        });
      }
      const result = gateway.actors.createChannelPairCode(resolved.actorId, {
        channel: data.channel,
        ...(data.ttlSeconds !== undefined
          ? { ttlSeconds: data.ttlSeconds }
          : {}),
        telegramBotUsername: companyChannels.telegram.botUsername,
        whatsappNumber: companyChannels.whatsapp.number,
      });
      return send(res, 201, result);
    }

    if (pathname === "/api/channels" && method === "DELETE") {
      if (!gateway?.actors) {
        return send(res, 503, { error: "Actor mint service is not configured" });
      }
      if (!resolved.actorId) {
        return send(res, 409, {
          actorId: null,
          fleetMode: false,
          error: "No active fleet actor profile is available.",
        });
      }
      const channel =
        data?.channel !== undefined && data?.channel !== null
          ? data.channel
          : url.searchParams.get("channel") || "";
      const externalId =
        data?.externalId !== undefined && data?.externalId !== null
          ? data.externalId
          : url.searchParams.get("externalId") || null;
      const result = gateway.actors.unbindActorChannel(resolved.actorId, {
        channel,
        externalId,
      });
      return send(res, 200, result);
    }

    return send(res, 405, { error: "Method not allowed" });
  }
  if (
    pathname === "/api/native/schedules" ||
    pathname.startsWith("/api/native/schedules/") ||
    pathname === "/api/native/schedule-series" ||
    pathname.startsWith("/api/native/schedule-series/")
  ) {
    const result = await scheduleBridge(native, { method, url, data });
    if (result !== null) return send(res, 200, result);
  }
  if (method === "GET" && pathname === "/api/native/browser")
    return send(
      res,
      200,
      await workspaceBrowser.status({
        actorId: requestActor.actorId,
        actorRole: requestActor.role,
        wake: url.searchParams.get("wake") === "1",
      }),
    );
  if (method === "GET" && pathname === "/api/session") {
    const liveBranding = brandingStore ? brandingStore.getBranding() : null;
    return send(res, 200, {
      userId: requestActor.actorId || "local-owner",
      actorId: requestActor.actorId || "local-owner",
      organisationId: artifacts.current?.workspace,
      name: requestActor.name,
      role: requestActor.role,
      isScopedEmployee: requestActor.isScopedEmployee,
      assistantName: liveBranding?.assistantName || assistantName,
      companyName: liveBranding?.companyName || "OmniSeed",
      ...(liveBranding ? { branding: liveBranding } : {}),
      demo: false,
      avatarUrl: await profile.read(),
    });
  }
  if (method === "POST" && pathname === "/api/profile/photo")
    return send(res, 200, { avatarUrl: await profile.update(data.content) });
  if (pathname === "/api/timezone") {
    if (method === "GET") {
      return send(
        res,
        200,
        organisationTimezoneStore
          ? organisationTimezoneStore.read(requestActor)
          : {
              timezone:
                Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
              revision: 1,
              updatedAt: "",
              canEdit: canActorEditOrganisationTimezone(requestActor),
            },
      );
    }
    if (method === "PUT" || method === "POST") {
      if (!organisationTimezoneStore) {
        return send(res, 503, {
          error: "Organisation timezone store is unavailable",
        });
      }
      return send(
        res,
        200,
        await organisationTimezoneStore.update(requestActor, data),
      );
    }
    return send(res, 405, { error: "Method not allowed" });
  }
  if (method === "GET" && pathname === "/api/context/classification")
    return send(res, 200, { enabled: false });
  if (method === "GET" && pathname === "/api/conversations")
    return send(res, 200, {
      conversations: await sessions.list({ actorId: requestActor.actorId }),
    });
  if (
    method === "GET" &&
    /^\/api\/conversations\/[a-zA-Z0-9_.-]+$/.test(pathname)
  )
    return send(
      res,
      200,
      await sessions.read(pathname.split("/").pop(), {
        actorId: requestActor.actorId,
      }),
    );
  if (
    method === "PATCH" &&
    /^\/api\/conversations\/[a-zA-Z0-9_.-]+$/.test(pathname)
  )
    return send(
      res,
      200,
      await sessions.rename(pathname.split("/").pop(), {
        ...data,
        actorId: requestActor.actorId,
      }),
    );
  if (method === "GET" && pathname === "/api/chat/models") {
    const { models, status } = bootstrapMetaCache
      ? await bootstrapMetaCache.get()
      : {
          models: await native.request("snapshot", { action: "models" }),
          status: await native.request("snapshot", { action: "status" }),
        };
    const choices = [...(models.models || [])];
    if (status.model && !choices.some((model) => model.id === status.model))
      choices.unshift({ id: status.model, source: status.provider });
    return send(res, 200, {
      models: choices.map((m) => ({
        id: m.id,
        model: m.id,
        provider: m.source || status.provider,
        purpose: "chat",
        isDefault: m.id === status.model,
      })),
      defaultModelId: status.model,
    });
  }
  if (method === "POST" && pathname === "/api/chat/uploads") {
    if (
      typeof data.content !== "string" ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data.content)
    )
      throw Error("Invalid image");
    const bytes = Buffer.from(data.content, "base64");
    if (!bytes.length || bytes.length > 4000000)
      throw Error("Choose an image up to 4 MB");
    let mime, suffix;
    if (
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      mime = "image/png";
      suffix = "png";
    } else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
      mime = "image/jpeg";
      suffix = "jpg";
    } else if (
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP"
    ) {
      mime = "image/webp";
      suffix = "webp";
    } else throw Error("Use PNG, JPEG or WebP images");
    const id = randomUUID(),
      file = path.join(uploadRoot, id + "." + suffix);
    await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    uploads.set(id, { path: file });
    return send(res, 200, {
      id,
      name: String(data.name || "Image").slice(0, 200),
      mimeType: mime,
      size: bytes.length,
    });
  }
  if (method === "POST" && pathname === "/api/chat") {
    if (data.images) throw Error("Use uploaded image handles");
    const handles = data.attachmentIds || [];
    if (
      !Array.isArray(handles) ||
      handles.length > 5 ||
      handles.some((id) => !uploads.has(id))
    )
      throw Error("An image upload expired; attach it again");
    data.images = handles.map((id) => uploads.get(id).path);
    if (typeof data.text !== "string" || !data.text.trim())
      return send(res, 400, { error: "Enter a message" });
    artifacts.previewEnabled = true;
    const actorBrowserMcpUrl = workspaceBrowser.resolveActorBrowserMcpUrl(
      requestActor.actorId,
      { actorRole: requestActor.role },
    );
    const preflight =
      typeof sessions.preflightPrompt === "function"
        ? await sessions.preflightPrompt({
            ...data,
            actorId: requestActor.actorId,
          })
        : { id: data.requestId || randomUUID() };
    // Flush SSE headers + initial acknowledgement immediately before awaiting
    // runner acquisition / native prompt dispatch so clients see instant feedback.
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");
    res.write(
      "data: " +
        JSON.stringify({
          type: "turn_accepted",
          data: {
            turnId: preflight.id,
            ...(data.conversationId
              ? { conversationId: data.conversationId }
              : {}),
          },
        }) +
        "\n\n",
    );
    let turn;
    try {
      turn = await sessions.prompt({
        ...data,
        requestId: preflight.id,
        owner: client,
        actorId: requestActor.actorId,
        sourceChannel: "web",
        ...(actorBrowserMcpUrl ? { actorBrowserMcpUrl } : {}),
      });
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          "data: " +
            JSON.stringify({
              type: "error",
              data: { message: err?.message || "Prompt failed" },
            }) +
            "\n\n",
        );
        res.end();
      }
      return;
    }
    return eventStream(req, res, turn.session, turn, sessions, {
      headersAlreadySent: true,
    });
  }
  if (method === "GET" && pathname === "/api/chat") {
    const id = url.searchParams.get("conversationId");
    const turn = await sessions.restoreTurn(id, {
      actorId: requestActor.actorId,
    });
    if (turn) {
      const saved = await sessions.read(id, { actorId: requestActor.actorId });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      });
      res.write(
        "data: " +
          JSON.stringify({
            type: "snapshot",
            data: {
              conversationId: id,
              status: turn.status,
              messages: saved.messages,
              activeText: turn.text,
              activeComponents: turn.tools,
              activeMessageId: turn.messageId,
              pendingRequests: turn.pending,
            },
          }) +
          "\n\n",
      );
      if (["completed", "failed", "waiting"].includes(turn.status)) {
        res.end();
        return;
      }
      res.write(
        "data: " +
          JSON.stringify({ type: "status", data: { label: "Reconnected" } }) +
          "\n\n",
      );
      let reconnectClosed = false;
      let reconnectKeepalive = null;
      const stopReconnect = () => {
        if (reconnectClosed) return;
        reconnectClosed = true;
        if (reconnectKeepalive) {
          clearInterval(reconnectKeepalive);
          reconnectKeepalive = null;
        }
        sessions.off("update", listener);
      };
      const listener = (updated, event) => {
        if (updated !== turn || reconnectClosed) return;
        const value =
          event.data.type === "input_resolved"
            ? { type: "input.resolved", data: {} }
            : sessions.envelope(turn, event);
        if (value) res.write("data: " + JSON.stringify(value) + "\n\n");
        if (
          event.data.type === "turn_end" ||
          event.data.type === "input_required"
        ) {
          stopReconnect();
          res.end();
        }
      };
      sessions.on("update", listener);
      reconnectKeepalive = setInterval(() => {
        if (reconnectClosed || res.destroyed || res.writableEnded) {
          stopReconnect();
          return;
        }
        try {
          res.write(": keepalive\n\n");
        } catch {
          stopReconnect();
        }
      }, 15_000);
      reconnectKeepalive.unref?.();
      res.on("close", () => stopReconnect());
      return;
    }
    const saved = await sessions.read(id, { actorId: requestActor.actorId });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    });
    res.end(
      "data: " +
        JSON.stringify({
          type: "snapshot",
          data: {
            conversationId: id,
            status: "completed",
            messages: saved.messages,
            pendingRequests: [],
          },
        }) +
        "\n\n",
    );
    return;
  }
  if (method === "POST" && pathname === "/api/chat/input")
    return send(res, 409, {
      error: "Use the protected agent request above the workspace interface.",
    });
  if (method === "POST" && pathname === "/api/chat/cancel") {
    if (requestActor.actorId && data.conversationId) {
      sessions._assertActorAccess?.(data.conversationId, requestActor.actorId);
    }
    const turnId =
      typeof data.turnId === "string" && data.turnId.trim()
        ? data.turnId.trim()
        : null;
    await sessions.cancel(data.conversationId, client, turnId);
    return send(res, 200, { ok: true });
  }
  if (method === "POST" && pathname === "/api/chat/steer") {
    if (requestActor.actorId && data.conversationId) {
      sessions._assertActorAccess?.(data.conversationId, requestActor.actorId);
    }
    await sessions.steer(data.conversationId, data.text);
    return send(res, 200, { ok: true });
  }
  if (method === "GET" && pathname === "/api/work") {
    const entry = await resolveWorkEntry({
      url,
      requestActor,
      native,
      nativeSnapshotCache,
      sessions,
      background,
      gateway,
      workCache,
      env,
    });
    return sendCachedJson(req, res, {
      json: entry.json,
      etag: entry.etag,
      cacheControl: "private, no-cache",
      vary: "x-omos-actor-id",
    });
  }
  if (
    method === "GET" &&
    (pathname === "/api/native/definition" ||
      pathname === "/api/native/records")
  ) {
    const scopedActorId =
      requestActor.isScopedEmployee && requestActor.actorId
        ? requestActor.actorId
        : null;
    const actorRpcOpts =
      scopedActorId && native?.hasIsolatedActorRuntime?.(scopedActorId)
        ? { actorId: scopedActorId }
        : {};
    const definition = nativeSnapshotCache
      ? await nativeSnapshotCache.get("fossil.definition", {
          actorId: scopedActorId,
        })
      : await native.request(
          "snapshot",
          { action: "fossil.definition" },
          actorRpcOpts,
        );
    if (pathname.endsWith("/definition"))
      return send(res, 200, {
        workspace: definition.workspace_id,
        revision: definition.trunk_revision,
        ...definition.model_data,
      });
    const offset = Number(url.searchParams.get("offset") || 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw Error("Invalid record cursor");
    const entity = url.searchParams.get("entity");
    if (!entity || !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(entity))
      throw Error("Select a declared entity");
    const revision =
      url.searchParams.get("revision") || definition.trunk_revision;
    if (!/^[a-f0-9]{40,64}$/.test(revision))
      throw Error("Select a valid workspace revision");
    return send(
      res,
      200,
      await native.request(
        "workspace",
        {
          version: "omos.workspace-api/v1",
          workspace: definition.workspace_id,
          definition_hash: definition.model_data.basis.definition_hash,
          revision,
          action: "query",
          entity,
          offset,
        },
        actorRpcOpts,
      ),
    );
  }
  if (method === "GET" && pathname === "/api/native/content") {
    const selected = url.searchParams.get("path") || "";
    if (
      ![
        "memory/",
        "skills/",
        "artifacts/",
        "documents/",
        "history/",
        "records/",
        "tasks/",
        "acceptances/",
        "jobs/",
        "proposals/",
        "omniform/",
        "execution/",
      ].some((root) => selected.startsWith(root))
    )
      throw Error("Content path is outside this view");
    const offset = Number(url.searchParams.get("offset") || 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw Error("Invalid content cursor");
    if (
      requestActor.isScopedEmployee &&
      requestActor.actorId &&
      selected.startsWith("memory/")
    ) {
      const personalFile = await readPersonalMemoryFile(
        project,
        requestActor.actorId,
        selected,
        offset,
      );
      return send(res, 200, personalFile);
    }
    const scopedActorId =
      requestActor.isScopedEmployee && requestActor.actorId
        ? requestActor.actorId
        : null;
    const actorRpcOpts =
      scopedActorId && native?.hasIsolatedActorRuntime?.(scopedActorId)
        ? { actorId: scopedActorId }
        : {};
    const definition = nativeSnapshotCache
      ? await nativeSnapshotCache.get("fossil.definition", {
          actorId: scopedActorId,
        })
      : await native.request(
          "snapshot",
          { action: "fossil.definition" },
          actorRpcOpts,
        );
    const revision =
      url.searchParams.get("revision") || definition.trunk_revision;
    const reply = await native.request(
      "workspace",
      {
        version: "omos.workspace-api/v1",
        workspace: definition.workspace_id,
        definition_hash: definition.model_data.basis.definition_hash,
        revision,
        action: "read",
        path: selected,
        offset,
        limit: 16384,
      },
      actorRpcOpts,
    );
    return send(res, 200, { revision, ...reply.data });
  }
  if (method === "GET" && pathname === "/api/contracts") {
    return await handleContractsRequest({
      req,
      res,
      url,
      requestActor,
      isAdminOrigin,
      project,
      gateway,
      native,
      nativeSnapshotCache,
      contractsCache,
      buildContractsPayload,
      env,
    });
  }
  if (method === "GET" && pathname === "/api/native/context") {
    const scopedActorId =
      requestActor.isScopedEmployee && requestActor.actorId
        ? requestActor.actorId
        : null;
    const actorRpcOpts =
      scopedActorId && native?.hasIsolatedActorRuntime?.(scopedActorId)
        ? { actorId: scopedActorId }
        : {};
    const state = nativeSnapshotCache
      ? await nativeSnapshotCache.get("fossil.status", {
          actorId: scopedActorId,
        })
      : await native.request(
          "snapshot",
          { action: "fossil.status" },
          actorRpcOpts,
        );
    const files = state.files || [];
    const memory =
      requestActor.isScopedEmployee && requestActor.actorId
        ? await listPersonalMemoryFiles(project, requestActor.actorId)
        : files
            .filter((p) => p.startsWith("memory/"))
            .slice(0, 256)
            .map((file) => ({
              path: file,
              technical: file.endsWith("-manifest.json"),
            }));
    const skillGroups = new Map();
    for (const file of files
      .filter((p) => p.startsWith("skills/"))
      .slice(0, 256)) {
      const rel = file.slice("skills/".length);
      if (!rel) continue;
      const slash = rel.indexOf("/");
      const name = slash === -1 ? rel : rel.slice(0, slash);
      const skillPath = `skills/${name}`;
      if (!skillGroups.has(name))
        skillGroups.set(name, { name, path: skillPath, files: [] });
      skillGroups.get(name).files.push({ path: file });
    }
    return send(res, 200, {
      revision: state.trunk_revision || "",
      memory,
      skills: [...skillGroups.values()],
    });
  }
  if (method === "POST" && pathname === "/api/native/context/memory") {
    const targetActorId =
      requestActor.isScopedEmployee && requestActor.actorId
        ? requestActor.actorId
        : "local-owner";
    const saved = await writePersonalMemoryFile(project, targetActorId, {
      filename: data?.filename,
      content: data?.content,
    });
    return send(res, 200, saved);
  }
  if (method === "GET" && pathname === "/api/native/settings") {
    const section = url.searchParams.get("section");
    if (section === "profile")
      return send(res, 200, { avatarUrl: await profile.read() });
    const action = {
      workspace: "workspace",
      models: "models",
      integrations: "mcp",
      permissions: "permissions",
      usage: "usage",
      advanced: "fossil.definition",
    }[section];
    if (section === "interface")
      return send(res, 200, { versions: await artifacts.history() });
    if (!action) return send(res, 400, { error: "Unknown settings section" });
    if (action === "fossil.definition" && nativeSnapshotCache) {
      return send(res, 200, await nativeSnapshotCache.get("fossil.definition"));
    }
    return send(res, 200, await native.request("snapshot", { action }));
  }
  if (
    method === "POST" &&
    pathname === "/api/native/action" &&
    data.method === "ui.restore"
  ) {
    const revisions = await artifacts.history();
    if (!revisions.some((r) => r.revision === data.revision))
      return send(res, 400, { error: "Select a saved UI version" });
    artifacts.previewEnabled = true;
    const turn = await sessions.prompt({
      owner: client,
      text: `Restore the workspace UI to the published revision ${data.revision}. Preserve all later history and task evidence. Use the native workspace UI restoration capability, verify the preview, and publish only after independent contract verification.`,
    });
    return send(res, 200, { turn: turn.id, publication: "pending" });
  }
  return send(res, 404, {
    error: "This capability is not provided by the native workspace host.",
  });
}

async function resolveWorkEntry({
  url,
  requestActor,
  native,
  nativeSnapshotCache = null,
  sessions,
  background,
  gateway,
  workCache = null,
  env = process.env,
  prewarm = false,
  backgroundRevalidate = false,
}) {
  const queryOpts = parseWorkQueryOptions(url);
  const isScoped = Boolean(
    requestActor?.isScopedEmployee && requestActor?.actorId,
  );
  const scopedActorId = isScoped ? requestActor.actorId : null;
  const actorScope = isScoped ? requestActor.actorId : "__owner__";
  const hasActiveWorkers = [...background.workers.values()].some((w) =>
    ["queued", "starting", "running"].includes(w.record?.state),
  );
  const hasActiveTurns = [...sessions.turns.values()].some(
    (t) =>
      ["running", "waiting"].includes(t.status) &&
      (!isScoped || t.actorId === requestActor.actorId),
  );
  const fresh = shouldBypassWorkCache(url, {
    hasActiveWorkers,
    hasActiveTurns,
  });
  const isDefaultSummary =
    !queryOpts.detailId &&
    !queryOpts.includeHistory &&
    !queryOpts.hasExplicitLimit;
  const queryKey = `d=${queryOpts.detailId || ""}|h=${queryOpts.includeHistory ? 1 : 0}|l=${queryOpts.hasExplicitLimit ? queryOpts.completedLimit : "def"}`;
  const baseHomeDir = env?.HOME || os.homedir();
  const actorPaths = resolveActorHomePaths({
    actorId: scopedActorId,
    baseHomeDir,
  });
  const companyRepoPath =
    gateway?.companyControlPlane?.companyRepoPath ||
    env?.OMOS_COMPANY_FOSSIL_PATH ||
    path.join(actorPaths.baseHomeDir, ".fx", "instances", "company.fossil");
  const workFp = fossilFingerprint(actorPaths.homeDir, companyRepoPath);

  const computeWorkEntry = async ({ fingerprintChanged = false } = {}) => {
    const effectiveFresh = fresh || fingerprintChanged;
    const useActorIsolation = Boolean(
      scopedActorId && native?.hasIsolatedActorRuntime?.(scopedActorId),
    );
    const [state, allSessions] = await Promise.all([
      nativeSnapshotCache
        ? nativeSnapshotCache.get("fossil.status", {
            fresh: effectiveFresh,
            actorId: scopedActorId,
          })
        : native.request(
            "snapshot",
            { action: "fossil.status" },
            useActorIsolation ? { actorId: scopedActorId } : {},
          ),
      sessions.list(
        isScoped
          ? {
              actorId: requestActor.actorId,
              fresh: effectiveFresh,
              skipBackgroundRefresh: prewarm,
            }
          : { fresh: effectiveFresh, skipBackgroundRefresh: prewarm },
      ),
    ]);
    const sessionByHash = new Map(allSessions.map((s) => [sha(s.id), s.id]));
    const sessionIdSet = new Set(allSessions.map((s) => s.id));
    const sessionFor = (hashOrId) =>
      sessionByHash.get(hashOrId) ||
      (sessionIdSet.has(hashOrId) ? hashOrId : undefined);
    const isSharedCompanyTask = (task) =>
      task?.visibility === "company" ||
      task?.shared === true ||
      task?.definition?.visibility === "company" ||
      task?.definition?.shared === true;
    // When the actor has a dedicated isolated personal.fossil runtime,
    // every task in `state.tasks` already belongs exclusively to that
    // actor. Otherwise (legacy shared fossil), strictly filter by owned
    // sessions or explicit company-visibility tasks.
    const visibleTasks =
      isScoped && !useActorIsolation
        ? (state.tasks || []).filter(
            (task) =>
              Boolean(sessionFor(task.session)) || isSharedCompanyTask(task),
          )
        : state.tasks || [];
    const files = state.files || [];
    const evidenceIndex = buildEvidenceIndex(files);
    const resolvedEntries = visibleTasks.map((task) => {
      const conversationId = sessionFor(task.session);
      const worker = background.workers.get(task.id) || null;
      const liveSession = conversationId
        ? sessions.bySession.get(conversationId) || null
        : null;
      const resolvedStatus = resolveWorkStatus({
        task,
        worker,
        liveSession,
        liveChecked: true,
      });
      return { task, conversationId, worker, resolvedStatus };
    });

    const isSummaryMode = !queryOpts.detailId && !queryOpts.includeHistory;
    let selectedEntries = resolvedEntries;
    let totalTasks = resolvedEntries.length;
    let omittedCompletedTasks = 0;

    if (queryOpts.detailId) {
      const targetId = queryOpts.detailId;
      selectedEntries = resolvedEntries.filter(
        ({ task }) => task.id === targetId,
      );
    } else if (isSummaryMode) {
      const summarySelection = selectSummaryTasks(resolvedEntries, {
        completedLimit: queryOpts.completedLimit,
        includeHistory: false,
      });
      selectedEntries = summarySelection.selected;
      totalTasks = summarySelection.totalTasks;
      omittedCompletedTasks = summarySelection.omittedCompletedTasks;
    }

    const isLargeSummaryList =
      isSummaryMode && selectedEntries.length > SUMMARY_LARGE_LIST_THRESHOLD;
    const maxHistoryPerTask = isLargeSummaryList
      ? 0
      : isSummaryMode
        ? SUMMARY_MAX_HISTORY_FILES
        : 25;
    const maxEvidencePerTask = isLargeSummaryList
      ? SUMMARY_LARGE_LIST_MAX_EVIDENCE_PATHS
      : SUMMARY_MAX_EVIDENCE_PATHS;
    const taskEvidenceMap = new Map();
    const ownedDeliverablePaths = new Set();
    const referencedDeliverablePaths = new Set();
    if (isScoped && !useActorIsolation) {
      // Preserve scoped deliverable visibility across owned tasks.
      for (const { task } of resolvedEntries) {
        const ep = collectTaskEvidence(task, evidenceIndex, {
          maxHistory: 0,
          deliverablesOnly: true,
        });
        for (const p of ep) ownedDeliverablePaths.add(p);
      }
    }
    for (const { task } of selectedEntries) {
      const fullEvidencePaths = collectTaskEvidence(task, evidenceIndex, {
        maxHistory: maxHistoryPerTask,
        deliverablesOnly: isLargeSummaryList,
      });
      const effectiveEvidencePaths = isSummaryMode
        ? fullEvidencePaths.slice(0, maxEvidencePerTask)
        : fullEvidencePaths;
      taskEvidenceMap.set(task.id, effectiveEvidencePaths);
      for (const ep of effectiveEvidencePaths) {
        if (ep.startsWith("documents/") || ep.startsWith("artifacts/")) {
          referencedDeliverablePaths.add(ep);
        }
      }
    }

    const isSharedDeliverable = (file) =>
      file.startsWith("documents/shared/") ||
      file.startsWith("artifacts/shared/");
    const allVisibleArtifacts =
      isScoped && !useActorIsolation
        ? evidenceIndex.deliverables.filter(
            (file) =>
              ownedDeliverablePaths.has(file) || isSharedDeliverable(file),
          )
        : evidenceIndex.deliverables;
    const artifactIdFor = (file) => `artifact-${sha(file).slice(0, 16)}`;

    let artifactFiles = allVisibleArtifacts;
    if (queryOpts.detailId) {
      const targetId = queryOpts.detailId;
      artifactFiles = allVisibleArtifacts.filter(
        (file) =>
          referencedDeliverablePaths.has(file) ||
          file === targetId ||
          artifactIdFor(file) === targetId,
      );
    } else if (
      isSummaryMode &&
      allVisibleArtifacts.length > queryOpts.artifactLimit
    ) {
      const kept = new Set();
      const picked = [];
      for (const file of allVisibleArtifacts) {
        if (referencedDeliverablePaths.has(file) && !kept.has(file)) {
          kept.add(file);
          picked.push(file);
        }
      }
      const remainingSlots = Math.max(
        0,
        queryOpts.artifactLimit - picked.length,
      );
      if (remainingSlots > 0) {
        for (
          let i = allVisibleArtifacts.length - 1;
          i >= 0 && picked.length < queryOpts.artifactLimit;
          i--
        ) {
          const file = allVisibleArtifacts[i];
          if (!kept.has(file)) {
            kept.add(file);
            picked.push(file);
          }
        }
      }
      artifactFiles = picked;
    }

    const artifactIdByPath = new Map(
      artifactFiles.map((file) => [file, artifactIdFor(file)]),
    );
    const nodes = selectedEntries.map(
      ({ task, conversationId, worker, resolvedStatus }) => {
        const evidencePaths = taskEvidenceMap.get(task.id) || [];
        const evidence = isLargeSummaryList
          ? []
          : evidencePaths.map((file) => artifactIdByPath.get(file) || file);
        const rawObjective = String(task?.definition?.objective || "");
        const cleanObjective =
          sanitizeWorkObjective(rawObjective) || rawObjective.trim();
        const titleLimit = isLargeSummaryList
          ? 80
          : isSummaryMode
            ? SUMMARY_TITLE_MAX_CHARS
            : 140;
        const cleanTitle =
          formatWorkTitle(rawObjective, titleLimit) ||
          rawObjective.slice(0, titleLimit) ||
          "Workspace task";
        const skipCompactListDetails = isLargeSummaryList;
        const rawSteps = skipCompactListDetails
          ? []
          : resolveWorkSteps({
              task,
              resolvedStatus,
              worker,
            });
        const steps = isSummaryMode
          ? rawSteps.slice(0, SUMMARY_MAX_STEPS).map((step) => ({
              ...step,
              label: trimWorkText(step.label, SUMMARY_STEP_LABEL_MAX_CHARS),
            }))
          : rawSteps;
        const amendments = skipCompactListDetails
          ? []
          : isSummaryMode
            ? trimWorkAmendments(task.amendments || [])
            : task.amendments || [];
        const intentLimit = isLargeSummaryList
          ? 100
          : SUMMARY_INTENT_MAX_CHARS;
        const intent = isSummaryMode
          ? trimWorkText(cleanObjective, intentLimit)
          : cleanObjective;
        const summaryFields = {};
        if (!isLargeSummaryList) {
          for (const key of ["summary", "note", "result"]) {
            if (typeof task?.[key] === "string" && task[key].trim()) {
              summaryFields[key] = isSummaryMode
                ? trimWorkText(task[key].trim(), SUMMARY_PREVIEW_MAX_CHARS)
                : task[key];
            }
          }
        }
        const node = {
          id: task.id,
          kind: "work",
          source: "omos",
          title: cleanTitle,
          createdAt: new Date(
            task.created_at_ms || Date.now(),
          ).toISOString(),
          metadata: {},
          content: {
            intent,
            ...summaryFields,
            contractVersion: task.definition?.version ?? 1,
            schedulable:
              !task.parent_task_id &&
              !["accepted", "publication_pending", "conflict"].includes(
                task.state,
              ),
            amendments,
            evidencePaths,
            status: resolvedStatus,
            conversationId,
            steps,
            evidence,
            outcomes: [],
            owner: "omos",
          },
        };
        return isSummaryMode
          ? trimWorkSummaryNode(node, {
              maxPreviewChars: SUMMARY_PREVIEW_MAX_CHARS,
            })
          : node;
      },
    );
    const artifactTimestamp = new Date().toISOString();
    for (const file of artifactFiles) {
      const isDocument = file.startsWith("documents/");
      const artifactNode = {
        id: artifactIdByPath.get(file),
        kind: "artifact",
        source: isDocument ? "Workspace document" : "Workspace artifact",
        title: formatArtifactTitle(file),
        createdAt: artifactTimestamp,
        metadata: {},
        content: {
          description: isDocument
            ? `Workspace document · ${file}`
            : `Workspace artifact · ${file}`,
          path: file,
          status: "saved",
        },
      };
      nodes.push(
        isSummaryMode
          ? trimWorkSummaryNode(artifactNode, {
              maxPreviewChars: SUMMARY_PREVIEW_MAX_CHARS,
            })
          : artifactNode,
      );
    }
    const omittedArtifacts = Math.max(
      0,
      allVisibleArtifacts.length - artifactFiles.length,
    );
    const payload = {
      nodes,
      meta: {
        totalTasks,
        returnedTasks: selectedEntries.length,
        omittedCompletedTasks,
        completedLimit: queryOpts.includeHistory
          ? null
          : queryOpts.completedLimit,
        totalArtifacts: allVisibleArtifacts.length,
        returnedArtifacts: artifactFiles.length,
        omittedArtifacts,
        truncated: omittedCompletedTasks > 0 || omittedArtifacts > 0,
      },
    };
    const json = JSON.stringify(payload);
    return {
      json,
      etag: `"${sha(json).slice(0, 32)}"`,
    };
  };

  const scopeKey = `${actorScope}::${queryKey}`;
  if (
    backgroundRevalidate &&
    isDefaultSummary &&
    workCache &&
    typeof workCache.revalidate === "function"
  ) {
    return await workCache.revalidate({
      scopeKey,
      fingerprint: workFp,
      cacheable: true,
      compute: computeWorkEntry,
    });
  }

  const { value: entry } =
    workCache && typeof workCache.getOrCompute === "function"
      ? await workCache.getOrCompute({
          scopeKey,
          fingerprint: workFp,
          fresh,
          cacheable: isDefaultSummary,
          allowStale: isDefaultSummary && !fresh,
          compute: computeWorkEntry,
        })
      : { value: await computeWorkEntry({ fingerprintChanged: false }) };

  return entry;
}

async function resolveContractsEntry({
  url = null,
  requestActor,
  project,
  gateway,
  native,
  nativeSnapshotCache = null,
  contractsCache = null,
  buildContractsPayload = buildActorContractsPayload,
  env = process.env,
  backgroundRevalidate = false,
}) {
  const isScoped = Boolean(
    requestActor?.isScopedEmployee && requestActor?.actorId,
  );
  const scopedActorId = isScoped ? requestActor.actorId : null;
  const actorScope = isScoped ? requestActor.actorId : "__owner__";
  const targetActorId = scopedActorId || "local-owner";
  const baseHomeDir = env?.HOME || os.homedir();
  const actorPaths = resolveActorHomePaths({
    actorId: scopedActorId,
    baseHomeDir,
  });
  const companyRepoPath =
    gateway?.companyControlPlane?.companyRepoPath ||
    env?.OMOS_COMPANY_FOSSIL_PATH ||
    path.join(actorPaths.baseHomeDir, ".fx", "instances", "company.fossil");
  const catalogPath =
    gateway?.companyControlPlane?.catalogPath ||
    path.join(actorPaths.baseHomeDir, ".fx", "company-capabilities.json");
  const decisionsPath =
    gateway?.companyControlPlane?.decisionsPath ||
    path.join(actorPaths.baseHomeDir, ".fx", "company", "decisions.json");
  let personalMemoryDir = null;
  try {
    personalMemoryDir = resolvePersonalMemoryDir(project, targetActorId);
  } catch {
    personalMemoryDir = null;
  }
  let actorSig = "";
  if (gateway?.actors && typeof gateway.actors.listActors === "function") {
    try {
      actorSig = (gateway.actors.listActors() || [])
        .map((a) => `${a?.actorId || ""}:${a?.name || ""}`)
        .sort()
        .join(",");
    } catch {}
  }
  const contractsFp = `${fossilFingerprint(actorPaths.homeDir, companyRepoPath, [
    catalogPath,
    decisionsPath,
    path.join(actorPaths.baseHomeDir, ".fx", "skills"),
    path.join(actorPaths.baseHomeDir, ".fx", "rubrics"),
    actorPaths.skillsDir,
    actorPaths.rubricsDir,
    personalMemoryDir,
  ])}|actors=${actorSig}`;
  const fresh = shouldBypassContractsCache(url);

  const computeContractsEntry = async ({ fingerprintChanged = false } = {}) => {
    const effectiveFresh = fresh || fingerprintChanged;
    let nativeFiles = [];
    if (!requestActor?.isScopedEmployee && native) {
      try {
        const state = nativeSnapshotCache
          ? await nativeSnapshotCache.get("fossil.status", {
              fresh: effectiveFresh,
              actorId: null,
            })
          : await native.request("snapshot", { action: "fossil.status" });
        if (Array.isArray(state?.files)) nativeFiles = state.files;
      } catch {}
    }
    const payload = await buildContractsPayload({
      requestActor,
      projectDir: project,
      homeDir: baseHomeDir,
      companyControlPlane: gateway?.companyControlPlane || null,
      actorMint: gateway?.actors || null,
      listPersonalMemoryFiles,
      readPersonalMemoryFile,
      nativeFiles,
      env,
      bypassCache: effectiveFresh,
    });
    const json = JSON.stringify(payload);
    return {
      json,
      etag: `"${sha(json).slice(0, 32)}"`,
    };
  };

  if (
    backgroundRevalidate &&
    contractsCache &&
    typeof contractsCache.revalidate === "function"
  ) {
    const changed =
      typeof contractsCache.hasChangedFingerprint === "function"
        ? contractsCache.hasChangedFingerprint(actorScope, contractsFp)
        : false;
    if (!changed) {
      return contractsCache.scopes?.get?.(actorScope)?.entry?.value || null;
    }
    return await contractsCache.revalidate({
      scopeKey: actorScope,
      fingerprint: contractsFp,
      cacheable: true,
      compute: computeContractsEntry,
    });
  }

  const { value: entry } =
    contractsCache && typeof contractsCache.getOrCompute === "function"
      ? await contractsCache.getOrCompute({
          scopeKey: actorScope,
          fingerprint: contractsFp,
          fresh,
          cacheable: !fresh,
          allowStale: !fresh,
          compute: computeContractsEntry,
        })
      : { value: await computeContractsEntry({ fingerprintChanged: false }) };

  return entry;
}

async function handleContractsRequest({
  req = null,
  res,
  url = null,
  requestActor,
  isAdminOrigin = false,
  project,
  gateway,
  native,
  nativeSnapshotCache = null,
  contractsCache = null,
  buildContractsPayload = buildActorContractsPayload,
  env = process.env,
}) {
  if (isAdminOrigin) {
    return send(res, 404, {
      error: "Personal workspace routes are disabled on the Admin origin",
    });
  }
  const entry = await resolveContractsEntry({
    url,
    requestActor,
    project,
    gateway,
    native,
    nativeSnapshotCache,
    contractsCache,
    buildContractsPayload,
    env,
  });

  if (req) {
    return sendCachedJson(req, res, {
      json: entry.json,
      etag: entry.etag,
      cacheControl: "private, no-cache",
      vary: "x-omos-actor-id",
    });
  }
  res.writeHead(200, {
    "content-type": "application/json",
    etag: entry.etag,
    "cache-control": "private, no-cache",
    vary: "x-omos-actor-id",
    "x-content-type-options": "nosniff",
  });
  res.end(entry.json);
}

function formatArtifactTitle(file) {
  if (file.startsWith("documents/")) {
    const base = path.posix.basename(file);
    return base || file.slice("documents/".length);
  }
  const rel = file.startsWith("artifacts/")
    ? file.slice("artifacts/".length)
    : file;
  const base = path.posix.basename(rel);
  if (/^[a-f0-9]{40,64}$/i.test(base)) return `Artifact ${base.slice(0, 12)}…`;
  return base || rel;
}

function buildEvidenceIndex(files) {
  const fileSet = new Set();
  const deliverables = [];
  const acceptancesByTask = new Map();
  const historyByTask = new Map();
  for (const file of files) {
    if (typeof file !== "string" || !file) continue;
    fileSet.add(file);
    if (file.startsWith("documents/") || file.startsWith("artifacts/")) {
      deliverables.push(file);
      continue;
    }
    if (file.startsWith("acceptances/")) {
      const rest = file.slice("acceptances/".length);
      const taskId = rest.includes("/")
        ? rest.slice(0, rest.indexOf("/"))
        : rest.replace(/\.json$/, "");
      if (taskId) {
        let list = acceptancesByTask.get(taskId);
        if (!list) acceptancesByTask.set(taskId, (list = []));
        list.push(file);
      }
      continue;
    }
    if (file.startsWith("history/")) {
      const rest = file.slice("history/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        const taskId = rest.slice(0, slash);
        let list = historyByTask.get(taskId);
        if (!list) historyByTask.set(taskId, (list = []));
        list.push(file);
      }
    }
  }
  return { fileSet, deliverables, acceptancesByTask, historyByTask };
}

const DELIVERABLE_REF_RE = /(?:documents|artifacts)\/[^\s"'<>()[\]{},;]+/g;

function collectTaskEvidence(
  task,
  indexOrFiles,
  { maxHistory = 25, deliverablesOnly = false } = {},
) {
  const index = Array.isArray(indexOrFiles)
    ? buildEvidenceIndex(indexOrFiles)
    : indexOrFiles;
  const { fileSet, deliverables, acceptancesByTask, historyByTask } = index;
  const seen = new Set();
  const add = (file) => {
    if (typeof file === "string" && file && !seen.has(file)) seen.add(file);
  };
  const taskId = typeof task?.id === "string" ? task.id : "";
  // 1. Deliverables (documents/ and artifacts/) associated with or referenced by this task
  const explicitRefs = [
    task?.artifacts,
    task?.documents,
    task?.evidence,
    task?.evidencePaths,
    task?.evidence_paths,
    task?.outputs,
    task?.files,
    task?.receipt ? [task.receipt] : [],
    task?.definition?.artifacts,
    task?.definition?.documents,
    task?.definition?.evidence,
  ];
  for (const list of explicitRefs) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const candidate =
        typeof item === "string"
          ? item
          : typeof item?.path === "string"
            ? item.path
            : "";
      if (candidate && fileSet.has(candidate)) add(candidate);
    }
  }
  const objective =
    typeof task?.definition?.objective === "string"
      ? task.definition.objective
      : "";
  if (objective && (objective.includes("documents/") || objective.includes("artifacts/"))) {
    DELIVERABLE_REF_RE.lastIndex = 0;
    let match;
    while ((match = DELIVERABLE_REF_RE.exec(objective)) !== null) {
      const candidate = match[0].replace(/[.,:;!?]+$/, "");
      if (fileSet.has(candidate)) add(candidate);
    }
  }
  if (taskId) {
    for (const file of deliverables) {
      if (file.includes(taskId)) add(file);
    }
  }
  if (deliverablesOnly) {
    return [...seen];
  }
  // 2. Acceptance receipts for this task
  if (taskId) {
    for (const file of acceptancesByTask.get(taskId) || []) add(file);
    // 3. Recent history files for this task (capped to keep /api/work fast on long-running contracts)
    if (maxHistory > 0) {
      const historyFiles = historyByTask.get(taskId) || [];
      for (const file of historyFiles.slice(-maxHistory)) add(file);
    }
    // 4. Task record itself
    const taskRecord = `tasks/${taskId}.json`;
    if (fileSet.has(taskRecord)) add(taskRecord);
  }
  return [...seen];
}

const PERSONAL_MEMORY_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_PERSONAL_MEMORY_BYTES = 256 * 1024;

function resolvePersonalMemoryDir(projectDir, actorId) {
  const cleanActor = typeof actorId === "string" ? actorId.trim() : "";
  if (!cleanActor || !TRUSTED_ACTOR_ID_RE.test(cleanActor)) {
    throw Object.assign(new Error("Invalid actor identity"), {
      statusCode: 400,
    });
  }
  const baseRoot = path.resolve(projectDir || process.cwd(), "personal-context");
  const dir = path.resolve(baseRoot, cleanActor, "memory");
  if (!dir.startsWith(baseRoot + path.sep)) {
    throw Object.assign(new Error("Invalid actor context path"), {
      statusCode: 400,
    });
  }
  return dir;
}

function sanitizePersonalMemoryFilename(rawFilename) {
  if (typeof rawFilename !== "string" || !rawFilename.trim()) {
    throw Object.assign(new Error("filename is required"), { statusCode: 400 });
  }
  let clean = rawFilename.trim();
  if (clean.startsWith("memory/")) {
    clean = clean.slice("memory/".length);
  }
  if (
    !clean ||
    clean.includes("/") ||
    clean.includes("\\") ||
    clean.includes("\0") ||
    clean.includes("..") ||
    !PERSONAL_MEMORY_FILENAME_RE.test(clean)
  ) {
    throw Object.assign(new Error("Invalid personal memory filename"), {
      statusCode: 400,
    });
  }
  return clean;
}

async function listPersonalMemoryFiles(projectDir, actorId) {
  const dir = resolvePersonalMemoryDir(projectDir, actorId);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.isSymbolicLink() &&
        PERSONAL_MEMORY_FILENAME_RE.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 256)
    .map((name) => ({
      path: `memory/${name}`,
      technical: name.endsWith("-manifest.json"),
      scope: "personal",
    }));
}

async function readPersonalMemoryFile(projectDir, actorId, selectedPath, offset = 0) {
  const dir = resolvePersonalMemoryDir(projectDir, actorId);
  const filename = sanitizePersonalMemoryFilename(selectedPath);
  const target = path.resolve(dir, filename);
  if (!target.startsWith(dir + path.sep)) {
    throw Object.assign(new Error("Invalid personal memory path"), {
      statusCode: 400,
    });
  }
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw Object.assign(new Error("Personal memory file not found"), {
        statusCode: 404,
      });
    }
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw Object.assign(new Error("Personal memory file not found"), {
      statusCode: 404,
    });
  }
  const buf = await fs.readFile(target);
  const limit = 16384;
  const slice = buf.subarray(offset, offset + limit);
  const nextOffset = offset + slice.length < buf.length ? offset + slice.length : null;
  return {
    revision: "",
    path: `memory/${filename}`,
    sha256: sha(buf),
    bytes: buf.length,
    offset,
    next_offset: nextOffset,
    encoding: "utf8",
    content: slice.toString("utf8"),
  };
}

async function writePersonalMemoryFile(projectDir, actorId, { filename, content }) {
  if (typeof content !== "string") {
    throw Object.assign(new Error("content must be a string"), {
      statusCode: 400,
    });
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_PERSONAL_MEMORY_BYTES) {
    throw Object.assign(new Error("Personal memory file exceeds 256 KB limit"), {
      statusCode: 413,
    });
  }
  const dir = resolvePersonalMemoryDir(projectDir, actorId);
  const cleanName = sanitizePersonalMemoryFilename(filename);
  const target = path.resolve(dir, cleanName);
  if (!target.startsWith(dir + path.sep)) {
    throw Object.assign(new Error("Invalid personal memory path"), {
      statusCode: 400,
    });
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  await fs.rename(tmpPath, target);
  return {
    ok: true,
    actorId,
    filename: cleanName,
    path: `memory/${cleanName}`,
    bytes,
  };
}
