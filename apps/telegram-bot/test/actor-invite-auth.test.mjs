import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-actor-invite-test-"));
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

test("mintActorCookie and verifyActorCookie enforce k='actor' payload, expiry, and signature", () => {
  const cookie = bot.mintActorCookie({
    actorId: "alice.sales",
    name: "Alice Smith",
    role: "member",
    ep: 3,
  });
  const verified = bot.verifyActorCookie(cookie);
  assert.ok(verified);
  assert.equal(verified.k, "actor");
  assert.equal(verified.actorId, "alice.sales");
  assert.equal(verified.name, "Alice Smith");
  assert.equal(verified.role, "member");
  assert.equal(verified.ep, 3);
  const ttlRemaining = verified.exp - Date.now();
  assert.ok(ttlRemaining > 29 * 24 * 3600 * 1000 && ttlRemaining <= 30 * 24 * 3600 * 1000 + 5000);

  // Tampered cookie fails
  assert.equal(bot.verifyActorCookie(cookie + "x"), null);

  // Owner neo_auth and admin omos_admin_auth are rejected by verifyActorCookie
  assert.equal(bot.verifyActorCookie(bot.mintNeoCookie(OWNER_ID)), null);
  assert.equal(bot.verifyActorCookie(bot.mintAdminCookie(OWNER_ID)), null);
});

