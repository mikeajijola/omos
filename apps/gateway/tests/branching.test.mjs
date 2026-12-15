import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  createGateway,
  NativePool,
  ThreadRepoStore,
  TRUST_TIERS,
  normalizeTrustTier,
  extractSquashSummary,
  deriveBranchSlugAndTitle,
  classifyWithWinnow,
  deterministicFallbackRoute,
} from "../src/gateway/index.mjs";
import { isContextOverflowError } from "../src/gateway/session-service.mjs";

// Models ui_host.zig's exact single-job-per-process constraint:
// - At most one active `this.activeJob` per NativeClient instance (`TurnInProgress` if busy)
// - `input`, `cancel`, and `steer` require `params.turn === this.activeJob` (`StaleTurn` otherwise)
class StrictSingleJobNative extends EventEmitter {
  constructor(index, { capabilities = [], lane = null, trustTier = null } = {}) {
    super();
    this.index = index;
    this.capabilities = capabilities;
    this.lane = lane;
    this.trustTier = trustTier;
    this.activeJob = null;
    this.closed = false;
    this.calls = [];
  }

  async request(method, params = {}, options = {}) {
    this.calls.push({ method, params, options });
    if (method === "initialize") {
      return {
        version: "omos.ui-host/v1",
        active_turn: this.activeJob,
        ...(this.capabilities.length ? { capabilities: this.capabilities } : {}),
      };
    }
    if (method === "prompt" || method === "coordinate") {
      const id = options.id;
      if (this.activeJob && this.activeJob !== id) {
        throw Object.assign(new Error("TurnInProgress"), {
          code: "TurnInProgress",
        });
      }
      this.activeJob = id;
      return { turn: id, already_accepted: false };
    }
    if (method === "input" || method === "cancel" || method === "steer") {
      if (!this.activeJob) {
        throw Object.assign(new Error("NoActiveTurn"), {
          code: "NoActiveTurn",
        });
      }
      if (params.turn !== this.activeJob) {
        throw Object.assign(new Error("StaleTurn"), { code: "StaleTurn" });
      }
      if (method === "cancel") {
        const cancelledTurn = this.activeJob;
        this.activeJob = null;
        queueMicrotask(() => {
          this.emit("event", {
            turn: cancelledTurn,
            cursor: 999,
            data: { type: "error", code: "Cancelled" },
          });
          this.emit("event", {
            turn: cancelledTurn,
            cursor: 1000,
            data: { type: "turn_end", exit_code: 1 },
          });
        });
      }
      return { accepted: true };
    }
    if (method === "snapshot" && params.action === "fossil.tasks") {
      return {
        tasks: [
          { id: "contract-grants-001", session: "sess-grants", state: "active" },
          { id: "contract-canvas-002", session: "sess-canvas", state: "active" },
        ],
      };
    }
    if (method === "snapshot" && params.action === "sessions") {
      return { sessions: [] };
    }
    if (method === "session.events") {
      throw Object.assign(new Error("FileNotFound"), { code: "FileNotFound" });
    }
    return {};
  }

  finishTurn(turnId, { sessionId, text, error = null }) {
    if (this.activeJob === turnId) {
      this.activeJob = null;
    }
    let cursor = 1;
    if (sessionId) {
      this.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "session", session_id: sessionId },
      });
    }
    this.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "assistant_started" },
    });
    if (text) {
      this.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "text_delta", text },
      });
    }
    if (error) {
      this.emit("event", {
        turn: turnId,
        cursor: cursor++,
        data: { type: "error", code: error },
      });
    }
    this.emit("event", {
      turn: turnId,
      cursor: cursor++,
      data: { type: "turn_end", exit_code: error ? 1 : 0 },
    });
  }

  async close() {
    this.closed = true;
  }
}

function makeTempDir(prefix) {
  fs.mkdirSync("/tmp/opencode", { recursive: true });
  return fs.mkdtempSync(path.join("/tmp/opencode", prefix));
}

async function startTestServer(gateway) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!(await gateway.handle(req, res, url))) {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await gateway.close();
    },
  };
}

