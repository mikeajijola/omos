import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tailUtf8 } from "./strings.mjs";
import { normalizeTrustTier } from "./thread-repo.mjs";

export function buildNativeEnv(env = process.env) {
  return {
    ...env,
    // Plain chat stays conversational in direct foreground mode
    // (`prompt`, OMOS_COORDINATOR=0) while contract governance
    // (OMOS_CONTRACT_REVIEW=1) and winnow capability selection map real
    // specialist work to durable Fossil contracts.
    OMOS_COORDINATOR: env.OMOS_COORDINATOR ?? "0",
    OMOS_PERMISSION_MODE:
      env.OMOS_PERMISSION_MODE || env.FX_PERMISSION_MODE || "auto",
    FX_PERMISSION_MODE:
      env.FX_PERMISSION_MODE || env.OMOS_PERMISSION_MODE || "auto",
    FX_CONTRACT_REVIEW:
      env.FX_CONTRACT_REVIEW ?? env.OMOS_CONTRACT_REVIEW ?? "1",
    OMOS_CONTRACT_REVIEW:
      env.OMOS_CONTRACT_REVIEW ?? env.FX_CONTRACT_REVIEW ?? "1",
    OMOS_CLASSIFIER_MODEL: env.OMOS_CLASSIFIER_MODEL || "winnow:e4b",
    OMOS_CONTRACT_SELECT: env.OMOS_CONTRACT_SELECT || "ollaya",
    OMOS_TOOL_SELECT: env.OMOS_TOOL_SELECT ?? "1",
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
// - Keeps 1 warm primary NativeClient dedicated to `main` trunk turns and
//   fast read/background RPCs so `main` never blocks behind heavy stream turns.
// - Lazily spawns/reuses up to `maxBranchRunners` (default 4, configurable via
//   OMOS_MAX_BRANCH_RUNNERS) for concurrent `stream/<slug>` branch turns,
//   tearing down idle branch runners after `idleTimeoutMs` (default 5 min).
export class NativePool extends EventEmitter {
  constructor({
    binary,
    project,
    env = process.env,
    maxBranchRunners,
    idleTimeoutMs,
    createClient = null,
  } = {}) {
    super();
    this.isPool = true;
    this.maxBranchRunners =
      Number.isInteger(maxBranchRunners) && maxBranchRunners >= 1
        ? maxBranchRunners
        : Math.max(1, Number(env.OMOS_MAX_BRANCH_RUNNERS || 4));
    this.idleTimeoutMs =
      Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0
        ? idleTimeoutMs
        : Number(env.OMOS_BRANCH_RUNNER_IDLE_MS || 5 * 60 * 1000);
    this.createClient =
      createClient ||
      (({ lane = "branch" } = {}) =>
        new NativeClient({
          binary,
          project,
          env:
            lane === "primary"
              ? {
                  ...env,
                  OMOS_CONTRACT_REVIEW: env.OMOS_TRUNK_CONTRACT_REVIEW ?? "0",
                  FX_CONTRACT_REVIEW: env.OMOS_TRUNK_CONTRACT_REVIEW ?? "0",
                }
              : env,
        }));

    this.closing = false;
    this.capabilities = new Set();
    this.runners = [];
    this.waiters = [];
    this.turnClients = new Map(); // turnId -> client
    this.runnerByTurn = new Map(); // turnId -> runner entry
    this.primaryActiveTurnId = null;

    this.primary = this.createClient({ lane: "primary", trustTier: "private" });
    this._wirePrimary(this.primary);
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

  _spawnBranchRunner(claimedTurnId, { trustTier = "private" } = {}) {
    const tier = normalizeTrustTier(trustTier, "private");
    const client = this.createClient({ lane: "branch", trustTier: tier });
    const runner = {
      id: "runner-" + randomUUID().slice(0, 8),
      client,
      trustTier: tier,
      activeTurnId: claimedTurnId || null,
      lastUsedAt: Date.now(),
      idleTimer: null,
      initPromise: null,
      closed: false,
    };

    client.on("event", (event) => {
      const ended = event?.data?.type === "turn_end";
      this.emit("event", event);
      if (ended && event.turn && runner.activeTurnId === event.turn) {
        this.releaseTurn(event.turn);
      }
    });

    client.on("protocol-error", (err) => this.emit("protocol-error", err));

    client.on("offline", (err) => {
      if (runner.closed) return;
      runner.closed = true;
      if (runner.idleTimer) {
        clearTimeout(runner.idleTimer);
        runner.idleTimer = null;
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
    });

    runner.initPromise = Promise.resolve(client.request("initialize")).then(
      (res) => {
        this._recordCapabilities(res);
        return res;
      },
    );
    this.runners.push(runner);
    return runner;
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
    const idx = this.runners.indexOf(runner);
    if (idx !== -1) this.runners.splice(idx, 1);
    if (typeof runner.client.close === "function") {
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
        const free = this.runners.find(
          (r) =>
            !r.closed &&
            !r.client.offline &&
            r.activeTurnId === null &&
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
            });
            waiter.resolve(spawned);
          } catch (err) {
            waiter.reject(err);
          }
          progressed = true;
          break;
        }
        const evictable = this.runners.find(
          (r) =>
            !r.closed &&
            r.activeTurnId === null &&
            r.trustTier !== tier,
        );
        if (evictable) {
          this.waiters.splice(i, 1);
          void this._teardownRunner(evictable);
          try {
            const spawned = this._spawnBranchRunner(waiter.turnId, {
              trustTier: tier,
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

  async _acquireBranchRunner(turnId, { trustTier = "private" } = {}) {
    if (this.closing) throw Error("Gateway pool is shutting down");
    const tier = normalizeTrustTier(trustTier, "private");

    const free = this.runners.find(
      (r) =>
        !r.closed &&
        !r.client.offline &&
        r.activeTurnId === null &&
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

    if (this.runners.length < this.maxBranchRunners) {
      const spawned = this._spawnBranchRunner(turnId, { trustTier: tier });
      try {
        await spawned.initPromise;
        return spawned;
      } catch (err) {
        spawned.activeTurnId = null;
        await this._teardownRunner(spawned);
        throw err;
      }
    }

    const evictable = this.runners.find(
      (r) => !r.closed && r.activeTurnId === null && r.trustTier !== tier,
    );
    if (evictable) {
      await this._teardownRunner(evictable);
      const spawned = this._spawnBranchRunner(turnId, { trustTier: tier });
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
        trustTier: tier,
        resolve,
        reject,
        cancelled: false,
      });
    });
    await runner.initPromise;
    return runner;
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
      const lane =
        options.lane === "branch" || trustTier !== "private"
          ? "branch"
          : "primary";

      if (lane === "branch") {
        const runner = await this._acquireBranchRunner(turnId, { trustTier });
        this.turnClients.set(turnId, runner.client);
        this.runnerByTurn.set(turnId, runner);
        try {
          return await runner.client.request(method, params, {
            ...options,
            id: turnId,
            trustTier,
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

    return this.primary.request(method, params, options);
  }

  stats() {
    return {
      primaryBusy: Boolean(this.primaryActiveTurnId),
      branchRunnersTotal: this.runners.length,
      branchRunnersBusy: this.runners.filter((r) => Boolean(r.activeTurnId))
        .length,
      maxBranchRunners: this.maxBranchRunners,
      queuedBranchTurns: this.waiters.filter((w) => !w.cancelled).length,
      capabilities: [...this.capabilities],
    };
  }

  async close() {
    this.closing = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.cancelled = true;
      waiter.reject(Error("Gateway pool closed"));
    }
    const toClose = [this.primary];
    for (const runner of this.runners.splice(0)) {
      runner.closed = true;
      if (runner.idleTimer) {
        clearTimeout(runner.idleTimer);
        runner.idleTimer = null;
      }
      toClose.push(runner.client);
    }
    await Promise.allSettled(
      toClose.map((c) =>
        typeof c?.close === "function" ? c.close() : Promise.resolve(),
      ),
    );
  }
}
