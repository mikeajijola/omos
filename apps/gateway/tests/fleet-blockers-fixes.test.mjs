import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createApplication } from "../src/application.mjs";
import { createGateway } from "../src/gateway/index.mjs";
import { WorkspaceBrowser } from "../src/workspace-browser.mjs";
import { sha } from "../src/compiler.mjs";

function makeTempDir(prefix = "omos-fleet-blockers-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

class MockNativeClient extends EventEmitter {
  offline = false;
  promptCalls = [];
  cancelCalls = [];
  constructor({
    tasks = [],
    files = [],
    trunkRevision = "a".repeat(40),
    emitUsage = null,
    holdTurn = false,
  } = {}) {
    super();
    this.tasks = tasks;
    this.files = files;
    this.trunkRevision = trunkRevision;
    this.emitUsage = emitUsage;
    this.holdTurn = holdTurn;
    this.sessions = new Map();
    this.counter = 0;
  }

  async request(method, params, options = {}) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      return { model: "claude-sonnet-4", provider: "anthropic" };
    }
    if (method === "snapshot" && params?.action === "models") {
      return { models: [{ id: "claude-sonnet-4", source: "anthropic" }] };
    }
    if (method === "snapshot" && params?.action === "sessions") {
      return {
        sessions: [...this.sessions.values()].map((s) => ({
          id: s.id,
          title: s.title,
          created_at_ms: s.createdAtMs,
          updated_at_ms: s.updatedAtMs,
          history_len: s.history.length,
        })),
      };
    }
    if (method === "snapshot" && params?.action === "session") {
      const s = this.sessions.get(params.id);
      return {
        id: params.id,
        created_at_ms: s?.createdAtMs || Date.now(),
        updated_at_ms: s?.updatedAtMs || Date.now(),
        history: s?.history || [],
      };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      return {
        trunk_revision: this.trunkRevision,
        tasks: this.tasks,
        files: this.files,
      };
    }
    if (method === "snapshot" && params?.action === "fossil.definition") {
      return {
        workspace_id: "ws-acme",
        trunk_revision: this.trunkRevision,
        model_data: { basis: { definition_hash: "d".repeat(64) } },
      };
    }
    if (method === "workspace" && params?.action === "read") {
      return {
        data: {
          path: params.path,
          sha256: "b".repeat(64),
          bytes: 18,
          offset: 0,
          next_offset: null,
          encoding: "utf8",
          content: `FOSSIL:${params.path}`,
        },
      };
    }
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") return { workers: [] };
    if (method === "cancel") {
      this.cancelCalls.push(params);
      return { cancelled: true };
    }
    if (method === "prompt") {
      this.promptCalls.push({ params, options });
      const sessionId = params.session || `sess-${++this.counter}`;
      const now = Date.now();
      let rec = this.sessions.get(sessionId);
      if (!rec) {
        rec = {
          id: sessionId,
          title: params.text,
          createdAtMs: now,
          updatedAtMs: now,
          history: [],
        };
        this.sessions.set(sessionId, rec);
      }
      const replyText = `Assistant response for: ${params.text}`;
      rec.updatedAtMs = now;
      rec.history.push({
        user: { text: params.text },
        assistant: replyText,
      });
      const turnId = options.id || `turn-${this.counter}`;
      this.emit("event", {
        turn: turnId,
        cursor: 1,
        data: { type: "session", session_id: sessionId },
      });
      if (!this.holdTurn) {
        this.emit("event", {
          turn: turnId,
          cursor: 2,
          data: { type: "text_delta", text: replyText },
        });
        const usagePayload =
          typeof this.emitUsage === "function"
            ? this.emitUsage(params, options)
            : this.emitUsage;
        this.emit("event", {
          turn: turnId,
          cursor: 3,
          data: {
            type: "turn_end",
            exit_code: 0,
            ...(usagePayload ? { usage: usagePayload } : {}),
          },
        });
      }
      return { accepted: true };
    }
    return {};
  }

  async close() {
    this.offline = true;
  }
}