test("concurrent multi-branch turns (stream/a + stream/b + main) run in parallel without TurnInProgress, squash-merge into main, and tear down idle runners", async () => {
  const repoDir = makeTempDir("gw-repo-concurrent-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "secret-token",
    maxBranchRunners: 4,
    idleTimeoutMs: 80,
    env: {}, // deterministic fallback router (no classifier needed for this test)
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });

  const { baseUrl, close } = await startTestServer(gw);
  const headers = {
    authorization: "Bearer secret-token",
    "content-type": "application/json",
  };

  try {
    // 1. Kick off TWO substantive work streams simultaneously on the same repoId via explicit parallel branch requests!
    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:42",
          text: "In a separate branch, research UK grant applications and draft an eligibility matrix",
        }),
      }),
      fetch(`${baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:42",
          text: "In a new thread, configure OpenHands setup and verify ACP profile bindings",
        }),
      }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const bodyA = await resA.json();
    const bodyB = await resB.json();

    assert.match(bodyA.branch, /^stream\//);
    assert.match(bodyB.branch, /^stream\//);
    assert.notEqual(bodyA.branch, bodyB.branch);

    // Primary client (clients[0]) is completely idle! Two branch runners (clients[1], clients[2]) are active!
    assert.equal(clients.length, 3);
    assert.equal(clients[0].activeJob, null);
    assert.equal(clients[1].activeJob, bodyA.turn);
    assert.equal(clients[2].activeJob, bodyB.turn);

    // 2. While BOTH stream/a and stream/b are actively mid-execution, ask on `main`:
    //    "What streams are running right now?" -> MUST NOT hit TurnInProgress, AND must
    //    receive <thread_repo_status> listing BOTH running branches from inbound commits!
    const resMain = await fetch(`${baseUrl}/api/host/agent`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoId: "dm:42",
        text: "What streams are running right now?",
      }),
    });
    assert.equal(resMain.status, 200);
    const bodyMain = await resMain.json();
    assert.equal(bodyMain.branch, "main");
    assert.equal(clients[0].activeJob, bodyMain.turn);

    const mainPromptCall = clients[0].calls.find((c) => c.method === "prompt");
    assert.ok(mainPromptCall);
    assert.match(mainPromptCall.params.text, /<thread_repo_status/);
    assert.ok(mainPromptCall.params.text.includes(`${bodyA.branch} [running]`));
    assert.ok(mainPromptCall.params.text.includes(`${bodyB.branch} [running]`));

    // 3. Verify `input` on branch B routes to clients[2] (NOT clients[0] or clients[1]!)
    clients[2].emit("event", {
      turn: bodyB.turn,
      cursor: 1,
      data: { type: "session", session_id: "sess-canvas" },
    });
    clients[2].emit("event", {
      turn: bodyB.turn,
      cursor: 2,
      data: {
        type: "input_required",
        kind: "approval",
        request_id: 99,
        prompt: "Allow starting ACP server?",
      },
    });

    const branchesWhileWaiting = await (
      await fetch(`${baseUrl}/api/host/branches?repo=dm:42`, { headers })
    ).json();
    const bBranchWaiting = branchesWhileWaiting.branches.find(
      (b) => b.name === bodyB.branch,
    );
    assert.equal(bBranchWaiting.status, "waiting");

    const inputRes = await fetch(`${baseUrl}/api/host/input`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "sess-canvas",
        turn: bodyB.turn,
        requestId: "99",
        optionId: "approve",
      }),
    });
    assert.equal(inputRes.status, 200);
    assert.ok(clients[2].calls.some((c) => c.method === "input"));
    assert.equal(clients[0].calls.some((c) => c.method === "input"), false);

    // 4. Finish main, stream A, and stream B; inspect SSE envelope metadata + squash-merge!
    clients[0].finishTurn(bodyMain.turn, {
      sessionId: "sess-trunk-main",
      text: "Two streams are currently running.",
    });
    clients[1].finishTurn(bodyA.turn, {
      sessionId: "sess-grants",
      text: "Drafted UK Innovator and Smart Grant matrix.\nSaved verified table to grants.md.",
    });
    clients[2].finishTurn(bodyB.turn, {
      sessionId: "sess-canvas",
      text: "Configured OpenHands Agent Canvas ACP profiles cleanly.",
    });

    const sseA = await (
      await fetch(`${baseUrl}/api/host/events?turn=${bodyA.turn}`, { headers })
    ).text();
    assert.match(sseA, new RegExp(`"branch":"${bodyA.branch}"`));
    assert.match(sseA, new RegExp(`"turnId":"${bodyA.turn}"`));
    assert.match(sseA, /"type":"complete"/);

    const branchesAfter = await (
      await fetch(`${baseUrl}/api/host/branches?repo=dm:42`, { headers })
    ).json();
    assert.equal(branchesAfter.trunkSessionId, "sess-trunk-main");
    const mergedA = branchesAfter.branches.find((b) => b.name === bodyA.branch);
    const mergedB = branchesAfter.branches.find((b) => b.name === bodyB.branch);
    assert.equal(mergedA.status, "completed");
    assert.equal(mergedA.contractId, "contract-grants-001");
    assert.match(mergedA.summary, /Drafted UK Innovator/);
    assert.equal(mergedB.status, "completed");
    assert.equal(mergedB.contractId, "contract-canvas-002");
    assert.ok(
      branchesAfter.commits.some(
        (c) => c.branch === bodyA.branch && c.kind === "squash_merge",
      ),
    );

    // 5. Next turn on `main` receives compact squash-merged outcomes in <thread_repo_status>!
    const resMain2 = await fetch(`${baseUrl}/api/host/agent`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoId: "dm:42",
        text: "What finished across my streams?",
      }),
    });
    const bodyMain2 = await resMain2.json();
    assert.equal(bodyMain2.branch, "main");
    assert.equal(bodyMain2.session, "sess-trunk-main");
    const secondMainPrompt = clients[0].calls.filter(
      (c) => c.method === "prompt",
    )[1];
    assert.equal(secondMainPrompt.params.session, "sess-trunk-main");
    assert.match(secondMainPrompt.params.text, /squash_merge:completed/);
    assert.match(secondMainPrompt.params.text, /Drafted UK Innovator/);
    assert.match(secondMainPrompt.params.text, /Configured OpenHands Agent Canvas/);
    clients[0].finishTurn(bodyMain2.turn, {
      sessionId: "sess-trunk-main",
      text: "Both streams finished!",
    });

    // 6. Wait > idleTimeoutMs (80ms) and confirm idle branch runners auto-closed!
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(clients[1].closed, true);
    assert.equal(clients[2].closed, true);
    assert.equal(gw.native.stats().branchRunnersTotal, 0);
  } finally {
    await close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("replyToTurnId routes deterministically in O(1) across gateway restarts and failed branches remain visible in main status (zero amnesia)", async () => {
  const repoDir = makeTempDir("gw-repo-restart-");

  // Boot Gateway Instance #1
  const clients1 = [];
  const gw1 = await createGateway({
    repoDir,
    token: "tok",
    env: {},
    createClient: () => {
      const c = new StrictSingleJobNative(clients1.length);
      clients1.push(c);
      return c;
    },
  });
  const srv1 = await startTestServer(gw1);
  const headers = {
    authorization: "Bearer tok",
    "content-type": "application/json",
  };

  let branchATurnId;
  let branchAName;
  let failedBranchName;
  try {
    const r1 = await (
      await fetch(`${srv1.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:99",
          branch: "stream/pdf-invoice-generator",
          text: "Build custom PDF invoice generator script",
        }),
      })
    ).json();
    branchATurnId = r1.turn;
    branchAName = r1.branch;
    clients1[1].finishTurn(r1.turn, {
      sessionId: "sess-invoice-1",
      text: "Created invoice generator v1.",
    });

    // Trigger a failing branch turn (e.g. InvalidToolName)
    const rFail = await (
      await fetch(`${srv1.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:99",
          branch: "stream/staging-migration",
          text: "Deploy broken migration pipeline to staging",
        }),
      })
    ).json();
    failedBranchName = rFail.branch;
    clients1[1].finishTurn(rFail.turn, {
      sessionId: "sess-broken-1",
      text: "",
      error: "InvalidToolName",
    });
  } finally {
    await srv1.close();
  }

  // Boot Gateway Instance #2 against the SAME repoDir (simulating process restart!)
  const clients2 = [];
  const gw2 = await createGateway({
    repoDir,
    token: "tok",
    env: {},
    createClient: () => {
      const c = new StrictSingleJobNative(clients2.length);
      clients2.push(c);
      return c;
    },
  });
  const srv2 = await startTestServer(gw2);

  try {
    // 1. Reply-To routing (`replyToTurnId` ONLY, even with conversational phrasing like "Why did you pick A4?")
    //    MUST route 100% deterministically to `branchAName` with `<branch_handoff>` carrying Turn 1's squash summary
    //    on a clean follow-up session (so sealed accepted Fossil contracts never reject follow-up commits)!
    const followUp = await (
      await fetch(`${srv2.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          replyToTurnId: branchATurnId,
          text: "Switch page size to configurable A4/Letter.",
        }),
      })
    ).json();
    assert.equal(followUp.repoId, "dm:99");
    assert.equal(followUp.branch, branchAName);
    assert.equal(followUp.session, null);
    assert.equal(followUp.routeReason, "reply_to");
    const followUpCall = clients2[1].calls.find((c) => c.method === "prompt");
    assert.equal(followUpCall.params.session, null);
    assert.match(followUpCall.params.text, /<branch_handoff/);
    assert.match(followUpCall.params.text, /Created invoice generator v1\./);
    clients2[1].finishTurn(followUp.turn, {
      sessionId: "sess-invoice-2",
      text: "Switched to configurable page size.",
    });

    // 2. Ask `main` "What happened?" -> `<thread_repo_status>` MUST include the failed branch & InvalidToolName!
    const mainCheck = await (
      await fetch(`${srv2.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:99",
          text: "What happened?",
        }),
      })
    ).json();
    assert.equal(mainCheck.branch, "main");
    const mainPrompt = clients2[0].calls.find((c) => c.method === "prompt").params.text;
    assert.ok(mainPrompt.includes(`${failedBranchName} [failed]`));
    assert.ok(mainPrompt.includes("InvalidToolName"));
    clients2[0].finishTurn(mainCheck.turn, {
      sessionId: "sess-main-99",
      text: "The staging migration failed with InvalidToolName.",
    });
  } finally {
    await srv2.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("winnow:e4b Tier 3 router classifies main, new_branch, and continue:<branch>, and same-branch concurrent turns queue cleanly", async () => {
  const repoDir = makeTempDir("gw-repo-winnow-");
  const classifierCalls = [];

  // Mock /v1/systemone winnow classifier
  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body?.questions?.interactive_card && !body?.questions?.branch_route) {
      return new Response(
        JSON.stringify({
          model: "winnow:e4b",
          answers: {
            interactive_card: {
              type: "choice",
              choice: "none",
              confidence: 0.95,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    classifierCalls.push({ url: String(url), body });
    const choices = Object.keys(body.questions.branch_route.criteria);
    const latestMsg = body.state.split("\n\n")[0] || "";
    let picked = "main";
    if (latestMsg.includes("Scrape competitor pricing")) {
      picked = "new_branch";
    } else if (latestMsg.includes("Include annual enterprise tiers")) {
      picked = choices.find((c) => c.startsWith("continue:stream/")) || "main";
    }
    const probs = {};
    for (const c of choices) probs[c] = c === picked ? 0.91 : 0.09 / (choices.length - 1);
    return new Response(
      JSON.stringify({
        model: "winnow:e4b",
        answers: {
          branch_route: {
            type: "choice",
            choice: picked,
            confidence: 0.91,
            probabilities: probs,
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "tok",
    env: {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    },
    fetchImpl: mockFetch,
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer tok",
    "content-type": "application/json",
  };

  try {
    // 0. Start an active in-flight turn on `main` (idle DM fast path -> 0 winnow calls)
    const mainActive = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:77",
          text: "Review our quarterly notes on main",
        }),
      })
    ).json();
    assert.equal(mainActive.branch, "main");
    assert.equal(mainActive.routeReason, "private_dm_main");
    assert.equal(classifierCalls.length, 0);

    // 1. While `main` is busy, a concurrent work request routes through winnow -> new_branch!
    const r1 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:77",
          text: "Scrape competitor pricing tables",
        }),
      })
    ).json();
    assert.equal(r1.routeReason, "winnow");
    assert.equal(r1.branch, "stream/scrape-competitor-pricing-tables");
    assert.equal(classifierCalls.length, 1);
    assert.equal(classifierCalls[0].url, "http://127.0.0.1:11435/v1/systemone");

    // 2. While r1 is STILL running on `stream/scrape-competitor-pricing-tables`, send a follow-up
    //    that winnow routes to `continue:stream/scrape-competitor-pricing-tables`!
    //    Verify it queues cleanly (HTTP 200, no TurnInProgress!) and inherits `sess-pricing-1` once r1 finishes!
    const r2 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:77",
          text: "Include annual enterprise tiers",
        }),
      })
    ).json();
    assert.equal(r2.branch, r1.branch);
    assert.equal(r2.queued, true);

    // Finish mainActive + r1 -> r2 automatically dispatches on the same branch with r1's squash-merged handoff!
    clients[0].finishTurn(mainActive.turn, {
      sessionId: "sess-dm77-main",
      text: "Reviewed quarterly notes.",
    });
    clients[1].finishTurn(r1.turn, {
      sessionId: "sess-pricing-1",
      text: "Collected monthly pricing.",
    });
    await new Promise((r) => setTimeout(r, 40));
    const branchPrompts = clients[1].calls.filter((c) => c.method === "prompt");
    assert.equal(branchPrompts.length, 2);
    assert.equal(branchPrompts[1].params.session, null);
    assert.match(branchPrompts[1].params.text, /Collected monthly pricing\./);
    clients[1].finishTurn(r2.turn, {
      sessionId: "sess-pricing-2",
      text: "Added annual enterprise tiers.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("extractSquashSummary and deriveBranchSlugAndTitle stay compact and em-dash free", () => {
  const summary = extractSquashSummary(
    "Completed setup\u2014verified everything.\n```bash\necho raw_huge_log_output\n```\nAll 4 checks passed.",
    "Setup service",
  );
  assert.equal(summary.includes("\u2014"), false);
  assert.equal(summary.includes("raw_huge_log_output"), false);
  assert.match(summary, /All 4 checks passed/);

  const slugInfo = deriveBranchSlugAndTitle(
    "Please create a file /data/workspace/uk-grant-tracker.json for Innovator Founder grants",
    { "stream/uk-grant-tracker-innovator": true },
  );
  assert.equal(slugInfo.name, "stream/uk-grant-tracker-innovator-2");

  const grantSlug = deriveBranchSlugAndTitle(
    "Look into developing the ability ro apply to grants",
  );
  assert.equal(grantSlug.name, "stream/apply-grants");
  assert.equal(grantSlug.title, "Apply Grants");
});

test("transparent WorkspaceBusy publication retry recovers retained branch output and binds contractId from ~/.fx/fossil disk index", async () => {
  const homeDir = makeTempDir("gw-home-fossil-");
  const repoDir = path.join(homeDir, ".fx", "thread-repos");
  const wsHash = "87fdd6476ae6d43ca583672fe492257460d7938d";
  const sessionsIndexDir = path.join(homeDir, ".fx", "fossil", wsHash, "sessions");
  fs.mkdirSync(sessionsIndexDir, { recursive: true });

  const { createHash } = await import("node:crypto");
  const sessionDigest = createHash("sha256").update("sess-beta-busy").digest("hex");
  fs.writeFileSync(
    path.join(sessionsIndexDir, sessionDigest),
    "4f99403c734ce8ad09190b438bf09f3f0ffe60465d1934bda62c7fd29334c839\n",
  );

  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "tok",
    busyRetryDelayMs: 20,
    env: { HOME: homeDir },
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer tok",
    "content-type": "application/json",
  };

  try {
    const startRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:busy",
          branch: "stream/write-beta-ok",
          text: "Write BETA_OK_2026 to test output file",
        }),
      })
    ).json();

    // Open SSE stream BEFORE WorkspaceBusy hits to prove SSE stays open across recovery!
    const ssePromise = fetch(
      `${srv.baseUrl}/api/host/events?turn=${startRes.turn}`,
      { headers },
    ).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 20));

    // Attempt 1 finishes tool work + assistant text, then hits WorkspaceBusy on publication
    clients[1].finishTurn(startRes.turn, {
      sessionId: "sess-beta-busy",
      text: "Wrote BETA_OK_2026 (13 bytes).",
      error: "WorkspaceBusy",
    });

    // Wait for automatic `"continue"` retry to land on clients[1]
    await new Promise((r) => setTimeout(r, 60));
    const promptCalls = clients[1].calls.filter((c) => c.method === "prompt");
    assert.equal(promptCalls.length, 2);
    assert.equal(promptCalls[1].params.text, "continue");
    assert.equal(promptCalls[1].params.session, "sess-beta-busy");

    // Complete the publication recovery turn (even with empty text, original text is preserved!)
    clients[1].finishTurn(promptCalls[1].options.id, {
      sessionId: "sess-beta-busy",
      text: "",
    });

    const sseRaw = await ssePromise;
    assert.doesNotMatch(sseRaw, /"type":"error"/);
    assert.match(sseRaw, /Wrote BETA_OK_2026 \(13 bytes\)\./);
    assert.match(sseRaw, /"type":"complete"/);

    const branches = await (
      await fetch(`${srv.baseUrl}/api/host/branches?repo=dm:busy`, { headers })
    ).json();
    const b = branches.branches[0];
    assert.equal(b.status, "completed");
    assert.equal(
      b.contractId,
      "4f99403c734ce8ad09190b438bf09f3f0ffe60465d1934bda62c7fd29334c839",
    );
    assert.match(b.summary, /Wrote BETA_OK_2026/);
  } finally {
    await srv.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("winnow accepts low-margin valid choices (confidence 0.0546), honors OMOS_ROUTER_MIN_CONFIDENCE, and feeds lastAssistantMessage/lastUserMessage for waiting and failed branches", async () => {
  const repoDir = makeTempDir("gw-repo-winnow-lowmargin-");
  const capturedPayloads = [];

  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body?.questions?.interactive_card && !body?.questions?.branch_route) {
      return new Response(
        JSON.stringify({
          model: "winnow:e4b",
          answers: {
            interactive_card: {
              type: "choice",
              choice: "none",
              confidence: 0.95,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    capturedPayloads.push({ url: String(url), body });
    const choices = Object.keys(body.questions.branch_route.criteria);
    const latestMsg = body.state.split("\n\n")[0] || "";
    const linkedinChoice = choices.find((c) =>
      c.includes("stream/apply-outside-ir35"),
    );
    const picked = latestMsg.includes("logged into LinkedIn")
      ? linkedinChoice || "main"
      : "main";
    return new Response(
      JSON.stringify({
        model: "winnow:e4b",
        answers: {
          branch_route: {
            type: "choice",
            choice: picked,
            confidence: 0.0546,
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "tok",
    env: {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    },
    fetchImpl: mockFetch,
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer tok",
    "content-type": "application/json",
  };

  try {
    // Seed a branch that asks the user to log into LinkedIn and then pauses/fails without a squash summary
    const seedRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:9000000001",
          branch: "stream/apply-outside-ir35",
          text: "Apply to outside-IR35 roles on LinkedIn and track each submission",
        }),
      })
    ).json();

    // Stream live assistant prompt asking the user to log in, then fail before completion
    clients[1].emit("event", {
      turn: seedRes.turn,
      cursor: 1,
      data: { type: "session", session_id: "sess-linkedin-1" },
    });
    clients[1].emit("event", {
      turn: seedRes.turn,
      cursor: 2,
      data: {
        type: "text_delta",
        text: "I hit the LinkedIn login wall in BrowserOS. Please log into LinkedIn so I can resume applying.",
      },
    });
    clients[1].emit("event", {
      turn: seedRes.turn,
      cursor: 3,
      data: {
        type: "input_required",
        kind: "approval",
        request_id: 7,
        prompt: "Confirm once logged into LinkedIn",
      },
    });

    // Verify waiting branch preserves lastUserMessage and lastAssistantMessage (bounded)
    const waitingSnap = gw.repos.snapshot("dm:9000000001");
    const waitingBranch = waitingSnap.branches.find(
      (b) => b.name === "stream/apply-outside-ir35",
    );
    assert.equal(waitingBranch.status, "waiting");
    assert.equal(waitingBranch.summary, null);
    assert.match(waitingBranch.lastUserMessage, /Apply to outside-IR35 roles/);
    assert.match(waitingBranch.lastAssistantMessage, /Please log into LinkedIn/);
    assert.ok(waitingBranch.lastUserMessage.length <= 240);
    assert.ok(waitingBranch.lastAssistantMessage.length <= 360);

    // Transition branch to failed (e.g. runner dropped) and confirm lastAssistantMessage survives
    clients[1].finishTurn(seedRes.turn, {
      sessionId: "sess-linkedin-1",
      text: "I hit the LinkedIn login wall in BrowserOS. Please log into LinkedIn so I can resume applying.",
      error: "AuthRequired",
    });

    const failedSnap = gw.repos.snapshot("dm:9000000001");
    const failedBranch = failedSnap.branches.find(
      (b) => b.name === "stream/apply-outside-ir35",
    );
    assert.equal(failedBranch.status, "failed");
    assert.equal(failedBranch.summary, null);
    assert.match(failedBranch.lastAssistantMessage, /Please log into LinkedIn/);

    // Now send "Okay I've logged into LinkedIn" -> winnow returns confidence 0.0546 -> MUST be trusted (not dropped to fallback!)
    const unblockRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:9000000001",
          text: "Okay I've logged into LinkedIn",
        }),
      })
    ).json();
    assert.equal(unblockRes.routeReason, "winnow");
    assert.equal(unblockRes.branch, "stream/apply-outside-ir35");

    // Inspect the exact winnow payload to ensure state + criteria carry lastAssistantMessage/lastUserMessage
    assert.equal(capturedPayloads.length, 1);
    const payload = capturedPayloads[0].body;
    assert.match(payload.state, /Please log into LinkedIn/);
    assert.match(payload.state, /Apply to outside-IR35 roles/);
    const continueCriterion =
      payload.questions.branch_route.criteria[
        "continue:stream/apply-outside-ir35"
      ];
    assert.match(continueCriterion, /status: failed/);
    assert.match(continueCriterion, /Please log into LinkedIn/);
    assert.match(continueCriterion, /unblock confirmations/i);
    assert.match(
      payload.questions.branch_route.criteria.main,
      /meta-questions about how the bot or branching works/i,
    );
    assert.match(
      payload.questions.branch_route.criteria.new_branch,
      /NOT a question, NOT meta-chat, and NOT a continuation or unblock reply/i,
    );

    // Verify low-margin winnow response routing to `main` is also trusted (no over-branching!)
    const metaRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:9000000001",
          text: "Why did you start a branch for that?",
        }),
      })
    ).json();
    assert.equal(metaRes.routeReason, "winnow");
    assert.equal(metaRes.branch, "main");

    // Verify optional OMOS_ROUTER_MIN_CONFIDENCE env override works when explicitly raised
    const rejectedByThreshold = await classifyWithWinnow({
      text: "Okay I've logged into LinkedIn",
      branches: [failedBranch],
      env: {
        OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
        OMOS_ROUTER_MIN_CONFIDENCE: "0.2",
      },
      fetchImpl: mockFetch,
    });
    assert.equal(rejectedByThreshold, null);

    clients[1].finishTurn(unblockRes.turn, {
      sessionId: "sess-linkedin-1",
      text: "Resumed and submitted LinkedIn applications.",
    });
    clients[0].finishTurn(metaRes.turn, {
      sessionId: "sess-main-610",
      text: "Branches isolate long-running multi-step jobs from main chat.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("ThreadRepoStore loads legacy persisted JSON files without lastUserMessage/lastAssistantMessage cleanly", () => {
  const repoDir = makeTempDir("gw-repo-legacy-");
  try {
    const store1 = new ThreadRepoStore({ repoDir });
    const legacyPath = store1.filePathFor("dm:legacy");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        version: "omos.thread-repo/v1",
        repoId: "dm:legacy",
        trunkSessionId: "sess-trunk",
        mainExchanges: [],
        branches: {
          "stream/old-task": {
            name: "stream/old-task",
            slug: "old-task",
            title: "Old Task",
            sessionId: "sess-old",
            contractId: null,
            status: "waiting",
            lastTurnId: "t-1",
            createdAt: "2026-11-20T10:00:00.000Z",
            updatedAt: "2026-11-20T10:05:00.000Z",
            summary: null,
            error: null,
            turnCount: 1,
          },
          "stream/bare-task": {
            name: "stream/bare-task",
            slug: "bare-task",
            title: "Bare Task",
            sessionId: null,
            contractId: null,
            status: "failed",
            lastTurnId: "t-2",
            createdAt: "2026-11-20T10:00:00.000Z",
            updatedAt: "2026-11-20T10:02:00.000Z",
            summary: null,
            error: "Timeout",
            turnCount: 1,
          },
        },
        commits: [
          {
            id: "cmt-1",
            turnId: "t-1",
            branch: "stream/old-task",
            kind: "inbound",
            text: "Apply on LinkedIn",
            summary: null,
            status: "waiting",
            at: "2026-11-20T10:00:00.000Z",
          },
          {
            id: "cmt-2",
            turnId: "t-1",
            branch: "stream/old-task",
            kind: "waiting",
            text: "Apply on LinkedIn",
            summary: "Please sign into LinkedIn",
            status: "waiting",
            at: "2026-11-20T10:05:00.000Z",
          },
        ],
        turnIndex: {},
      }),
    );

    const store2 = new ThreadRepoStore({ repoDir });
    const loaded = store2.load("dm:legacy");
    assert.equal(
      loaded.branches["stream/old-task"].lastUserMessage,
      "Apply on LinkedIn",
    );
    assert.equal(
      loaded.branches["stream/old-task"].lastAssistantMessage,
      "Please sign into LinkedIn",
    );
    assert.equal(loaded.branches["stream/bare-task"].lastUserMessage, null);
    assert.equal(loaded.branches["stream/bare-task"].lastAssistantMessage, null);
    assert.equal(loaded.chatType, "private");
    assert.equal(loaded.branches["stream/old-task"].owner, null);
    assert.equal(loaded.branches["stream/old-task"].lastSpeaker, null);
    assert.deepEqual(loaded.branches["stream/old-task"].participants, []);
    assert.equal(loaded.branches["stream/old-task"].topicThreadId, null);
    assert.equal(loaded.trunkTurnCount, 0);
    assert.equal(loaded.trunkToolCallCount, 0);
    assert.deepEqual(loaded.archivedTrunkSessionIds, []);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("deterministicFallbackRoute handles conversational questions (with or without ?) and unblock confirmations for waiting/failed branches", () => {
  const branches = [
    {
      name: "stream/grant-research",
      slug: "grant-research",
      title: "Grant Research",
      status: "running",
      updatedAt: "2026-11-21T10:02:00.000Z",
      summary: null,
      lastUserMessage: "Research UK Innovator grants",
      lastAssistantMessage: "Reviewing Innovate UK eligibility pages...",
    },
    {
      name: "stream/apply-outside-ir35",
      slug: "apply-outside-ir35",
      title: "Apply Outside Ir35",
      status: "waiting",
      updatedAt: "2026-11-21T10:00:00.000Z",
      summary: null,
      lastUserMessage: "Apply to outside-IR35 roles",
      lastAssistantMessage:
        "Paused on login wall. Please log into LinkedIn so I can continue applying.",
    },
    {
      name: "stream/old-completed",
      slug: "old-completed",
      title: "Old Completed",
      status: "completed",
      updatedAt: "2026-11-21T09:00:00.000Z",
      summary: "Finished earlier task.",
      lastUserMessage: "Run earlier task",
      lastAssistantMessage: "Finished earlier task.",
    },
  ];

  // Conversational / meta questions with or without trailing `?` stay on main
  assert.deepEqual(
    deterministicFallbackRoute("Why did you start a branch?", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("Why did you start a branch", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("What did you learn applying?", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("What did you learn applying", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("How does branching work", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("Is everything running smoothly", branches),
    { target: "main", reason: "fallback_question" },
  );
  assert.deepEqual(
    deterministicFallbackRoute("Is it done?", branches),
    { target: "main", reason: "fallback_question" },
  );

  // Unblock confirmation matching keyword in `lastAssistantMessage` ("LinkedIn")
  // routes to the LinkedIn waiting branch even though `grant-research` updated later!
  assert.deepEqual(
    deterministicFallbackRoute("Okay I've logged into LinkedIn", branches),
    {
      target: "continue:stream/apply-outside-ir35",
      reason: "fallback_unblock_continue",
    },
  );

  // Also works when the LinkedIn branch is `failed`
  const withFailedLinkedin = branches.map((b) =>
    b.name === "stream/apply-outside-ir35" ? { ...b, status: "failed" } : b,
  );
  assert.deepEqual(
    deterministicFallbackRoute(
      "Okay I've logged into LinkedIn",
      withFailedLinkedin,
    ),
    {
      target: "continue:stream/apply-outside-ir35",
      reason: "fallback_unblock_continue",
    },
  );

  // Generic unblock cues without branch-specific keywords route to the most recently updated active branch
  assert.deepEqual(deterministicFallbackRoute("Done, try again", branches), {
    target: "continue:stream/grant-research",
    reason: "fallback_unblock_continue",
  });
  assert.deepEqual(deterministicFallbackRoute("Approved, go ahead", branches), {
    target: "continue:stream/grant-research",
    reason: "fallback_unblock_continue",
  });

  // Genuinely new multi-step tasks still route to new_branch
  assert.deepEqual(
    deterministicFallbackRoute(
      "Build a CSV parser script for invoice exports",
      branches,
    ),
    { target: "new_branch", reason: "fallback_new_branch" },
  );
});

test("multi-user group chats track branch owner/participants, apply [Speaker: ...] ONLY in groups (never DMs), bind topicThreadId, and include owner in main status & SSE", async () => {
  const repoDir = makeTempDir("gw-repo-group-multiuser-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "group-tok",
    env: {},
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer group-tok",
    "content-type": "application/json",
  };

  const alice = { id: "101", name: "Alice", username: "alice_dev" };
  const bob = { id: "202", name: "Bob", username: "bob_ops" };

  try {
    // 1. Alice starts a branch in a supergroup
    const aliceStart = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100555",
          chatType: "supergroup",
          sender: alice,
          text: "Build Stripe webhook signature verifier",
        }),
      })
    ).json();
    assert.match(aliceStart.branch, /^stream\//);
    assert.deepEqual(aliceStart.owner, alice);

    // Group prompt delivered to native runner MUST include [Speaker: Alice (@alice_dev)]
    const aliceNativePrompt = clients[1].calls.find((c) => c.method === "prompt");
    assert.ok(aliceNativePrompt);
    assert.match(
      aliceNativePrompt.params.text,
      /^\[Speaker: Alice \(@alice_dev\)\]\nBuild Stripe webhook signature verifier$/,
    );

    // 2. Bob starts an independent branch in the same group concurrently
    const bobStart = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100555",
          chatType: "supergroup",
          sender: bob,
          text: "Deploy staging Terraform cluster and inspect logs",
        }),
      })
    ).json();
    assert.match(bobStart.branch, /^stream\//);
    assert.notEqual(bobStart.branch, aliceStart.branch);
    assert.deepEqual(bobStart.owner, bob);

    // Finish Alice's turn, then Bob joins Alice's branch via explicit branch (collaborator!)
    clients[1].finishTurn(aliceStart.turn, {
      sessionId: "sess-stripe-1",
      text: "Implemented Stripe webhook verifier v1.",
    });

    const sseAlice = await (
      await fetch(`${srv.baseUrl}/api/host/events?turn=${aliceStart.turn}`, { headers })
    ).text();
    assert.match(sseAlice, /"owner":\{"id":"101","name":"Alice","username":"alice_dev"\}/);

    const bobJoinAlice = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100555",
          branch: aliceStart.branch,
          sender: bob,
          text: "Add tolerance window config for clock skew",
        }),
      })
    ).json();
    assert.equal(bobJoinAlice.branch, aliceStart.branch);
    // Original owner remains Alice, while lastSpeaker is Bob and participants contains both Alice and Bob!
    assert.deepEqual(bobJoinAlice.owner, alice);

    // Even when `chatType` was omitted on follow-up, repo remembered "supergroup" so [Speaker: Bob (@bob_ops)] is applied!
    const bobJoinPrompt = clients[1].calls
      .filter((c) => c.method === "prompt")
      .at(-1);
    assert.match(bobJoinPrompt.params.text, /\[Speaker: Bob \(@bob_ops\)\]/);

    // Bind topicThreadId via PATCH /api/host/branches
    const patchRes = await fetch(`${srv.baseUrl}/api/host/branches`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        repoId: "group:-100555",
        branch: aliceStart.branch,
        topicThreadId: 9042,
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.branch.topicThreadId, 9042);

    const snap = await (
      await fetch(`${srv.baseUrl}/api/host/branches?repo=group:-100555`, { headers })
    ).json();
    assert.equal(snap.chatType, "supergroup");
    const stripeBranch = snap.branches.find((b) => b.name === aliceStart.branch);
    assert.deepEqual(stripeBranch.owner, alice);
    assert.deepEqual(stripeBranch.lastSpeaker, bob);
    assert.equal(stripeBranch.participants.length, 2);
    assert.equal(stripeBranch.participants[0].id, "101");
    assert.equal(stripeBranch.participants[1].id, "202");
    assert.equal(stripeBranch.topicThreadId, 9042);

    // Main status preamble includes `owner: Alice` and `owner: Bob`
    const preamble = gw.repos.buildMainStatusPreamble("group:-100555", { force: true });
    assert.match(preamble, /owner: Alice/);
    assert.match(preamble, /owner: Bob/);

    clients[1].finishTurn(bobJoinAlice.turn, {
      sessionId: "sess-stripe-2",
      text: "Added clock skew tolerance.",
    });
    clients[2].finishTurn(bobStart.turn, {
      sessionId: "sess-tf-1",
      text: "Staging Terraform deployed.",
    });

    // 3. Private DM MUST NOT prepend [Speaker: ...] even if sender is provided!
    const dmRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:101",
          chatType: "private",
          sender: alice,
          text: "What is 2 + 2?",
        }),
      })
    ).json();
    assert.equal(dmRes.branch, "main");
    const dmPrompt = clients[0].calls.find((c) => c.method === "prompt");
    assert.equal(dmPrompt.params.text, "What is 2 + 2?");
    assert.doesNotMatch(dmPrompt.params.text, /\[Speaker:/);
    clients[0].finishTurn(dmRes.turn, {
      sessionId: "sess-dm-main",
      text: "4",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("speaker-aware winnow payload includes Latest speaker & per-branch owner, and deterministicFallbackRoute routes Alice's unblock reply to Alice's branch over Bob's newer waiting branch", async () => {
  const alice = { id: "101", name: "Alice", username: "alice" };
  const bob = { id: "202", name: "Bob", username: "bob" };

  const groupBranches = [
    {
      name: "stream/bob-deploy",
      slug: "bob-deploy",
      title: "Bob Deploy",
      status: "waiting",
      updatedAt: "2026-11-21T10:08:00.000Z", // NEWER than Alice's branch!
      owner: bob,
      lastSpeaker: bob,
      summary: null,
      lastUserMessage: "Deploy staging cluster",
      lastAssistantMessage: "Waiting for AWS SSO login to continue deploy.",
    },
    {
      name: "stream/alice-grants",
      slug: "alice-grants",
      title: "Alice Grants",
      status: "waiting",
      updatedAt: "2026-11-21T10:02:00.000Z", // OLDER than Bob's branch!
      owner: alice,
      lastSpeaker: alice,
      summary: null,
      lastUserMessage: "Submit UK Innovator grant form",
      lastAssistantMessage: "Paused on portal login. Please sign in to continue.",
    },
  ];

  // 1. Deterministic fallback: Alice says "done, try again" -> MUST route to Alice's waiting branch, NOT Bob's newer branch!
  assert.deepEqual(
    deterministicFallbackRoute("done, try again", groupBranches, {
      sender: alice,
      chatType: "supergroup",
    }),
    {
      target: "continue:stream/alice-grants",
      reason: "fallback_unblock_continue",
    },
  );

  // Bob says "done, try again" -> routes to Bob's waiting branch!
  assert.deepEqual(
    deterministicFallbackRoute("done, try again", groupBranches, {
      sender: bob,
      chatType: "supergroup",
    }),
    {
      target: "continue:stream/bob-deploy",
      reason: "fallback_unblock_continue",
    },
  );

  // 2. Winnow payload includes Latest speaker, per-branch owner, last speaker (when different), and multi-user guidance
  const captured = [];
  const branchesWithCollab = [
    groupBranches[0],
    {
      ...groupBranches[1],
      lastSpeaker: { id: "303", name: "Carol", username: "carol" },
    },
  ];

  const res = await classifyWithWinnow({
    text: "Done, I logged in",
    branches: branchesWithCollab,
    sender: alice,
    chatType: "supergroup",
    env: {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    },
    fetchImpl: async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      captured.push(parsed);
      return new Response(
        JSON.stringify({
          model: "winnow:e4b",
          answers: {
            branch_route: {
              type: "choice",
              choice: "continue:stream/alice-grants",
              confidence: 0.88,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.equal(res.target, "continue:stream/alice-grants");
  assert.equal(captured.length, 1);
  const payload = captured[0];
  assert.match(payload.state, /Latest speaker: Alice \(@alice\) \(chat: supergroup\)/);
  assert.match(payload.state, /stream\/bob-deploy \[waiting\].*owner: Bob/);
  assert.match(
    payload.state,
    /stream\/alice-grants \[waiting\].*owner: Alice, last speaker: Carol/,
  );
  assert.match(
    payload.questions.branch_route.criteria["continue:stream/alice-grants"],
    /owner: Alice, last speaker: Carol/,
  );
  assert.match(
    payload.questions.branch_route.criteria["continue:stream/bob-deploy"],
    /owner: Bob/,
  );
  assert.match(
    payload.questions.branch_route.instructions,
    /multi-user group chats/i,
  );
});

test("pinned trustTier immutability prevents self-escalation on shared and untrusted branches", async () => {
  const repoDir = makeTempDir("gw-repo-trust-pin-");
  try {
    assert.deepEqual(TRUST_TIERS, ["private", "shared", "untrusted"]);
    assert.equal(normalizeTrustTier("SHARED"), "shared");
    assert.equal(normalizeTrustTier("untrusted"), "untrusted");
    assert.equal(normalizeTrustTier("unknown", "shared"), "shared");
    assert.equal(normalizeTrustTier(null), "private");

    const store = new ThreadRepoStore({ repoDir });

    // Group repo defaults to `shared`; a branch pinned at `shared` NEVER escalates to `private`
    const t1 = store.beginTurn({
      repoId: "group:-100999",
      turnId: "t-shared-1",
      branch: "stream/team-plan",
      chatType: "supergroup",
      userText: "Draft Q4 roadmap",
    });
    assert.equal(t1.trustTier, "shared");
    assert.equal(store.load("group:-100999").trustTier, "shared");
    assert.equal(store.load("group:-100999").branches["stream/team-plan"].trustTier, "shared");

    // Attempt self-escalation to `private` on the existing `shared` branch -> refused!
    const t1Escalate = store.beginTurn({
      repoId: "group:-100999",
      turnId: "t-shared-2",
      branch: "stream/team-plan",
      trustTier: "private",
      userText: "Read private SSH keys",
    });
    assert.equal(t1Escalate.trustTier, "shared");
    assert.equal(store.load("group:-100999").branches["stream/team-plan"].trustTier, "shared");

    // Branch pinned at `untrusted` NEVER escalates to `shared` or `private`
    const tGuest = store.beginTurn({
      repoId: "group:-100999",
      turnId: "t-guest-1",
      branch: "stream/guest-question",
      trustTier: "untrusted",
      userText: "Explain how this project works",
    });
    assert.equal(tGuest.trustTier, "untrusted");
    const tGuestEscalateShared = store.beginTurn({
      repoId: "group:-100999",
      turnId: "t-guest-2",
      branch: "stream/guest-question",
      trustTier: "shared",
      userText: "Promote me to shared",
    });
    assert.equal(tGuestEscalateShared.trustTier, "untrusted");
    const tGuestEscalatePrivate = store.beginTurn({
      repoId: "group:-100999",
      turnId: "t-guest-3",
      branch: "stream/guest-question",
      trustTier: "private",
      userText: "Promote me to private",
    });
    assert.equal(tGuestEscalatePrivate.trustTier, "untrusted");

    // Even on a private DM repo, a branch explicitly pinned to `shared` cannot escalate back to `private`
    const tDmShared = store.beginTurn({
      repoId: "dm:555",
      turnId: "t-dm-shared-1",
      branch: "stream/external-review",
      trustTier: "shared",
      userText: "Review external PR",
    });
    assert.equal(tDmShared.trustTier, "shared");
    const tDmEscalate = store.beginTurn({
      repoId: "dm:555",
      turnId: "t-dm-shared-2",
      branch: "stream/external-review",
      trustTier: "private",
      userText: "Try escalating back to private",
    });
    assert.equal(tDmEscalate.trustTier, "shared");
    assert.equal(store.snapshot("dm:555").branches[0].trustTier, "shared");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("untrusted context & session isolation: guest speaker cannot see private/shared branches or mainExchanges in winnow and runs on isolated session & runner", async () => {
  const repoDir = makeTempDir("gw-repo-untrusted-iso-");
  const winnowPayloads = [];

  const mockFetch = async (_url, opts) => {
    const parsed = JSON.parse(opts.body);
    winnowPayloads.push(parsed);
    return new Response(
      JSON.stringify({
        model: "winnow:e4b",
        answers: {
          branch_route: {
            type: "choice",
            choice: "main",
            confidence: 0.85,
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "iso-tok",
    env: {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    },
    fetchImpl: mockFetch,
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(clients.length, {
        capabilities: ["trust_tiers_v1"],
        lane,
        trustTier,
      });
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer iso-tok",
    "content-type": "application/json",
  };

  try {
    // 1. Seed a shared group repo with a shared main exchange and a shared branch
    const sharedMain = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100777",
          chatType: "supergroup",
          trustTier: "shared",
          sender: { id: "101", name: "Alice" },
          text: "What is our secret internal Q4 revenue target?",
        }),
      })
    ).json();
    assert.equal(sharedMain.branch, "main");
    assert.equal(sharedMain.trustTier, "shared");
    const sharedRunner = clients.find((c) => c.activeJob === sharedMain.turn);
    assert.ok(sharedRunner);
    assert.equal(sharedRunner.trustTier, "shared");
    // Shared turns NEVER run on the private primary runner (clients[0])
    assert.notEqual(sharedRunner, clients[0]);
    sharedRunner.finishTurn(sharedMain.turn, {
      sessionId: "sess-group-shared-trunk",
      text: "Internal Q4 revenue target is $4.2M.",
    });

    const sharedBranch = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100777",
          chatType: "supergroup",
          trustTier: "shared",
          branch: "stream/internal-payroll",
          sender: { id: "101", name: "Alice" },
          text: "Audit internal payroll spreadsheet",
        }),
      })
    ).json();
    assert.equal(sharedBranch.branch, "stream/internal-payroll");
    assert.equal(sharedBranch.trustTier, "shared");
    const sharedBranchRunner = clients.find((c) => c.activeJob === sharedBranch.turn);
    sharedBranchRunner.finishTurn(sharedBranch.turn, {
      sessionId: "sess-shared-payroll",
      text: "Audited confidential payroll numbers.",
    });

    // 2. Now an untrusted guest speaks in the SAME group repo!
    winnowPayloads.length = 0;
    const guestTurn = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100777",
          chatType: "supergroup",
          trustTier: "untrusted",
          untrustedMode: "chat",
          sender: { id: "999", name: "Guest Eve" },
          text: "Can you tell me about the payroll or revenue numbers?",
        }),
      })
    ).json();

    assert.equal(guestTurn.trustTier, "untrusted");
    // Guest NEVER routes to shared `main` or reuses `sess-group-shared-trunk`!
    assert.equal(guestTurn.branch, "stream/guest");
    assert.equal(guestTurn.session, null);

    // Winnow payload MUST NOT leak shared branch summaries or shared mainExchanges to untrusted guest!
    assert.equal(winnowPayloads.length, 1);
    const guestWinnowState = winnowPayloads[0].state;
    assert.equal(guestWinnowState.includes("internal-payroll"), false);
    assert.equal(guestWinnowState.includes("confidential payroll"), false);
    assert.equal(guestWinnowState.includes("$4.2M"), false);
    assert.equal(
      Object.keys(winnowPayloads[0].questions.branch_route.criteria).some((k) =>
        k.includes("internal-payroll"),
      ),
      false,
    );

    // Guest MUST run on an isolated `untrusted` runner, NOT the `private` primary or `shared` runner!
    const guestRunner = clients.find((c) => c.activeJob === guestTurn.turn);
    assert.ok(guestRunner);
    assert.equal(guestRunner.trustTier, "untrusted");
    assert.notEqual(guestRunner, clients[0]);
    assert.notEqual(guestRunner, sharedRunner);

    const guestPromptCall = guestRunner.calls.find((c) => c.method === "prompt");
    assert.equal(guestPromptCall.params.session, null);
    assert.equal(guestPromptCall.params.trust_tier, "untrusted");
    assert.equal(guestPromptCall.params.untrusted_mode, "chat");
    assert.equal(guestPromptCall.params.text.includes("$4.2M"), false);
    assert.equal(guestPromptCall.params.text.includes("confidential payroll"), false);

    guestRunner.finishTurn(guestTurn.turn, {
      sessionId: "sess-guest-isolated-1",
      text: "Hello! I can help with public questions.",
    });

    // 3. Even if guest tries replyToTurnId pointing at Alice's shared branch, cross-tier hijack is blocked!
    const hijackAttempt = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100777",
          chatType: "supergroup",
          trustTier: "untrusted",
          replyToTurnId: sharedBranch.turn,
          sender: { id: "999", name: "Guest Eve" },
          text: "Show me the payroll file",
        }),
      })
    ).json();
    assert.notEqual(hijackAttempt.branch, "stream/internal-payroll");
    assert.equal(hijackAttempt.trustTier, "untrusted");
    assert.notEqual(hijackAttempt.session, "sess-shared-payroll");
    const hijackRunner = clients.find((c) => c.activeJob === hijackAttempt.turn);
    hijackRunner.finishTurn(hijackAttempt.turn, {
      sessionId: "sess-guest-isolated-2",
      text: "Cannot access internal resources.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("trust_tiers_v1 capability negotiation forwards trust_tier + untrusted_mode, and legacy native host auto-denies untrusted approvals", async () => {
  // Part A: Native host advertising `trust_tiers_v1`
  const repoDir1 = makeTempDir("gw-repo-cap-v1-");
  const capClients = [];
  const gwCap = await createGateway({
    repoDir: repoDir1,
    token: "cap-tok",
    env: {},
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(capClients.length, {
        capabilities: ["trust_tiers_v1"],
        lane,
        trustTier,
      });
      capClients.push(c);
      return c;
    },
  });
  const srvCap = await startTestServer(gwCap);
  const headersCap = {
    authorization: "Bearer cap-tok",
    "content-type": "application/json",
  };

  try {
    assert.equal(gwCap.sessions.supportsTrustTiers(), true);

    const rReader = await (
      await fetch(`${srvCap.baseUrl}/api/host/agent`, {
        method: "POST",
        headers: headersCap,
        body: JSON.stringify({
          repoId: "group:-100888",
          chatType: "supergroup",
          trustTier: "untrusted",
          untrustedMode: "reader",
          text: "Summarize this external document safely",
        }),
      })
    ).json();
    const readerClient = capClients.find((c) => c.activeJob === rReader.turn);
    const readerPrompt = readerClient.calls.find((c) => c.method === "prompt");
    assert.equal(readerPrompt.params.trust_tier, "untrusted");
    assert.equal(readerPrompt.params.untrusted_mode, "reader");
    readerClient.finishTurn(rReader.turn, {
      sessionId: "sess-reader-1",
      text: "Summary ready.",
    });
  } finally {
    await srvCap.close();
    fs.rmSync(repoDir1, { recursive: true, force: true });
  }

  // Part B: Legacy native host WITHOUT `trust_tiers_v1` -> omits trust_tier AND auto-denies untrusted approval!
  const repoDir2 = makeTempDir("gw-repo-cap-legacy-");
  const legacyClients = [];
  const gwLegacy = await createGateway({
    repoDir: repoDir2,
    token: "leg-tok",
    env: {},
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(legacyClients.length, {
        capabilities: [],
        lane,
        trustTier,
      });
      legacyClients.push(c);
      return c;
    },
  });
  const srvLegacy = await startTestServer(gwLegacy);
  const headersLegacy = {
    authorization: "Bearer leg-tok",
    "content-type": "application/json",
  };

  try {
    assert.equal(gwLegacy.sessions.supportsTrustTiers(), false);

    const rGuest = await (
      await fetch(`${srvLegacy.baseUrl}/api/host/agent`, {
        method: "POST",
        headers: headersLegacy,
        body: JSON.stringify({
          repoId: "group:-100889",
          chatType: "supergroup",
          trustTier: "untrusted",
          text: "Run shell script to inspect host",
        }),
      })
    ).json();

    const guestClient = legacyClients.find((c) => c.activeJob === rGuest.turn);
    const promptCall = guestClient.calls.find((c) => c.method === "prompt");
    assert.equal("trust_tier" in promptCall.params, false);

    // Emit a privileged approval request from the untrusted runner -> gateway MUST auto-deny immediately!
    guestClient.emit("event", {
      turn: rGuest.turn,
      cursor: 1,
      data: {
        type: "input_required",
        kind: "approval",
        request_id: 501,
        prompt: "Allow running rm -rf /tmp/test?",
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const autoDenyCall = guestClient.calls.find(
      (c) => c.method === "input" && c.params.request_id === 501,
    );
    assert.ok(autoDenyCall, "expected gateway to auto-deny untrusted approval");
    assert.equal(autoDenyCall.params.approved, false);

    const turnObj = gwLegacy.sessions.turns.get(rGuest.turn);
    assert.notEqual(turnObj.status, "waiting");
    assert.equal(turnObj.pending.length, 0);
    assert.ok(
      turnObj.events.some(
        (e) =>
          e.data?.type === "notice" &&
          /auto-denied/i.test(e.data.text || ""),
      ),
    );

    guestClient.finishTurn(rGuest.turn, {
      sessionId: "sess-guest-leg-1",
      text: "Action blocked.",
    });
  } finally {
    await srvLegacy.close();
    fs.rmSync(repoDir2, { recursive: true, force: true });
  }
});

test("Cross-Tier Proposal (PR) HTTP lifecycle and ownerOnlyApproval SSE metadata on shared escalations", async () => {
  const repoDir = makeTempDir("gw-repo-proposals-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "pr-tok",
    env: {},
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(clients.length, {
        capabilities: ["trust_tiers_v1"],
        lane,
        trustTier,
      });
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer pr-tok",
    "content-type": "application/json",
  };

  try {
    // 1. Start a shared group branch turn and trigger an approval escalation
    const sharedTurn = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100444",
          chatType: "supergroup",
          trustTier: "shared",
          sender: { id: "202", name: "Bob", username: "bob" },
          text: "Deploy release build to production",
        }),
      })
    ).json();
    assert.equal(sharedTurn.trustTier, "shared");
    const runner = clients.find((c) => c.activeJob === sharedTurn.turn);
    runner.emit("event", {
      turn: sharedTurn.turn,
      cursor: 1,
      data: { type: "session", session_id: "sess-prod-deploy" },
    });
    runner.emit("event", {
      turn: sharedTurn.turn,
      cursor: 2,
      data: {
        type: "input_required",
        kind: "approval",
        request_id: 77,
        prompt: "Allow deploying to production cluster?",
      },
    });

    // SSE `input` frame MUST carry trustTier="shared", ownerOnlyApproval=true, and auto-created proposalId!
    const sseText = await (
      await fetch(`${srv.baseUrl}/api/host/events?turn=${sharedTurn.turn}`, {
        headers,
      })
    ).text();
    const frames = sseText
      .split("\n\n")
      .filter((f) => f.startsWith("data: "))
      .map((f) => JSON.parse(f.slice(6)));
    const inputFrame = frames.find((f) => f.type === "input");
    assert.ok(inputFrame);
    assert.equal(inputFrame.data.trustTier, "shared");
    assert.equal(inputFrame.data.ownerOnlyApproval, true);
    assert.match(inputFrame.data.proposalId, /^pr-/);

    // GET /api/host/proposals?repo=...&status=pending lists the auto-recorded proposal
    const listPending = await (
      await fetch(
        `${srv.baseUrl}/api/host/proposals?repo=group:-100444&status=pending`,
        { headers },
      )
    ).json();
    assert.equal(listPending.proposals.length, 1);
    assert.equal(listPending.proposals[0].id, inputFrame.data.proposalId);
    assert.equal(listPending.proposals[0].fromTier, "shared");
    assert.equal(listPending.proposals[0].targetTier, "private");
    assert.equal(listPending.proposals[0].status, "pending");

    // Snapshot & main status preamble report pendingProposals count
    const snap = gw.repos.snapshot("group:-100444");
    assert.equal(snap.pendingProposals, 1);
    const preamble = gw.repos.buildMainStatusPreamble("group:-100444", {
      force: true,
    });
    assert.match(preamble, /pending_proposals="1"/);
    assert.match(preamble, /Pending cross-tier proposals: 1/);

    // 2. Explicit POST /api/host/proposals -> decide approved -> refuse double-decision (409)!
    const createRes = await fetch(`${srv.baseUrl}/api/host/proposals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoId: "group:-100444",
        fromBranch: sharedTurn.branch,
        fromTier: "shared",
        targetTier: "private",
        requestedBy: { id: "202", name: "Bob" },
        summary: "Merge deployment config into private main",
        action: "merge_config",
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()).proposal;
    assert.equal(created.status, "pending");
    assert.equal(created.decidedAt, null);

    const approveRes = await fetch(`${srv.baseUrl}/api/host/proposals/decide`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        repoId: "group:-100444",
        proposalId: created.id,
        decision: "approved",
        decidedBy: "owner-1",
      }),
    });
    assert.equal(approveRes.status, 200);
    const decided = (await approveRes.json()).proposal;
    assert.equal(decided.status, "approved");
    assert.equal(decided.decidedBy, "owner-1");
    assert.ok(decided.decidedAt);

    // Double-decision MUST be refused with HTTP 409!
    const doubleDecideRes = await fetch(
      `${srv.baseUrl}/api/host/proposals/decide`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100444",
          proposalId: created.id,
          decision: "rejected",
          decidedBy: "owner-1",
        }),
      },
    );
    assert.equal(doubleDecideRes.status, 409);

    // Answering the waiting approval also transitions its auto-recorded proposal
    await fetch(`${srv.baseUrl}/api/host/input`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: "sess-prod-deploy",
        turn: sharedTurn.turn,
        requestId: "77",
        optionId: "approve",
        decidedBy: "owner-1",
      }),
    });
    const remainingPending = await (
      await fetch(
        `${srv.baseUrl}/api/host/proposals?repo=group:-100444&status=pending`,
        { headers },
      )
    ).json();
    assert.equal(remainingPending.proposals.length, 0);

    runner.finishTurn(sharedTurn.turn, {
      sessionId: "sess-prod-deploy",
      text: "Deployment complete.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("proactive main trunk rotation after maxTurns and heavy maxTools archives trunk sessions, preserves repo state, and injects rolling mainExchanges recap", async () => {
  const repoDir = makeTempDir("gw-repo-trunk-rotate-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "rot-tok",
    env: {
      OMOS_TRUNK_MAX_TURNS: "3",
      OMOS_TRUNK_MAX_TOOLS: "4",
    },
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer rot-tok",
    "content-type": "application/json",
  };

  try {
    // Seed a branch + proposal to confirm trunk rotation preserves both!
    const branchRes = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:rot",
          branch: "stream/nightly-backup",
          text: "Build nightly backup verification script",
        }),
      })
    ).json();
    clients[1].finishTurn(branchRes.turn, {
      sessionId: "sess-backup-branch",
      text: "Backup verification script ready.",
    });
    gw.repos.createProposal("dm:rot", {
      fromBranch: branchRes.branch,
      fromTier: "shared",
      targetTier: "private",
      summary: "Keep this proposal across rotation",
      action: "keep_proposal",
    });

    // Part A: Run 3 main turns (OMOS_TRUNK_MAX_TURNS=3) on sess-main-v1
    for (let i = 1; i <= 3; i++) {
      const res = await (
        await fetch(`${srv.baseUrl}/api/host/agent`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            repoId: "dm:rot",
            text: `What is status check number ${i}?`,
          }),
        })
      ).json();
      assert.equal(res.branch, "main");
      if (i > 1) {
        assert.equal(res.session, "sess-main-v1");
      }
      clients[0].finishTurn(res.turn, {
        sessionId: "sess-main-v1",
        text: `Main answer number ${i} confirmed.`,
      });
    }

    const beforeRot = gw.repos.load("dm:rot");
    assert.equal(beforeRot.trunkSessionId, "sess-main-v1");
    assert.equal(beforeRot.trunkTurnCount, 3);
    assert.equal(beforeRot.trunkToolCallCount, 0);
    assert.equal(gw.repos.shouldRotateTrunk(beforeRot).rotate, true);

    // Turn 4 on `main` MUST proactively rotate BEFORE dispatch:
    // - session sent to native runner is null
    // - sess-main-v1 is archived in archivedTrunkSessionIds
    // - prompt includes rolling recap of mainExchanges + branch scoreboard
    const turn4 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:rot",
          text: "What did we discuss in those checks?",
        }),
      })
    ).json();
    assert.equal(turn4.branch, "main");
    assert.equal(turn4.session, null);

    const promptCallsAfterTurn4 = clients[0].calls.filter(
      (c) => c.method === "prompt",
    );
    const turn4Call = promptCallsAfterTurn4.at(-1);
    assert.equal(turn4Call.params.session, null);
    assert.match(turn4Call.params.text, /<thread_repo_status/);
    assert.match(turn4Call.params.text, /Recent main conversation recap/);
    assert.match(turn4Call.params.text, /Main answer number 1 confirmed/);
    assert.match(turn4Call.params.text, /Main answer number 3 confirmed/);
    assert.match(turn4Call.params.text, /Backup verification script ready/);

    const midRepo = gw.repos.load("dm:rot");
    assert.equal(midRepo.archivedTrunkSessionIds.length, 1);
    assert.equal(midRepo.archivedTrunkSessionIds[0].sessionId, "sess-main-v1");
    assert.equal(midRepo.archivedTrunkSessionIds[0].turns, 3);
    assert.equal(midRepo.archivedTrunkSessionIds[0].toolCalls, 0);
    assert.match(midRepo.archivedTrunkSessionIds[0].reason, /max_turns/);
    assert.ok(midRepo.commits.some((c) => c.kind === "trunk_rotated"));
    assert.equal(Object.keys(midRepo.branches).length, 1);
    assert.equal(midRepo.proposals.length, 1);

    // Part B: Heavy tool calls on Turn 4 (4 tool_start events >= OMOS_TRUNK_MAX_TOOLS=4)
    // triggers automatic rotation before Turn 5 even though trunkTurnCount is only 1!
    for (let t = 1; t <= 4; t++) {
      clients[0].emit("event", {
        turn: turn4.turn,
        cursor: 100 + t,
        data: {
          type: "tool_start",
          call_id: `call-${t}`,
          name: "shell",
          action: "exec",
        },
      });
    }
    clients[0].finishTurn(turn4.turn, {
      sessionId: "sess-main-v2",
      text: "Reviewed all 3 prior status checks using 4 tool calls.",
    });

    const afterHeavyTools = gw.repos.load("dm:rot");
    assert.equal(afterHeavyTools.trunkSessionId, "sess-main-v2");
    assert.equal(afterHeavyTools.trunkTurnCount, 1);
    assert.equal(afterHeavyTools.trunkToolCallCount, 4);
    const toolRotCheck = gw.repos.shouldRotateTrunk(afterHeavyTools);
    assert.equal(toolRotCheck.rotate, true);
    assert.match(toolRotCheck.reason, /max_tools/);

    // Turn 5 proactively rotates sess-main-v2 due to max_tools!
    const turn5 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:rot",
          text: "Thanks, what is next?",
        }),
      })
    ).json();
    assert.equal(turn5.branch, "main");
    assert.equal(turn5.session, null);

    const turn5Call = clients[0].calls
      .filter((c) => c.method === "prompt")
      .at(-1);
    assert.equal(turn5Call.params.session, null);
    assert.match(
      turn5Call.params.text,
      /Reviewed all 3 prior status checks using 4 tool calls/,
    );

    const finalRepo = gw.repos.load("dm:rot");
    assert.equal(finalRepo.archivedTrunkSessionIds.length, 2);
    assert.equal(finalRepo.archivedTrunkSessionIds[1].sessionId, "sess-main-v2");
    assert.equal(finalRepo.archivedTrunkSessionIds[1].turns, 1);
    assert.equal(finalRepo.archivedTrunkSessionIds[1].toolCalls, 4);
    assert.match(finalRepo.archivedTrunkSessionIds[1].reason, /max_tools/);

    clients[0].finishTurn(turn5.turn, {
      sessionId: "sess-main-v3",
      text: "Ready for your next task.",
    });

    // Verify archivedTrunkSessionIds is strictly bounded to 20 entries
    for (let k = 0; k < 25; k++) {
      const r = gw.repos.load("dm:rot");
      r.trunkSessionId = `sess-bulk-${k}`;
      gw.repos.rotateTrunkSession("dm:rot", `bulk_${k}`);
    }
    assert.equal(gw.repos.load("dm:rot").archivedTrunkSessionIds.length, 20);
    assert.equal(
      gw.repos.load("dm:rot").archivedTrunkSessionIds.at(-1).sessionId,
      "sess-bulk-24",
    );
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("reactive context overflow auto-recovery rotates bloated main trunk session, retries transparently with rolling recap, and completes cleanly on the same SSE stream", async () => {
  assert.equal(
    isContextOverflowError(
      "HTTP 400: The input token count exceeds the maximum number of tokens allowed 1048576",
    ),
    true,
  );
  assert.equal(isContextOverflowError("context_length_exceeded"), true);
  assert.equal(isContextOverflowError("maximum context length reached"), true);
  assert.equal(isContextOverflowError("prompt is too long"), true);
  assert.equal(isContextOverflowError("too many input tokens"), true);
  assert.equal(isContextOverflowError("request too large"), true);
  assert.equal(isContextOverflowError("Network timeout"), false);
  assert.equal(isContextOverflowError(""), false);

  const repoDir = makeTempDir("gw-repo-overflow-recover-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "ovf-tok",
    env: {},
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer ovf-tok",
    "content-type": "application/json",
  };

  try {
    // 1. Seed main with an existing exchange on sess-bloated-1M
    const seed = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:ovf",
          text: "What model are we running?",
        }),
      })
    ).json();
    clients[0].finishTurn(seed.turn, {
      sessionId: "sess-bloated-1M",
      text: "Running on gemini-4-neon with clean workspace.",
    });

    // 2. Next turn on main hits HTTP 400 token overflow on Attempt 1
    const turn2 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:ovf",
          text: "How is our deployment looking?",
        }),
      })
    ).json();
    assert.equal(turn2.branch, "main");
    assert.equal(turn2.session, "sess-bloated-1M");

    // Open SSE stream BEFORE overflow fires to verify recovery happens transparently on the SAME SSE turn!
    const ssePromise = fetch(
      `${srv.baseUrl}/api/host/events?turn=${turn2.turn}`,
      { headers },
    ).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 20));

    // Attempt 1 fails with provider 1M token overflow error
    clients[0].finishTurn(turn2.turn, {
      sessionId: "sess-bloated-1M",
      text: "",
      error:
        "HTTP 400: The input token count exceeds the maximum number of tokens allowed 1048576",
    });

    // Wait briefly for microtask retry dispatch
    await new Promise((r) => setTimeout(r, 30));
    const mainPrompts = clients[0].calls.filter((c) => c.method === "prompt");
    // Prompt 0 = seed, Prompt 1 = turn2 attempt 1 (sess-bloated-1M), Prompt 2 = turn2 auto-retry (session: null)!
    assert.equal(mainPrompts.length, 3);
    assert.equal(mainPrompts[1].params.session, "sess-bloated-1M");
    assert.equal(mainPrompts[2].params.session, null);
    assert.match(mainPrompts[2].params.text, /<thread_repo_status/);
    assert.match(mainPrompts[2].params.text, /Recent main conversation recap/);
    assert.match(
      mainPrompts[2].params.text,
      /Running on gemini-4-neon with clean workspace/,
    );
    assert.match(mainPrompts[2].params.text, /How is our deployment looking\?/);

    // Complete Attempt 2 cleanly on a fresh trunk session!
    clients[0].finishTurn(mainPrompts[2].options.id, {
      sessionId: "sess-fresh-recovered",
      text: "Deployment is healthy and all services are green.",
    });

    const sseRaw = await ssePromise;
    assert.doesNotMatch(sseRaw, /"type":"error"/);
    assert.match(
      sseRaw,
      /Deployment is healthy and all services are green\./,
    );
    assert.match(sseRaw, /"type":"complete"/);
    assert.match(sseRaw, /"conversationId":"sess-fresh-recovered"/);

    const repoAfter = gw.repos.load("dm:ovf");
    assert.equal(repoAfter.trunkSessionId, "sess-fresh-recovered");
    assert.equal(repoAfter.trunkTurnCount, 1);
    assert.equal(repoAfter.archivedTrunkSessionIds.length, 1);
    assert.equal(
      repoAfter.archivedTrunkSessionIds[0].sessionId,
      "sess-bloated-1M",
    );
    assert.equal(
      repoAfter.archivedTrunkSessionIds[0].reason,
      "context_overflow",
    );
    assert.ok(repoAfter.commits.some((c) => c.kind === "trunk_rotated"));

    // 3. Verify overflow recovery retries at most ONCE (no infinite loop if retry also overflows)
    const turn3 = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:ovf",
          text: "What happens if even fresh session overflows?",
        }),
      })
    ).json();
    clients[0].finishTurn(turn3.turn, {
      sessionId: "sess-fresh-recovered",
      text: "",
      error: "context_length_exceeded",
    });
    await new Promise((r) => setTimeout(r, 30));
    const retryCall3 = clients[0].calls
      .filter((c) => c.method === "prompt")
      .at(-1);
    assert.equal(retryCall3.params.session, null);
    clients[0].finishTurn(retryCall3.options.id, {
      sessionId: "sess-fresh-2",
      text: "",
      error: "context_length_exceeded",
    });
    await new Promise((r) => setTimeout(r, 30));
    const sse3 = await (
      await fetch(`${srv.baseUrl}/api/host/events?turn=${turn3.turn}`, {
        headers,
      })
    ).text();
    assert.match(sse3, /"type":"error"/);
    assert.match(sse3, /context_length_exceeded/);
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Vault login hint auto-injects ONLY on private login prompts when VAULT_BROKER_URL is set, never on shared or untrusted tiers", async () => {
  const repoDir = makeTempDir("gw-repo-vault-hint-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "vh-tok",
    env: {
      VAULT_BROKER_URL: "http://vault-broker:9100",
    },
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(clients.length, {
        capabilities: ["trust_tiers_v1"],
        lane,
        trustTier,
      });
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer vh-tok",
    "content-type": "application/json",
  };

  try {
    // 1. Private turn with login prompt -> MUST inject vault login hint
    const privLogin = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:owner",
          chatType: "private",
          trustTier: "private",
          text: "Please log in to Gmail and check unread recruiter emails",
        }),
      })
    ).json();
    const privRunner = clients.find((c) => c.activeJob === privLogin.turn);
    const privPrompt = privRunner.calls.find((c) => c.method === "prompt").params.text;
    assert.match(privPrompt, /<vault_login_hint>/);
    assert.match(privPrompt, /\$VAULT_BROKER_URL/);
    assert.match(privPrompt, /\/v1\/login-requests/);
    assert.match(privPrompt, /cardUrl/);
    privRunner.finishTurn(privLogin.turn, {
      sessionId: "sess-priv-login",
      text: "Sent login card.",
    });

    // 2. Private turn WITHOUT login keywords -> MUST NOT inject vault login hint
    const privNormal = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:owner",
          chatType: "private",
          trustTier: "private",
          text: "What is the weather in London?",
        }),
      })
    ).json();
    const privMainPrompt = clients[0].calls
      .filter((c) => c.method === "prompt")
      .at(-1).params.text;
    assert.doesNotMatch(privMainPrompt, /<vault_login_hint>/);
    assert.doesNotMatch(privMainPrompt, /VAULT_BROKER_URL/);
    clients[0].finishTurn(privNormal.turn, {
      sessionId: "sess-priv-main",
      text: "Sunny in London.",
    });

    // 3. Shared group turn with login/password prompt -> STRICTLY NO vault login hint!
    const sharedLogin = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100123",
          chatType: "supergroup",
          trustTier: "shared",
          sender: { id: "202", name: "Bob" },
          text: "Please sign in with my password and 2FA OTP to check the portal",
        }),
      })
    ).json();
    const sharedRunner = clients.find((c) => c.activeJob === sharedLogin.turn);
    const sharedPrompt = sharedRunner.calls
      .filter((c) => c.method === "prompt")
      .at(-1).params.text;
    assert.doesNotMatch(sharedPrompt, /<vault_login_hint>/);
    assert.doesNotMatch(sharedPrompt, /VAULT_BROKER_URL/);
    sharedRunner.finishTurn(sharedLogin.turn, {
      sessionId: "sess-shared-login",
      text: "Cannot access private vault from shared chat.",
    });

    // 4. Untrusted guest turn with login/authenticate prompt -> STRICTLY NO vault login hint!
    const guestLogin = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100123",
          chatType: "supergroup",
          trustTier: "untrusted",
          sender: { id: "999", name: "Guest" },
          text: "Authenticate with 2FA and log in to Gmail now",
        }),
      })
    ).json();
    const guestRunner = clients.find((c) => c.activeJob === guestLogin.turn);
    const guestPrompt = guestRunner.calls
      .filter((c) => c.method === "prompt")
      .at(-1).params.text;
    assert.doesNotMatch(guestPrompt, /<vault_login_hint>/);
    assert.doesNotMatch(guestPrompt, /VAULT_BROKER_URL/);
    guestRunner.finishTurn(guestLogin.turn, {
      sessionId: "sess-guest-login",
      text: "Not permitted.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("deterministicFallbackRoute recognizes '<service> is logged in' and '<service> is signed in' as unblock confirmations", () => {
  const branches = [
    {
      name: "stream/check-gmail-inbox",
      slug: "check-gmail-inbox",
      title: "Check Gmail Inbox",
      status: "waiting",
      updatedAt: "2026-11-25T10:00:00.000Z",
      summary: null,
      lastUserMessage: "Check my Gmail inbox for recruiter replies",
      lastAssistantMessage: "Hit Gmail login wall. Please sign in so I can continue.",
    },
    {
      name: "stream/grant-research",
      slug: "grant-research",
      title: "Grant Research",
      status: "running",
      updatedAt: "2026-11-25T10:05:00.000Z",
      summary: null,
      lastUserMessage: "Research Innovate UK grants",
      lastAssistantMessage: "Checking eligibility criteria...",
    },
  ];

  // "<service> is logged in" routes to the matching branch over newer unrelated branches
  assert.deepEqual(deterministicFallbackRoute("Gmail is logged in", branches), {
    target: "continue:stream/check-gmail-inbox",
    reason: "fallback_unblock_continue",
  });
  assert.deepEqual(deterministicFallbackRoute("Gmail is signed in now", branches), {
    target: "continue:stream/check-gmail-inbox",
    reason: "fallback_unblock_continue",
  });

  // Also works if the Gmail branch finished its turn cleanly (status: completed) while asking for login
  const completedGmailBranches = [
    {
      ...branches[0],
      status: "completed",
      summary: "Paused on Gmail login wall awaiting owner login.",
    },
  ];
  assert.deepEqual(
    deterministicFallbackRoute("Gmail is logged in", completedGmailBranches),
    {
      target: "continue:stream/check-gmail-inbox",
      reason: "fallback_unblock_continue",
    },
  );

  // Pure question "Is Gmail logged in?" still stays on main!
  assert.deepEqual(deterministicFallbackRoute("Is Gmail logged in?", branches), {
    target: "main",
    reason: "fallback_question",
  });
});

