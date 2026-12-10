import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-web-login-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.PUBLIC_HOST = "workspace.example.com";
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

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

test("/auth-check redirects browser HTML requests to /auth/login (preventing open redirects) while keeping API/WS on 403", async () => {
  bot.resetWebLoginStateForTests();

  await withAuthServer(async (baseUrl) => {
    // 1. Browser HTML navigation to /sessions/abc?tab=1 -> 302 to /auth/login?next=...
    const htmlRes = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "x-forwarded-uri": "/sessions/abc?tab=1",
        "x-forwarded-method": "GET",
      },
    });
    assert.equal(htmlRes.status, 302);
    assert.equal(
      htmlRes.headers.get("location"),
      "/auth/login?next=%2Fsessions%2Fabc%3Ftab%3D1",
    );

    // 2. Open redirect attempt via //evil.com is clamped safely to /
    const evilRes = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        accept: "text/html",
        "x-forwarded-uri": "//evil.com/phish",
      },
    });
    assert.equal(evilRes.status, 302);
    assert.equal(evilRes.headers.get("location"), "/auth/login?next=%2F");

    // Direct sanitizeNextPath edge cases
    assert.equal(bot.sanitizeNextPath("//evil.com"), "/");
    assert.equal(bot.sanitizeNextPath("/\\evil.com"), "/");
    assert.equal(bot.sanitizeNextPath("https://evil.com"), "/");
    assert.equal(bot.sanitizeNextPath("/auth/login"), "/");
    assert.equal(bot.sanitizeNextPath("/chat?room=1#top"), "/chat?room=1#top");

    // 3. API request (even with Accept: text/html) -> 403 plain text
    const apiHtmlRes = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        accept: "text/html",
        "x-forwarded-uri": "/api/sessions",
      },
    });
    assert.equal(apiHtmlRes.status, 403);

    // 4. WebSocket path -> 403 plain text
    const wsRes = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        accept: "text/html",
        "x-forwarded-uri": "/websockify",
      },
    });
    assert.equal(wsRes.status, 403);

    // 5. Non-HTML API/fetch request -> 403 plain text
    const jsonRes = await fetch(`${baseUrl}/auth-check`, {
      redirect: "manual",
      headers: {
        accept: "application/json",
        "x-forwarded-uri": "/",
      },
    });
    assert.equal(jsonRes.status, 403);
  });
});

