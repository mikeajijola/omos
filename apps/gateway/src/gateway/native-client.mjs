import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tailUtf8 } from "./strings.mjs";
import { normalizeTrustTier } from "./thread-repo.mjs";
import {
  buildActorVaultProxyUrl,
  ensureActorNativeHome,
  isScopedActorId,
  resolveActorHomePaths,
} from "./actor-workspace.mjs";

export const CONTROL_PLANE_SECRET_ENV_KEYS = Object.freeze([
  "OMOS_GATEWAY_TOKEN",
  "VAULT_BROKER_TOKEN",
  "VAULT_MASTER_KEY",
  "VAULT_SMS_WEBHOOK_SECRET",
  "OPENBAO_TOKEN",
  "ANDROID_BRIDGE_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "OPENCODE_PASSWORD",
  "NEO_AUTH_SECRET",
  "VONAGE_API_SECRET",
  "VONAGE_PRIVATE_KEY",
  "VONAGE_SIGNATURE_SECRET",
  "META_WHATSAPP_TOKEN",
  "META_APP_SECRET",
  "META_VERIFY_TOKEN",
  "TWILIO_AUTH_TOKEN",
  "LITESTREAM_ACCESS_KEY_ID",
  "LITESTREAM_SECRET_ACCESS_KEY",
  "OMOS_INVITE_SECRET",
  "OMOS_UI_SESSION_SECRET",
  "OMOS_APP_TICKET_SECRET",
  "OMOS_WORKSPACE_TOKEN",
  "OMOS_COMPANY_SERVE_TOKEN",
]);

const CONTROL_PLANE_SECRET_SET = new Set(CONTROL_PLANE_SECRET_ENV_KEYS);

export const NATIVE_RUNTIME_ALLOWED_ENV_KEYS = Object.freeze([
  // Standard POSIX & TLS runtime environment
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  // Model provider keys and AI gateway proxy URLs needed by the native host
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_URL",
  "AI_GATEWAY_BASE_URL",
  "VERCEL_AI_GATEWAY_URL",
  "OLLAYA_URL",
  "OLLAMA_HOST",
  // Native omos / fx runtime configuration
  "OMOS_PROVIDER",
  "FX_PROVIDER",
  "OMOS_MODEL",
  "FX_MODEL",
  "OMOS_REVIEW_MODEL",
  "FX_REVIEW_MODEL",
  "OMOS_CONTRACT_REVIEW",
  "FX_CONTRACT_REVIEW",
  "OMOS_CONTRACT_REVIEW_MODEL",
  "FX_CONTRACT_REVIEW_MODEL",
  "OMOS_TRUNK_CONTRACT_REVIEW",
  "OMOS_COORDINATOR",
  "OMOS_PERMISSION_MODE",
  "FX_PERMISSION_MODE",
  "OMOS_CLASSIFIER_MODEL",
  "OMOS_CLASSIFIER_URL",
  "OMOS_CLASSIFIER_API",
  "OMOS_CONTRACT_SELECT",
  "OMOS_TOOL_SELECT",
  "OMOS_WORKSPACE",
  "OMOS_WORKSPACE_DIR",
  "OMOS_PROFILE_DIR",
  "OMOS_COMPANY_PROMOTE_CONFIG",
  "OMOS_COMPANY_ENDPOINT",
  "OMOS_MAX_AGENT_STEPS",
  "OMOS_MAX_ACTOR_STEPS",
  "FX_MAX_AGENT_STEPS",
  "OMOS_SHOW_TOOL_TRACES",
  "OMOS_ASSISTANT_NAME",
  "OMOS_COMPANY_NAME",
  "OMOS_TRUST_TIER",
  "NEO_MCP_URL",
  "VAULT_BROKER_URL",
  "ANDROID_BRIDGE_URL",
  "FX_DISABLE_KEYCHAIN",
  "FX_MCP_ENGINE",
  "FX_AUTO_UPGRADE",
  "FX_SOUND",
  "FX_DEBUG_TRACE",
  "FX_RECORD",
  "FX_DEBUG_RECORD",
  "FX_E2E_FOSSIL_FAULT",
]);

const NATIVE_RUNTIME_ALLOWED_SET = new Set(NATIVE_RUNTIME_ALLOWED_ENV_KEYS);

