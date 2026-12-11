import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-group-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

test("isGroupChat, repoIdForScope, and extractTelegramSender format scopes and speakers cleanly", () => {
  assert.equal(bot.isGroupChat({ type: "private" }), false);
  assert.equal(bot.isGroupChat({ type: "group" }), true);
  assert.equal(bot.isGroupChat({ type: "supergroup" }), true);
  assert.equal(bot.isGroupChat("supergroup"), true);
  assert.equal(bot.isGroupChat(null), false);

  assert.equal(bot.repoIdForScope(9000000001, undefined, "private"), "dm:9000000001");
  assert.equal(bot.repoIdForScope(9000000001, undefined), "dm:9000000001");
  assert.equal(bot.repoIdForScope(-100777, undefined, "group"), "group:-100777");
  assert.equal(bot.repoIdForScope(-100777, undefined, "supergroup"), "group:-100777");
  assert.equal(bot.repoIdForScope(-100777, 42, "supergroup"), "topic:-100777:42");

  assert.deepEqual(
    bot.extractTelegramSender({
      from: { id: 101, first_name: "Alice", last_name: "Smith", username: "alice_s" },
    }),
    { id: "101", name: "Alice Smith", username: "alice_s" },
  );
  assert.deepEqual(
    bot.extractTelegramSender({
      from: { id: 202, first_name: "Bob" },
    }),
    { id: "202", name: "Bob", username: null },
  );
  assert.deepEqual(
    bot.extractTelegramSender({
      from: { id: 303, username: "carol_dev" },
    }),
    { id: "303", name: "@carol_dev", username: "carol_dev" },
  );
  assert.equal(bot.extractTelegramSender({}), null);
});

test("shouldHandleGroupMessage enforces mention/reply/command/topic gating and ignores banter, unmentioned voice notes, and other-bot commands", () => {
  const opts = { botId: 555000, botUsername: "omos_one_bot" };

  // Private DM always handled
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: 1, type: "private" }, from: { id: 101 }, text: "just chatting" },
      opts,
    ),
    true,
  );

  // Unmentioned human banter in group -> ignored
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 101 }, text: "hey Bob, grab coffee?" },
      opts,
    ),
    false,
  );

  // Unmentioned voice note in group -> ignored
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        voice: { file_id: "voice-1", duration: 5 },
      },
      opts,
    ),
    false,
  );

  // Voice note with @mention caption -> accepted
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        voice: { file_id: "voice-2", duration: 4 },
        caption: "@omos_one_bot please summarize",
      },
      opts,
    ),
    true,
  );

  // Voice note as swipe-reply to bot -> accepted
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        voice: { file_id: "voice-3", duration: 4 },
        reply_to_message: { message_id: 99, from: { id: 555000, is_bot: true } },
      },
      opts,
    ),
    true,
  );

  // Explicit @mention in text -> accepted
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "group" },
        from: { id: 101 },
        text: "@omos_one_bot what's running?",
      },
      opts,
    ),
    true,
  );

  // text_mention entity targeting botId -> accepted
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        text: "Omos check status",
        entities: [{ type: "text_mention", offset: 0, length: 4, user: { id: 555000 } }],
      },
      opts,
    ),
    true,
  );

  // Tracked bot turn or pending form -> accepted
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        text: "done, try again",
        reply_to_message: { message_id: 42 },
      },
      { ...opts, isKnownBotTurn: true },
    ),
    true,
  );
  assert.equal(
    bot.shouldHandleGroupMessage(
      {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 101 },
        text: "yes",
        reply_to_message: { message_id: 43 },
      },
      { ...opts, isPendingForm: true },
    ),
    true,
  );

  // Slash commands: /branches and /branches@omos_one_bot accepted, /branches@OtherBot ignored!
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 101 }, text: "/branches" },
      opts,
    ),
    true,
  );
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 101 }, text: "/branches@omos_one_bot" },
      opts,
    ),
    true,
  );
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 101 }, text: "/branches@SomeOtherBot" },
      opts,
    ),
    false,
  );
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 101 }, text: "/status@OtherBot" },
      opts,
    ),
    false,
  );

  // Dedicated branch topic accepts human messages without @mention, but ignores bot messages
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 202, is_bot: false }, text: "add retry logic too" },
      { ...opts, isDedicatedBranchTopic: true },
    ),
    true,
  );
  assert.equal(
    bot.shouldHandleGroupMessage(
      { chat: { id: -1001, type: "supergroup" }, from: { id: 555000, is_bot: true }, text: "bot echo" },
      { ...opts, isDedicatedBranchTopic: true },
    ),
    false,
  );
});