test("GET /auth/invite inspects without consuming, POST /auth/invite/accept activates workspace with host-only omos_actor_auth and redirects to /?onboarding=1", async () => {
  bot.resetWebLoginStateForTests();

  const origFetch = globalThis.fetch;
  const gatewayCalls = [];
  let inviteConsumed = false;
  const validToken = "inv_single_use_tok_123";

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220") {
      gatewayCalls.push({
        method: opts.method || "GET",
        pathname: u.pathname,
        search: u.search,
        auth: opts.headers?.authorization || opts.headers?.Authorization || "",
        body: opts.body || null,
      });

      assert.equal(
        opts.headers?.authorization || opts.headers?.Authorization,
        "Bearer test-gw-token",
        "Gateway calls must include Bearer OMOS_GATEWAY_TOKEN",
      );

      if (u.pathname === "/api/host/invites/inspect") {
        const tok = u.searchParams.get("token");
        if (tok === validToken && !inviteConsumed) {
          return new Response(
            JSON.stringify({
              ok: true,
              valid: true,
              invite: {
                actorId: "alice.sales",
                name: "Alice Smith",
                role: "Sales Lead",
                fleetRole: "member",
                expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: false, valid: false, error: "Invite expired or used" }),
          { status: 410, headers: { "content-type": "application/json" } },
        );
      }

      if (u.pathname === "/api/host/invites/accept") {
        const parsed = JSON.parse(String(opts.body || "{}"));
        if (parsed.token === validToken && !inviteConsumed) {
          inviteConsumed = true;
          return new Response(
            JSON.stringify({
              ok: true,
              actor: {
                actorId: "alice.sales",
                name: "Alice Smith",
                role: "Sales Lead",
                fleetRole: "member",
                grantEpoch: 2,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: false, error: "Invite already redeemed" }),
          { status: 410, headers: { "content-type": "application/json" } },
        );
      }
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // 1. HEAD link preview returns 204 without hitting gateway or consuming token
      const headRes = await origFetch(`${baseUrl}/auth/invite?token=${encodeURIComponent(validToken)}`, {
        method: "HEAD",
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(headRes.status, 204);
      assert.equal(gatewayCalls.length, 0);

      // 2. GET /auth/invite renders welcome HTML without consuming token (safe for multiple previews)
      const inspect1 = await origFetch(`${baseUrl}/auth/invite?token=${encodeURIComponent(validToken)}`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(inspect1.status, 200);
      assert.equal(inspect1.headers.get("set-cookie"), null);
      const html1 = await inspect1.text();
      assert.match(html1, /Welcome to OmniSeedOS, Alice Smith/);
      assert.match(html1, /Sales Lead/);
      assert.match(
        html1,
        /Your browser sessions, personal uploads, and private conversations stay strictly isolated to you\./,
      );
      assert.match(html1, /action="\/auth\/invite\/accept"/);
      assert.match(html1, /Activate My Workspace/);
      assert.doesNotMatch(html1, /https?:\/\/cdn|fonts\.googleapis\.com/i);
      assert.equal(inviteConsumed, false);

      // Second GET still succeeds (non-consuming!)
      const inspect2 = await origFetch(`${baseUrl}/auth/invite?token=${encodeURIComponent(validToken)}`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(inspect2.status, 200);
      assert.equal(inviteConsumed, false);

      // 3. Invite routes are strictly blocked on ADMIN_HOST (never available on admin origin)
      const inviteOnAdmin = await origFetch(
        `${baseUrl}/auth/invite?token=${encodeURIComponent(validToken)}`,
        { headers: { "x-forwarded-host": ADMIN_HOST } },
      );
      assert.equal(inviteOnAdmin.status, 404);
      assert.equal(inviteOnAdmin.headers.get("set-cookie"), null);

      const acceptOnAdmin = await origFetch(`${baseUrl}/auth/invite/accept`, {
        method: "POST",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `token=${encodeURIComponent(validToken)}`,
      });
      assert.equal(acceptOnAdmin.status, 404);
      assert.equal(acceptOnAdmin.headers.get("set-cookie"), null);
      assert.equal(inviteConsumed, false);

      // 4. POST /auth/invite/accept consumes token, sets host-only 30d omos_actor_auth, redirects to /?onboarding=1
      const acceptRes = await origFetch(`${baseUrl}/auth/invite/accept`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `token=${encodeURIComponent(validToken)}`,
      });
      assert.equal(acceptRes.status, 302);
      assert.equal(acceptRes.headers.get("location"), "/?onboarding=1");
      assert.equal(inviteConsumed, true);

      const setCookie = acceptRes.headers.get("set-cookie") || "";
      assert.match(
        setCookie,
        /^omos_actor_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000(?:,|$)/,
      );
      assert.match(setCookie, /neo_auth=;\s*Path=\/;.*Max-Age=0/);
      assert.doesNotMatch(setCookie, /Domain=/i);

      const cookieVal = setCookie.split(";")[0].slice("omos_actor_auth=".length);
      const parsed = bot.verifyActorCookie(cookieVal);
      assert.equal(parsed?.actorId, "alice.sales");
      assert.equal(parsed?.name, "Alice Smith");
      assert.equal(parsed?.role, "member");
      assert.equal(parsed?.ep, 2);

      // 5. Replaying consumed invite fails with 410 and sets NO cookie
      const replayInspect = await origFetch(
        `${baseUrl}/auth/invite?token=${encodeURIComponent(validToken)}`,
        { headers: { "x-forwarded-host": EMPLOYEE_HOST } },
      );
      assert.equal(replayInspect.status, 410);
      const replayHtml = await replayInspect.text();
      assert.match(replayHtml, /This invite link has expired or already been used/);

      const replayAccept = await origFetch(`${baseUrl}/auth/invite/accept`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: validToken }),
      });
      assert.equal(replayAccept.status, 410);
      assert.equal(replayAccept.headers.get("set-cookie"), null);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/auth-check on PUBLIC_HOST validates omos_actor_auth with 0ms cache by default (instant lockout), emits X-Omos-Actor-* headers, and rolls aging cookies", async () => {
  bot.resetWebLoginStateForTests();
  const prevCacheEnv = process.env.OMOS_ACTOR_VERIFY_CACHE_MS;
  delete process.env.OMOS_ACTOR_VERIFY_CACHE_MS;

  assert.equal(bot.ACTOR_VERIFY_CACHE_TTL_MS, 0);
  assert.equal(bot.getActorVerifyCacheTtlMs(), 0);

  const origFetch = globalThis.fetch;
  let verifyCalls = 0;
  let aliceActive = true;

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220" && u.pathname.endsWith("/verify-session")) {
      verifyCalls++;
      assert.equal(u.pathname, "/api/host/actors/alice.sales/verify-session");
      assert.equal(u.searchParams.get("epoch"), "2");
      assert.equal(
        opts.headers?.authorization || opts.headers?.Authorization,
        "Bearer test-gw-token",
      );
      return new Response(
        JSON.stringify(
          aliceActive
            ? {
                valid: true,
                actorId: "alice.sales",
                name: "Alice Smith",
                role: "member",
                grantEpoch: 2,
              }
            : { valid: false, reason: "revoked" },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // 1. Owner neo_auth emits local-owner identity headers on PUBLIC_HOST
      const ownerCookie = bot.mintNeoCookie(OWNER_ID);
      const ownerCheck = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `neo_auth=${ownerCookie}`,
        },
      });
      assert.equal(ownerCheck.status, 200);
      assert.equal(ownerCheck.headers.get("x-omos-actor-id"), "local-owner");
      assert.equal(ownerCheck.headers.get("x-omos-actor-name"), "Workspace owner");
      assert.equal(ownerCheck.headers.get("x-omos-actor-role"), "owner");

      // 2. Valid fresh omos_actor_auth emits actor identity headers and does NOT roll cookie unnecessarily
      const actorCookie = bot.mintActorCookie({
        actorId: "alice.sales",
        name: "Alice Smith",
        role: "member",
        ep: 2,
      });
      const check1 = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(check1.status, 200);
      assert.equal(check1.headers.get("x-omos-actor-id"), "alice.sales");
      assert.equal(check1.headers.get("x-omos-actor-name"), "Alice Smith");
      assert.equal(check1.headers.get("x-omos-actor-role"), "member");
      assert.equal(check1.headers.get("set-cookie"), null);
      assert.equal(verifyCalls, 1);

      // 3. 0ms default cache: immediate repeat re-verifies with gateway (zero stale window!)
      const check2 = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(check2.status, 200);
      assert.equal(check2.headers.get("x-omos-actor-id"), "alice.sales");
      assert.equal(verifyCalls, 2);

      // 4. Aging omos_actor_auth (< 15 days left) triggers rolling 30-day refresh
      const agingCookie = bot.mintActorCookie(
        { actorId: "alice.sales", name: "Alice Smith", role: "member", ep: 2 },
        10 * 24 * 3600,
      );
      const rollRes = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `omos_actor_auth=${agingCookie}`,
        },
      });
      assert.equal(rollRes.status, 200);
      const rolledSetCookie = rollRes.headers.get("set-cookie") || "";
      assert.match(
        rolledSetCookie,
        /^omos_actor_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/,
      );
      assert.doesNotMatch(rolledSetCookie, /Domain=/i);

      // 5. 0ms INSTANT LOCKOUT: revoking Alice locks her out on the VERY NEXT millisecond
      //    without waiting for any TTL and without even needing a cache eviction webhook!
      aliceActive = false;
      const instantLockoutRes = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "x-forwarded-uri": "/api/session",
          accept: "application/json",
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(instantLockoutRes.status, 401);
      assert.equal(instantLockoutRes.headers.get("x-omos-actor-id"), null);
      const lockoutJson = await instantLockoutRes.json();
      assert.equal(lockoutJson.ok, false);
      assert.equal(lockoutJson.error, "session_revoked");
      assert.match(lockoutJson.message, /Your workspace session has ended/i);

      // 6. Logout on PUBLIC_HOST with omos_actor_auth clears BOTH neo_auth and omos_actor_auth
      const logoutRes = await origFetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(logoutRes.status, 302);
      assert.equal(logoutRes.headers.get("location"), "/auth/login");
      const cleared = logoutRes.headers.getSetCookie
        ? logoutRes.headers.getSetCookie()
        : [logoutRes.headers.get("set-cookie") || ""];
      assert.ok(
        cleared.some((c) => /^omos_actor_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/.test(c)),
        `Expected omos_actor_auth to be cleared, got: ${JSON.stringify(cleared)}`,
      );
      assert.ok(
        cleared.some((c) => /^neo_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/.test(c)),
        `Expected neo_auth to be cleared, got: ${JSON.stringify(cleared)}`,
      );
    });
  } finally {
    globalThis.fetch = origFetch;
    if (prevCacheEnv === undefined) delete process.env.OMOS_ACTOR_VERIFY_CACHE_MS;
    else process.env.OMOS_ACTOR_VERIFY_CACHE_MS = prevCacheEnv;
  }
});

