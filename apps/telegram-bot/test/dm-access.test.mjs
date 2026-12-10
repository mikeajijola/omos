import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-dm-access-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";
process.env.PUBLIC_HOST = "sandbox.example.sslip.io";
process.env.NEO_PUBLIC_URL = "https://neo.example.sslip.io";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

const OWNER_ID = 900001;

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

function createMockFetch({ tgCalls, agentBodies, ssePrefix = "turn-dm" }) {
  let nextMsgId = 5000;
  let seq = 0;
  return async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      const body = JSON.parse(opts.body);
      agentBodies.push(body);
      const tid = `${ssePrefix}-${++seq}`;
      const branch = body.trustTier === "untrusted" ? "stream/guest" : "main";
      return new Response(
        JSON.stringify({
          turn: tid,
          session: `sess-${tid}`,
          repoId: body.repoId,
          branch,
          branchTitle: branch === "main" ? "Main" : "Guest",
          trustTier: body.trustTier || "private",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/events")) {
      const turnId = new URL(u).searchParams.get("turn");
      const lastBody = agentBodies.at(-1) || {};
      const branch = lastBody.trustTier === "untrusted" ? "stream/guest" : "main";
      const payload =
        `data: ${JSON.stringify({
          type: "complete",
          data: {
            conversationId: `sess-${turnId}`,
            turnId,
            branch,
            trustTier: lastBody.trustTier || "private",
            message: { role: "assistant", text: "Handled safely in DM." },
          },
        })}\n\n`;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (u.includes("/api/host/branches")) {
      return new Response(
        JSON.stringify({ branches: [{ name: "main", title: "Main", active: true }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/cancel")) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        data: { id: "ses_dm_mock", title: "DM Session", location: { directory: "/data/workspace" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

test("dmUsers state helpers validate tiers, persist cleanly, and never merge into allowedUserIds", () => {
  const uid = 771001;
  assert.equal(bot.getDmUserAccess(uid), null);
  assert.throws(() => bot.setDmUserAccess(uid, "private"), /Invalid DM user tier/);

  const saved = bot.setDmUserAccess(uid, "guest", {
    name: "Steve",
    username: "steve_demo",
    approvedBy: OWNER_ID,
  });
  assert.equal(saved.tier, "guest");
  assert.equal(saved.name, "Steve");
  assert.equal(saved.username, "steve_demo");
  assert.equal(bot.state.allowedUserIds.includes(uid), false);
  assert.equal(bot.getDmUserAccess(uid).tier, "guest");

  // Persisted to disk cleanly
  const stateFile = path.join(tempStateDir, "telegram-bot-state.json");
  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(persisted.dmUsers[String(uid)].tier, "guest");
  assert.equal(persisted.allowedUserIds.includes(uid), false);

  assert.equal(bot.revokeDmUserAccess(uid), true);
  assert.equal(bot.getDmUserAccess(uid), null);
  assert.equal(bot.revokeDmUserAccess(uid), false);
});

test("unknown DM sender triggers 1-tap owner approval card with 3 buttons and rate-limits duplicate requests", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const steveId = 772001;
  bot.revokeDmUserAccess(steveId);
  bot.dmAccessRequests.delete(String(steveId));

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  globalThis.fetch = createMockFetch({ tgCalls, agentBodies });

  try {
    // 1. First DM from unknown user -> sends polite confirmation to sender + 1-tap approval card to owner
    await bot.handleUpdate({
      update_id: 1001,
      message: {
        message_id: 10,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve", last_name: "Jones", username: "stevej" },
        text: "Hey, can I try out the bot?",
      },
    });

    assert.equal(agentBodies.length, 0, "unknown DM user must never dispatch to gateway");

    const steveMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
    assert.ok(steveMsg);
    assert.match(steveMsg.body.text, /Hi Steve Jones/);
    assert.match(steveMsg.body.text, /sent an access request to the workspace owner/);
    assert.match(steveMsg.body.text, new RegExp(String(steveId)));

    const ownerCard = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.ok(ownerCard);
    assert.match(ownerCard.body.text, /New DM Access Request/);
    assert.match(ownerCard.body.text, /Steve Jones/);
    assert.match(ownerCard.body.text, /@stevej/);
    assert.match(ownerCard.body.text, /Hey, can I try out the bot\?/);

    const kb = ownerCard.body.reply_markup.inline_keyboard;
    assert.equal(kb.length, 2);
    assert.equal(kb[0][0].callback_data, `dmaccess:guest:${steveId}`);
    assert.equal(kb[0][1].callback_data, `dmaccess:shared:${steveId}`);
    assert.equal(kb[1][0].callback_data, `dmaccess:deny:${steveId}`);

    // 2. Duplicate DM within 5-minute cooldown -> gentle reminder to sender, ZERO additional owner pings
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 1002,
      message: {
        message_id: 11,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve", last_name: "Jones", username: "stevej" },
        text: "Hello? Anyone there?",
      },
    });

    assert.equal(agentBodies.length, 0);
    const ownerPings = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.equal(ownerPings.length, 0, "cooldown must rate-limit owner notifications");
    const cooldownReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
    assert.ok(cooldownReply);
    assert.match(cooldownReply.body.text, /already pending owner approval/);

    // 3. Non-owner tapping dmaccess:* is rejected with show_alert: true and never approves
    for (const action of ["guest", "shared", "deny"]) {
      tgCalls.length = 0;
      await bot.handleUpdate({
        update_id: 1003,
        callback_query: {
          id: `cq-intruder-${action}`,
          from: { id: steveId, first_name: "Steve" },
          data: `dmaccess:${action}:${steveId}`,
          message: {
            message_id: ownerCard.message_id,
            chat: { id: steveId, type: "private" },
            text: ownerCard.body.text,
          },
        },
      });
      const ans = tgCalls.find(
        (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === `cq-intruder-${action}`,
      );
      assert.ok(ans);
      assert.equal(ans.body.show_alert, true);
      assert.equal(ans.body.text, "⛔ Only the workspace owner can approve this action.");
      assert.equal(bot.getDmUserAccess(steveId), null);
    }
  } finally {
    globalThis.fetch = origFetch;
    bot.dmAccessRequests.delete(String(steveId));
  }
});

test("owner 1-tap guest & shared approval: trust isolation, repoId dm:<userId>, command gating, and safe commands", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const steveId = 773001;
  bot.revokeDmUserAccess(steveId);
  bot.dmAccessRequests.delete(String(steveId));

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  globalThis.fetch = createMockFetch({ tgCalls, agentBodies, ssePrefix: "turn-steve" });
  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });

  try {
    // 1. Steve sends initial DM to create pending request
    await bot.handleUpdate({
      update_id: 2001,
      message: {
        message_id: 20,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve", username: "steve_collab" },
        text: "Hi Mike's bot!",
      },
    });
    const ownerCard = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.ok(ownerCard);

    // 2. Owner taps Approve as Guest
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2002,
      callback_query: {
        id: "cq-owner-approve-guest",
        from: { id: OWNER_ID, first_name: "Mike" },
        data: `dmaccess:guest:${steveId}`,
        message: {
          message_id: ownerCard.message_id,
          chat: { id: OWNER_ID, type: "private" },
          text: ownerCard.body.text,
        },
      },
    });

    assert.equal(bot.getDmUserAccess(steveId)?.tier, "guest");
    assert.equal(bot.state.allowedUserIds.includes(steveId), false);
    const editOwner = tgCalls.find((c) => c.method === "editMessageText" && c.body.chat_id === OWNER_ID);
    assert.ok(editOwner);
    assert.match(editOwner.body.text, /Approved.*Steve.*guest/s);
    assert.match(editOwner.body.text, new RegExp(`/revokeuser ${steveId}`));
    const notifySteve = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
    assert.ok(notifySteve);
    assert.match(notifySteve.body.text, /approved for @omos_one_bot.*guest/i);

    // 3. Steve sends a normal DM -> dispatches with trustTier="untrusted", untrustedMode="chat", repoId="dm:<steveId>"
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2003,
      message: {
        message_id: 21,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve", username: "steve_collab" },
        text: "Summarize today's demo plan",
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(agentBodies.length, 1);
    assert.equal(agentBodies[0].trustTier, "untrusted");
    assert.equal(agentBodies[0].untrustedMode, "chat");
    assert.equal(agentBodies[0].repoId, `dm:${steveId}`);

    // 4. CRITICAL SECURITY: ALL sensitive owner-only slash commands rejected for guest DM user
    const ownerOnlyCmds = [
      "/web",
      "/neo",
      "/browser",
      "/ui",
      "/vault",
      "/vault add github.com",
      "/phone",
      "/phone install https://example.com/app.apk",
      "/revoke",
      "/lock",
      "/cd /etc",
      "/dir",
      "/proposals",
      "/traces on",
      "/allowuser 12345 guest",
      "/revokeuser 12345",
      "/users",
      "/allowgroup",
      "/disallowgroup",
      "/trustmode shared",
    ];
    for (let i = 0; i < ownerOnlyCmds.length; i++) {
      const cmd = ownerOnlyCmds[i];
      tgCalls.length = 0;
      const beforeAgentCount = agentBodies.length;
      await bot.handleUpdate({
        update_id: 2100 + i,
        message: {
          message_id: 2100 + i,
          chat: { id: steveId, type: "private" },
          from: { id: steveId, first_name: "Steve" },
          text: cmd,
        },
      });
      assert.equal(agentBodies.length, beforeAgentCount, `Command ${cmd} must not dispatch to gateway`);
      const reply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
      assert.ok(reply, `Command ${cmd} should return rejection message`);
      assert.equal(reply.body.text, "⛔ Owner-only command.", `Command ${cmd} must be rejected as owner-only`);
    }

    // 5. Safe conversational commands (/help, /status, /branches) and non-privileged DM callbacks work; open_ui rejected!
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2201,
      message: {
        message_id: 2201,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve" },
        text: "/help",
      },
    });
    const helpMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
    assert.ok(helpMsg);
    assert.match(helpMsg.body.text, /Commands:/);
    const helpButtons = helpMsg.body.reply_markup.inline_keyboard.flat();
    assert.equal(
      helpButtons.some((b) => b.callback_data === "open_ui"),
      false,
      "Non-owner /help must not show Open Web UI button",
    );

    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2202,
      message: {
        message_id: 2202,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve" },
        text: "/status",
      },
    });
    const statusMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
    assert.ok(statusMsg);
    assert.match(statusMsg.body.text, /Session Status/);
    assert.match(statusMsg.body.text, /🌐 guest/);

    // Non-privileged callback in DM (show_branches) works for approved DM user
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2203,
      callback_query: {
        id: "cq-steve-branches",
        from: { id: steveId, first_name: "Steve" },
        data: "show_branches",
        message: {
          message_id: 2201,
          chat: { id: steveId, type: "private" },
          text: "help",
        },
      },
    });
    const branchesAns = tgCalls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq-steve-branches",
    );
    assert.ok(branchesAns);
    assert.notEqual(branchesAns.body.show_alert, true);

    // Privileged open_ui callback is rejected for approved DM user
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2204,
      callback_query: {
        id: "cq-steve-open-ui",
        from: { id: steveId, first_name: "Steve" },
        data: "open_ui",
        message: {
          message_id: 2201,
          chat: { id: steveId, type: "private" },
          text: "help",
        },
      },
    });
    const openUiAns = tgCalls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq-steve-open-ui",
    );
    assert.ok(openUiAns);
    assert.equal(openUiAns.body.show_alert, true);
    assert.match(openUiAns.body.text, /Only the workspace owner/);

    // 6. Owner switches Steve to shared tier -> dispatches with trustTier="shared", no untrustedMode, owner-only commands STILL blocked!
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2301,
      callback_query: {
        id: "cq-owner-approve-shared",
        from: { id: OWNER_ID, first_name: "Mike" },
        data: `dmaccess:shared:${steveId}`,
        message: {
          message_id: ownerCard.message_id,
          chat: { id: OWNER_ID, type: "private" },
          text: ownerCard.body.text,
        },
      },
    });
    assert.equal(bot.getDmUserAccess(steveId)?.tier, "shared");
    assert.equal(bot.state.allowedUserIds.includes(steveId), false);

    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 2302,
      message: {
        message_id: 2302,
        chat: { id: steveId, type: "private" },
        from: { id: steveId, first_name: "Steve", username: "steve_collab" },
        text: "Now let's collaborate in shared tier",
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[1].trustTier, "shared");
    assert.equal("untrustedMode" in agentBodies[1], false);
    assert.equal(agentBodies[1].repoId, `dm:${steveId}`);

    // Shared DM user still cannot run owner-only commands
    for (const cmd of ["/web", "/neo", "/vault", "/phone", "/revoke", "/allowuser 999", "/cd /"]) {
      tgCalls.length = 0;
      await bot.handleUpdate({
        update_id: 2350,
        message: {
          message_id: 2350,
          chat: { id: steveId, type: "private" },
          from: { id: steveId, first_name: "Steve" },
          text: cmd,
        },
      });
      const reply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === steveId);
      assert.equal(reply?.body?.text, "⛔ Owner-only command.", `Shared DM user must not execute ${cmd}`);
    }
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
    bot.revokeDmUserAccess(steveId);
    bot.dmAccessRequests.delete(String(steveId));
  }
});