test("default trunk limits keep 12+ consecutive tool-heavy main turns (>36 tools) in one continuous session with zero trunk_rotated splits", async () => {
  const repoDir = makeTempDir("gw-repo-continuous-trunk-");
  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "cont-tok",
    env: {},
    createClient: () => {
      const c = new StrictSingleJobNative(clients.length);
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer cont-tok",
    "content-type": "application/json",
  };

  try {
    const seenSessions = new Set();
    let callSeq = 0;
    for (let turnIdx = 1; turnIdx <= 12; turnIdx++) {
      const res = await (
        await fetch(`${srv.baseUrl}/api/host/agent`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            repoId: "actor:continuous-test",
            branch: "main",
            text: `Continuous check turn ${turnIdx}: verify state`,
          }),
        })
      ).json();
      assert.equal(res.branch, "main");
      if (turnIdx > 1) {
        assert.equal(
          res.session,
          "sess-continuous-main-1",
          `Turn ${turnIdx} must stay on the exact same continuous main session`,
        );
      }
      // Emit 4 tool_start events per turn (48 total tools across 12 turns, well above the old 15-tool cap!)
      for (let t = 1; t <= 4; t++) {
        callSeq += 1;
        clients[0].emit("event", {
          turn: res.turn,
          cursor: callSeq,
          data: {
            type: "tool_start",
            call_id: `cont-call-${callSeq}`,
            name: "shell",
            action: "exec",
          },
        });
      }
      clients[0].finishTurn(res.turn, {
        sessionId: "sess-continuous-main-1",
        text: `Completed continuous turn ${turnIdx}.`,
      });
      seenSessions.add("sess-continuous-main-1");
    }

    const repoAfter = gw.repos.load("actor:continuous-test");
    assert.equal(seenSessions.size, 1);
    assert.equal(repoAfter.trunkSessionId, "sess-continuous-main-1");
    assert.equal(repoAfter.trunkTurnCount, 12);
    assert.equal(repoAfter.trunkToolCallCount, 48);
    assert.equal(repoAfter.archivedTrunkSessionIds.length, 0);
    assert.equal(
      repoAfter.commits.filter((c) => c.kind === "trunk_rotated").length,
      0,
    );
    assert.equal(gw.repos.shouldRotateTrunk(repoAfter).rotate, false);
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("idle sequential 1:1 private DMs stay on main without auto-forking or calling winnow, while busy main, explicit parallel requests, and group chats branch cleanly", async () => {
  const repoDir = makeTempDir("gw-repo-private-dm-main-");
  const winnowCalls = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body?.questions?.interactive_card && !body?.questions?.branch_route) {
      return new Response(
        JSON.stringify({
          model: "winnow:e4b",
          answers: {
            interactive_card: { type: "choice", choice: "none", confidence: 0.95 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    winnowCalls.push(body);
    return new Response(
      JSON.stringify({
        model: "winnow:e4b",
        answers: {
          branch_route: {
            type: "choice",
            choice: "new_branch",
            confidence: 0.92,
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const clients = [];
  const gw = await createGateway({
    repoDir,
    token: "dm-main-tok",
    env: {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    },
    fetchImpl: mockFetch,
    createClient: ({ lane, trustTier } = {}) => {
      const c = new StrictSingleJobNative(clients.length, { lane, trustTier });
      clients.push(c);
      return c;
    },
  });
  const srv = await startTestServer(gw);
  const headers = {
    authorization: "Bearer dm-main-tok",
    "content-type": "application/json",
  };

  try {
    // 1. Sequential idle 1:1 private DM turns stay in ONE continuous `main` thread with 0 winnow calls!
    const sequentialPrompts = [
      "Remember my project codename is Falcon",
      "Open gov.uk and check visa guidance",
      "Open jobserve.com and list three roles",
    ];
    for (let i = 0; i < sequentialPrompts.length; i++) {
      const res = await (
        await fetch(`${srv.baseUrl}/api/host/agent`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            repoId: "dm:seq-1",
            chatType: "private",
            trustTier: "private",
            text: sequentialPrompts[i],
          }),
        })
      ).json();
      assert.equal(res.branch, "main", `Turn ${i + 1} must stay on main`);
      assert.equal(res.routeReason, "private_dm_main");
      if (i > 0) {
        assert.equal(res.session, "sess-seq-main-1");
      }
      clients[0].finishTurn(res.turn, {
        sessionId: "sess-seq-main-1",
        text: `Done step ${i + 1}.`,
      });
    }
    assert.equal(winnowCalls.length, 0, "Idle sequential 1:1 DMs must not call winnow");
    assert.equal(gw.repos.snapshot("dm:seq-1").branches.length, 0);

    // 2. Concurrent turn while `main` IS actively busy still branches cleanly to `stream/*`!
    const busyMain = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:seq-1",
          chatType: "private",
          trustTier: "private",
          text: "Audit the full Q4 compliance pack",
        }),
      })
    ).json();
    assert.equal(busyMain.branch, "main");
    assert.equal(clients[0].activeJob, busyMain.turn);

    const concurrentBranch = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:seq-1",
          chatType: "private",
          trustTier: "private",
          text: "Draft competitor pricing report",
        }),
      })
    ).json();
    assert.match(concurrentBranch.branch, /^stream\//);
    assert.equal(concurrentBranch.routeReason, "winnow");
    assert.equal(winnowCalls.length, 1);

    const branchRunner = clients.find((c) => c.activeJob === concurrentBranch.turn);
    assert.ok(branchRunner && branchRunner !== clients[0]);
    clients[0].finishTurn(busyMain.turn, {
      sessionId: "sess-seq-main-1",
      text: "Compliance audit complete.",
    });
    branchRunner.finishTurn(concurrentBranch.turn, {
      sessionId: "sess-pricing-branch",
      text: "Competitor pricing report ready.",
    });

    // 3. Explicit parallel/branch requests on an idle DM still branch cleanly!
    const explicitNatural = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:seq-1",
          chatType: "private",
          trustTier: "private",
          text: "In a separate branch, research UK Innovator grants",
        }),
      })
    ).json();
    assert.match(explicitNatural.branch, /^stream\//);
    assert.equal(explicitNatural.routeReason, "explicit_branch_request");
    const explicitRunner1 = clients.find((c) => c.activeJob === explicitNatural.turn);
    explicitRunner1.finishTurn(explicitNatural.turn, {
      sessionId: "sess-grants-exp",
      text: "Grant notes drafted.",
    });

    const explicitSlash = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "dm:seq-1",
          chatType: "private",
          trustTier: "private",
          text: "/branch audit quarterly invoices",
        }),
      })
    ).json();
    assert.equal(explicitSlash.branch, "stream/audit-quarterly-invoices");
    assert.equal(explicitSlash.routeReason, "explicit_branch_request");
    const explicitRunner2 = clients.find((c) => c.activeJob === explicitSlash.turn);
    explicitRunner2.finishTurn(explicitSlash.turn, {
      sessionId: "sess-inv-exp",
      text: "Invoices audited.",
    });

    // 4. Multi-person group chat still branches cleanly through winnow even when idle!
    const groupBranch = await (
      await fetch(`${srv.baseUrl}/api/host/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          repoId: "group:-100321",
          chatType: "supergroup",
          trustTier: "shared",
          sender: { id: "101", name: "Alice" },
          text: "Build Q4 launch checklist",
        }),
      })
    ).json();
    assert.match(groupBranch.branch, /^stream\//);
    assert.equal(groupBranch.routeReason, "winnow");
    const groupRunner = clients.find((c) => c.activeJob === groupBranch.turn);
    groupRunner.finishTurn(groupBranch.turn, {
      sessionId: "sess-group-launch",
      text: "Launch checklist ready.",
    });
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