function isAllowedNativeEnvKey(key) {
  if (CONTROL_PLANE_SECRET_SET.has(key)) return false;
  if (NATIVE_RUNTIME_ALLOWED_SET.has(key)) return true;
  if (key.startsWith("LC_") || key.startsWith("XDG_")) return true;
  return false;
}

export function buildNativeEnv(env = process.env) {
  const filtered = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    if (!isAllowedNativeEnvKey(key)) continue;
    filtered[key] = value;
  }
  const contractReview =
    env?.OMOS_TRUNK_CONTRACT_REVIEW === "0" ? "0" : "1";
  const classifierUrl =
    typeof env?.OMOS_CLASSIFIER_URL === "string"
      ? env.OMOS_CLASSIFIER_URL.trim()
      : "";
  if (!classifierUrl) {
    delete filtered.OMOS_CLASSIFIER_URL;
  }
  const classifierApi =
    typeof env?.OMOS_CLASSIFIER_API === "string"
      ? env.OMOS_CLASSIFIER_API.trim()
      : "";
  if (!classifierApi) {
    delete filtered.OMOS_CLASSIFIER_API;
  }
  const classifierModel =
    typeof env?.OMOS_CLASSIFIER_MODEL === "string" &&
    env.OMOS_CLASSIFIER_MODEL.trim()
      ? env.OMOS_CLASSIFIER_MODEL.trim()
      : "winnow:e4b";
  const contractSelect =
    typeof env?.OMOS_CONTRACT_SELECT === "string" &&
    env.OMOS_CONTRACT_SELECT.trim()
      ? env.OMOS_CONTRACT_SELECT.trim()
      : "ollaya";
  const toolSelect =
    typeof env?.OMOS_TOOL_SELECT === "string" && env.OMOS_TOOL_SELECT.trim()
      ? env.OMOS_TOOL_SELECT.trim()
      : "1";
  const defaultModel =
    typeof env?.OMOS_MODEL === "string" && env.OMOS_MODEL.trim()
      ? env.OMOS_MODEL.trim()
      : "";
  const reviewModel =
    typeof env?.OMOS_REVIEW_MODEL === "string" && env.OMOS_REVIEW_MODEL.trim()
      ? env.OMOS_REVIEW_MODEL.trim()
      : "";
  const contractReviewModel =
    typeof env?.OMOS_CONTRACT_REVIEW_MODEL === "string" &&
    env.OMOS_CONTRACT_REVIEW_MODEL.trim()
      ? env.OMOS_CONTRACT_REVIEW_MODEL.trim()
      : "";
  if (!defaultModel) delete filtered.OMOS_MODEL;
  if (!reviewModel) delete filtered.OMOS_REVIEW_MODEL;
  if (!contractReviewModel) delete filtered.OMOS_CONTRACT_REVIEW_MODEL;
  return {
    ...filtered,
    // Plain chat stays conversational in direct foreground mode
    // (`prompt`, OMOS_COORDINATOR=0) while contract governance
    // (OMOS_CONTRACT_REVIEW=1) and winnow capability selection map real
    // specialist work to durable Fossil contracts and expose fossil_workspace.
    OMOS_COORDINATOR: env?.OMOS_COORDINATOR ?? "0",
    OMOS_PERMISSION_MODE:
      env?.OMOS_PERMISSION_MODE || env?.FX_PERMISSION_MODE || "auto",
    FX_PERMISSION_MODE:
      env?.FX_PERMISSION_MODE || env?.OMOS_PERMISSION_MODE || "auto",
    FX_CONTRACT_REVIEW: contractReview,
    OMOS_CONTRACT_REVIEW: contractReview,
    ...(defaultModel ? { OMOS_MODEL: defaultModel } : {}),
    ...(reviewModel ? { OMOS_REVIEW_MODEL: reviewModel } : {}),
    ...(contractReviewModel
      ? { OMOS_CONTRACT_REVIEW_MODEL: contractReviewModel }
      : {}),
    ...(classifierUrl ? { OMOS_CLASSIFIER_URL: classifierUrl } : {}),
    ...(classifierApi ? { OMOS_CLASSIFIER_API: classifierApi } : {}),
    OMOS_CLASSIFIER_MODEL: classifierModel,
    OMOS_CONTRACT_SELECT: contractSelect,
    OMOS_TOOL_SELECT: toolSelect,
    FX_AUTO_UPGRADE: "0",
    FX_SOUND: "0",
  };
}

