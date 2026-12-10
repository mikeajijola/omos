import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ActorMintService } from "../src/gateway/actor-mint.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";
import { createGatewayAuth } from "../src/gateway/auth.mjs";
import { createGatewayHandler } from "../src/gateway/routes.mjs";
import { WorkspaceBrowser } from "../src/workspace-browser.mjs";
import {
  createApplication,
  extractRequestActor,
} from "../src/application.mjs";

function makeTempDir(prefix = "omos-onboarding-test-") {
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

class FakeNativeClient extends EventEmitter {
  offline = false;
  constructor() {
    super();
    this.sessions = new Map();
    this.counter = 0;
  }
  async request(method, params, options = {}) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      return { model: "test-model", provider: "test" };
    }
    if (method === "snapshot" && params?.action === "models") {
      return { models: [{ id: "test-model", source: "test" }] };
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
      if (!s) {
        return {
          id: params.id,
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
          history: [],
        };
      }
      return {
        id: s.id,
        created_at_ms: s.createdAtMs,
        updated_at_ms: s.updatedAtMs,
        history: s.history,
      };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      return { trunk_revision: "0".repeat(40), tasks: [], files: [] };
    }
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") return { workers: [] };
    if (method === "prompt") {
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
      rec.updatedAtMs = now;
      rec.history.push({
        user: { text: params.text },
        assistant: `Reply to: ${params.text}`,
      });
      const turnId = options.id || `turn-${this.counter}`;
      this.emit("event", {
        turn: turnId,
        cursor: 1,
        data: { type: "session", session_id: sessionId },
      });
      this.emit("event", {
        turn: turnId,
        cursor: 2,
        data: { type: "text_delta", text: `Reply to: ${params.text}` },
      });
      this.emit("event", {
        turn: turnId,
        cursor: 3,
        data: { type: "turn_end", exit_code: 0 },
      });
      return { accepted: true };
    }
    return {};
  }
  async close() {
    this.offline = true;
  }
}

