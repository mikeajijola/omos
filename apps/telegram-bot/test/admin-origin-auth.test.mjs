import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-admin-origin-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.PUBLIC_HOST = "example.com";
delete process.env.ADMIN_HOST;
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

const OWNER_ID = 900001;
const EMPLOYEE_HOST = "example.com";
const ADMIN_HOST = "admin.example.com";

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

async function withAuthServer(fn) {
  const server = http.createServer(bot.handleNeoAuthRequest);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("getAdminHost and isAdminHostRequest enforce strict host matching", () => {
  const prevAdmin = process.env.ADMIN_HOST;
  const prevPublic = process.env.PUBLIC_HOST;
  try {
    delete process.env.ADMIN_HOST;
    process.env.PUBLIC_HOST = "Example.COM";
    assert.equal(bot.getAdminHost(), "admin.example.com");
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "admin.example.com" } }),
      true,
    );
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "ADMIN.EXAMPLE.COM:443" } }),
      true,
    );
    assert.equal(
      bot.isAdminHostRequest({ headers: { host: "admin.example.com:443" } }),
      true,
    );
    assert.equal(
      bot.isAdminHostRequest({
        headers: { "x-forwarded-host": "example.com", host: "admin.example.com" },
      }),
      false,
    );
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "eviladmin.example.com" } }),
      false,
    );
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "admin.example.com.evil.com" } }),
      false,
    );

    process.env.ADMIN_HOST = "  Console.Corp.Example:443 ";
    assert.equal(bot.getAdminHost(), "console.corp.example");
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "console.corp.example" } }),
      true,
    );
    assert.equal(
      bot.isAdminHostRequest({ headers: { "x-forwarded-host": "admin.example.com" } }),
      false,
    );
  } finally {
    if (prevAdmin === undefined) delete process.env.ADMIN_HOST;
    else process.env.ADMIN_HOST = prevAdmin;
    if (prevPublic === undefined) delete process.env.PUBLIC_HOST;
    else process.env.PUBLIC_HOST = prevPublic;
  }
});

test("Zero cross-origin cookie acceptance between example.com (neo_auth) and admin.example.com (omos_admin_auth)", async () => {
  bot.resetWebLoginStateForTests();

  await withAuthServer(async (baseUrl) => {
    const empCookie = bot.mintNeoCookie(OWNER_ID);
    const adminCookie = bot.mintAdminCookie(OWNER_ID);

    // 1. Employee neo_auth works on example.com
    const empOnEmp = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": EMPLOYEE_HOST,
        cookie: `neo_auth=${empCookie}`,
      },
    });
    assert.equal(empOnEmp.status, 200);

    // 2. Employee neo_auth MUST BE REJECTED on admin.example.com (302 HTML / 403 API)
    const empOnAdminHtml = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": ADMIN_HOST,
        "x-forwarded-uri": "/fleet",
        "x-forwarded-method": "GET",
        accept: "text/html",
        cookie: `neo_auth=${empCookie}`,
      },
    });
    assert.equal(empOnAdminHtml.status, 302);
    assert.equal(empOnAdminHtml.headers.get("location"), "/auth/login?next=%2Ffleet");

    const empOnAdminApi = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": ADMIN_HOST,
        "x-forwarded-uri": "/api/fleet/status",
        accept: "application/json",
        cookie: `neo_auth=${empCookie}`,
      },
    });
    assert.equal(empOnAdminApi.status, 403);

    // Even if someone copies neo_auth value into omos_admin_auth cookie name, k="c" is rejected
    const forgedAdminCookie = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": ADMIN_HOST,
        "x-forwarded-uri": "/api/fleet/status",
        accept: "application/json",
        cookie: `omos_admin_auth=${empCookie}`,
      },
    });
    assert.equal(forgedAdminCookie.status, 403);

    // 3. Admin omos_admin_auth works on admin.example.com (with rolling refresh < 4h, no refresh > 4h)
    const adminOnAdminFresh = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": `${ADMIN_HOST}:443`,
        cookie: `omos_admin_auth=${adminCookie}`,
      },
    });
    assert.equal(adminOnAdminFresh.status, 200);
    assert.equal(adminOnAdminFresh.headers.get("set-cookie"), null);

    const agingAdminCookie = bot.mintAdminCookie(OWNER_ID, 2 * 3600 * 1000); // 2h left (< 4h)
    const adminOnAdminRoll = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": ADMIN_HOST,
        cookie: `omos_admin_auth=${agingAdminCookie}`,
      },
    });
    assert.equal(adminOnAdminRoll.status, 200);
    const rolledHeader = adminOnAdminRoll.headers.get("set-cookie") || "";
    assert.match(
      rolledHeader,
      /^omos_admin_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/,
    );
    assert.doesNotMatch(rolledHeader, /Domain=/i);

    // 4. Admin omos_admin_auth MUST BE REJECTED on example.com (302 HTML / 403 API)
    const adminOnEmpHtml = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": EMPLOYEE_HOST,
        "x-forwarded-uri": "/sessions",
        accept: "text/html",
        cookie: `omos_admin_auth=${adminCookie}`,
      },
    });
    assert.equal(adminOnEmpHtml.status, 302);
    assert.equal(adminOnEmpHtml.headers.get("location"), "/auth/login?next=%2Fsessions");

    const adminOnEmpApi = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": EMPLOYEE_HOST,
        "x-forwarded-uri": "/api/sessions",
        accept: "application/json",
        cookie: `omos_admin_auth=${adminCookie}`,
      },
    });
    assert.equal(adminOnEmpApi.status, 403);

    // Even if someone copies omos_admin_auth value into neo_auth cookie name, k="admin_c" is rejected
    const forgedEmpCookie = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": EMPLOYEE_HOST,
        "x-forwarded-uri": "/api/sessions",
        accept: "application/json",
        cookie: `neo_auth=${adminCookie}`,
      },
    });
    assert.equal(forgedEmpCookie.status, 403);
  });
});