export class NativeClient extends EventEmitter {
  constructor({ binary, project, env = process.env }) {
    super();
    if (!binary || !path.isAbsolute(binary) || !fs.existsSync(binary))
      throw Error("Build omos and select its absolute repository binary.");
    this.pending = new Map();
    this.process = spawn(binary, ["ui-host", "--stdio"], {
      cwd: project,
      env: buildNativeEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderr = "";
    this.process.stderr.on("data", (d) => {
      this.stderr = tailUtf8(this.stderr, d, 4096);
    });
    const lines = createInterface({ input: this.process.stdout });
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.emit("protocol-error", Error("Native host emitted invalid JSON"));
        return;
      }
      if (message.version !== "omos.ui-host/v1") return;
      if (message.type === "event") {
        this.emit("event", message);
        return;
      }
      const call = this.pending.get(message.id);
      if (call) {
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        message.err
          ? call.reject(
              Object.assign(Error(message.err), { code: message.err }),
            )
          : call.resolve(message.result);
      }
    });
    this.process.on("error", (e) => this.fail(e));
    this.process.stdin.on("error", (e) => this.fail(e));
    this.process.on("exit", (code, signal) =>
      this.fail(
        Error(`Native host exited (${signal || code}). ${this.stderr}`),
      ),
    );
  }
  request(method, params = {}, options = {}) {
    const id = options.id || randomUUID();
    return new Promise((resolve, reject) => {
      if (this.offline || this.process.exitCode !== null)
        return reject(Error("Native host is unavailable"));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("Native host request timed out"));
      }, options.timeout || 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(
        JSON.stringify({ version: "omos.ui-host/v1", id, method, params }) +
          "\n",
        (e) => {
          if (e) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(e);
          }
        },
      );
    });
  }
  fail(error) {
    if (this.offline) return;
    this.offline = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    this.emit("offline", error);
  }
  async close() {
    this.process.stdin.end();
    await new Promise((resolve) => {
      if (this.process.exitCode !== null || this.process.signalCode !== null)
        return resolve();
      this.process.once("exit", resolve);
      setTimeout(() => {
        this.process.kill("SIGTERM");
      }, 5000).unref();
    });
  }
}

