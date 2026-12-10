import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { createApplication } from "../src/application.mjs";
import {
  CONTROL_PLANE_SECRET_ENV_KEYS,
  CompanyControlPlane,
  ensureActorNativeHome,
  formatWorkTitle,
  sanitizeWorkObjective,
  resolveWorkSteps,
} from "../src/gateway/index.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const OMOS_BINARY = [
  path.join(REPO_ROOT, "zig-out/bin/fx"),
  "/opt/fx",
  "/usr/local/bin/omos",
  "/usr/local/bin/fx",
].find((p) => fs.existsSync(p));

function makeTempDir(prefix) {
  fs.mkdirSync("/tmp/opencode", { recursive: true });
  return fs.mkdtempSync(path.join("/tmp/opencode", prefix));
}

// Strict ui_host.zig test double: enforces 1 active prompt per runner process
// (throwing TurnInProgress if a second prompt arrives on the same runner) and
// records the exact spawn metadata (lane, actorId, actorHome, env).
class IsolatedActorMockNative extends EventEmitter {
  constructor(meta = {}) {
    super();
    this.meta = meta;
    this.activeJob = null;
    this.offline = false;
    this.closed = false;
    this.calls = [];
    this.sessions = new Map();
    this.tasks = [];
    this.files = [];
  }

  async request(method, params = {}, options = {}) {
    this.calls.push({ method, params, options });
    if (method === "initialize") {
      return {
        version: "omos.ui-host/v1",
        active_turn: this.activeJob,
        capabilities: ["trust_tiers_v1", "actor_browser_mcp_v1"],
      };
    }
    if (method === "prompt" || method === "coordinate") {
      const id = options.id;
      if (this.activeJob && this.activeJob !== id) {
        throw Object.assign(new Error("TurnInProgress"), {
          code: "TurnInProgress",
        });
      }
      this.activeJob = id;
      const sessionId =
        params.session ||
        `sess-${this.meta.actorId || "owner"}-${id.slice(0, 8)}`;
      if (!this.sessions.has(sessionId)) {
        this.sessions.set(sessionId, {
          id: sessionId,
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
          history: [],
        });
      }
      const sess = this.sessions.get(sessionId);
      sess.history.push({ user: { text: params.text }, assistant: "" });
      sess.updated_at_ms = Date.now();
      return { turn: id, already_accepted: false };
    }
    if (method === "cancel" || method === "input" || method === "steer") {
      if (!this.activeJob || params.turn !== this.activeJob) {
        throw Object.assign(new Error("StaleTurn"), { code: "StaleTurn" });
      }
      if (method === "cancel") {
        const cancelled = this.activeJob;
        this.activeJob = null;
        queueMicrotask(() => {
          this.emit("event", {
            turn: cancelled,
            cursor: 99,
            data: { type: "error", code: "Cancelled" },
          });
          this.emit("event", {
            turn: cancelled,
            cursor: 100,
            data: { type: "turn_end", exit_code: 1 },
          });
        });
      }
      return { accepted: true };
    }
    if (method === "snapshot") {
      if (params.action === "sessions") {
        return {
          sessions: [...this.sessions.values()].map((s) => ({
            id: s.id,
            title: s.history[0]?.user?.text || "Chat",
            created_at_ms: s.created_at_ms,
            updated_at_ms: s.updated_at_ms,
            history_len: s.history.length,
          })),
        };
      }
      if (params.action === "session") {
        const sess = this.sessions.get(params.id);
        return (
          sess || {
            id: params.id,
            created_at_ms: Date.now(),
            updated_at_ms: Date.now(),
            history: [],
          }
        );
      }
      if (params.action === "fossil.status") {
        return {
          workspace_id: `ws-${this.meta.actorId || "owner"}`,
          trunk_revision: "a".repeat(40),
          tasks: this.tasks,
          files: this.files,
        };
      }
      if (params.action === "models") {
        return { models: [{ id: "mock-model", source: "mock" }] };
      }
      if (params.action === "status") {
        return { model: "mock-model", provider: "mock" };
      }
      return {};
    }
    if (method === "session.events") {
      throw Object.assign(new Error("FileNotFound"), { code: "FileNotFound" });
    }
    if (method === "ui.inspect") {
      throw Object.assign(new Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "ui.history") {
      return { versions: [] };
    }
    if (method === "background") {
      return { workers: [] };
    }
    return {};
  }

  finishTurn(turnId, { sessionId = null, text = "Done.", error = null } = {}) {
    if (this.activeJob === turnId) {
      this.activeJob = null;
    }
    const resolvedSession =
      sessionId ||
      `sess-${this.meta.actorId || "owner"}-${turnId.slice(0, 8)}`;
    const sess = this.sessions.get(resolvedSession);
    if (sess && sess.history.length > 0) {
      sess.history[sess.history.length - 1].assistant = text;
      sess.updated_at_ms = Date.now();
    }
    let cursor = 1;
    this.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "session", session_id: resolvedSession },
    });
    this.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "assistant_started" },
    });
    if (text) {
      this.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "text_delta", text },
      });
    }
    if (error) {
      this.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "error", code: error },
      });
    }
    this.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "turn_end", exit_code: error ? 1 : 0 },
    });
  }

  async close() {
    this.closed = true;
    this.offline = true;
  }
}

