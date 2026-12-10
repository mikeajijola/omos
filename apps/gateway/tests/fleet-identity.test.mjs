import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  IdentityRouter,
  FLEET_ROLES,
  APP_TICKET_SCOPE,
  canPerform,
  parseWildcardAppHost,
  issueAppTicket,
  verifyAppTicket,
  buildAppRedirectUrl,
} from "../src/gateway/identity-router.mjs";
import { ActorMintService } from "../src/gateway/actor-mint.mjs";
import { K8sSandboxDispatcher } from "../src/gateway/sandbox-dispatcher.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";
import { BackgroundService } from "../src/gateway/background-service.mjs";
import { createGatewayAuth, adapterPrincipal } from "../src/gateway/auth.mjs";
import { createGatewayHandler } from "../src/gateway/routes.mjs";
import { createGateway } from "../src/gateway/index.mjs";

function makeTempDir(prefix = "omos-fleet-id-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class FakeNative extends EventEmitter {
  async request(method) {
    if (method === "initialize") return { capabilities: [] };
    return {};
  }
  async close() {}
}

test("Coder-grade RBAC matrix enforces role separation and strict owner workspace privacy lockout", () => {
  assert.deepEqual(FLEET_ROLES, [
    "owner",
    "org_admin",
    "user_admin",
    "auditor",
    "member",
  ]);

  // admin.users.manage: owner, org_admin, user_admin
  assert.equal(canPerform("owner", "admin.users.manage"), true);
  assert.equal(canPerform("org_admin", "admin.users.manage"), true);
  assert.equal(canPerform("user_admin", "admin.users.manage"), true);
  assert.equal(canPerform("auditor", "admin.users.manage"), false);
  assert.equal(canPerform("member", "admin.users.manage"), false);

  // admin.roles.assign: owner, org_admin
  assert.equal(canPerform("owner", "admin.roles.assign"), true);
  assert.equal(canPerform("org_admin", "admin.roles.assign"), true);
  assert.equal(canPerform("user_admin", "admin.roles.assign"), false);
  assert.equal(canPerform("auditor", "admin.roles.assign"), false);
  assert.equal(canPerform("member", "admin.roles.assign"), false);

  // admin.sandboxes.manage: owner, org_admin
  assert.equal(canPerform("owner", "admin.sandboxes.manage"), true);
  assert.equal(canPerform("org_admin", "admin.sandboxes.manage"), true);
  assert.equal(canPerform("user_admin", "admin.sandboxes.manage"), false);
  assert.equal(canPerform("auditor", "admin.sandboxes.manage"), false);
  assert.equal(canPerform("member", "admin.sandboxes.manage"), false);

  // admin.audit.read: owner, org_admin, auditor
  assert.equal(canPerform("owner", "admin.audit.read"), true);
  assert.equal(canPerform("org_admin", "admin.audit.read"), true);
  assert.equal(canPerform("auditor", "admin.audit.read"), true);
  assert.equal(canPerform("user_admin", "admin.audit.read"), false);
  assert.equal(canPerform("member", "admin.audit.read"), false);

  // admin.company_truth.approve: owner, org_admin
  assert.equal(canPerform("owner", "admin.company_truth.approve"), true);
  assert.equal(canPerform("org_admin", "admin.company_truth.approve"), true);
  assert.equal(canPerform("user_admin", "admin.company_truth.approve"), false);
  assert.equal(canPerform("auditor", "admin.company_truth.approve"), false);
  assert.equal(canPerform("member", "admin.company_truth.approve"), false);

  // workspace.access with default disableOwnerWorkspaceAccess=true:
  // Even owner & org_admin CANNOT access Alice's personal workspace!
  assert.equal(
    canPerform("owner", "workspace.access", {
      callerActorId: "boss",
      targetActorId: "alice",
    }),
    false,
  );
  assert.equal(
    canPerform("org_admin", "workspace.access", {
      callerActorId: "ops-admin",
      targetActorId: "alice",
    }),
    false,
  );
  assert.equal(
    canPerform("member", "workspace.access", {
      callerActorId: "bob",
      targetActorId: "alice",
    }),
    false,
  );

  // Alice CAN access her own personal workspace!
  assert.equal(
    canPerform("member", "workspace.access", {
      callerActorId: "alice",
      targetActorId: "alice",
    }),
    true,
  );
  // Owner CAN access their own personal workspace!
  assert.equal(
    canPerform("owner", "workspace.access", {
      callerActorId: "boss",
      targetActorId: "boss",
    }),
    true,
  );

  // Only when disableOwnerWorkspaceAccess is explicitly false can owner/org_admin access another workspace
  assert.equal(
    canPerform("owner", "workspace.access", {
      callerActorId: "boss",
      targetActorId: "alice",
      disableOwnerWorkspaceAccess: false,
    }),
    true,
  );
  assert.equal(
    canPerform("org_admin", "workspace.access", {
      callerActorId: "ops-admin",
      targetActorId: "alice",
      disableOwnerWorkspaceAccess: false,
    }),
    true,
  );
  assert.equal(
    canPerform("auditor", "workspace.access", {
      callerActorId: "auditor-1",
      targetActorId: "alice",
      disableOwnerWorkspaceAccess: false,
    }),
    false,
  );

  // Unknown roles & unknown actions always denied
  assert.equal(canPerform("superadmin", "admin.users.manage"), false);
  assert.equal(canPerform("owner", "unknown.action"), false);
});

