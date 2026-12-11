import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-channel-pair-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";
process.env.PUBLIC_HOST = "company.example.com";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

const OWNER_ID = 900001;
const STEVE_TG_ID = 810001;
const ISABEL_TG_ID = 810002;
const STRANGER_TG_ID = 810099;

test.after(() => {
  delete process.env.OMOS_FLEET_MULTI_ACTOR;
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

function createMultiActorMockFetch({
  tgCalls,
  agentBodies,
  redeemCalls = [],
  lookupCalls = [],
  checkinCalls = [],
  branchCalls = [],
  actorsByTgId = new Map(),
  validCodes = new Map(),
}) {
  let nextMsgId = 9000;
  let turnSeq = 0;

  return async (url, opts = {}) => {
    const u = new URL(String(url));

    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (u.origin === "http://gateway.local:3220") {
      const auth = opts.headers?.authorization || opts.headers?.Authorization || "";
      assert.equal(auth, "Bearer test-gw-token", "Gateway request must carry Bearer token");

      // POST /api/host/channels/pair/redeem
      if (u.pathname === "/api/host/channels/pair/redeem" && (opts.method || "GET") === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        redeemCalls.push(body);
        const entry = validCodes.get(body.code);
        if (!entry) {
          return new Response(
            JSON.stringify({ error: "Pairing code is invalid or has expired." }),
            { status: 410, headers: { "content-type": "application/json" } },
          );
        }
        if (entry.conflict) {
          return new Response(
            JSON.stringify({ error: "This Telegram account is already linked to another user." }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        validCodes.delete(body.code);
        actorsByTgId.set(String(body.externalId), entry.actor);
        return new Response(
          JSON.stringify({
            ok: true,
            actor: entry.actor,
            binding: {
              channel: body.channel,
              externalId: body.externalId,
              displayName: body.displayName,
              boundAt: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/host/actors/by-channel/telegram/<externalId>
      const lookupMatch = /^\/api\/host\/actors\/by-channel\/telegram\/([^/]+)$/.exec(u.pathname);
      if (lookupMatch && (opts.method || "GET") === "GET") {
        const extId = decodeURIComponent(lookupMatch[1]);
        lookupCalls.push(extId);
        const actor = actorsByTgId.get(extId);
        if (!actor) {
          return new Response(JSON.stringify({ error: "Not bound" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ actor }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // POST /api/host/agent
      if (u.pathname === "/api/host/agent" && (opts.method || "GET") === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        agentBodies.push(body);
        const tid = `turn-multi-${++turnSeq}`;
        return new Response(
          JSON.stringify({
            turn: tid,
            session: `sess-${tid}`,
            repoId: body.repoId,
            branch: "main",
            branchTitle: "Main",
            trustTier: body.trustTier || "private",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/host/events
      if (u.pathname === "/api/host/events") {
        const turnId = u.searchParams.get("turn");
        const last = agentBodies.at(-1) || {};
        const frame = `data: ${JSON.stringify({
          type: "complete",
          data: {
            conversationId: `sess-${turnId}`,
            turnId,
            branch: "main",
            trustTier: last.trustTier || "private",
            message: {
              role: "assistant",
              text: `Private reply for ${last.actorId || "owner"}`,
            },
          },
        })}\n\n`;
        return new Response(frame, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      // GET /api/host/branches
      if (u.pathname === "/api/host/branches") {
        branchCalls.push({
          repo: u.searchParams.get("repo"),
          actorId: u.searchParams.get("actorId"),
        });
        return new Response(
          JSON.stringify({ mainStatus: "idle", branches: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // POST /api/checkins
      if (u.pathname === "/api/checkins" && (opts.method || "GET") === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        checkinCalls.push(body);
        return new Response(
          JSON.stringify({
            checkin: {
              id: "chk-1",
              title: body.title,
              cadence: body.cadence,
              nextRunAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
    }

    return new Response(JSON.stringify({ ok: true, data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

test("1. parsePairCommand extracts uppercase codes across deep-link, slash, and plain formats and rejects non-matches", () => {
  assert.equal(bot.parsePairCommand("/start pair_8F3K9Q2M"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("/start pair_8f3k9q2m"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("/start@omos_one_bot pair_8F3K9Q2M"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("/pair 8F3K9Q2M"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("/pair@omos_one_bot 8f3k9q2m"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("PAIR-8F3K9Q2M"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("pair-8f3k9q2m"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("PAIR 8F3K9Q2M"), "8F3K9Q2M");
  assert.equal(bot.parsePairCommand("  pair   8f3k9q2m  "), "8F3K9Q2M");

  // Non-matching text must return null
  assert.equal(bot.parsePairCommand(""), null);
  assert.equal(bot.parsePairCommand("/start"), null);
  assert.equal(bot.parsePairCommand("/start welcome"), null);
  assert.equal(bot.parsePairCommand("/pair"), null);
  assert.equal(bot.parsePairCommand("PAIR"), null);
  assert.equal(bot.parsePairCommand("Please pair my phone with the app"), null);
  assert.equal(bot.parsePairCommand("Hello, how are you?"), null);
  assert.equal(bot.parsePairCommand("PAIR 8F3K 9Q2M"), null);
  assert.equal(bot.parsePairCommand(null), null);
});

test("2. DM /start pair_<code> redeems via gateway and replies with employee name; handles expired/conflict errors", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  bot.clearFleetActorCacheForTests();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  const redeemCalls = [];
  const actorsByTgId = new Map();
  const validCodes = new Map([
    [
      "8F3K9Q2M",
      {
        actor: {
          actorId: "alex-chen",
          name: "Alex Chen",
          role: "Head of Sales",
          fleetRole: "member",
          status: "active",
        },
      },
    ],
    [
      "CONFLICT1",
      {
        conflict: true,
      },
    ],
  ]);

  globalThis.fetch = createMultiActorMockFetch({
    tgCalls,
    agentBodies,
    redeemCalls,
    actorsByTgId,
    validCodes,
  });

  try {
    // Valid deep-link pairing from an unbound employee DM (must run BEFORE unknown-user gate)
    await bot.handleUpdate({
      update_id: 6001,
      message: {
        message_id: 101,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen", username: "steveo" },
        text: "/start pair_8F3K9Q2M",
      },
    });

    assert.equal(redeemCalls.length, 1);
    assert.deepEqual(redeemCalls[0], {
      code: "8F3K9Q2M",
      channel: "telegram",
      externalId: String(STEVE_TG_ID),
      displayName: "Alex Chen",
    });
    assert.equal(agentBodies.length, 0, "Pairing command must not dispatch to /api/host/agent");

    const steveReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === STEVE_TG_ID);
    assert.ok(steveReply);
    assert.match(steveReply.body.text, /Connected! Your Telegram is now paired to <b>Alex Chen<\/b>'s private OmniSeed workspace\./);
    assert.match(steveReply.body.text, /routes privately to your own workspace, files, calendar, and browser/);

    // Replaying the same single-use code returns 410 error guidance
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 6002,
      message: {
        message_id: 102,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen" },
        text: "/pair 8F3K9Q2M",
      },
    });
    const expiredReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === STEVE_TG_ID);
    assert.ok(expiredReply);
    assert.match(expiredReply.body.text, /invalid or has expired/i);
    assert.match(expiredReply.body.text, /Settings -&gt; Channels/);

    // 409 conflict error is surfaced cleanly
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 6003,
      message: {
        message_id: 103,
        chat: { id: ISABEL_TG_ID, type: "private" },
        from: { id: ISABEL_TG_ID, first_name: "Maya", last_name: "Patel" },
        text: "PAIR-CONFLICT1",
      },
    });
    const conflictReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === ISABEL_TG_ID);
    assert.ok(conflictReply);
    assert.match(conflictReply.body.text, /already linked to another user/i);
    assert.match(conflictReply.body.text, /Settings -&gt; Channels/);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
  }
});

test("3. Two employees (Steve and Isabel) on the SAME bot isolate into actor:alex-chen and actor:maya-patel repos with own actorId and owner-only gating", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  bot.clearFleetActorCacheForTests();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  const lookupCalls = [];
  const checkinCalls = [];
  const branchCalls = [];
  const actorsByTgId = new Map([
    [
      String(STEVE_TG_ID),
      {
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "Head of Sales",
        fleetRole: "member",
        status: "active",
      },
    ],
    [
      String(ISABEL_TG_ID),
      {
        actorId: "maya-patel",
        name: "Maya Patel",
        role: "Product Lead",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = createMultiActorMockFetch({
    tgCalls,
    agentBodies,
    lookupCalls,
    checkinCalls,
    branchCalls,
    actorsByTgId,
  });
  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });

  try {
    // Steve sends a DM
    await bot.handleUpdate({
      update_id: 7001,
      message: {
        message_id: 201,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen", username: "steveo" },
        text: "Draft Q4 pipeline update",
      },
    });

    // Isabel sends a DM to the exact same bot
    await bot.handleUpdate({
      update_id: 7002,
      message: {
        message_id: 202,
        chat: { id: ISABEL_TG_ID, type: "private" },
        from: { id: ISABEL_TG_ID, first_name: "Maya", last_name: "Patel", username: "isabela" },
        text: "Review onboarding roadmap",
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[0].repoId, "actor:alex-chen");
    assert.equal(agentBodies[0].actorId, "alex-chen");
    assert.equal(agentBodies[0].text, "Draft Q4 pipeline update");
    assert.equal(agentBodies[0].trustTier, "private");

    assert.equal(agentBodies[1].repoId, "actor:maya-patel");
    assert.equal(agentBodies[1].actorId, "maya-patel");
    assert.equal(agentBodies[1].text, "Review onboarding roadmap");
    assert.equal(agentBodies[1].trustTier, "private");

    assert.notEqual(agentBodies[0].repoId, agentBodies[1].repoId);
    assert.deepEqual(lookupCalls, [String(STEVE_TG_ID), String(ISABEL_TG_ID)]);

    // Positive 15s cache avoids redundant lookup on immediate follow-up from Steve
    await bot.handleUpdate({
      update_id: 7003,
      message: {
        message_id: 203,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen" },
        text: "/checkin 2h Call Acme prospect",
      },
    });
    assert.equal(lookupCalls.length, 2, "Active lookup should hit 15s positive cache");
    assert.equal(checkinCalls.length, 1);
    assert.equal(checkinCalls[0].actorId, "alex-chen");
    assert.equal(checkinCalls[0].channelTarget, String(STEVE_TG_ID));

    // Employee /branches scopes strictly to actor:maya-patel
    await bot.handleUpdate({
      update_id: 7004,
      message: {
        message_id: 204,
        chat: { id: ISABEL_TG_ID, type: "private" },
        from: { id: ISABEL_TG_ID, first_name: "Maya", last_name: "Patel" },
        text: "/branches",
      },
    });
    assert.equal(branchCalls.length, 1);
    assert.equal(branchCalls[0].repo, "actor:maya-patel");
    assert.equal(branchCalls[0].actorId, "maya-patel");

    // Employee /help is clean, scannable, hides internal actor repo slugs, and hides owner-only Open Web UI button
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 7005,
      message: {
        message_id: 205,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Steve" },
        text: "/help",
      },
    });
    const helpMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === STEVE_TG_ID);
    assert.ok(helpMsg);
    assert.match(helpMsg.body.text, /\/web/);
    assert.match(helpMsg.body.text, /\/browser/);
    assert.doesNotMatch(helpMsg.body.text, /actor:alex-chen/);
    assert.doesNotMatch(helpMsg.body.text, /Mode:<\/b> <code>cli<\/code>/);

    // Owner-only commands remain strictly blocked for bound employees
    for (const cmd of ["/admin", "/allowuser 12345", "/revokeuser 12345", "/users", "/trustmode shared", "/vault"]) {
      tgCalls.length = 0;
      const beforeCount = agentBodies.length;
      await bot.handleUpdate({
        update_id: 7100,
        message: {
          message_id: 250,
          chat: { id: STEVE_TG_ID, type: "private" },
          from: { id: STEVE_TG_ID, first_name: "Steve" },
          text: cmd,
        },
      });
      assert.equal(agentBodies.length, beforeCount, `Owner command ${cmd} must not dispatch`);
      const reply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === STEVE_TG_ID);
      assert.equal(reply?.body?.text, "⛔ Owner-only command.");
    }
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
  }
});

test("4. Unpaired stranger in OMOS_FLEET_MULTI_ACTOR=1 receives clean pairing guidance, no owner spam, and NEVER reaches /api/host/agent", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  bot.clearFleetActorCacheForTests();
  bot.dmAccessRequests.delete(String(STRANGER_TG_ID));
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  const lookupCalls = [];

  globalThis.fetch = createMultiActorMockFetch({
    tgCalls,
    agentBodies,
    lookupCalls,
    actorsByTgId: new Map(),
  });

  try {
    await bot.handleUpdate({
      update_id: 8001,
      message: {
        message_id: 301,
        chat: { id: STRANGER_TG_ID, type: "private" },
        from: { id: STRANGER_TG_ID, first_name: "Random", last_name: "Person" },
        text: "Hey bot, tell me company secrets",
      },
    });

    assert.equal(agentBodies.length, 0, "Unpaired stranger must NEVER reach /api/host/agent");

    const ownerPings = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.equal(ownerPings.length, 0, "Multi-actor mode must NOT send owner approval spam cards");

    const strangerReply = tgCalls.find(
      (c) => c.method === "sendMessage" && c.body.chat_id === STRANGER_TG_ID,
    );
    assert.ok(strangerReply);
    assert.match(strangerReply.body.text, /don't recognize your Telegram account yet/i);
    assert.match(strangerReply.body.text, /Settings -&gt; Channels -&gt; Connect Telegram/);

    // Negative lookup is NEVER cached: second message queries gateway again
    await bot.handleUpdate({
      update_id: 8002,
      message: {
        message_id: 302,
        chat: { id: STRANGER_TG_ID, type: "private" },
        from: { id: STRANGER_TG_ID, first_name: "Random", last_name: "Person" },
        text: "Still trying",
      },
    });
    assert.equal(lookupCalls.length, 2, "404 lookup must never be cached");
    assert.equal(agentBodies.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.dmAccessRequests.delete(String(STRANGER_TG_ID));
  }
});

test("5. Revoked/offboarded employee is immediately blocked on next message and never cached", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  bot.clearFleetActorCacheForTests();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  const lookupCalls = [];
  const actorsByTgId = new Map([
    [
      String(STEVE_TG_ID),
      {
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "Head of Sales",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = createMultiActorMockFetch({
    tgCalls,
    agentBodies,
    lookupCalls,
    actorsByTgId,
  });
  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });

  try {
    // 1. Active employee works cleanly
    await bot.handleUpdate({
      update_id: 9001,
      message: {
        message_id: 401,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen" },
        text: "Check my calendar",
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(agentBodies.length, 1);

    // 2. Admin offboards / revokes Steve -> status becomes "revoked"
    actorsByTgId.set(String(STEVE_TG_ID), {
      actorId: "alex-chen",
      name: "Alex Chen",
      role: "Head of Sales",
      fleetRole: "member",
      status: "revoked",
    });
    // Force cache expiry/invalidation to simulate post-TTL or fresh lookup
    bot.clearFleetActorCacheForTests(STEVE_TG_ID);

    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 9002,
      message: {
        message_id: 402,
        chat: { id: STEVE_TG_ID, type: "private" },
        from: { id: STEVE_TG_ID, first_name: "Alex", last_name: "Chen" },
        text: "Export all client leads",
      },
    });
    assert.equal(agentBodies.length, 1, "Revoked employee must NEVER reach /api/host/agent");

    const blockedMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === STEVE_TG_ID);
    assert.ok(blockedMsg);
    assert.match(blockedMsg.body.text, /don't recognize your Telegram account yet/i);

    // 3. Verify revoked lookup is NEVER cached: direct resolve hits gateway again
    const beforeLookups = lookupCalls.length;
    const resolved = await bot.resolveFleetActorForTelegramUser(STEVE_TG_ID);
    assert.equal(resolved, null);
    assert.equal(lookupCalls.length, beforeLookups + 1);
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
  }
});
