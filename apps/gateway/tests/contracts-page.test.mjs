import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createApplication } from "../src/application.mjs";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");

class FakeNativeClient extends EventEmitter {
  offline = false;
  constructor(files = []) {
    super();
    this.files = files;
  }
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
      return { trunk_revision: "a".repeat(40), tasks: [], files: this.files };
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
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function seedFossilRepo(repoPath, filesMap) {
  await fs.mkdir(path.dirname(repoPath), { recursive: true });
  const checkoutDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "omos-fossil-seed-"),
  );
  const fossilEnv = {
    ...process.env,
    USER: "tester",
    HOME: checkoutDir,
  };
  try {
    await execFileAsync("fossil", ["init", "--admin-user", "tester", repoPath], {
      env: fossilEnv,
    });
    await execFileAsync("fossil", ["open", repoPath, "--force"], {
      cwd: checkoutDir,
      env: fossilEnv,
    });
    for (const [relPath, content] of Object.entries(filesMap)) {
      const target = path.join(checkoutDir, relPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
      await execFileAsync("fossil", ["add", relPath], {
        cwd: checkoutDir,
        env: fossilEnv,
      });
    }
    await execFileAsync(
      "fossil",
      ["commit", "-m", "Seed test contracts", "--user", "tester", "--no-warnings"],
      { cwd: checkoutDir, env: fossilEnv },
    );
  } finally {
    await fs.rm(checkoutDir, { recursive: true, force: true });
  }
}

async function startBrowserSession(app, hostOverride = null) {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const host = hostOverride || `127.0.0.1:${port}`;
  const origin = hostOverride ? `https://${hostOverride}` : `http://${host}`;
  const home = await rawHttpRequest(port, {
    method: "GET",
    path: "/",
    headers: { host },
  });
  const setCookie = home.headers["set-cookie"]?.[0] || "";
  const cookie = setCookie.split(";")[0];
  const csrfMatch = home.text.match(/"csrf":"([^"]+)"/);
  const csrf = csrfMatch?.[1] || "";

  const bridge = async (url, extraHeaders = {}) => {
    return rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host,
        origin,
        cookie,
        "x-omos-csrf": csrf,
        "x-omos-client": "11111111-1111-4111-8111-111111111111",
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({ method: "GET", url }),
    });
  };

  const directGet = async (reqPath, extraHeaders = {}) => {
    return rawHttpRequest(port, {
      method: "GET",
      path: reqPath,
      headers: {
        host,
        cookie,
        ...extraHeaders,
      },
    });
  };

  return { port, host, cookie, csrf, bridge, directGet };
}