async function bootstrapWorkspaceClient(app, host = null) {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const resolvedHost = host || `127.0.0.1:${port}`;
  const origin = host ? `https://${resolvedHost}` : `http://${resolvedHost}`;
  const shell = await rawHttpRequest(port, {
    path: "/",
    headers: {
      host: resolvedHost,
      ...(host ? { "x-forwarded-proto": "https" } : {}),
    },
  });
  assert.equal(shell.status, 200);
  const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
    ";",
  )[0];
  const csrf = JSON.parse(
    shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
  ).csrf;
  const clientId = "33333333-3333-4333-8333-333333333333";

  const bridge = async (
    { method = "GET", url, body = null },
    extraHeaders = {},
  ) => {
    const res = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host: resolvedHost,
        origin,
        cookie: cookiePair,
        "x-omos-csrf": csrf,
        "x-omos-client": clientId,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({
        method,
        url,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      }),
    });
    let json = null;
    if (
      res.text &&
      String(res.headers["content-type"] || "").includes("application/json")
    ) {
      json = JSON.parse(res.text);
    }
    return {
      status: res.status,
      headers: res.headers,
      text: res.text,
      json,
    };
  };

  const get = async (reqPath, extraHeaders = {}) => {
    const res = await rawHttpRequest(port, {
      method: "GET",
      path: reqPath,
      headers: {
        host: resolvedHost,
        cookie: cookiePair,
        "x-omos-client": clientId,
        ...extraHeaders,
      },
    });
    let json = null;
    if (
      res.text &&
      String(res.headers["content-type"] || "").includes("application/json")
    ) {
      json = JSON.parse(res.text);
    }
    return {
      status: res.status,
      headers: res.headers,
      text: res.text,
      json,
    };
  };

  return { port, bridge, get };
}