function rawHttpRequest(
  port,
  { method = "GET", path: reqPath, headers = {}, body = null },
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function openAppWithBridge({
  homeDir,
  projectDir,
  repoDir,
  env = {},
  maxBranchRunners = 12,
  idleTimeoutMs = 5 * 60 * 1000,
  createClient,
}) {
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: projectDir,
    cacheRoot: path.join(homeDir, "cache"),
    repoDir,
    install: false,
    token: "test-gw-bearer-secret",
    maxBranchRunners,
    idleTimeoutMs,
    busyRetryDelayMs: 5,
    env: {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      GEMINI_API_KEY: "test-gemini-key",
      OMOS_MODEL: "gemini-2.5-flash",
      OMOS_GATEWAY_TOKEN: "secret-gw-token-must-strip",
      VAULT_BROKER_TOKEN: "secret-vault-token-must-strip",
      TELEGRAM_BOT_TOKEN: "secret-tg-token-must-strip",
      LITESTREAM_SECRET_ACCESS_KEY: "secret-s3-must-strip",
      ...env,
    },
    createClient,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const host = `127.0.0.1:${port}`;
  const shell = await rawHttpRequest(port, {
    path: "/",
    headers: { host },
  });
  assert.equal(shell.status, 200);
  const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
    ";",
  )[0];
  const csrf = JSON.parse(
    shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
  ).csrf;
  const clientId = "44444444-4444-4444-8444-444444444444";

  const bridgeRequest = async (
    { method = "GET", url: innerUrl, body = null },
    extraHeaders = {},
  ) => {
    const res = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host,
        origin: baseUrl,
        cookie: cookiePair,
        "x-omos-csrf": csrf,
        "x-omos-client": clientId,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({
        method,
        url: innerUrl,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      }),
    });
    return res;
  };

  const srv = {
    baseUrl,
    port,
    async close() {
      await app.close();
    },
  };

  return { app, srv, bridgeRequest };
}