test("1. GET /api/contracts returns canonical companyContracts (excluding starter seeds), strictly isolated per-actor localDrafts & personalMemory, and enforces Owner Privacy Lockout", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-contracts-api-"));
  after(() => fs.rm(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, "home");
  const projectDir = path.join(tmp, "project");
  const fxDir = path.join(homeDir, ".fx");
  const companyRepoPath = path.join(fxDir, "instances", "company.fossil");

  await fs.mkdir(path.join(fxDir, "instances"), { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });

  const ndaPlaybook = [
    "# UK Mutual NDA Review",
    "",
    "Review incoming mutual NDAs under England and Wales law before sign-off.",
    "",
    "## Mandatory Verification Gates",
    "- [ ] Confirm governing law and exclusive jurisdiction",
    "- [ ] Verify confidentiality term and exclusions",
    "- [ ] Check liability cap and indemnity carving",
  ].join("\n");

  const auditPlaybook = [
    "# Quarterly Compliance Audit",
    "",
    "Run quarterly policy verification checks across active client files.",
    "",
    "## Sign-Off Checklist",
    "- [ ] Confirm AML records are current",
  ].join("\n");

  await seedFossilRepo(companyRepoPath, {
    "omniform/company.json": JSON.stringify({
      version: "omniform.company/v1",
      spec: {
        capabilities: [
          { id: "general_task", name: "General Task", description: "Starter" },
          { id: "coding_task", name: "Coding Task", description: "Starter" },
          {
            id: "job_application",
            name: "Job Application",
            description: "Starter",
          },
          {
            id: "uk_nda_review",
            name: "uk_nda_review",
            description:
              "Verify governing law, confidentiality scope, and liability caps.",
          },
          {
            id: "quarterly_compliance_audit",
            name: "Quarterly Compliance Audit",
            description: "Run quarterly policy checks across active matters.",
          },
        ],
        realisations: [
          {
            id: "uk_nda_review_specialist",
            capability: "uk_nda_review",
            participants: [{ resource: "skill_uk_nda" }],
          },
          {
            id: "quarterly_audit_specialist",
            capability: "quarterly_compliance_audit",
            participants: [{ resource: "skill_quarterly_audit" }],
          },
        ],
        resources: {
          skills: [
            { id: "skill_uk_nda", path: "skills/uk-nda-review/SKILL.md" },
            {
              id: "skill_quarterly_audit",
              path: "skills/quarterly-compliance-audit/SKILL.md",
            },
          ],
        },
      },
    }),
    "records/omos_capability_promotion/promo-1.json": JSON.stringify({
      task: "task-nda-1",
      actor: "alice",
      created_at_ms: Date.parse("2026-12-09T14:30:00.000Z"),
      data: {
        capabilities: ["uk_nda_review"],
        files: ["skills/uk-nda-review/SKILL.md"],
      },
    }),
    "records/omos_capability_promotion/promo-2.json": JSON.stringify({
      task: "task-audit-2",
      actor: "bob",
      created_at_ms: Date.parse("2026-12-10T09:15:00.000Z"),
      data: {
        capabilities: ["quarterly_compliance_audit"],
        files: ["skills/quarterly-compliance-audit/SKILL.md"],
      },
    }),
    "skills/uk-nda-review/SKILL.md": ndaPlaybook,
    "skills/quarterly-compliance-audit/SKILL.md": auditPlaybook,
  });

  // Also write company-capabilities.json snapshot with starter seed to verify exclusion
  await fs.writeFile(
    path.join(fxDir, "company-capabilities.json"),
    JSON.stringify({
      version: "omos.company-capabilities-sync/v1",
      trunkRevision: "b".repeat(40),
      syncedAt: "2026-12-10T10:00:00.000Z",
      capabilities: [
        { id: "general_task", name: "General Task", description: "Starter" },
        {
          id: "uk_nda_review",
          name: "uk_nda_review",
          description:
            "Verify governing law, confidentiality scope, and liability caps.",
          realisations: [{ id: "uk_nda_review_specialist" }],
        },
      ],
      files: ["skills/uk-nda-review/SKILL.md"],
    }),
    "utf8",
  );

  // Seed Alice's isolated personal.fossil (with her private draft + synced company copy that must be excluded from localDrafts)
  const alicePersonalRepo = path.join(
    homeDir,
    "actors",
    "alice",
    ".fx",
    "instances",
    "personal.fossil",
  );
  await seedFossilRepo(alicePersonalRepo, {
    "omniform/company.json": JSON.stringify({
      version: "omniform.company/v1",
      spec: {
        capabilities: [
          { id: "general_task", name: "General Task" },
          { id: "uk_nda_review", name: "uk_nda_review" },
          {
            id: "alice_intake_checklist",
            name: "alice_intake_checklist",
            description: "Alice private intake triage draft.",
          },
        ],
        realisations: [
          {
            id: "alice_intake_specialist",
            capability: "alice_intake_checklist",
            participants: [{ resource: "skill_alice_intake" }],
          },
        ],
        resources: {
          skills: [
            {
              id: "skill_alice_intake",
              path: "skills/alice-intake-checklist/SKILL.md",
            },
          ],
        },
      },
    }),
    "skills/alice-intake-checklist/SKILL.md":
      "# Alice Client Intake Draft\n\nPrivate intake workflow for Alice only.\n",
    "skills/uk-nda-review/SKILL.md": ndaPlaybook,
  });

  // Seed Bob's isolated personal.fossil (with Bob's own private draft)
  const bobPersonalRepo = path.join(
    homeDir,
    "actors",
    "bob",
    ".fx",
    "instances",
    "personal.fossil",
  );
  await seedFossilRepo(bobPersonalRepo, {
    "omniform/company.json": JSON.stringify({
      version: "omniform.company/v1",
      spec: {
        capabilities: [
          { id: "coding_task", name: "Coding Task" },
          {
            id: "bob_billing_reconciliation",
            name: "bob_billing_reconciliation",
            description: "Bob private billing reconciliation draft.",
          },
        ],
        realisations: [],
        resources: { skills: [] },
      },
    }),
    "skills/bob-billing-reconciliation/SKILL.md":
      "# Bob Billing Reconciliation\n\nPrivate draft for Bob only.\n",
  });

  // Seed private personal memory files for Alice, Bob, and local-owner
  const writeMem = async (actorId, file, content) => {
    const dir = path.join(projectDir, "personal-context", actorId, "memory");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, file), content, "utf8");
  };
  await writeMem("alice", "preferences.md", "Alice prefers concise bullet summaries.");
  await writeMem("bob", "notes.md", "Bob tracks Friday morning review deadlines.");
  await writeMem("local-owner", "owner-only.md", "Owner private workspace note.");

  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: projectDir,
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    publicOrigin: "https://workspace.example.test",
    adminOrigin: "https://admin.example.test",
    env: {
      ...process.env,
      HOME: homeDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    createClient: () => new FakeNativeClient(["memory/owner-fossil-note.md"]),
  });
  after(() => app.close());

  // Mint Alice and Bob in actorMint so contributedBy resolves display names
  app.gateway.actors.mintActor({
    actorId: "alice",
    name: "Alice Morgan",
    role: "member",
  });
  app.gateway.actors.mintActor({
    actorId: "bob",
    name: "Bob Carter",
    role: "member",
  });

  const { bridge, directGet, port } = await startBrowserSession(
    app,
    "workspace.example.test",
  );

  const aliceHeaders = {
    "x-omos-actor-id": "alice",
    "x-omos-actor-name": "Alice Morgan",
    "x-omos-actor-role": "member",
  };
  const bobHeaders = {
    "x-omos-actor-id": "bob",
    "x-omos-actor-name": "Bob Carter",
    "x-omos-actor-role": "member",
  };

  // Both bridged and direct employee-origin requests return identical scoped payloads
  const aliceBridge = await bridge("/api/contracts", aliceHeaders);
  const aliceDirect = await directGet("/api/contracts", aliceHeaders);
  assert.equal(
    aliceBridge.status,
    200,
    `bridge /api/contracts failed: ${aliceBridge.text}`,
  );
  assert.equal(
    aliceDirect.status,
    200,
    `direct /api/contracts failed: ${aliceDirect.text}`,
  );
  assert.deepEqual(aliceBridge.json, aliceDirect.json);

  const aliceData = aliceBridge.json;
  assert.equal(aliceData.actorId, "alice");

  // Starter seeds MUST be excluded
  const companyIds = aliceData.companyContracts.map((c) => c.id);
  assert.ok(companyIds.includes("uk_nda_review"));
  assert.ok(companyIds.includes("quarterly_compliance_audit"));
  assert.equal(companyIds.includes("general_task"), false);
  assert.equal(companyIds.includes("coding_task"), false);
  assert.equal(companyIds.includes("job_application"), false);

  const nda = aliceData.companyContracts.find((c) => c.id === "uk_nda_review");
  assert.equal(nda.title, "UK Mutual NDA Review");
  assert.equal(
    nda.description,
    "Verify governing law, confidentiality scope, and liability caps.",
  );
  assert.equal(nda.realisationId, "uk_nda_review_specialist");
  assert.equal(nda.contributedBy, "Alice Morgan");
  assert.equal(nda.contributedByActorId, "alice");
  assert.equal(nda.scope, "company");
  assert.ok(nda.approvedAt);
  assert.match(nda.trunkRevision, /^[0-9a-f]{40,64}$/i);
  assert.match(nda.rubricMarkdown, /Mandatory Verification Gates/);

  const audit = aliceData.companyContracts.find(
    (c) => c.id === "quarterly_compliance_audit",
  );
  assert.equal(audit.contributedBy, "Bob Carter");

  // Alice's localDrafts: ONLY alice_intake_checklist (zero Bob drafts, zero already-approved company contracts, zero starter seeds)
  assert.equal(aliceData.localDrafts.length, 1);
  assert.equal(aliceData.localDrafts[0].id, "alice_intake_checklist");
  assert.equal(aliceData.localDrafts[0].title, "Alice Client Intake Draft");
  assert.equal(aliceData.localDrafts[0].scope, "local");
  assert.equal(aliceData.localDrafts[0].canPromote, true);
  assert.match(
    aliceData.localDrafts[0].rubricMarkdown,
    /Private intake workflow for Alice only/,
  );

  // Alice's personalMemory: ONLY Alice's note (zero Bob or Owner memory leaks)
  assert.equal(aliceData.personalMemory.length, 1);
  assert.equal(aliceData.personalMemory[0].path, "memory/preferences.md");
  assert.match(aliceData.personalMemory[0].content, /Alice prefers concise/);

  // Bob's request: sees ONLY Bob's draft and Bob's personal memory
  const bobBridge = await bridge("/api/contracts", bobHeaders);
  assert.equal(bobBridge.status, 200);
  const bobData = bobBridge.json;
  assert.equal(bobData.actorId, "bob");
  assert.equal(bobData.localDrafts.length, 1);
  assert.equal(bobData.localDrafts[0].id, "bob_billing_reconciliation");
  assert.equal(bobData.localDrafts[0].title, "Bob Billing Reconciliation");
  assert.equal(bobData.personalMemory.length, 1);
  assert.equal(bobData.personalMemory[0].path, "memory/notes.md");
  assert.match(bobData.personalMemory[0].content, /Bob tracks Friday morning/);

  // Owner Privacy Lockout on Admin origin: BOTH direct and bridged /api/contracts MUST be rejected (404)
  const adminHome = await rawHttpRequest(port, {
    method: "GET",
    path: "/",
    headers: { host: "admin.example.test" },
  });
  const adminCookie = (adminHome.headers["set-cookie"]?.[0] || "").split(";")[0];
  const adminCsrf = adminHome.text.match(/"csrf":"([^"]+)"/)?.[1] || "";

  const adminDirect = await rawHttpRequest(port, {
    method: "GET",
    path: "/api/contracts",
    headers: {
      host: "admin.example.test",
      cookie: adminCookie,
    },
  });
  assert.equal(adminDirect.status, 404);

  const adminBridge = await rawHttpRequest(port, {
    method: "POST",
    path: "/api/bridge",
    headers: {
      host: "admin.example.test",
      origin: "https://admin.example.test",
      cookie: adminCookie,
      "x-omos-csrf": adminCsrf,
      "x-omos-client": "22222222-2222-4222-8222-222222222222",
      "content-type": "application/json",
    },
    body: JSON.stringify({ method: "GET", url: "/api/contracts" }),
  });
  assert.equal(adminBridge.status, 404);
});

