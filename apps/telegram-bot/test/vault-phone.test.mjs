import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-vault-phone-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.PUBLIC_HOST = "sandbox.example.sslip.io";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";
process.env.VAULT_BROKER_URL = "http://vault-broker.local:3230";
process.env.VAULT_BROKER_TOKEN = "test-vault-broker-secret-token";
process.env.ANDROID_BRIDGE_URL = "http://android-bridge.local:3240";
process.env.ANDROID_BRIDGE_TOKEN = "test-android-bridge-secret-token";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

test("owner-only gating on /vault and /vault add in shared & guest groups, plus happy paths for owner", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const ownerId = 900001;
  const nonOwnerId = 202002;
  const sharedGroupId = -100701111;
  const guestGroupId = -100702222;
  bot.setGroupTrustMode(sharedGroupId, "shared");
  bot.setGroupTrustMode(guestGroupId, "guest");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const vaultCalls = [];
  let nextMsgId = 3000;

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
    if (u.startsWith("http://vault-broker.local:3230")) {
      const auth = opts.headers?.authorization || opts.headers?.Authorization;
      vaultCalls.push({
        url: u,
        method: opts.method || "GET",
        auth,
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      if (u.endsWith("/v1/handles")) {
        return new Response(
          JSON.stringify({
            handles: [
              {
                id: "work-mercor-com-alice",
                site: "work.mercor.com",
                username: "alice@example.com",
                hasTotp: true,
                policy: "require_approval",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/cards")) {
        return new Response(
          JSON.stringify({
            cardToken: "tok_card_abc1234567890",
            cardPath: "/vault/card/tok_card_abc1234567890",
            cardUrl: "https://sandbox.example.sslip.io/vault/card/tok_card_abc1234567890",
            expiresAt: "2026-11-23T12:05:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    // 1. Non-owner in shared group tries /vault -> blocked, zero vault-broker calls
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 101,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/vault",
      },
    });
    assert.equal(vaultCalls.length, 0);
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can access/);

    // 2. Non-owner in guest group tries /vault add github.com -> blocked, zero vault-broker calls
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 102,
        chat: { id: guestGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/vault add github.com",
      },
    });
    assert.equal(vaultCalls.length, 0);
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can access/);

    // 3. Owner runs /vault -> lists opaque handles + "➕ Add Login (Secure Card)" button
    await bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 103,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/vault",
      },
    });
    assert.equal(vaultCalls.length, 1);
    assert.equal(vaultCalls[0].auth, "Bearer test-vault-broker-secret-token");
    assert.match(vaultCalls[0].url, /\/v1\/handles$/);
    const listMsg = tgCalls.at(-1);
    assert.match(listMsg.body.text, /work\.mercor\.com/);
    assert.match(listMsg.body.text, /work-mercor-com-alice/);
    assert.match(listMsg.body.text, /TOTP/);
    const addBtn = listMsg.body.reply_markup.inline_keyboard[0][0];
    assert.equal(addBtn.text, "➕ Add Login (Secure Card)");
    assert.equal(addBtn.callback_data, "vault:card:");

    // 4. Owner runs /vault add work.mercor.com -> mints single-use 5-min HTTPS Vault Card URL
    await bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 104,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/vault add work.mercor.com",
      },
    });
    assert.equal(vaultCalls.length, 2);
    assert.equal(vaultCalls[1].method, "POST");
    assert.deepEqual(vaultCalls[1].body, { site: "work.mercor.com", notify: false });
    const cardMsg = tgCalls.at(-1);
    assert.match(cardMsg.body.text, /https:\/\/sandbox\.example\.sslip\.io\/vault\/card\/tok_card_abc1234567890/);
    assert.match(cardMsg.body.text, /Never paste passwords/i);
    assert.equal(
      cardMsg.body.reply_markup.inline_keyboard[0][0].url,
      "https://sandbox.example.sslip.io/vault/card/tok_card_abc1234567890",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("owner-only gating on /phone and happy path minting 10-minute viewer URL", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const ownerId = 900001;
  const nonOwnerId = 202002;
  const sharedGroupId = -100703333;
  bot.setGroupTrustMode(sharedGroupId, "shared");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const phoneCalls = [];
  let nextMsgId = 4000;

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
    if (u.startsWith("http://android-bridge.local:3240")) {
      const auth = opts.headers?.authorization || opts.headers?.Authorization;
      phoneCalls.push({
        url: u,
        method: opts.method || "GET",
        auth,
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      if (u.endsWith("/health")) {
        return new Response(
          JSON.stringify({ ok: true, adbTarget: "android:5555", connected: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/phone/sessions")) {
        return new Response(
          JSON.stringify({
            sessionToken: "sess_phone_1234567890abcdef1234567890abcdef",
            viewerPath: "/phone/s/sess_phone_1234567890abcdef1234567890abcdef",
            expiresAt: "2026-11-23T12:10:00.000Z",
            ttlSeconds: 600,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/phone/apps")) {
        return new Response(
          JSON.stringify({ ok: true, packages: ["com.aurora.store", "org.fdroid.fdroid"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v1/phone/install-requests")) {
        return new Response(
          JSON.stringify({
            ok: true,
            requests: [
              {
                requestId: "inst_aaaaaaaaaaaaaaaaaaaaaaaa",
                status: "pending_approval",
                url: "https://f-droid.org/F-Droid.apk",
                host: "f-droid.org",
                label: "F-Droid",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    // 1. Non-owner in shared group tries /phone -> blocked, zero android-bridge calls
    await bot.handleUpdate({
      update_id: 10,
      message: {
        message_id: 201,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/phone",
      },
    });
    assert.equal(phoneCalls.length, 0);
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can access/);

    // 2. Owner runs /phone -> checks /health, mints 600s session, fetches apps & pending installs, sends inline buttons
    await bot.handleUpdate({
      update_id: 11,
      message: {
        message_id: 202,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/phone",
      },
    });
    assert.equal(phoneCalls.length, 4);
    assert.equal(phoneCalls[0].auth, "Bearer test-android-bridge-secret-token");
    assert.match(phoneCalls[0].url, /\/health$/);
    assert.equal(phoneCalls[1].method, "POST");
    assert.deepEqual(phoneCalls[1].body, { ttlSeconds: 600 });
    const phoneMsg = tgCalls.at(-1);
    assert.match(phoneMsg.body.text, /Connected/);
    assert.match(phoneMsg.body.text, /Installed Apps:<\/b> 2/);
    assert.match(phoneMsg.body.text, /Pending Install Approvals:<\/b> 1/);
    const kb = phoneMsg.body.reply_markup.inline_keyboard;
    assert.equal(kb[0][0].text, "📱 Open Live Android Screen");
    assert.equal(
      kb[0][0].url,
      "https://sandbox.example.sslip.io/phone/s/sess_phone_1234567890abcdef1234567890abcdef",
    );
    assert.equal(kb[0][1].text, "📦 Installed Apps");
    assert.equal(kb[0][1].callback_data, "phone:apps");
    assert.equal(kb[1][0].callback_data, "phone:install_approve:inst_aaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(kb[1][1].callback_data, "phone:install_reject:inst_aaaaaaaaaaaaaaaaaaaaaaaa");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("CRITICAL SECURITY: non-owner tapping vault:approve:*, vault:reject:*, vault:card:*, or phone:open is refused with show_alert=true and zero backend calls, while owner succeeds", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const ownerId = 900001;
  const attackerId = 303003;
  const sharedGroupId = -100704444;
  bot.setGroupTrustMode(sharedGroupId, "shared");

  const reqId = "req_0123456789abcdef01234567";
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const backendCalls = [];
  let nextMsgId = 5000;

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
    backendCalls.push({ url: u, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (u.endsWith(`/v1/login-requests/${reqId}/approve`)) {
      return new Response(JSON.stringify({ requestId: reqId, status: "filled" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.endsWith(`/v1/login-requests/${reqId}/reject`)) {
      return new Response(JSON.stringify({ requestId: reqId, status: "rejected" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.endsWith("/v1/cards")) {
      return new Response(
        JSON.stringify({
          cardPath: "/vault/card/tok_cb_card_1234567890",
          cardUrl: "https://sandbox.example.sslip.io/vault/card/tok_cb_card_1234567890",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (u.endsWith("/health")) {
      return new Response(JSON.stringify({ ok: true, connected: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.endsWith("/v1/phone/sessions")) {
      return new Response(
        JSON.stringify({ viewerPath: "/phone/s/tok_cb_phone_1234567890abcdef1234567890" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (u.endsWith("/v1/phone/apps")) {
      return new Response(JSON.stringify({ ok: true, packages: ["org.fdroid.fdroid"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/v1/phone/install-requests")) {
      return new Response(JSON.stringify({ ok: true, requests: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const protectedCallbacks = [
      `vault:approve:${reqId}`,
      `vault:reject:${reqId}`,
      "vault:card:github.com",
      "phone:open",
    ];

    // 1. Non-owner taps every sensitive callback -> ALL refused with show_alert: true, ZERO backend calls
    for (let i = 0; i < protectedCallbacks.length; i++) {
      const cbId = `cq-attacker-${i}`;
      await bot.handleUpdate({
        update_id: 20 + i,
        callback_query: {
          id: cbId,
          from: { id: attackerId, first_name: "Mallory" },
          data: protectedCallbacks[i],
          message: {
            message_id: 600 + i,
            chat: { id: sharedGroupId, type: "supergroup" },
            text: "Sensitive Prompt",
          },
        },
      });
      const ans = tgCalls.find((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === cbId);
      assert.ok(ans, `Expected answerCallbackQuery for ${protectedCallbacks[i]}`);
      assert.equal(ans.body.show_alert, true);
      assert.match(ans.body.text, /Only the workspace owner/i);
    }
    assert.equal(backendCalls.length, 0, "Non-owner callbacks must NEVER invoke vault-broker or android-bridge!");

    // 2. Owner taps vault:approve:<reqId> -> succeeds!
    await bot.handleUpdate({
      update_id: 30,
      callback_query: {
        id: "cq-owner-approve",
        from: { id: ownerId, first_name: "Owner" },
        data: `vault:approve:${reqId}`,
        message: {
          message_id: 700,
          chat: { id: sharedGroupId, type: "supergroup" },
          text: "Vault Login Request",
        },
      },
    });
    assert.equal(backendCalls.length, 1);
    assert.match(backendCalls[0].url, new RegExp(`/v1/login-requests/${reqId}/approve$`));

    // 3. Owner taps vault:reject:<reqId> -> succeeds!
    await bot.handleUpdate({
      update_id: 31,
      callback_query: {
        id: "cq-owner-reject",
        from: { id: ownerId, first_name: "Owner" },
        data: `vault:reject:${reqId}`,
        message: {
          message_id: 701,
          chat: { id: sharedGroupId, type: "supergroup" },
          text: "Vault Login Request",
        },
      },
    });
    assert.equal(backendCalls.length, 2);
    assert.match(backendCalls[1].url, new RegExp(`/v1/login-requests/${reqId}/reject$`));

    // 4. Owner taps vault:card:github.com -> succeeds!
    await bot.handleUpdate({
      update_id: 32,
      callback_query: {
        id: "cq-owner-card",
        from: { id: ownerId, first_name: "Owner" },
        data: "vault:card:github.com",
        message: {
          message_id: 702,
          chat: { id: sharedGroupId, type: "supergroup" },
          text: "Vault Menu",
        },
      },
    });
    assert.equal(backendCalls.length, 3);
    assert.deepEqual(backendCalls[2].body, { site: "github.com", notify: false });

    // 5. Owner taps phone:open -> succeeds!
    await bot.handleUpdate({
      update_id: 33,
      callback_query: {
        id: "cq-owner-phone",
        from: { id: ownerId, first_name: "Owner" },
        data: "phone:open",
        message: {
          message_id: 703,
          chat: { id: sharedGroupId, type: "supergroup" },
          text: "Phone Menu",
        },
      },
    });
    assert.equal(backendCalls.length, 7);
    assert.match(backendCalls[3].url, /\/health$/);
    assert.match(backendCalls[4].url, /\/v1\/phone\/sessions$/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("CRITICAL SECURITY: owner-only gating on /phone install and phone:apps / phone:install_approve:* / phone:install_reject:* callbacks", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const ownerId = 900001;
  const attackerId = 404004;
  const sharedGroupId = -100705555;
  bot.setGroupTrustMode(sharedGroupId, "shared");

  const instReqId = "inst_0123456789abcdef01234567";
  const fakeSha = "a".repeat(64);
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const phoneCalls = [];
  let nextMsgId = 6000;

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
    if (u.startsWith("http://android-bridge.local:3240")) {
      phoneCalls.push({
        url: u,
        method: opts.method || "GET",
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      if (u.endsWith("/v1/phone/install-requests") && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        return new Response(
          JSON.stringify({
            requestId: instReqId,
            status: "pending_approval",
            url: body.url,
            host: "f-droid.org",
            label: body.label || "F-Droid.apk",
            expiresAt: "2026-11-24T10:05:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/phone/apps")) {
        return new Response(
          JSON.stringify({ ok: true, packages: ["com.aurora.store", "org.fdroid.fdroid"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/phone/sessions") && opts.method === "POST") {
        return new Response(
          JSON.stringify({
            sessionToken: "sess_live_token_1234567890abcdef",
            viewerPath: "/phone/s/sess_live_token_1234567890abcdef",
            expiresAt: "2026-11-24T10:10:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith(`/v1/phone/install-requests/${instReqId}/approve`)) {
        return new Response(
          JSON.stringify({
            ok: true,
            requestId: instReqId,
            status: "installed",
            sha256: fakeSha,
            bytes: 10 * 1024 * 1024,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith(`/v1/phone/install-requests/${instReqId}/reject`)) {
        return new Response(
          JSON.stringify({
            ok: true,
            requestId: instReqId,
            status: "rejected",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    // 1. Non-owner tries /phone install in shared group -> blocked, zero backend calls
    await bot.handleUpdate({
      update_id: 50,
      message: {
        message_id: 501,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: attackerId, first_name: "Mallory" },
        text: "/phone install https://f-droid.org/F-Droid.apk F-Droid",
      },
    });
    assert.equal(phoneCalls.length, 0);
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can access/);

    // 2. Non-owner taps phone:apps, phone:install_approve:*, phone:install_reject:* -> ALL refused with show_alert: true
    const attackerCallbacks = [
      "phone:apps",
      `phone:install_approve:${instReqId}`,
      `phone:install_reject:${instReqId}`,
    ];
    for (let i = 0; i < attackerCallbacks.length; i++) {
      const cbId = `cq-phone-attacker-${i}`;
      await bot.handleUpdate({
        update_id: 51 + i,
        callback_query: {
          id: cbId,
          from: { id: attackerId, first_name: "Mallory" },
          data: attackerCallbacks[i],
          message: {
            message_id: 800 + i,
            chat: { id: sharedGroupId, type: "supergroup" },
            text: "Confirm Android App Install",
          },
        },
      });
      const ans = tgCalls.find((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === cbId);
      assert.ok(ans, `Expected answerCallbackQuery for ${attackerCallbacks[i]}`);
      assert.equal(ans.body.show_alert, true);
      assert.match(ans.body.text, /Only the workspace owner/i);
    }
    assert.equal(phoneCalls.length, 0, "Non-owner must NEVER trigger android-bridge install endpoints!");

    // 3. Owner runs /phone install https://f-droid.org/F-Droid.apk F-Droid -> creates install request & pops confirmation card
    await bot.handleUpdate({
      update_id: 60,
      message: {
        message_id: 601,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/phone install https://f-droid.org/F-Droid.apk F-Droid",
      },
    });
    assert.equal(phoneCalls.length, 1);
    assert.equal(phoneCalls[0].method, "POST");
    assert.equal(phoneCalls[0].body.url, "https://f-droid.org/F-Droid.apk");
    assert.equal(phoneCalls[0].body.label, "F-Droid");
    const confirmMsg = tgCalls.at(-1);
    assert.match(confirmMsg.body.text, /https:\/\/f-droid\.org\/F-Droid\.apk/);
    assert.match(confirmMsg.body.text, /f-droid\.org/);
    assert.equal(
      confirmMsg.body.reply_markup.inline_keyboard[0][0].callback_data,
      `phone:install_approve:${instReqId}`,
    );
    assert.equal(
      confirmMsg.body.reply_markup.inline_keyboard[0][1].callback_data,
      `phone:install_reject:${instReqId}`,
    );

    // 4. Owner taps phone:apps -> edits existing card in place with direct Open Screen URL button
    const sendCountBeforeApps = tgCalls.filter((c) => c.method === "sendMessage").length;
    await bot.handleUpdate({
      update_id: 61,
      callback_query: {
        id: "cq-owner-apps",
        from: { id: ownerId, first_name: "Owner" },
        data: "phone:apps",
        message: {
          message_id: 901,
          chat: { id: ownerId, type: "private" },
          text: "Android Phone Bridge",
        },
      },
    });
    assert.equal(
      tgCalls.filter((c) => c.method === "sendMessage").length,
      sendCountBeforeApps,
      "phone:apps must edit the existing card in place rather than posting a new card",
    );
    assert.ok(phoneCalls.some((c) => /\/v1\/phone\/apps$/.test(c.url)));
    const appsEdit = tgCalls.find(
      (c) => c.method === "editMessageText" && c.body.message_id === 901 && /org\.fdroid\.fdroid/.test(c.body.text),
    );
    assert.ok(appsEdit, "Expected installed apps list edited in place on message 901");
    assert.match(appsEdit.body.text, /com\.aurora\.store/);
    const openBtn = appsEdit.body.reply_markup.inline_keyboard[0][0];
    assert.match(openBtn.url || "", /\/phone\/s\//, "Open Live Android Screen must be a direct URL button");

    // 5. Owner taps phone:install_approve:<reqId> -> approves and updates message with SHA-256
    await bot.handleUpdate({
      update_id: 62,
      callback_query: {
        id: "cq-owner-install-approve",
        from: { id: ownerId, first_name: "Owner" },
        data: `phone:install_approve:${instReqId}`,
        message: {
          message_id: 902,
          chat: { id: ownerId, type: "private" },
          text: "Confirm Android App Install",
        },
      },
    });
    assert.ok(phoneCalls.some((c) => new RegExp(`/v1/phone/install-requests/${instReqId}/approve$`).test(c.url)));
    const finalEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(finalEdit);
    assert.match(finalEdit.body.text, /Installed/);
    assert.match(finalEdit.body.text, new RegExp(fakeSha));

    // 6. Owner taps phone:install_reject:<reqId> -> rejects and updates message
    await bot.handleUpdate({
      update_id: 63,
      callback_query: {
        id: "cq-owner-install-reject",
        from: { id: ownerId, first_name: "Owner" },
        data: `phone:install_reject:${instReqId}`,
        message: {
          message_id: 903,
          chat: { id: ownerId, type: "private" },
          text: "Confirm Android App Install",
        },
      },
    });
    assert.equal(phoneCalls.length, 5);
    assert.match(phoneCalls[4].url, new RegExp(`/v1/phone/install-requests/${instReqId}/reject$`));
    const rejectEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(rejectEdit);
    assert.match(rejectEdit.body.text, /rejected/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/help lists /vault, /phone, /web, /trustmode, and /proposals", async () => {
  const ownerId = 900001;
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      tgCalls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true, data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await bot.handleUpdate({
      update_id: 40,
      message: {
        message_id: 400,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/help",
      },
    });
    const helpText = tgCalls.find((c) => c.method === "sendMessage")?.body?.text || "";
    assert.match(helpText, /\/vault/);
    assert.match(helpText, /\/phone/);
    assert.match(helpText, /\/web/);
    assert.match(helpText, /\/trustmode/);
    assert.match(helpText, /\/proposals/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("POST /internal/vault-event enforces Bearer auth and pushes interactive Login Card (including Android viewer button)", async () => {
  const http = await import("node:http");
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const phoneCalls = [];
  let nextMsgId = 7000;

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
    if (u.startsWith("http://android-bridge.local:3240")) {
      phoneCalls.push({
        url: u,
        method: opts.method || "GET",
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      if (u.endsWith("/v1/phone/sessions")) {
        return new Response(
          JSON.stringify({
            sessionToken: "sess_ig_1234567890abcdef1234567890abcdef",
            viewerPath: "/phone/s/sess_ig_1234567890abcdef1234567890abcdef",
            expiresAt: "2026-11-25T12:10:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
    }
    return origFetch(url, opts);
  };

  const server = http.createServer(bot.handleNeoAuthRequest);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Missing Bearer token -> 401
    const noAuthRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "login_request", site: "instagram.com" }),
    });
    assert.equal(noAuthRes.status, 401);

    // 2. Wrong Bearer token -> 401
    const badAuthRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token-value",
      },
      body: JSON.stringify({ type: "login_request", site: "instagram.com" }),
    });
    assert.equal(badAuthRes.status, 401);
    assert.equal(tgCalls.length, 0, "Unauthorized requests must never send Telegram cards");

    // 3. Valid unsaved Instagram/Android login event -> sends Open Secure Login Card + Open Live Android Screen
    const igCardUrl = "https://sandbox.example.sslip.io/vault/card/tok_ig_card_1234567890";
    const igRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.VAULT_BROKER_TOKEN}`,
      },
      body: JSON.stringify({
        type: "login_request",
        requestId: "req_111122223333444455556666",
        site: "instagram.com",
        handleId: null,
        username: "",
        hasSavedCredential: false,
        hasTotp: false,
        cardUrl: igCardUrl,
        reason: "Log into Instagram on Android",
        surface: "android",
      }),
    });
    assert.equal(igRes.status, 200);
    const igJson = await igRes.json();
    assert.equal(igJson.ok, true);
    assert.equal(igJson.surface, "android");
    assert.equal(igJson.hasAndroidViewer, true);

    assert.equal(phoneCalls.length, 1);
    assert.match(phoneCalls[0].url, /\/v1\/phone\/sessions$/);
    assert.deepEqual(phoneCalls[0].body, { ttlSeconds: 600 });

    const igMsg = tgCalls.at(-1);
    assert.equal(igMsg.body.chat_id, 900001);
    assert.match(igMsg.body.text, /Login Required:/);
    assert.match(igMsg.body.text, /instagram\.com/);
    const igKb = igMsg.body.reply_markup.inline_keyboard;
    assert.equal(igKb[0][0].text, "🔐 Open Secure Login Card");
    assert.equal(igKb[0][0].url, igCardUrl);
    assert.equal(igKb[1][0].text, "📱 Open Live Android Screen");
    assert.equal(
      igKb[1][0].url,
      "https://sandbox.example.sslip.io/phone/s/sess_ig_1234567890abcdef1234567890abcdef",
    );

    // 4. Valid saved web login event -> Approve/Reject + optional Update Credentials button, NO Android viewer call
    const reqId = "req_abcdef0123456789abcdef01";
    const updateCardUrl = "https://sandbox.example.sslip.io/vault/card/tok_update_1234567890";
    const webRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.VAULT_BROKER_TOKEN}`,
      },
      body: JSON.stringify({
        type: "login_request",
        requestId: reqId,
        site: "work.mercor.com",
        handleId: "work-mercor-com-mike",
        username: "mike@mercor.expert",
        hasSavedCredential: true,
        hasTotp: true,
        cardUrl: updateCardUrl,
        reason: "Open Dawn Studio",
        surface: "web",
      }),
    });
    assert.equal(webRes.status, 200);
    assert.equal(phoneCalls.length, 1, "Web login events should not mint Android viewer sessions");
    const webMsg = tgCalls.at(-1);
    assert.equal(webMsg.body.chat_id, 900001);
    assert.match(webMsg.body.text, /work\.mercor\.com/);
    assert.match(webMsg.body.text, /mike@mercor\.expert/);
    const webKb = webMsg.body.reply_markup.inline_keyboard;
    assert.equal(webKb[0][0].text, "✅ Approve 1-Time Autofill");
    assert.equal(webKb[0][0].callback_data, `vault:approve:${reqId}`);
    assert.equal(webKb[0][1].text, "❌ Reject");
    assert.equal(webKb[0][1].callback_data, `vault:reject:${reqId}`);
    assert.equal(webKb[1][0].text, "🔐 Update Credentials (Vault Card)");
    assert.equal(webKb[1][0].url, updateCardUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = origFetch;
  }
});

test("/web enforces owner-only auth and mints signed /?t=<token> Web UI link validated by :8090", async () => {
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });

  const ownerId = 900001;
  const nonOwnerId = 202002;
  const sharedGroupId = -100709999;
  bot.setGroupTrustMode(sharedGroupId, "shared");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  let nextMsgId = 8000;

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
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    // 1. Non-owner in shared group tries /web -> blocked
    await bot.handleUpdate({
      update_id: 80,
      message: {
        message_id: 801,
        chat: { id: sharedGroupId, type: "supergroup" },
        from: { id: nonOwnerId, first_name: "Bob" },
        text: "/web",
      },
    });
    assert.match(tgCalls.at(-1).body.text, /Only the workspace owner can access/);
    assert.equal(tgCalls.at(-1).body.reply_markup, undefined);

    // 2. Owner runs /web -> gets signed https://PUBLIC_HOST/?t=<token> button
    await bot.handleUpdate({
      update_id: 81,
      message: {
        message_id: 802,
        chat: { id: ownerId, type: "private" },
        from: { id: ownerId, first_name: "Owner" },
        text: "/web",
      },
    });
    const webMsg = tgCalls.at(-1);
    const btn = webMsg.body.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.text, "🌐 Open OmniSeed Workspace");
    const parsedUrl = new URL(btn.web_app.url);
    assert.equal(btn.url, undefined);
    assert.equal(parsedUrl.origin, "https://sandbox.example.sslip.io");
    assert.equal(parsedUrl.pathname, "/");
    const token = parsedUrl.searchParams.get("t");
    assert.ok(token, "Expected signed token query param t");

    // 3. :8090 validates /?t=<token>, sets HttpOnly neo_auth cookie, and redirects to /
    let status = 0;
    let headers = {};
    bot.handleNeoAuthRequest(
      { method: "GET", url: `/?t=${encodeURIComponent(token)}`, headers: {} },
      {
        writeHead(code, hdrs) {
          status = code;
          headers = hdrs;
        },
        end() {},
      },
    );
    assert.equal(status, 302);
    assert.equal(headers.Location, "/");
    assert.match(
      headers["Set-Cookie"],
      /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
    );

    // 4. Replaying same token is rejected with 403
    let replayStatus = 0;
    bot.handleNeoAuthRequest(
      { method: "GET", url: `/?t=${encodeURIComponent(token)}`, headers: {} },
      {
        writeHead(code) {
          replayStatus = code;
        },
        end() {},
      },
    );
    assert.equal(replayStatus, 403);

    // 5. Cookie passes /auth-check
    const cookiePair = headers["Set-Cookie"].split(";")[0];
    let checkStatus = 0;
    bot.handleNeoAuthRequest(
      { method: "GET", url: "/auth-check", headers: { cookie: cookiePair } },
      {
        writeHead(code) {
          checkStatus = code;
        },
        end() {},
      },
    );
    assert.equal(checkStatus, 200);

    // 6. /web?t=<freshToken> also sets cookie and redirects to /
    const freshToken = bot.mintNeoToken(ownerId);
    let webPathStatus = 0;
    let webPathHeaders = {};
    bot.handleNeoAuthRequest(
      { method: "GET", url: `/web?t=${encodeURIComponent(freshToken)}`, headers: {} },
      {
        writeHead(code, hdrs) {
          webPathStatus = code;
          webPathHeaders = hdrs;
        },
        end() {},
      },
    );
    assert.equal(webPathStatus, 302);
    assert.equal(webPathHeaders.Location, "/");
    assert.match(webPathHeaders["Set-Cookie"], /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("POST /internal/vault-event routes scoped actor cards strictly to that actor's paired Telegram chat (never leaking to owner) and allows private-DM scoped actor approval", async () => {
  const http = await import("node:http");
  bot.setBotIdentity({ id: 555000, username: "omos_one_bot" });
  bot.clearFleetActorCacheForTests();

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const vaultCalls = [];
  let nextMsgId = 9000;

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
    if (u.endsWith("/api/host/actors")) {
      return new Response(
        JSON.stringify({
          actors: [
            {
              actorId: "alice-chen",
              name: "Alice Chen",
              role: "member",
              fleetRole: "member",
              status: "active",
              channels: { telegramId: "777001" },
            },
            {
              actorId: "bob-unpaired",
              name: "Bob Unpaired",
              role: "member",
              fleetRole: "member",
              status: "active",
              channels: { telegramId: null },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/api/host/actors/by-channel/telegram/777001")) {
      return new Response(
        JSON.stringify({
          actor: {
            actorId: "alice-chen",
            name: "Alice Chen",
            role: "member",
            fleetRole: "member",
            status: "active",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.startsWith("http://vault-broker.local:3230")) {
      vaultCalls.push({
        url: u,
        method: opts.method || "GET",
        headers: opts.headers || {},
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      return new Response(
        JSON.stringify({ requestId: "req_1234567890abcdef12345678", status: "filled" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  const server = http.createServer(bot.handleNeoAuthRequest);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Scoped actor with paired Telegram ID -> card goes STRICTLY to 777001 (NOT owner 900001!)
    const aliceCardUrl = "https://sandbox.example.sslip.io/vault/card/tok_alice_1234567890";
    const aliceRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.VAULT_BROKER_TOKEN}`,
      },
      body: JSON.stringify({
        type: "login_request",
        requestId: "req_1234567890abcdef12345678",
        site: "jobserve.com",
        hasSavedCredential: false,
        cardUrl: aliceCardUrl,
        reason: "Sign in to JobServe",
        surface: "web",
        namespace: "personal/alice-chen",
        ownerActorId: "alice-chen",
      }),
    });
    assert.equal(aliceRes.status, 200);
    const aliceJson = await aliceRes.json();
    assert.equal(aliceJson.notified, true);
    assert.equal(aliceJson.targetChatId, 777001);
    assert.equal(aliceJson.targetActorId, "alice-chen");
    assert.equal(tgCalls.length, 1);
    assert.equal(tgCalls[0].body.chat_id, 777001);
    assert.equal(tgCalls[0].body.reply_markup.inline_keyboard[0][0].url, aliceCardUrl);

    // 2. Unpaired scoped actor -> NOT sent to owner 900001! Zero cross-tenant card leakage!
    const bobRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.VAULT_BROKER_TOKEN}`,
      },
      body: JSON.stringify({
        type: "login_request",
        requestId: "req_abcdef1234567890abcdef12",
        site: "portal.example.com",
        hasSavedCredential: false,
        cardUrl: "https://sandbox.example.sslip.io/vault/card/tok_bob_1234567890",
        reason: "Sign in to portal",
        surface: "web",
        namespace: "personal/bob-unpaired",
        ownerActorId: "bob-unpaired",
      }),
    });
    assert.equal(bobRes.status, 200);
    const bobJson = await bobRes.json();
    assert.equal(bobJson.notified, false);
    assert.equal(bobJson.reason, "actor_telegram_not_paired");
    assert.equal(tgCalls.length, 1, "Unpaired employee Vault Card must NEVER leak to owner chat!");

    // 3. Company scope (ownerActorId: null) -> routes cleanly to workspace owner (900001)
    const companyRes = await origFetch(`${baseUrl}/internal/vault-event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.VAULT_BROKER_TOKEN}`,
      },
      body: JSON.stringify({
        type: "login_request",
        requestId: "req_fedcba9876543210fedcba98",
        site: "ops.example.com",
        hasSavedCredential: true,
        reason: "Company ops login",
        surface: "web",
        namespace: "company/ops",
        ownerActorId: null,
      }),
    });
    assert.equal(companyRes.status, 200);
    assert.equal(tgCalls.at(-1).body.chat_id, 900001);

    // 4. Paired scoped actor tapping Approve in private DM passes x-omos-actor-id strictly to vault-broker!
    await bot.handleUpdate({
      update_id: 950,
      callback_query: {
        id: "cq-alice-approve",
        from: { id: 777001, first_name: "Alice" },
        data: "vault:approve:req_1234567890abcdef12345678",
        message: {
          message_id: 9001,
          chat: { id: 777001, type: "private" },
          text: "Login Required: jobserve.com",
        },
      },
    });
    assert.equal(vaultCalls.length, 1);
    assert.equal(vaultCalls[0].headers["x-omos-actor-id"], "alice-chen");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
  }
});