test("1. P0 Instant Offboarding Push Invalidation: notifies AUTH_REVOKE_WEBHOOK_URL (and default TELEGRAM_AUTH_URL fallback), pauses company check-ins, cancels active sessions, and survives unreachable auth server", async () => {
  const dir = makeTempDir();
  const webhookCalls = [];
  const mockFetch = async (url, init = {}) => {
    webhookCalls.push({
      url: String(url),
      method: init.method,
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (String(url).includes("unreachable")) {
      throw new Error("ECONNREFUSED");
    }
    return { ok: true, status: 200, body: { cancel: async () => {} } };
  };

  const native = new MockNativeClient({ holdTurn: true });
  const gw = await createGateway({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    controlPlaneStateDir: path.join(dir, "cp"),
    repoDir: path.join(dir, "repos"),
    token: "gw-prod-secret",
    env: {
      ...process.env,
      HOME: dir,
      OMOS_GATEWAY_TOKEN: "gw-prod-secret",
      AUTH_REVOKE_WEBHOOK_URL: "http://auth-proxy.internal:8090/internal/actor-revoked",
    },
    createClient: () => native,
    fetchImpl: mockFetch,
  });

  try {
    await gw.actors.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });

    // Create one company check-in and one private local check-in for Steve
    const companyCheckin = gw.checkins.createCheckin({
      actorId: "alex-chen",
      title: "Daily Pipeline Sync",
      message: "Check enterprise deals",
      inMinutes: 30,
    });
    gw.checkins.ascendCheckin(companyCheckin.id, {
      actorId: "alex-chen",
      teamRole: "sales",
    });
    const localCheckin = gw.checkins.createCheckin({
      actorId: "alex-chen",
      title: "Personal Dentist Reminder",
      message: "Private personal note",
      inMinutes: 60,
    });

    // Start a live running session turn for Steve (held open by holdTurn=true)
    const liveTurn = await gw.sessions.prompt({
      text: "Draft Acme renewal proposal",
      owner: "client-steve",
      actorId: "alex-chen",
    });
    assert.equal(liveTurn.status, "running");

    // Revoke Steve!
    const revoked = await gw.actors.revokeActor("alex-chen", {
      reason: "terminated_immediately",
    });
    assert.equal(revoked.revoked, true);

    // 1. Auth revoke webhook received POST { actorId, grantEpoch, reason } with Bearer OMOS_GATEWAY_TOKEN
    assert.equal(webhookCalls.length, 1);
    assert.equal(
      webhookCalls[0].url,
      "http://auth-proxy.internal:8090/internal/actor-revoked",
    );
    assert.equal(webhookCalls[0].method, "POST");
    assert.equal(webhookCalls[0].headers.authorization, "Bearer gw-prod-secret");
    assert.deepEqual(webhookCalls[0].body, {
      actorId: "alex-chen",
      grantEpoch: revoked.actor.grantEpoch,
      reason: "terminated_immediately",
    });

    // 2. Company check-in is paused cleanly; private local check-in remains untouched
    const afterCompany = gw.checkins.getCheckin(companyCheckin.id, {
      actorId: "alex-chen",
    });
    assert.equal(afterCompany.status, "paused");
    const afterLocal = gw.checkins.getCheckin(localCheckin.id, {
      actorId: "alex-chen",
    });
    assert.equal(afterLocal.status, "active");

    // 3. Pending/active session turn for Steve was immediately cancelled
    assert.equal(liveTurn.cancelled, true);
    assert.equal(liveTurn.status, "failed");
    assert.ok(native.cancelCalls.length >= 1);
  } finally {
    await gw.close();
  }

  // Verify default URL http://telegram-bot:8090/internal/actor-revoked when only TELEGRAM_AUTH_URL is set,
  // AND unreachable auth server NEVER fails revocation!
  const fallbackCalls = [];
  const gw2 = await createGateway({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project2"),
    controlPlaneStateDir: path.join(dir, "cp2"),
    repoDir: path.join(dir, "repos2"),
    token: "gw-token-2",
    env: {
      ...process.env,
      HOME: dir,
      TELEGRAM_AUTH_URL: "https://auth.acme.uk",
    },
    createClient: () => new MockNativeClient(),
    fetchImpl: async (url, init = {}) => {
      fallbackCalls.push({ url: String(url), headers: init.headers });
      throw new Error("ECONNREFUSED");
    },
  });
  try {
    await gw2.actors.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });
    const res = await gw2.actors.revokeActor("isabel", { reason: "offboarded" });
    assert.equal(res.revoked, true);
    assert.equal(fallbackCalls.length, 1);
    assert.equal(
      fallbackCalls[0].url,
      "http://telegram-bot:8090/internal/actor-revoked",
    );
    assert.equal(fallbackCalls[0].headers.authorization, "Bearer gw-token-2");
  } finally {
    await gw2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("2. P0 Per-Actor /api/work Isolation & Separate workCache Keys: Steve never sees Isabel's cached tasks, conversationIds, or private deliverables", async () => {
  const dir = makeTempDir();
  const native = new MockNativeClient({
    files: [
      "documents/steve-brief.md",
      "documents/isabel-deal.md",
      "documents/owner-board.md",
      "documents/shared/company-policy.md",
      "artifacts/shared/handbook.pdf",
      "artifacts/isabel-private.csv",
    ],
    tasks: [],
  });

  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: dir,
      OMOS_WORK_CACHE_MS: "60000", // Long TTL to prove workCache keys are strictly per-actor!
    },
    createClient: () => native,
  });

  try {
    const { bridge } = await bootstrapWorkspaceClient(app);
    const steveHeaders = {
      "x-omos-actor-id": "alex-chen",
      "x-omos-actor-name": "Alex Chen",
      "x-omos-actor-role": "member",
    };
    const isabelHeaders = {
      "x-omos-actor-id": "isabel",
      "x-omos-actor-name": "Isabel Chen",
      "x-omos-actor-role": "member",
    };

    // Create Steve's, Isabel's, and Owner's conversations
    await bridge(
      { method: "POST", url: "/api/chat", body: { text: "Steve brief" } },
      steveHeaders,
    );
    await bridge(
      { method: "POST", url: "/api/chat", body: { text: "Isabel deal" } },
      isabelHeaders,
    );
    await bridge({
      method: "POST",
      url: "/api/chat",
      body: { text: "Owner board" },
    });

    const steveConvoId = (
      await bridge({ url: "/api/conversations" }, steveHeaders)
    ).json.conversations[0].id;
    const isabelConvoId = (
      await bridge({ url: "/api/conversations" }, isabelHeaders)
    ).json.conversations[0].id;
    const allOwnerConvos = (await bridge({ url: "/api/conversations" })).json
      .conversations;
    const ownerConvoId = allOwnerConvos.find(
      (c) => c.id !== steveConvoId && c.id !== isabelConvoId,
    ).id;

    // Populate Fossil tasks linked to each session + one shared company task
    native.tasks = [
      {
        id: "task-steve",
        state: "accepted",
        session: sha(steveConvoId),
        created_at_ms: Date.now(),
        definition: { objective: "Prepare Steve client brief", version: 1 },
        documents: ["documents/steve-brief.md"],
      },
      {
        id: "task-isabel",
        state: "accepted",
        session: sha(isabelConvoId),
        created_at_ms: Date.now(),
        definition: { objective: "Confidential Isabel HR contract", version: 1 },
        documents: ["documents/isabel-deal.md"],
        artifacts: ["artifacts/isabel-private.csv"],
      },
      {
        id: "task-owner",
        state: "accepted",
        session: sha(ownerConvoId),
        created_at_ms: Date.now(),
        definition: { objective: "Owner fundraising deck", version: 1 },
        documents: ["documents/owner-board.md"],
      },
      {
        id: "task-company",
        state: "accepted",
        visibility: "company",
        session: sha(ownerConvoId),
        created_at_ms: Date.now(),
        definition: { objective: "Company compliance checklist", version: 1 },
        documents: ["documents/shared/company-policy.md"],
      },
    ];

    // Warm Isabel's workCache first!
    const isabelWorkRes = await bridge({ url: "/api/work" }, isabelHeaders);
    assert.equal(isabelWorkRes.status, 200);
    assert.match(String(isabelWorkRes.headers.vary || ""), /x-omos-actor-id/i);
    const isabelTasks = isabelWorkRes.json.nodes
      .filter((n) => n.kind === "work")
      .map((n) => n.id);
    const isabelArtifacts = isabelWorkRes.json.nodes
      .filter((n) => n.kind === "artifact")
      .map((n) => n.content.path);

    assert.deepEqual(isabelTasks.sort(), ["task-company", "task-isabel"]);
    assert.ok(isabelArtifacts.includes("documents/isabel-deal.md"));
    assert.ok(isabelArtifacts.includes("artifacts/isabel-private.csv"));
    assert.ok(isabelArtifacts.includes("documents/shared/company-policy.md"));
    assert.ok(isabelArtifacts.includes("artifacts/shared/handbook.pdf"));
    assert.ok(!isabelArtifacts.includes("documents/steve-brief.md"));
    assert.ok(!isabelArtifacts.includes("documents/owner-board.md"));

    // Immediately query /api/work as Steve (while Isabel's 60s cache is HOT!)
    const steveWorkRes = await bridge({ url: "/api/work" }, steveHeaders);
    assert.equal(steveWorkRes.status, 200);
    assert.notEqual(steveWorkRes.headers.etag, isabelWorkRes.headers.etag);
    const steveWorkNodes = steveWorkRes.json.nodes.filter(
      (n) => n.kind === "work",
    );
    const steveTasks = steveWorkNodes.map((n) => n.id);
    const steveArtifacts = steveWorkRes.json.nodes
      .filter((n) => n.kind === "artifact")
      .map((n) => n.content.path);

    assert.deepEqual(steveTasks.sort(), ["task-company", "task-steve"]);
    assert.equal(
      steveWorkNodes.find((n) => n.id === "task-steve").content.conversationId,
      steveConvoId,
    );
    // Steve NEVER sees Isabel's conversationId or task or private files!
    assert.ok(!JSON.stringify(steveWorkRes.json).includes(isabelConvoId));
    assert.ok(!JSON.stringify(steveWorkRes.json).includes("Confidential Isabel"));
    assert.ok(steveArtifacts.includes("documents/steve-brief.md"));
    assert.ok(steveArtifacts.includes("documents/shared/company-policy.md"));
    assert.ok(steveArtifacts.includes("artifacts/shared/handbook.pdf"));
    assert.ok(!steveArtifacts.includes("documents/isabel-deal.md"));
    assert.ok(!steveArtifacts.includes("artifacts/isabel-private.csv"));
    assert.ok(!steveArtifacts.includes("documents/owner-board.md"));

    // Unscoped owner preserves 100% existing behavior (sees all tasks & deliverables)
    const ownerWorkRes = await bridge({ url: "/api/work" });
    assert.equal(ownerWorkRes.status, 200);
    const ownerTasks = ownerWorkRes.json.nodes
      .filter((n) => n.kind === "work")
      .map((n) => n.id);
    assert.deepEqual(ownerTasks.sort(), [
      "task-company",
      "task-isabel",
      "task-owner",
      "task-steve",
    ]);
    const ownerArtifacts = ownerWorkRes.json.nodes
      .filter((n) => n.kind === "artifact")
      .map((n) => n.content.path);
    assert.equal(ownerArtifacts.length, 6);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. P0 Per-Actor /api/native/context Isolation & Personal Memory Saving: Steve never sees Owner or Isabel's private memory", async () => {
  const dir = makeTempDir();
  const native = new MockNativeClient({
    files: [
      "memory/owner-secrets.md",
      "memory/sync-manifest.json",
      "skills/acme-contracts/SKILL.md",
      "skills/acme-contracts/templates.md",
    ],
  });

  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    install: false,
    env: { ...process.env, HOME: dir },
    createClient: () => native,
  });

  try {
    const { bridge } = await bootstrapWorkspaceClient(app);
    const steveHeaders = {
      "x-omos-actor-id": "alex-chen",
      "x-omos-actor-name": "Alex Chen",
      "x-omos-actor-role": "member",
    };
    const isabelHeaders = {
      "x-omos-actor-id": "isabel",
      "x-omos-actor-name": "Isabel Chen",
      "x-omos-actor-role": "member",
    };

    // Initially, scoped employees see ZERO owner Fossil memory, ONLY shared company skills!
    const steveCtx0 = await bridge({ url: "/api/native/context" }, steveHeaders);
    assert.equal(steveCtx0.status, 200);
    assert.deepEqual(steveCtx0.json.memory, []);
    assert.equal(steveCtx0.json.skills.length, 1);
    assert.equal(steveCtx0.json.skills[0].name, "acme-contracts");

    // Isabel saves personal onboarding preferences into her private memory
    const isabelSave = await bridge(
      {
        method: "POST",
        url: "/api/native/context/memory",
        body: {
          filename: "preferences.md",
          content: "Role: Legal Ops Lead\nTone: Formal UK English",
        },
      },
      isabelHeaders,
    );
    assert.equal(isabelSave.status, 200);
    assert.equal(isabelSave.json.ok, true);
    assert.equal(isabelSave.json.path, "memory/preferences.md");

    // Steve saves his own personal instructions
    const steveSave = await bridge(
      {
        method: "POST",
        url: "/api/native/context/memory",
        body: {
          filename: "instructions.md",
          content: "Role: Sales Engineer\nTone: Crisp and direct",
        },
      },
      steveHeaders,
    );
    assert.equal(steveSave.status, 200);
    assert.equal(steveSave.json.path, "memory/instructions.md");

    // Isabel sees ONLY her own personal memory + shared company skills
    const isabelCtx = await bridge({ url: "/api/native/context" }, isabelHeaders);
    assert.deepEqual(isabelCtx.json.memory, [
      { path: "memory/preferences.md", technical: false, scope: "personal" },
    ]);
    assert.equal(isabelCtx.json.skills.length, 1);

    // Steve sees ONLY his own personal memory + shared company skills
    const steveCtx = await bridge({ url: "/api/native/context" }, steveHeaders);
    assert.deepEqual(steveCtx.json.memory, [
      { path: "memory/instructions.md", technical: false, scope: "personal" },
    ]);

    // Steve can read his own personal memory via /api/native/content
    const steveReadOwn = await bridge(
      { url: "/api/native/content?path=memory/instructions.md" },
      steveHeaders,
    );
    assert.equal(steveReadOwn.status, 200);
    assert.match(steveReadOwn.json.content, /Sales Engineer/);

    // Steve CANNOT read Isabel's personal memory OR Owner's Fossil memory!
    const steveReadIsabel = await bridge(
      { url: "/api/native/content?path=memory/preferences.md" },
      steveHeaders,
    );
    assert.equal(steveReadIsabel.status, 404);

    const steveReadOwner = await bridge(
      { url: "/api/native/content?path=memory/owner-secrets.md" },
      steveHeaders,
    );
    assert.equal(steveReadOwner.status, 404);

    // Path traversal is rejected cleanly with 400
    const traversal = await bridge(
      {
        method: "POST",
        url: "/api/native/context/memory",
        body: {
          filename: "../isabel/memory/hijack.md",
          content: "evil",
        },
      },
      steveHeaders,
    );
    assert.equal(traversal.status, 400);

    // Unscoped owner still sees Fossil memory unchanged
    const ownerCtx = await bridge({ url: "/api/native/context" });
    assert.deepEqual(ownerCtx.json.memory, [
      { path: "memory/owner-secrets.md", technical: false },
      { path: "memory/sync-manifest.json", technical: true },
    ]);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. P1 WorkspaceBrowser dedicated probe -> auto-provision -> graceful local fallback vs strict non-fallback mode", async () => {
  // Start a mock shared-local browser server (this.origin) that also handles WebSocket upgrades
  const localDesktop = http.createServer((req, res) =>
    res.writeHead(200).end("shared-local-vnc"),
  );
  localDesktop.on("upgrade", (req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n",
    );
    socket.end();
  });
  await new Promise((resolve) =>
    localDesktop.listen(0, "127.0.0.1", resolve),
  );
  const localPort = localDesktop.address().port;

  // Start a mock dedicated actor browser server
  const dedicatedDesktop = http.createServer((req, res) =>
    res.writeHead(200).end("dedicated-vnc"),
  );
  await new Promise((resolve) =>
    dedicatedDesktop.listen(0, "127.0.0.1", resolve),
  );
  const dedicatedPort = dedicatedDesktop.address().port;

  try {
    // Case A: Dedicated container reachable -> isolation="dedicated", dedicated=true
    const browserA = new WorkspaceBrowser({
      origin: `http://127.0.0.1:${localPort}`,
      allowInternal: true,
      actorOriginTemplate: `http://127.0.0.1:${dedicatedPort}`,
      env: {},
    });
    const statusA = await browserA.status({ actorId: "alex-chen" });
    assert.equal(statusA.available, true);
    assert.equal(statusA.dedicated, true);
    assert.equal(statusA.fallback, false);
    assert.equal(statusA.isolation, "dedicated");

    // Case B: Dedicated initially unreachable -> calls POST OMOS_BROWSER_PROVISIONER_URL/provision -> retry succeeds!
    let provisioned = false;
    const provisionCalls = [];
    const browserB = new WorkspaceBrowser({
      origin: `http://127.0.0.1:${localPort}`,
      allowInternal: true,
      actorOriginTemplate: "http://neo-{actorId}:6080",
      env: {
        OMOS_BROWSER_PROVISIONER_URL: "http://provisioner.internal:9000",
        OMOS_GATEWAY_TOKEN: "prov-secret",
      },
      fetchImpl: async (url, init = {}) => {
        const str = String(url);
        if (str === "http://provisioner.internal:9000/provision") {
          provisionCalls.push({
            method: init.method,
            headers: init.headers,
            body: JSON.parse(init.body),
          });
          provisioned = true;
          return { ok: true, status: 200, body: { cancel: async () => {} } };
        }
        if (str.startsWith("http://neo-isabel:6080/")) {
          if (!provisioned) throw new Error("ECONNREFUSED");
          return { ok: true, status: 200, body: { cancel: async () => {} } };
        }
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });
    const statusB = await browserB.status({ actorId: "isabel" });
    assert.equal(provisionCalls.length, 1);
    assert.equal(provisionCalls[0].method, "POST");
    assert.equal(provisionCalls[0].headers.authorization, "Bearer prov-secret");
    assert.deepEqual(provisionCalls[0].body, { actorId: "isabel" });
    assert.equal(statusB.available, true);
    assert.equal(statusB.dedicated, true);
    assert.equal(statusB.isolation, "dedicated");

    // Case C: Dedicated unreachable + local default reachable + fallback allowed -> graceful shared-local fallback (HTTP + WS!)
    const browserC = new WorkspaceBrowser({
      origin: `http://127.0.0.1:${localPort}`,
      allowInternal: true,
      actorOriginTemplate: "http://127.0.0.1:1", // unreachable port
      env: {}, // OMOS_BROWSER_ALLOW_LOCAL_FALLBACK not "0" -> allowed
      probeTimeoutMs: 500,
    });
    const statusC = await browserC.status({ actorId: "alex-chen" });
    assert.equal(statusC.available, true);
    assert.equal(statusC.fallback, true);
    assert.equal(statusC.isolation, "shared-local");
    assert.equal(
      statusC.message,
      "Connected to workspace browser (shared local mode).",
    );

    // Verify WebSocket upgrade actually proxies to the local fallback desktop!
    const wsServer = http.createServer();
    wsServer.on("upgrade", (req, socket, head) => {
      browserC.upgrade(req, socket, head, { actorId: "alex-chen" });
    });
    await new Promise((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
    const wsPort = wsServer.address().port;
    try {
      const wsUpgradeResp = await new Promise((resolve, reject) => {
        const sock = net.connect(wsPort, "127.0.0.1", () => {
          sock.write(
            "GET /api/browser/desktop/websockify HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${wsPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\n\r\n",
          );
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (data.includes("\r\n\r\n")) {
            sock.destroy();
            resolve(data);
          }
        });
        sock.on("error", reject);
      });
      assert.match(wsUpgradeResp, /^HTTP\/1\.1 101 Switching Protocols/);
    } finally {
      browserC.close();
      wsServer.closeAllConnections?.();
      await new Promise((resolve) => wsServer.close(resolve));
    }

    // Case D: Strict multi-tenant mode (OMOS_BROWSER_ALLOW_LOCAL_FALLBACK === "0") -> NEVER falls back!
    const browserD = new WorkspaceBrowser({
      origin: `http://127.0.0.1:${localPort}`,
      allowInternal: true,
      actorOriginTemplate: "http://127.0.0.1:1",
      env: { OMOS_BROWSER_ALLOW_LOCAL_FALLBACK: "0" },
      probeTimeoutMs: 500,
    });
    const statusD = await browserD.status({ actorId: "alex-chen" });
    assert.equal(statusD.available, false);
    assert.equal(statusD.reason, "dedicated_browser_not_provisioned");
    assert.equal(
      statusD.message,
      "Your dedicated browser container is not started yet. Ask your admin to wake it in Fleet & Surfaces.",
    );

    // Strict mode WebSocket upgrade also refuses fallback with 503!
    const strictWsServer = http.createServer();
    strictWsServer.on("upgrade", (req, socket, head) => {
      browserD.upgrade(req, socket, head, { actorId: "alex-chen" });
    });
    await new Promise((resolve) =>
      strictWsServer.listen(0, "127.0.0.1", resolve),
    );
    const strictWsPort = strictWsServer.address().port;
    try {
      const strictResp = await new Promise((resolve, reject) => {
        const sock = net.connect(strictWsPort, "127.0.0.1", () => {
          sock.write(
            "GET /api/browser/desktop/websockify HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${strictWsPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\n\r\n",
          );
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (data.includes("\r\n\r\n")) {
            sock.destroy();
            resolve(data);
          }
        });
        sock.on("error", reject);
      });
      assert.match(strictResp, /^HTTP\/1\.1 503 Service Unavailable/);
    } finally {
      browserD.close();
      strictWsServer.closeAllConnections?.();
      await new Promise((resolve) => strictWsServer.close(resolve));
    }
  } finally {
    localDesktop.closeAllConnections?.();
    dedicatedDesktop.closeAllConnections?.();
    await new Promise((resolve) => localDesktop.close(resolve));
    await new Promise((resolve) => dedicatedDesktop.close(resolve));
  }
});

test("5. P1 Real AI Spend Metering & Hard 429 Spend/Token Cap Enforcement in SessionService + AiGateway", async () => {
  const dir = makeTempDir();
  const native = new MockNativeClient({
    emitUsage: (params) => {
      if (params.text.includes("EXPLICIT_USAGE")) {
        return {
          input_tokens: 10_000,
          output_tokens: 2_000,
          model: "claude-sonnet-4",
        };
      }
      // Otherwise omit usage so fallback char/4 estimation is exercised!
      return null;
    },
  });

  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    install: false,
    token: "gw-spend-secret",
    env: { ...process.env, HOME: dir },
    createClient: () => native,
  });

  try {
    // Mint Alice with $0.05 monthly USD cap, and Bob with 50-token cap
    await app.gateway.actors.mintActor({
      actorId: "alice",
      name: "Alice Lawyer",
      email: "alice@acme.test",
      role: "senior_counsel",
      fleetRole: "member",
      spendQuotaUsd: 0.05,
    });
    await app.gateway.actors.mintActor({
      actorId: "bob",
      name: "Bob Intern",
      email: "bob@acme.test",
      role: "intern",
      fleetRole: "member",
      tokenBudget: 50,
    });

    const { port, bridge } = await bootstrapWorkspaceClient(app);

    // 1. Alice runs a turn with explicit native usage:
    //    10,000 input * $3/1M ($0.03) + 2,000 output * $15/1M ($0.03) = $0.06 > $0.05 cap!
    const aliceRes1 = await bridge(
      {
        method: "POST",
        url: "/api/chat",
        body: { text: "EXPLICIT_USAGE analyze NDA" },
      },
      {
        "x-omos-actor-id": "alice",
        "x-omos-actor-name": "Alice Lawyer",
        "x-omos-actor-role": "member",
      },
    );
    assert.equal(aliceRes1.status, 200);

    // Verify AI Spend ledger immediately shows Alice's REAL tokens & REAL USD!
    const usageRes1 = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/ai-gateway/usage",
      headers: { authorization: "Bearer gw-spend-secret" },
    });
    assert.equal(usageRes1.status, 200);
    const usage1 = JSON.parse(usageRes1.text);
    assert.equal(usage1.byActor.alice.promptTokens, 10_000);
    assert.equal(usage1.byActor.alice.completionTokens, 2_000);
    assert.equal(usage1.byActor.alice.totalTokens, 12_000);
    assert.equal(usage1.byActor.alice.totalUsd, 0.06);
    assert.equal(usage1.byActor.alice.role, "senior_counsel");
    assert.equal(usage1.byProvider.anthropic.totalUsd, 0.06);

    // 2. Alice's next prompt MUST be hard-blocked with 429 BEFORE calling native!
    const callsBeforeBlocked = native.promptCalls.length;
    const aliceBlocked = await bridge(
      {
        method: "POST",
        url: "/api/chat",
        body: { text: "One more request after cap" },
      },
      {
        "x-omos-actor-id": "alice",
        "x-omos-actor-name": "Alice Lawyer",
        "x-omos-actor-role": "member",
      },
    );
    assert.equal(aliceBlocked.status, 429);
    assert.equal(
      aliceBlocked.json.error,
      "Monthly AI spend quota reached. Contact your workspace admin to increase your cap.",
    );
    assert.equal(native.promptCalls.length, callsBeforeBlocked);

    // 3. Bob runs a turn WITHOUT native usage counts -> conservative Math.ceil(chars/4) fallback!
    const bobPromptText = "A".repeat(120); // 30 input tokens + >= 36 output tokens > 50 tokenBudget
    const bobRes1 = await bridge(
      {
        method: "POST",
        url: "/api/chat",
        body: { text: bobPromptText },
      },
      {
        "x-omos-actor-id": "bob",
        "x-omos-actor-name": "Bob Intern",
        "x-omos-actor-role": "member",
      },
    );
    assert.equal(bobRes1.status, 200);

    const bobUsage = app.gateway.aiGateway.getActorMonthlyUsage("bob");
    assert.ok(bobUsage.totalTokens >= 50, `Expected >= 50 tokens, got ${bobUsage.totalTokens}`);
    assert.ok(bobUsage.totalUsd > 0);

    // 4. Bob's next prompt is hard-blocked with 429 due to tokenBudget!
    const bobBlocked = await bridge(
      {
        method: "POST",
        url: "/api/chat",
        body: { text: "Another prompt for Bob" },
      },
      {
        "x-omos-actor-id": "bob",
        "x-omos-actor-name": "Bob Intern",
        "x-omos-actor-role": "member",
      },
    );
    assert.equal(bobBlocked.status, 429);
    assert.match(bobBlocked.json.error, /Monthly AI spend quota reached/);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6. P2 Configurable assistantName defaults to 'OmniSeed' and honors OMOS_ASSISTANT_NAME in bootstrap and /api/session", async () => {
  const dir = makeTempDir();
  try {
    // Default (unset env -> "OmniSeed")
    const envDefault = { ...process.env, HOME: dir };
    delete envDefault.OMOS_ASSISTANT_NAME;
    const appDefault = await createApplication({
      binary: "/nonexistent/fx",
      project: path.join(dir, "proj-default"),
      cacheRoot: path.join(dir, "cache-default"),
      repoDir: path.join(dir, "repos-default"),
      install: false,
      env: envDefault,
      createClient: () => new MockNativeClient(),
    });
    // Ensure a minimal artifacts.current so /api/host/projection serves 200
    appDefault.artifacts.current = {
      workspace: "ws-default",
      script: "",
      css: "",
      projection: { routes: [] },
    };
    appDefault.artifacts.saved = appDefault.artifacts.current;

    try {
      const { bridge, get } = await bootstrapWorkspaceClient(appDefault);
      const proj = await get("/api/host/projection");
      assert.equal(proj.status, 200);
      assert.equal(proj.json.bootstrap.assistantName, "OmniSeed");
      assert.equal(proj.json.bootstrap.session.assistantName, "OmniSeed");

      const sess = await bridge({ url: "/api/session" });
      assert.equal(sess.status, 200);
      assert.equal(sess.json.assistantName, "OmniSeed");
    } finally {
      await appDefault.close();
    }

    // Configured (OMOS_ASSISTANT_NAME = "Acme Assistant")
    const appCustom = await createApplication({
      binary: "/nonexistent/fx",
      project: path.join(dir, "proj-custom"),
      cacheRoot: path.join(dir, "cache-custom"),
      repoDir: path.join(dir, "repos-custom"),
      install: false,
      env: {
        ...process.env,
        HOME: dir,
        OMOS_ASSISTANT_NAME: "Acme Assistant",
      },
      createClient: () => new MockNativeClient(),
    });
    appCustom.artifacts.current = {
      workspace: "ws-acme",
      script: "",
      css: "",
      projection: { routes: [] },
    };
    appCustom.artifacts.saved = appCustom.artifacts.current;

    try {
      const { bridge, get } = await bootstrapWorkspaceClient(appCustom);
      const proj = await get("/api/host/projection");
      assert.equal(proj.status, 200);
      assert.equal(proj.json.bootstrap.assistantName, "Acme Assistant");
      assert.equal(
        proj.json.bootstrap.session.assistantName,
        "Acme Assistant",
      );

      const sess = await bridge({ url: "/api/session" });
      assert.equal(sess.status, 200);
      assert.equal(sess.json.assistantName, "Acme Assistant");
    } finally {
      await appCustom.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