// Lightweight Native Host Pool:
// - Keeps 1 warm primary NativeClient dedicated to unscoped `local-owner` main
//   trunk turns and shared read/background RPCs.
// - Lazily spawns/reuses up to `maxBranchRunners` (default 12, configurable via
//   OMOS_MAX_BRANCH_RUNNERS) for:
//     * Scoped fleet employees (each running with isolated HOME under
//       `<baseHome>/actors/<actorId>/` and dedicated `personal.fossil`),
//     * Cross-channel concurrency for the SAME person (Web + Telegram + WhatsApp
//       running simultaneously without TurnInProgress),
//     * Concurrent `stream/<slug>` branch turns and non-private trust tiers,
//   tearing down idle pooled runners after `idleTimeoutMs` (default 5 min).
export class NativePool extends EventEmitter {
  constructor({
    binary,
    project,
    env = process.env,
    maxBranchRunners,
    idleTimeoutMs,
    createClient = null,
    companyControlPlane = null,
  } = {}) {
    super();
    this.isPool = true;
    this.binary = binary;
    this.project = project;
    this.env = env || process.env;
    this.baseHomeDir = this.env.HOME || os.homedir();
    this.companyControlPlane = companyControlPlane || null;
    this.hasCustomCreateClient = typeof createClient === "function";
    this.maxBranchRunners =
      Number.isInteger(maxBranchRunners) && maxBranchRunners >= 1
        ? maxBranchRunners
        : Math.max(1, Number(this.env.OMOS_MAX_BRANCH_RUNNERS || 12));
    this.idleTimeoutMs =
      Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0
        ? idleTimeoutMs
        : Number(this.env.OMOS_BRANCH_RUNNER_IDLE_MS || 5 * 60 * 1000);
    const trunkContractReview =
      this.env.OMOS_TRUNK_CONTRACT_REVIEW === "0" ? "0" : "1";
    this.trunkContractReview = trunkContractReview;

    this._buildRunnerEnv = ({
      lane = "branch",
      trustTier = "private",
      actorId = null,
      actorHome = null,
      envOverrides = null,
    } = {}) => {
      const tier = normalizeTrustTier(trustTier, "private");
      const cleanActorId = this._normalizeActorKey(actorId);
      const workspaceDir = actorHome
        ? path.join(actorHome, ".fx", "workspace")
        : null;
      const actorVaultProxyUrl =
        tier === "private" && cleanActorId
          ? buildActorVaultProxyUrl(cleanActorId, this.env)
          : null;
      const merged = {
        ...this.env,
        ...(actorHome ? { HOME: actorHome } : {}),
        ...(workspaceDir ? { OMOS_WORKSPACE_DIR: workspaceDir } : {}),
        ...(tier ? { OMOS_TRUST_TIER: tier } : {}),
        ...(actorVaultProxyUrl ? { VAULT_BROKER_URL: actorVaultProxyUrl } : {}),
        ...(lane === "primary"
          ? {
              OMOS_CONTRACT_REVIEW: trunkContractReview,
              FX_CONTRACT_REVIEW: trunkContractReview,
            }
          : {}),
        ...(envOverrides && typeof envOverrides === "object"
          ? envOverrides
          : {}),
      };
      if (tier !== "private") {
        delete merged.VAULT_BROKER_URL;
      }
      return buildNativeEnv(merged);
    };

    this.createClient =
      createClient ||
      (({
        lane = "branch",
        trustTier = "private",
        actorId = null,
        actorHome = null,
        envOverrides = null,
      } = {}) => {
        const sanitizedEnv = this._buildRunnerEnv({
          lane,
          trustTier,
          actorId,
          actorHome,
          envOverrides,
        });
        const actorWorkDir = actorHome
          ? path.join(actorHome, ".fx", "workspace")
          : null;
        const cwd =
          actorWorkDir && fs.existsSync(actorWorkDir) ? actorWorkDir : project;
        return new NativeClient({
          binary,
          project: cwd,
          env: sanitizedEnv,
        });
      });

    this.closing = false;
    this.capabilities = new Set();
    this.runners = [];
    this.waiters = [];
    this.turnClients = new Map(); // turnId -> client
    this.runnerByTurn = new Map(); // turnId -> runner entry
    this.primaryActiveTurnId = null;

    this.primary = this.createClient({
      lane: "primary",
      trustTier: "private",
      actorId: null,
      actorHome: null,
      env: this._buildRunnerEnv({ lane: "primary", trustTier: "private" }),
    });
    this._wirePrimary(this.primary);
  }

  setCompanyControlPlane(companyControlPlane) {
    this.companyControlPlane = companyControlPlane || null;
  }

  _normalizeActorKey(actorId) {
    return isScopedActorId(actorId) ? actorId.trim() : null;
  }

  hasIsolatedActorRuntime(actorId) {
    const clean = this._normalizeActorKey(actorId);
    if (!clean) return false;
    const hasLiveRunner = this.runners.some(
      (r) =>
        !r.closed &&
        !r.client.offline &&
        r.actorId === clean &&
        r.client !== this.primary,
    );
    if (hasLiveRunner) return true;
    if (!this.hasCustomCreateClient) {
      const paths = resolveActorHomePaths({
        actorId: clean,
        baseHomeDir: this.baseHomeDir,
      });
      if (fs.existsSync(paths.personalFossilPath)) return true;
    }
    return false;
  }

  _recordCapabilities(result) {
    if (Array.isArray(result?.capabilities)) {
      for (const cap of result.capabilities) {
        if (typeof cap === "string" && cap.trim()) {
          this.capabilities.add(cap.trim());
        }
      }
    }
  }

  hasCapability(name) {
    return this.capabilities.has(String(name));
  }