test("stripBotMention strips @bot mentions and normalizes /cmd@bot cleanly", () => {
  assert.equal(
    bot.stripBotMention("@omos_one_bot what's running?", "omos_one_bot"),
    "what's running?",
  );
  assert.equal(
    bot.stripBotMention("@omos_one_bot, please check deploy", "omos_one_bot"),
    "please check deploy",
  );
  assert.equal(
    bot.stripBotMention("/branches@omos_one_bot", "omos_one_bot"),
    "/branches",
  );
  assert.equal(
    bot.stripBotMention("/stop@OMOS_ONE_BOT stream/stripe", "omos_one_bot"),
    "/stop stream/stripe",
  );
  assert.equal(
    bot.stripBotMention("hey @omos_one_bot check the logs", "omos_one_bot"),
    "hey check the logs",
  );
  assert.equal(
    bot.stripBotMention("send mail to test@omos_one_bot.com", "omos_one_bot"),
    "send mail to test@omos_one_bot.com",
  );
});

test("group authorization: zero spam on unmentioned messages, /allowgroup admin toggle, and speaker attribution forwarding", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  let nextMsgId = 7000;

  globalThis.fetch = async (url, opts = {}) => {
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
      return new Response(
        JSON.stringify({
          turn: "turn-grp-1",
          session: "sess-grp-1",
          repoId: body.repoId,
          branch: "main",
          branchTitle: "Main",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/events")) {
      const payload =
        `data: ${JSON.stringify({
          type: "complete",
          data: {
            conversationId: "sess-grp-1",
            turnId: "turn-grp-1",
            branch: "main",
            message: { role: "assistant", text: "All quiet on main." },
          },
        })}\n\n`;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ status: "completed" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });
  const groupId = -100888001;
  const adminId = 900001;
  const aliceId = 101001;

  try {
    // 1. Unmentioned human message & voice note in UNAUTHORIZED group -> ZERO Telegram replies, ZERO gateway calls!
    await bot.handleUpdate({
      update_id: 10,
      message: {
        message_id: 1,
        chat: { id: groupId, type: "supergroup" },
        from: { id: aliceId, first_name: "Alice" },
        text: "Morning everyone!",
      },
    });
    await bot.handleUpdate({
      update_id: 11,
      message: {
        message_id: 2,
        chat: { id: groupId, type: "supergroup" },
        from: { id: aliceId, first_name: "Alice" },
        voice: { file_id: "voice-ignored", duration: 3 },
      },
    });
    assert.equal(tgCalls.length, 0);
    assert.equal(agentBodies.length, 0);

    // 2. Non-admin @mentions bot in unauthorized group -> single concise unauthorized-group reply
    await bot.handleUpdate({
      update_id: 12,
      message: {
        message_id: 3,
        chat: { id: groupId, type: "supergroup" },
        from: { id: aliceId, first_name: "Alice" },
        text: "@omos_one_bot status?",
      },
    });
    assert.equal(tgCalls.length, 1);
    assert.match(tgCalls[0].body.text, /This group isn't authorized yet.*\/allowgroup/i);
    assert.equal(agentBodies.length, 0);

    // 3. Admin runs /allowgroup@omos_one_bot -> authorizes the group persistently
    await bot.handleUpdate({
      update_id: 13,
      message: {
        message_id: 4,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Admin" },
        text: "/allowgroup@omos_one_bot",
      },
    });
    assert.ok(bot.state.allowedGroupIds.includes(String(groupId)));
    assert.match(tgCalls.at(-1).body.text, /Authorized this group/);

    // 4. Non-admin cannot run /disallowgroup
    await bot.handleUpdate({
      update_id: 14,
      message: {
        message_id: 5,
        chat: { id: groupId, type: "supergroup" },
        from: { id: aliceId, first_name: "Alice" },
        text: "/disallowgroup",
      },
    });
    assert.ok(bot.state.allowedGroupIds.includes(String(groupId)));
    assert.match(tgCalls.at(-1).body.text, /Only authorized admins/);

    // 5. Alice (non-admin in approved group) @mentions bot -> forwards speaker + chatType + group repoId + stripped text!
    await bot.handleUpdate({
      update_id: 15,
      message: {
        message_id: 6,
        chat: { id: groupId, type: "supergroup" },
        from: { id: aliceId, first_name: "Alice", last_name: "Smith", username: "alice_s" },
        text: "@omos_one_bot what is running?",
      },
    });
    assert.equal(agentBodies.length, 1);
    assert.equal(agentBodies[0].repoId, `group:${groupId}`);
    assert.equal(agentBodies[0].chatType, "supergroup");
    assert.deepEqual(agentBodies[0].sender, {
      id: String(aliceId),
      name: "Alice Smith",
      username: "alice_s",
    });
    assert.equal(agentBodies[0].text, "what is running?");

    // 6. Admin runs /disallowgroup -> revokes group authorization
    await bot.handleUpdate({
      update_id: 16,
      message: {
        message_id: 7,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Admin" },
        text: "/disallowgroup",
      },
    });
    assert.equal(bot.state.allowedGroupIds.includes(String(groupId)), false);
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("Forum Supergroup 1-to-1 branch topic creation, squash-merge back to General, dedicated topic follow-up, and graceful fallback without permissions", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const forumChatId = -100900111;
  const noPermForumId = -100900222;
  if (!bot.state.allowedGroupIds.includes(String(forumChatId))) {
    bot.state.allowedGroupIds.push(String(forumChatId));
  }
  if (!bot.state.allowedGroupIds.includes(String(noPermForumId))) {
    bot.state.allowedGroupIds.push(String(noPermForumId));
  }

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  const patchBodies = [];
  let nextMsgId = 8000;
  let turnSeq = 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      if (method === "createForumTopic") {
        if (body.chat_id === noPermForumId) {
          return new Response(
            JSON.stringify({ ok: false, description: "Bad Request: not enough rights to manage topics" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, result: { message_thread_id: 501, name: body.name } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/branches") && opts.method === "PATCH") {
      patchBodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      const body = JSON.parse(opts.body);
      agentBodies.push(body);
      const tid = `turn-forum-${++turnSeq}`;
      const branch = body.branch || "stream/stripe-verifier";
      return new Response(
        JSON.stringify({
          turn: tid,
          session: `sess-${tid}`,
          repoId: body.repoId,
          branch,
          branchTitle: "Stripe Verifier",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/events")) {
      const turnId = new URL(u).searchParams.get("turn");
      const text =
        turnId === "turn-forum-1"
          ? "Implemented Stripe webhook signature verifier.\nAll 6 unit tests passed."
          : turnId === "turn-forum-2"
            ? "Added 300s clock skew tolerance."
            : "Completed fallback branch cleanly.";
      const payload =
        `data: ${JSON.stringify({
          type: "complete",
          data: {
            conversationId: `sess-${turnId}`,
            turnId,
            branch: "stream/stripe-verifier",
            message: { role: "assistant", text },
          },
        })}\n\n`;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ status: "completed" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });

  try {
    // 1. Alice starts a branch from General in a Forum Supergroup
    await bot.handleUpdate({
      update_id: 100,
      message: {
        message_id: 10,
        chat: { id: forumChatId, type: "supergroup", is_forum: true },
        from: { id: 101, first_name: "Alice", username: "alice" },
        text: "@omos_one_bot Build Stripe webhook signature verifier",
      },
    });

    // Verify createForumTopic was called and bidirectional mapping stored
    const createTopicCall = tgCalls.find((c) => c.method === "createForumTopic");
    assert.ok(createTopicCall);
    assert.equal(createTopicCall.body.name, "Stripe Verifier");
    assert.deepEqual(bot.getBranchTopicByThread(forumChatId, 501), {
      repoId: `group:${forumChatId}`,
      branch: "stream/stripe-verifier",
      branchTitle: "Stripe Verifier",
    });
    assert.equal(
      bot.getBranchTopicThreadId(`group:${forumChatId}`, "stream/stripe-verifier"),
      501,
    );
    assert.equal(patchBodies.length, 1);
    assert.equal(patchBodies[0].topicThreadId, 501);

    // Verify General got pointer AND squash-merge summary, while final full reply went inside topic 501
    const generalPointer = tgCalls.find(
      (c) =>
        c.method === "editMessageText" &&
        /Opened topic for <code>stream\/stripe-verifier<\/code>/.test(c.body.text || ""),
    );
    assert.ok(generalPointer);

    const topicStatusSend = tgCalls.find(
      (c) => c.method === "sendMessage" && c.body.message_thread_id === 501,
    );
    assert.ok(topicStatusSend);

    const topicFinalEdit = tgCalls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.body.message_id === topicStatusSend.message_id &&
        /Implemented Stripe webhook signature verifier/.test(c.body.text || ""),
    );
    assert.ok(topicFinalEdit);

    const generalMergeMsg = tgCalls.find(
      (c) =>
        c.method === "sendMessage" &&
        !c.body.message_thread_id &&
        /Merged <code>stream\/stripe-verifier<\/code> into main/.test(c.body.text || ""),
    );
    assert.ok(generalMergeMsg);
    assert.match(generalMergeMsg.body.text, /All 6 unit tests passed/);

    // 2. Bob posts directly inside dedicated branch topic 501 (NO @mention!) -> routes to parent group repo + exact branch!
    await bot.handleUpdate({
      update_id: 101,
      message: {
        message_id: 11,
        chat: { id: forumChatId, type: "supergroup", is_forum: true },
        message_thread_id: 501,
        from: { id: 202, first_name: "Bob", username: "bob" },
        text: "Add 300s clock skew tolerance",
      },
    });
    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[1].repoId, `group:${forumChatId}`);
    assert.equal(agentBodies[1].branch, "stream/stripe-verifier");
    assert.deepEqual(agentBodies[1].sender, { id: "202", name: "Bob", username: "bob" });

    // 3. Graceful fallback when createForumTopic fails (missing can_manage_topics permission)
    await bot.handleUpdate({
      update_id: 102,
      message: {
        message_id: 12,
        chat: { id: noPermForumId, type: "supergroup", is_forum: true },
        from: { id: 101, first_name: "Alice", username: "alice" },
        text: "@omos_one_bot Build fallback script",
      },
    });
    const fallbackFinalEdit = tgCalls
      .filter((c) => c.method === "editMessageText" && c.body.chat_id === noPermForumId)
      .at(-1);
    assert.ok(fallbackFinalEdit);
    assert.doesNotMatch(fallbackFinalEdit.body.text, /🌿 <code>stream\/stripe-verifier<\/code>/);
    assert.match(fallbackFinalEdit.body.text, /Completed fallback branch cleanly\./);
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("resolveGroupTurnTrust truth table across private, owner_only, shared, and guest modes", () => {
  // Private DM -> always private
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: false, isOwner: true, groupAuthorized: false, groupTrustMode: "owner_only" }),
    { allowed: true, trustTier: "private" },
  );
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: false, isOwner: false, groupAuthorized: false, groupTrustMode: "guest" }),
    { allowed: true, trustTier: "private" },
  );

  // Group + owner -> ALWAYS shared (never leaks private DM context into group!)
  for (const mode of ["owner_only", "shared", "guest"]) {
    assert.deepEqual(
      bot.resolveGroupTurnTrust({ isGroup: true, isOwner: true, groupAuthorized: false, groupTrustMode: mode }),
      { allowed: true, trustTier: "shared" },
    );
    assert.deepEqual(
      bot.resolveGroupTurnTrust({ isGroup: true, isOwner: true, groupAuthorized: true, groupTrustMode: mode }),
      { allowed: true, trustTier: "shared" },
    );
  }

  // Group + non-owner + unauthorized -> blocked
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: true, isOwner: false, groupAuthorized: false, groupTrustMode: "shared" }),
    { allowed: false, reason: "owner_only" },
  );
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: true, isOwner: false, groupAuthorized: false, groupTrustMode: "guest" }),
    { allowed: false, reason: "owner_only" },
  );

  // Group + non-owner + authorized + owner_only -> blocked
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: true, isOwner: false, groupAuthorized: true, groupTrustMode: "owner_only" }),
    { allowed: false, reason: "owner_only" },
  );

  // Group + non-owner + authorized + shared -> shared
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: true, isOwner: false, groupAuthorized: true, groupTrustMode: "shared" }),
    { allowed: true, trustTier: "shared" },
  );

  // Group + non-owner + authorized + guest -> untrusted + chat
  assert.deepEqual(
    bot.resolveGroupTurnTrust({ isGroup: true, isOwner: false, groupAuthorized: true, groupTrustMode: "guest" }),
    { allowed: true, trustTier: "untrusted", untrustedMode: "chat" },
  );
});

