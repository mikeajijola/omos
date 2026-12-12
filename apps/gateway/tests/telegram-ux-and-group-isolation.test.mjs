import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  SessionService,
  buildGroupSpeakerContextWrapper,
  selectResultMarkdownText,
  stripInternalPromptWrappers,
} from "../src/gateway/session-service.mjs";
import { createGateway } from "../src/gateway/index.mjs";
import { createApplication } from "../src/application.mjs";
import { ensureActorNativeHome } from "../src/gateway/actor-workspace.mjs";
import { ThreadRepoStore } from "../src/gateway/thread-repo.mjs";
import http from "node:http";

class MockNativeClient extends EventEmitter {
  constructor() {
    super();
    this.prompts = [];
    this.capabilities = ["trust_tiers_v1", "actor_browser_mcp_v1"];
    this.onPrompt = null;
  }

  hasCapability(cap) {
    return this.capabilities.includes(cap);
  }

  async request(method, params = {}, options = {}) {
    if (method === "initialize") {
      return {
        capabilities: this.capabilities,
        model: "mock-model",
        provider: "mock",
      };
    }
    if (method === "snapshot") {
      if (params?.action === "sessions") return { sessions: [] };
      if (params?.action === "fossil.tasks") return { tasks: [] };
      return {};
    }
    if (method === "prompt") {
      this.prompts.push({ params, options });
      if (typeof this.onPrompt === "function") {
        queueMicrotask(() => this.onPrompt(this, params, options));
      }
      return { ok: true, id: options.id };
    }
    return { ok: true };
  }

  emitNativeEvent(turnId, data, cursor = `c-${Date.now()}-${Math.random()}`) {
    this.emit("event", { turn: turnId, cursor, data });
  }

  releaseTurn() {}
  async close() {}
}