  _wirePrimary(client) {
    client.on("event", (event) => {
      if (
        event?.data?.type === "turn_end" &&
        event.turn &&
        this.primaryActiveTurnId === event.turn
      ) {
        this.primaryActiveTurnId = null;
      }
      this.emit("event", event);
    });
    client.on("protocol-error", (err) => this.emit("protocol-error", err));
    client.on("offline", (err) => {
      this.primaryActiveTurnId = null;
      this.emit("offline", err);
    });
  }

  _spawnBranchRunner(
    claimedTurnId,
    {
      trustTier = "private",
      actorId = null,
      actorHome = null,
      envOverrides = null,
    } = {},
  ) {
    const tier = normalizeTrustTier(trustTier, "private");
    const cleanActorId = this._normalizeActorKey(actorId);
    const runnerEnv = this._buildRunnerEnv({
      lane: "branch",
      trustTier: tier,
      actorId: cleanActorId,
      actorHome,
      envOverrides,
    });
    const client = this.createClient({
      lane: "branch",
      trustTier: tier,
      actorId: cleanActorId,
      actorHome,
      envOverrides,
      env: runnerEnv,
    });
    const runner = {
      id: "runner-" + randomUUID().slice(0, 8),
      client,
      actorId: cleanActorId,
      actorHome: actorHome || null,
      trustTier: tier,
      activeTurnId: claimedTurnId || null,
      lastUsedAt: Date.now(),
      idleTimer: null,
      initPromise: null,
      closed: false,
    };

    const isSharedPrimary = client === this.primary;
    const onEvent = (event) => {
      const ended = event?.data?.type === "turn_end";
      if (!isSharedPrimary) {
        this.emit("event", event);
      }
      if (ended && event.turn && runner.activeTurnId === event.turn) {
        this.releaseTurn(event.turn);
      }
    };
    const onProtocolError = (err) => {
      if (!isSharedPrimary) {
        this.emit("protocol-error", err);
      }
    };
    const onOffline = (err) => {
      if (runner.closed) return;
      runner.closed = true;
      if (runner.idleTimer) {
        clearTimeout(runner.idleTimer);
        runner.idleTimer = null;
      }
      if (typeof client.off === "function") {
        client.off("event", onEvent);
        client.off("protocol-error", onProtocolError);
        client.off("offline", onOffline);
      }
      const idx = this.runners.indexOf(runner);
      if (idx !== -1) this.runners.splice(idx, 1);

      const failedTurn = runner.activeTurnId;
      runner.activeTurnId = null;
      if (failedTurn) {
        this.runnerByTurn.delete(failedTurn);
        this.emit("runner-offline", { turnId: failedTurn, error: err });
      }
      this._pumpWaiters();
    };
    runner._cleanupListeners = () => {
      if (typeof client.off === "function") {
        client.off("event", onEvent);
        client.off("protocol-error", onProtocolError);
        client.off("offline", onOffline);
      }
    };

    client.on("event", onEvent);
    client.on("protocol-error", onProtocolError);
    client.on("offline", onOffline);

    runner.initPromise = Promise.resolve(client.request("initialize")).then(
      (res) => {
        this._recordCapabilities(res);
        return res;
      },
    );
    this.runners.push(runner);
    return runner;
  }

  _findLruEvictableRunner({ actorId = null, trustTier = "private" } = {}) {
    const idleOthers = this.runners.filter(
      (r) =>
        !r.closed &&
        r.activeTurnId === null &&
        (r.actorId !== actorId || r.trustTier !== trustTier),
    );
    if (!idleOthers.length) return null;
    idleOthers.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    return idleOthers[0];
  }

  _scheduleIdleTeardown(runner) {
    if (runner.idleTimer) {
      clearTimeout(runner.idleTimer);
      runner.idleTimer = null;
    }
    if (runner.closed || this.closing || runner.activeTurnId) return;
    if (this.idleTimeoutMs <= 0) {
      void this._teardownRunner(runner);
      return;
    }
    runner.idleTimer = setTimeout(() => {
      runner.idleTimer = null;
      if (!runner.activeTurnId && !runner.closed) {
        void this._teardownRunner(runner);
      }
    }, this.idleTimeoutMs);
    runner.idleTimer.unref?.();
  }