test("/allowuser, /users, /revokeuser owner commands and immediate revocation enforcement", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const collabId = 774001;
  bot.revokeDmUserAccess(collabId);
  bot.dmAccessRequests.delete(String(collabId));

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  globalThis.fetch = createMockFetch({ tgCalls, agentBodies });

  try {
    // 1. /help lists /allowuser, /revokeuser, /users for owner
    await bot.handleUpdate({
      update_id: 3001,
      message: {
        message_id: 3001,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: "/help",
      },
    });
    const ownerHelp = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.match(ownerHelp.body.text, /\/allowuser/);
    assert.match(ownerHelp.body.text, /\/revokeuser/);
    assert.match(ownerHelp.body.text, /\/users/);

    // 2. Owner runs /allowuser <id> (defaults to guest)
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3002,
      message: {
        message_id: 3002,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: `/allowuser ${collabId}`,
      },
    });
    assert.equal(bot.getDmUserAccess(collabId)?.tier, "guest");
    const allowReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.match(allowReply.body.text, /Approved DM user.*774001.*guest/i);
    const notifyCollab = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === collabId);
    assert.ok(notifyCollab);
    assert.match(notifyCollab.body.text, /approved/i);

    // 3. Owner upgrades via /allowuser <id> shared
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3003,
      message: {
        message_id: 3003,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: `/allowuser ${collabId} shared`,
      },
    });
    assert.equal(bot.getDmUserAccess(collabId)?.tier, "shared");

    // 4. Owner runs /users -> lists owners + approved DM users with tier & revoke hint
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3004,
      message: {
        message_id: 3004,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: "/users",
      },
    });
    const usersReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.match(usersReply.body.text, new RegExp(String(OWNER_ID)));
    assert.match(usersReply.body.text, new RegExp(String(collabId)));
    assert.match(usersReply.body.text, /👥 shared/);
    assert.match(usersReply.body.text, /\/revokeuser/);

    // 5. Owner cannot revoke themselves via /revokeuser
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3005,
      message: {
        message_id: 3005,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: `/revokeuser ${OWNER_ID}`,
      },
    });
    const refuseOwnerRevoke = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.match(refuseOwnerRevoke.body.text, /Cannot revoke a workspace owner/);
    assert.equal(bot.state.allowedUserIds.includes(OWNER_ID), true);

    // 6. Owner runs /revokeuser <collabId> -> removed cleanly (and must NOT collide with /revoke!)
    tgCalls.length = 0;
    const epochBefore = bot.state.neoAuthEpoch;
    await bot.handleUpdate({
      update_id: 3006,
      message: {
        message_id: 3006,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Mike" },
        text: `/revokeuser ${collabId}`,
      },
    });
    assert.equal(bot.getDmUserAccess(collabId), null);
    assert.equal(bot.state.neoAuthEpoch, epochBefore, "/revokeuser must never trigger /revoke (Neo lock)");
    const revokeReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.match(revokeReply.body.text, /Revoked DM access/);

    // 7. Revoked user is immediately blocked again and triggers a new access request
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 3007,
      message: {
        message_id: 3007,
        chat: { id: collabId, type: "private" },
        from: { id: collabId, first_name: "Collab" },
        text: "Am I still allowed?",
      },
    });
    assert.equal(agentBodies.length, 0);
    const blockedReply = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === collabId);
    assert.match(blockedReply.body.text, /sent an access request/);
  } finally {
    globalThis.fetch = origFetch;
    bot.revokeDmUserAccess(collabId);
    bot.dmAccessRequests.delete(String(collabId));
  }
});

