import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createApplication } from "../src/application.mjs";
import { compileSource, templateFiles } from "../src/compiler.mjs";
import {
  BrandingStore,
  MAX_LOGO_BYTES,
  computeBrandCssVars,
  createBrandingStore,
  detectLogoMagic,
  resolveChannelGreeting,
  resolveFaviconUrl,
  resolveWelcomeHeadline,
  resolveWelcomeSubtext,
  validateBrandingUrl,
  validateHexColor,
} from "../src/gateway/branding-store.mjs";
import { hostDocument, welcomeDocument } from "../src/host-document.mjs";
import {
  buildWorkspaceExport,
  parseZipArchive,
} from "../src/gateway/workspace-export.mjs";
import { executeAdminCommand } from "../src/gateway/admin-omnichannel.mjs";

const root = path.resolve(import.meta.dirname, "..");

const PNG_SAMPLE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const JPEG_SAMPLE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_SAMPLE = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const SVG_SAMPLE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  "utf8",
);

class FakeNativeClient extends EventEmitter {
  offline = false;
  async request(method, params) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status")
      return { model: "test-model", provider: "test" };
    if (method === "snapshot" && params?.action === "models")
      return { models: [{ id: "test-model", source: "test" }] };
    if (method === "snapshot" && params?.action === "sessions")
      return { sessions: [] };
    if (method === "snapshot" && params?.action === "session")
      return { history: [] };
    if (method === "snapshot" && params?.action === "fossil.status")
      return { trunk_revision: "0".repeat(40), tasks: [], files: [] };
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") return { workers: [] };
    return {};
  }
  async close() {
    this.offline = true;
  }
}

function rawHttpRequest(
  port,
  { method = "GET", path: reqPath, headers = {}, body = null },
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: buf,
            text: buf.toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("1. BrandingStore: env defaults, atomic persistence, strict hex/URL/XSS validation, magic bytes, 256 KB cap, and WCAG contrast", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-brand-store-"));
  after(() => fs.rm(tmp, { recursive: true, force: true }));

  const env = {
    OMOS_COMPANY_NAME: "Northstar Partners",
    OMOS_ASSISTANT_NAME: "Northstar AI",
    OMOS_BRAND_TAGLINE: "Client Advisory Platform",
    OMOS_BRAND_ACCENT: "#1D3557",
    OMOS_BRAND_SURFACE: "#F7F6F2",
    OMOS_BRAND_SUPPORT_EMAIL: "help@northstar.example",
  };

  const store = createBrandingStore({ stateDir: tmp, env });
  const initial = store.getBranding();
  assert.equal(initial.companyName, "Northstar Partners");
  assert.equal(initial.assistantName, "Northstar AI");
  assert.equal(initial.tagline, "Client Advisory Platform");
  assert.equal(initial.accentColor, "#1d3557");
  assert.equal(initial.surfaceColor, "#f7f6f2");
  assert.equal(initial.supportEmail, "help@northstar.example");
  assert.equal(initial.updatedBy, "system");
  assert.equal(resolveWelcomeHeadline(initial), "Welcome to Northstar Partners");
  assert.equal(
    resolveWelcomeSubtext(initial),
    "Activate your private AI workspace and dedicated browser.",
  );
  assert.equal(
    resolveChannelGreeting(initial),
    "Hi! I am Northstar AI for Northstar Partners. Send a message anytime or type /help for commands.",
  );

  // Strict hex validation
  assert.equal(validateHexColor("#AABBCC"), "#aabbcc");
  for (const badColor of ["red", "#fff", "#12345g", "#1234567", "rgb(1,2,3)", ""]) {
    assert.throws(() => validateHexColor(badColor), /hex color/i);
  }

  // Strict URL & XSS rejection
  assert.equal(validateBrandingUrl(""), "");
  assert.equal(validateBrandingUrl("/api/branding/logo?v=abc123"), "/api/branding/logo?v=abc123");
  assert.equal(
    validateBrandingUrl("https://cdn.northstar.example/logo.png"),
    "https://cdn.northstar.example/logo.png",
  );
  for (const unsafeUrl of [
    "javascript:alert(1)",
    "JAVASCRIPT:void(0)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "https://cdn.example.com/<script>alert(1)</script>",
    "http://insecure.example.com/logo.png",
    "vbscript:msgbox(1)",
  ]) {
    assert.throws(
      () => validateBrandingUrl(unsafeUrl),
      /disallowed|https|unsafe/i,
      `Expected URL "${unsafeUrl}" to be rejected`,
    );
  }

  // Update branding and verify atomic persistence across reload
  const updated = store.updateBranding(
    {
      companyName: "Meridian Legal",
      assistantName: "Meridian Desk",
      accentColor: "#facc15",
      welcomeHeadline: "Welcome to Meridian Counsel",
      channelGreeting: "Hello from Meridian Desk. Ask anything or type /help.",
    },
    { updatedBy: "admin:web:mike-ajijola" },
  );
  assert.equal(updated.branding.companyName, "Meridian Legal");
  assert.equal(updated.branding.updatedBy, "admin:web:mike-ajijola");

  // WCAG contrast derivation: light yellow accent gets dark #111827 foreground; dark forest gets #ffffff
  assert.equal(updated.cssVars["--brand-accent"], "#facc15");
  assert.equal(updated.cssVars["--brand-accent-fg"], "#111827");
  assert.equal(
    computeBrandCssVars({ accentColor: "#1e4d3a", surfaceColor: "#f8f7f4" })[
      "--brand-accent-fg"
    ],
    "#ffffff",
  );

  // Reload from disk into new BrandingStore instance
  const reloaded = new BrandingStore({ stateDir: tmp, env });
  assert.equal(reloaded.getBranding().companyName, "Meridian Legal");
  assert.equal(reloaded.getBranding().assistantName, "Meridian Desk");
  assert.equal(reloaded.getBranding().accentColor, "#facc15");

  // Magic-byte validation: PNG, JPEG, WebP succeed; SVG, HTML, random bytes, >256KB rejected
  assert.deepEqual(detectLogoMagic(PNG_SAMPLE), { mimeType: "image/png", ext: "png" });
  assert.deepEqual(detectLogoMagic(JPEG_SAMPLE), { mimeType: "image/jpeg", ext: "jpg" });
  assert.deepEqual(detectLogoMagic(WEBP_SAMPLE), { mimeType: "image/webp", ext: "webp" });

  assert.throws(() => detectLogoMagic(SVG_SAMPLE), /SVG/i);
  assert.throws(() => detectLogoMagic(Buffer.from("<html><body>hi</body></html>")), /SVG|HTML/i);
  assert.throws(() => detectLogoMagic(Buffer.from("not an image at all")), /Unsupported/i);
  assert.throws(
    () =>
      store.saveLogoBuffer({
        buffer: Buffer.concat([PNG_SAMPLE, Buffer.alloc(MAX_LOGO_BYTES)]),
        mimeType: "image/png",
      }),
    /256 KB|exceeds/i,
  );
  assert.throws(
    () =>
      store.saveLogoBuffer({
        buffer: PNG_SAMPLE,
        mimeType: "image/svg+xml",
      }),
    /Unsupported logo MIME/i,
  );

  // Save valid PNG logo, then replace with WebP, verify binary retrieval & reset cleanup
  const pngSaved = store.saveLogoBuffer({
    buffer: PNG_SAMPLE,
    mimeType: "image/png",
    updatedBy: "admin:web:mike-ajijola",
  });
  assert.equal(pngSaved.mimeType, "image/png");
  assert.equal(pngSaved.size, PNG_SAMPLE.length);
  assert.match(pngSaved.branding.logoUrl, /^\/api\/branding\/logo\?v=[a-f0-9]{16}$/);
  assert.equal(store.getLogoBinary().mimeType, "image/png");

  const webpSaved = store.saveLogoBuffer({
    buffer: WEBP_SAMPLE,
    mimeType: "image/webp",
    updatedBy: "admin:web:mike-ajijola",
  });
  assert.equal(webpSaved.mimeType, "image/webp");
  assert.equal(store.getLogoBinary().mimeType, "image/webp");
  assert.ok(store.getLogoBinary().buffer.equals(WEBP_SAMPLE));

  const reset = store.resetBranding({ updatedBy: "admin:web:mike-ajijola" });
  assert.equal(reset.branding.companyName, "Northstar Partners");
  assert.equal(reset.branding.logoUrl, "");
  assert.equal(store.getLogoBinary(), null);
});