  async _teardownRunner(runner) {
    if (runner.closed || runner.activeTurnId) return;
    runner.closed = true;
    if (runner.idleTimer) {
      clearTimeout(runner.idleTimer);
      runner.idleTimer = null;
    }
    if (typeof runner._cleanupListeners === "function") {
      runner._cleanupListeners();
    }
    const idx = this.runners.indexOf(runner);
    if (idx !== -1) this.runners.splice(idx, 1);
    if (typeof runner.client.close === "function" && runner.client !== this.primary) {
      await runner.client.close().catch(() => {});
    }
  }

  _pumpWaiters() {
    while (this.waiters.length > 0 && !this.closing) {
      let progressed = false;
      for (let i = 0; i < this.waiters.length; i++) {
        const waiter = this.waiters[i];
        if (waiter.cancelled) {
          this.waiters.splice(i, 1);
          progressed = true;
          break;
        }
        const tier = normalizeTrustTier(waiter.trustTier, "private");
        const cleanActorId = this._normalizeActorKey(waiter.actorId);
        const free = this.runners.find(
          (r) =>
            !r.closed &&
            !r.client.offline &&
            r.activeTurnId === null &&
            r.actorId === cleanActorId &&
            r.trustTier === tier,
        );
        if (free) {
          this.waiters.splice(i, 1);
          if (free.idleTimer) {
            clearTimeout(free.idleTimer);
            free.idleTimer = null;
          }
          free.activeTurnId = waiter.turnId;
          free.lastUsedAt = Date.now();
          waiter.resolve(free);
          progressed = true;
          break;
        }
        if (this.runners.length < this.maxBranchRunners) {
          this.waiters.splice(i, 1);
          try {
            const spawned = this._spawnBranchRunner(waiter.turnId, {
              trustTier: tier,
              actorId: cleanActorId,
              actorHome: waiter.actorHome || null,
              envOverrides: waiter.envOverrides || null,
            });
            waiter.resolve(spawned);
          } catch (err) {
            waiter.reject(err);
          }
          progressed = true;
          break;
        }
        const evictable = this._findLruEvictableRunner({
          actorId: cleanActorId,
          trustTier: tier,
        });
        if (evictable) {
          this.waiters.splice(i, 1);
          void this._teardownRunner(evictable);
          try {
            const spawned = this._spawnBranchRunner(waiter.turnId, {
              trustTier: tier,
              actorId: cleanActorId,
              actorHome: waiter.actorHome || null,
              envOverrides: waiter.envOverrides || null,
            });
            waiter.resolve(spawned);
          } catch (err) {
            waiter.reject(err);
          }
          progressed = true;
          break;
        }
      }
      if (!progressed) break;
    }
  }

  async acquireRunnerForTurn({
    turnId,
    laneKey = null,
    actorId = null,
    trustTier = "private",
    envOverrides = null,
  } = {}) {
    if (this.closing) throw Error("Gateway pool is shutting down");
    const tier = normalizeTrustTier(trustTier, "private");
    const cleanActorId = this._normalizeActorKey(actorId);

    // Fast path: if a warm, healthy idle runner already exists for this actor
    // and trust tier, reuse it immediately without re-running synchronous
    // actor-home / capability sync subprocesses on the hot POST /api/chat path.
    const free = this.runners.find(
      (r) =>
        !r.closed &&
        !r.client.offline &&
        r.activeTurnId === null &&
        r.actorId === cleanActorId &&
        r.trustTier === tier,
    );
    if (free) {
      if (free.idleTimer) {
        clearTimeout(free.idleTimer);
        free.idleTimer = null;
      }
      free.activeTurnId = turnId;
      free.lastUsedAt = Date.now();
      await free.initPromise;
      return free;
    }

    let actorHome = null;
    if (cleanActorId) {
      const homeInfo = await ensureActorNativeHome({
        actorId: cleanActorId,
        baseHomeDir: this.baseHomeDir,
        companyControlPlane: this.companyControlPlane,
        binary: this.hasCustomCreateClient ? null : this.binary,
        env: this.env,
      });
      actorHome = homeInfo.homeDir;
    }

    if (this.runners.length < this.maxBranchRunners) {
      const spawned = this._spawnBranchRunner(turnId, {
        trustTier: tier,
        actorId: cleanActorId,
        actorHome,
        envOverrides,
      });
      try {
        await spawned.initPromise;
        return spawned;
      } catch (err) {
        spawned.activeTurnId = null;
        await this._teardownRunner(spawned);
        throw err;
      }
    }

    const evictable = this._findLruEvictableRunner({
      actorId: cleanActorId,
      trustTier: tier,
    });
    if (evictable) {
      await this._teardownRunner(evictable);
      const spawned = this._spawnBranchRunner(turnId, {
        trustTier: tier,
        actorId: cleanActorId,
        actorHome,
        envOverrides,
      });
      try {
        await spawned.initPromise;
        return spawned;
      } catch (err) {
        spawned.activeTurnId = null;
        await this._teardownRunner(spawned);
        throw err;
      }
    }

    const runner = await new Promise((resolve, reject) => {
      this.waiters.push({
        turnId,
        laneKey,
        actorId: cleanActorId,
        actorHome,
        trustTier: tier,
        envOverrides,
        resolve,
        reject,
        cancelled: false,
      });
    });
    await runner.initPromise;
    return runner;
  }