test("formatTrustBadgeHtml omits raw branch headers by default and renders badges only when TELEGRAM_SHOW_BRANCH_HEADERS=1", () => {
  delete process.env.TELEGRAM_SHOW_BRANCH_HEADERS;
  assert.equal(bot.formatTrustBadgeHtml("private", "main"), "");
  assert.equal(bot.formatTrustBadgeHtml("private", "stream/apply-grants"), "");
  assert.equal(bot.formatTrustBadgeHtml("shared", "main"), "");
  assert.equal(bot.formatTrustBadgeHtml("shared", "stream/team-plan"), "");
  assert.equal(bot.formatTrustBadgeHtml("untrusted", "main"), "");
  assert.equal(bot.formatTrustBadgeHtml("untrusted", "stream/public-faq"), "");

  process.env.TELEGRAM_SHOW_BRANCH_HEADERS = "1";
  try {
    assert.equal(bot.formatTrustBadgeHtml("private", "main"), "");
    assert.equal(bot.formatTrustBadgeHtml("private", null), "");
    assert.equal(
      bot.formatTrustBadgeHtml("private", "stream/apply-grants"),
      "🌿 <code>stream/apply-grants</code>",
    );
    assert.equal(bot.formatTrustBadgeHtml("shared", "main"), "👥 <code>main</code>");
    assert.equal(
      bot.formatTrustBadgeHtml("shared", "stream/team-plan"),
      "👥 🌿 <code>stream/team-plan</code>",
    );
    assert.equal(bot.formatTrustBadgeHtml("untrusted", "main"), "🌐 <code>guest</code>");
    assert.equal(bot.formatTrustBadgeHtml("untrusted", "stream/guest"), "🌐 <code>guest</code>");
    assert.equal(
      bot.formatTrustBadgeHtml("untrusted", "stream/public-faq"),
      "🌐 🌿 <code>stream/public-faq</code>",
    );
  } finally {
    delete process.env.TELEGRAM_SHOW_BRANCH_HEADERS;
  }
});

