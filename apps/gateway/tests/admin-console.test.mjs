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
import { compileSource, sha, templateFiles } from "../src/compiler.mjs";
import { createApplication } from "../src/application.mjs";

const root = path.resolve(import.meta.dirname, "..");
await fs.mkdir(path.join(root, ".cache"), { recursive: true });
const temporary = await fs.mkdtemp(path.join(root, ".cache/admin-console-"));
after(() => fs.rm(temporary, { recursive: true, force: true }));

async function loadTs(relPath) {
  const output = await build({
    entryPoints: [path.join(root, "template", relPath)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: { "@": path.join(root, "template/src") },
  });
  const target = path.join(temporary, relPath.replaceAll("/", "_") + ".mjs");
  await fs.writeFile(target, output.outputFiles[0].text);
  return import(pathToFileURL(target));
}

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
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("full workspace template compiles cleanly with AdminConsole included", async () => {
  const files = await templateFiles();
  assert.ok(
    files.some((f) => f.path === "ui/src/components/native/admin-console.tsx"),
    "admin-console.tsx must be included in templateFiles()",
  );
  const built = await compileSource(files);
  assert.match(built.script, /Fleet Admin Console/);
  assert.match(built.script, /OmniSeed .*Fleet Admin/);
  assert.match(built.script, /Owner & Admin Privacy Lockout Active/);
  assert.doesNotMatch(
    built.script,
    /offboard employees — personal Vault/,
    "Privacy Lockout banner must not contain an em-dash",
  );
  assert.match(built.script, /Restricted: Company Admin access required/);
  assert.match(built.css, /admin-console-privacy-banner/);
  assert.match(built.css, /admin-standalone-topbar/);
  assert.equal(built.bundleHash, sha(built.script + "\n" + built.css));
});

test("isAdminRole enforces Coder-grade RBAC allowlist and AdminConsole gates unauthorized users", async () => {
  globalThis.__OMOS_INITIAL__ = {
    channel: "test-admin-console",
    route: "/admin",
    state: {},
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
    bootstrap: { session: { role: "member", userId: "alice", name: "Alice" } },
  };
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }

  const { ADMIN_ROLES, isAdminRole, AdminConsole } = await loadTs(
    "src/components/native/admin-console.tsx",
  );

  assert.deepEqual(
    [...ADMIN_ROLES],
    ["owner", "org_admin", "user_admin", "auditor", "admin"],
  );

  for (const allowed of [
    "owner",
    "org_admin",
    "user_admin",
    "auditor",
    "admin",
    " OWNER ",
    "Org_Admin",
  ]) {
    assert.equal(
      isAdminRole(allowed),
      true,
      `expected role "${allowed}" to be allowed`,
    );
  }

  for (const denied of [
    "member",
    "guest",
    "viewer",
    "superadmin",
    "",
    "   ",
    null,
    undefined,
  ]) {
    assert.equal(
      isAdminRole(denied),
      false,
      `expected role "${String(denied)}" to be denied`,
    );
  }

  // Rendering without an admin session context must fail closed to the restricted screen
  const restrictedHtml = renderToStaticMarkup(
    React.createElement(AdminConsole, { initialTab: "people" }),
  );
  assert.match(restrictedHtml, /Restricted: Company Admin access required/);
  assert.doesNotMatch(restrictedHtml, /Mint New Employee Workspace/);

  // Standalone mode with member bootstrap role must still fail closed, with dedicated chrome + Sign out
  const standaloneMemberHtml = renderToStaticMarkup(
    React.createElement(AdminConsole, {
      standalone: true,
      initialTab: "people",
    }),
  );
  assert.match(standaloneMemberHtml, /OmniSeed · Fleet Admin/);
  assert.match(standaloneMemberHtml, /\/auth\/logout/);
  assert.match(standaloneMemberHtml, /Restricted: Company Admin access required/);
  assert.doesNotMatch(standaloneMemberHtml, /Return to workspace/);

  // Standalone mode with owner bootstrap role renders dedicated Fleet Admin topbar and root tab links
  globalThis.__OMOS_INITIAL__ = {
    channel: "test-admin-console-owner",
    route: "/fleet",
    state: {},
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
    bootstrap: {
      surfaceMode: "admin",
      adminHost: "admin.example.com",
      session: { role: "owner", userId: "local-owner", name: "Workspace owner" },
    },
  };
  const { AdminConsole: StandaloneOwnerAdminConsole } = await loadTs(
    "src/components/native/admin-console.tsx?owner=1".split("?")[0],
  );
  // Load via a distinct module file so bridge/client picks up the updated __OMOS_INITIAL__
  const ownerOut = await build({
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
  const ownerTarget = path.join(temporary, "admin-console-owner.mjs");
  await fs.writeFile(ownerTarget, ownerOut.outputFiles[0].text);
  const { AdminConsole: OwnerAdminConsole } = await import(
    pathToFileURL(ownerTarget)
  );
  assert.ok(StandaloneOwnerAdminConsole);
  const standaloneOwnerHtml = renderToStaticMarkup(
    React.createElement(OwnerAdminConsole, {
      standalone: true,
      initialTab: "fleet",
    }),
  );
  assert.match(standaloneOwnerHtml, /admin-standalone-topbar/);
  assert.match(standaloneOwnerHtml, /OmniSeed · Fleet Admin/);
  assert.match(standaloneOwnerHtml, /admin\.example\.com/);
  assert.match(standaloneOwnerHtml, /Sign out/);
  assert.match(standaloneOwnerHtml, /href="\/auth\/logout"/);
  assert.match(standaloneOwnerHtml, /href="\/people"/);
  assert.match(standaloneOwnerHtml, /href="\/fleet"/);
  assert.match(standaloneOwnerHtml, /href="\/spend"/);
  assert.match(standaloneOwnerHtml, /href="\/approvals"/);
  assert.doesNotMatch(standaloneOwnerHtml, /href="\/admin\/people"/);
});

test("template ui.json stays valid against ui-projection contracts and omits nav.admin from employee sidebar", async () => {
  const { resolveUIRoute } = await loadTs("src/lib/ui/contracts.ts");
  const uiJson = JSON.parse(
    await fs.readFile(path.join(root, "template/src/ui.json"), "utf8"),
  );

  assert.equal(uiJson.rendererVersion, "omniseed.ui/v1");
  assert.ok(Array.isArray(uiJson.records) && uiJson.records.length > 0);

  const records = uiJson.records.map((entry) => entry.value);
  const validIcons = new Set([
    "chat",
    "browser",
    "work",
    "calendar",
    "artifacts",
    "context",
    "contracts",
    "admin",
    "settings",
  ]);
  const validTypes = new Set([
    "shell",
    "navigation",
    "page",
    "redirect",
    "component",
    "layout",
    "template",
    "configuration",
  ]);

  const ids = new Set();
  const componentIds = new Set();
  for (const record of records) {
    assert.ok(record && typeof record.id === "string" && record.id.length > 0);
    assert.ok(!ids.has(record.id), `duplicate ui.json record id: ${record.id}`);
    ids.add(record.id);
    assert.ok(validTypes.has(record.type), `unexpected record type: ${record.type}`);
    if (record.type === "component" || record.type === "layout") {
      componentIds.add(record.id);
    }
    if (record.type === "navigation") {
      assert.ok(validIcons.has(record.itemId), `invalid itemId: ${record.itemId}`);
      assert.ok(validIcons.has(record.icon), `invalid icon: ${record.icon}`);
      assert.ok(record.group === "primary" || record.group === "utility");
      assert.equal(typeof record.href, "string");
      assert.equal(typeof record.order, "number");
    }
  }

  for (const record of records) {
    if (record.type === "page") {
      assert.ok(
        componentIds.has(record.root),
        `page ${record.id} references missing root component ${record.root}`,
      );
    }
  }

  // nav.admin MUST NOT exist in employee workspace sidebar navigation
  const adminNav = records.find(
    (r) => r.type === "navigation" && (r.id === "nav.admin" || r.itemId === "admin"),
  );
  assert.equal(
    adminNav,
    undefined,
    "nav.admin must NOT exist in employee workspace ui.json",
  );

  // Local-dev fallback routes remain schema-valid
  const adminIndex = resolveUIRoute(records, "/admin");
  assert.ok(adminIndex);
  assert.equal(adminIndex.route.root, "component.admin");
  assert.deepEqual(adminIndex.params, {});

  for (const tab of ["people", "fleet", "spend", "approvals"]) {
    const tabRoute = resolveUIRoute(records, `/admin/${tab}`);
    assert.ok(tabRoute, `/admin/${tab} must resolve`);
    assert.equal(tabRoute.route.root, "component.admin");
    assert.deepEqual(tabRoute.params, { id: tab });
  }
});

test("3-Origin Separation: dedicated admin.<domain> isolates Fleet Admin APIs, cookies, projections, and employee routes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-ui-3origin-"));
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
      OMOS_WILDCARD_APP_DOMAIN: "*.apps.example.com",
    },
    createClient: () => new FakeNativeClient(),
  });
  const fakeBundle = {
    script: "",
    css: "",
    projection: { records: [] },
    sourceHash: "c".repeat(64),
    bundleHash: "d".repeat(64),
    workspace: "ws-test",
  };
  app.artifacts.saved = fakeBundle;
  app.artifacts.current = fakeBundle;
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const clientId = "33333333-3333-4333-8333-333333333333";

  async function bootstrapOrigin(host) {
    const shell = await rawHttpRequest(port, {
      path: "/",
      headers: {
        host,
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(shell.status, 200, `GET / on ${host} must succeed`);
    const setCookie = String(shell.headers["set-cookie"]?.[0] || "");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Secure/);
    assert.doesNotMatch(
      setCookie,
      /Domain=/i,
      `Cookie for ${host} must be host-only (no Domain= attribute)`,
    );
    const cookiePair = setCookie.split(";")[0];
    const csrf = JSON.parse(
      shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    return { cookiePair, csrf, setCookie };
  }

  async function bridgeCall({ host, origin, cookiePair, csrf, url, method = "GET", body = null }) {
    const res = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host,
        origin,
        cookie: cookiePair,
        "x-omos-client": clientId,
        "x-omos-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url,
        method,
        body: body ? JSON.stringify(body) : null,
      }),
    });
    return {
      status: res.status,
      headers: res.headers,
      json: res.text ? JSON.parse(res.text) : null,
    };
  }

  try {
    // 1. Dedicated Admin origin bootstrap & host-only cookie
    const adminSess = await bootstrapOrigin("admin.example.com");
    const appSess = await bootstrapOrigin("app.example.com");
    const wildcardSess = await bootstrapOrigin("alice.apps.example.com");

    // Distinct cookie names per host
    assert.notEqual(
      adminSess.cookiePair.split("=")[0],
      appSess.cookiePair.split("=")[0],
    );

    // 2. /api/host/projection serves distinct surfaceMode and distinct ETag (never cross-cached)
    const adminProj = await rawHttpRequest(port, {
      path: "/api/host/projection",
      headers: {
        host: "admin.example.com",
        cookie: adminSess.cookiePair,
        "x-omos-client": clientId,
      },
    });
    assert.equal(adminProj.status, 200);
    const adminProjData = JSON.parse(adminProj.text);
    assert.equal(adminProjData.bootstrap.surfaceMode, "admin");
    assert.equal(adminProjData.bootstrap.adminHost, "admin.example.com");
    assert.equal(adminProjData.bootstrap.adminHostConfigured, true);

    const appProj = await rawHttpRequest(port, {
      path: "/api/host/projection",
      headers: {
        host: "app.example.com",
        cookie: appSess.cookiePair,
        "x-omos-client": clientId,
      },
    });
    assert.equal(appProj.status, 200);
    const appProjData = JSON.parse(appProj.text);
    assert.equal(appProjData.bootstrap.surfaceMode, "workspace");
    assert.equal(appProjData.bootstrap.adminHostConfigured, true);
    assert.equal(appProjData.bootstrap.adminHost, undefined);
    assert.notEqual(adminProj.headers.etag, appProj.headers.etag);

    // 3. Dedicated Admin origin allows Fleet Admin APIs via /api/bridge
    const adminActors = await bridgeCall({
      host: "admin.example.com",
      origin: "https://admin.example.com",
      cookiePair: adminSess.cookiePair,
      csrf: adminSess.csrf,
      url: "/api/host/actors",
    });
    assert.equal(adminActors.status, 200);
    assert.ok(Array.isArray(adminActors.json.actors));

    // 4. Dedicated Admin origin blocks personal workspace routes with 404
    for (const workspaceRoute of [
      "/api/work",
      "/api/native/context",
      "/api/native/content?path=memory/notes.md",
      "/api/native/browser",
      "/api/conversations",
      "/api/chat/models",
    ]) {
      const blocked = await bridgeCall({
        host: "admin.example.com",
        origin: "https://admin.example.com",
        cookiePair: adminSess.cookiePair,
        csrf: adminSess.csrf,
        url: workspaceRoute,
      });
      assert.equal(
        blocked.status,
        404,
        `Admin origin must block ${workspaceRoute} with 404`,
      );
      assert.match(blocked.json.error, /disabled on the Admin origin/i);
    }

    // 5. Employee origin returns 404 for GET /admin and GET /admin/*
    for (const adminPath of ["/admin", "/admin/", "/admin/people", "/admin/fleet"]) {
      const res = await rawHttpRequest(port, {
        path: adminPath,
        headers: {
          host: "app.example.com",
          "x-forwarded-proto": "https",
        },
      });
      assert.equal(
        res.status,
        404,
        `GET ${adminPath} on employee origin must return 404`,
      );
    }

    // Wildcard employee subdomain also returns 404 for GET /admin
    const wildcardAdmin = await rawHttpRequest(port, {
      path: "/admin",
      headers: {
        host: "alice.apps.example.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(wildcardAdmin.status, 404);

    // 6. Employee origin returns 403 for Fleet Admin APIs via /api/bridge
    for (const fleetRoute of [
      "/api/host/actors",
      "/api/host/sandboxes",
      "/api/host/surfaces",
      "/api/host/fleet/idle",
      "/api/host/ai-gateway/usage",
      "/api/host/proposals",
    ]) {
      const denied = await bridgeCall({
        host: "app.example.com",
        origin: "https://app.example.com",
        cookiePair: appSess.cookiePair,
        csrf: appSess.csrf,
        url: fleetRoute,
      });
      assert.equal(
        denied.status,
        403,
        `Employee origin must reject ${fleetRoute} with 403`,
      );
      assert.match(denied.json.error, /dedicated Admin origin/i);
    }

    // Employee origin still allows normal employee routes like /api/work
    const employeeWork = await bridgeCall({
      host: "app.example.com",
      origin: "https://app.example.com",
      cookiePair: appSess.cookiePair,
      csrf: appSess.csrf,
      url: "/api/work",
    });
    assert.equal(employeeWork.status, 200);

    // Wildcard employee origin allows /api/work and rejects Fleet Admin APIs with 403
    const wildcardWork = await bridgeCall({
      host: "alice.apps.example.com",
      origin: "https://alice.apps.example.com",
      cookiePair: wildcardSess.cookiePair,
      csrf: wildcardSess.csrf,
      url: "/api/work",
    });
    assert.equal(wildcardWork.status, 200);

    const wildcardFleet = await bridgeCall({
      host: "alice.apps.example.com",
      origin: "https://alice.apps.example.com",
      cookiePair: wildcardSess.cookiePair,
      csrf: wildcardSess.csrf,
      url: "/api/host/actors",
    });
    assert.equal(wildcardFleet.status, 403);

    // 7. Cross-origin mutations between app.example.com, admin.example.com, and wildcard hosts are rejected with 403
    const crossAppToAdmin = await bridgeCall({
      host: "admin.example.com",
      origin: "https://app.example.com",
      cookiePair: adminSess.cookiePair,
      csrf: adminSess.csrf,
      url: "/api/host/actors",
    });
    assert.equal(
      crossAppToAdmin.status,
      403,
      "Origin app.example.com against Host admin.example.com must return 403",
    );

    const crossAdminToApp = await bridgeCall({
      host: "app.example.com",
      origin: "https://admin.example.com",
      cookiePair: appSess.cookiePair,
      csrf: appSess.csrf,
      url: "/api/work",
    });
    assert.equal(
      crossAdminToApp.status,
      403,
      "Origin admin.example.com against Host app.example.com must return 403",
    );

    const crossSubdomain = await bridgeCall({
      host: "alice.apps.example.com",
      origin: "https://bob.apps.example.com",
      cookiePair: wildcardSess.cookiePair,
      csrf: wildcardSess.csrf,
      url: "/api/work",
    });
    assert.equal(
      crossSubdomain.status,
      403,
      "Cross-subdomain Origin must return 403",
    );
  } finally {
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AdminConsole Approvals tab SSR renders pending capability promotion rubric gate preview cleanly", async () => {
  globalThis.__OMOS_INITIAL__ = {
    channel: "test-admin-approvals-rubric",
    route: "/approvals",
    state: {},
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
    bootstrap: {
      surfaceMode: "admin",
      adminHost: "admin.example.com",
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
  const modPath = path.join(temporary, "admin-console-approvals-rubric.mjs");
  await fs.writeFile(modPath, out.outputFiles[0].text);
  const { AdminConsole } = await import(pathToFileURL(modPath));

  const html = renderToStaticMarkup(
    React.createElement(AdminConsole, {
      standalone: true,
      initialTab: "approvals",
      initialProposals: [
        {
          id: "company:task-dpa-01",
          kind: "capability_promotion",
          taskId: "task-dpa-01",
          capabilityId: "vendor_dpa_review",
          realisationId: "vendor_dpa_review_specialist",
          candidateHash: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
          actorId: "alice",
          requestedBy: "alice",
          fromTier: "personal",
          targetTier: "company",
          summary:
            "Produce an evidence-backed UK GDPR DPA redline memo before external sign-off.",
          files: [
            "rubrics/vendor_dpa_review.json",
            "skills/vendor-dpa-review/SKILL.md",
          ],
          status: "pending",
          createdAt: "2026-12-11T10:00:00.000Z",
          rubricSummary: {
            outcome:
              "Produce an evidence-backed UK GDPR DPA redline memo before external sign-off.",
            autonomyTier: "online_gated",
            hardGatesCount: 2,
            qualityCriteriaCount: 3,
            approvalGatesCount: 1,
            passThreshold: 0.85,
            hardGates: [
              {
                id: "gate_uk_idta",
                kind: "requirement",
                grader: "deterministic",
                statement:
                  "Confirm UK IDTA or UK Addendum is included for restricted transfers.",
              },
              {
                id: "veto_invented_clause",
                kind: "pitfall_veto",
                grader: "evidence_judge",
                statement:
                  "Never cite a clause number absent from the counterparty DPA.",
              },
            ],
            approvalGates: [
              {
                id: "approve_dpo",
                role: "Data Protection Officer",
                trigger: "Before sending redlines to an external counterparty.",
              },
            ],
          },
        },
      ],
    }),
  );

  assert.match(html, /Capability Promotion/);
  assert.match(html, /Online Gated/);
  assert.match(html, /Pass 85%/);
  assert.match(html, /Operational Outcome/);
  assert.match(
    html,
    /Produce an evidence-backed UK GDPR DPA redline memo before external sign-off\./,
  );
  assert.match(html, /2 Hard Gates/);
  assert.match(html, /3 Criteria \(85%\)/);
  assert.match(html, /1 Approval Gate/);
  assert.match(html, /Hard Gates &amp; Pitfall Vetoes \(2\)/);
  assert.match(html, /Pitfall Veto/);
  assert.match(html, /Hard Gate/);
  assert.match(html, /Deterministic/);
  assert.match(html, /Evidence Judge/);
  assert.match(html, /Mandatory Human Approval Gates \(1\)/);
  assert.match(html, /Data Protection Officer/);
  assert.match(html, /rubrics\/vendor_dpa_review\.json/);
  assert.match(html, /Approve &amp; Publish Contract/);
  assert.doesNotMatch(html, /\bSkills\b/);
  assert.doesNotMatch(html, /\u2014/);
});
