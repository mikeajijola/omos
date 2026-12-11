import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  SessionService,
  buildGroupSpeakerContextWrapper,
  stripInternalPromptWrappers,
} from "../src/gateway/session-service.mjs";
import { createGateway } from "../src/gateway/index.mjs";
import { ensureActorNativeHome } from "../src/gateway/actor-workspace.mjs";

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