  async _acquireBranchRunner(turnId, options = {}) {
    return this.acquireRunnerForTurn({ turnId, ...options });
  }

  async _acquireReadClientForActor(actorId) {
    const cleanActorId = this._normalizeActorKey(actorId);
    if (!cleanActorId) return this.primary;

    // Prefer an idle live runner for this actor; otherwise reuse an active one
    // (ui-host handles read-only snapshot/workspace RPCs concurrently with active turns).
    const live =
      this.runners.find(
        (r) =>
          !r.closed &&
          !r.client.offline &&
          r.actorId === cleanActorId &&
          r.activeTurnId === null &&
          r.client !== this.primary,
      ) ||
      this.runners.find(
        (r) =>
          !r.closed &&
          !r.client.offline &&
          r.actorId === cleanActorId &&
          r.client !== this.primary,
      );
    if (live) {
      live.lastUsedAt = Date.now();
      await live.initPromise;
      if (!live.activeTurnId && !live.closed) {
        this._scheduleIdleTeardown(live);
      }
      return live.client;
    }

    if (this.hasCustomCreateClient) {
      return this.primary;
    }

    const paths = resolveActorHomePaths({
      actorId: cleanActorId,
      baseHomeDir: this.baseHomeDir,
    });
    if (!fs.existsSync(paths.personalFossilPath)) {
      return this.primary;
    }

    const homeInfo = await ensureActorNativeHome({
      actorId: cleanActorId,
      baseHomeDir: this.baseHomeDir,
      companyControlPlane: this.companyControlPlane,
      binary: this.binary,
      env: this.env,
    });

    if (this.runners.length >= this.maxBranchRunners) {
      const evictable = this._findLruEvictableRunner({
        actorId: cleanActorId,
        trustTier: "private",
      });
      if (!evictable) {
        return this.primary;
      }
      await this._teardownRunner(evictable);
    }

    const spawned = this._spawnBranchRunner(null, {
      trustTier: "private",
      actorId: cleanActorId,
      actorHome: homeInfo.homeDir,
    });
    try {
      await spawned.initPromise;
      this._scheduleIdleTeardown(spawned);
      return spawned.client;
    } catch (err) {
      await this._teardownRunner(spawned);
      throw err;
    }
  }

  releaseTurn(turnId) {
    if (!turnId) return;
    if (this.primaryActiveTurnId === turnId) {
      this.primaryActiveTurnId = null;
    }
    const runner = this.runnerByTurn.get(turnId);
    if (runner) {
      this.runnerByTurn.delete(turnId);
      if (runner.activeTurnId === turnId) {
        runner.activeTurnId = null;
        runner.lastUsedAt = Date.now();
      }
      this._pumpWaiters();
      if (!runner.activeTurnId && !runner.closed) {
        this._scheduleIdleTeardown(runner);
      }
    }
    // Keep turnClients bounded so historical `events` lookups work while avoiding unbounded growth
    if (this.turnClients.size > 256) {
      for (const [k] of this.turnClients) {
        if (this.turnClients.size <= 256) break;
        if (k !== this.primaryActiveTurnId && !this.runnerByTurn.has(k)) {
          this.turnClients.delete(k);
        }
      }
    }
  }