test("parseWildcardAppHost & buildAppRedirectUrl enforce wildcard isolation and open-redirect defense", () => {
  const secret = "test-hmac-secret-32-bytes-minimum!";

  // Valid dot-wildcard hosts
  assert.deepEqual(
    parseWildcardAppHost("alice.apps.example.com", "*.apps.example.com"),
    {
      host: "alice.apps.example.com",
      app: "workspace",
      actorId: "alice",
      label: "alice",
      pattern: "*.apps.example.com",
      mode: "dot",
    },
  );
  assert.deepEqual(
    parseWildcardAppHost("browser--alice.apps.example.com", "*.apps.example.com"),
    {
      host: "browser--alice.apps.example.com",
      app: "browser",
      actorId: "alice",
      label: "browser--alice",
      pattern: "*.apps.example.com",
      mode: "dot",
    },
  );
  assert.deepEqual(
    parseWildcardAppHost("VAULT--alice-smith.apps.example.com:443", "*.apps.example.com"),
    {
      host: "vault--alice-smith.apps.example.com",
      app: "vault",
      actorId: "alice-smith",
      label: "vault--alice-smith",
      pattern: "*.apps.example.com",
      mode: "dot",
    },
  );

  // Valid dash-wildcard hosts
  assert.deepEqual(
    parseWildcardAppHost("alice-apps.example.com", "*-apps.example.com"),
    {
      host: "alice-apps.example.com",
      app: "workspace",
      actorId: "alice",
      label: "alice",
      pattern: "*-apps.example.com",
      mode: "dash",
    },
  );
  assert.deepEqual(
    parseWildcardAppHost("browser--alice-apps.example.com", "*-apps.example.com"),
    {
      host: "browser--alice-apps.example.com",
      app: "browser",
      actorId: "alice",
      label: "browser--alice",
      pattern: "*-apps.example.com",
      mode: "dash",
    },
  );

  // Rejected arbitrary hosts, traversal, multi-level subdomains, malformed labels
  const badHosts = [
    "evil.com",
    "omos.example.com",
    "apps.example.com",
    "alice.apps.example.com.evil.com",
    "nested.alice.apps.example.com",
    "..alice.apps.example.com",
    "-alice.apps.example.com",
    "alice-.apps.example.com",
    "a--b--c.apps.example.com",
    "--alice.apps.example.com",
    "browser--.apps.example.com",
    "alice@apps.example.com",
    "alice.apps.example.com/../../admin",
    `${"a".repeat(64)}.apps.example.com`,
    "",
  ];
  for (const bad of badHosts) {
    assert.equal(
      parseWildcardAppHost(bad, "*.apps.example.com"),
      null,
      `expected "${bad}" to be rejected`,
    );
  }
  assert.equal(parseWildcardAppHost("alice.apps.example.com", "apps.example.com"), null);
  assert.equal(parseWildcardAppHost("alice.apps.example.com", "*.*.example.com"), null);

  // buildAppRedirectUrl succeeds for Alice targeting her own app subdomain
  const redirect = buildAppRedirectUrl({
    redirectUri: "https://browser--alice.apps.example.com/session?tab=1",
    callerActorId: "alice",
    callerRole: "member",
    grantEpoch: 1,
    wildcardPattern: "*.apps.example.com",
    primaryOrigin: "https://omos.example.com",
    disableOwnerWorkspaceAccess: true,
    secret,
  });
  assert.equal(redirect.actorId, "alice");
  assert.equal(redirect.app, "browser");
  assert.equal(redirect.host, "browser--alice.apps.example.com");
  const outUrl = new URL(redirect.redirectUrl);
  assert.equal(outUrl.origin, "https://browser--alice.apps.example.com");
  assert.equal(outUrl.pathname, "/session");
  assert.equal(outUrl.searchParams.get("tab"), "1");
  assert.equal(outUrl.searchParams.get("omos_app_ticket"), redirect.ticket);

  // Rejects evil.com (400)
  assert.throws(
    () =>
      buildAppRedirectUrl({
        redirectUri: "https://evil.com/steal",
        callerActorId: "alice",
        callerRole: "member",
        wildcardPattern: "*.apps.example.com",
        primaryOrigin: "https://omos.example.com",
        secret,
      }),
    (err) => err.status === 400 && err.code === "InvalidAppHost",
  );

  // Rejects primary Control Plane origin (400)
  assert.throws(
    () =>
      buildAppRedirectUrl({
        redirectUri: "https://omos.example.com/admin",
        callerActorId: "alice",
        callerRole: "member",
        wildcardPattern: "*.apps.example.com",
        primaryOrigin: "https://omos.example.com",
        secret,
      }),
    (err) => err.status === 400 && err.code === "PrimaryOriginDisallowed",
  );

  // Rejects Alice trying to open Bob's subdomain (403)
  assert.throws(
    () =>
      buildAppRedirectUrl({
        redirectUri: "https://bob.apps.example.com/",
        callerActorId: "alice",
        callerRole: "member",
        wildcardPattern: "*.apps.example.com",
        primaryOrigin: "https://omos.example.com",
        disableOwnerWorkspaceAccess: true,
        secret,
      }),
    (err) => err.status === 403 && err.code === "WorkspaceAccessForbidden",
  );

  // Rejects owner trying to open Alice's subdomain under default privacy lockout (403)
  assert.throws(
    () =>
      buildAppRedirectUrl({
        redirectUri: "https://alice.apps.example.com/",
        callerActorId: "boss",
        callerRole: "owner",
        wildcardPattern: "*.apps.example.com",
        primaryOrigin: "https://omos.example.com",
        disableOwnerWorkspaceAccess: true,
        secret,
      }),
    (err) => err.status === 403 && err.code === "WorkspaceAccessForbidden",
  );
});