test("2. ContractsPage SSR renders Company Contracts, My Local Drafts, Run in Chat, Submit to Company, contributor filters, and ZERO Skills/Memory headings or em dashes", async () => {
  await fs.mkdir(path.join(root, "node_modules", ".cache"), { recursive: true });
  const tmpBuild = await fs.mkdtemp(
    path.join(root, "node_modules", ".cache", "omos-contracts-ssr-"),
  );
  after(() => fs.rm(tmpBuild, { recursive: true, force: true }));

  globalThis.__OMOS_INITIAL__ = {
    channel: "test",
    route: "/contracts",
    bootstrap: { surfaceMode: "workspace" },
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
  };
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }

  const out = await build({
    entryPoints: [
      path.join(root, "template/src/components/native/context.tsx"),
    ],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: { "@": path.join(root, "template/src") },
  });
  const modPath = path.join(tmpBuild, "contracts-page-ssr.mjs");
  await fs.writeFile(modPath, out.outputFiles[0].text);
  const { ContractsPage, Context } = await import(pathToFileURL(modPath));
  assert.equal(Context, ContractsPage);

  const html = renderToStaticMarkup(
    React.createElement(ContractsPage, {
      initialData: {
        actorId: "alice",
        companyContracts: [
          {
            id: "uk_nda_review",
            title: "UK Mutual NDA Review",
            description:
              "Verify governing law, confidentiality term, and liability caps.",
            realisationId: "uk_nda_review_specialist",
            contributedBy: "Alice Morgan",
            approvedAt: "2026-12-09T14:30:00.000Z",
            trunkRevision: "deadbeef1234567890abcdef",
            scope: "company",
            rubricMarkdown: "# UK Mutual NDA Review\n\n- [ ] Check jurisdiction",
          },
          {
            id: "quarterly_compliance_audit",
            title: "Quarterly Compliance Audit",
            description: "Run quarterly policy checks across active files.",
            realisationId: "quarterly_audit_specialist",
            contributedBy: "Bob Carter",
            approvedAt: "2026-12-10T09:15:00.000Z",
            trunkRevision: "cafebabe1234567890abcdef",
            scope: "company",
            rubricMarkdown: "# Quarterly Compliance Audit\n\nVerify AML records.",
          },
        ],
        localDrafts: [
          {
            id: "alice_intake_checklist",
            title: "Alice Client Intake Draft",
            description: "Private intake workflow before company promotion.",
            scope: "local",
            canPromote: true,
            rubricMarkdown: "# Alice Client Intake Draft\n\nPrivate notes.",
          },
        ],
        personalMemory: [
          {
            path: "memory/preferences.md",
            title: "preferences.md",
            technical: false,
            content: "Prefer concise summaries.",
          },
        ],
      },
    }),
  );

  assert.match(html, /<h1>Contracts<\/h1>/);
  assert.match(
    html,
    /Approved company contracts and your private local drafts\./,
  );
  assert.match(html, /Company Contracts/);
  assert.match(html, /Canonical Company Truth/);
  assert.match(html, /My Local Drafts/);
  assert.match(html, /Private to you · Local-First/);
  assert.match(html, /UK Mutual NDA Review/);
  assert.match(html, /Quarterly Compliance Audit/);
  assert.match(html, /Alice Client Intake Draft/);
  assert.match(html, /Contributed by Alice Morgan/);
  assert.match(html, /Contributed by Bob Carter/);
  assert.match(html, /rev deadbeef/);
  assert.match(html, /Inspect/);
  assert.match(html, /Run in Chat/);
  assert.match(html, /Submit to Company/);
  assert.match(html, /Filter by contributor/);

  // Desktop side-by-side columns and mobile segmented tab switcher markup
  assert.match(html, /class="contracts-columns"/);
  assert.match(html, /class="contracts-grid contracts-grid-company"/);
  assert.match(html, /class="contracts-drafts-stack"/);
  assert.match(html, /class="contracts-mobile-tabs"[^>]*role="tablist"/);
  assert.match(
    html,
    /id="contracts-tab-company"[^>]*aria-selected="true"[^>]*aria-controls="company-contracts-panel"[^>]*>[\s\S]*?Company Contracts[\s\S]*?\(2\)/,
  );
  assert.match(
    html,
    /id="contracts-tab-drafts"[^>]*aria-selected="false"[^>]*aria-controls="local-drafts-panel"[^>]*>[\s\S]*?My Local Drafts[\s\S]*?\(1\)/,
  );
  assert.match(
    html,
    /id="company-contracts-panel"[^>]*contracts-section-company is-mobile-active/,
  );
  assert.match(
    html,
    /id="local-drafts-panel"[^>]*contracts-section-drafts is-mobile-hidden/,
  );

  // Verify CSS implements side-by-side desktop grid, sticky drafts panel, and <=900px mobile switcher
  const nativeCss = await fs.readFile(
    path.join(root, "template/src/components/native/native.css"),
    "utf8",
  );
  assert.match(nativeCss, /\.contracts-page\s*\{[\s\S]*?max-width:\s*1360px;/);
  assert.match(
    nativeCss,
    /\.contracts-columns\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1\.75fr\)\s+minmax\(300px,\s*1fr\);/,
  );
  assert.match(
    nativeCss,
    /\.contracts-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(260px,\s*1fr\)\);/,
  );
  assert.match(
    nativeCss,
    /\.contracts-section-drafts\s*\{[\s\S]*?position:\s*sticky;[\s\S]*?top:\s*20px;[\s\S]*?align-self:\s*start;/,
  );
  assert.match(nativeCss, /\.contracts-mobile-tabs\s*\{[\s\S]*?display:\s*none;/);
  assert.match(
    nativeCss,
    /@media \(max-width: 900px\)\s*\{[\s\S]*?\.contracts-mobile-tabs\s*\{[\s\S]*?display:\s*grid;[\s\S]*?\.contracts-section\.is-mobile-hidden\s*\{[\s\S]*?display:\s*none;/,
  );

  // ZERO raw Skills or Memory headings, and ZERO em dashes
  assert.doesNotMatch(html, /<h[1-6][^>]*>\s*Skills\s*<\/h[1-6]>/i);
  assert.doesNotMatch(html, /<h[1-6][^>]*>\s*Memory\s*<\/h[1-6]>/i);
  assert.doesNotMatch(html, /\bSkills\b/);
  assert.doesNotMatch(html, /\u2014/);
  assert.doesNotMatch(nativeCss, /\u2014/);
});

test("3. ProfileSettings SSR renders quiet collapsible 'What your assistant remembers' section collapsed by default", async () => {
  await fs.mkdir(path.join(root, "node_modules", ".cache"), { recursive: true });
  const tmpBuild = await fs.mkdtemp(
    path.join(root, "node_modules", ".cache", "omos-profile-ssr-"),
  );
  after(() => fs.rm(tmpBuild, { recursive: true, force: true }));

  globalThis.__OMOS_INITIAL__ = {
    channel: "test",
    route: "/settings/profile",
    bootstrap: { surfaceMode: "workspace" },
    projection: { rendererVersion: "omniseed.ui/v1", records: [] },
  };
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }

  const out = await build({
    entryPoints: [
      path.join(root, "template/src/components/native/profile-settings.tsx"),
    ],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: { "@": path.join(root, "template/src") },
  });
  const modPath = path.join(tmpBuild, "profile-settings-ssr.mjs");
  await fs.writeFile(modPath, out.outputFiles[0].text);
  const { ProfileSettings } = await import(pathToFileURL(modPath));

  const html = renderToStaticMarkup(
    React.createElement(ProfileSettings, {
      avatarUrl: null,
      initialMemory: [
        {
          path: "memory/preferences.md",
          title: "preferences.md",
          technical: false,
          content: "Always summarize legal risks first.",
        },
      ],
    }),
  );

  assert.match(html, /What your assistant remembers/);
  assert.match(html, /Private to you/);
  assert.match(html, /1 note/);
  assert.match(html, /preferences\.md/);
  assert.match(html, /Always summarize legal risks first\./);
  // Must be collapsed by default (no open attribute on profile-memory-details)
  assert.match(html, /<details class="profile-memory-details">/);
  assert.doesNotMatch(html, /<details class="profile-memory-details"[^>]*open/);
  assert.doesNotMatch(html, /\u2014/);
});

test("4. ui.json sidebar contains Contracts (/contracts), aliases /context cleanly, and has zero Context nav label or Skills prompt", async () => {
  const rawUi = await fs.readFile(
    path.join(root, "template/src/ui.json"),
    "utf8",
  );
  const ui = JSON.parse(rawUi);
  const records = (ui.records || []).map((r) => r.value);

  const navItems = records.filter((r) => r.type === "navigation");
  const contractsNav = navItems.find((r) => r.itemId === "contracts");
  assert.ok(contractsNav, "ui.json must include nav itemId 'contracts'");
  assert.equal(contractsNav.href, "/contracts");
  assert.equal(contractsNav.label, "Contracts");

  const oldContextNav = navItems.find(
    (r) =>
      r.itemId === "context" ||
      r.href === "/context" ||
      String(r.label || "").toLowerCase() === "context",
  );
  assert.equal(
    oldContextNav,
    undefined,
    "ui.json sidebar must contain zero Context nav items",
  );

  // Route aliasing: both /contracts and /context resolve to component.contracts
  const pages = records.filter((r) => r.type === "page");
  const contractsPage = pages.find((p) => p.path === "/contracts");
  const legacyContextPage = pages.find((p) => p.path === "/context");
  assert.ok(contractsPage, "ui.json must include /contracts page");
  assert.equal(contractsPage.root, "component.contracts");
  assert.ok(legacyContextPage, "ui.json must keep /context route alias");
  assert.equal(legacyContextPage.root, "component.contracts");

  // Starter prompts must not mention Skills
  const chatConfig = records.find(
    (r) => r.type === "configuration" && r.name === "chat",
  );
  assert.ok(chatConfig);
  for (const prompt of chatConfig.prompts || []) {
    assert.doesNotMatch(prompt.label, /\bskills\b/i);
    assert.doesNotMatch(prompt.description, /\bskills\b/i);
    assert.doesNotMatch(prompt.text, /\bskills\b/i);
  }
});