function createMockOpenAiServer() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {}

    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools.map((t) => t?.function?.name).filter(Boolean);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const joined = messages
      .map((m) =>
        typeof m?.content === "string"
          ? m.content
          : JSON.stringify(m?.content || ""),
      )
      .join("\n");

    const sendSse = (frames) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const sendToolCall = (name, argsObj) => {
      sendSse([
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${Date.now()}`,
                    type: "function",
                    function: { name, arguments: JSON.stringify(argsObj) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
      ]);
    };

    if (toolNames.includes("omos_task_plan")) {
      sendToolCall("omos_task_plan", {
        capability: "general_task",
        summary: "Complete the requested checklist cleanly.",
        obligations: [],
        checks: ["Confirm completeness"],
      });
      return;
    }

    const assessTool = toolNames.find(
      (n) =>
        n === "omos_contract_assessment" ||
        n === "work_contract_assessment" ||
        n.includes("assessment"),
    );
    if (assessTool) {
      let contractId = "";
      let version = 1;
      let obligationIds = ["request_complete"];
      const validEvidenceIds = [];
      for (const msg of messages) {
        if (typeof msg?.content !== "string") continue;
        try {
          const parsed = JSON.parse(msg.content);
          if (parsed?.contract?.id) {
            contractId = parsed.contract.id;
            version = Number(parsed.contract.version || 1);
            if (Array.isArray(parsed.contract.obligations) && parsed.contract.obligations.length > 0) {
              obligationIds = parsed.contract.obligations.map((o) => o.id).filter(Boolean);
            }
          }
          const evItems = Array.isArray(parsed?.evidence?.items)
            ? parsed.evidence.items
            : Array.isArray(parsed?.evidence?.entries)
              ? parsed.evidence.entries
              : Array.isArray(parsed?.evidence)
                ? parsed.evidence
                : [];
          for (const ev of evItems) {
            if (ev?.id && ev.status !== "failure" && !(ev.kind === "tool" && ev.status !== "success")) {
              validEvidenceIds.push(ev.id);
            }
          }
        } catch {}
      }
      if (!contractId) {
        const idMatch = joined.match(/"id"\s*:\s*"([0-9a-f]{32,64})"/i);
        if (idMatch) contractId = idMatch[1];
      }
      sendToolCall(assessTool, {
        contractId,
        version,
        obligations: obligationIds.map((id) => ({
          id,
          status: "met",
          evidence: validEvidenceIds.length > 0 ? [validEvidenceIds[0]] : [],
          note: "Verified",
        })),
      });
      return;
    }

    sendSse([
      {
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: "Completed the compliance checklist deliverable.",
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ]);
  });

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return { port, baseUrl: `http://127.0.0.1:${port}/v1` };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("1. Simultaneous Cross-Employee Execution: alice, bob, carol execute in true parallel on 3 isolated runners & 3 isolated HOME/personal.fossil workspaces with 0 TurnInProgress and strict secret stripping", async () => {
  const tmpRoot = makeTempDir("omos-concurrent-employees-");
  const homeDir = path.join(tmpRoot, "omos-home");
  const projectDir = path.join(tmpRoot, "project");
  const repoDir = path.join(tmpRoot, "repos");
  fs.mkdirSync(path.join(homeDir, ".fx"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".fx", "settings.json"),
    JSON.stringify({ provider: "google", models: { google: "gemini-2.5-flash" } }),
    { mode: 0o600 },
  );

  const spawned = [];
  const { app, srv, bridgeRequest } = await openAppWithBridge({
    homeDir,
    projectDir,
    repoDir,
    idleTimeoutMs: 120,
    env: {
      OMOS_CLASSIFIER_URL: "http://ollaya.internal:11435",
      OMOS_CLASSIFIER_API: "systemone",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
      OMOS_CONTRACT_SELECT: "ollaya",
      OMOS_TOOL_SELECT: "1",
      OMOS_REVIEW_MODEL: "gemini-2.5-flash",
      OMOS_CONTRACT_REVIEW_MODEL: "gemini-2.5-flash",
    },
    createClient: (meta) => {
      const client = new IsolatedActorMockNative(meta);
      spawned.push(client);
      return client;
    },
  });

  try {
    const actors = ["alice", "bob", "carol"];

    // Fire 3 foreground POST /api/chat requests at the EXACT same millisecond!
    const chatPromises = actors.map((actorId) =>
      bridgeRequest(
        {
          method: "POST",
          url: "/api/chat",
          body: { text: `Draft quarterly memo for ${actorId}` },
        },
        {
          "x-omos-actor-id": actorId,
          "x-omos-actor-name": actorId,
          "x-omos-actor-role": "member",
        },
      ),
    );

    // Wait briefly for all 3 turns to be dispatched onto their 3 concurrent runners
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Primary runner (spawned[0]) stays completely idle and receives classifier env cleanly!
    assert.equal(spawned[0].meta.lane, "primary");
    assert.equal(spawned[0].activeJob, null);
    assert.equal(
      spawned[0].meta.env.OMOS_CLASSIFIER_URL,
      "http://ollaya.internal:11435",
    );
    assert.equal(spawned[0].meta.env.OMOS_CLASSIFIER_API, "systemone");
    assert.equal(spawned[0].meta.env.OMOS_CLASSIFIER_MODEL, "winnow:e4b");
    assert.equal(spawned[0].meta.env.OMOS_CONTRACT_SELECT, "ollaya");
    assert.equal(spawned[0].meta.env.OMOS_TOOL_SELECT, "1");
    assert.equal(spawned[0].meta.env.OMOS_REVIEW_MODEL, "gemini-2.5-flash");
    assert.equal(
      spawned[0].meta.env.OMOS_CONTRACT_REVIEW_MODEL,
      "gemini-2.5-flash",
    );

    // Exactly 3 separate actor runners spawned and ALL 3 are actively running simultaneously!
    const actorRunners = spawned.slice(1);
    assert.equal(actorRunners.length, 3);
    assert.equal(
      actorRunners.filter((r) => r.activeJob !== null).length,
      3,
      "All 3 employees must execute concurrently without waiting or TurnInProgress",
    );

    const seenHomes = new Set();
    for (const actorId of actors) {
      const runner = actorRunners.find((r) => r.meta.actorId === actorId);
      assert.ok(runner, `Expected dedicated runner for ${actorId}`);
      const expectedHome = path.join(homeDir, "actors", actorId);
      assert.equal(runner.meta.actorHome, expectedHome);
      assert.equal(runner.meta.env.HOME, expectedHome);
      assert.equal(runner.meta.env.OMOS_CONTRACT_REVIEW, "1");
      assert.equal(runner.meta.env.FX_CONTRACT_REVIEW, "1");
      assert.equal(
        runner.meta.env.OMOS_CLASSIFIER_URL,
        "http://ollaya.internal:11435",
      );
      assert.equal(runner.meta.env.OMOS_CLASSIFIER_API, "systemone");
      assert.equal(runner.meta.env.OMOS_CLASSIFIER_MODEL, "winnow:e4b");
      assert.equal(runner.meta.env.OMOS_CONTRACT_SELECT, "ollaya");
      assert.equal(runner.meta.env.OMOS_TOOL_SELECT, "1");
      assert.equal(runner.meta.env.OMOS_REVIEW_MODEL, "gemini-2.5-flash");
      assert.equal(
        runner.meta.env.OMOS_CONTRACT_REVIEW_MODEL,
        "gemini-2.5-flash",
      );
      seenHomes.add(runner.meta.actorHome);

      // Verify control-plane secret stripping on EVERY spawned per-actor runner!
      for (const secretKey of CONTROL_PLANE_SECRET_ENV_KEYS) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(runner.meta.env, secretKey),
          false,
          `Actor runner for ${actorId} must not receive ${secretKey}`,
        );
      }

      // Verify isolated HOME directory layout, strict 0700/0600 permissions,
      // copied settings.json, and omos-workspace.json pointing to actor's personal.fossil!
      const fxDir = path.join(expectedHome, ".fx");
      assert.equal(fs.statSync(expectedHome).mode & 0o777, 0o700);
      assert.equal(fs.statSync(fxDir).mode & 0o777, 0o700);
      for (const sub of ["instances", "sessions", "skills", "workspace"]) {
        const subPath = path.join(fxDir, sub);
        assert.ok(fs.existsSync(subPath), `Missing ${subPath}`);
        assert.equal(fs.statSync(subPath).mode & 0o777, 0o700);
      }
      const settingsPath = path.join(fxDir, "settings.json");
      assert.ok(fs.existsSync(settingsPath));
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
      const binding = JSON.parse(
        fs.readFileSync(path.join(fxDir, "omos-workspace.json"), "utf8"),
      );
      assert.equal(
        binding.repository,
        path.join(fxDir, "instances", "personal.fossil"),
      );

      // Seed distinct Fossil tasks on each actor's runner to prove per-actor Work isolation!
      runner.tasks = [
        {
          id: `task-${actorId}-1`,
          state: "accepted",
          created_at_ms: Date.now(),
          definition: {
            objective: `Confidential ${actorId} deliverable`,
            version: 1,
          },
        },
      ];
    }
    assert.equal(seenHomes.size, 3);

    // Finish all 3 concurrent turns and confirm 3/3 SSE responses completed with 0 errors!
    for (const runner of actorRunners) {
      runner.finishTurn(runner.activeJob, {
        text: `Completed memo for ${runner.meta.actorId}.`,
      });
    }
    const responses = await Promise.all(chatPromises);
    for (let i = 0; i < actors.length; i++) {
      assert.equal(responses[i].status, 200);
      assert.doesNotMatch(responses[i].text, /TurnInProgress/);
      assert.match(responses[i].text, /"type":"complete"/);
      assert.match(
        responses[i].text,
        new RegExp(`Completed memo for ${actors[i]}`),
      );
    }

    // Verify GET /api/work routes to each actor's own runner so each employee
    // sees ONLY their own personal Fossil tasks!
    for (const actorId of actors) {
      const workRes = await bridgeRequest(
        { method: "GET", url: "/api/work?fresh=1" },
        {
          "x-omos-actor-id": actorId,
          "x-omos-actor-name": actorId,
          "x-omos-actor-role": "member",
        },
      );
      assert.equal(workRes.status, 200);
      const taskIds = workRes.json.nodes
        .filter((n) => n.kind === "work")
        .map((n) => n.id);
      assert.deepEqual(taskIds, [`task-${actorId}-1`]);
    }

    // Verify idle runners tear down cleanly after idleTimeoutMs!
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const runner of actorRunners) {
      assert.equal(runner.closed, true);
    }
    assert.equal(app.gateway.native.stats().branchRunnersTotal, 0);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("2. Simultaneous Cross-Channel Execution for the SAME Person (Web + Telegram) runs in parallel with 0 TurnInProgress, while Same-Conversation messages serialize cleanly", async () => {
  const tmpRoot = makeTempDir("omos-concurrent-channels-");
  const homeDir = path.join(tmpRoot, "omos-home");
  const projectDir = path.join(tmpRoot, "project");
  const repoDir = path.join(tmpRoot, "repos");
  fs.mkdirSync(path.join(homeDir, ".fx"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true });

  const spawned = [];
  const { app, srv, bridgeRequest } = await openAppWithBridge({
    homeDir,
    projectDir,
    repoDir,
    maxBranchRunners: 12,
    idleTimeoutMs: 60_000,
    createClient: (meta) => {
      const client = new IsolatedActorMockNative(meta);
      spawned.push(client);
      return client;
    },
  });

  try {
    const aliceWebHeaders = {
      "x-omos-actor-id": "alice",
      "x-omos-actor-name": "Alice",
      "x-omos-actor-role": "member",
    };
    const bearerHeaders = {
      authorization: "Bearer test-gw-bearer-secret",
      "content-type": "application/json",
    };

    // 1. Alice sends a Web chat turn (conv-web) AND a Telegram chat turn (dm:1001)
    //    at the EXACT same millisecond!
    const webTurnPromise = bridgeRequest(
      {
        method: "POST",
        url: "/api/chat",
        body: {
          conversationId: "conv-web",
          text: "Review the client engagement letter in Web chat",
        },
      },
      aliceWebHeaders,
    );
    const tgTurnPromise = fetch(`${srv.baseUrl}/api/host/agent`, {
      method: "POST",
      headers: bearerHeaders,
      body: JSON.stringify({
        actorId: "alice",
        repoId: "dm:1001",
        text: "What is the status of my calendar?",
      }),
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    // BOTH Web and Telegram turns for Alice are actively executing concurrently on 2 separate runners!
    const aliceRunners = spawned.filter((c) => c.meta.actorId === "alice");
    assert.equal(aliceRunners.length, 2);
    assert.equal(
      aliceRunners.filter((r) => r.activeJob !== null).length,
      2,
      "Same person on Web + Telegram must execute concurrently on 2 runners with 0 TurnInProgress",
    );

    const tgRes = await tgTurnPromise;
    assert.equal(tgRes.status, 200);
    const tgBody = await tgRes.json();
    assert.ok(tgBody.turn);

    // 2. While conv-web is STILL active, send a SECOND message into the EXACT SAME conv-web!
    //    It must serialize cleanly behind the first turn on conv-web (no TurnInProgress, no corruption).
    const webRunner = aliceRunners.find((r) => r.activeJob !== tgBody.turn);
    const tgRunner = aliceRunners.find((r) => r.activeJob === tgBody.turn);
    assert.ok(webRunner && tgRunner);

    const webTurn2Promise = bridgeRequest(
      {
        method: "POST",
        url: "/api/chat",
        body: {
          conversationId: "conv-web",
          text: "Also check clause 4 indemnity",
        },
      },
      aliceWebHeaders,
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    // Still only 2 active runners (turn 2 on conv-web is queued behind turn 1 on conv-web!)
    assert.equal(
      spawned.filter((c) => c.meta.actorId === "alice" && c.activeJob !== null)
        .length,
      2,
    );

    // Finish Telegram turn and Web Turn 1
    tgRunner.finishTurn(tgRunner.activeJob, {
      sessionId: "sess-alice-tg",
      text: "Calendar is clear today.",
    });
    webRunner.finishTurn(webRunner.activeJob, {
      sessionId: "conv-web",
      text: "Engagement letter reviewed.",
    });

    const webRes1 = await webTurnPromise;
    assert.equal(webRes1.status, 200);
    assert.match(webRes1.text, /Engagement letter reviewed\./);

    // Web Turn 2 automatically dispatches now that Web Turn 1 finished!
    await new Promise((resolve) => setTimeout(resolve, 50));
    const activeAfterWeb1 = aliceRunners.find((r) => r.activeJob !== null);
    assert.ok(activeAfterWeb1, "Queued second turn on conv-web must dispatch after first finishes");
    activeAfterWeb1.finishTurn(activeAfterWeb1.activeJob, {
      sessionId: "conv-web",
      text: "Clause 4 indemnity verified.",
    });

    const webRes2 = await webTurn2Promise;
    assert.equal(webRes2.status, 200);
    assert.doesNotMatch(webRes2.text, /TurnInProgress/);
    assert.match(webRes2.text, /Clause 4 indemnity verified\./);

    // 3. Also verify default maxBranchRunners is 12!
    assert.equal(app.gateway.native.stats().maxBranchRunners, 12);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test(
  "3. Canonical Capability Sync Across All Provisioned Actor Fossils (alice, bob, carol) + auto-sync on new actor bootstrap (dave)",
  { skip: !OMOS_BINARY ? "omos binary not available" : false, timeout: 90_000 },
  async () => {
    const tmpRoot = makeTempDir("omos-actor-cap-sync-");
    const homeDir = path.join(tmpRoot, "omos-home");
    const projectDir = path.join(tmpRoot, "project");
    const personalFossil = path.join(
      homeDir,
      ".fx",
      "instances",
      "personal.fossil",
    );
    fs.mkdirSync(path.join(homeDir, ".fx", "instances"), {
      recursive: true,
      mode: 0o700,
    });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.chmodSync(path.join(homeDir, ".fx"), 0o700);

    const mockLlm = createMockOpenAiServer();
    const { baseUrl } = await mockLlm.start();

    const settings = {
      providers: {
        local: {
          protocol: "openai-chat-completions",
          base_url: baseUrl,
          auth: { type: "none" },
          model_metadata: {
            "mock-reviewer": {
              context_window: 128000,
              max_output_tokens: 8192,
              supports_tool_use: true,
              supports_vision: false,
            },
          },
        },
      },
      provider: "local",
      models: { local: "mock-reviewer" },
      review_model: "mock-reviewer",
      permission_mode: "auto",
      yolo_acknowledged: true,
    };
    fs.writeFileSync(
      path.join(homeDir, ".fx", "settings.json"),
      JSON.stringify(settings, null, 2),
      { mode: 0o600 },
    );

    const testEnv = {
      ...process.env,
      HOME: homeDir,
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      OMOS_CONTRACT_REVIEW: "1",
      FX_CONTRACT_REVIEW: "1",
      OMOS_TRUNK_CONTRACT_REVIEW: "1",
      FX_DISABLE_KEYCHAIN: "1",
      FX_SOUND: "0",
      FX_AUTO_UPGRADE: "0",
    };

    const controlPlane = new CompanyControlPlane({
      binary: OMOS_BINARY,
      env: testEnv,
      homeDir,
      servePort: 0,
      approveWaitTimeoutMs: 30_000,
    });

    try {
      // 1. Initialize host personal.fossil and start CompanyControlPlane
      await execFileAsync(
        OMOS_BINARY,
        ["fossil", "init", personalFossil, "--json"],
        { env: testEnv, cwd: projectDir },
      );
      await controlPlane.start();

      // 2. Provision 3 isolated employee homes BEFORE promotion approval
      const actors = ["alice", "bob", "carol"];
      const provisioned = [];
      for (const actorId of actors) {
        const info = await ensureActorNativeHome({
          actorId,
          baseHomeDir: homeDir,
          companyControlPlane: controlPlane,
          binary: OMOS_BINARY,
          env: testEnv,
        });
        assert.equal(info.scoped, true);
        assert.equal(info.fossilInitialized, true);
        assert.ok(fs.existsSync(info.personalFossilPath));
        provisioned.push(info);
      }

      // 3. Create an accepted task, distill a capability, promote & approve onto company.fossil trunk
      const actorCfg = await controlPlane.ensureActorPromotionConfig("alice", {
        name: "Alice",
        role: "Analyst",
        fleetRole: "member",
      });
      await execFileAsync(
        OMOS_BINARY,
        ["ask", "Build a vendor security review checklist.", "--json"],
        { env: testEnv, cwd: projectDir, timeout: 30_000 },
      );
      const { stdout: tasksOut } = await execFileAsync(
        OMOS_BINARY,
        ["fossil", "tasks", "--json"],
        { env: testEnv, cwd: projectDir },
      );
      const acceptedTask = (JSON.parse(tasksOut).tasks || []).find(
        (t) => t.state === "accepted",
      );
      assert.ok(acceptedTask);

      await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "distill",
          acceptedTask.id,
          "vendor_security_checklist",
          "--apply",
          "--summary",
          "Vendor security review checklist capability",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );
      await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "promote",
          actorCfg.configPath,
          "vendor_security_checklist",
          "--summary",
          "Promote vendor security review checklist",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );

      const pending = await controlPlane.listPendingProposals();
      assert.equal(pending.length, 1);

      // Approving triggers syncApprovedCapabilities() across default home AND all actor homes!
      const approved = await controlPlane.decideProposal(
        pending[0].id,
        "approved",
        { decidedBy: "owner" },
      );
      assert.equal(approved.status, "approved");

      // Verify ALL 3 actor homes received BOTH skills/ AND omniform/company.json!
      for (const info of provisioned) {
        const skillFile = path.join(
          info.fxDir,
          "skills",
          "vendor-security-checklist",
          "SKILL.md",
        );
        assert.ok(
          fs.existsSync(skillFile),
          `Expected synced SKILL.md in ${info.actorId}'s isolated home`,
        );
        const { stdout: actorDefRaw } = await execFileAsync("fossil", [
          "cat",
          "omniform/company.json",
          "-r",
          "trunk",
          "-R",
          info.personalFossilPath,
        ]);
        const actorDef = JSON.parse(actorDefRaw);
        assert.ok(
          actorDef.spec.capabilities.some(
            (c) => c.id === "vendor_security_checklist",
          ),
          `Expected vendor_security_checklist in ${info.actorId}'s personal.fossil omniform/company.json`,
        );
      }

      // 4. Provision a 4th brand-new employee (dave) AFTER approval ->
      //    ensureActorNativeHome automatically syncs the approved capability!
      const daveInfo = await ensureActorNativeHome({
        actorId: "dave",
        baseHomeDir: homeDir,
        companyControlPlane: controlPlane,
        binary: OMOS_BINARY,
        env: testEnv,
      });
      assert.ok(
        fs.existsSync(
          path.join(
            daveInfo.fxDir,
            "skills",
            "vendor-security-checklist",
            "SKILL.md",
          ),
        ),
      );
      const { stdout: daveDefRaw } = await execFileAsync("fossil", [
        "cat",
        "omniform/company.json",
        "-r",
        "trunk",
        "-R",
        daveInfo.personalFossilPath,
      ]);
      assert.ok(
        JSON.parse(daveDefRaw).spec.capabilities.some(
          (c) => c.id === "vendor_security_checklist",
        ),
      );
    } finally {
      await controlPlane.close();
      await mockLlm.close();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  },
);

test("4. Work Tab Objective Sanitization strips <company_promotion_hint>, <personal_uploads>, and <uploaded_files> in helpers AND GET /api/work", async () => {
  const rawObjective = [
    '<company_promotion_hint actor="alice">',
    "Your central company promotion CONFIG.json path is: /data/omos-home/.fx/company-promote/alice/CONFIG.json",
    "1. Call fossil_workspace(action: \"status\")",
    "</company_promotion_hint>",
    "",
    '<personal_uploads actor="alice">',
    "file1.pdf",
    "</personal_uploads>",
    "",
    "<uploaded_files>",
    "brief.docx",
    "</uploaded_files>",
    "",
    "Prepare the Q4 compliance audit report and promote it",
  ].join("\n");

  assert.equal(
    sanitizeWorkObjective(rawObjective),
    "Prepare the Q4 compliance audit report and promote it",
  );
  assert.equal(
    formatWorkTitle(rawObjective, 140),
    "Prepare the Q4 compliance audit report and promote it",
  );
  assert.equal(
    formatWorkTitle(
      '<company_promotion_hint actor="alice">\nYour central company promotion CONFIG.json path is: /tmp/CONFIG.json',
      140,
    ),
    "",
  );

  const steps = resolveWorkSteps({
    task: {
      state: "active",
      definition: {
        obligations: [
          {
            description:
              '<company_promotion_hint actor="alice">secret</company_promotion_hint> Verify clause 3',
          },
        ],
      },
    },
  });
  assert.equal(steps[0].label, "Verify clause 3");

  // End-to-end check through GET /api/work!
  const tmpRoot = makeTempDir("omos-work-sanitize-");
  const homeDir = path.join(tmpRoot, "omos-home");
  const projectDir = path.join(tmpRoot, "project");
  const repoDir = path.join(tmpRoot, "repos");
  fs.mkdirSync(path.join(homeDir, ".fx"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true });

  const mockNative = new IsolatedActorMockNative({ lane: "primary" });
  mockNative.tasks = [
    {
      id: "task-dirty-xml",
      state: "accepted",
      created_at_ms: Date.now(),
      definition: {
        objective: rawObjective,
        version: 1,
        obligations: [
          {
            description:
              "<uploaded_files>brief.docx</uploaded_files> Deliver final PDF",
          },
        ],
      },
    },
  ];

  const { srv, bridgeRequest } = await openAppWithBridge({
    homeDir,
    projectDir,
    repoDir,
    createClient: () => mockNative,
  });

  try {
    const workRes = await bridgeRequest({
      method: "GET",
      url: "/api/work?fresh=1",
    });
    assert.equal(workRes.status, 200);
    const node = workRes.json.nodes.find((n) => n.id === "task-dirty-xml");
    assert.ok(node);
    assert.equal(
      node.title,
      "Prepare the Q4 compliance audit report and promote it",
    );
    assert.equal(
      node.content.intent,
      "Prepare the Q4 compliance audit report and promote it",
    );
    assert.equal(node.content.steps[0].label, "Deliver final PDF");
    assert.doesNotMatch(JSON.stringify(node), /company_promotion_hint/);
    assert.doesNotMatch(JSON.stringify(node), /personal_uploads/);
    assert.doesNotMatch(JSON.stringify(node), /uploaded_files/);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test(
  "5. Real omos ui-host binary end-to-end: 2 distinct employees execute simultaneous foreground prompts on isolated personal.fossil workspaces with 0 TurnInProgress and clean stderr",
  { skip: !OMOS_BINARY ? "omos binary not available" : false, timeout: 90_000 },
  async () => {
    const tmpRoot = makeTempDir("omos-real-concurrent-");
    const homeDir = path.join(tmpRoot, "omos-home");
    const projectDir = path.join(tmpRoot, "project");
    const repoDir = path.join(tmpRoot, "repos");
    fs.mkdirSync(path.join(homeDir, ".fx", "instances"), {
      recursive: true,
      mode: 0o700,
    });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.chmodSync(path.join(homeDir, ".fx"), 0o700);

    const mockLlm = createMockOpenAiServer();
    const { baseUrl } = await mockLlm.start();
    const settings = {
      providers: {
        local: {
          protocol: "openai-chat-completions",
          base_url: baseUrl,
          auth: { type: "none" },
          model_metadata: {
            "mock-reviewer": {
              context_window: 128000,
              max_output_tokens: 8192,
              supports_tool_use: true,
              supports_vision: false,
            },
          },
        },
      },
      provider: "local",
      models: { local: "mock-reviewer" },
      review_model: "mock-reviewer",
      permission_mode: "auto",
      yolo_acknowledged: true,
    };
    fs.writeFileSync(
      path.join(homeDir, ".fx", "settings.json"),
      JSON.stringify(settings, null, 2),
      { mode: 0o600 },
    );

    const app = await createApplication({
      binary: OMOS_BINARY,
      project: projectDir,
      cacheRoot: path.join(tmpRoot, "cache"),
      repoDir,
      install: false,
      token: "real-test-token",
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: homeDir,
        OMOS_CONTRACT_REVIEW: "1",
        FX_CONTRACT_REVIEW: "1",
        OMOS_TRUNK_CONTRACT_REVIEW: "1",
        OMOS_COMPANY_CONTROL_PLANE: "0",
        FX_DISABLE_KEYCHAIN: "1",
        FX_SOUND: "0",
        FX_AUTO_UPGRADE: "0",
      },
    });

    try {
      await new Promise((resolve) =>
        app.server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = app.server.address();
      const host = `127.0.0.1:${port}`;
      const baseUrlHttp = `http://${host}`;
      const shell = await rawHttpRequest(port, { path: "/", headers: { host } });
      assert.equal(shell.status, 200);
      const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
        ";",
      )[0];
      const csrf = JSON.parse(
        shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
      ).csrf;
      const clientId = "55555555-5555-4555-8555-555555555555";

      const bridge = (inner, extraHeaders = {}) =>
        rawHttpRequest(port, {
          method: "POST",
          path: "/api/bridge",
          headers: {
            host,
            origin: baseUrlHttp,
            cookie: cookiePair,
            "x-omos-csrf": csrf,
            "x-omos-client": clientId,
            "content-type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify({
            method: inner.method || "GET",
            url: inner.url,
            ...(inner.body !== undefined
              ? { body: JSON.stringify(inner.body) }
              : {}),
          }),
        });

      // Fire 2 real concurrent foreground chats for alice and bob simultaneously!
      const [aliceRes, bobRes] = await Promise.all([
        bridge(
          {
            method: "POST",
            url: "/api/chat",
            body: { text: "Summarize Alice checklist item" },
          },
          { "x-omos-actor-id": "alice", "x-omos-actor-role": "member" },
        ),
        bridge(
          {
            method: "POST",
            url: "/api/chat",
            body: { text: "Summarize Bob checklist item" },
          },
          { "x-omos-actor-id": "bob", "x-omos-actor-role": "member" },
        ),
      ]);

      assert.equal(aliceRes.status, 200);
      assert.equal(bobRes.status, 200);
      assert.doesNotMatch(aliceRes.text, /TurnInProgress|PrivateStatePermissionsUnsupported/i);
      assert.doesNotMatch(bobRes.text, /TurnInProgress|PrivateStatePermissionsUnsupported/i);
      assert.match(aliceRes.text, /"type":"complete"/);
      assert.match(bobRes.text, /"type":"complete"/);

      // Verify both isolated personal.fossil databases exist separately on disk
      const aliceFossil = path.join(
        homeDir,
        "actors",
        "alice",
        ".fx",
        "instances",
        "personal.fossil",
      );
      const bobFossil = path.join(
        homeDir,
        "actors",
        "bob",
        ".fx",
        "instances",
        "personal.fossil",
      );
      assert.ok(fs.existsSync(aliceFossil));
      assert.ok(fs.existsSync(bobFossil));

      // Verify each actor's real runner had clean stderr (no permission errors or aborts)
      for (const runner of app.gateway.native.runners) {
        assert.doesNotMatch(
          String(runner.client?.stderr || ""),
          /PrivateStatePermissionsUnsupported|WorkspaceBindingMismatch|panic/i,
        );
      }

      // Verify GET /api/work isolates Alice's Fossil tasks from Bob's Fossil tasks!
      const [aliceWork, bobWork] = await Promise.all([
        bridge(
          { url: "/api/work?fresh=1" },
          { "x-omos-actor-id": "alice", "x-omos-actor-role": "member" },
        ),
        bridge(
          { url: "/api/work?fresh=1" },
          { "x-omos-actor-id": "bob", "x-omos-actor-role": "member" },
        ),
      ]);
      assert.equal(aliceWork.status, 200);
      assert.equal(bobWork.status, 200);
      const aliceWorkText = JSON.stringify(aliceWork.json);
      const bobWorkText = JSON.stringify(bobWork.json);
      assert.match(aliceWorkText, /Alice checklist/i);
      assert.doesNotMatch(aliceWorkText, /Bob checklist/i);
      assert.match(bobWorkText, /Bob checklist/i);
      assert.doesNotMatch(bobWorkText, /Alice checklist/i);
    } finally {
      await app.close();
      await mockLlm.close();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  },
);

test("6. Non-string d.text payloads in notice/text_delta events never throw TypeError during SSE handling", async () => {
  const tmpRoot = makeTempDir("omos-nonstring-text-");
  const homeDir = path.join(tmpRoot, "omos-home");
  const projectDir = path.join(tmpRoot, "project");
  const repoDir = path.join(tmpRoot, "repos");
  fs.mkdirSync(path.join(homeDir, ".fx"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true });

  const spawned = [];
  const { app, srv, bridgeRequest } = await openAppWithBridge({
    homeDir,
    projectDir,
    repoDir,
    createClient: (meta) => {
      const client = new IsolatedActorMockNative(meta);
      spawned.push(client);
      return client;
    },
  });

  try {
    // Direct unit checks on SessionService.envelope with malformed/non-string d.text
    const dummyTurn = {
      id: "turn-malformed",
      branch: "main",
      branchTitle: "Main",
      trustTier: "private",
      tools: [],
      pending: [],
    };
    const nonStringPayloads = [
      null,
      undefined,
      [],
      {},
      12345,
      { text: "  Recovered notice  " },
      ["Step A", { text: "Step B" }],
    ];
    for (const payload of nonStringPayloads) {
      assert.doesNotThrow(() => {
        app.gateway.sessions.envelope(dummyTurn, {
          data: { type: "notice", text: payload },
        });
        app.gateway.sessions.envelope(dummyTurn, {
          data: { type: "text_delta", text: payload },
        });
      });
    }
    assert.deepEqual(
      app.gateway.sessions.envelope(dummyTurn, {
        data: { type: "notice", text: { text: "  Recovered notice  " } },
      }),
      { type: "status", data: { label: "Recovered notice" } },
    );
    assert.deepEqual(
      app.gateway.sessions.envelope(dummyTurn, {
        data: { type: "notice", text: ["Step A", { text: "Step B" }] },
      }),
      { type: "status", data: { label: "Step A Step B" } },
    );
    assert.equal(
      app.gateway.sessions.envelope(dummyTurn, {
        data: { type: "notice", text: null },
      }),
      null,
    );
    assert.equal(
      app.gateway.sessions.envelope(dummyTurn, {
        data: { type: "notice", text: {} },
      }),
      null,
    );

    // End-to-end live SSE chat stream receiving non-string notice & text_delta events
    const chatPromise = bridgeRequest({
      method: "POST",
      url: "/api/chat",
      body: { text: "Check SSE resilience against non-string notice payloads" },
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    const runner = spawned.find((r) => r.activeJob !== null);
    assert.ok(runner, "Expected active runner for SSE resilience test");
    const turnId = runner.activeJob;

    let cursor = 1;
    runner.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "session", session_id: "sess-nonstring-1" },
    });
    runner.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "assistant_started" },
    });
    for (const weirdText of [null, undefined, [], {}, 42, ["Checking", "status"]]) {
      runner.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "notice", text: weirdText },
      });
    }
    runner.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "text_delta", text: null },
    });
    runner.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "text_delta", text: "SSE survived cleanly." },
    });
    runner.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "turn_end", exit_code: 0 },
    });

    const res = await chatPromise;
    assert.equal(res.status, 200);
    assert.match(res.text, /Checking status/);
    assert.match(res.text, /SSE survived cleanly\./);
    assert.match(res.text, /"type":"complete"/);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
