import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

fs.mkdirSync("/tmp/opencode", { recursive: true });
const tempStateDir = fs.mkdtempSync(path.join("/tmp/opencode", "tg-brand-admin-test-"));
process.env.STATE_DIR = tempStateDir;
process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
process.env.TELEGRAM_ALLOWED_USER_ID = "900001";
process.env.PUBLIC_HOST = "workspace.northstar.example";
delete process.env.ADMIN_HOST;
process.env.OMOS_GATEWAY_URL = "http://gateway.local:3220";
process.env.OMOS_GATEWAY_TOKEN = "test-gw-token";

const require = createRequire(import.meta.url);
const bot = require("../telegram-bot.cjs");

const OWNER_ID = 900001;
const FLEET_ADMIN_ID = 900010;
const MEMBER_ID = 900020;
const GROUP_CHAT_ID = -100777888;
const EMPLOYEE_HOST = "workspace.northstar.example";
const ADMIN_HOST = "admin.workspace.northstar.example";

test.after(() => {
  delete process.env.OMOS_FLEET_MULTI_ACTOR;
  delete process.env.OMOS_COMPANY_NAME;
  delete process.env.OMOS_ASSISTANT_NAME;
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

test("1. Live branding fetch, 30s TTL cache, cache invalidation, logo URL sanitization, and graceful fallback on gateway error", async () => {
  bot.invalidateBrandingCache();
  const origFetch = globalThis.fetch;
  let brandingFetches = 0;
  let gatewayMode = "northstar";

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220" && u.pathname === "/api/branding") {
      brandingFetches++;
      assert.equal(opts.headers?.authorization, "Bearer test-gw-token");
      if (gatewayMode === "down") {
        throw new Error("ECONNREFUSED");
      }
      if (gatewayMode === "500") {
        return new Response("Internal error", { status: 500 });
      }
      const companyName = gatewayMode === "acme" ? "AcmeLegal" : "Northstar";
      return new Response(
        JSON.stringify({
          ok: true,
          branding: {
            companyName,
            assistantName: "Lex",
            tagline: "Legal ops at speed",
            logoUrl: "/api/branding/logo?v=123",
            accentColor: "#0f766e",
            surfaceColor: "#f0fdfa",
            welcomeHeadline: `${companyName} Legal Workspace`,
            channelGreeting: `Welcome to ${companyName}.`,
            supportEmail: "ops@northstar.example",
          },
          cssVars: {
            "--brand-accent": "#0f766e",
            "--brand-accent-hover": "#0d5f59",
            "--brand-accent-soft": "#ccfbf1",
            "--brand-accent-fg": "#ffffff",
            "--brand-surface": "#f0fdfa",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  try {
    // 1. First call fetches from gateway and populates 30s TTL cache
    const b1 = await bot.getLiveBranding();
    assert.equal(b1.companyName, "Northstar");
    assert.equal(b1.assistantName, "Lex");
    assert.equal(b1.accentColor, "#0f766e");
    assert.equal(b1.surfaceColor, "#f0fdfa");
    assert.equal(b1.logoUrl, "/api/branding/logo?v=123");
    assert.equal(b1.supportEmail, "ops@northstar.example");
    assert.equal(brandingFetches, 1);

    // 2. Immediate repeat uses 30s cache (no extra gateway call)
    const b2 = await bot.getLiveBranding();
    assert.equal(b2.companyName, "Northstar");
    assert.equal(brandingFetches, 1);

    // 3. Invalidate cache -> refetches fresh branding
    gatewayMode = "acme";
    bot.invalidateBrandingCache();
    const b3 = await bot.getLiveBranding();
    assert.equal(b3.companyName, "AcmeLegal");
    assert.equal(brandingFetches, 2);

    // 4. forceRefresh bypasses cache
    gatewayMode = "northstar";
    const b4 = await bot.getLiveBranding({ forceRefresh: true });
    assert.equal(b4.companyName, "Northstar");
    assert.equal(brandingFetches, 3);

    // 5. Graceful fallback on gateway network failure or 500 (never throws)
    bot.invalidateBrandingCache();
    gatewayMode = "down";
    process.env.OMOS_COMPANY_NAME = "FallbackCorp";
    process.env.OMOS_ASSISTANT_NAME = "FallbackAI";
    const fallbackDown = await bot.getLiveBranding();
    assert.equal(fallbackDown.companyName, "FallbackCorp");
    assert.equal(fallbackDown.assistantName, "FallbackAI");
    assert.equal(fallbackDown.accentColor, "#1e4d3a");
    assert.equal(fallbackDown.surfaceColor, "#f8f7f4");

    gatewayMode = "500";
    const fallback500 = await bot.getLiveBranding();
    assert.equal(fallback500.companyName, "FallbackCorp");

    // 6. Strict logo URL sanitization
    assert.equal(
      bot.sanitizeBrandingLogoUrl("https://cdn.northstar.example/logo.png"),
      "https://cdn.northstar.example/logo.png",
    );
    assert.equal(bot.sanitizeBrandingLogoUrl("/api/branding/logo?v=2"), "/api/branding/logo?v=2");
    assert.equal(bot.sanitizeBrandingLogoUrl("javascript:alert(1)"), "");
    assert.equal(bot.sanitizeBrandingLogoUrl("http://insecure.example/logo.png"), "");
    assert.equal(bot.sanitizeBrandingLogoUrl("data:image/svg+xml;base64,PHN2Zz4="), "");
    assert.equal(bot.sanitizeBrandingLogoUrl('/api/branding/logo" onload="alert(1)'), "");
  } finally {
    delete process.env.OMOS_COMPANY_NAME;
    delete process.env.OMOS_ASSISTANT_NAME;
    globalThis.fetch = origFetch;
    bot.invalidateBrandingCache();
  }
});

test("2. :8090 auth server HTML (employee login, admin login, revoked page) reflects live branding, escapes XSS, and contains zero em dashes", async () => {
  bot.resetWebLoginStateForTests();
  bot.invalidateBrandingCache();

  const origFetch = globalThis.fetch;
  let currentBranding = {
    companyName: "Northstar",
    assistantName: "Lex",
    logoUrl: "https://assets.northstar.example/brand.png",
    accentColor: "#0f766e",
    surfaceColor: "#f0fdfa",
    welcomeHeadline: "Northstar Legal Portal",
    supportEmail: "it@northstar.example",
  };

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "http://gateway.local:3220" && u.pathname === "/api/branding") {
      return new Response(
        JSON.stringify({
          ok: true,
          branding: currentBranding,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  try {
    await withAuthServer(async (baseUrl) => {
      // A. Employee Sign-In HTML
      const empRes = await origFetch(`${baseUrl}/auth/login?next=%2Fchat`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(empRes.status, 200);
      const empHtml = await empRes.text();
      assert.match(empHtml, /<title>Northstar Workspace<\/title>/);
      assert.match(empHtml, /Northstar Legal Portal/);
      assert.match(empHtml, /Assistant: Lex/);
      assert.match(empHtml, /#0f766e/);
      assert.match(empHtml, /#f0fdfa/);
      assert.match(empHtml, /<img class="brand-logo" src="https:\/\/assets\.northstar\.example\/brand\.png" alt="Northstar" \/>/);
      assert.match(empHtml, /mailto:it@northstar\.example/);
      assert.doesNotMatch(empHtml, /\u2014/);

      // B. Admin Sign-In HTML
      const adminRes = await origFetch(`${baseUrl}/auth/login?next=%2Ffleet`, {
        headers: { "x-forwarded-host": ADMIN_HOST },
      });
      assert.equal(adminRes.status, 200);
      const adminHtml = await adminRes.text();
      assert.match(adminHtml, /<title>Northstar Fleet Admin<\/title>/);
      assert.match(adminHtml, /<h1>Northstar Fleet Admin<\/h1>/);
      assert.match(adminHtml, /#0f766e/);
      assert.match(adminHtml, /#f0fdfa/);
      assert.match(adminHtml, /https:\/\/assets\.northstar\.example\/brand\.png/);
      assert.match(adminHtml, /it@northstar\.example/);
      assert.doesNotMatch(adminHtml, /\u2014/);

      // C. Revoked / Offboarded HTML
      const revRes = await origFetch(`${baseUrl}/auth/login?revoked=1`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(revRes.status, 401);
      const revHtml = await revRes.text();
      assert.match(revHtml, /<title>Session Ended · Northstar<\/title>/);
      assert.match(revHtml, /Your Northstar workspace session has ended\./);
      assert.match(revHtml, /#0f766e/);
      assert.match(revHtml, /https:\/\/assets\.northstar\.example\/brand\.png/);
      assert.match(revHtml, /it@northstar\.example/);
      assert.doesNotMatch(revHtml, /\u2014/);

      // D. XSS escaping check on hostile branding values
      currentBranding = {
        companyName: '<script>alert("xss")</script> & Co',
        assistantName: '<img src=x onerror=alert(1)>',
        logoUrl: 'javascript:alert(1)',
        accentColor: 'red; background:url(javascript:alert(1))',
        surfaceColor: 'expression(alert(1))',
        welcomeHeadline: '<b>Hello</b> "World"',
        supportEmail: 'bad<script>@evil.test',
      };
      bot.invalidateBrandingCache();

      const xssRes = await origFetch(`${baseUrl}/auth/login`, {
        headers: { "x-forwarded-host": EMPLOYEE_HOST },
      });
      assert.equal(xssRes.status, 200);
      const xssHtml = await xssRes.text();
      assert.doesNotMatch(xssHtml, /<script>alert/i);
      assert.doesNotMatch(xssHtml, /<img src=x onerror/i);
      assert.doesNotMatch(xssHtml, /javascript:alert/i);
      assert.doesNotMatch(xssHtml, /expression\(alert/i);
      assert.match(xssHtml, /&lt;script&gt;alert\("xss"\)&lt;\/script&gt; &amp; Co/);
      assert.match(xssHtml, /&lt;b&gt;Hello&lt;\/b&gt; "World"/);
      // Invalid CSS colors must fall back safely to default hex colors
      assert.match(xssHtml, /--accent:\s*#1e4d3a/);
      assert.match(xssHtml, /--bg:\s*#f8f7f4/);
    });
  } finally {
    globalThis.fetch = origFetch;
    bot.invalidateBrandingCache();
  }
});

test("3. Telegram /help, /start, /pair, and /admin reflect live branding and show admin commands ONLY for owners and fleet admins", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  bot.invalidateBrandingCache();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  let nextMsgId = 1000;

  const actorsByTgId = new Map([
    [
      String(FLEET_ADMIN_ID),
      {
        actorId: "claire-admin",
        name: "Claire Ops",
        role: "Operations Director",
        fleetRole: "admin",
        status: "active",
      },
    ],
    [
      String(MEMBER_ID),
      {
        actorId: "steve-sales",
        name: "Alex Chen",
        role: "Account Executive",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(JSON.stringify({ ok: true, result: { message_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.origin === "http://gateway.local:3220") {
      if (u.pathname === "/api/branding") {
        return new Response(
          JSON.stringify({
            ok: true,
            branding: {
              companyName: "Northstar",
              assistantName: "Lex",
              channelGreeting: "Welcome to Northstar Private AI.",
              accentColor: "#0f766e",
              surfaceColor: "#f0fdfa",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/host/channels/pair/redeem" && opts.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            actor: actorsByTgId.get(String(MEMBER_ID)),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const m = /^\/api\/host\/actors\/by-channel\/telegram\/([^/]+)$/.exec(u.pathname);
      if (m) {
        const actor = actorsByTgId.get(decodeURIComponent(m[1]));
        if (!actor) return new Response(JSON.stringify({ error: "Not bound" }), { status: 404 });
        return new Response(JSON.stringify({ actor }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return origFetch(url, opts);
  };

  try {
    // 1. /pair shows live companyName, assistantName, and channelGreeting
    await bot.handleUpdate({
      update_id: 9001,
      message: {
        message_id: 1,
        chat: { id: MEMBER_ID, type: "private" },
        from: { id: MEMBER_ID, first_name: "Alex", last_name: "Chen" },
        text: "/pair ABC12345",
      },
    });
    const pairReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(pairReply.body.text, /private Northstar workspace/);
    assert.match(pairReply.body.text, /Your assistant <b>Lex<\/b> is ready\./);
    assert.match(pairReply.body.text, /Welcome to Northstar Private AI\./);
    assert.doesNotMatch(pairReply.body.text, /\u2014/);

    // 2. Regular member /help shows live branding and ZERO admin commands
    await bot.handleUpdate({
      update_id: 9002,
      message: {
        message_id: 2,
        chat: { id: MEMBER_ID, type: "private" },
        from: { id: MEMBER_ID, first_name: "Steve" },
        text: "/help",
      },
    });
    const memberHelp = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(memberHelp.body.text, /Northstar · Lex/);
    assert.match(memberHelp.body.text, /Welcome to Northstar Private AI\./);
    assert.doesNotMatch(memberHelp.body.text, /\/fleet status/);
    assert.doesNotMatch(memberHelp.body.text, /\/brand set/);
    assert.doesNotMatch(memberHelp.body.text, /\/admin/);
    assert.doesNotMatch(memberHelp.body.text, /\u2014/);

    // 3. Paired Fleet Admin /help shows live branding + full Admin Fleet & Branding Commands
    await bot.handleUpdate({
      update_id: 9003,
      message: {
        message_id: 3,
        chat: { id: FLEET_ADMIN_ID, type: "private" },
        from: { id: FLEET_ADMIN_ID, first_name: "Claire" },
        text: "/help",
      },
    });
    const adminHelp = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(adminHelp.body.text, /Northstar · Lex/);
    for (const expected of [
      "/admin",
      "/fleet status",
      "/fleet people",
      "/fleet mint",
      "/fleet invite",
      "/fleet offboard",
      "/fleet cap",
      "/fleet spend",
      "/fleet wake",
      "/fleet sleep",
      "/fleet approvals",
      "/brand",
      "/brand set",
      "/brand logo",
    ]) {
      assert.ok(adminHelp.body.text.includes(expected), `Expected admin /help to include ${expected}`);
    }
    assert.doesNotMatch(adminHelp.body.text, /\u2014/);

    // 4. Owner /help also shows Admin Commands
    await bot.handleUpdate({
      update_id: 9004,
      message: {
        message_id: 4,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Owner" },
        text: "/help",
      },
    });
    const ownerHelp = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(ownerHelp.body.text, /Admin Commands/);
    assert.match(ownerHelp.body.text, /\/fleet status/);
    assert.match(ownerHelp.body.text, /\/brand logo/);
    assert.doesNotMatch(ownerHelp.body.text, /Repo:<\/b>|Mode:<\/b> <code>cli<\/code>/);
    assert.doesNotMatch(ownerHelp.body.text, /\u2014/);

    // 5. Paired Fleet Admin can run /admin in DM and receives 1-line omnichannel hint + admin URL
    await bot.handleUpdate({
      update_id: 9005,
      message: {
        message_id: 5,
        chat: { id: FLEET_ADMIN_ID, type: "private" },
        from: { id: FLEET_ADMIN_ID, first_name: "Claire" },
        text: "/admin",
      },
    });
    const fleetAdminLink = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(fleetAdminLink.body.text, /Northstar Fleet Admin Console/);
    assert.match(
      fleetAdminLink.body.text,
      /You can also manage the fleet right here with \/fleet help or \/brand\./,
    );
    assert.doesNotMatch(fleetAdminLink.body.text, /\u2014/);
    const urlStr = fleetAdminLink.body.reply_markup.inline_keyboard[0][0].url;
    assert.equal(new URL(urlStr).origin, `https://${ADMIN_HOST}`);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.invalidateBrandingCache();
  }
});

test("4. Telegram /fleet, /brand, and photo /brand logo work for Owner & Fleet Admin in DM, bust cache, and strictly block non-admins & group chats", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  bot.invalidateBrandingCache();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";
  if (!bot.state.allowedGroupIds.includes(String(GROUP_CHAT_ID))) {
    bot.state.allowedGroupIds.push(String(GROUP_CHAT_ID));
  }
  bot.setGroupTrustMode(GROUP_CHAT_ID, "shared");

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const adminCommandCalls = [];
  const logoUploadCalls = [];
  let brandingFetchCount = 0;
  let liveCompanyName = "OmniSeed";
  let nextMsgId = 2000;
  const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  const actorsByTgId = new Map([
    [
      String(FLEET_ADMIN_ID),
      {
        actorId: "claire-admin",
        name: "Claire Ops",
        role: "Operations Director",
        fleetRole: "admin",
        status: "active",
      },
    ],
    [
      String(MEMBER_ID),
      {
        actorId: "steve-sales",
        name: "Alex Chen",
        role: "Account Executive",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "api.telegram.org") {
      if (u.pathname.startsWith("/file/bot")) {
        return new Response(fakePngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (method === "getFile") {
        tgCalls.push({ method, body });
        return new Response(
          JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: "photos/logo.png" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(JSON.stringify({ ok: true, result: { message_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (u.origin === "http://gateway.local:3220") {
      assert.equal(opts.headers?.authorization, "Bearer test-gw-token");
      if (u.pathname === "/api/branding") {
        brandingFetchCount++;
        return new Response(
          JSON.stringify({
            ok: true,
            branding: {
              companyName: liveCompanyName,
              assistantName: "Lex",
              logoUrl: "/api/branding/logo?v=1",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const m = /^\/api\/host\/actors\/by-channel\/telegram\/([^/]+)$/.exec(u.pathname);
      if (m) {
        const actor = actorsByTgId.get(decodeURIComponent(m[1]));
        if (!actor) return new Response(JSON.stringify({ error: "Not bound" }), { status: 404 });
        return new Response(JSON.stringify({ actor }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname === "/api/host/admin-command" && opts.method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        adminCommandCalls.push(body);
        if (body.commandText.startsWith("/brand set company ")) {
          liveCompanyName = body.commandText.replace(/^\/brand set company\s+/i, "").trim();
          return new Response(
            JSON.stringify({
              ok: true,
              brandingChanged: true,
              text: `Updated companyName to ${liveCompanyName}.`,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            brandingChanged: false,
            text: `Executed ${body.commandText} for ${body.actorId}`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/host/branding/logo" && opts.method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        logoUploadCalls.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            branding: {
              companyName: liveCompanyName,
              logoUrl: "/api/branding/logo?v=2",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }

    return origFetch(url, opts);
  };

  try {
    // Prime branding cache
    const initialBrand = await bot.getLiveBranding();
    assert.equal(initialBrand.companyName, "OmniSeed");
    assert.equal(brandingFetchCount, 1);

    // 1. Owner in DM runs /fleet status, /fleet mint ..., /brand, /brand set company Northstar
    for (const cmd of [
      "/fleet status",
      "/fleet mint Alice Sales",
      "/brand",
      "/brand set company Northstar",
    ]) {
      await bot.handleUpdate({
        update_id: 9100,
        message: {
          message_id: 10,
          chat: { id: OWNER_ID, type: "private" },
          from: { id: OWNER_ID, first_name: "Mike" },
          text: cmd,
        },
      });
    }
    assert.equal(adminCommandCalls.length, 4);
    assert.deepEqual(adminCommandCalls[0], {
      commandText: "/fleet status",
      actorId: "local-owner",
      channel: "telegram",
      externalId: String(OWNER_ID),
    });
    assert.equal(adminCommandCalls[3].commandText, "/brand set company Northstar");
    const lastOwnerReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(lastOwnerReply.body.text, /Updated companyName to Northstar\./);

    // Branding cache was automatically invalidated by brandingChanged: true!
    const refreshedBrand = await bot.getLiveBranding();
    assert.equal(refreshedBrand.companyName, "Northstar");
    assert.equal(brandingFetchCount, 2);

    // 2. Paired Fleet Admin in DM runs /fleet status and uploads photo with caption /brand logo
    await bot.handleUpdate({
      update_id: 9105,
      message: {
        message_id: 15,
        chat: { id: FLEET_ADMIN_ID, type: "private" },
        from: { id: FLEET_ADMIN_ID, first_name: "Claire" },
        text: "/fleet status",
      },
    });
    assert.equal(adminCommandCalls.length, 5);
    assert.equal(adminCommandCalls[4].actorId, "claire-admin");
    assert.equal(adminCommandCalls[4].externalId, String(FLEET_ADMIN_ID));

    await bot.handleUpdate({
      update_id: 9106,
      message: {
        message_id: 16,
        chat: { id: FLEET_ADMIN_ID, type: "private" },
        from: { id: FLEET_ADMIN_ID, first_name: "Claire" },
        caption: "/brand logo",
        photo: [{ file_id: "file_logo_png_1", file_unique_id: "u1", width: 256, height: 256 }],
      },
    });
    assert.equal(logoUploadCalls.length, 1);
    assert.deepEqual(logoUploadCalls[0], {
      dataBase64: fakePngBytes.toString("base64"),
      mimeType: "image/png",
      actorId: "claire-admin",
      channel: "telegram",
    });
    const logoReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(logoReply.body.text, /Company logo updated for <b>Northstar<\/b>/);
    assert.match(logoReply.body.text, /Web, Telegram, and WhatsApp/);
    assert.doesNotMatch(logoReply.body.text, /\u2014/);

    // 3. Regular member in DM is STRICTLY BLOCKED on /fleet, /brand, and photo /brand logo (ZERO gateway admin calls!)
    const adminCountBeforeMember = adminCommandCalls.length;
    const logoCountBeforeMember = logoUploadCalls.length;
    for (const cmd of ["/fleet status", "/brand", "/brand set company Hacked"]) {
      await bot.handleUpdate({
        update_id: 9110,
        message: {
          message_id: 20,
          chat: { id: MEMBER_ID, type: "private" },
          from: { id: MEMBER_ID, first_name: "Steve" },
          text: cmd,
        },
      });
      const blockReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      assert.equal(
        blockReply.body.text,
        "Admin access required. Only workspace owners and fleet admins can run fleet or branding commands.",
      );
    }
    await bot.handleUpdate({
      update_id: 9115,
      message: {
        message_id: 25,
        chat: { id: MEMBER_ID, type: "private" },
        from: { id: MEMBER_ID, first_name: "Steve" },
        caption: "/brand logo",
        photo: [{ file_id: "file_member_attempt", file_unique_id: "u2", width: 128, height: 128 }],
      },
    });
    const memberLogoBlock = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.equal(
      memberLogoBlock.body.text,
      "Admin access required. Only workspace owners and fleet admins can run fleet or branding commands.",
    );
    assert.equal(adminCommandCalls.length, adminCountBeforeMember);
    assert.equal(logoUploadCalls.length, logoCountBeforeMember);

    // 4. ANY user (even the Owner!) in a group chat is STRICTLY BLOCKED on /fleet, /brand, and photo /brand logo!
    for (const [actorId, cmd] of [
      [OWNER_ID, "/fleet status"],
      [OWNER_ID, "/brand set company GroupHack"],
      [MEMBER_ID, "/fleet people"],
    ]) {
      await bot.handleUpdate({
        update_id: 9120,
        message: {
          message_id: 30,
          chat: { id: GROUP_CHAT_ID, type: "supergroup", title: "Company Chat" },
          from: { id: actorId, first_name: "User" },
          text: cmd,
        },
      });
      const groupBlock = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      assert.equal(
        groupBlock.body.text,
        "Admin fleet and branding commands only work in a direct message with the bot.",
      );
    }
    await bot.handleUpdate({
      update_id: 9125,
      message: {
        message_id: 35,
        chat: { id: GROUP_CHAT_ID, type: "supergroup", title: "Company Chat" },
        from: { id: OWNER_ID, first_name: "Mike" },
        caption: "/brand logo",
        photo: [{ file_id: "file_group_logo", file_unique_id: "u3", width: 128, height: 128 }],
      },
    });
    const groupLogoBlock = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.equal(
      groupLogoBlock.body.text,
      "Admin fleet and branding commands only work in a direct message with the bot.",
    );
    assert.equal(adminCommandCalls.length, adminCountBeforeMember);
    assert.equal(logoUploadCalls.length, logoCountBeforeMember);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.invalidateBrandingCache();
  }
});

test("5. One-tap /start pair_<CODE> pairs employee immediately and paired employees get self-serve /web 1-tap re-login links while revoked/unpaired users are blocked", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  bot.invalidateBrandingCache();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const STEVE_TG = 900031;
  const ISABEL_TG = 900032;
  const REVOKED_TG = 900033;

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const redeemCalls = [];
  const inviteCalls = [];
  let nextMsgId = 5000;

  const actorsByTgId = new Map([
    [
      String(ISABEL_TG),
      {
        actorId: "maya-patel",
        name: "Maya Patel",
        role: "Senior Solicitor",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(JSON.stringify({ ok: true, result: { message_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (u.origin === "http://gateway.local:3220") {
      if (u.pathname === "/api/branding") {
        return new Response(
          JSON.stringify({
            ok: true,
            branding: {
              companyName: "Northstar",
              assistantName: "Lex",
              channelGreeting: "Welcome to Northstar.",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u.pathname === "/api/host/channels/pair/redeem" && opts.method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        redeemCalls.push(body);
        if (body.code === "STEV7788" && body.channel === "telegram") {
          const steveActor = {
            actorId: "alex-chen",
            name: "Alex Chen",
            role: "Partner",
            fleetRole: "member",
            status: "active",
          };
          actorsByTgId.set(String(body.externalId), steveActor);
          return new Response(
            JSON.stringify({ ok: true, actor: steveActor }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid code" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }

      const byChannel = /^\/api\/host\/actors\/by-channel\/telegram\/([^/]+)$/.exec(u.pathname);
      if (byChannel) {
        const externalId = decodeURIComponent(byChannel[1]);
        const actor = actorsByTgId.get(externalId);
        if (!actor) {
          return new Response(JSON.stringify({ found: false, active: false }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            found: true,
            active: actor.status === "active",
            revoked: actor.status !== "active",
            status: actor.status,
            actorId: actor.actorId,
            actor,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const inviteMatch = /^\/api\/host\/actors\/([^/]+)\/invite$/.exec(u.pathname);
      if (inviteMatch && opts.method === "POST") {
        const targetActorId = decodeURIComponent(inviteMatch[1]);
        const body = JSON.parse(String(opts.body || "{}"));
        inviteCalls.push({ actorId: targetActorId, body });
        const tok = `inv_${targetActorId}_15m`;
        return new Response(
          JSON.stringify({
            token: tok,
            inviteUrl: `${body.publicOrigin}/auth/invite?token=${encodeURIComponent(tok)}`,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
    }
    return origFetch(url, opts);
  };

  try {
    // 1. Steve clicks 1-tap https://t.me/northstar_bot?start=pair_STEV7788
    await bot.handleUpdate({
      update_id: 9201,
      message: {
        message_id: 101,
        chat: { id: STEVE_TG, type: "private" },
        from: { id: STEVE_TG, first_name: "Alex", last_name: "Chen" },
        text: "/start pair_STEV7788",
      },
    });
    assert.equal(redeemCalls.length, 1);
    assert.equal(redeemCalls[0].code, "STEV7788");
    assert.equal(redeemCalls[0].channel, "telegram");
    assert.equal(redeemCalls[0].externalId, String(STEVE_TG));
    const pairReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(pairReply.body.text, /Connected!.*Alex Chen.*Northstar/);
    assert.doesNotMatch(pairReply.body.text, /\u2014/);

    // 2. Now paired, Steve sends /web in DM -> receives his own 15m personal /auth/invite link
    await bot.handleUpdate({
      update_id: 9202,
      message: {
        message_id: 102,
        chat: { id: STEVE_TG, type: "private" },
        from: { id: STEVE_TG, first_name: "Steve" },
        text: "/web",
      },
    });
    assert.equal(inviteCalls.length, 1);
    assert.equal(inviteCalls[0].actorId, "alex-chen");
    assert.equal(inviteCalls[0].body.ttlSeconds, 900);
    const steveWebReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(steveWebReply.body.text, /Northstar Workspace/);
    assert.match(steveWebReply.body.text, /Alex Chen/);
    assert.doesNotMatch(steveWebReply.body.text, /\u2014/);
    assert.equal(
      steveWebReply.body.reply_markup.inline_keyboard[0][0].web_app?.url,
      `https://${EMPLOYEE_HOST}/auth/invite?token=inv_alex-chen_15m`,
    );
    assert.equal(steveWebReply.body.reply_markup.inline_keyboard[0][0].url, undefined);

    // 3. Isabel sends /web in DM -> receives HER own personal /auth/invite link (invisible multi-actor routing!)
    await bot.handleUpdate({
      update_id: 9203,
      message: {
        message_id: 103,
        chat: { id: ISABEL_TG, type: "private" },
        from: { id: ISABEL_TG, first_name: "Isabel" },
        text: "/web",
      },
    });
    assert.equal(inviteCalls.length, 2);
    assert.equal(inviteCalls[1].actorId, "maya-patel");
    const isabelWebReply = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(isabelWebReply.body.text, /Maya Patel/);
    assert.equal(
      isabelWebReply.body.reply_markup.inline_keyboard[0][0].web_app?.url,
      `https://${EMPLOYEE_HOST}/auth/invite?token=inv_maya-patel_15m`,
    );

    // 4. Revoked employee sending /web gets blocked cleanly and does NOT mint an invite
    actorsByTgId.set(String(REVOKED_TG), {
      actorId: "former-staff",
      name: "Former Staff",
      role: "Paralegal",
      fleetRole: "member",
      status: "revoked",
    });
    await bot.handleUpdate({
      update_id: 9204,
      message: {
        message_id: 104,
        chat: { id: REVOKED_TG, type: "private" },
        from: { id: REVOKED_TG, first_name: "Former" },
        text: "/web",
      },
    });
    assert.equal(inviteCalls.length, 2);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.invalidateBrandingCache();
  }
});

test("6. Paired Owner (in allowedUserIds AND bound to active fleet owner actor) resolves real actorId for /fleet, /brand, /checkin, and actor-scoped /web", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  bot.invalidateBrandingCache();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  const tgCalls = [];
  const adminCommandCalls = [];
  const checkinCalls = [];
  const inviteCalls = [];
  const jsonResponse = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.origin === "https://api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      tgCalls.push({ method, body });
      return jsonResponse({ ok: true, result: { message_id: tgCalls.length, text: body.text || "" } });
    }
    if (u.origin === "http://gateway.local:3220") {
      if (u.pathname === `/api/host/actors/by-channel/telegram/${OWNER_ID}`) {
        return jsonResponse({
          found: true,
          active: true,
          actor: {
            actorId: "founder-owner",
            name: "Founder Owner",
            role: "founder",
            fleetRole: "owner",
            trustTier: "private",
            status: "active",
          },
        });
      }
      if (u.pathname === "/api/branding") {
        return jsonResponse({
          branding: { companyName: "Acme Legal", assistantName: "Acme Assistant", accentColor: "#023225" },
        });
      }
      if (u.pathname === "/api/host/admin-command" && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        adminCommandCalls.push(body);
        return jsonResponse({ ok: true, text: `OK:${body.actorId}:${body.commandText}`, brandingChanged: false });
      }
      if (u.pathname === "/api/checkins" && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        checkinCalls.push(body);
        return jsonResponse({
          ok: true,
          checkin: { id: "chk-1", title: body.title, actorId: body.actorId, cadence: "once", nextRunAt: Date.now() + 3600000 },
        });
      }
      if (u.pathname === "/api/host/actors/founder-owner/invite" && opts.method === "POST") {
        inviteCalls.push(JSON.parse(opts.body));
        return jsonResponse({
          ok: true,
          token: "owner-actor-invite-tok",
          inviteUrl: "https://acme.example.com/auth/invite?token=owner-actor-invite-tok",
        });
      }
    }
    return new Response("not found", { status: 404 });
  };

  try {
    await bot.handleUpdate({
      update_id: 9301,
      message: {
        message_id: 201,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/fleet status",
      },
    });
    await bot.handleUpdate({
      update_id: 9302,
      message: {
        message_id: 202,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/brand",
      },
    });
    await bot.handleUpdate({
      update_id: 9303,
      message: {
        message_id: 203,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/checkin 3h Review partner brief",
      },
    });
    await bot.handleUpdate({
      update_id: 9304,
      message: {
        message_id: 204,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/web",
      },
    });

    assert.equal(adminCommandCalls.length, 2);
    assert.equal(adminCommandCalls[0].actorId, "founder-owner");
    assert.equal(adminCommandCalls[0].commandText, "/fleet status");
    assert.equal(adminCommandCalls[1].actorId, "founder-owner");
    assert.equal(adminCommandCalls[1].commandText, "/brand");

    assert.equal(checkinCalls.length, 1);
    assert.equal(checkinCalls[0].actorId, "founder-owner");

    assert.equal(inviteCalls.length, 1);
    const webReply = tgCalls[tgCalls.length - 1];
    assert.match(webReply.body.text, /Acme Legal Workspace/);
    assert.match(webReply.body.text, /Founder Owner/);
    assert.equal(
      webReply.body.reply_markup.inline_keyboard[0][0].web_app?.url,
      "https://acme.example.com/auth/invite?token=owner-actor-invite-tok",
    );
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.invalidateBrandingCache();
  }
});

test("7. /auth-check with neo_auth resolves paired fleet owner actor via cached lookup in multi-actor mode instead of hardcoded local-owner", async () => {
  bot.clearFleetActorCacheForTests();
  process.env.OMOS_FLEET_MULTI_ACTOR = "1";

  let lookupCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (
      u.origin === "http://gateway.local:3220" &&
      u.pathname === `/api/host/actors/by-channel/telegram/${OWNER_ID}`
    ) {
      lookupCalls++;
      return new Response(
        JSON.stringify({
          found: true,
          active: true,
          actor: {
            actorId: "founder-owner",
            name: "Founder Owner",
            role: "founder",
            fleetRole: "owner",
            trustTier: "private",
            status: "active",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, opts);
  };

  try {
    const neoCookie = bot.mintNeoCookie(OWNER_ID);
    await withAuthServer(async (baseUrl) => {
      // 1. First /auth-check resolves paired owner actor headers (NOT local-owner)
      const res1 = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `neo_auth=${neoCookie}`,
        },
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("x-omos-actor-id"), "founder-owner");
      assert.equal(res1.headers.get("x-omos-actor-name"), "Founder Owner");
      assert.equal(res1.headers.get("x-omos-actor-role"), "owner");
      assert.equal(lookupCalls, 1);

      // 2. Immediate repeat hits in-memory fleet actor cache (0 extra gateway calls)
      const res2 = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `neo_auth=${neoCookie}`,
        },
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-omos-actor-id"), "founder-owner");
      assert.equal(lookupCalls, 1);

      // 3. When multi-actor mode is disabled, legacy neo_auth stays local-owner
      delete process.env.OMOS_FLEET_MULTI_ACTOR;
      const res3 = await origFetch(`${baseUrl}/auth-check`, {
        headers: {
          "x-forwarded-host": EMPLOYEE_HOST,
          cookie: `neo_auth=${neoCookie}`,
        },
      });
      assert.equal(res3.status, 200);
      assert.equal(res3.headers.get("x-omos-actor-id"), "local-owner");
      assert.equal(res3.headers.get("x-omos-actor-role"), "owner");
    });
  } finally {
    delete process.env.OMOS_FLEET_MULTI_ACTOR;
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
  }
});

test("7. Executive Telegram UX polish: brand-pure 7-command menu, split /start vs /help, Markdown preserved at turn_end, Open Browser button, runtime path scrubbing, and HTML Check-In delivery", async () => {
  bot.setBotIdentity({ id: 555000, username: "northstar_bot" });
  bot.clearFleetActorCacheForTests();
  bot.invalidateBrandingCache();
  delete process.env.TELEGRAM_SHOW_BRANCH_HEADERS;
  process.env.PUBLIC_HOST = EMPLOYEE_HOST;

  // A. Brand-pure 7-command menu with zero OpenCode / omos / Neo / em dashes
  const cmds = bot.buildBotCommandsList({
    companyName: "Northstar",
    assistantName: "Lex",
  });
  assert.deepEqual(
    cmds.map((c) => c.command),
    ["start", "web", "browser", "checkin", "followups", "quiet", "help"],
  );
  const cmdText = JSON.stringify(cmds);
  assert.doesNotMatch(cmdText, /opencode|omos|browseros|\bneo\b|\u2014/i);
  assert.match(cmds.find((c) => c.command === "web").description, /Northstar workspace/);

  // B. Check-In HTML rendering + SKILL.md code protection + zero em dashes
  const checkinMsg = bot.buildCheckinDeliveryMessage({
    id: "dlv-1",
    actorId: "alex-chen",
    items: [
      {
        checkinId: "chk-1",
        title: "Sponsor Audit Reminder",
        summary: "### Next Steps\n- Review **compliance** notes in SKILL.md\n- Check runtime/conversations/0123456789abcdef0123456789abcdef.json",
      },
    ],
  });
  assert.match(checkinMsg.text, /<b>Next Steps<\/b>/);
  assert.match(checkinMsg.text, /<b>compliance<\/b>/);
  assert.match(checkinMsg.text, /<code>SKILL\.md<\/code>/);
  assert.doesNotMatch(checkinMsg.text, /###|runtime\/conversations\/|\u2014/);

  // C. End-to-end /start vs /help, Check-In poll disable_web_page_preview, and browser tool Open Browser button
  const tgCalls = [];
  const origFetch = globalThis.fetch;
  let nextMsgId = 5000;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(JSON.stringify({ ok: true, result: { message_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.origin === "http://gateway.local:3220") {
      if (u.pathname === "/api/branding") {
        return new Response(
          JSON.stringify({
            ok: true,
            branding: {
              companyName: "Northstar",
              assistantName: "Lex",
              tagline: "Executive advisory workspace",
              channelGreeting: "Ready whenever you are.",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/checkins/deliveries") {
        return new Response(
          JSON.stringify({
            deliveries: [
              {
                id: "dlv-poll-1",
                actorId: "local-owner",
                items: [
                  {
                    checkinId: "chk-poll-1",
                    title: "Morning Brief",
                    summary: "### Summary\n**All tasks on track** in SKILL.md",
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname.endsWith("/ack")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname.startsWith("/api/host/actors/by-channel/telegram/")) {
        return new Response(JSON.stringify({ found: false }), { status: 404 });
      }
    }
    return origFetch(url, opts);
  };

  try {
    // 1. /start -> crisp executive 4-line branded greeting + 2 clean buttons (zero developer clutter)
    await bot.handleUpdate({
      update_id: 9401,
      message: {
        message_id: 301,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/start",
      },
    });
    const startMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.match(startMsg.body.text, /<b>Northstar · Lex<\/b>\n<i>Executive advisory workspace<\/i>\n\nReady whenever you are\./);
    assert.match(startMsg.body.text, /Choose an option below or type \/help anytime\./);
    assert.doesNotMatch(startMsg.body.text, /Repo:|Mode:|Traces:|OpenCode|omos|BrowserOS|\u2014/i);
    const startBtns = startMsg.body.reply_markup.inline_keyboard.flat();
    assert.deepEqual(startBtns, [
      { text: "🌐 Open Workspace", web_app: { url: `https://${EMPLOYEE_HOST}/` } },
      { text: "📖 Commands & Help", callback_data: "show_help" },
    ]);

    // 1b. /start omits duplicate /help when channelGreeting already mentions /help, and uses url fallback in group chats
    const dedupStart = bot.buildStartMessagePayload(
      {
        companyName: "Northstar",
        assistantName: "Lex",
        tagline: "Executive advisory workspace",
        channelGreeting: "Ask a question, upload a file, or type /help for commands.",
      },
      { isGroup: false },
    );
    assert.match(
      dedupStart.text,
      /<b>Northstar · Lex<\/b>\n<i>Executive advisory workspace<\/i>\n\nAsk a question, upload a file, or type \/help for commands\./,
    );
    assert.equal((dedupStart.text.match(/\/help\b/g) || []).length, 1, "Must omit redundant second /help");
    assert.deepEqual(dedupStart.reply_markup.inline_keyboard[0][0], {
      text: "🌐 Open Workspace",
      web_app: { url: `https://${EMPLOYEE_HOST}/` },
    });

    const groupStart = bot.buildStartMessagePayload(
      {
        companyName: "Northstar",
        assistantName: "Lex",
        tagline: "Executive advisory workspace",
        channelGreeting: "Ready in this group.",
      },
      { isGroup: true },
    );
    assert.deepEqual(groupStart.reply_markup.inline_keyboard[0][0], {
      text: "🌐 Open Workspace",
      url: `https://${EMPLOYEE_HOST}/`,
    });

    // 2. /help -> scannable Personal + DM Admin commands, zero duplicate /web, zero developer buttons, native web_app in DM vs url in group
    await bot.handleUpdate({
      update_id: 9402,
      message: {
        message_id: 302,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/help",
      },
    });
    const helpMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.equal((helpMsg.body.text.match(/\/web\b/g) || []).length, 1, "No duplicate /web in /help");
    assert.doesNotMatch(helpMsg.body.text, /Repo:|Mode:|OpenCode|omos|BrowserOS|🌿 Branches|\u2014/i);
    const helpBtns = helpMsg.body.reply_markup.inline_keyboard.flat();
    assert.equal(helpBtns.some((b) => /show_branches|show_sessions|new_session/.test(b.callback_data || "")), false);
    assert.deepEqual(helpBtns, [
      { text: "🌐 Open Workspace", web_app: { url: `https://${EMPLOYEE_HOST}/` } },
    ]);
    const groupHelp = bot.buildHelpMessagePayload({
      branding: { companyName: "Northstar" },
      isOwner: false,
      isAdmin: false,
      isGroup: true,
    });
    assert.deepEqual(groupHelp.reply_markup.inline_keyboard[0][0], {
      text: "🌐 Open Workspace",
      url: `https://${EMPLOYEE_HOST}/`,
    });

    // 2b. /browser in DM -> native web_app Mini App button
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 9403,
      message: {
        message_id: 303,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/browser",
      },
    });
    const browserCmdMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(browserCmdMsg);
    assert.deepEqual(browserCmdMsg.body.reply_markup.inline_keyboard, [
      [{ text: "🌐 Open Browser", web_app: { url: `https://${EMPLOYEE_HOST}/browser` } }],
    ]);

    // 2c. /admin ALWAYS stays external browser url (NEVER web_app!)
    tgCalls.length = 0;
    await bot.handleUpdate({
      update_id: 9404,
      message: {
        message_id: 304,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, first_name: "Founder" },
        text: "/admin",
      },
    });
    const adminCmdMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(adminCmdMsg);
    const adminBtn = adminCmdMsg.body.reply_markup.inline_keyboard[0][0];
    assert.ok(adminBtn.url && adminBtn.url.startsWith(`https://${ADMIN_HOST}/`), "Admin must use external url");
    assert.equal(adminBtn.web_app, undefined, "Admin button must NEVER use web_app");

    // 3. Check-in poll sends HTML with disable_web_page_preview: true
    tgCalls.length = 0;
    const pollRes = await bot.pollCheckinDeliveriesOnce();
    assert.equal(pollRes.delivered, 1);
    const sentCheckin = tgCalls.find((c) => c.method === "sendMessage");
    assert.ok(sentCheckin);
    assert.equal(sentCheckin.body.disable_web_page_preview, true);
    assert.match(sentCheckin.body.text, /<b>Summary<\/b>/);
    assert.match(sentCheckin.body.text, /<b>All tasks on track<\/b>/);

    // 4. deliverTurnResult preserves rich Markdown HTML, strips runtime/conversations/<hex>.json, and attaches Open Browser button when browser tools were used in DM
    tgCalls.length = 0;
    await bot.deliverTurnResult({
      chatId: OWNER_ID,
      threadId: undefined,
      sessionID: "ses-browser-ux",
      userId: OWNER_ID,
      statusMsg: { message_id: 777 },
      startedAt: Date.now() - 3000,
      anchorMessageId: null,
      runCtx: {
        branch: "stream/sponsor-portal",
        chatType: "private",
        trustTier: "private",
        cachedToolSteps: [
          { name: "mcp_browseros-neo_run", status: "completed", target: "portal" },
        ],
        textByMsg: new Map([
          [
            "default",
            "### Portal Ready\n\n- **Account:** Verified\n- Saved log: runtime/conversations/abcdef0123456789abcdef0123456789.json\n- Open [Portal](https://example.com)",
          ],
        ]),
        textOrder: ["default"],
      },
      skipIfEmpty: false,
    });
    const browserEdit = tgCalls.find((c) => c.method === "editMessageText");
    assert.ok(browserEdit);
    assert.doesNotMatch(browserEdit.body.text, /🌿 <code>stream\//);
    assert.doesNotMatch(browserEdit.body.text, /runtime\/conversations\//);
    assert.match(browserEdit.body.text, /<b>Portal Ready<\/b>/);
    assert.match(browserEdit.body.text, /<b>Account:<\/b> Verified/);
    assert.match(browserEdit.body.text, /<a href="https:\/\/example\.com">Portal<\/a>/);
    assert.deepEqual(browserEdit.body.reply_markup.inline_keyboard, [
      [{ text: "🌐 Open Browser", web_app: { url: `https://${EMPLOYEE_HOST}/browser` } }],
    ]);
    assert.equal(browserEdit.body.parse_mode, "HTML");

    // 4b. Single-bubble turn_end edit preserves <b> and • bullets even if complete envelope carries terminal-stripped plain text
    tgCalls.length = 0;
    const singleRunCtx = {
      branch: "main",
      chatType: "private",
      trustTier: "private",
      cachedToolSteps: [],
      textByMsg: new Map(),
      textOrder: [],
      scheduleUpdate: () => {},
    };
    const streamedMd =
      "* **Defined CoS:** Required for overseas visa applicants.\n* **Undefined CoS:** Used for in-country applicants.";
    const strippedPlain =
      " Defined CoS: Required for overseas visa applicants.\n Undefined CoS: Used for in-country applicants.";
    bot.foldGatewayText("ses-single-bubble-edit", streamedMd, singleRunCtx, { full: false });
    // Simulate terminal-stripped complete envelope arriving at turn_end
    bot.foldGatewayText("ses-single-bubble-edit", strippedPlain, singleRunCtx, { full: true });
    await bot.deliverTurnResult({
      chatId: OWNER_ID,
      threadId: undefined,
      sessionID: "ses-single-bubble-edit",
      userId: OWNER_ID,
      statusMsg: { message_id: 779 },
      startedAt: Date.now() - 1000,
      anchorMessageId: null,
      runCtx: singleRunCtx,
      skipIfEmpty: false,
    });
    const singleBubbleEdit = tgCalls.find((c) => c.method === "editMessageText");
    assert.ok(singleBubbleEdit, "Expected single-bubble editMessageText");
    assert.equal(singleBubbleEdit.body.parse_mode, "HTML");
    assert.match(singleBubbleEdit.body.text, /• <b>Defined CoS:<\/b> Required for overseas visa applicants\./);
    assert.match(singleBubbleEdit.body.text, /• <b>Undefined CoS:<\/b> Used for in-country applicants\./);

    // 5. Same browser tool in a GROUP chat MUST NEVER attach a personal Open Browser button!
    tgCalls.length = 0;
    await bot.deliverTurnResult({
      chatId: GROUP_CHAT_ID,
      threadId: undefined,
      sessionID: "ses-browser-group",
      userId: OWNER_ID,
      statusMsg: { message_id: 778 },
      startedAt: Date.now() - 2000,
      anchorMessageId: null,
      runCtx: {
        branch: "main",
        chatType: "supergroup",
        trustTier: "shared",
        cachedToolSteps: [
          { name: "mcp_browseros-neo_run", status: "completed", target: "portal" },
        ],
        textByMsg: new Map([["default", "**Shared summary ready.**"]]),
        textOrder: ["default"],
      },
      skipIfEmpty: false,
    });
    const groupBrowserEdit = tgCalls.find((c) => c.method === "editMessageText");
    assert.ok(groupBrowserEdit);
    assert.equal(groupBrowserEdit.body.reply_markup, undefined);
  } finally {
    globalThis.fetch = origFetch;
    bot.clearFleetActorCacheForTests();
    bot.invalidateBrandingCache();
  }
});