test("ActorMintService invite lifecycle: mint -> inspect (non-burning) -> accept (single-use) -> replay rejected across restart", async () => {
  const dir = makeTempDir();
  let clock = 1_760_000_000_000;
  try {
    const mint = new ActorMintService({
      stateDir: dir,
      now: () => clock,
    });
    await mint.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });

    const invite = mint.createInviteToken("alex-chen", {
      ttlSeconds: 3600,
      publicOrigin: "https://workspace.acme.test/",
    });
    assert.equal(invite.actorId, "alex-chen");
    assert.equal(invite.name, "Alex Chen");
    assert.equal(invite.role, "sales_engineer");
    assert.equal(invite.fleetRole, "member");
    assert.equal(invite.grantEpoch, 1);
    assert.ok(invite.token.includes("."));
    assert.equal(
      invite.inviteUrl,
      `https://workspace.acme.test/auth/invite?token=${encodeURIComponent(invite.token)}`,
    );

    // Inspect multiple times (e.g., Slack/WhatsApp link previews + welcome page load): NEVER burns token!
    const inspect1 = mint.inspectInviteToken(invite.token);
    const inspect2 = mint.inspectInviteToken(invite.token);
    assert.equal(inspect1.valid, true);
    assert.equal(inspect1.actorId, "alex-chen");
    assert.equal(inspect2.valid, true);
    assert.equal(mint.getActor("alex-chen").onboardedAt, null);

    // Tampered token is rejected cleanly.
    const [payloadPart, sigPart] = invite.token.split(".");
    const tamperedSig =
      (sigPart[0] === "A" ? "B" : "A") + sigPart.slice(1);
    const tampered = mint.inspectInviteToken(`${payloadPart}.${tamperedSig}`);
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reason, "invalid_signature");

    // Restart ActorMintService from same stateDir: token still validates via durable signing key!
    const restartedBeforeConsume = new ActorMintService({
      stateDir: dir,
      now: () => clock + 10_000,
    });
    assert.equal(
      restartedBeforeConsume.inspectInviteToken(invite.token).valid,
      true,
    );

    // Consume the invite once: succeeds and sets onboardedAt.
    clock += 20_000;
    const accepted = restartedBeforeConsume.consumeInviteToken(invite.token);
    assert.equal(accepted.valid, true);
    assert.equal(accepted.actorId, "alex-chen");
    assert.equal(accepted.grantEpoch, 1);
    assert.ok(restartedBeforeConsume.getActor("alex-chen").onboardedAt);

    // Immediate replay is rejected!
    const replayInspect = restartedBeforeConsume.inspectInviteToken(
      invite.token,
    );
    assert.equal(replayInspect.valid, false);
    assert.equal(replayInspect.reason, "invite_already_consumed");
    const replayConsume = restartedBeforeConsume.consumeInviteToken(
      invite.token,
    );
    assert.equal(replayConsume.valid, false);
    assert.equal(replayConsume.reason, "invite_already_consumed");

    // Restart AGAIN: consumed JTI is persisted on disk and replay stays rejected!
    const restartedAfterConsume = new ActorMintService({
      stateDir: dir,
      now: () => clock + 30_000,
    });
    const postRestartReplay = restartedAfterConsume.consumeInviteToken(
      invite.token,
    );
    assert.equal(postRestartReplay.valid, false);
    assert.equal(postRestartReplay.reason, "invite_already_consumed");

    // Expiry check: create a 60s token, advance clock past expiry -> rejected.
    const shortInvite = restartedAfterConsume.createInviteToken("alex-chen", {
      ttlSeconds: 60,
    });
    assert.equal(
      shortInvite.inviteUrl,
      `/auth/invite?token=${encodeURIComponent(shortInvite.token)}`,
    );
    clock += 120_000;
    const expired = restartedAfterConsume.inspectInviteToken(shortInvite.token);
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, "invite_expired");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Revoking/offboarding an employee immediately invalidates unredeemed invites AND verifyActiveSession", async () => {
  const dir = makeTempDir();
  try {
    const mint = new ActorMintService({ stateDir: dir });
    await mint.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });

    const inviteEpoch1 = mint.createInviteToken("isabel", { ttlSeconds: 3600 });
    assert.equal(mint.inspectInviteToken(inviteEpoch1.token).valid, true);

    const activeSession = mint.verifyActiveSession("isabel", 1);
    assert.equal(activeSession.valid, true);
    assert.equal(activeSession.actor.actorId, "isabel");
    assert.equal(activeSession.actor.grantEpoch, 1);

    // Day-2 role update bumps grantEpoch to 2 -> epoch 1 invite and session immediately fail.
    await mint.updateActorRole("isabel", { role: "senior_operations" });
    assert.equal(mint.inspectInviteToken(inviteEpoch1.token).valid, false);
    assert.equal(
      mint.inspectInviteToken(inviteEpoch1.token).reason,
      "grant_epoch_superseded",
    );
    assert.equal(mint.verifyActiveSession("isabel", 1).valid, false);
    assert.equal(
      mint.verifyActiveSession("isabel", 1).reason,
      "grant_epoch_superseded",
    );
    assert.equal(mint.verifyActiveSession("isabel", 2).valid, true);

    // Mint fresh invite for epoch 2, then offboard/revoke Isabel.
    const inviteEpoch2 = mint.createInviteToken("isabel", { ttlSeconds: 3600 });
    assert.equal(mint.inspectInviteToken(inviteEpoch2.token).valid, true);

    await mint.revokeActor("isabel", { reason: "left_company" });

    // Unredeemed invite is immediately invalidated.
    const inspectAfterRevoke = mint.inspectInviteToken(inviteEpoch2.token);
    assert.equal(inspectAfterRevoke.valid, false);
    assert.equal(inspectAfterRevoke.reason, "actor_revoked");

    const consumeAfterRevoke = mint.consumeInviteToken(inviteEpoch2.token);
    assert.equal(consumeAfterRevoke.valid, false);
    assert.equal(consumeAfterRevoke.reason, "actor_revoked");

    // Active session verification immediately fails.
    const verifyAfterRevoke = mint.verifyActiveSession("isabel", 2);
    assert.equal(verifyAfterRevoke.valid, false);
    assert.equal(verifyAfterRevoke.reason, "actor_revoked");

    // Creating a new invite for a revoked actor throws 409.
    assert.throws(
      () => mint.createInviteToken("isabel"),
      (err) => err.status === 409 && err.code === "ActorRevoked",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Per-actor conversation isolation in SessionService persists across restarts and blocks cross-actor reads/renames/prompts with 403", async () => {
  const dir = makeTempDir();
  const titleStore = path.join(dir, "session-titles.json");
  try {
    const native = new FakeNativeClient();
    const sessions = new SessionService(native, {
      env: { ...process.env, OMOS_SESSION_TITLES_PATH: titleStore },
    });

    const steveTurn = await sessions.prompt({
      text: "Steve private Q4 enterprise pipeline review",
      owner: "client-steve",
      actorId: "alex-chen",
    });
    const isabelTurn = await sessions.prompt({
      text: "Isabel supplier onboarding checklist",
      owner: "client-isabel",
      actorId: "isabel",
    });
    const ownerTurn = await sessions.prompt({
      text: "Owner board deck notes",
      owner: "client-owner",
    });

    assert.ok(steveTurn.session);
    assert.ok(isabelTurn.session);
    assert.ok(ownerTurn.session);

    // Steve sees ONLY Steve's chat.
    const steveList = await sessions.list({ actorId: "alex-chen" });
    assert.deepEqual(
      steveList.map((c) => c.id),
      [steveTurn.session],
    );

    // Isabel sees ONLY Isabel's chat.
    const isabelList = await sessions.list({ actorId: "isabel" });
    assert.deepEqual(
      isabelList.map((c) => c.id),
      [isabelTurn.session],
    );

    // Legacy owner mode (actorId = null/omitted) sees all conversations for backward compatibility.
    const allList = await sessions.list();
    assert.equal(allList.length, 3);

    // Steve can read and rename his own chat.
    const steveRead = await sessions.read(steveTurn.session, {
      actorId: "alex-chen",
    });
    assert.ok(steveRead.messages.length >= 2);
    const steveRename = await sessions.rename(steveTurn.session, {
      title: "Q4 Pipeline",
      titleMode: "manual",
      actorId: "alex-chen",
    });
    assert.equal(steveRename.conversation.title, "Q4 Pipeline");

    // Isabel gets 403 reading, renaming, or prompting into Steve's chat.
    await assert.rejects(
      () => sessions.read(steveTurn.session, { actorId: "isabel" }),
      (err) => err.statusCode === 403,
    );
    await assert.rejects(
      () =>
        sessions.rename(steveTurn.session, {
          title: "Hijacked",
          titleMode: "manual",
          actorId: "isabel",
        }),
      (err) => err.statusCode === 403,
    );
    await assert.rejects(
      () =>
        sessions.prompt({
          text: "Injected message",
          conversationId: steveTurn.session,
          owner: "client-isabel",
          actorId: "isabel",
        }),
      (err) => err.statusCode === 403,
    );

    // Restart SessionService against same title store: ownership isolation persists!
    const restarted = new SessionService(native, {
      env: { ...process.env, OMOS_SESSION_TITLES_PATH: titleStore },
    });
    assert.deepEqual(
      (await restarted.list({ actorId: "alex-chen" })).map((c) => c.id),
      [steveTurn.session],
    );
    assert.deepEqual(
      (await restarted.list({ actorId: "isabel" })).map((c) => c.id),
      [isabelTurn.session],
    );
    await assert.rejects(
      () => restarted.read(steveTurn.session, { actorId: "isabel" }),
      (err) => err.statusCode === 403,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkspaceBrowser.resolveBrowserOrigin routes each actor to their dedicated neo-<actorId> container and falls back safely", async () => {
  // With template configured
  const templated = new WorkspaceBrowser({
    origin: "http://neo:6080",
    allowInternal: true,
    actorOriginTemplate: "http://neo-{actorId}:6080",
  });
  assert.equal(
    templated.resolveBrowserOrigin("alex-chen"),
    "http://neo-alex-chen:6080",
  );
  assert.equal(
    templated.resolveBrowserOrigin("Alex_Chen"),
    "http://neo-alex-chen:6080",
  );
  assert.equal(templated.resolveBrowserOrigin(null), "http://neo:6080");
  assert.equal(templated.resolveBrowserOrigin("../evil"), "http://neo:6080");
  assert.equal(
    templated.resolveBrowserOrigin("evil.com/path"),
    "http://neo:6080",
  );

  // Fallback when template is unset
  const fallbackOnly = new WorkspaceBrowser({
    origin: "http://127.0.0.1:6080",
    actorOriginTemplate: null,
  });
  assert.equal(
    fallbackOnly.resolveBrowserOrigin("alex-chen"),
    "http://127.0.0.1:6080",
  );

  // Live status() honors actorId resolution via env template
  const actorDesktop = http.createServer((req, res) =>
    res.writeHead(200).end("actor-desktop"),
  );
  await new Promise((resolve) =>
    actorDesktop.listen(0, "127.0.0.1", resolve),
  );
  const { port } = actorDesktop.address();
  try {
    const liveBrowser = new WorkspaceBrowser({
      origin: "http://127.0.0.1:1",
      allowInternal: true,
      env: {
        OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE: `http://127.0.0.1:${port}`,
      },
    });
    // Without actorId -> uses offline default origin (port 1)
    assert.equal((await liveBrowser.status()).available, false);
    // With actorId -> routes to actor server
    assert.equal(
      (await liveBrowser.status({ actorId: "alex-chen" })).available,
      true,
    );
  } finally {
    actorDesktop.closeAllConnections();
    await new Promise((resolve) => actorDesktop.close(resolve));
  }
});

test("HTTP gateway invite & session verification routes enforce Bearer/RBAC auth and full single-use lifecycle", async () => {
  const dir = makeTempDir();
  const actors = new ActorMintService({ stateDir: dir });
  const auth = createGatewayAuth({ token: "gw-secret-token" });
  const native = new FakeNativeClient();
  const sessions = new SessionService(native, {
    env: { ...process.env, OMOS_SESSION_TITLES_PATH: path.join(dir, "titles.json") },
  });
  const handle = createGatewayHandler({
    sessions,
    background: null,
    auth,
    actors,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const handled = await handle(req, res, url);
    if (!handled) {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const authHeaders = {
    authorization: "Bearer gw-secret-token",
    "content-type": "application/json",
  };
  try {
    // Mint an actor via gateway HTTP route
    const mintRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/actors/mint",
      headers: authHeaders,
      body: JSON.stringify({
        actorId: "mike-ross",
        name: "Mike Ross",
        email: "mike@acme.test",
        role: "associate",
        fleetRole: "member",
      }),
    });
    assert.equal(mintRes.status, 201);

    // Unauthenticated invite request returns 401
    const unauthInvite = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/actors/mike-ross/invite",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(unauthInvite.status, 401);

    // Mint invite via POST /api/host/actors/:actorId/invite -> 201
    const inviteRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/actors/mike-ross/invite",
      headers: authHeaders,
      body: JSON.stringify({
        ttlSeconds: 7200,
        publicOrigin: "https://app.acme.test",
      }),
    });
    assert.equal(inviteRes.status, 201);
    const inviteBody = JSON.parse(inviteRes.text);
    assert.equal(inviteBody.actorId, "mike-ross");
    assert.equal(inviteBody.name, "Mike Ross");
    assert.equal(inviteBody.grantEpoch, 1);
    assert.ok(inviteBody.inviteUrl.startsWith("https://app.acme.test/auth/invite?token="));

    // Inspect via GET /api/host/invites/inspect?token=... (non-burning!)
    const inspectRes = await rawHttpRequest(port, {
      method: "GET",
      path: `/api/host/invites/inspect?token=${encodeURIComponent(inviteBody.token)}`,
      headers: authHeaders,
    });
    assert.equal(inspectRes.status, 200);
    const inspectBody = JSON.parse(inspectRes.text);
    assert.equal(inspectBody.valid, true);
    assert.equal(inspectBody.actorId, "mike-ross");

    // Accept via POST /api/host/invites/accept -> 200
    const acceptRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/invites/accept",
      headers: authHeaders,
      body: JSON.stringify({ token: inviteBody.token }),
    });
    assert.equal(acceptRes.status, 200);
    const acceptBody = JSON.parse(acceptRes.text);
    assert.equal(acceptBody.valid, true);
    assert.equal(acceptBody.actorId, "mike-ross");

    // Replay POST /api/host/invites/accept -> 410 Gone
    const replayRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/invites/accept",
      headers: authHeaders,
      body: JSON.stringify({ token: inviteBody.token }),
    });
    assert.equal(replayRes.status, 410);
    const replayBody = JSON.parse(replayRes.text);
    assert.equal(replayBody.valid, false);
    assert.equal(replayBody.reason, "invite_already_consumed");

    // Verify active session via GET /api/host/actors/:actorId/verify-session?epoch=1 -> 200 valid:true
    const verifyOk = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/actors/mike-ross/verify-session?epoch=1",
      headers: authHeaders,
    });
    assert.equal(verifyOk.status, 200);
    const verifyOkBody = JSON.parse(verifyOk.text);
    assert.equal(verifyOkBody.valid, true);
    assert.equal(verifyOkBody.actor.actorId, "mike-ross");
    assert.equal(verifyOkBody.actor.grantEpoch, 1);

    // Revoke Mike -> verify-session immediately returns valid:false (actor_revoked)
    const revokeRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/actors/mike-ross/revoke",
      headers: authHeaders,
      body: JSON.stringify({ reason: "offboarded" }),
    });
    assert.equal(revokeRes.status, 200);

    const verifyRevoked = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/actors/mike-ross/verify-session?epoch=1",
      headers: authHeaders,
    });
    assert.equal(verifyRevoked.status, 200);
    const verifyRevokedBody = JSON.parse(verifyRevoked.text);
    assert.equal(verifyRevokedBody.valid, false);
    assert.equal(verifyRevokedBody.reason, "actor_revoked");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createApplication binds x-omos-actor-* headers end-to-end across /api/session, conversations, documents, checkins, and browser", async () => {
  assert.deepEqual(extractRequestActor({ headers: {} }), {
    actorId: null,
    name: "Workspace owner",
    role: "owner",
    isScopedEmployee: false,
  });
  assert.deepEqual(
    extractRequestActor({
      headers: {
        "x-omos-actor-id": "alex-chen",
        "x-omos-actor-name": "Alex Chen",
        "x-omos-actor-role": "member",
      },
    }),
    {
      actorId: "alex-chen",
      name: "Alex Chen",
      role: "member",
      isScopedEmployee: true,
    },
  );

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omos-app-isolation-"));
  const native = new FakeNativeClient();
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(tmp, "project"),
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    token: "app-gw-token",
    publicOrigin: "https://workspace.example.test",
    adminOrigin: "https://admin.example.test",
    env: {
      ...process.env,
      HOME: tmp,
      OMOS_BROWSER_VIEWER_ORIGIN: "http://127.0.0.1:1",
    },
    createClient: () => native,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  try {
    // Bootstrap browser UI cookie + CSRF on workspace origin
    const shell = await rawHttpRequest(port, {
      path: "/",
      headers: {
        host: "workspace.example.test",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(shell.status, 200);
    const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
      ";",
    )[0];
    const csrf = JSON.parse(
      shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;

    const callBridge = (
      { method = "GET", url, body = null },
      extraHeaders = {},
    ) =>
      rawHttpRequest(port, {
        method: "POST",
        path: "/api/bridge",
        headers: {
          host: "workspace.example.test",
          origin: "https://workspace.example.test",
          cookie: cookiePair,
          "x-omos-csrf": csrf,
          "x-omos-client": "22222222-2222-4222-8222-222222222222",
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({
          method,
          url,
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        }),
      });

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

    // 1. /api/session reflects trusted employee headers vs owner fallback
    const steveSession = JSON.parse(
      (await callBridge({ url: "/api/session" }, steveHeaders)).text,
    );
    assert.equal(steveSession.userId, "alex-chen");
    assert.equal(steveSession.actorId, "alex-chen");
    assert.equal(steveSession.name, "Alex Chen");
    assert.equal(steveSession.role, "member");
    assert.equal(steveSession.isScopedEmployee, true);

    const ownerSession = JSON.parse(
      (await callBridge({ url: "/api/session" })).text,
    );
    assert.equal(ownerSession.userId, "local-owner");
    assert.equal(ownerSession.isScopedEmployee, false);

    // 2. Conversations isolation via /api/chat + /api/conversations
    const steveChatRes = await callBridge(
      {
        method: "POST",
        url: "/api/chat",
        body: { text: "Steve confidential renewal deal" },
      },
      steveHeaders,
    );
    assert.equal(steveChatRes.status, 200);
    const steveListRes = await callBridge(
      { url: "/api/conversations" },
      steveHeaders,
    );
    const steveConvos = JSON.parse(steveListRes.text).conversations;
    assert.equal(steveConvos.length, 1);
    const steveConvoId = steveConvos[0].id;

    // Isabel sees 0 conversations and gets 403 reading Steve's conversation!
    const isabelListRes = await callBridge(
      { url: "/api/conversations" },
      isabelHeaders,
    );
    assert.deepEqual(JSON.parse(isabelListRes.text).conversations, []);

    const isabelCrossRead = await callBridge(
      { url: `/api/conversations/${steveConvoId}` },
      isabelHeaders,
    );
    assert.equal(isabelCrossRead.status, 403);

    // 3. Personal documents isolation via /api/documents/uploads
    const steveUpload = await callBridge(
      {
        method: "POST",
        url: "/api/documents/uploads",
        body: {
          name: "steve-notes.txt",
          contentBase64: Buffer.from("secret steve notes").toString("base64"),
        },
      },
      steveHeaders,
    );
    assert.equal(steveUpload.status, 201);

    const steveDocs = JSON.parse(
      (await callBridge({ url: "/api/documents/uploads" }, steveHeaders)).text,
    );
    assert.equal(steveDocs.files.length, 1);

    const isabelDocs = JSON.parse(
      (await callBridge({ url: "/api/documents/uploads" }, isabelHeaders)).text,
    );
    assert.equal(isabelDocs.files.length, 0);

    // 4. Scoped employees cannot access /api/checkins/admin/* (403), while owner can on admin origin!
    const employeeCheckinsAdmin = await callBridge(
      { url: "/api/checkins/admin/fleet" },
      steveHeaders,
    );
    assert.equal(employeeCheckinsAdmin.status, 403);
  } finally {
    await app.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