test("2. HTTP Origin Isolation, Public/Admin Branding APIs, Projection Cache Invalidation, and Live /welcome SSR", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-brand-http-"));
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(tmp, "project"),
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    token: "secret-gateway-token",
    publicOrigin: "https://app.example.com",
    env: {
      ...process.env,
      HOME: tmp,
      OMOS_ADMIN_HOST: "admin.example.com",
    },
    createClient: () => new FakeNativeClient(),
  });
  const fakeBundle = {
    script: "console.log('ui');",
    css: "body{}",
    projection: { records: [] },
    sourceHash: "a".repeat(64),
    bundleHash: "b".repeat(64),
    workspace: "ws-brand-test",
  };
  app.artifacts.saved = fakeBundle;
  app.artifacts.current = fakeBundle;
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const clientId = "44444444-4444-4444-8444-444444444444";

  after(async () => {
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function bootstrapOrigin(host) {
    const shell = await rawHttpRequest(port, {
      path: "/",
      headers: { host, "x-forwarded-proto": "https" },
    });
    assert.equal(shell.status, 200);
    const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(";")[0];
    const csrf = JSON.parse(
      shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    return { cookiePair, csrf, shellText: shell.text };
  }

  const adminSess = await bootstrapOrigin("admin.example.com");
  const appSess = await bootstrapOrigin("app.example.com");

  // Public GET /api/branding works on both Employee & Admin origins without auth
  for (const host of ["app.example.com", "admin.example.com", "gateway:3220"]) {
    const pub = await rawHttpRequest(port, {
      path: "/api/branding",
      headers: { host },
    });
    assert.equal(pub.status, 200);
    assert.match(String(pub.headers["cache-control"]), /public, max-age=5/);
    assert.ok(pub.headers.etag);
    const body = JSON.parse(pub.text);
    assert.equal(body.ok, true);
    assert.equal(body.branding.companyName, "OmniSeed");
    assert.equal(body.cssVars["--brand-accent"], "#1e4d3a");

    const notMod = await rawHttpRequest(port, {
      path: "/api/branding",
      headers: { host, "if-none-match": pub.headers.etag },
    });
    assert.equal(notMod.status, 304);
  }

  // GET /api/branding/logo returns 404 before any logo upload
  const noLogo = await rawHttpRequest(port, {
    path: "/api/branding/logo",
    headers: { host: "app.example.com" },
  });
  assert.equal(noLogo.status, 404);

  // Employee origin MUST get 403 Forbidden on ALL admin branding + admin-command endpoints
  for (const [method, endpoint, payload] of [
    ["GET", "/api/host/branding", null],
    ["PUT", "/api/host/branding", { companyName: "Hacked Co" }],
    ["PATCH", "/api/host/branding", { companyName: "Hacked Co" }],
    ["POST", "/api/host/branding/logo", { dataBase64: PNG_SAMPLE.toString("base64"), mimeType: "image/png" }],
    ["POST", "/api/host/branding/reset", {}],
    ["POST", "/api/host/admin-command", { commandText: "/fleet status" }],
  ]) {
    const blocked = await rawHttpRequest(port, {
      method,
      path: endpoint,
      headers: {
        host: "app.example.com",
        origin: "https://app.example.com",
        cookie: appSess.cookiePair,
        "x-omos-client": clientId,
        "x-omos-csrf": appSess.csrf,
        ...(payload ? { "content-type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : null,
    });
    assert.equal(
      blocked.status,
      403,
      `Employee origin ${method} ${endpoint} must return 403 (got ${blocked.status})`,
    );
  }

  // Initial projection snapshot (cached)
  const projBefore = await rawHttpRequest(port, {
    path: "/api/host/projection",
    headers: {
      host: "app.example.com",
      cookie: appSess.cookiePair,
      "x-omos-client": clientId,
    },
  });
  assert.equal(projBefore.status, 200);
  const projBeforeData = JSON.parse(projBefore.text);
  assert.equal(projBeforeData.bootstrap.assistantName, "OmniSeed");
  assert.equal(projBeforeData.bootstrap.branding.companyName, "OmniSeed");

  // Admin origin PUT /api/host/branding succeeds & invalidates projection cache
  const putRes = await rawHttpRequest(port, {
    method: "PUT",
    path: "/api/host/branding",
    headers: {
      host: "admin.example.com",
      origin: "https://admin.example.com",
      cookie: adminSess.cookiePair,
      "x-omos-csrf": adminSess.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      companyName: "Vanguard Law LLP",
      assistantName: "Vanguard Counsel",
      tagline: "Confidential Legal AI",
      accentColor: "#1d3557",
      surfaceColor: "#f5f4f0",
      welcomeHeadline: "Welcome to Vanguard Law",
      welcomeSubtext: "Sign in to open your confidential legal workspace.",
      supportEmail: "it@vanguardlaw.example",
    }),
  });
  assert.equal(putRes.status, 200);
  const putJson = JSON.parse(putRes.text);
  assert.equal(putJson.ok, true);
  assert.equal(putJson.branding.companyName, "Vanguard Law LLP");
  assert.equal(putJson.cssVars["--brand-accent"], "#1d3557");

  // Admin origin POST /api/host/branding/logo succeeds (PNG) & rejects SVG
  const badSvgRes = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/host/branding/logo",
    headers: {
      host: "admin.example.com",
      origin: "https://admin.example.com",
      cookie: adminSess.cookiePair,
      "x-omos-csrf": adminSess.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      dataBase64: `data:image/svg+xml;base64,${SVG_SAMPLE.toString("base64")}`,
    }),
  });
  assert.equal(badSvgRes.status, 400);

  const logoUploadRes = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/host/branding/logo",
    headers: {
      host: "admin.example.com",
      origin: "https://admin.example.com",
      cookie: adminSess.cookiePair,
      "x-omos-csrf": adminSess.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      dataBase64: `data:image/png;base64,${PNG_SAMPLE.toString("base64")}`,
      mimeType: "image/png",
    }),
  });
  assert.equal(logoUploadRes.status, 200);
  const logoUploadJson = JSON.parse(logoUploadRes.text);
  assert.match(logoUploadJson.branding.logoUrl, /^\/api\/branding\/logo\?v=/);

  // Public GET /api/branding/logo now serves the uploaded PNG with nosniff + cache-control
  const logoGet = await rawHttpRequest(port, {
    path: "/api/branding/logo",
    headers: { host: "app.example.com" },
  });
  assert.equal(logoGet.status, 200);
  assert.equal(logoGet.headers["content-type"], "image/png");
  assert.equal(logoGet.headers["x-content-type-options"], "nosniff");
  assert.match(String(logoGet.headers["cache-control"]), /public, max-age=300/);
  assert.ok(logoGet.buffer.equals(PNG_SAMPLE));

  // Projection immediately reflects live branding & new ETag (zero stale cache)
  const projAfter = await rawHttpRequest(port, {
    path: "/api/host/projection",
    headers: {
      host: "app.example.com",
      cookie: appSess.cookiePair,
      "x-omos-client": clientId,
    },
  });
  assert.equal(projAfter.status, 200);
  assert.notEqual(projAfter.headers.etag, projBefore.headers.etag);
  const projAfterData = JSON.parse(projAfter.text);
  assert.equal(projAfterData.bootstrap.assistantName, "Vanguard Counsel");
  assert.equal(projAfterData.bootstrap.companyName, "Vanguard Law LLP");
  assert.equal(projAfterData.bootstrap.branding.accentColor, "#1d3557");
  assert.equal(projAfterData.bootstrap.session.assistantName, "Vanguard Counsel");

  // SSR GET / shell HTML reflects custom title, favicon, and inline :root CSS vars
  const brandedShell = await rawHttpRequest(port, {
    path: "/",
    headers: { host: "app.example.com", "x-forwarded-proto": "https" },
  });
  assert.equal(brandedShell.status, 200);
  assert.match(brandedShell.text, /<title>Vanguard Law LLP<\/title>/);
  assert.match(brandedShell.text, /--brand-accent:#1d3557/);
  assert.match(brandedShell.text, /--brand-surface:#f5f4f0/);
  assert.match(brandedShell.text, /rel="icon" href="\/api\/branding\/logo\?v=/);

  // SSR GET /welcome reflects live branding & zero em dashes
  const welcomeRes = await rawHttpRequest(port, {
    path: "/welcome",
    headers: { host: "app.example.com", "x-forwarded-proto": "https" },
  });
  assert.equal(welcomeRes.status, 200);
  assert.match(welcomeRes.headers["content-type"], /text\/html/);
  assert.match(welcomeRes.text, /Welcome to Vanguard Law/);
  assert.match(welcomeRes.text, /Vanguard Law LLP/);
  assert.match(welcomeRes.text, /Vanguard Counsel/);
  assert.match(welcomeRes.text, /it@vanguardlaw\.example/);
  assert.match(welcomeRes.text, /--brand-accent:#1d3557/);
  assert.match(welcomeRes.text, /<img class="welcome-logo-img" src="\/api\/branding\/logo\?v=/);
  assert.doesNotMatch(welcomeRes.text, /\u2014/);

  // Internal gateway bearer token can reset branding via POST /api/host/branding/reset
  const resetRes = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/host/branding/reset",
    headers: {
      host: "gateway:3220",
      authorization: "Bearer secret-gateway-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  assert.equal(resetRes.status, 200);
  assert.equal(JSON.parse(resetRes.text).branding.companyName, "OmniSeed");

  const logoAfterReset = await rawHttpRequest(port, {
    path: "/api/branding/logo",
    headers: { host: "app.example.com" },
  });
  assert.equal(logoAfterReset.status, 404);
});

test("3. Unified Admin Omnichannel Engine (executeAdminCommand + POST /api/host/admin-command): full command parity, strict RBAC, and Owner Privacy Lockout", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-admin-omni-"));
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(tmp, "project"),
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    token: "secret-gateway-token",
    publicOrigin: "https://app.example.com",
    env: {
      ...process.env,
      HOME: tmp,
      OMOS_ADMIN_HOST: "admin.example.com",
    },
    createClient: () => new FakeNativeClient(),
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();

  after(async () => {
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const { actors, surfaces, sessions } = app.gateway;

  // Seed actors: owner, org_admin, member, and revoked admin
  await actors.mintActor({
    actorId: "mike-owner",
    name: "Mike Ajijola",
    role: "Founder",
    fleetRole: "owner",
    channels: { telegramId: "10001", whatsappId: "+447700900001" },
  });
  await actors.mintActor({
    actorId: "claire-admin",
    name: "Claire Ops",
    role: "Operations Director",
    fleetRole: "org_admin",
    channels: { telegramId: "10002" },
  });
  await actors.mintActor({
    actorId: "bob-member",
    name: "Bob Analyst",
    role: "Analyst",
    fleetRole: "member",
    channels: { telegramId: "10003" },
  });
  await actors.mintActor({
    actorId: "ex-admin",
    name: "Former Admin",
    role: "Ex-Director",
    fleetRole: "org_admin",
  });
  await actors.revokeActor("ex-admin", { reason: "departed" });

  // Helper to call POST /api/host/admin-command via internal bearer token (as Telegram / WhatsApp bots do)
  async function botCommand(payload) {
    const res = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/admin-command",
      headers: {
        host: "gateway:3220",
        authorization: "Bearer secret-gateway-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, json: JSON.parse(res.text) };
  }

  // Strict RBAC: regular member and revoked admin get 403
  const memberBlocked = await botCommand({
    commandText: "/fleet status",
    actorId: "bob-member",
    channel: "telegram",
  });
  assert.equal(memberBlocked.status, 403);
  assert.equal(memberBlocked.json.ok, false);
  assert.match(memberBlocked.json.error, /Admin access required/i);

  const revokedBlocked = await botCommand({
    commandText: "/fleet status",
    actorId: "ex-admin",
    channel: "telegram",
  });
  assert.equal(revokedBlocked.status, 403);
  assert.equal(revokedBlocked.json.ok, false);

  const anonymousChannelBlocked = await botCommand({
    commandText: "/fleet status",
    channel: "whatsapp",
  });
  assert.equal(anonymousChannelBlocked.status, 403);

  // Owner Privacy Lockout blocks private data inspection even for owner!
  for (const intrusiveCmd of [
    "/fleet read-chat bob-member",
    "/fleet vault bob-member",
    "/fleet passwords",
    "/fleet uploads bob-member",
    "/fleet private-drafts bob-member",
  ]) {
    const locked = await botCommand({
      commandText: intrusiveCmd,
      actorId: "mike-owner",
      channel: "telegram",
    });
    assert.equal(locked.status, 403, `Expected Privacy Lockout for "${intrusiveCmd}"`);
    assert.equal(locked.json.ok, false);
    assert.match(locked.json.text, /Owner Privacy Lockout/i);
    assert.doesNotMatch(locked.json.text, /\u2014/);
  }

  // /fleet status & /admin succeed for owner & org_admin
  const statusRes = await botCommand({
    commandText: "  /FLEET   status  ",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.ok, true);
  assert.equal(statusRes.json.data.activeEmployees, 3);
  assert.equal(statusRes.json.data.revokedEmployees, 1);
  assert.doesNotMatch(statusRes.json.text, /\u2014/);

  const adminAlias = await botCommand({
    commandText: "/admin",
    actorId: "claire-admin",
    channel: "whatsapp",
  });
  assert.equal(adminAlias.status, 200);
  assert.equal(adminAlias.json.ok, true);

  // /fleet people [query]
  const peopleAll = await botCommand({
    commandText: "/fleet people",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(peopleAll.status, 200);
  assert.equal(peopleAll.json.data.people.length, 4);

  const peopleFiltered = await botCommand({
    commandText: "/fleet people analyst",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(peopleFiltered.status, 200);
  assert.equal(peopleFiltered.json.data.people.length, 1);
  assert.equal(peopleFiltered.json.data.people[0].actorId, "bob-member");

  // /fleet mint <Name> | <JobRole> [| <member|admin>] -> returns /welcome?invite=... URL
  const mintRes = await botCommand({
    commandText: "/fleet mint Jane Doe | Senior Counsel | member",
    actorId: "mike-owner",
    channel: "whatsapp",
  });
  assert.equal(mintRes.status, 201);
  assert.equal(mintRes.json.ok, true);
  assert.equal(mintRes.json.data.actor.actorId, "jane-doe");
  assert.match(
    mintRes.json.data.inviteUrl,
    /^https:\/\/app\.example\.com\/welcome\?invite=/,
  );
  // Inspect invite token on /welcome page
  const inviteToken = new URL(mintRes.json.data.inviteUrl).searchParams.get("invite");
  assert.ok(inviteToken);
  const welcomeWithInvite = await rawHttpRequest(port, {
    path: `/welcome?invite=${encodeURIComponent(inviteToken)}`,
    headers: { host: "app.example.com" },
  });
  assert.equal(welcomeWithInvite.status, 200);
  assert.match(welcomeWithInvite.text, /Jane Doe/);
  assert.match(welcomeWithInvite.text, /Senior Counsel/);
  assert.match(welcomeWithInvite.text, /Activate My Workspace/);

  // /fleet mint with | admin maps cleanly to org_admin
  const mintAdminRes = await botCommand({
    commandText: "/fleet mint Sarah Connor | Head of IT | admin",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(mintAdminRes.status, 201);
  assert.equal(mintAdminRes.json.data.actor.fleetRole, "org_admin");

  // /fleet invite <actorId>
  const inviteRes = await botCommand({
    commandText: "/fleet invite jane-doe",
    actorId: "claire-admin",
    channel: "telegram",
  });
  assert.equal(inviteRes.status, 201);
  assert.match(
    inviteRes.json.data.inviteUrl,
    /^https:\/\/app\.example\.com\/welcome\?invite=/,
  );

  // /fleet cap <actorId> <amount|off>
  const capSet = await botCommand({
    commandText: "/fleet cap jane-doe 120",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(capSet.status, 200);
  assert.equal(actors.getActor("jane-doe").spendQuotaUsd, 120);

  const capClear = await botCommand({
    commandText: "/fleet cap jane-doe off",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(capClear.status, 200);
  assert.equal(actors.getActor("jane-doe").spendQuotaUsd, null);

  // /fleet spend
  const spendRes = await botCommand({
    commandText: "/fleet spend",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(spendRes.status, 200);
  assert.match(spendRes.json.text, /Monthly AI Spend/);

  // /fleet wake & /fleet sleep
  const wakeRes = await botCommand({
    commandText: "/fleet wake jane-doe",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(wakeRes.status, 200);
  assert.equal(surfaces.getSurface("jane-doe", "browser").status, "awake");

  const statusWithAwake = await botCommand({
    commandText: "/fleet status",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(statusWithAwake.json.data.awakeBrowsers, 1);

  const sleepRes = await botCommand({
    commandText: "/fleet sleep jane-doe",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(sleepRes.status, 200);
  assert.equal(surfaces.getSurface("jane-doe", "browser").status, "sleeping");

  // /fleet approvals, /fleet approve, /fleet reject
  const p1 = sessions.createProposal("default", {
    fromBranch: "ops",
    fromTier: "shared",
    targetTier: "private",
    summary: "Publish quarterly deck",
  });
  const p2 = sessions.createProposal("default", {
    fromBranch: "ops",
    fromTier: "shared",
    targetTier: "private",
    summary: "Delete legacy archive",
  });
  const approvalsList = await botCommand({
    commandText: "/fleet approvals",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(approvalsList.status, 200);
  assert.equal(approvalsList.json.data.proposals.length, 2);

  const approvedRes = await botCommand({
    commandText: `/fleet approve ${p1.id}`,
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(approvedRes.status, 200);
  assert.equal(approvedRes.json.data.proposal.status, "approved");

  const rejectedRes = await botCommand({
    commandText: `/fleet reject ${p2.id}`,
    actorId: "mike-owner",
    channel: "whatsapp",
  });
  assert.equal(rejectedRes.status, 200);
  assert.equal(rejectedRes.json.data.proposal.status, "rejected");

  // /fleet offboard <actorId> -> revokes actor & tears down surface
  const offboardRes = await botCommand({
    commandText: "/fleet offboard jane-doe",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(offboardRes.status, 200);
  assert.equal(actors.getActor("jane-doe").status, "revoked");

  // /brand, /brand set company, /brand set accent, /brand set greeting, /brand reset
  const brandShow = await botCommand({
    commandText: "/brand",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(brandShow.status, 200);
  assert.equal(brandShow.json.brandingChanged, false);

  const brandCompany = await botCommand({
    commandText: "/brand set company Apex Chambers",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(brandCompany.status, 200);
  assert.equal(brandCompany.json.brandingChanged, true);
  assert.equal(brandCompany.json.data.branding.companyName, "Apex Chambers");
  assert.equal(
    brandCompany.json.data.branding.updatedBy,
    "admin:telegram:mike-owner",
  );

  const brandAccent = await botCommand({
    commandText: "/fleet brand set accent #7c2d3a",
    actorId: "mike-owner",
    channel: "whatsapp",
  });
  assert.equal(brandAccent.status, 200);
  assert.equal(brandAccent.json.brandingChanged, true);
  assert.equal(brandAccent.json.data.branding.accentColor, "#7c2d3a");
  assert.equal(
    brandAccent.json.data.branding.updatedBy,
    "admin:whatsapp:mike-owner",
  );

  const brandGreeting = await botCommand({
    commandText: "/brand set greeting Welcome to Apex Chambers AI desk.",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(brandGreeting.status, 200);
  assert.equal(
    brandGreeting.json.data.branding.channelGreeting,
    "Welcome to Apex Chambers AI desk.",
  );

  // Confirm live /api/branding reflects the Telegram/WhatsApp updates immediately
  const pubAfterBot = await rawHttpRequest(port, {
    path: "/api/branding",
    headers: { host: "app.example.com" },
  });
  assert.equal(pubAfterBot.status, 200);
  const pubAfterData = JSON.parse(pubAfterBot.text);
  assert.equal(pubAfterData.branding.companyName, "Apex Chambers");
  assert.equal(pubAfterData.branding.accentColor, "#7c2d3a");
  assert.equal(
    pubAfterData.branding.channelGreeting,
    "Welcome to Apex Chambers AI desk.",
  );

  const brandReset = await botCommand({
    commandText: "/brand reset",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(brandReset.status, 200);
  assert.equal(brandReset.json.brandingChanged, true);
  assert.equal(brandReset.json.data.branding.companyName, "OmniSeed");

  // Help output has zero em dashes
  const helpRes = await executeAdminCommand({
    commandText: "/fleet help",
    actorId: "mike-owner",
    channel: "telegram",
    deps: { actors },
  });
  assert.equal(helpRes.ok, true);
  assert.match(helpRes.text, /\/fleet mint/);
  assert.match(helpRes.text, /\/brand set/);
  assert.doesNotMatch(helpRes.text, /\u2014/);

  // Self-offboard & Last-Active-Owner Lockout guards
  const selfOffboardRes = await botCommand({
    commandText: "/fleet offboard mike-owner",
    actorId: "mike-owner",
    channel: "telegram",
  });
  assert.equal(selfOffboardRes.status, 409);
  assert.equal(selfOffboardRes.json.ok, false);
  assert.match(selfOffboardRes.json.text, /cannot offboard your own account/i);
  assert.equal(actors.getActor("mike-owner").status, "active");

  // Even another admin cannot revoke the last active workspace owner
  const lastOwnerViaAdminRes = await botCommand({
    commandText: "/fleet offboard mike-owner",
    actorId: "claire-admin",
    channel: "telegram",
  });
  assert.equal(lastOwnerViaAdminRes.status, 409);
  assert.equal(lastOwnerViaAdminRes.json.ok, false);
  assert.match(
    lastOwnerViaAdminRes.json.text,
    /Cannot revoke the last active workspace owner/i,
  );
  assert.equal(actors.getActor("mike-owner").status, "active");

  // Direct revokeActor API also enforces self-offboard & last-active-owner guards
  await assert.rejects(
    () =>
      actors.revokeActor("mike-owner", {
        reason: "self_test",
        callerActorId: "mike-owner",
      }),
    (err) => err?.status === 409 && /cannot offboard your own account/i.test(err.message),
  );
  await assert.rejects(
    () =>
      actors.revokeActor("mike-owner", {
        reason: "last_owner_test",
        callerActorId: "claire-admin",
      }),
    (err) =>
      err?.status === 409 &&
      /Cannot revoke the last active workspace owner/i.test(err.message),
  );

  // Promoting a second owner allows revoking another owner (while self-offboard remains blocked)
  await actors.mintActor({
    actorId: "co-owner",
    name: "Second Owner",
    role: "Co-Founder",
    fleetRole: "owner",
  });
  await assert.rejects(
    () =>
      actors.revokeActor("co-owner", {
        reason: "self_test",
        callerActorId: "co-owner",
      }),
    (err) => err?.status === 409 && /cannot offboard your own account/i.test(err.message),
  );
  const revokeSecondOwner = await actors.revokeActor("co-owner", {
    reason: "transition",
    callerActorId: "mike-owner",
  });
  assert.equal(revokeSecondOwner.revoked, true);
  assert.equal(actors.getActor("mike-owner").status, "active");
});

test("4. Template compiles cleanly with Branding Studio tab, Omnichannel Preview, and zero em dashes", async () => {
  const files = await templateFiles();
  assert.ok(
    files.some((f) => f.path === "ui/src/components/native/branding-studio.tsx"),
    "branding-studio.tsx must be included in templateFiles()",
  );
  assert.ok(
    files.some((f) => f.path === "ui/src/lib/ui/branding.ts"),
    "branding.ts must be included in templateFiles()",
  );
  const built = await compileSource(files);
  assert.match(built.script, /Company Branding Studio/);
  assert.match(built.script, /Live Omnichannel Preview/);
  assert.match(built.script, /Admin Omnichannel Commands/);
  assert.match(built.css, /--brand-accent/);
  assert.match(built.css, /--brand-surface/);
  assert.match(built.css, /branding-studio-layout/);

  // SSR render Branding tab directly with custom branding bootstrap
  await fs.mkdir(path.join(root, ".cache"), { recursive: true });
  const tmpBuild = await fs.mkdtemp(path.join(root, ".cache/omos-brand-ssr-"));
  after(() => fs.rm(tmpBuild, { recursive: true, force: true }));

  globalThis.__OMOS_INITIAL__ = {
    channel: "test-branding-tab",
    route: "/branding",
    state: {},
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
    bootstrap: {
      surfaceMode: "admin",
      adminHost: "admin.example.com",
      companyName: "Atlas Legal",
      assistantName: "Atlas AI",
      branding: {
        companyName: "Atlas Legal",
        assistantName: "Atlas AI",
        tagline: "Legal Operations",
        accentColor: "#1d3557",
        surfaceColor: "#f8f7f4",
        logoUrl: "",
        faviconUrl: "",
        welcomeHeadline: "",
        welcomeSubtext: "",
        channelGreeting: "",
        supportEmail: "help@atlas.example",
      },
      session: { role: "owner", userId: "local-owner", name: "Workspace owner" },
    },
  };
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }

  const out = await build({
    entryPoints: [
      path.join(root, "template/src/components/native/admin-console.tsx"),
    ],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: { "@": path.join(root, "template/src") },
  });
  const modPath = path.join(tmpBuild, "admin-console-branding.mjs");
  await fs.writeFile(modPath, out.outputFiles[0].text);
  const { AdminConsole } = await import(pathToFileURL(modPath));
  const html = renderToStaticMarkup(
    React.createElement(AdminConsole, {
      standalone: true,
      initialTab: "branding",
    }),
  );
  assert.match(html, /Atlas Legal · Fleet Admin/);
  assert.match(html, /href="\/branding"/);
  assert.match(html, /Company Branding Studio/);
  assert.match(html, /Live Omnichannel Preview/);
  assert.match(html, /Admin Omnichannel Commands/);
  assert.match(html, /Welcome to Atlas Legal/);
  assert.match(html, /help@atlas\.example/);
  assert.match(html, /#023225/);
  assert.match(
    html,
    /Branding can be configured via Terraform, Pulumi, Fleet Admin, Telegram \(\/brand\), or WhatsApp \(\/brand\)\./,
  );
  assert.doesNotMatch(html, /\u2014/);
});

test("5. Zero-Hardcoded-OmniSeed audit: all 11 env vars, favicon fallback, uploaded logo rendering across surfaces, and branded workspace export", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-brand-audit-"));
  after(() => fs.rm(tmp, { recursive: true, force: true }));

  // 1) All 11 env vars on fresh boot (no branding.json) + reset()
  const fullEnv = {
    OMOS_COMPANY_NAME: "Veritas Legal",
    OMOS_ASSISTANT_NAME: "Veritas AI",
    OMOS_BRAND_TAGLINE: "Legal Operations Workspace",
    OMOS_BRAND_LOGO_URL: "https://cdn.veritas.example/mark.png",
    OMOS_BRAND_FAVICON_URL: "https://cdn.veritas.example/favicon.png",
    OMOS_BRAND_ACCENT: "#023225",
    OMOS_BRAND_SURFACE: "#f6f8f7",
    OMOS_BRAND_WELCOME_HEADLINE: "Welcome to Veritas Legal",
    OMOS_BRAND_WELCOME_SUBTEXT: "Activate your private legal workspace.",
    OMOS_BRAND_CHANNEL_GREETING: "Hello from Veritas AI.",
    OMOS_BRAND_SUPPORT_EMAIL: "support@veritas.example",
  };
  const freshStore = createBrandingStore({ stateDir: path.join(tmp, "env-11"), env: fullEnv });
  const seeded = freshStore.getBranding();
  assert.equal(seeded.companyName, "Veritas Legal");
  assert.equal(seeded.assistantName, "Veritas AI");
  assert.equal(seeded.tagline, "Legal Operations Workspace");
  assert.equal(seeded.logoUrl, "https://cdn.veritas.example/mark.png");
  assert.equal(seeded.faviconUrl, "https://cdn.veritas.example/favicon.png");
  assert.equal(seeded.accentColor, "#023225");
  assert.equal(seeded.surfaceColor, "#f6f8f7");
  assert.equal(seeded.welcomeHeadline, "Welcome to Veritas Legal");
  assert.equal(seeded.welcomeSubtext, "Activate your private legal workspace.");
  assert.equal(seeded.channelGreeting, "Hello from Veritas AI.");
  assert.equal(seeded.supportEmail, "support@veritas.example");
  assert.equal(resolveFaviconUrl(seeded), "https://cdn.veritas.example/favicon.png");

  // Mutate then reset -> all 11 env vars restored
  freshStore.updateBranding({ companyName: "Temp Co", accentColor: "#1d3557" });
  const afterReset = freshStore.resetBranding().branding;
  assert.equal(afterReset.companyName, "Veritas Legal");
  assert.equal(afterReset.assistantName, "Veritas AI");
  assert.equal(afterReset.accentColor, "#023225");
  assert.equal(afterReset.logoUrl, "https://cdn.veritas.example/mark.png");
  assert.equal(afterReset.faviconUrl, "https://cdn.veritas.example/favicon.png");

  // 2) When faviconUrl is empty but logoUrl is set, favicon falls back to logoUrl
  const noFaviconEnv = { ...fullEnv, OMOS_BRAND_FAVICON_URL: "" };
  const fallbackStore = createBrandingStore({
    stateDir: path.join(tmp, "env-fallback"),
    env: noFaviconEnv,
  });
  const fbBranding = fallbackStore.getBranding();
  assert.equal(fbBranding.faviconUrl, "");
  assert.equal(resolveFaviconUrl(fbBranding), "https://cdn.veritas.example/mark.png");
  const hostHtml = hostDocument({
    nonce: "testnonce",
    csrf: "testcsrf",
    source: "",
    branding: fbBranding,
  });
  assert.match(
    hostHtml,
    /<link id="omos-brand-favicon" rel="icon" href="https:\/\/cdn\.veritas\.example\/mark\.png">/,
  );
  const welcomeHtml = welcomeDocument({ branding: fbBranding });
  assert.match(
    welcomeHtml,
    /<link rel="icon" href="https:\/\/cdn\.veritas\.example\/mark\.png">/,
  );

  // 3) Branded workspace-export README.txt
  const exported = await buildWorkspaceExport({
    requestActor: {
      actorId: "alice",
      name: "Alice Counsel",
      role: "member",
      isScopedEmployee: true,
    },
    projectDir: path.join(tmp, "export-proj"),
    homeDir: tmp,
    fossilBinary: null,
    branding: freshStore,
  });
  const entries = parseZipArchive(exported.buffer);
  const readmeEntry = entries.get("README.txt");
  assert.ok(readmeEntry, "README.txt must exist in export zip");
  const readmeText = readmeEntry.data.toString("utf8");
  assert.match(readmeText, /^Veritas Legal Portable Workspace Backup\n=+\n/);
  assert.doesNotMatch(readmeText, /OmniSeed/);

  // 4) SSR check for uploaded /api/branding/logo?v=... across AdminConsole, BrandingStudio, AppShell, and WorkExperience
  await fs.mkdir(path.join(root, ".cache"), { recursive: true });
  const tmpBuild = await fs.mkdtemp(path.join(root, ".cache/omos-brand-audit-ssr-"));
  after(() => fs.rm(tmpBuild, { recursive: true, force: true }));

  const uiJson = JSON.parse(
    await fs.readFile(path.join(root, "template/src/ui.json"), "utf8"),
  );
  globalThis.__OMOS_INITIAL__ = {
    channel: "test-brand-audit",
    route: "/work",
    state: {},
    projection: uiJson,
    bootstrap: {
      surfaceMode: "workspace",
      hostOrigin: "https://app.veritas.example",
      basePath: "/",
      companyName: "Veritas Legal",
      assistantName: "Veritas AI",
      branding: {
        companyName: "Veritas Legal",
        assistantName: "Veritas AI",
        tagline: "Legal Operations Workspace",
        accentColor: "#023225",
        surfaceColor: "#f8f7f4",
        logoUrl: "/api/branding/logo?v=deadbeef12345678",
        faviconUrl: "",
        welcomeHeadline: "Welcome to Veritas Legal",
        welcomeSubtext: "Activate your private workspace.",
        channelGreeting: "Hello from Veritas AI.",
        supportEmail: "support@veritas.example",
      },
      session: {
        role: "owner",
        userId: "local-owner",
        name: "Mike",
        assistantName: "Veritas AI",
        companyName: "Veritas Legal",
      },
    },
  };
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }

  const bundleEntry = path.join(tmpBuild, "entry.tsx");
  await fs.writeFile(
    bundleEntry,
    [
      `export { AdminConsole } from ${JSON.stringify(path.join(root, "template/src/components/native/admin-console.tsx"))};`,
      `export { AppShell } from ${JSON.stringify(path.join(root, "template/src/components/layout/app-shell.tsx"))};`,
      `export { WorkExperience } from ${JSON.stringify(path.join(root, "template/src/components/admin/work-experience.tsx"))};`,
    ].join("\n"),
  );
  const out = await build({
    entryPoints: [bundleEntry],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: { "@": path.join(root, "template/src") },
  });
  const modPath = path.join(tmpBuild, "audit-components.mjs");
  await fs.writeFile(modPath, out.outputFiles[0].text);
  const { AdminConsole, AppShell, WorkExperience } = await import(
    pathToFileURL(modPath)
  );

  const adminHtml = renderToStaticMarkup(
    React.createElement(AdminConsole, { standalone: true, initialTab: "branding" }),
  );
  // Uploaded logo resolves to absolute hostOrigin URL in Admin topbar AND Branding Studio Employee Web Header & Welcome Card
  assert.match(
    adminHtml,
    /<img src="https:\/\/app\.veritas\.example\/api\/branding\/logo\?v=deadbeef12345678" alt="Veritas Legal" class="admin-standalone-logo-img"\/>/,
  );
  assert.match(
    adminHtml,
    /<img src="https:\/\/app\.veritas\.example\/api\/branding\/logo\?v=deadbeef12345678" alt="Veritas Legal preview logo" class="branding-preview-logo-img"\/>/,
  );
  assert.match(
    adminHtml,
    /<img src="https:\/\/app\.veritas\.example\/api\/branding\/logo\?v=deadbeef12345678" alt="Veritas Legal invite logo" class="branding-preview-logo-img"\/>/,
  );
  assert.doesNotMatch(adminHtml, /OmniSeed/);

  const workBindings = {
    title: "Work",
    description: "Company work",
    query: "work",
    kind: "work_item",
    filters: [{ id: "all", label: "All" }],
    actions: { open: "work.open" },
  };
  const shellHtml = renderToStaticMarkup(
    React.createElement(
      AppShell,
      null,
      React.createElement(WorkExperience, {
        section: "work",
        bindings: workBindings,
      }),
    ),
  );
  assert.match(
    shellHtml,
    /<img src="https:\/\/app\.veritas\.example\/api\/branding\/logo\?v=deadbeef12345678" alt="Veritas Legal" class="brand-logo-img"/,
  );
  assert.match(shellHtml, />Veritas Legal<\/span>/);
  assert.match(shellHtml, /<strong[^>]*>Veritas AI<\/strong>/);
  assert.match(shellHtml, /Ask Veritas AI/);
  assert.doesNotMatch(shellHtml, /OmniSeed|omniseedos/i);
});

test("6. Repeatable multi-company BrandingStore layering: IaC env defaults underneath omnichannel overrides + legacy flat compatibility", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-brand-layer-"));
  after(() => fs.rm(tmp, { recursive: true, force: true }));

  const stateDir = path.join(tmp, "layered");
  const tfEnvV1 = {
    OMOS_COMPANY_NAME: "Harbor Advisory",
    OMOS_ASSISTANT_NAME: "Harbor AI",
    OMOS_BRAND_TAGLINE: "Client Advisory Platform",
    OMOS_BRAND_LOGO_URL: "https://cdn.harbor.example/v1-logo.png",
    OMOS_BRAND_ACCENT: "#023225",
    OMOS_BRAND_SURFACE: "#f8f7f4",
    OMOS_BRAND_SUPPORT_EMAIL: "support-v1@harbor.example",
  };

  // 1) Fresh deploy: all fields come from IaC env defaults, zero overrides
  const store1 = createBrandingStore({ stateDir, env: tfEnvV1 });
  assert.deepEqual(store1.getOverrides(), {});
  assert.equal(store1.getBranding().companyName, "Harbor Advisory");
  assert.equal(store1.getBranding().tagline, "Client Advisory Platform");

  // 2) Live omnichannel edit (e.g. Web Fleet Admin form submitting all fields, changing only accentColor)
  store1.updateBranding(
    {
      companyName: "Harbor Advisory", // unchanged from env default
      tagline: "Client Advisory Platform", // unchanged from env default
      accentColor: "#7c2d3a", // explicitly overridden!
    },
    { updatedBy: "admin:telegram:owner" },
  );
  assert.deepEqual(store1.getOverrides(), { accentColor: "#7c2d3a" });
  const persisted = JSON.parse(
    await fs.readFile(path.join(stateDir, "branding.json"), "utf8"),
  );
  assert.deepEqual(persisted.overrides, { accentColor: "#7c2d3a" });

  // 3) Future Terraform/Pulumi rollout updates non-overridden fields -> takes effect immediately!
  const tfEnvV2 = {
    ...tfEnvV1,
    OMOS_BRAND_TAGLINE: "Global Advisory Suite",
    OMOS_BRAND_LOGO_URL: "https://cdn.harbor.example/v2-logo.png",
    OMOS_BRAND_SUPPORT_EMAIL: "help@harbor.example",
  };
  const store2 = createBrandingStore({ stateDir, env: tfEnvV2 });
  assert.equal(store2.getBranding().tagline, "Global Advisory Suite");
  assert.equal(
    store2.getBranding().logoUrl,
    "https://cdn.harbor.example/v2-logo.png",
  );
  assert.equal(store2.getBranding().supportEmail, "help@harbor.example");
  // Explicit omnichannel override is preserved across rollout
  assert.equal(store2.getBranding().accentColor, "#7c2d3a");

  // 4) Reset clears overrides and snaps cleanly back to current Terraform/Pulumi defaults
  const resetPayload = store2.resetBranding({ updatedBy: "admin:web:owner" });
  assert.deepEqual(store2.getOverrides(), {});
  assert.equal(resetPayload.branding.accentColor, "#023225");
  assert.equal(resetPayload.branding.tagline, "Global Advisory Suite");

  // Reload with yet another Terraform rollout after reset -> all fields track env defaults
  const tfEnvV3 = { ...tfEnvV2, OMOS_BRAND_ACCENT: "#1d3557" };
  const store3 = createBrandingStore({ stateDir, env: tfEnvV3 });
  assert.equal(store3.getBranding().accentColor, "#1d3557");

  // 5) Legacy flat branding.json (no `overrides` key) remains 100% backward-compatible
  const legacyDir = path.join(tmp, "legacy-flat");
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(
    path.join(legacyDir, "branding.json"),
    JSON.stringify({
      version: "omos.branding/v1",
      branding: {
        companyName: "Legacy Co",
        assistantName: "Legacy Desk",
        accentColor: "#3730a3",
        updatedBy: "admin:web:legacy",
      },
    }),
  );
  const legacyStore = createBrandingStore({ stateDir: legacyDir, env: tfEnvV1 });
  assert.equal(legacyStore.getBranding().companyName, "Legacy Co");
  assert.equal(legacyStore.getBranding().assistantName, "Legacy Desk");
  assert.equal(legacyStore.getBranding().accentColor, "#3730a3");
  assert.equal(legacyStore.getBranding().tagline, "Client Advisory Platform");
});