test("owner 1-tap denial flow removes pending request, updates owner card, and notifies user", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const strangerId = 775001;
  bot.revokeDmUserAccess(strangerId);
  bot.dmAccessRequests.delete(String(strangerId));

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  globalThis.fetch = createMockFetch({ tgCalls, agentBodies });

  try {
    // 1. Stranger DMs the bot
    await bot.handleUpdate({
      update_id: 4001,
      message: {
        message_id: 4001,
        chat: { id: strangerId, type: "private" },
        from: { id: strangerId, first_name: "Stranger", username: "stranger99" },
        text: "Let me in!",
      },
    });
    assert.equal(bot.dmAccessRequests.has(String(strangerId)), true);
    const ownerCard = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === OWNER_ID);
    assert.ok(ownerCard);

    // 2. Owner taps Deny
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 4002,
      callback_query: {
        id: "cq-owner-deny",
        from: { id: OWNER_ID, first_name: "Mike" },
        data: `dmaccess:deny:${strangerId}`,
        message: {
          message_id: ownerCard.message_id,
          chat: { id: OWNER_ID, type: "private" },
          text: ownerCard.body.text,
        },
      },
    });

    assert.equal(bot.dmAccessRequests.has(String(strangerId)), false);
    assert.equal(bot.getDmUserAccess(strangerId), null);

    const ownerEdit = tgCalls.find((c) => c.method === "editMessageText" && c.body.chat_id === OWNER_ID);
    assert.ok(ownerEdit);
    assert.match(ownerEdit.body.text, /Denied DM access/);
    assert.match(ownerEdit.body.text, /Stranger/);

    const strangerNotice = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === strangerId);
    assert.ok(strangerNotice);
    assert.match(strangerNotice.body.text, /declined by the workspace owner/);
  } finally {
    globalThis.fetch = origFetch;
    bot.revokeDmUserAccess(strangerId);
    bot.dmAccessRequests.delete(String(strangerId));
  }
});
