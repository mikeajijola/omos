import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-tool-traces-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";
delete process.env.TELEGRAM_SHOW_TOOL_TRACES;

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

function mockTelegramFetch(tgCalls, gatewayMessages = []) {
  let nextMsgId = 1000;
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
    if (u.includes("/message")) {
      return new Response(
        JSON.stringify({ data: gatewayMessages, cursor: { next: null } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ ok: true, data: { id: "ses_mock", title: "Mock Session" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

test("isToolTracesEnabled defaults to false and respects TELEGRAM_SHOW_TOOL_TRACES env and per-chat overrides", () => {
  const freshChat = 880001;
  assert.equal(bot.isToolTracesEnabled(freshChat), false);

  try {
    process.env.TELEGRAM_SHOW_TOOL_TRACES = "1";
    assert.equal(bot.isToolTracesEnabled(freshChat), true);

    // Explicit per-chat override beats env default
    bot.setToolTracesEnabled(freshChat, false);
    assert.equal(bot.isToolTracesEnabled(freshChat), false);

    process.env.TELEGRAM_SHOW_TOOL_TRACES = "0";
    bot.setToolTracesEnabled(freshChat, true);
    assert.equal(bot.isToolTracesEnabled(freshChat), true);
  } finally {
    delete process.env.TELEGRAM_SHOW_TOOL_TRACES;
    delete bot.state.showToolTracesByScope[String(freshChat)];
  }
});

test("/traces [on|off] toggles persisted state per chat, validates args, and appears in /help", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const ownerId = 900001;
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = mockTelegramFetch(tgCalls);

  try {
    // 1. Default state is OFF
    assert.equal(bot.isToolTracesEnabled(ownerId), false);
    await bot.handleUpdate({
      update_id: 101,
      message: {
        message_id: 1,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /OFF \(clean mode\)/);
    assert.match(tgCalls.at(-1).body.text, /\/traces on/);

    // 2. /traces on enables and persists to state file
    await bot.handleUpdate({
      update_id: 102,
      message: {
        message_id: 2,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces on",
      },
    });
    assert.equal(bot.isToolTracesEnabled(ownerId), true);
    assert.match(tgCalls.at(-1).body.text, /ON \(detailed tool traces\)/);
    const savedOn = JSON.parse(
      fs.readFileSync(path.join(tempStateDir, "telegram-bot-state.json"), "utf8"),
    );
    assert.equal(savedOn.showToolTracesByScope[String(ownerId)], true);

    // 3. /traces (no args) now reports ON
    await bot.handleUpdate({
      update_id: 103,
      message: {
        message_id: 3,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /ON \(detailed tool traces\)/);

    // 4. Invalid arg leaves state intact
    await bot.handleUpdate({
      update_id: 104,
      message: {
        message_id: 4,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces banana",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Usage:/);
    assert.equal(bot.isToolTracesEnabled(ownerId), true);

    // 5. /traces off disables and persists
    await bot.handleUpdate({
      update_id: 105,
      message: {
        message_id: 5,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces off",
      },
    });
    assert.equal(bot.isToolTracesEnabled(ownerId), false);
    assert.match(tgCalls.at(-1).body.text, /OFF \(clean mode\)/);
    const savedOff = JSON.parse(
      fs.readFileSync(path.join(tempStateDir, "telegram-bot-state.json"), "utf8"),
    );
    assert.equal(savedOff.showToolTracesByScope[String(ownerId)], false);

    // 6. /help lists /traces
    await bot.handleUpdate({
      update_id: 106,
      message: {
        message_id: 6,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/help",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /\/traces \[on\|off\]/);
    assert.doesNotMatch(tgCalls.at(-1).body.text, /Mode:<\/b> <code>cli<\/code>/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/traces enforces owner-only gating in shared and guest groups, and scopes settings per chat", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  const ownerId = 900001;
  const nonOwnerId = 202002;
  const sharedGroupId = -100801111;
  const guestGroupId = -100802222;
  bot.setGroupTrustMode(sharedGroupId, "shared");
  bot.setGroupTrustMode(guestGroupId, "guest");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = mockTelegramFetch(tgCalls);

  try {
    // 1. Non-owner in shared group tries /traces on -> rejected
    await bot.handleUpdate({
      update_id: 201,
      message: {
        message_id: 21,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/traces on",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can configure/);
    assert.equal(bot.isToolTracesEnabled(sharedGroupId), false);

    // 2. Non-owner in guest group tries /traces -> rejected
    await bot.handleUpdate({
      update_id: 202,
      message: {
        message_id: 22,
        chat: { id: guestGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/traces",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can configure/);
    assert.equal(bot.isToolTracesEnabled(guestGroupId), false);

    // 3. Owner enables /traces on in shared group -> affects only sharedGroupId
    await bot.handleUpdate({
      update_id: 203,
      message: {
        message_id: 23,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces on",
      },
    });
    assert.equal(bot.isToolTracesEnabled(sharedGroupId), true);
    assert.equal(bot.isToolTracesEnabled(guestGroupId), false);
    assert.equal(bot.isToolTracesEnabled(ownerId), false);

    // 4. Owner disables /traces off in shared group
    await bot.handleUpdate({
      update_id: 204,
      message: {
        message_id: 24,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/traces off",
      },
    });
    assert.equal(bot.isToolTracesEnabled(sharedGroupId), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("live preview and final delivery suppress raw tool traces when OFF and preserve them when ON", async () => {
  const chatId = 900777;
  const sessionID = "ses_traces_e2e";
  const now = Date.now();
  const sampleMsgs = [
    {
      id: "msg_final",
      type: "assistant",
      time: { created: now + 2000 },
      content: [
        {
          type: "tool",
          id: "t1",
          name: "workspace_content",
          time: { created: now + 200 },
          state: { status: "completed", input: { progress: "Retrieving workspace content" } },
        },
        {
          type: "tool",
          id: "t2",
          name: "glob_files",
          time: { created: now + 400 },
          state: { status: "completed", input: { pattern: "**/*.json" } },
        },
        {
          type: "tool",
          id: "t3",
          name: "read_file",
          time: { created: now + 600 },
          state: { status: "completed", input: { path: "campaign.json" } },
        },
        {
          type: "tool",
          id: "t4",
          name: "mcp_browseros-neo_run",
          time: { created: now + 800 },
          state: { status: "running", input: { progress: "Opening dashboard" } },
        },
        { type: "text", text: "Everything is ready and **verified**." },
      ],
    },
  ];
  const extracted = bot.extractAssistantReply(sampleMsgs, now);

  // --- OFF (default) ---
  delete bot.state.showToolTracesByScope[String(chatId)];
  assert.equal(bot.isToolTracesEnabled(chatId), false);

  // Live preview while tools are running before text arrives
  const offWorkingPreview = bot.buildLivePreviewHtml(sessionID, {
    text: "",
    toolSteps: extracted.toolSteps,
    toolsUsed: extracted.toolsUsed,
    branch: "stream/clean-mode",
    showToolTraces: false,
    startedAt: now - 15_000,
  });
  assert.doesNotMatch(offWorkingPreview, /🌿 <code>stream\/clean-mode<\/code>/);
  assert.match(offWorkingPreview, /<i>Checking your browser\.\.\.<\/i>/);
  assert.doesNotMatch(
    offWorkingPreview,
    /▸|workspace_content|glob_files|read_file|mcp_browseros-neo_run|campaign\.json|\(\d+s\)/,
  );

  // Live preview once text starts streaming and tools completed
  const completedSteps = extracted.toolSteps.map((s) => ({ ...s, status: "completed" }));
  const offStreamingPreview = bot.buildLivePreviewHtml(sessionID, {
    text: "Everything is ready",
    toolSteps: completedSteps,
    toolsUsed: extracted.toolsUsed,
    showToolTraces: false,
  });
  assert.match(offStreamingPreview, /<i>Drafting response\.\.\.<\/i>/);
  assert.match(offStreamingPreview, /Everything is ready/);
  assert.doesNotMatch(
    offStreamingPreview,
    /▸|workspace_content|glob_files|read_file|mcp_browseros-neo_run/,
  );

  // Final delivery with traces OFF -> ONLY clean answer, ZERO raw branch header or tool dropdown
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = mockTelegramFetch(tgCalls, sampleMsgs);
  try {
    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID,
      userId: chatId,
      statusMsg: { message_id: 500 },
      startedAt: now,
      anchorMessageId: null,
      runCtx: { branch: "stream/clean-mode", textByMsg: new Map(), textOrder: [] },
      skipIfEmpty: false,
    });
    const offFinal = tgCalls.find((c) => c.method === "editMessageText")?.body?.text || "";
    assert.doesNotMatch(offFinal, /🌿 <code>stream\/clean-mode<\/code>/);
    assert.match(offFinal, /Everything is ready and <b>verified<\/b>\./);
    assert.doesNotMatch(
      offFinal,
      /<blockquote expandable>|▸|workspace_content|glob_files|read_file|mcp_browseros-neo_run/,
    );

    // --- ON (/traces on) ---
    bot.setToolTracesEnabled(chatId, true);
    const onLivePreview = bot.buildLivePreviewHtml(sessionID, {
      text: "",
      toolSteps: extracted.toolSteps,
      toolsUsed: extracted.toolsUsed,
      showToolTraces: true,
    });
    assert.match(onLivePreview, /⏳ <b>Working(?:\.\.\.|…)<\/b>/);
    assert.match(onLivePreview, /mcp_browseros-neo_run/);
    assert.match(onLivePreview, /▸/);

    tgCalls.length = 0;
    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID,
      userId: chatId,
      statusMsg: { message_id: 501 },
      startedAt: now,
      anchorMessageId: null,
      runCtx: { branch: "stream/clean-mode", textByMsg: new Map(), textOrder: [] },
      skipIfEmpty: false,
    });
    const onFinal = tgCalls.find((c) => c.method === "editMessageText")?.body?.text || "";
    assert.match(onFinal, /Everything is ready and <b>verified<\/b>\./);
    assert.match(onFinal, /<blockquote expandable>/);
    assert.match(onFinal, /read_file campaign\.json/);
    assert.match(onFinal, /mcp_browseros-neo_run/);
  } finally {
    globalThis.fetch = origFetch;
    delete bot.state.showToolTracesByScope[String(chatId)];
  }
});