test("CRITICAL 3-ORIGIN SECURITY: omos_actor_auth is strictly rejected on ADMIN_HOST (403 API / 302 HTML)", async () => {
  bot.resetWebLoginStateForTests();

  const origFetch = globalThis.fetch;
  let gatewayCalled = false;

  globalThis.fetch = async (url, opts = {}) => {
    const s = String(url);
    if (s.startsWith("http://gateway.local:3220") && !s.includes("/api/branding")) {
      gatewayCalled = true;
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      const actorCookie = bot.mintActorCookie({
        actorId: "alice.sales",
        name: "Alice Smith",
        role: "org_admin", // Even if role were elevated, omos_actor_auth MUST NEVER access ADMIN_HOST!
        ep: 1,
      });

      // 1. API call on ADMIN_HOST with omos_actor_auth -> 403 Forbidden
      const apiOnAdmin = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          "x-forwarded-uri": "/api/host/actors",
          accept: "application/json",
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(apiOnAdmin.status, 403);
      assert.equal(apiOnAdmin.headers.get("x-omos-actor-id"), null);

      // 2. Browser HTML navigation on ADMIN_HOST with omos_actor_auth -> 302 to Admin /auth/login
      const htmlOnAdmin = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          "x-forwarded-uri": "/people",
          "x-forwarded-method": "GET",
          accept: "text/html",
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(htmlOnAdmin.status, 302);
      assert.equal(htmlOnAdmin.headers.get("location"), "/auth/login?next=%2Fpeople");
      assert.equal(htmlOnAdmin.headers.get("x-omos-actor-id"), null);

      // 3. Forging omos_actor_auth token inside omos_admin_auth cookie name -> 403 Forbidden
      const forgedAdmin = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          "x-forwarded-uri": "/api/host/actors",
          accept: "application/json",
          cookie: `omos_admin_auth=${actorCookie}`,
        },
      });
      assert.equal(forgedAdmin.status, 403);

      // 4. Visiting ADMIN_HOST/auth/login with omos_actor_auth renders login page (does NOT auto-redirect)
      const loginOnAdmin = await origFetch(`${baseUrl}/auth/login?next=%2Fpeople`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": ADMIN_HOST,
          cookie: `omos_actor_auth=${actorCookie}`,
        },
      });
      assert.equal(loginOnAdmin.status, 200);
      assert.match(await loginOnAdmin.text(), /OmniSeed Fleet Admin/);

      // Gateway verify-session must NEVER even be consulted for ADMIN_HOST requests
      assert.equal(gatewayCalled, false);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Revoked/offboarded actor gets clean monochrome HTML page on browser nav and 401 JSON on API/WS, clearing omos_actor_auth without caching", async () => {
  bot.resetWebLoginStateForTests();

  const origFetch = globalThis.fetch;
  let actorActive = false;
  let verifyCalls = 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220" && u.pathname.endsWith("/verify-session")) {
      verifyCalls++;
      return new Response(
        JSON.stringify(
          actorActive
            ? { valid: true, actorId: "bob.ops", name: "Bob Ops", role: "member", grantEpoch: 1 }
            : { valid: false, reason: "revoked" },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      const revokedCookie = bot.mintActorCookie({
        actorId: "bob.ops",
        name: "Bob Ops",
        role: "member",
        ep: 1,
      });

      // 1. Revoked actor API request -> 401 clean JSON + clear omos_actor_auth cookie
      const apiRes = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "x-forwarded-uri": "/api/session",
          accept: "application/json",
          cookie: `omos_actor_auth=${revokedCookie}`,
        },
      });
      assert.equal(apiRes.status, 401);
      assert.match(apiRes.headers.get("content-type") || "", /application\/json/);
      assert.equal(apiRes.headers.get("x-omos-actor-id"), null);
      assert.match(
        apiRes.headers.get("set-cookie") || "",
        /^omos_actor_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/,
      );
      const apiBody = await apiRes.json();
      assert.equal(apiBody.ok, false);
      assert.equal(apiBody.error, "session_revoked");
      assert.match(apiBody.message, /Your workspace session has ended/);
      assert.doesNotMatch(apiBody.message, /\/neo|\/web|Telegram/i);

      // 2. Revoked actor browser HTML request -> 302 to /auth/login?revoked=1 + clear omos_actor_auth cookie
      const htmlRes = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "x-forwarded-uri": "/chat",
          "x-forwarded-method": "GET",
          accept: "text/html",
          cookie: `omos_actor_auth=${revokedCookie}`,
        },
      });
      assert.equal(htmlRes.status, 302);
      assert.equal(htmlRes.headers.get("location"), "/auth/login?revoked=1");
      assert.match(
        htmlRes.headers.get("set-cookie") || "",
        /^omos_actor_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/,
      );

      // 3. Following /auth/login?revoked=1 serves clean monochrome HTML page (401, no Telegram jargon)
      const revokedPageRes = await origFetch(`${baseUrl}/auth/login?revoked=1`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          accept: "text/html",
        },
      });
      assert.equal(revokedPageRes.status, 401);
      assert.match(revokedPageRes.headers.get("content-type") || "", /text\/html/);
      const revokedHtml = await revokedPageRes.text();
      assert.match(revokedHtml, /Workspace Session Ended/);
      assert.match(
        revokedHtml,
        /Your workspace session has ended\. Contact your company admin for a fresh invite link\./,
      );
      assert.doesNotMatch(revokedHtml, /open BrowserOS Neo|\/neo|\/web/i);
      assert.doesNotMatch(revokedHtml, /https?:\/\/cdn|fonts\.googleapis\.com/i);

      // 4. Directly visiting /auth/login with a revoked omos_actor_auth cookie also renders clean revoked HTML
      const directLoginRevoked = await origFetch(`${baseUrl}/auth/login`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          accept: "text/html",
          cookie: `omos_actor_auth=${revokedCookie}`,
        },
      });
      assert.equal(directLoginRevoked.status, 401);
      assert.match(
        directLoginRevoked.headers.get("set-cookie") || "",
        /^omos_actor_auth=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/,
      );
      assert.match(
        await directLoginRevoked.text(),
        /Your workspace session has ended\. Contact your company admin for a fresh invite link\./,
      );

      // 5. Negative results are NEVER cached: every check hits gateway
      assert.equal(verifyCalls, 3);

      // If actor is re-activated later, next call immediately checks gateway and succeeds
      actorActive = true;
      const recoveredRes = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `omos_actor_auth=${revokedCookie}`,
        },
      });
      assert.equal(recoveredRes.status, 200);
      assert.equal(recoveredRes.headers.get("x-omos-actor-id"), "bob.ops");
      assert.equal(verifyCalls, 4);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("POST /internal/actor-revoked enforces Bearer OMOS_GATEWAY_TOKEN and immediately evicts actorVerifyCache, fleetActorCache, and actorTelegramDirectoryCache", async () => {
  bot.resetWebLoginStateForTests();
  bot.clearFleetActorCacheForTests();
  const prevCacheEnv = process.env.OMOS_ACTOR_VERIFY_CACHE_MS;
  process.env.OMOS_ACTOR_VERIFY_CACHE_MS = "10000"; // Explicitly enable positive cache to prove instant webhook eviction!

  const origFetch = globalThis.fetch;
  let steveActive = true;
  let verifyCalls = 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220") {
      if (u.pathname === "/api/host/actors/alex-chen/verify-session") {
        verifyCalls++;
        return new Response(
          JSON.stringify(
            steveActive
              ? { valid: true, actorId: "alex-chen", name: "Alex Chen", role: "member", grantEpoch: 1 }
              : { valid: false, reason: "revoked" },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/host/actors/by-channel/telegram/777111") {
        return new Response(
          JSON.stringify({
            actor: {
              actorId: "alex-chen",
              name: "Alex Chen",
              role: "Sales",
              fleetRole: "member",
              status: steveActive ? "active" : "revoked",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/host/actors/by-channel/telegram/777222") {
        return new Response(
          JSON.stringify({
            actor: {
              actorId: "maya-patel",
              name: "Maya Patel",
              role: "Product",
              fleetRole: "member",
              status: "active",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/host/actors") {
        return new Response(
          JSON.stringify({
            actors: [
              {
                actorId: "alex-chen",
                status: steveActive ? "active" : "revoked",
                channels: { telegramId: "777111" },
              },
              {
                actorId: "maya-patel",
                status: "active",
                channels: { telegramId: "777222" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // 1. Auth & method validation on /internal/actor-revoked
      const getRes = await origFetch(`${baseUrl}/internal/actor-revoked`, {
        method: "GET",
        headers: { authorization: "Bearer test-gw-token" },
      });
      assert.equal(getRes.status, 405);

      const noAuthRes = await origFetch(`${baseUrl}/internal/actor-revoked`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actorId: "alex-chen" }),
      });
      assert.equal(noAuthRes.status, 401);

      const wrongAuthRes = await origFetch(`${baseUrl}/internal/actor-revoked`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ actorId: "alex-chen" }),
      });
      assert.equal(wrongAuthRes.status, 401);

      const badBodyRes = await origFetch(`${baseUrl}/internal/actor-revoked`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-gw-token",
        },
        body: JSON.stringify({}),
      });
      assert.equal(badBodyRes.status, 400);

      // 2. Populate ALL THREE caches for alex-chen (and maya-patel as control)
      const steveCookie = bot.mintActorCookie({
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "member",
        ep: 1,
      });
      const ok1 = await origFetch(`${baseUrl}/auth-check`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST, cookie: `omos_actor_auth=${steveCookie}` },
      });
      assert.equal(ok1.status, 200);
      assert.equal(verifyCalls, 1);
      assert.equal(bot.actorVerifyCache.has("alex-chen:1"), true);

      const fleetSteve = await bot.resolveFleetActorForTelegramUser(777111);
      const fleetIsabel = await bot.resolveFleetActorForTelegramUser(777222);
      assert.equal(fleetSteve?.actorId, "alex-chen");
      assert.equal(fleetIsabel?.actorId, "maya-patel");
      assert.equal(bot.fleetActorCache.has("777111"), true);
      assert.equal(bot.fleetActorCache.has("777222"), true);

      const dirSteve = await bot.resolveTelegramChatIdForActor("alex-chen");
      const dirIsabel = await bot.resolveTelegramChatIdForActor("maya-patel");
      assert.equal(dirSteve, 777111);
      assert.equal(dirIsabel, 777222);

      // 3. Offboard Steve and hit POST /internal/actor-revoked
      steveActive = false;
      const evictRes = await origFetch(`${baseUrl}/internal/actor-revoked`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-gw-token",
        },
        body: JSON.stringify({ actorId: "alex-chen" }),
      });
      assert.equal(evictRes.status, 200);
      assert.deepEqual(await evictRes.json(), { ok: true, evicted: "alex-chen" });

      // All three caches for Steve must be immediately empty, while Isabel stays cached!
      assert.equal(bot.actorVerifyCache.has("alex-chen:1"), false);
      assert.equal(bot.fleetActorCache.has("777111"), false);
      assert.equal(bot.fleetActorCache.has("777222"), true);
      assert.equal(await bot.resolveTelegramChatIdForActor("alex-chen"), null);
      assert.equal(await bot.resolveTelegramChatIdForActor("maya-patel"), 777222);

      // Next /auth-check immediately locks Steve out (0ms, even with 10s cache TTL configured!)
      const blockedAfterEvict = await origFetch(`${baseUrl}/auth-check`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          "x-forwarded-uri": "/api/session",
          accept: "application/json",
          cookie: `omos_actor_auth=${steveCookie}`,
        },
      });
      assert.equal(blockedAfterEvict.status, 401);
      assert.equal(verifyCalls, 2);

      // Next Telegram fleet lookup immediately blocks Steve!
      assert.equal(await bot.resolveFleetActorForTelegramUser(777111), null);
    });
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.resetWebLoginStateForTests();
    if (prevCacheEnv === undefined) delete process.env.OMOS_ACTOR_VERIFY_CACHE_MS;
    else process.env.OMOS_ACTOR_VERIFY_CACHE_MS = prevCacheEnv;
  }
});