test("GET /auth/login renders clean sign-in HTML and auto-redirects if already signed in", async () => {
  bot.resetWebLoginStateForTests();

  await withAuthServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/auth/login?next=%2Fworkspace%3Fview%3D1`, {
      redirect: "manual",
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/html/);
    const html = await res.text();
    assert.match(html, /OmniSeedOS Workspace/);
    assert.match(html, /Owner sign-in required to access your private workspace\./);
    assert.match(html, /Approve in Telegram/);
    assert.match(html, /Check Telegram on your phone and tap Approve/);
    assert.match(html, /\/web/);
    assert.match(html, /\/auth\/request/);
    assert.match(html, /\/auth\/status/);
    assert.match(html, /\/auth\/complete/);
    // No external CDN dependencies
    assert.doesNotMatch(html, /https?:\/\/cdn|fonts\.googleapis\.com/i);

    // Valid cookie visiting /auth/login redirects straight to safe next
    const validCookie = bot.mintNeoCookie(900001);
    const signedInRes = await fetch(`${baseUrl}/auth/login?next=%2Fworkspace`, {
      redirect: "manual",
      headers: { cookie: `neo_auth=${validCookie}` },
    });
    assert.equal(signedInRes.status, 302);
    assert.equal(signedInRes.headers.get("location"), "/workspace");
  });
});

test("Full 1-tap Telegram Approve flow: request -> pending -> owner approve -> complete 30-day cookie -> single-use consumed -> rolling refresh -> logout", async () => {
  bot.resetWebLoginStateForTests();

  const ownerId = 900001;
  const intruderId = 202002;
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  let nextMsgId = 5000;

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
      // 1. Browser submits POST /auth/request
      const reqRes = await origFetch(`${baseUrl}/auth/request`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.42",
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36",
        },
        body: JSON.stringify({ next: "/sessions/demo" }),
      });
      assert.equal(reqRes.status, 200);
      const reqJson = await reqRes.json();
      assert.equal(reqJson.ok, true);
      assert.match(reqJson.id, /^[a-f0-9]{32}$/);
      assert.ok(reqJson.claim && reqJson.claim.length >= 20);
      assert.match(reqJson.code, /^\d{4}$/);
      assert.equal(reqJson.expiresInSec, 180);

      // Verify Telegram notification sent to owner with code & Approve/Deny buttons
      const sendCall = tgCalls.find((c) => c.method === "sendMessage");
      assert.ok(sendCall, "Expected Telegram sendMessage to owner");
      assert.equal(sendCall.body.chat_id, ownerId);
      assert.match(sendCall.body.text, /Web Workspace Sign-In Request/);
      assert.match(sendCall.body.text, new RegExp(reqJson.code));
      assert.match(sendCall.body.text, /203\.0\.113\.42/);
      assert.match(sendCall.body.text, /Chrome on macOS/);
      const kb = sendCall.body.reply_markup.inline_keyboard[0];
      assert.equal(kb[0].callback_data, `weblogin:approve:${reqJson.id}`);
      assert.equal(kb[1].callback_data, `weblogin:deny:${reqJson.id}`);

      // 2. Polling status with right claim -> pending; wrong claim -> 403; unknown id -> 404
      const pendingRes = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
      );
      assert.equal(pendingRes.status, 200);
      assert.deepEqual(await pendingRes.json(), { status: "pending" });

      const wrongClaimStatus = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(reqJson.id)}&claim=wrong-claim-secret`,
      );
      assert.equal(wrongClaimStatus.status, 403);

      const unknownStatus = await origFetch(
        `${baseUrl}/auth/status?id=00000000000000000000000000000000&claim=${encodeURIComponent(reqJson.claim)}`,
      );
      assert.equal(unknownStatus.status, 404);

      // Complete before approval must fail with 403
      const prematureComplete = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
        { redirect: "manual" },
      );
      assert.equal(prematureComplete.status, 403);

      // 3. Non-owner attempting to tap Approve is blocked and leaves status pending
      await bot.handleUpdate({
        update_id: 101,
        callback_query: {
          id: "cq-intruder-weblogin",
          from: { id: intruderId, first_name: "Mallory" },
          data: `weblogin:approve:${reqJson.id}`,
          message: {
            message_id: sendCall.message_id,
            chat: { id: ownerId, type: "private" },
            text: sendCall.body.text,
          },
        },
      });
      const intruderAnswer = tgCalls.filter((c) => c.method === "answerCallbackQuery").at(-1);
      assert.equal(intruderAnswer.body.show_alert, true);
      assert.match(intruderAnswer.body.text, /Only the workspace owner/);

      const stillPendingRes = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
      );
      assert.deepEqual(await stillPendingRes.json(), { status: "pending" });

      // 4. Owner taps Approve -> status becomes approved, message edited with confirmation
      await bot.handleUpdate({
        update_id: 102,
        callback_query: {
          id: "cq-owner-weblogin-approve",
          from: { id: ownerId, first_name: "Mike" },
          data: `weblogin:approve:${reqJson.id}`,
          message: {
            message_id: sendCall.message_id,
            chat: { id: ownerId, type: "private" },
            text: sendCall.body.text,
          },
        },
      });
      const approveEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
      assert.ok(approveEdit);
      assert.match(approveEdit.body.text, /Web sign-in approved/);
      assert.match(approveEdit.body.text, /30 days/);
      assert.match(approveEdit.body.text, /\/revoke/);

      const approvedRes = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
      );
      assert.equal(approvedRes.status, 200);
      assert.deepEqual(await approvedRes.json(), { status: "approved" });

      // Wrong claim on /auth/complete is rejected (403) and does NOT consume the request
      const badComplete = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(reqJson.id)}&claim=bad-secret`,
        { redirect: "manual" },
      );
      assert.equal(badComplete.status, 403);

      // 5. Valid GET /auth/complete sets 30-day cookie and redirects to next
      const completeRes = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
        { redirect: "manual" },
      );
      assert.equal(completeRes.status, 302);
      assert.equal(completeRes.headers.get("location"), "/sessions/demo");
      const setCookie = completeRes.headers.get("set-cookie") || "";
      assert.match(
        setCookie,
        /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
      );

      // Verify cookie payload has ~30-day expiry
      const cookieVal = setCookie.split(";")[0].slice("neo_auth=".length);
      const parsedCookie = bot.verifyHmacToken(cookieVal);
      assert.equal(parsedCookie?.k, "c");
      assert.equal(parsedCookie?.u, ownerId);
      const ttlRemaining = parsedCookie.exp - Date.now();
      assert.ok(ttlRemaining > 29 * 24 * 3600 * 1000 && ttlRemaining <= 30 * 24 * 3600 * 1000 + 5000);

      // 6. Second claim fails (410 Gone)
      const secondComplete = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(reqJson.id)}&claim=${encodeURIComponent(reqJson.claim)}`,
        { redirect: "manual" },
      );
      assert.equal(secondComplete.status, 410);

      // 7. Cookie passes /auth-check with no unnecessary refresh when > 15 days left
      const checkFreshRes = await origFetch(`${baseUrl}/auth-check`, {
        headers: { cookie: `neo_auth=${cookieVal}` },
      });
      assert.equal(checkFreshRes.status, 200);
      assert.equal(checkFreshRes.headers.get("set-cookie"), null);

      // 8. Cookie with < 15 days remaining triggers rolling 30-day Set-Cookie refresh on /auth-check
      const agingCookie = bot.mintNeoCookie(ownerId, 10 * 24 * 3600 * 1000);
      const checkRollRes = await origFetch(`${baseUrl}/auth-check`, {
        headers: { cookie: `neo_auth=${agingCookie}` },
      });
      assert.equal(checkRollRes.status, 200);
      assert.match(
        checkRollRes.headers.get("set-cookie") || "",
        /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
      );

      // 9. Logout clears cookie and redirects to /auth/login
      const logoutRes = await origFetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        redirect: "manual",
      });
      assert.equal(logoutRes.status, 302);
      assert.equal(logoutRes.headers.get("location"), "/auth/login");
      assert.match(
        logoutRes.headers.get("set-cookie") || "",
        /^neo_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/,
      );
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Denial flow, rate limiting, and /web + /revoke 30-day session lifecycle", async () => {
  bot.resetWebLoginStateForTests();

  const ownerId = 900001;
  const origFetch = globalThis.fetch;
  const tgCalls = [];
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
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // 1. Denial flow
      const r1 = await origFetch(`${baseUrl}/auth/request`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
        body: JSON.stringify({ next: "/" }),
      });
      assert.equal(r1.status, 200);
      const j1 = await r1.json();
      const sent1 = tgCalls.at(-1);

      await bot.handleUpdate({
        update_id: 201,
        callback_query: {
          id: "cq-owner-deny",
          from: { id: ownerId, first_name: "Mike" },
          data: `weblogin:deny:${j1.id}`,
          message: {
            message_id: sent1.message_id,
            chat: { id: ownerId, type: "private" },
            text: sent1.body.text,
          },
        },
      });
      const denyEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
      assert.match(denyEdit.body.text, /Web sign-in denied/);

      const deniedStatus = await origFetch(
        `${baseUrl}/auth/status?id=${encodeURIComponent(j1.id)}&claim=${encodeURIComponent(j1.claim)}`,
      );
      assert.equal(deniedStatus.status, 200);
      assert.deepEqual(await deniedStatus.json(), { status: "denied" });

      const deniedComplete = await origFetch(
        `${baseUrl}/auth/complete?id=${encodeURIComponent(j1.id)}&claim=${encodeURIComponent(j1.claim)}`,
        { redirect: "manual" },
      );
      assert.equal(deniedComplete.status, 403);

      // 2. Per-IP rate limit: 4 more requests from 198.51.100.10 succeed (total 5), 6th returns 429
      for (let i = 0; i < 4; i++) {
        const r = await origFetch(`${baseUrl}/auth/request`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
          body: JSON.stringify({ next: "/" }),
        });
        assert.equal(r.status, 200);
      }
      const sendCountBeforeLimit = tgCalls.filter((c) => c.method === "sendMessage").length;
      const r6 = await origFetch(`${baseUrl}/auth/request`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
        body: JSON.stringify({ next: "/" }),
      });
      assert.equal(r6.status, 429);
      assert.ok(Number(r6.headers.get("retry-after")) >= 1);
      assert.equal(
        tgCalls.filter((c) => c.method === "sendMessage").length,
        sendCountBeforeLimit,
        "Rate-limited request must not spam Telegram",
      );

      // 3. Existing /web /?t=<token> flow sets 30-day cookie and /revoke invalidates it immediately
      const webToken = bot.mintNeoToken(ownerId);
      const tokenLoginRes = await origFetch(`${baseUrl}/?t=${encodeURIComponent(webToken)}`, {
        redirect: "manual",
      });
      assert.equal(tokenLoginRes.status, 302);
      assert.equal(tokenLoginRes.headers.get("location"), "/");
      const tokenCookieHdr = tokenLoginRes.headers.get("set-cookie") || "";
      assert.match(
        tokenCookieHdr,
        /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
      );
      const cookiePair = tokenCookieHdr.split(";")[0];

      const validCheck = await origFetch(`${baseUrl}/auth-check`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(validCheck.status, 200);

      // Trigger /revoke via Telegram update
      await bot.handleUpdate({
        update_id: 202,
        message: {
          message_id: 650,
          chat: { id: ownerId, type: "private" },
          from: { id: ownerId, first_name: "Mike" },
          text: "/revoke",
        },
      });

      const revokedCheck = await origFetch(`${baseUrl}/auth-check`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(revokedCheck.status, 403);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