test("App ticket verification enforces exact host binding, TTL, tamper checks, and instant revocation", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_750_000_000_000;
    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "local",
      stateDir: dir,
      now: () => clock,
    });
    const actors = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
      now: () => clock,
    });
    const router = new IdentityRouter({
      stateDir: dir,
      actors,
      wildcardPattern: "*.apps.example.com",
      primaryOrigin: "https://omos.example.com",
      now: () => clock,
    });

    await actors.mintActor({
      actorId: "alice",
      name: "Alice",
      email: "alice@example.com",
      role: "engineer",
      fleetRole: "member",
    });

    const ticket = router.issueAppTicket({
      actorId: "alice",
      app: "workspace",
      host: "alice.apps.example.com",
      grantEpoch: 1,
      ttlMs: 15 * 60_000,
    });

    // Valid on exact host
    const ok = router.verifyAppTicket(ticket, {
      expectedHost: "alice.apps.example.com",
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.scope, APP_TICKET_SCOPE);
    assert.equal(ok.actorId, "alice");
    assert.equal(ok.host, "alice.apps.example.com");

    // Fails on wrong host (cross-subdomain isolation!)
    const wrongHost = router.verifyAppTicket(ticket, {
      expectedHost: "bob.apps.example.com",
    });
    assert.equal(wrongHost.valid, false);
    assert.equal(wrongHost.reason, "host_mismatch");

    const wrongAppSubdomain = router.verifyAppTicket(ticket, {
      expectedHost: "browser--alice.apps.example.com",
    });
    assert.equal(wrongAppSubdomain.valid, false);
    assert.equal(wrongAppSubdomain.reason, "host_mismatch");

    // Fails if tampered
    const tamperedTicket = ticket.slice(0, -4) + "AAAA";
    const tampered = router.verifyAppTicket(tamperedTicket, {
      expectedHost: "alice.apps.example.com",
    });
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reason, "invalid_signature");

    // Fails immediately after 1-click revokeActor("alice")!
    await actors.revokeActor("alice", { reason: "departed" });
    const afterRevoke = router.verifyAppTicket(ticket, {
      expectedHost: "alice.apps.example.com",
    });
    assert.equal(afterRevoke.valid, false);
    assert.equal(afterRevoke.reason, "actor_revoked");

    // Standalone expiry check with custom secret & clock
    const secret = "standalone-secret-key";
    const shortTicket = issueAppTicket({
      actorId: "bob",
      host: "bob.apps.example.com",
      grantEpoch: 1,
      ttlMs: 60_000,
      secret,
      now: () => clock,
    });
    assert.equal(
      verifyAppTicket(shortTicket, {
        expectedHost: "bob.apps.example.com",
        secret,
        now: () => clock + 30_000,
      }).valid,
      true,
    );
    const expired = verifyAppTicket(shortTicket, {
      expectedHost: "bob.apps.example.com",
      secret,
      now: () => clock + 60_001,
    });
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, "ticket_expired");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Activity detection bumps deadline only on active sources and detects idle & dormant actors", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_750_000_000_000;
    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "local",
      stateDir: dir,
      now: () => clock,
    });
    const actors = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
      now: () => clock,
    });

    const minted = await actors.mintActor({
      actorId: "alice",
      name: "Alice",
      role: "architect",
      fleetRole: "member",
      schedule: {
        autostopMinutes: 15,
        autostartCron: "0 9 * * 1-5",
        timezone: "Europe/London",
        dormancyDays: 30,
      },
    });
    assert.equal(minted.actor.schedule.autostopMinutes, 15);
    assert.equal(minted.actor.schedule.autostartCron, "0 9 * * 1-5");
    assert.equal(minted.actor.schedule.timezone, "Europe/London");
    assert.equal(minted.actor.schedule.dormancyDays, 30);

    const initialActivityAt = minted.actor.lastActivityAt;
    const initialDeadline = minted.actor.autostopDeadlineAt;

    // 10 minutes later: passive admin_view does NOT bump activity or deadline!
    clock += 10 * 60_000;
    const passive = actors.recordActivity("alice", { source: "admin_view" });
    assert.equal(passive.bumped, false);
    assert.equal(passive.lastActivityAt, initialActivityAt);
    assert.equal(passive.autostopDeadlineAt, initialDeadline);

    // 2 minutes later (12 min total): active agent_working DOES bump activity!
    clock += 2 * 60_000;
    const bump1 = actors.recordActivity("alice", { source: "agent_working" });
    assert.equal(bump1.bumped, true);
    assert.equal(bump1.lastActivityAt, new Date(clock).toISOString());
    assert.equal(
      bump1.autostopDeadlineAt,
      new Date(clock + 15 * 60_000).toISOString(),
    );

    // 10 minutes after bump1: NOT idle yet (deadline is 15 min)
    clock += 10 * 60_000;
    assert.equal(actors.findIdleActors().length, 0);

    // Active web bump extends deadline another 15 minutes
    const bump2 = actors.recordActivity("alice", { source: "web" });
    assert.equal(bump2.bumped, true);

    // 16 minutes after bump2: Alice IS detected as idle!
    clock += 16 * 60_000;
    const idleList = actors.findIdleActors();
    assert.equal(idleList.length, 1);
    assert.equal(idleList[0].actorId, "alice");
    assert.ok(idleList[0].idleMinutes >= 16);
    assert.equal(actors.findDormantActors().length, 0);

    // 31 days after bump2: Alice is ALSO detected as dormant!
    clock += 31 * 86_400_000;
    const dormantList = actors.findDormantActors();
    assert.equal(dormantList.length, 1);
    assert.equal(dormantList[0].actorId, "alice");
    assert.ok(dormantList[0].inactiveDays >= 31);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP fleet endpoints: channels, schedule, activity, idle, auth-redirect, verify-ticket, and unified cross-channel offboarding", async () => {
  const dir = makeTempDir();
  let clock = 1_760_000_000_000;
  const revokeEvents = [];
  const webhookCalls = [];

  const mockFetch = async (url, init = {}) => {
    webhookCalls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(init.body || "{}"),
    });
    return { ok: true, status: 200 };
  };

  const native = new FakeNative();
  const background = new BackgroundService(native);
  const sessions = new SessionService(native, { background });
  const auth = createGatewayAuth({ token: "cp-secret-token" });
  const sandboxes = new K8sSandboxDispatcher({
    runnerMode: "local",
    stateDir: dir,
    now: () => clock,
  });
  const actors = new ActorMintService({
    stateDir: dir,
    sandboxDispatcher: sandboxes,
    now: () => clock,
    onRevoke: (evt) => {
      revokeEvents.push(evt);
    },
    offboardWebhookUrl: "https://hooks.internal.example/offboard",
    fetchImpl: mockFetch,
  });
  const identityRouter = new IdentityRouter({
    stateDir: dir,
    actors,
    wildcardPattern: "*.apps.example.com",
    primaryOrigin: "https://omos.example.com",
    disableOwnerWorkspaceAccess: true,
    now: () => clock,
  });
  const handle = createGatewayHandler({
    sessions,
    background,
    auth,
    sandboxes,
    actors,
    identityRouter,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await handle(req, res, url)) return;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = {
    authorization: "Bearer cp-secret-token",
    "content-type": "application/json",
  };

  try {
    // 1. Mint Alice (member) and Boss (owner)
    const mintAliceRes = await fetch(`${baseUrl}/api/host/actors/mint`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        actorId: "alice",
        name: "Alice",
        email: "alice@acme.io",
        role: "Senior Architect",
        fleetRole: "member",
        capabilities: ["repo.read"],
      }),
    });
    assert.equal(mintAliceRes.status, 201);
    const aliceMinted = await mintAliceRes.json();
    assert.equal(aliceMinted.actor.fleetRole, "member");

    const mintBossRes = await fetch(`${baseUrl}/api/host/actors/mint`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        actorId: "boss",
        name: "Boss Owner",
        email: "boss@acme.io",
        role: "CEO",
        fleetRole: "owner",
        capabilities: ["*"],
      }),
    });
    assert.equal(mintBossRes.status, 201);

    // 2. Bind Telegram & Slack channels to Alice
    const bindRes = await fetch(`${baseUrl}/api/host/actors/alice/channels`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        telegramId: "5647393301",
        slackId: "U998877",
      }),
    });
    assert.equal(bindRes.status, 200);
    const bindBody = await bindRes.json();
    assert.equal(bindBody.channels.telegramId, "5647393301");
    assert.equal(bindBody.channels.slackId, "U998877");
    assert.equal(bindBody.channels.email, "alice@acme.io");

    // Duplicate active channel binding on Boss is rejected with 409
    const dupBindRes = await fetch(`${baseUrl}/api/host/actors/boss/channels`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ telegramId: "5647393301" }),
    });
    assert.equal(dupBindRes.status, 409);

    // 3. Lookup by channel resolves Alice as active
    const lookupRes = await fetch(
      `${baseUrl}/api/host/actors/by-channel/telegram/5647393301`,
      { headers: adminHeaders },
    );
    assert.equal(lookupRes.status, 200);
    const lookupBody = await lookupRes.json();
    assert.equal(lookupBody.found, true);
    assert.equal(lookupBody.active, true);
    assert.equal(lookupBody.status, "active");
    assert.equal(lookupBody.actorId, "alice");
    assert.equal(lookupBody.actor.actorId, "alice");

    // 4. PATCH schedule + POST activity + GET /api/host/fleet/idle
    const schedRes = await fetch(`${baseUrl}/api/host/actors/alice/schedule`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({
        autostopMinutes: 10,
        autostartCron: "30 8 * * 1-5",
        timezone: "UTC",
        dormancyDays: 14,
      }),
    });
    assert.equal(schedRes.status, 200);
    const schedBody = await schedRes.json();
    assert.equal(schedBody.schedule.autostopMinutes, 10);
    assert.equal(schedBody.schedule.autostartCron, "30 8 * * 1-5");

    // Passive view does not bump
    clock += 5 * 60_000;
    const passiveRes = await fetch(`${baseUrl}/api/host/actors/alice/activity`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ source: "admin_view" }),
    });
    assert.equal(passiveRes.status, 200);
    assert.equal((await passiveRes.json()).bumped, false);

    // Active dm heartbeat bumps deadline
    const activeRes = await fetch(`${baseUrl}/api/host/actors/alice/activity`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ source: "dm" }),
    });
    assert.equal(activeRes.status, 200);
    assert.equal((await activeRes.json()).bumped, true);

    // Advance 11 min -> Alice is idle on GET /api/host/fleet/idle
    clock += 11 * 60_000;
    const idleRes = await fetch(`${baseUrl}/api/host/fleet/idle`, {
      headers: adminHeaders,
    });
    assert.equal(idleRes.status, 200);
    const idleBody = await idleRes.json();
    assert.ok(idleBody.idle.some((a) => a.actorId === "alice"));
    assert.equal(idleBody.dormant.length, 0);

    // 5. Coder-style /api/host/apps/auth-redirect:
    // Alice can open https://alice.apps.example.com/
    const aliceRedirectRes = await fetch(
      `${baseUrl}/api/host/apps/auth-redirect?redirect_uri=${encodeURIComponent(
        "https://alice.apps.example.com/chat",
      )}&caller_actor_id=alice`,
      {
        headers: adminHeaders,
        redirect: "manual",
      },
    );
    assert.equal(aliceRedirectRes.status, 302);
    const locationHeader = aliceRedirectRes.headers.get("location");
    assert.ok(locationHeader);
    const redirectTarget = new URL(locationHeader);
    assert.equal(redirectTarget.origin, "https://alice.apps.example.com");
    assert.equal(redirectTarget.pathname, "/chat");
    const appTicket = redirectTarget.searchParams.get("omos_app_ticket");
    assert.ok(appTicket && appTicket.startsWith("omos_at1."));

    // App ticket CANNOT be used as a gateway bearer token on /api/host/actors!
    const ticketAsBearer = await fetch(`${baseUrl}/api/host/actors`, {
      headers: { authorization: `Bearer ${appTicket}` },
    });
    assert.equal(ticketAsBearer.status, 401);

    // Owner (boss) is BLOCKED (403) from opening Alice's personal workspace!
    const ownerSnoopingRes = await fetch(
      `${baseUrl}/api/host/apps/auth-redirect?redirect_uri=${encodeURIComponent(
        "https://alice.apps.example.com/",
      )}&caller_actor_id=boss`,
      {
        headers: adminHeaders,
        redirect: "manual",
      },
    );
    assert.equal(ownerSnoopingRes.status, 403);

    // Primary Control Plane origin is REJECTED (400)
    const primaryOriginRes = await fetch(
      `${baseUrl}/api/host/apps/auth-redirect?redirect_uri=${encodeURIComponent(
        "https://omos.example.com/admin",
      )}&caller_actor_id=alice`,
      {
        headers: adminHeaders,
        redirect: "manual",
      },
    );
    assert.equal(primaryOriginRes.status, 400);

    // Verify ticket succeeds on exact host, fails on wrong host
    const verifyOkRes = await fetch(`${baseUrl}/api/host/apps/verify-ticket`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        ticket: appTicket,
        host: "alice.apps.example.com",
      }),
    });
    assert.equal(verifyOkRes.status, 200);
    const verifyOkBody = await verifyOkRes.json();
    assert.equal(verifyOkBody.valid, true);
    assert.equal(verifyOkBody.actorId, "alice");

    const verifyWrongHostRes = await fetch(
      `${baseUrl}/api/host/apps/verify-ticket`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          ticket: appTicket,
          host: "bob.apps.example.com",
        }),
      },
    );
    assert.equal(verifyWrongHostRes.status, 401);
    assert.equal((await verifyWrongHostRes.json()).reason, "host_mismatch");

    // Direct adapter principal RBAC check: Alice (member) can open her own workspace
    // via auth-redirect, but cannot list /api/host/actors!
    let memberActorsStatus = 0;
    await handle(
      { method: "GET", headers: {} },
      {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        writeHead(code) {
          memberActorsStatus = code;
        },
        end() {
          this.writableEnded = true;
        },
      },
      new URL("http://127.0.0.1/api/host/actors"),
      {
        principal: {
          ...adapterPrincipal("alice", { name: "web", scopes: ["sessions:read"] }),
          actorId: "alice",
          fleetRole: "member",
        },
      },
    );
    assert.equal(memberActorsStatus, 403);

    // 6. 1-Click Unified Cross-Channel Offboarding: POST /api/host/actors/alice/revoke
    const revokeRes = await fetch(`${baseUrl}/api/host/actors/alice/revoke`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ reason: "terminated" }),
    });
    assert.equal(revokeRes.status, 200);
    const revokeBody = await revokeRes.json();
    assert.equal(revokeBody.revoked, true);
    assert.equal(revokeBody.notifications.callbackInvoked, true);
    assert.equal(revokeBody.notifications.webhookSent, true);

    // onRevoke callback AND webhook received exact channel IDs
    assert.equal(revokeEvents.length, 1);
    assert.equal(revokeEvents[0].event, "actor.revoked");
    assert.equal(revokeEvents[0].actorId, "alice");
    assert.deepEqual(revokeEvents[0].channels, {
      telegramId: "5647393301",
      slackId: "U998877",
      email: "alice@acme.io",
    });

    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].url, "https://hooks.internal.example/offboard");
    assert.equal(webhookCalls[0].method, "POST");
    assert.equal(webhookCalls[0].body.event, "actor.revoked");
    assert.equal(webhookCalls[0].body.channels.telegramId, "5647393301");

    // Active channel lookup is immediately cleared
    assert.equal(actors.findActorByChannel("telegram", "5647393301"), null);

    // HTTP by-channel lookup immediately reports revoked!
    const afterRevokeLookupRes = await fetch(
      `${baseUrl}/api/host/actors/by-channel/telegram/5647393301`,
      { headers: adminHeaders },
    );
    assert.equal(afterRevokeLookupRes.status, 200);
    const afterRevokeLookup = await afterRevokeLookupRes.json();
    assert.equal(afterRevokeLookup.active, false);
    assert.equal(afterRevokeLookup.revoked, true);
    assert.equal(afterRevokeLookup.status, "revoked");
    assert.equal(afterRevokeLookup.actorId, "alice");

    // App ticket is immediately invalidated!
    const verifyAfterRevokeRes = await fetch(
      `${baseUrl}/api/host/apps/verify-ticket`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          ticket: appTicket,
          host: "alice.apps.example.com",
        }),
      },
    );
    assert.equal(verifyAfterRevokeRes.status, 401);
    const verifyAfterRevoke = await verifyAfterRevokeRes.json();
    assert.equal(verifyAfterRevoke.valid, false);
    assert.equal(verifyAfterRevoke.reason, "actor_revoked");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createGateway exposes identityRouter with wildcard config and privacy lockout", async () => {
  const dir = makeTempDir("omos-gw-identity-");
  const gateway = await createGateway({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    token: "gw-token",
    publicOrigin: "https://omos.example.com",
    wildcardAppHost: "*.apps.example.com",
    env: {
      ...process.env,
      HOME: dir,
      OMOS_RUNNER_MODE: "local",
    },
    createClient: () => new FakeNative(),
  });

  try {
    assert.ok(gateway.identityRouter instanceof IdentityRouter);
    assert.equal(gateway.identityRouter.wildcardPattern, "*.apps.example.com");
    assert.equal(gateway.identityRouter.primaryOrigin, "https://omos.example.com");
    assert.equal(gateway.identityRouter.disableOwnerWorkspaceAccess, true);
  } finally {
    await gateway.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