test("1. SessionService prefers raw Markdown final_source over plain final_output and sanitizes non-zero exit errors", async () => {
  const native = new MockNativeClient();
  const sessions = new SessionService(native, { busyRetryDelayMs: 0 });
  sessions.setNativeCapabilities(native.capabilities);

  // Case A: result carries BOTH final_source (Markdown) and final_output (plain terminal text)
  native.onPrompt = (client, _params, opts) => {
    client.emitNativeEvent(opts.id, { type: "session", id: "sess-md-1" }, "c1");
    client.emitNativeEvent(
      opts.id,
      {
        type: "result",
        data: {
          final_source:
            "### Executive Summary\n\n- **Status:** Verified\n- See [Guide](https://example.com/guide) and `policy.json`.",
          final_output:
            "Executive Summary\n\nStatus: Verified\nSee Guide and policy.json.",
        },
      },
      "c2",
    );
    client.emitNativeEvent(opts.id, { type: "turn_end", exit_code: 0 }, "c3");
  };

  const turnA = await sessions.prompt({
    text: "Summarize status",
    requestId: "req-md-source-1",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(turnA.status, "completed");
  assert.match(turnA.text, /### Executive Summary/);
  assert.match(turnA.text, /\*\*Status:\*\* Verified/);
  assert.match(turnA.text, /\[Guide\]\(https:\/\/example\.com\/guide\)/);
  assert.match(turnA.text, /`policy\.json`/);

  // Case B: result carries ONLY final_output -> falls back cleanly
  native.onPrompt = (client, _params, opts) => {
    client.emitNativeEvent(opts.id, { type: "session", id: "sess-md-2" }, "c1");
    client.emitNativeEvent(
      opts.id,
      {
        type: "result",
        data: { final_output: "Fallback plain output." },
      },
      "c2",
    );
    client.emitNativeEvent(opts.id, { type: "turn_end", exit_code: 0 }, "c3");
  };
  const turnB = await sessions.prompt({
    text: "Fallback test",
    requestId: "req-md-fallback-2",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(turnB.text, "Fallback plain output.");

  // Case C: non-zero exit_code without explicit error -> clean user-friendly phrasing (zero jargon, zero em dashes)
  native.onPrompt = (client, _params, opts) => {
    client.emitNativeEvent(opts.id, { type: "session", id: "sess-err-3" }, "c1");
    client.emitNativeEvent(opts.id, { type: "turn_end", exit_code: 1 }, "c2");
  };
  const turnC = await sessions.prompt({
    text: "Interrupted turn",
    requestId: "req-err-clean-3",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(turnC.status, "failed");
  assert.doesNotMatch(turnC.error, /native turn stopped before verified completion/i);
  assert.doesNotMatch(turnC.error, /\u2014/);
  assert.match(turnC.error, /stopped before finishing/i);
});

test("2. Normal interactive foreground turns with multiple tools never emit unsolicited Check-In spam", async () => {
  const tmpDir = await fsp.mkdtemp(
    path.join("/tmp/opencode", "gw-no-checkin-spam-"),
  );
  const native = new MockNativeClient();
  const recordedWorkEvents = [];

  let gw;
  try {
    gw = await createGateway({
      createClient: () => native,
      project: tmpDir,
      controlPlaneStateDir: path.join(tmpDir, "cp"),
      token: "test-token",
      companyControlPlane: { enabled: false, started: false },
    });
    const origRecord = gw.checkins.recordWorkEvent.bind(gw.checkins);
    gw.checkins.recordWorkEvent = (evt) => {
      recordedWorkEvents.push(evt);
      return origRecord(evt);
    };

    native.onPrompt = (client, _params, opts) => {
      client.emitNativeEvent(opts.id, { type: "session", id: "sess-fg-1" }, "c1");
      for (let i = 1; i <= 4; i++) {
        client.emitNativeEvent(
          opts.id,
          { type: "tool_start", call_id: `call-${i}`, name: "read_file", arguments: "{}" },
          `ts-${i}`,
        );
        client.emitNativeEvent(
          opts.id,
          { type: "tool_end", call_id: `call-${i}`, name: "read_file", status: "success" },
          `te-${i}`,
        );
      }
      client.emitNativeEvent(
        opts.id,
        { type: "result", data: { final_source: "**All checked.**" } },
        "c-res",
      );
      client.emitNativeEvent(opts.id, { type: "turn_end", exit_code: 0 }, "c-end");
    };

    // Web UI interactive turn with 4 tool calls -> ZERO unsolicited Check-In events
    await gw.sessions.prompt({
      text: "Review our open compliance items",
      requestId: "req-fg-web-1",
      actorId: "alex-chen",
    });
    await new Promise((r) => setTimeout(r, 40));

    // Telegram branch interactive turn with 4 tool calls -> ZERO unsolicited Check-In events
    await gw.sessions.prompt({
      text: "Draft an outline on a branch",
      repoId: "dm:900001",
      branch: "stream/outline",
      requestId: "req-fg-tg-2",
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      recordedWorkEvents.length,
      0,
      "Ordinary interactive Web UI and Telegram foreground turns must never spam Check-Ins",
    );

    // Explicit asynchronous background contract STILL records check-in work events
    gw.background.emit("update", {
      record: { task: "bg-contract-1", state: "completed", objective: "Nightly digest" },
      pending: [],
    });
    assert.equal(recordedWorkEvents.length, 1);
    assert.equal(recordedWorkEvents[0].kind, "task_completed");
    assert.equal(recordedWorkEvents[0].taskId, "bg-contract-1");
  } finally {
    if (gw) await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Identity-Aware Multi-Actor Group Chat Isolation injects <group_speaker_context>, strips it from titles, blocks personal uploads & browser, and separates shared vs untrusted", async () => {
  const native = new MockNativeClient();
  const sessions = new SessionService(native, { busyRetryDelayMs: 0 });
  sessions.setNativeCapabilities(native.capabilities);

  const personalDocCalls = [];
  sessions.setPersonalDocuments({
    async summarizePersonalWorkspace(actorId) {
      personalDocCalls.push(actorId);
      return {
        totalFiles: 2,
        promptText: `PRIVATE_UPLOAD_SECRET_FOR_${actorId}`,
      };
    },
  });

  // A. Internal employee in shared group -> <group_speaker_context> injected, NO personal uploads, NO actor home/browser
  await sessions.prompt({
    text: "Check our standard client onboarding checklist",
    chatType: "supergroup",
    trustTier: "shared",
    actorId: "alex-chen",
    actorBrowserMcpUrl: "http://127.0.0.1:3220/internal/actor-browser-mcp/alex-chen",
    sender: { id: "1001", name: "Alex Chen", username: "alex_c" },
    groupSpeaker: {
      actorId: "alex-chen",
      name: "Alex Chen",
      role: "Senior Consultant",
      fleetRole: "member",
      allowedCapabilities: ["client_onboarding_checklist", "compliance_review"],
      isExternal: false,
    },
    groupScope: "Advisory Team (-100999)",
    requestId: "req-grp-shared-1",
  });

  assert.equal(native.prompts.length, 1);
  const sharedCall = native.prompts[0];
  assert.equal(sharedCall.params.trust_tier, "shared");
  assert.equal(sharedCall.params.browser_mcp_url, undefined);
  assert.equal(sharedCall.options.actorId, undefined);
  assert.equal(personalDocCalls.length, 0, "Shared group turns must never read personal uploads");
  assert.match(
    sharedCall.params.text,
    /<group_speaker_context trust_tier="shared" external="false" actor="alex-chen">/,
  );
  assert.match(sharedCall.params.text, /Group speaker: Alex Chen/);
  assert.match(sharedCall.params.text, /client_onboarding_checklist, compliance_review/);
  assert.match(sharedCall.params.text, /Shared group context ONLY/i);
  assert.doesNotMatch(sharedCall.params.text, /PRIVATE_UPLOAD_SECRET/);
  assert.doesNotMatch(sharedCall.params.text, /\u2014/);

  // B. External/unpaired guest in untrusted group -> zero company tools, zero private uploads
  await sessions.prompt({
    text: "Can you explain general UK visa timelines?",
    chatType: "supergroup",
    trustTier: "untrusted",
    untrustedMode: "chat",
    sender: { id: "9999", name: "Eve Visitor", username: "eve_v" },
    groupSpeaker: {
      actorId: null,
      name: "Eve Visitor",
      role: "guest",
      fleetRole: "guest",
      allowedCapabilities: [],
      isExternal: true,
    },
    groupScope: "Advisory Team (-100999)",
    requestId: "req-grp-guest-2",
  });

  assert.equal(native.prompts.length, 2);
  const guestCall = native.prompts[1];
  assert.equal(guestCall.params.trust_tier, "untrusted");
  assert.equal(guestCall.params.untrusted_mode, "chat");
  assert.equal(guestCall.params.browser_mcp_url, undefined);
  assert.equal(guestCall.options.actorId, undefined);
  assert.equal(personalDocCalls.length, 0);
  assert.match(
    guestCall.params.text,
    /<group_speaker_context trust_tier="untrusted" external="true">/,
  );
  assert.match(guestCall.params.text, /External Guest/);
  assert.match(guestCall.params.text, /ZERO access to internal company data/);
  assert.doesNotMatch(guestCall.params.text, /\u2014/);

  // C. Private DM turn for Alex -> STILL reads personal uploads and routes personal browser
  await sessions.prompt({
    text: "Check my uploaded draft",
    chatType: "private",
    trustTier: "private",
    actorId: "alex-chen",
    actorBrowserMcpUrl: "http://127.0.0.1:3220/internal/actor-browser-mcp/alex-chen",
    requestId: "req-dm-private-3",
  });
  assert.equal(native.prompts.length, 3);
  const dmCall = native.prompts[2];
  assert.equal(dmCall.params.trust_tier, "private");
  assert.equal(
    dmCall.params.browser_mcp_url,
    "http://127.0.0.1:3220/internal/actor-browser-mcp/alex-chen",
  );
  assert.equal(dmCall.options.actorId, "alex-chen");
  assert.deepEqual(personalDocCalls, ["alex-chen"]);
  assert.match(dmCall.params.text, /PRIVATE_UPLOAD_SECRET_FOR_alex-chen/);

  // D. stripInternalPromptWrappers completely strips <group_speaker_context> from Work tab titles
  const wrapper = buildGroupSpeakerContextWrapper(
    {
      actorId: "alex-chen",
      name: "Alex Chen",
      role: "Senior Consultant",
      fleetRole: "member",
      allowedCapabilities: ["compliance_review"],
      isExternal: false,
    },
    "Advisory Team (-100999)",
    "shared",
  );
  assert.equal(
    stripInternalPromptWrappers(`${wrapper}\n\n[Speaker: Alex Chen]\nReview onboarding checklist`),
    "Review onboarding checklist",
  );
  // Truncated preview guard
  assert.equal(
    stripInternalPromptWrappers(`<group_speaker_context trust_tier="shared">\nGroup speaker: Alex Chen`),
    "",
  );
});

test("4. ensureActorNativeHome materializes host skills into both .fx/skills and .fx/workspace/skills", async () => {
  const baseHome = await fsp.mkdtemp(
    path.join("/tmp/opencode", "actor-skills-mirror-"),
  );
  try {
    const skillDir = path.join(baseHome, ".fx", "skills", "example-advisory");
    await fsp.mkdir(skillDir, { recursive: true });
    await fsp.writeFile(
      path.join(skillDir, "SKILL.md"),
      "# Example Advisory\n\nVerified canonical contract.\n",
      "utf8",
    );

    const provisioned = await ensureActorNativeHome({
      actorId: "alex-chen",
      baseHomeDir: baseHome,
    });

    const inFxSkills = path.join(
      provisioned.skillsDir,
      "example-advisory",
      "SKILL.md",
    );
    const inWorkspaceSkills = path.join(
      provisioned.workspaceDir,
      "skills",
      "example-advisory",
      "SKILL.md",
    );
    assert.equal(fs.existsSync(inFxSkills), true);
    assert.equal(fs.existsSync(inWorkspaceSkills), true);
    assert.equal(
      fs.readFileSync(inWorkspaceSkills, "utf8"),
      "# Example Advisory\n\nVerified canonical contract.\n",
    );
  } finally {
    fs.rmSync(baseHome, { recursive: true, force: true });
  }
});

test("5. Single-bubble turn_end with terminal-stripped final_output NEVER wipes streamed Markdown bold, bullets, or code", async () => {
  const native = new MockNativeClient();
  const sessions = new SessionService(native, { busyRetryDelayMs: 0 });
  sessions.setNativeCapabilities(native.capabilities);

  const streamedMarkdown = [
    "* **Defined CoS:** Required for workers applying from outside the country (`out-of-country`).",
    "* **Undefined CoS:** Required for workers switching inside the country.",
  ].join("\n");
  const strippedFinalOutput = [
    " Defined CoS: Required for workers applying from outside the country (out-of-country).",
    " Undefined CoS: Required for workers switching inside the country.",
  ].join("\n");

  const emittedSse = [];
  native.onPrompt = (client, _params, opts) => {
    client.emitNativeEvent(opts.id, { type: "session", id: "sess-single-bubble-md" }, "c1");
    client.emitNativeEvent(opts.id, { type: "assistant_started" }, "c2");
    client.emitNativeEvent(
      opts.id,
      { type: "text_delta", text: "* **Defined CoS:** Required for workers applying from outside the country (`out-of-country`).\n" },
      "c3",
    );
    client.emitNativeEvent(
      opts.id,
      { type: "text_delta", text: "* **Undefined CoS:** Required for workers switching inside the country." },
      "c4",
    );
    // Native result event omits final_source and carries terminal-stripped final_output
    client.emitNativeEvent(
      opts.id,
      {
        type: "result",
        data: {
          output: streamedMarkdown,
          final_output: strippedFinalOutput,
        },
      },
      "c5",
    );
    client.emitNativeEvent(opts.id, { type: "turn_end", exit_code: 0 }, "c6");
  };

  sessions.on("update", (turn, ev) => {
    const projected = sessions.envelope(turn, ev);
    if (projected) emittedSse.push(projected);
  });

  const turn = await sessions.prompt({
    text: "In 2 short bold-titled bullets, explain Defined vs Undefined CoS",
    requestId: "req-single-bubble-md-1",
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(turn.status, "completed");
  assert.equal(turn.text, streamedMarkdown);
  assert.match(turn.text, /\*\*Defined CoS:\*\*/);
  assert.match(turn.text, /\*\*Undefined CoS:\*\*/);
  assert.match(turn.text, /`out-of-country`/);

  const completeEvt = emittedSse.find((e) => e.type === "complete");
  assert.ok(completeEvt, "Expected complete SSE event");
  assert.equal(completeEvt.data.message.text, streamedMarkdown);

  // Direct helper edge checks:
  // 1) No streamed deltas, but raw output has Markdown matching stripped final_output -> keeps raw output Markdown
  assert.equal(
    selectResultMarkdownText({
      finalOutput: " Summary: Verified item.",
      output: "- **Summary:** Verified item.",
      streamedText: "",
    }),
    "- **Summary:** Verified item.",
  );
  // 2) Genuinely different authoritative final_output (not matching stale streamed text) -> prefers final_output
  assert.equal(
    selectResultMarkdownText({
      finalOutput: "Final corrected answer.",
      output: "Final corrected answer.",
      streamedText: "**Earlier draft.**",
    }),
    "Final corrected answer.",
  );
});

test("6. Employee origin CSP permits Telegram Web Mini App framing while Admin origin strictly enforces frame-ancestors none", async () => {
  const tmp = await fsp.mkdtemp(path.join("/tmp/opencode", "gw-csp-origins-"));
  const rawGet = (port, host, reqPath) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: "GET",
          path: reqPath,
          headers: { host, "x-forwarded-proto": "https" },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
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
      req.end();
    });

  let app;
  try {
    app = await createApplication({
      binary: "/nonexistent/fx",
      project: path.join(tmp, "project"),
      cacheRoot: path.join(tmp, "cache"),
      repoDir: path.join(tmp, "repos"),
      install: false,
      token: "secret-csp-token",
      publicOrigin: "https://workspace.example.test",
      env: {
        ...process.env,
        HOME: tmp,
        OMOS_ADMIN_HOST: "admin.workspace.example.test",
      },
      createClient: () => new MockNativeClient(),
    });
    const fakeBundle = {
      script: "",
      css: "",
      projection: { records: [] },
      sourceHash: "a".repeat(64),
      bundleHash: "b".repeat(64),
      workspace: "ws-csp",
    };
    app.artifacts.saved = fakeBundle;
    app.artifacts.current = fakeBundle;
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const { port } = app.server.address();

    const empRes = await rawGet(port, "workspace.example.test", "/");
    assert.equal(empRes.status, 200);
    assert.match(
      String(empRes.headers["content-security-policy"] || ""),
      /frame-ancestors 'self' https:\/\/web\.telegram\.org/,
    );
    assert.equal(empRes.headers["x-frame-options"], undefined);

    const empWelcome = await rawGet(port, "workspace.example.test", "/welcome");
    assert.equal(empWelcome.status, 200);
    assert.match(
      String(empWelcome.headers["content-security-policy"] || ""),
      /frame-ancestors 'self' https:\/\/web\.telegram\.org/,
    );

    const adminRes = await rawGet(port, "admin.workspace.example.test", "/");
    assert.equal(adminRes.status, 200);
    assert.match(
      String(adminRes.headers["content-security-policy"] || ""),
      /frame-ancestors 'none'/,
    );
    assert.doesNotMatch(
      String(adminRes.headers["content-security-policy"] || ""),
      /web\.telegram\.org/,
    );
    assert.equal(adminRes.headers["x-frame-options"], "DENY");
  } finally {
    if (app) await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("7. Cancelled or interrupted branch turns are recorded as interrupted and never falsely marked completed", async () => {
  const tmp = await fsp.mkdtemp(path.join("/tmp/opencode", "gw-interrupted-branch-"));
  try {
    const native = new MockNativeClient();
    const repos = new ThreadRepoStore({ repoDir: path.join(tmp, "thread-repos") });
    const sessions = new SessionService(native, {
      workspace: tmp,
      repos,
      busyRetryDelayMs: 0,
    });
    sessions.setNativeCapabilities(native.capabilities);

    // Simulate a branch turn that runs 1 tool step, gets cancelled, and finishes with empty text + exit_code 0
    let capturedOpts = null;
    native.onPrompt = (client, _params, opts) => {
      capturedOpts = { client, opts };
      client.emitNativeEvent(opts.id, { type: "session", id: "sess-cancel-branch-1" }, "c1");
      client.emitNativeEvent(opts.id, { type: "tool_start", call_id: "t1", name: "read_file" }, "c2");
      client.emitNativeEvent(opts.id, { type: "tool_end", call_id: "t1", outcome: { kind: "completed" } }, "c3");
    };

    const turn = await sessions.prompt({
      text: "Draft an immigration advisory memorandum",
      repoId: "dm:cancel-test",
      branch: "stream/visa-memo",
      branchTitle: "Visa Memo",
      requestId: "req-cancel-branch-1",
    });
    await new Promise((r) => setTimeout(r, 30));

    // User cancels mid-turn
    await sessions.cancel(turn.session, turn.owner, turn.id);
    // Native emits turn_end with exit_code 0 and no assistant text
    capturedOpts.client.emitNativeEvent(capturedOpts.opts.id, { type: "turn_end", exit_code: 0 }, "c4");
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(turn.status, "failed");
    const repo = repos.load("dm:cancel-test");
    const branch = repo.branches["stream/visa-memo"];
    assert.ok(branch, "Expected branch record");
    assert.equal(branch.status, "interrupted");
    assert.notEqual(branch.status, "completed");
    assert.doesNotMatch(String(branch.summary || ""), /Completed request/);
    assert.doesNotMatch(String(branch.lastAssistantMessage || ""), /Completed request/);

    const preamble = repos.buildMainStatusPreamble("dm:cancel-test", { force: true });
    assert.match(preamble, /stream\/visa-memo \[interrupted\]/);
    assert.doesNotMatch(preamble, /stream\/visa-memo \[completed\]/);
    assert.doesNotMatch(preamble, /Completed request \(1 tool step\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