  async request(method, params = {}, options = {}) {
    if (method === "initialize") {
      const res = await this.primary.request(method, params, options);
      this._recordCapabilities(res);
      return res;
    }

    if (method === "prompt" || method === "coordinate") {
      const turnId = options.id || randomUUID();
      const trustTier = normalizeTrustTier(options.trustTier, "private");
      const actorId = this._normalizeActorKey(options.actorId);
      const mustUsePooledRunner =
        Boolean(actorId) ||
        options.lane === "branch" ||
        trustTier !== "private" ||
        Boolean(this.primaryActiveTurnId) ||
        Boolean(this.primary.offline);

      if (mustUsePooledRunner) {
        const runner = await this.acquireRunnerForTurn({
          turnId,
          laneKey: options.laneKey || null,
          actorId,
          trustTier,
          envOverrides: options.envOverrides || null,
        });
        this.turnClients.set(turnId, runner.client);
        this.runnerByTurn.set(turnId, runner);
        try {
          return await runner.client.request(method, params, {
            ...options,
            id: turnId,
            trustTier,
            ...(actorId ? { actorId } : {}),
          });
        } catch (err) {
          this.releaseTurn(turnId);
          this.turnClients.delete(turnId);
          throw err;
        }
      }

      this.primaryActiveTurnId = turnId;
      this.turnClients.set(turnId, this.primary);
      try {
        return await this.primary.request(method, params, {
          ...options,
          id: turnId,
          trustTier,
        });
      } catch (err) {
        if (this.primaryActiveTurnId === turnId) this.primaryActiveTurnId = null;
        this.turnClients.delete(turnId);
        throw err;
      }
    }

    if (
      method === "cancel" ||
      method === "steer" ||
      method === "input" ||
      method === "validation"
    ) {
      const turnId = params?.turn;
      if (turnId && method === "cancel") {
        const waiterIdx = this.waiters.findIndex(
          (w) => w.turnId === turnId && !w.cancelled,
        );
        if (waiterIdx !== -1) {
          const [waiter] = this.waiters.splice(waiterIdx, 1);
          waiter.cancelled = true;
          waiter.reject(Object.assign(Error("Cancelled"), { code: "Cancelled" }));
          return { accepted: true };
        }
      }
      const target = (turnId && this.turnClients.get(turnId)) || this.primary;
      return target.request(method, params, options);
    }

    if (method === "events" && params?.turn) {
      const target = this.turnClients.get(params.turn) || this.primary;
      return target.request(method, params, options);
    }

    if (
      (method === "snapshot" ||
        method === "workspace" ||
        method === "session.events") &&
      options?.actorId &&
      this.hasIsolatedActorRuntime(options.actorId)
    ) {
      const target = await this._acquireReadClientForActor(options.actorId);
      return target.request(method, params, options);
    }

    return this.primary.request(method, params, options);
  }

  stats() {
    const runnersByActor = {};
    for (const r of this.runners) {
      const key = r.actorId || "local-owner";
      runnersByActor[key] = (runnersByActor[key] || 0) + 1;
    }
    return {
      primaryBusy: Boolean(this.primaryActiveTurnId),
      branchRunnersTotal: this.runners.length,
      branchRunnersBusy: this.runners.filter((r) => Boolean(r.activeTurnId))
        .length,
      maxBranchRunners: this.maxBranchRunners,
      queuedBranchTurns: this.waiters.filter((w) => !w.cancelled).length,
      runnersByActor,
      capabilities: [...this.capabilities],
    };
  }

  async close() {
    this.closing = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.cancelled = true;
      waiter.reject(Error("Gateway pool closed"));
    }
    const toClose = new Set([this.primary]);
    for (const runner of this.runners.splice(0)) {
      runner.closed = true;
      if (runner.idleTimer) {
        clearTimeout(runner.idleTimer);
        runner.idleTimer = null;
      }
      if (typeof runner._cleanupListeners === "function") {
        runner._cleanupListeners();
      }
      toClose.add(runner.client);
    }
    await Promise.allSettled(
      [...toClose].map((c) =>
        typeof c?.close === "function" ? c.close() : Promise.resolve(),
      ),
    );
  }
}