test("/admin command is owner-only (DMs & groups), mints admin_t link for admin.example.com, and tokens cannot cross origins", async () => {
  bot.resetWebLoginStateForTests();

  const nonOwnerDmId = 777001;
  const groupNonOwnerId = 777002;
  const groupChatId = -100999888;
  bot.setDmUserAccess(nonOwnerDmId, "shared", { name: "SharedUser" });
  if (!bot.state.allowedGroupIds.includes(String(groupChatId))) {
    bot.state.allowedGroupIds.push(String(groupChatId));
  }
  bot.setGroupTrustMode(groupChatId, "shared");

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
    return origFetch(url, opts);
  };

  try {
    // 1. Non-owner in DM (even approved shared user) is blocked from /admin
    await bot.handleUpdate({
      update_id: 301,
      message: {
        message_id: 1,
        chat: { id: nonOwnerDmId, type: "private" },
        from: { id: nonOwnerDmId, first_name: "SharedUser" },
        text: "/admin",
      },
    });
    const dmBlock = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(dmBlock.body.text, /Owner-only|Only the workspace owner/);
    assert.equal(dmBlock.body.reply_markup, undefined);

    // 2. Non-owner in authorized shared group is blocked from /admin
    await bot.handleUpdate({
      update_id: 302,
      message: {
        message_id: 2,
        chat: { id: groupChatId, type: "supergroup", title: "Team" },
        from: { id: groupNonOwnerId, first_name: "Coworker" },
        text: "/admin",
      },
    });
    const grpBlock = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(grpBlock.body.text, /Only the workspace owner can access/);
    assert.equal(grpBlock.body.reply_markup, undefined);

    // 3. Owner gets /help listing /admin
    await bot.handleUpdate({
      update_id: 303,
      message: {
        message_id: 3,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Owner" },
        text: "/help",
      },
    });
    const helpReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(helpReply.body.text, /\/admin/);

    // 4. Owner runs /admin -> gets single-use 5-minute link to https://admin.example.com/?t=<admin_t>
    await bot.handleUpdate({
      update_id: 304,
      message: {
        message_id: 4,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Owner" },
        text: "/admin",
      },
    });
    const adminReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(adminReply.body.text, /Fleet Admin Console/);
    assert.match(adminReply.body.text, /8-hour isolated admin session/);
    const btnUrl = adminReply.body.reply_markup.inline_keyboard[0][0].url;
    const parsedUrl = new URL(btnUrl);
    assert.equal(parsedUrl.origin, `https://${ADMIN_HOST}`);
    assert.equal(parsedUrl.pathname, "/");
    const adminTok = parsedUrl.searchParams.get("t");
    assert.ok(adminTok);
    const decodedAdminTok = bot.verifyHmacToken(adminTok);
    assert.equal(decodedAdminTok?.k, "admin_t");
    assert.equal(decodedAdminTok?.u, OWNER_ID);

    // Also test getAdminSignedUrl directly
    const directAdminUrl = new URL(bot.getAdminSignedUrl(OWNER_ID));
    assert.equal(directAdminUrl.origin, `https://${ADMIN_HOST}`);
    assert.equal(bot.verifyHmacToken(directAdminUrl.searchParams.get("t"))?.k, "admin_t");

    await withAuthServer(async (baseUrl) => {
      // 5. admin_t MUST BE REJECTED (403) on employee host example.com
      const adminTokOnEmp = await origFetch(`${baseUrl}/?t=${encodeURIComponent(adminTok)}`, {
        redirect: "manual",
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(adminTokOnEmp.status, 403);
      assert.equal(adminTokOnEmp.headers.get("set-cookie"), null);

      // 6. admin_t ACCEPTED on admin.example.com -> 302 to /, sets 8h host-only omos_admin_auth cookie
      const adminTokOnAdmin = await origFetch(`${baseUrl}/?t=${encodeURIComponent(adminTok)}`, {
        redirect: "manual",
        headers: { "x-forwarded-host": ADMIN_HOST },
      });
      assert.equal(adminTokOnAdmin.status, 302);
      assert.equal(adminTokOnAdmin.headers.get("location"), "/");
      const setCookie = adminTokOnAdmin.headers.get("set-cookie") || "";
      assert.match(
        setCookie,
        /^omos_admin_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/,
      );
      assert.doesNotMatch(setCookie, /Domain=/i);

      // Single-use: replaying admin_t fails with 403
      const adminTokReplay = await origFetch(`${baseUrl}/?t=${encodeURIComponent(adminTok)}`, {
        redirect: "manual",
        headers: { "x-forwarded-host": ADMIN_HOST },
      });
      assert.equal(adminTokReplay.status, 403);

      // 7. Employee /web token (k="t") MUST BE REJECTED (403) on admin.example.com
      const empTok = bot.mintNeoToken(OWNER_ID);
      const empTokOnAdmin = await origFetch(`${baseUrl}/?t=${encodeURIComponent(empTok)}`, {
        redirect: "manual",
        headers: { "x-forwarded-host": ADMIN_HOST },
      });
      assert.equal(empTokOnAdmin.status, 403);
      assert.equal(empTokOnAdmin.headers.get("set-cookie"), null);

      // Still valid on employee host example.com
      const empTokOnEmp = await origFetch(`${baseUrl}/?t=${encodeURIComponent(empTok)}`, {
        redirect: "manual",
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(empTokOnEmp.status, 302);
      assert.match(
        empTokOnEmp.headers.get("set-cookie") || "",
        /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
      );
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Full 1-tap Admin Sign-In flow on admin.example.com: distinct Telegram card, cross-origin claim replay blocked, 8h cookie, logout, and /revoke invalidates both", async () => {
  bot.resetWebLoginStateForTests();

  const intruderId = 303003;
  const origFetch = globalThis.fetch;
  const tgCalls = [];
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
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // 1. GET /auth/login on admin.example.com renders dedicated Fleet Admin branding
      const empCookie = bot.mintNeoCookie(OWNER_ID);
      const loginPageRes = await origFetch(`${baseUrl}/auth/login?next=%2Fagents`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          // Employee cookie MUST NOT auto-redirect on admin host!
          cookie: `neo_auth=${empCookie}`,
        },
      });
      assert.equal(loginPageRes.status, 200);
      const html = await loginPageRes.text();
      assert.match(html, /OmniSeed Fleet Admin/);
      assert.match(html, /Company Admin sign-in required \(8-hour isolated session\)\./);
      assert.match(html, /Approve Admin Sign-In in Telegram/);
      assert.match(html, /Or send <code>\/admin<\/code> in Telegram for a one-tap link\./);

      // 2. POST /auth/request on admin.example.com sends distinct Fleet Admin Telegram card
      const reqRes = await origFetch(`${baseUrl}/auth/request`, {
        method: "POST",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.77",
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/131.0",
        },
        body: JSON.stringify({ next: "/agents" }),
      });
      assert.equal(reqRes.status, 200);
      const adminReq = await reqRes.json();
      assert.equal(adminReq.ok, true);

      const adminCard = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      assert.equal(adminCard.body.chat_id, OWNER_ID);
      assert.match(adminCard.body.text, /🛡️ <b>Fleet Admin Console Sign-In \(8h\)<\/b>/);
      assert.match(adminCard.body.text, new RegExp(adminReq.code));

      // Also create an employee login request on example.com to test cross-origin replay both ways
      const empReqRes = await origFetch(`${baseUrl}/auth/request`, {
        method: "POST",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.78",
        },
        body: JSON.stringify({ next: "/workspace" }),
      });
      assert.equal(empReqRes.status, 200);
      const empReq = await empReqRes.json();
      const empCard = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      assert.match(empCard.body.text, /Web Workspace Sign-In Request/);

      // 3. Non-owner trying to approve admin login in Telegram is rejected
      await bot.handleUpdate({
        update_id: 401,
        callback_query: {
          id: "cq-intruder-admin",
          from: { id: intruderId, first_name: "Mallory" },
          data: `weblogin:approve:${adminReq.id}`,
          message: {
            message_id: adminCard.message_id,
            chat: { id: OWNER_ID, type: "private" },
            text: adminCard.body.text,
          },
        },
      });
      const intruderAns = tgCalls.filter((c) => c.method === "answerCallbackQuery").at(-1);
      assert.equal(intruderAns.body.show_alert, true);

      // 4. Owner approves BOTH requests in Telegram
      await bot.handleUpdate({
        update_id: 402,
        callback_query: {
          id: "cq-owner-admin-approve",
          from: { id: OWNER_ID, first_name: "Owner" },
          data: `weblogin:approve:${adminReq.id}`,
          message: {
            message_id: adminCard.message_id,
            chat: { id: OWNER_ID, type: "private" },
            text: adminCard.body.text,
          },
        },
      });
      const adminApproveEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
      assert.match(adminApproveEdit.body.text, /Fleet Admin sign-in approved/);
      assert.match(adminApproveEdit.body.text, /8-hour isolated session/);

      await bot.handleUpdate({
        update_id: 403,
        callback_query: {
          id: "cq-owner-emp-approve",
          from: { id: OWNER_ID, first_name: "Owner" },
          data: `weblogin:approve:${empReq.id}`,
          message: {
            message_id: empCard.message_id,
            chat: { id: OWNER_ID, type: "private" },
            text: empCard.body.text,
          },
        },
      });

      // 5. Cross-origin claim replay MUST BE REJECTED (403) in both directions!
      const crossStatusEmpOnAdmin = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(empReq.id)}&claim=${encodeURIComponent(empReq.claim)}`,
        { headers: { "x-forwarded-host": ADMIN_HOST } },
      );
      assert.equal(crossStatusEmpOnAdmin.status, 403);

      const crossCompleteEmpOnAdmin = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(empReq.id)}&claim=${encodeURIComponent(empReq.claim)}`,
        { redirect: "manual", headers: { "x-forwarded-host": ADMIN_HOST } },
      );
      assert.equal(crossCompleteEmpOnAdmin.status, 403);
      assert.equal(crossCompleteEmpOnAdmin.headers.get("set-cookie"), null);

      const crossCompleteAdminOnEmp = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(adminReq.id)}&claim=${encodeURIComponent(adminReq.claim)}`,
        { redirect: "manual", headers: { "x-forwarded-host": EMPLOYEE_HOST } },
      );
      assert.equal(crossCompleteAdminOnEmp.status, 403);
      assert.equal(crossCompleteAdminOnEmp.headers.get("set-cookie"), null);

      // 6. Valid /auth/complete on matching origins sets respective isolated cookies
      const adminCompleteRes = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(adminReq.id)}&claim=${encodeURIComponent(adminReq.claim)}`,
        { redirect: "manual", headers: { "x-forwarded-host": ADMIN_HOST } },
      );
      assert.equal(adminCompleteRes.status, 302);
      assert.equal(adminCompleteRes.headers.get("location"), "/agents");
      const adminSetCookie = adminCompleteRes.headers.get("set-cookie") || "";
      assert.match(
        adminSetCookie,
        /^omos_admin_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/,
      );
      assert.doesNotMatch(adminSetCookie, /Domain=/i);

      const adminCookiePair = adminSetCookie.split(";")[0];
      const adminCookieVal = adminCookiePair.slice("omos_admin_auth=".length);
      const parsedAdminCookie = bot.verifyHmacToken(adminCookieVal);
      assert.equal(parsedAdminCookie?.k, "admin_c");
      assert.equal(parsedAdminCookie?.u, OWNER_ID);
      const adminTtlMs = parsedAdminCookie.exp - Date.now();
      assert.ok(adminTtlMs > 7 * 3600 * 1000 && adminTtlMs <= 8 * 3600 * 1000 + 5000);

      // Single-use: second /auth/complete returns 410
      const adminReplayComplete = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(adminReq.id)}&claim=${encodeURIComponent(adminReq.claim)}`,
        { redirect: "manual", headers: { "x-forwarded-host": ADMIN_HOST } },
      );
      assert.equal(adminReplayComplete.status, 410);

      // Complete employee request on example.com too
      const empCompleteRes = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(empReq.id)}&claim=${encodeURIComponent(empReq.claim)}`,
        { redirect: "manual", headers: { "x-forwarded-host": EMPLOYEE_HOST } },
      );
      assert.equal(empCompleteRes.status, 302);
      const empSetCookie = empCompleteRes.headers.get("set-cookie") || "";
      const empCookiePair = empSetCookie.split(";")[0];

      // Valid admin cookie visiting admin.example.com/auth/login auto-redirects to safeNext
      const adminAlreadySignedIn = await origFetch(`${baseUrl}/auth/login?next=%2Ffleet`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          cookie: adminCookiePair,
        },
      });
      assert.equal(adminAlreadySignedIn.status, 302);
      assert.equal(adminAlreadySignedIn.headers.get("location"), "/fleet");

      // 7. Logout on admin.example.com clears ONLY omos_admin_auth (Max-Age=0, NO Domain=)
      const adminLogoutRes = await origFetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        redirect: "manual",
        headers: { "x-forwarded-host": ADMIN_HOST },
      });
      assert.equal(adminLogoutRes.status, 302);
      assert.equal(adminLogoutRes.headers.get("location"), "/auth/login");
      const logoutSetCookie = adminLogoutRes.headers.get("set-cookie") || "";
      assert.match(
        logoutSetCookie,
        /^omos_admin_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/,
      );
      assert.doesNotMatch(logoutSetCookie, /Domain=/i);

      // 8. Both cookies currently pass on their own origins before /revoke
      assert.equal(
        (
          await origFetch(`${baseUrl}/auth-check`, {
            headers: { "x-forwarded-host": ADMIN_HOST, cookie: adminCookiePair },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await origFetch(`${baseUrl}/auth-check`, {
            headers: { "x-forwarded-host": EMPLOYEE_HOST, cookie: empCookiePair },
          })
        ).status,
        200,
      );

      // 9. /revoke instantly invalidates BOTH omos_admin_auth AND neo_auth cookies!
      await bot.handleUpdate({
        update_id: 404,
        message: {
          message_id: 700,
          chat: { id: OWNER_ID, type: "private" },
          from: { id: OWNER_ID, first_name: "Owner" },
          text: "/revoke",
        },
      });

      assert.equal(
        (
          await origFetch(`${baseUrl}/auth-check`, {
            headers: {
              "x-forwarded-host": ADMIN_HOST,
              "x-forwarded-uri": "/api/fleet",
              accept: "application/json",
              cookie: adminCookiePair,
            },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await origFetch(`${baseUrl}/auth-check`, {
            headers: {
              "x-forwarded-host": EMPLOYEE_HOST,
              "x-forwarded-uri": "/api/sessions",
              accept: "application/json",
              cookie: empCookiePair,
            },
          })
        ).status,
        403,
      );
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
