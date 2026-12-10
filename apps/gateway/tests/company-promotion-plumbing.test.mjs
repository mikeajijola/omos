import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildNativeEnv,
  NativePool,
  CONTROL_PLANE_SECRET_ENV_KEYS,
} from "../src/gateway/native-client.mjs";
import { CompanyControlPlane } from "../src/gateway/company-control-plane.mjs";
import { createGateway } from "../src/gateway/index.mjs";
import { executeAdminCommand } from "../src/gateway/admin-omnichannel.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const OMOS_BINARY = [
  path.join(REPO_ROOT, "zig-out/bin/fx"),
  "/opt/fx",
  "/usr/local/bin/omos",
  "/usr/local/bin/fx",
].find((p) => fs.existsSync(p));

function createMockOpenAiServer() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {}

    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools.map((t) => t?.function?.name).filter(Boolean);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const joined = messages
      .map((m) =>
        typeof m?.content === "string"
          ? m.content
          : JSON.stringify(m?.content || ""),
      )
      .join("\n");

    const sendSse = (frames) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const sendToolCall = (name, argsObj) => {
      const argsStr = JSON.stringify(argsObj);
      sendSse([
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${Date.now()}`,
                    type: "function",
                    function: { name, arguments: argsStr },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
      ]);
    };

    // 1. Governance task plan request
    if (toolNames.includes("omos_task_plan")) {
      sendToolCall("omos_task_plan", {
        capability: "general_task",
        summary: "Verify and complete the requested deliverable cleanly.",
        obligations: [],
        checks: ["Confirm deliverable completeness and zero private memory leaks"],
      });
      return;
    }

    // 2. Contract assessment request (completion review)
    const assessTool = toolNames.find(
      (n) =>
        n === "omos_contract_assessment" ||
        n === "work_contract_assessment" ||
        n.includes("assessment"),
    );
    if (assessTool) {
      let contractId = "";
      let version = 1;
      let obligationIds = ["request_complete"];
      let validEvidenceIds = [];

      for (const msg of messages) {
        if (typeof msg?.content !== "string") continue;
        try {
          const parsed = JSON.parse(msg.content);
          if (parsed?.contract?.id) {
            contractId = parsed.contract.id;
            version = Number(parsed.contract.version || 1);
            if (Array.isArray(parsed.contract.obligations) && parsed.contract.obligations.length > 0) {
              obligationIds = parsed.contract.obligations.map((o) => o.id).filter(Boolean);
            }
          }
          const evItems = Array.isArray(parsed?.evidence?.items)
            ? parsed.evidence.items
            : Array.isArray(parsed?.evidence?.entries)
              ? parsed.evidence.entries
              : Array.isArray(parsed?.evidence)
                ? parsed.evidence
                : [];
          for (const ev of evItems) {
            if (ev?.id && ev.status !== "failure" && !(ev.kind === "tool" && ev.status !== "success")) {
              validEvidenceIds.push(ev.id);
            }
          }
        } catch {}
      }

      if (!contractId) {
        const idMatch = joined.match(/"id"\s*:\s*"([0-9a-f]{32,64})"/i);
        if (idMatch) contractId = idMatch[1];
      }

      sendToolCall(assessTool, {
        contractId,
        version,
        obligations: obligationIds.map((id) => ({
          id,
          status: "met",
          evidence: validEvidenceIds.length > 0 ? [validEvidenceIds[0]] : [],
          note: "Verified against retained host evidence",
        })),
      });
      return;
    }

    // 3. Normal actor turn: return concise answer text
    sendSse([
      {
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content:
                "Completed the UK compliance checklist deliverable and verified all clauses.",
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ]);
  });

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return { port, baseUrl: `http://127.0.0.1:${port}/v1` };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function rawHttpRequest(port, { method = "GET", path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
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

test("Fix 2: buildNativeEnv strips ALL privileged control-plane secrets and forwards classifier & review env cleanly", () => {
  const dirtyEnv = {
    HOME: "/data/omos-home",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    GEMINI_API_KEY: "gem-test-key",
    OMOS_MODEL: "gemini-2.5-flash",
    OMOS_REVIEW_MODEL: "gemini-2.5-flash",
    OMOS_CONTRACT_REVIEW_MODEL: "gemini-2.5-flash",
    OMOS_CLASSIFIER_URL: "http://ollaya.internal:11435",
    OMOS_CLASSIFIER_API: "  openai  ",
    OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    OMOS_CONTRACT_SELECT: "ollaya",
    OMOS_TOOL_SELECT: "1",
    OMOS_WORKSPACE_DIR: "/data/workspace",
    OMOS_COMPANY_PROMOTE_CONFIG: "/data/omos-home/.fx/company-promote/alice/CONFIG.json",
    OMOS_GATEWAY_TOKEN: "secret-gw-token",
    VAULT_BROKER_TOKEN: "secret-vault-token",
    ANDROID_BRIDGE_TOKEN: "secret-android-token",
    TELEGRAM_BOT_TOKEN: "secret-tg-token",
    OPENCODE_PASSWORD: "secret-opencode-pw",
    NEO_AUTH_SECRET: "secret-neo-auth",
    VONAGE_API_SECRET: "secret-vonage-api",
    VONAGE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nabc",
    VONAGE_SIGNATURE_SECRET: "secret-vonage-sig",
    META_WHATSAPP_TOKEN: "secret-meta-wa",
    META_APP_SECRET: "secret-meta-app",
    TWILIO_AUTH_TOKEN: "secret-twilio",
    LITESTREAM_ACCESS_KEY_ID: "secret-s3-id",
    LITESTREAM_SECRET_ACCESS_KEY: "secret-s3-key",
    RANDOM_UNRELATED_SECRET: "should-not-leak",
  };

  const clean = buildNativeEnv(dirtyEnv);

  for (const forbidden of CONTROL_PLANE_SECRET_ENV_KEYS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(clean, forbidden),
      false,
      `buildNativeEnv must strip ${forbidden}`,
    );
  }
  assert.equal(clean.OMOS_GATEWAY_TOKEN, undefined);
  assert.equal(clean.VAULT_BROKER_TOKEN, undefined);
  assert.equal(clean.RANDOM_UNRELATED_SECRET, undefined);

  assert.equal(clean.HOME, "/data/omos-home");
  assert.equal(clean.PATH, "/usr/local/bin:/usr/bin:/bin");
  assert.equal(clean.GEMINI_API_KEY, "gem-test-key");
  assert.equal(clean.OMOS_MODEL, "gemini-2.5-flash");
  assert.equal(clean.OMOS_REVIEW_MODEL, "gemini-2.5-flash");
  assert.equal(clean.OMOS_CONTRACT_REVIEW_MODEL, "gemini-2.5-flash");
  assert.equal(clean.OMOS_CLASSIFIER_URL, "http://ollaya.internal:11435");
  assert.equal(clean.OMOS_CLASSIFIER_API, "openai");
  assert.equal(clean.OMOS_CLASSIFIER_MODEL, "winnow:e4b");
  assert.equal(clean.OMOS_CONTRACT_SELECT, "ollaya");
  assert.equal(clean.OMOS_TOOL_SELECT, "1");
  assert.equal(clean.OMOS_WORKSPACE_DIR, "/data/workspace");
  assert.equal(
    clean.OMOS_COMPANY_PROMOTE_CONFIG,
    "/data/omos-home/.fx/company-promote/alice/CONFIG.json",
  );

  // Empty K8s classifier URL & API defaults must NOT leak as empty strings; explicit heuristic/0 overrides are preserved
  const emptyUrlEnv = buildNativeEnv({
    HOME: "/data/omos-home",
    OMOS_CLASSIFIER_URL: "   ",
    OMOS_CLASSIFIER_API: "   ",
    OMOS_CONTRACT_SELECT: "heuristic",
    OMOS_TOOL_SELECT: "0",
  });
  assert.equal(
    Object.prototype.hasOwnProperty.call(emptyUrlEnv, "OMOS_CLASSIFIER_URL"),
    false,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(emptyUrlEnv, "OMOS_CLASSIFIER_API"),
    false,
  );
  assert.equal(emptyUrlEnv.OMOS_CONTRACT_SELECT, "heuristic");
  assert.equal(emptyUrlEnv.OMOS_TOOL_SELECT, "0");
});

test("Wave 1 Polish Fix A: PROMOTION_PROMPT_RE ignores plain fossil_workspace authoring prompts and matches explicit distill/promote intent", async () => {
  const { PROMOTION_PROMPT_RE } = await import(
    "../src/gateway/session-service.mjs"
  );

  const nonPromotionPrompts = [
    "Use fossil_workspace to write a draft report to documents/q4.md",
    "Check fossil_workspace status and inspect my workspace files",
    "Save the onboarding notes via fossil_workspace with capability_id metadata",
    "Help me promote our summer campaign on LinkedIn",
    "Read the policy document and summarize key risks",
    "Sort the table in descending order",
    "Sort the table in ascending order",
    "Review approved company capabilities",
    "How many company capabilities are available?",
    "List our company contracts",
    "Inspect company truth",
  ];
  for (const prompt of nonPromotionPrompts) {
    assert.equal(
      PROMOTION_PROMPT_RE.test(prompt),
      false,
      `PROMOTION_PROMPT_RE must NOT trigger on: ${prompt}`,
    );
  }

  const promotionPrompts = [
    "Please distill and promote this task to Company Capabilities",
    "Distill and promote this capability to company truth",
    "Call fossil_workspace action distill_capability on my accepted task",
    "Run promote_capability to submit this for Fleet Admin approval",
    "promote_capability",
    "Promote this accepted workflow into a reusable capability",
    "Distill this task into a capability for the team",
    "Publish this checklist as a company contract",
    "Submit this verified workflow to company truth",
    "Ascend this capability to the organization",
  ];
  for (const prompt of promotionPrompts) {
    assert.equal(
      PROMOTION_PROMPT_RE.test(prompt),
      true,
      `PROMOTION_PROMPT_RE MUST trigger on: ${prompt}`,
    );
  }
});

test("Wave 1 Polish Fix B (unit): stale-trunk CompanyReconciliationRequired rejection dismisses cleanly in local overlay while approve still fails", async () => {
  const tmpRoot = await fsp.mkdtemp(
    path.join("/tmp/opencode", "omos-stale-reject-unit-"),
  );
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(path.join(homeDir, ".fx", "instances"), {
    recursive: true,
    mode: 0o700,
  });
  const fakeCompanyRepo = path.join(homeDir, ".fx", "instances", "company.fossil");
  fs.writeFileSync(fakeCompanyRepo, "placeholder");

  const cp = new CompanyControlPlane({
    binary: "/bin/sh",
    env: { HOME: homeDir, PATH: process.env.PATH || "/usr/bin:/bin" },
    homeDir,
    companyRepoPath: fakeCompanyRepo,
  });
  cp.enabled = true;
  cp.started = true;

  const staleTaskId = "task-stale-001";
  const viewObj = {
    id: "view-stale-001",
    task: staleTaskId,
    actor: "alice-demo",
    grant: "grant-alice-v1",
    created_at_ms: Date.now() - 60_000,
  };
  const taskObj = {
    id: staleTaskId,
    state: "open",
    created_at_ms: Date.now() - 60_000,
    definition: { objective: "Promote stale compliance capability" },
    capability_promotion: {
      plan: "proposals/plan.json",
      capabilities: ["stale_compliance_check"],
      graph_hash: "a".repeat(64),
    },
  };
  const planObj = {
    plan: {
      capabilities: [
        { id: "stale_compliance_check", description: "Stale compliance check" },
      ],
      realisations: [
        {
          id: "stale_compliance_check_skill",
          capability: "stale_compliance_check",
        },
      ],
    },
    files: [{ path: "skills/stale-compliance-check/SKILL.md" }],
  };

  cp._fossilLs = async () => ["company/views/view-stale-001.json"];
  cp._fossilCat = async (filePath) => {
    if (filePath === "company/views/view-stale-001.json") {
      return JSON.stringify(viewObj);
    }
    if (filePath === "proposals/plan.json") {
      return JSON.stringify(planObj);
    }
    throw new Error(`unexpected cat: ${filePath}`);
  };
  cp._readTaskRecord = async () => taskObj;
  cp._syncSettingsToCompanyHome = () => {};
  cp._startServeLoop = async () => {};
  cp._runCompanyAdmin = async (payload) => {
    if (payload.action === "status") {
      return {
        revision: "b".repeat(40),
        authority: {
          grants: [{ id: "grant-alice-v1", expires_ms: Date.now() + 86_400_000 }],
        },
      };
    }
    if (payload.action === "inspect_proposal") {
      return { candidate_hash: "c".repeat(64) };
    }
    if (payload.action === "deny" || payload.action === "approve") {
      const err = new Error("omos fossil company failed");
      err.stderr = "error: CompanyReconciliationRequired";
      throw err;
    }
    return {};
  };

  try {
    // 1. Before rejection, proposal is pending
    const pendingBefore = await cp.listPendingProposals();
    assert.equal(pendingBefore.length, 1);
    assert.equal(pendingBefore[0].id, `company:${staleTaskId}`);

    // 2. Approving a stale proposal MUST still reject with CompanyReconciliationRequired
    await assert.rejects(
      () => cp.decideProposal(`company:${staleTaskId}`, "approved", { decidedBy: "owner" }),
      (err) => /CompanyReconciliationRequired/.test(`${err?.message || ""} ${err?.stderr || ""}`),
    );

    // 3. Rejecting a stale proposal clears cleanly with superseded reason instead of throwing
    const dismissed = await cp.decideProposal(
      `company:${staleTaskId}`,
      "rejected",
      { decidedBy: "owner-admin" },
    );
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.status, "rejected");
    assert.equal(dismissed.superseded, true);
    assert.equal(
      dismissed.reason,
      "Superseded by newer company trunk revision",
    );

    // 4. Proposal disappears from pending list and shows rejected with reason in all proposals
    const pendingAfter = await cp.listPendingProposals();
    assert.equal(pendingAfter.length, 0);
    const allAfter = await cp.listAllProposals();
    assert.equal(allAfter.length, 1);
    assert.equal(allAfter[0].status, "rejected");
    assert.equal(allAfter[0].superseded, true);
    assert.equal(
      allAfter[0].reason,
      "Superseded by newer company trunk revision",
    );
    assert.equal(allAfter[0].decidedBy, "owner-admin");
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Fix 3: OMOS_CONTRACT_REVIEW & FX_CONTRACT_REVIEW default to 1 on browser chat and respect OMOS_TRUNK_CONTRACT_REVIEW=0", () => {
  const def = buildNativeEnv({ HOME: "/tmp/test" });
  assert.equal(def.OMOS_CONTRACT_REVIEW, "1");
  assert.equal(def.FX_CONTRACT_REVIEW, "1");

  const ignoredLegacy = buildNativeEnv({
    HOME: "/tmp/test",
    OMOS_CONTRACT_REVIEW: "0",
  });
  assert.equal(ignoredLegacy.OMOS_CONTRACT_REVIEW, "1");
  assert.equal(ignoredLegacy.FX_CONTRACT_REVIEW, "1");

  const explicitOff = buildNativeEnv({
    HOME: "/tmp/test",
    OMOS_TRUNK_CONTRACT_REVIEW: "0",
  });
  assert.equal(explicitOff.OMOS_CONTRACT_REVIEW, "0");
  assert.equal(explicitOff.FX_CONTRACT_REVIEW, "0");

  // Verify NativePool passes OMOS_CONTRACT_REVIEW=1 on primary lane by default.
  const seenPrimaryEnvs = [];
  const poolDefault = new NativePool({
    binary: "/nonexistent/fx",
    project: "/tmp",
    env: { HOME: "/tmp" },
    createClient: ({ lane }) => {
      const dummy = {
        on() {},
        async request() {
          return {};
        },
        async close() {},
      };
      seenPrimaryEnvs.push({ lane });
      return dummy;
    },
  });
  assert.equal(seenPrimaryEnvs[0].lane, "primary");
  void poolDefault.close();
});

test(
  "Fix 4 & Fix 5: Real omos binary end-to-end company.fossil lifecycle, proposal API bridging, approval -> trunk publish, & omnichannel /fleet",
  { skip: !OMOS_BINARY ? "omos binary not available" : false, timeout: 90_000 },
  async () => {
    const tmpRoot = await fsp.mkdtemp(
      path.join("/tmp/opencode", "omos-promo-plumbing-"),
    );
    const homeDir = path.join(tmpRoot, "home");
    const projectDir = path.join(tmpRoot, "project");
    const personalFossil = path.join(homeDir, ".fx", "instances", "personal.fossil");
    await fsp.mkdir(path.join(homeDir, ".fx", "instances"), {
      recursive: true,
      mode: 0o700,
    });
    await fsp.mkdir(projectDir, { recursive: true });
    fs.chmodSync(path.join(homeDir, ".fx"), 0o700);

    const mockLlm = createMockOpenAiServer();
    const { baseUrl } = await mockLlm.start();

    const settings = {
      providers: {
        local: {
          protocol: "openai-chat-completions",
          base_url: baseUrl,
          auth: { type: "none" },
          model_metadata: {
            "mock-reviewer": {
              context_window: 128000,
              max_output_tokens: 8192,
              supports_tool_use: true,
              supports_vision: false,
            },
          },
        },
      },
      provider: "local",
      models: { local: "mock-reviewer" },
      review_model: "mock-reviewer",
      permission_mode: "auto",
      yolo_acknowledged: true,
    };
    fs.writeFileSync(
      path.join(homeDir, ".fx", "settings.json"),
      JSON.stringify(settings, null, 2),
      { mode: 0o600 },
    );

    const testEnv = {
      ...process.env,
      HOME: homeDir,
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      OMOS_CONTRACT_REVIEW: "1",
      FX_CONTRACT_REVIEW: "1",
      OMOS_TRUNK_CONTRACT_REVIEW: "1",
      FX_DISABLE_KEYCHAIN: "1",
      FX_SOUND: "0",
      FX_AUTO_UPGRADE: "0",
    };

    const controlPlane = new CompanyControlPlane({
      binary: OMOS_BINARY,
      env: testEnv,
      homeDir,
      servePort: 0,
      approveWaitTimeoutMs: 30_000,
    });

    let gateway = null;
    let httpServer = null;

    try {
      // 1. Initialize personal.fossil in main HOME
      await execFileAsync(
        OMOS_BINARY,
        ["fossil", "init", personalFossil, "--json"],
        { env: testEnv, cwd: projectDir },
      );

      // 2. Start CompanyControlPlane -> initializes company.fossil + loopback fossil serve
      const started = await controlPlane.start();
      assert.equal(started.enabled, true);
      assert.ok(started.workspaceId);
      assert.ok(started.issuer);
      assert.ok(started.port > 0);
      assert.ok(fs.existsSync(controlPlane.companyRepoPath));
      // Verify personal binding was NOT clobbered by company.fossil!
      const personalBinding = JSON.parse(
        fs.readFileSync(path.join(homeDir, ".fx", "omos-workspace.json"), "utf8"),
      );
      assert.equal(personalBinding.repository, personalFossil);

      // 3. Provision actor promotion credentials & CONFIG.json
      const actorCfg = await controlPlane.ensureActorPromotionConfig("alice-demo", {
        name: "Alice Demo",
        role: "Compliance Analyst",
        fleetRole: "member",
      });
      assert.ok(actorCfg.configPath.endsWith("/company-promote/alice-demo/CONFIG.json"));
      assert.ok(fs.existsSync(actorCfg.configPath));
      const cfgJson = JSON.parse(fs.readFileSync(actorCfg.configPath, "utf8"));
      assert.equal(cfgJson.version, "omos.capability-promote-request/v1");
      assert.equal(cfgJson.actor, "alice-demo");
      assert.equal(cfgJson.workspace, started.workspaceId);
      assert.equal(cfgJson.issuer, started.issuer);
      assert.equal(cfgJson.endpoint, started.endpoint);

      // 4. Run 1 real personal task via `fx ask --json` so personal.fossil has an accepted task + receipt!
      await execFileAsync(
        OMOS_BINARY,
        [
          "ask",
          "Prepare a UK GDPR data retention checklist for client onboarding.",
          "--json",
        ],
        { env: testEnv, cwd: projectDir, timeout: 30_000 },
      );
      const { stdout: tasksOut } = await execFileAsync(
        OMOS_BINARY,
        ["fossil", "tasks", "--json"],
        { env: testEnv, cwd: projectDir },
      );
      const tasksSnap = JSON.parse(tasksOut);
      const acceptedTask = (tasksSnap.tasks || []).find(
        (t) => t.state === "accepted",
      );
      assert.ok(acceptedTask, "Real personal task must be accepted in personal.fossil");

      // 5. Distill & apply locally, then promote to central company.fossil!
      const { stdout: distillOut } = await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "distill",
          acceptedTask.id,
          "gdpr_retention_check",
          "--apply",
          "--summary",
          "UK GDPR data retention checklist for onboarding",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );
      const distilled = JSON.parse(distillOut);
      assert.equal(distilled.model_data.applied, true);
      assert.equal(distilled.model_data.capability, "gdpr_retention_check");

      const { stdout: promoteOut } = await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "promote",
          actorCfg.configPath,
          "gdpr_retention_check",
          "--summary",
          "Promote UK GDPR data retention checklist capability",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );
      const promoted = JSON.parse(promoteOut);
      assert.equal(promoted.model_data.state, "approval_required");
      assert.equal(promoted.model_data.approval_required, true);
      assert.equal(promoted.model_data.promotion_policy, "require_human_approval");

      // 6. Verify proposal appears in CompanyControlPlane.listPendingProposals()
      const pending = await controlPlane.listPendingProposals();
      assert.equal(pending.length, 1);
      const proposal = pending[0];
      assert.equal(proposal.kind, "capability_promotion");
      assert.ok(proposal.id.startsWith("company:"));
      assert.equal(proposal.capabilityId, "gdpr_retention_check");
      assert.equal(proposal.realisationId, "gdpr_retention_check_skill");
      assert.equal(proposal.actorId, "alice-demo");
      assert.equal(proposal.status, "pending");
      assert.ok(proposal.candidateHash.length === 64);
      assert.ok(proposal.files.length >= 1);
      assert.ok(
        proposal.files.every((f) => !f.startsWith("memory/")),
        "Promoted files must never contain memory/ files",
      );

      // 7. Mount Gateway routes with this real CompanyControlPlane & test HTTP + Omnichannel /fleet!
      const { EventEmitter } = await import("node:events");
      class DummyNative extends EventEmitter {
        offline = false;
        async request(method) {
          if (method === "initialize") return { capabilities: [] };
          return {};
        }
        async close() {
          this.offline = true;
        }
      }
      gateway = await createGateway({
        binary: OMOS_BINARY,
        project: projectDir,
        cacheRoot: path.join(tmpRoot, "cache"),
        repoDir: path.join(tmpRoot, "repos"),
        controlPlaneStateDir: path.join(tmpRoot, "cp-state"),
        env: testEnv,
        token: "test-gateway-bearer-token",
        createClient: () => new DummyNative(),
        companyControlPlane: controlPlane,
      });

      // Verify /fleet approvals sees the real company: proposal!
      const fleetList = await executeAdminCommand({
        commandText: "/fleet approvals",
        channel: "web",
        trustedOwnerFallback: true,
        deps: {
          actors: gateway.actors,
          sessions: gateway.sessions,
          companyControlPlane: controlPlane,
        },
      });
      assert.equal(fleetList.ok, true);
      assert.match(fleetList.text, /gdpr_retention_check/);
      assert.match(fleetList.text, new RegExp(proposal.id));

      // Verify GET /api/host/proposals returns the real company: proposal!
      httpServer = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const handled = await gateway.handle(req, res, url);
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const { port: gwPort } = httpServer.address();
      const authHeaders = {
        authorization: "Bearer test-gateway-bearer-token",
        "content-type": "application/json",
      };

      const listResp = await rawHttpRequest(gwPort, {
        path: "/api/host/proposals",
        headers: authHeaders,
      });
      assert.equal(listResp.status, 200);
      assert.ok(
        listResp.json.proposals.some((p) => p.id === proposal.id),
        "GET /api/host/proposals must include company: capability promotion",
      );

      // 8. Approve via POST /api/host/proposals/decide -> publishes onto company.fossil trunk!
      const decideResp = await rawHttpRequest(gwPort, {
        method: "POST",
        path: "/api/host/proposals/decide",
        headers: authHeaders,
        body: JSON.stringify({
          proposalId: proposal.id,
          kind: "capability_promotion",
          decision: "approved",
          decidedBy: "owner-admin",
        }),
      });
      assert.equal(
        decideResp.status,
        200,
        `decide failed: ${decideResp.text}`,
      );
      assert.equal(decideResp.json.ok, true);
      assert.equal(decideResp.json.status, "approved");
      assert.equal(decideResp.json.capabilityId, "gdpr_retention_check");
      assert.equal(decideResp.json.realisationId, "gdpr_retention_check_skill");
      assert.ok(
        decideResp.json.trunkRevision &&
          decideResp.json.trunkRevision.length >= 40,
        "Approval must publish onto company.fossil trunk",
      );

      // 9. Verify company.fossil trunk has updated omniform/company.json + omos_capability_promotion record + SKILL.md!
      const { stdout: companyTrunkDefRaw } = await execFileAsync("fossil", [
        "cat",
        "omniform/company.json",
        "-r",
        "trunk",
        "-R",
        controlPlane.companyRepoPath,
      ]);
      const companyTrunkDef = JSON.parse(companyTrunkDefRaw);
      assert.ok(
        companyTrunkDef.spec.capabilities.some(
          (c) => c.id === "gdpr_retention_check",
        ),
        "company.fossil trunk omniform/company.json must include gdpr_retention_check",
      );
      const { stdout: companyTrunkLs } = await execFileAsync("fossil", [
        "ls",
        "-r",
        "trunk",
        "-R",
        controlPlane.companyRepoPath,
      ]);
      assert.match(companyTrunkLs, /records\/omos_capability_promotion\//);
      assert.match(companyTrunkLs, /skills\/gdpr-retention-check\/SKILL\.md/);
      assert.doesNotMatch(companyTrunkLs, /^memory\//m);

      // 10. Verify syncApprovedCapabilities materialized SKILL.md + company-capabilities.json!
      assert.ok(
        fs.existsSync(
          path.join(homeDir, ".fx", "skills", "gdpr-retention-check", "SKILL.md"),
        ),
        "Promoted skill must be synced into ~/.fx/skills/",
      );
      const catalog = JSON.parse(
        fs.readFileSync(controlPlane.catalogPath, "utf8"),
      );
      assert.ok(
        catalog.capabilities.some((c) => c.id === "gdpr_retention_check"),
      );

      // 11. Verify pending list is now empty and listAllProposals shows approved with trunkRevision!
      const pendingAfter = await controlPlane.listPendingProposals();
      assert.equal(pendingAfter.length, 0);
      const allAfter = await controlPlane.listAllProposals();
      const approvedRecord = allAfter.find((p) => p.id === proposal.id);
      assert.equal(approvedRecord.status, "approved");
      assert.equal(approvedRecord.trunkRevision, decideResp.json.trunkRevision);

      // 12. Test rejection path via omnichannel `/fleet reject <id>` on a second promoted capability!
      await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "distill",
          acceptedTask.id,
          "gdpr_reject_sample",
          "--apply",
          "--summary",
          "Sample capability to test rejection",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );
      await execFileAsync(
        OMOS_BINARY,
        [
          "fossil",
          "package",
          "promote",
          actorCfg.configPath,
          "gdpr_reject_sample",
          "--summary",
          "Promote sample capability for reject test",
          "--json",
        ],
        { env: testEnv, cwd: projectDir },
      );
      const pendingReject = await controlPlane.listPendingProposals();
      assert.equal(pendingReject.length, 1);
      const rejectTarget = pendingReject[0];
      assert.equal(rejectTarget.capabilityId, "gdpr_reject_sample");

      const fleetReject = await executeAdminCommand({
        commandText: `/fleet reject ${rejectTarget.id}`,
        channel: "telegram",
        trustedOwnerFallback: false,
        actorId: null,
        externalId: "999001",
        deps: {
          actors: {
            findActorByChannel: () => ({
              actorId: "owner-tg",
              name: "Owner",
              fleetRole: "owner",
              status: "active",
            }),
          },
          sessions: gateway.sessions,
          companyControlPlane: controlPlane,
        },
      });
      assert.equal(fleetReject.ok, true, fleetReject.text);
      assert.match(fleetReject.text, /marked rejected/i);
      const pendingAfterReject = await controlPlane.listPendingProposals();
      assert.equal(pendingAfterReject.length, 0);
      const allAfterReject = await controlPlane.listAllProposals();
      const rejectedRec = allAfterReject.find((p) => p.id === rejectTarget.id);
      assert.equal(rejectedRec.status, "rejected");

      // 13. Verify real stale-trunk proposal rejection clears cleanly instead of throwing CompanyReconciliationRequired!
      // Promote TWO capabilities against the same company trunk, approve the first (advancing trunk), then reject the stale second.
      for (const capId of ["gdpr_stale_winner", "gdpr_stale_superseded"]) {
        await execFileAsync(
          OMOS_BINARY,
          [
            "fossil",
            "package",
            "distill",
            acceptedTask.id,
            capId,
            "--apply",
            "--summary",
            `Distill ${capId}`,
            "--json",
          ],
          { env: testEnv, cwd: projectDir },
        );
        await execFileAsync(
          OMOS_BINARY,
          [
            "fossil",
            "package",
            "promote",
            actorCfg.configPath,
            capId,
            "--summary",
            `Promote ${capId}`,
            "--json",
          ],
          { env: testEnv, cwd: projectDir },
        );
      }
      const twoPending = await controlPlane.listPendingProposals();
      assert.equal(twoPending.length, 2);
      const winnerProp = twoPending.find(
        (p) => p.capabilityId === "gdpr_stale_winner",
      );
      const staleProp = twoPending.find(
        (p) => p.capabilityId === "gdpr_stale_superseded",
      );
      assert.ok(winnerProp && staleProp);

      // Approve winner -> advances company.fossil trunk revision
      const winnerApproved = await controlPlane.decideProposal(
        winnerProp.id,
        "approved",
        { decidedBy: "owner-admin" },
      );
      assert.equal(winnerApproved.status, "approved");

      // Now staleProp's base_revision is behind trunk (CompanyReconciliationRequired) -> reject clears cleanly!
      const staleRejected = await controlPlane.decideProposal(
        staleProp.id,
        "rejected",
        { decidedBy: "owner-admin" },
      );
      assert.equal(staleRejected.ok, true);
      assert.equal(staleRejected.status, "rejected");
      assert.equal(staleRejected.superseded, true);
      assert.equal(
        staleRejected.reason,
        "Superseded by newer company trunk revision",
      );
      const pendingAfterStaleReject = await controlPlane.listPendingProposals();
      assert.equal(pendingAfterStaleReject.length, 0);
      const allAfterStale = await controlPlane.listAllProposals();
      const staleRec = allAfterStale.find((p) => p.id === staleProp.id);
      assert.equal(staleRec.status, "rejected");
      assert.equal(
        staleRec.reason,
        "Superseded by newer company trunk revision",
      );

      // 14. Verify SessionService injects <company_promotion_hint> ONLY on promotion intent (not plain fossil_workspace) and strips it cleanly!
      const { stripInternalPromptWrappers } = await import(
        "../src/gateway/session-service.mjs"
      );
      const noHint = await gateway.sessions._buildCompanyPromotionHint(
        "Use fossil_workspace to draft a checklist in documents/checklist.md",
        "alice-demo",
        "private",
      );
      assert.equal(noHint, "");
      const hint = await gateway.sessions._buildCompanyPromotionHint(
        "Please distill and promote this task to Company Capabilities",
        "alice-demo",
        "private",
      );
      assert.match(hint, /<company_promotion_hint actor="alice-demo">/);
      assert.ok(hint.includes(actorCfg.configPath));
      assert.equal(
        stripInternalPromptWrappers(`${hint}\n\nDistill this task`),
        "Distill this task",
      );
    } finally {
      if (httpServer) {
        httpServer.closeAllConnections?.();
        await new Promise((resolve) => httpServer.close(resolve));
      }
      if (gateway) await gateway.close();
      await controlPlane.close();
      await mockLlm.close();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  },
);