test("/trustmode admin command rejects non-owners, switches modes cleanly, and forwards trustTier + untrustedMode to gateway", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  let nextMsgId = 9100;
  let seq = 0;

  globalThis.fetch = async (url, opts = {}) => {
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
      const tid = `turn-trust-${++seq}`;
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
            message: { role: "assistant", text: "Handled safely." },
          },
        })}\n\n`;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ status: "completed" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });
  const groupId = -100777555;
  const adminId = 900001;
  const guestId = 404001;

  try {
    // 1. Non-owner trying /trustmode guest -> rejected!
    await bot.handleUpdate({
      update_id: 200,
      message: {
        message_id: 20,
        chat: { id: groupId, type: "supergroup" },
        from: { id: guestId, first_name: "Eve" },
        text: "/trustmode guest",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Only authorized admins/);
    assert.equal(bot.getGroupTrustMode(groupId), "owner_only");

    // 2. Owner checks current /trustmode (no args) -> shows owner_only + 3-tier explanation
    await bot.handleUpdate({
      update_id: 201,
      message: {
        message_id: 21,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Owner" },
        text: "/trustmode",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Group Trust Mode.*owner_only/i);
    assert.match(tgCalls.at(-1).body.text, /shared/);
    assert.match(tgCalls.at(-1).body.text, /guest/);

    // 3. Owner switches to /trustmode guest -> authorizes group & sets guest mode
    await bot.handleUpdate({
      update_id: 202,
      message: {
        message_id: 22,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Owner" },
        text: "/trustmode guest",
      },
    });
    assert.equal(bot.getGroupTrustMode(groupId), "guest");
    assert.ok(bot.state.allowedGroupIds.includes(String(groupId)));

    // 4. Guest speaks -> forwarded with trustTier="untrusted" & untrustedMode="chat" + 🌐 badge!
    await bot.handleUpdate({
      update_id: 203,
      message: {
        message_id: 23,
        chat: { id: groupId, type: "supergroup" },
        from: { id: guestId, first_name: "Eve", username: "eve_guest" },
        text: "@omos_one_bot hello from guest",
      },
    });
    assert.equal(agentBodies.length, 1);
    assert.equal(agentBodies[0].trustTier, "untrusted");
    assert.equal(agentBodies[0].untrustedMode, "chat");
    const guestReplyEdit = tgCalls
      .filter((c) => c.method === "editMessageText" && c.body.chat_id === groupId)
      .at(-1);
    assert.ok(guestReplyEdit);
    assert.doesNotMatch(guestReplyEdit.body.text, /🌿 <code>stream\//);
    assert.match(guestReplyEdit.body.text, /Handled safely\./);

    // 5. Owner speaks in the same group -> forwarded with trustTier="shared" (never private!)
    await bot.handleUpdate({
      update_id: 204,
      message: {
        message_id: 24,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Owner" },
        text: "@omos_one_bot status check",
      },
    });
    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[1].trustTier, "shared");
    assert.equal("untrustedMode" in agentBodies[1], false);

    // 6. Owner switches to /trustmode owner_only -> guest prompt is now rejected!
    await bot.handleUpdate({
      update_id: 205,
      message: {
        message_id: 25,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Owner" },
        text: "/trustmode owner_only",
      },
    });
    assert.equal(bot.getGroupTrustMode(groupId), "owner_only");

    await bot.handleUpdate({
      update_id: 206,
      message: {
        message_id: 26,
        chat: { id: groupId, type: "supergroup" },
        from: { id: guestId, first_name: "Eve" },
        text: "@omos_one_bot try again",
      },
    });
    assert.equal(agentBodies.length, 2, "guest prompt must NOT reach gateway in owner_only mode");
    assert.match(tgCalls.at(-1).body.text, /owner_only/i);

    // 7. /allowgroup guest works as backwards-compatible shortcut
    await bot.handleUpdate({
      update_id: 207,
      message: {
        message_id: 27,
        chat: { id: groupId, type: "supergroup" },
        from: { id: adminId, first_name: "Owner" },
        text: "/allowgroup guest",
      },
    });
    assert.equal(bot.getGroupTrustMode(groupId), "guest");
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("CRITICAL SECURITY: non-owner tapping Approve/Permission or Cross-Tier Proposal inline button is refused with show_alert=true and never calls gateway, while owner succeeds", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const groupId = -100666999;
  const adminId = 900001;
  const bobId = 202002;
  bot.setGroupTrustMode(groupId, "shared");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const inputCalls = [];
  const proposalDecideCalls = [];
  let nextMsgId = 9500;

  globalThis.fetch = async (url, opts = {}) => {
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
    if (u.includes("/api/host/input") && opts.method === "POST") {
      const body = JSON.parse(opts.body);
      inputCalls.push(body);
      return new Response(JSON.stringify({ pending: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/api/host/proposals/decide") && opts.method === "POST") {
      const body = JSON.parse(opts.body);
      proposalDecideCalls.push(body);
      return new Response(
        JSON.stringify({ proposal: { id: body.proposalId, status: body.decision } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/proposals") && (opts.method || "GET") === "GET") {
      return new Response(
        JSON.stringify({
          repoId: `group:${groupId}`,
          proposals: [
            {
              id: "pr-sec001",
              repoId: `group:${groupId}`,
              fromBranch: "stream/prod-deploy",
              fromTier: "shared",
              targetTier: "private",
              requestedBy: { id: String(bobId), name: "Bob" },
              summary: "Deploy release to production",
              status: "pending",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    // Part A: Gateway approval prompt (`notifyGatewayInput`) in a shared group
    const sessId = "sess-sec-approval-1";
    bot.scopeBySession.set(sessId, { chatId: groupId, threadId: undefined, userId: bobId });
    await bot.notifyGatewayInput(
      sessId,
      {
        requestId: "88",
        kind: "approval",
        prompt: "Allow executing production deploy script?",
        options: [
          { id: "approve", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
        allowFreeform: false,
      },
      {
        turnId: "turn-sec-1",
        branch: "stream/prod-deploy",
        repoId: `group:${groupId}`,
        trustTier: "shared",
        ownerOnlyApproval: true,
        proposalId: "pr-sec001",
      },
    );

    const approvalMsgCall = tgCalls.find((c) => c.method === "sendMessage");
    assert.ok(approvalMsgCall);
    assert.match(approvalMsgCall.body.text, /Owner approval required/i);
    const approveBtn = approvalMsgCall.body.reply_markup.inline_keyboard[0][0];
    assert.equal(approveBtn.text, "Allow once");

    // 1. Bob (non-owner in shared group!) taps "Allow once" -> MUST BE BLOCKED with show_alert=true!
    await bot.handleUpdate({
      update_id: 300,
      callback_query: {
        id: "cq-bob-1",
        from: { id: bobId, first_name: "Bob" },
        data: approveBtn.callback_data,
        message: {
          message_id: approvalMsgCall.message_id,
          chat: { id: groupId, type: "supergroup" },
          text: approvalMsgCall.body.text,
        },
      },
    });
    const bobAnswer = tgCalls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq-bob-1",
    );
    assert.ok(bobAnswer);
    assert.equal(bobAnswer.body.show_alert, true);
    assert.equal(bobAnswer.body.text, "⛔ Only the workspace owner can approve this action.");
    assert.equal(inputCalls.length, 0, "non-owner tap MUST NOT call /api/host/input!");
    assert.equal(
      tgCalls.some((c) => c.method === "editMessageText"),
      false,
      "non-owner tap MUST NOT dismiss pending buttons!",
    );

    // 2. Owner taps the SAME "Allow once" button -> MUST SUCCEED and call /api/host/input!
    await bot.handleUpdate({
      update_id: 301,
      callback_query: {
        id: "cq-owner-1",
        from: { id: adminId, first_name: "Owner" },
        data: approveBtn.callback_data,
        message: {
          message_id: approvalMsgCall.message_id,
          chat: { id: groupId, type: "supergroup" },
          text: approvalMsgCall.body.text,
        },
      },
    });
    assert.equal(inputCalls.length, 1);
    assert.equal(inputCalls[0].requestId, "88");
    assert.equal(inputCalls[0].optionId, "approve");
    assert.equal(
      tgCalls.some(
        (c) => c.method === "editMessageText" && c.body.message_id === approvalMsgCall.message_id,
      ),
      true,
    );

    // Part B: `/proposals` inline Approve button also enforces owner-only check!
    await bot.handleUpdate({
      update_id: 302,
      message: {
        message_id: 32,
        chat: { id: groupId, type: "supergroup" },
        from: { id: bobId, first_name: "Bob" },
        text: "/proposals",
      },
    });
    const prMsg = tgCalls
      .filter((c) => c.method === "sendMessage" && /Cross-Tier Proposal/.test(c.body.text || ""))
      .at(-1);
    assert.ok(prMsg);
    const prApproveBtn = prMsg.body.reply_markup.inline_keyboard[0][0];

    // Bob taps Approve on proposal -> refused with show_alert=true, zero /api/host/proposals/decide calls!
    await bot.handleUpdate({
      update_id: 303,
      callback_query: {
        id: "cq-bob-pr",
        from: { id: bobId, first_name: "Bob" },
        data: prApproveBtn.callback_data,
        message: {
          message_id: prMsg.message_id,
          chat: { id: groupId, type: "supergroup" },
          text: prMsg.body.text,
        },
      },
    });
    const bobPrAnswer = tgCalls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq-bob-pr",
    );
    assert.ok(bobPrAnswer);
    assert.equal(bobPrAnswer.body.show_alert, true);
    assert.equal(bobPrAnswer.body.text, "⛔ Only the workspace owner can approve this action.");
    assert.equal(proposalDecideCalls.length, 0);

    // Owner taps Approve on proposal -> succeeds!
    await bot.handleUpdate({
      update_id: 304,
      callback_query: {
        id: "cq-owner-pr",
        from: { id: adminId, first_name: "Owner" },
        data: prApproveBtn.callback_data,
        message: {
          message_id: prMsg.message_id,
          chat: { id: groupId, type: "supergroup" },
          text: prMsg.body.text,
        },
      },
    });
    assert.equal(proposalDecideCalls.length, 1);
    assert.equal(proposalDecideCalls[0].proposalId, "pr-sec001");
    assert.equal(proposalDecideCalls[0].decision, "approved");
  } finally {
    bot.scopeBySession.delete("sess-sec-approval-1");
    globalThis.fetch = origFetch;
  }
});

test("Identity-Aware Multi-Actor Group Chat: 3 paired employees + 1 external guest in the SAME group isolate cleanly with groupSpeaker, shared group repo, quote-replies ON, and DM-only admin blocks", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const groupId = -100999888;
  const ownerTgId = 900001;
  const salesTgId = 900021;
  const legalTgId = 900022;
  const externalGuestTgId = 900099;

  if (!bot.state.allowedGroupIds.includes(String(groupId))) {
    bot.state.allowedGroupIds.push(String(groupId));
  }
  bot.setGroupTrustMode(groupId, "guest");

  const actorsByTg = new Map([
    [
      String(ownerTgId),
      {
        actorId: "jordan-founder",
        name: "Jordan Founder",
        role: "Founder",
        fleetRole: "owner",
        allowedCapabilities: ["*"],
        status: "active",
      },
    ],
    [
      String(salesTgId),
      {
        actorId: "alex-sales",
        name: "Alex Chen",
        role: "Account Executive",
        fleetRole: "member",
        allowedCapabilities: ["b2b_retainer_proposal", "sponsor_enquiry_triage"],
        status: "active",
      },
    ],
    [
      String(legalTgId),
      {
        actorId: "maya-legal",
        name: "Maya Patel",
        role: "Senior Solicitor",
        fleetRole: "admin",
        allowedCapabilities: ["skilled_worker_advisory", "compliance_audit"],
        status: "active",
      },
    ],
  ]);

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  let nextMsgId = 9000;
  let turnSeq = 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(JSON.stringify({ ok: true, result: { message_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const actorMatch = /\/api\/host\/actors\/by-channel\/telegram\/([^/?]+)/.exec(u);
    if (actorMatch) {
      const actor = actorsByTg.get(decodeURIComponent(actorMatch[1]));
      if (!actor) return new Response(JSON.stringify({ found: false }), { status: 404 });
      return new Response(JSON.stringify({ found: true, active: true, actor }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      const body = JSON.parse(opts.body);
      agentBodies.push(body);
      const tid = `turn-multi-${++turnSeq}`;
      return new Response(
        JSON.stringify({
          turn: tid,
          session: `sess-${tid}`,
          repoId: body.repoId,
          branch: "main",
          branchTitle: "Main",
          trustTier: body.trustTier,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/events")) {
      const turnId = new URL(u).searchParams.get("turn");
      const payload = `data: ${JSON.stringify({
        type: "complete",
        data: {
          conversationId: `sess-${turnId}`,
          turnId,
          branch: "main",
          message: { role: "assistant", text: `Answered ${turnId}` },
        },
      })}\n\n`;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });

  try {
    // 1. Founder (paired owner) speaks in group -> trustTier="shared", group repo, groupSpeaker.isExternal=false, quote-reply ON
    await bot.handleUpdate({
      update_id: 8101,
      message: {
        message_id: 501,
        chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
        from: { id: ownerTgId, first_name: "Jordan", last_name: "Founder" },
        text: "@northstar_bot Check Q4 retainer template",
      },
    });

    // 2. Account Executive (paired employee) speaks in SAME group (even under guest mode!) -> trustTier="shared", exact capabilities, NEVER private actorId
    await bot.handleUpdate({
      update_id: 8102,
      message: {
        message_id: 502,
        chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
        from: { id: salesTgId, first_name: "Alex", last_name: "Chen" },
        text: "@northstar_bot Draft B2B retainer outline",
      },
    });

    // 3. Senior Solicitor (paired employee) speaks in SAME group -> trustTier="shared", exact role & capabilities
    await bot.handleUpdate({
      update_id: 8103,
      message: {
        message_id: 503,
        chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
        from: { id: legalTgId, first_name: "Maya", last_name: "Patel" },
        text: "@northstar_bot Confirm Skilled Worker salary threshold",
      },
    });

    // 4. External unpaired guest speaks in SAME group -> trustTier="untrusted", isExternal=true, zero capabilities!
    await bot.handleUpdate({
      update_id: 8104,
      message: {
        message_id: 504,
        chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
        from: { id: externalGuestTgId, first_name: "Eve", last_name: "Client" },
        text: "@northstar_bot What documents are generally needed?",
      },
    });

    assert.equal(agentBodies.length, 4);

    // Every group turn routes to the shared group repo, NEVER a personal actor:<id> repo, and NEVER forwards private actorId
    for (const body of agentBodies) {
      assert.equal(body.repoId, `group:${groupId}`);
      assert.equal(body.actorId, undefined);
      assert.equal(body.groupScope, `Client Delivery Room (${groupId})`);
    }

    // Verify exact speaker identities & isolation tiers
    assert.equal(agentBodies[0].trustTier, "shared");
    assert.deepEqual(agentBodies[0].groupSpeaker, {
      actorId: "jordan-founder",
      name: "Jordan Founder",
      role: "Founder",
      fleetRole: "owner",
      allowedCapabilities: ["*"],
      isExternal: false,
    });

    assert.equal(agentBodies[1].trustTier, "shared");
    assert.deepEqual(agentBodies[1].groupSpeaker, {
      actorId: "alex-sales",
      name: "Alex Chen",
      role: "Account Executive",
      fleetRole: "member",
      allowedCapabilities: ["b2b_retainer_proposal", "sponsor_enquiry_triage"],
      isExternal: false,
    });

    assert.equal(agentBodies[2].trustTier, "shared");
    assert.deepEqual(agentBodies[2].groupSpeaker, {
      actorId: "maya-legal",
      name: "Maya Patel",
      role: "Senior Solicitor",
      fleetRole: "admin",
      allowedCapabilities: ["skilled_worker_advisory", "compliance_audit"],
      isExternal: false,
    });

    assert.equal(agentBodies[3].trustTier, "untrusted");
    assert.equal(agentBodies[3].untrustedMode, "chat");
    assert.deepEqual(agentBodies[3].groupSpeaker, {
      actorId: null,
      name: "Eve Client",
      role: "guest",
      fleetRole: "guest",
      allowedCapabilities: [],
      isExternal: true,
    });

    // Verify quote-replies stayed ON for all 4 group turns so everyone sees who is being answered
    const groupStatusSends = tgCalls.filter(
      (c) => c.method === "sendMessage" && c.body.chat_id === groupId && c.body.reply_to_message_id,
    );
    assert.deepEqual(
      groupStatusSends.map((c) => c.body.reply_to_message_id),
      [501, 502, 503, 504],
    );

    // 5. DM-only admin commands (/fleet, /brand, /admin) remain strictly blocked in groups even for owner/admin
    for (const cmd of ["/fleet status", "/brand", "/admin"]) {
      const before = agentBodies.length;
      await bot.handleUpdate({
        update_id: 8110,
        message: {
          message_id: 510,
          chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
          from: { id: ownerTgId, first_name: "Jordan" },
          text: cmd,
        },
      });
      assert.equal(agentBodies.length, before);
      const reply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      assert.match(reply.body.text, /direct message/i);
    }

    // 6. Under owner_only mode, external guest is blocked
    bot.setGroupTrustMode(groupId, "owner_only");
    const beforeGuestBlock = agentBodies.length;
    await bot.handleUpdate({
      update_id: 8120,
      message: {
        message_id: 520,
        chat: { id: groupId, type: "supergroup", title: "Client Delivery Room" },
        from: { id: externalGuestTgId, first_name: "Eve" },
        text: "@northstar_bot still there?",
      },
    });
    assert.equal(agentBodies.length, beforeGuestBlock);
  } finally {
    delete process.env.OMOS_FLEET_MULTI_ACTOR;
    bot.clearFleetActorCacheForTests();
    stopStream();
    globalThis.fetch = origFetch;
  }
});
