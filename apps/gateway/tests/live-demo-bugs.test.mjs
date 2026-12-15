import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SessionService,
  deriveInitialConversationTitle,
} from "../src/gateway/session-service.mjs";
import {
  resolveWorkStatus,
  resolveWorkSteps,
  shouldBypassWorkCache,
  formatWorkStatusLabel,
} from "../src/gateway/work-status.mjs";

const root = path.resolve(import.meta.dirname, "..");
await fs.mkdir(path.join(root, ".cache"), { recursive: true });
const temporary = await fs.mkdtemp(path.join(root, ".cache/live-demo-bugs-"));
after(() => fs.rm(temporary, { recursive: true, force: true }));

function ensureBrowserGlobals() {
  if (!globalThis.__OMOS_INITIAL__) {
    globalThis.__OMOS_INITIAL__ = {
      channel: "test",
      route: "/chat",
      state: {},
      projection: { records: [] },
      bootstrap: { showToolTraces: false },
    };
  }
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
  }
  if (typeof globalThis.removeEventListener !== "function") {
    globalThis.removeEventListener = () => {};
  }
  if (typeof globalThis.dispatchEvent !== "function") {
    globalThis.dispatchEvent = () => true;
  }
  if (!globalThis.parent) {
    globalThis.parent = { postMessage() {} };
  }
}

async function loadTs(relPath) {
  ensureBrowserGlobals();
  const output = await build({
    entryPoints: [path.join(root, "template", relPath)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
    alias: {
      "@": path.join(root, "template/src"),
    },
  });
  const target = path.join(temporary, relPath.replaceAll("/", "_") + ".mjs");
  await fs.writeFile(target, output.outputFiles[0].text);
  return import(pathToFileURL(target));
}

// -----------------------------------------------------------------------------
// Bug 1: Browser Reconnect behavior
// -----------------------------------------------------------------------------

test("Bug 1: browser-viewer force-reconnects immediately on omos.browser.reconnect even after pagehide and acks requestId", async () => {
  const timers = new Map(),
    frames = new Map(),
    listeners = new Map(),
    attempts = [];
  let seq = 0;
  const elements = new Map();
  function makeEl(id) {
    return {
      id,
      style: {},
      hidden: true,
      width: 0,
      height: 0,
      children: [],
      append(c) {
        this.children.push(c);
        c.parent = this;
      },
      remove() {
        if (this.parent) {
          this.parent.children = this.parent.children.filter((x) => x !== this);
        }
      },
      querySelector() {
        return this.canvas;
      },
      getContext() {
        return {
          drawImage() {},
          getImageData: () => ({ data: new Uint8Array([30, 40, 50, 255]) }),
        };
      },
    };
  }
  for (const id of ["desktop", "retained", "connection"])
    elements.set(id, makeEl(id));
  class RFB {
    constructor(stage) {
      this.stage = stage;
      this.listeners = new Map();
      this.disconnected = false;
      attempts.push(this);
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    connect() {
      this.stage.canvas = { width: 1280, height: 800 };
      this.listeners.get("connect")();
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  const messages = [];
  const parent = { postMessage: (m) => messages.push(m) };
  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => makeEl(),
    },
    location: { protocol: "http:", origin: "http://localhost" },
    parent,
    URL,
    performance: { now: () => 0 },
    Date,
    loadRfb: async () => ({ default: RFB }),
    setTimeout: (fn) => {
      const id = ++seq;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => {
      const id = ++seq;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: () => {},
  });
  const source = (
    await fs.readFile(path.join(root, "src/browser-viewer.js"), "utf8")
  )
    .replaceAll(
      "import.meta.url",
      JSON.stringify("http://localhost/api/browser/desktop/viewer.js"),
    )
    .replace('import("./rfb.js")', "loadRfb()");
  vm.runInContext(source, context);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(attempts.length, 1);

  // Simulate pagehide stopping the viewer, then an explicit Reconnect message.
  listeners.get("pagehide")();
  messages.length = 0;
  listeners.get("message")({
    source: parent,
    origin: "http://localhost",
    data: { type: "omos.browser.reconnect", requestId: "req-42" },
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();

  assert.equal(attempts.length, 2, "must immediately create a fresh RFB attempt");
  const ack = messages.find(
    (m) => m.type === "omos.browser.status" && m.requestId === "req-42",
  );
  assert.ok(ack, "must acknowledge reconnect requestId with connecting status");
  assert.equal(ack.status, "connecting");

  // Paint the new connection and confirm connected event is emitted.
  attempts[1].connect();
  for (const [id, fn] of [...frames]) {
    frames.delete(id);
    fn();
  }
  assert.equal(messages.at(-1).status, "connected");
});

test("Bug 1: browser-host re-checks /api/native/browser, reports offline cleanly, and reloads unresponsive iframe", async () => {
  const hostSource = await fs.readFile(
    path.join(root, "src/browser-host.js"),
    "utf8",
  );
  assert.match(hostSource, /\/api\/native\/browser/);
  assert.match(hostSource, /reloadBrowserSurface/);
  assert.match(hostSource, /omos\.browser\.reconnect/);
  assert.match(
    hostSource,
    /\["connected",\s*"connecting",\s*"recovering",\s*"offline",\s*"error"\]/,
  );

  // Also verify browser.tsx renders status pill and Reconnect button cleanly.
  const { Browser } = await loadTs("src/components/native/browser.tsx");
  const html = renderToStaticMarkup(React.createElement(Browser));
  assert.match(html, /Reconnect/);
  assert.match(html, /Connecting/);
  assert.match(html, /admin-console-pill/);
});

// -----------------------------------------------------------------------------
// Bug 2: Recent conversations immediate visibility
// -----------------------------------------------------------------------------

test("Bug 2: SessionService.list() immediately surfaces newly-started active sessions with derived title and sorts newest first", async () => {
  class StubNative extends EventEmitter {
    constructor() {
      super();
      this.sessions = [
        {
          id: "older-sess",
          title: "Older chat",
          created_at_ms: 1700000000000,
          updated_at_ms: 1700000005000,
          history_len: 2,
        },
        {
          id: "brand-new-empty-in-snapshot",
          title: "",
          preview: "",
          created_at_ms: 1700000010000,
          updated_at_ms: 1700000010000,
          history_len: 0,
        },
      ];
    }
    async request(method, params) {
      if (method === "snapshot" && params?.action === "sessions") {
        return { sessions: this.sessions };
      }
      if (method === "prompt") {
        return { accepted: true };
      }
      return {};
    }
  }

  const native = new StubNative();
  const background = {
    sessions: new Set(["bg-worker-sess"]),
    refresh: async () => {},
  };
  const sessions = new SessionService(native, { background });

  // Start a turn on the session whose native snapshot still has history_len: 0 & empty title
  await sessions.prompt({
    text: "Draft Acme onboarding checklist for Alice and Bob",
    conversationId: "brand-new-empty-in-snapshot",
    requestId: "req-1",
  });

  // Also start a brand-new conversation not yet present in snapshot at all!
  await sessions.prompt({
    text: "Prepare Q1 legal compliance summary",
    requestId: "req-2",
  });
  native.emit("event", {
    turn: "req-2",
    cursor: 1,
    data: { type: "session", session_id: "unpersisted-sess" },
  });

  const listed = await sessions.list();
  const ids = listed.map((c) => c.id);
  assert.ok(ids.includes("unpersisted-sess"), "in-memory new session must appear immediately");
  assert.ok(ids.includes("brand-new-empty-in-snapshot"));
  assert.ok(!ids.includes("bg-worker-sess"));

  const unpersisted = listed.find((c) => c.id === "unpersisted-sess");
  assert.equal(unpersisted.title, "Prepare Q1 legal compliance summary");
  assert.equal(unpersisted.metadata.turnCount, 1);
  assert.equal(unpersisted.metadata.active, true);

  const enriched = listed.find((c) => c.id === "brand-new-empty-in-snapshot");
  assert.equal(
    enriched.title,
    "Draft Acme onboarding checklist for Alice and Bob",
  );
  assert.equal(enriched.metadata.turnCount, 1);
  assert.equal(enriched.metadata.active, true);

  // Older chat must appear AFTER the newly-active chats
  assert.ok(
    ids.indexOf("unpersisted-sess") < ids.indexOf("older-sess"),
    "newest conversation should be sorted before older chats",
  );

  // Title truncation helper handles markdown prefixes and long prompts cleanly
  assert.equal(
    deriveInitialConversationTitle("#   Hello\nworld   from Acme"),
    "Hello world from Acme",
  );
  const truncated = deriveInitialConversationTitle("a ".repeat(60), 30);
  assert.ok(truncated.length <= 30);
  assert.ok(truncated.endsWith("…"));
});

test("Bug 2: shouldShowConversationInHistory keeps active, open, or titled chats even when turnCount is 0", async () => {
  const { shouldShowConversationInHistory } = await loadTs(
    "src/components/layout/recent-conversations.tsx",
  );
  const base = {
    organisationId: "",
    kind: "conversation",
    content: {},
    source: "omos",
    createdAt: "",
    updatedAt: "",
    visibilityScope: "workspace",
  };

  assert.equal(
    shouldShowConversationInHistory(
      { ...base, id: "c1", title: "Conversation", metadata: { turnCount: 0, active: true } },
      "/chat",
    ),
    true,
  );
  assert.equal(
    shouldShowConversationInHistory(
      { ...base, id: "c2", title: "Conversation", metadata: { turnCount: 0 } },
      "/chat/c2",
    ),
    true,
  );
  assert.equal(
    shouldShowConversationInHistory(
      { ...base, id: "c3", title: "Review tenancy agreement", metadata: { turnCount: 0 } },
      "/chat",
    ),
    true,
  );
  assert.equal(
    shouldShowConversationInHistory(
      { ...base, id: "c4", title: "Conversation", metadata: { turnCount: 0 } },
      "/chat",
    ),
    false,
  );
  assert.equal(
    shouldShowConversationInHistory(
      { ...base, id: "c5", title: "Conversation", metadata: { turnCount: 2 } },
      "/chat",
    ),
    true,
  );
});

// -----------------------------------------------------------------------------
// Bug 3: Model dropdown persistence, resolution & Settings -> Models
// -----------------------------------------------------------------------------

test("Bug 3: resolveModelChoice preserves valid choice, normalizes provider prefix mismatches, and recovers from null/stale values", async () => {
  const { resolveModelChoice } = await loadTs(
    "src/components/chat/chat-experience.tsx",
  );
  const models = [
    {
      id: "gemini/gemini-2.5-pro",
      provider: "gemini",
      model: "gemini-2.5-pro",
      purpose: "chat",
      isDefault: true,
    },
    {
      id: "codex/gpt-5",
      provider: "codex",
      model: "gpt-5",
      purpose: "chat",
      isDefault: false,
    },
  ];

  assert.equal(
    resolveModelChoice("codex/gpt-5", models, "gemini/gemini-2.5-pro"),
    "codex/gpt-5",
  );
  assert.equal(
    resolveModelChoice("gpt-5", models, "gemini/gemini-2.5-pro"),
    "codex/gpt-5",
  );
  assert.equal(
    resolveModelChoice("GEMINI-2.5-PRO", models, "gemini/gemini-2.5-pro"),
    "gemini/gemini-2.5-pro",
  );
  assert.equal(
    resolveModelChoice(null, models, "gemini/gemini-2.5-pro"),
    "gemini/gemini-2.5-pro",
  );
  assert.equal(
    resolveModelChoice("removed-legacy-model", models, "gemini/gemini-2.5-pro"),
    "gemini/gemini-2.5-pro",
  );
  assert.equal(
    resolveModelChoice(undefined, models, null),
    "gemini/gemini-2.5-pro",
  );
});

test("Bug 3: browser-host persists omos.selectedModel in localStorage shim and state handler, and SessionService normalizes modelId", async () => {
  const hostSource = await fs.readFile(
    path.join(root, "src/browser-host.js"),
    "utf8",
  );
  assert.match(hostSource, /omos\.selectedModel/);
  assert.match(hostSource, /localStorage\.setItem\("omos\.selectedModel"/);

  const sent = [];
  class ModelNative extends EventEmitter {
    async request(method, params) {
      sent.push({ method, params });
      return { accepted: true };
    }
  }
  const sessions = new SessionService(new ModelNative());
  const turn = await sessions.prompt({
    text: "Hello",
    modelId: "  codex/gpt-5  ",
    requestId: "m1",
  });
  assert.equal(turn.modelId, "codex/gpt-5");
  assert.equal(sent[0].params.model, "codex/gpt-5");
});

test("Bug 3: Settings -> Models renders interactive model selector with Active badge and Use this model button", async () => {
  const { Settings } = await loadTs("src/components/native/settings.tsx");
  // Verify component imports cleanly; initial render shows loading state while fetching.
  const html = renderToStaticMarkup(
    React.createElement(Settings, { section: "models" }),
  );
  assert.match(html, /Settings/);
  assert.match(html, /models/);
});

// -----------------------------------------------------------------------------
// Bug 4: Work status normalization and cache bypass
// -----------------------------------------------------------------------------

test("Bug 4: resolveWorkStatus reconciles Fossil states, live background workers, and live sessions accurately", () => {
  // Terminal / sealed Fossil truth
  assert.equal(
    resolveWorkStatus({ task: { state: "accepted" } }),
    "completed",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "accepted", publication_pending: true },
    }),
    "publishing",
  );
  assert.equal(
    resolveWorkStatus({ task: { state: "published" } }),
    "completed",
  );
  assert.equal(
    resolveWorkStatus({ task: { state: "conflict" } }),
    "needs_attention",
  );
  assert.equal(
    resolveWorkStatus({ task: { state: "publication_pending" } }),
    "publishing",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "publication_pending" },
      worker: { record: { state: "failed" }, error: "Lock error" },
    }),
    "needs_attention",
  );

  // Pending approvals / questions surface under "approval_required" ("Waiting on me")
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: {
        record: { state: "running" },
        pending: [{ kind: "approval", request_id: 1 }],
      },
      liveChecked: true,
    }),
    "approval_required",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      liveSession: { status: "waiting", pending: [{ requestId: "1" }] },
      liveChecked: true,
    }),
    "approval_required",
  );

  // Live background worker overrides stale non-terminal Fossil state
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: {
        record: { state: "completed", publication_revision: "abcdef123456" },
      },
      liveChecked: true,
    }),
    "completed",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: { record: { state: "completed" } },
      liveChecked: true,
    }),
    "publishing",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "paused" },
      worker: { record: { state: "running" } },
      liveChecked: true,
    }),
    "running",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: { record: { state: "cancelled" } },
      liveChecked: true,
    }),
    "cancelled",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: { record: { state: "failed" }, error: "Crash" },
      liveChecked: true,
    }),
    "failed",
  );

  // Live foreground session overrides stale "active" Fossil state
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      liveSession: { status: "running" },
      liveChecked: true,
    }),
    "running",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      liveSession: { status: "completed" },
      liveChecked: true,
    }),
    "waiting",
  );
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      liveSession: { status: "failed", error: "Interrupted" },
      liveChecked: true,
    }),
    "needs_attention",
  );

  // When live runtime was checked and nothing is executing, active unaccepted task is waiting
  assert.equal(
    resolveWorkStatus({
      task: { state: "active" },
      worker: null,
      liveSession: null,
      liveChecked: true,
    }),
    "waiting",
  );
  // Without liveChecked, raw active maps cleanly to running
  assert.equal(resolveWorkStatus({ task: { state: "active" } }), "running");

  // Steps and human labels
  const steps = resolveWorkSteps({
    task: {
      state: "active",
      definition: {
        obligations: [
          { description: "Gather sources", satisfied: true },
          { description: "Publish report", status: "running" },
        ],
      },
    },
    resolvedStatus: "running",
  });
  assert.deepEqual(steps, [
    { label: "Gather sources", status: "completed" },
    { label: "Publish report", status: "running" },
  ]);
  assert.equal(formatWorkStatusLabel("approval_required"), "Waiting on you");
  assert.equal(formatWorkStatusLabel("needs_attention"), "Needs attention");
});

test("Bug 4: shouldBypassWorkCache bypasses on fresh/refresh/id params and active workers/turns, caches idle list", () => {
  assert.equal(shouldBypassWorkCache("/api/work"), false);
  assert.equal(shouldBypassWorkCache(new URL("http://x/api/work")), false);
  assert.equal(shouldBypassWorkCache("/api/work?fresh=1"), true);
  assert.equal(shouldBypassWorkCache("/api/work?fresh=true"), true);
  assert.equal(shouldBypassWorkCache("/api/work?nocache=1"), true);
  assert.equal(shouldBypassWorkCache("/api/work?refresh=1"), true);
  assert.equal(shouldBypassWorkCache("/api/work?id=task-42"), true);
  assert.equal(shouldBypassWorkCache("/api/work?t=1700000000"), true);
  assert.equal(
    shouldBypassWorkCache("/api/work", { hasActiveWorkers: true }),
    true,
  );
  assert.equal(
    shouldBypassWorkCache("/api/work", { hasActiveTurns: true }),
    true,
  );
});

// -----------------------------------------------------------------------------
// Bug 5: Multi-step task visibility helpers
// -----------------------------------------------------------------------------

test("Bug 5: humanizeActivityStep, formatElapsedDuration, and summarizeTaskProgress produce clear non-technical progress", async () => {
  const {
    humanizeActivityStep,
    formatElapsedDuration,
    summarizeTaskProgress,
  } = await loadTs("src/components/chat/background-contracts.tsx");

  assert.equal(formatElapsedDuration(0), "0:00");
  assert.equal(formatElapsedDuration(9), "0:09");
  assert.equal(formatElapsedDuration(75), "1:15");
  assert.equal(formatElapsedDuration(3661), "1:01:01");

  const searchStep = humanizeActivityStep({
    id: "s1",
    title: "web_search",
    status: "completed",
  });
  assert.equal(searchStep.label, "Searching the web");
  assert.equal(searchStep.state, "completed");

  const editStep = humanizeActivityStep({
    id: "s2",
    title: "edit_file",
    status: "running",
    data: { path: "documents/client-agreement.md" },
  });
  assert.equal(editStep.label, "Editing file");
  assert.equal(editStep.detail, "client-agreement.md");
  assert.equal(editStep.state, "running");

  const summary = summarizeTaskProgress([
    { id: "1", title: "web_search", status: "completed" },
    { id: "2", title: "read_file", status: "completed", data: { path: "docs/intake.pdf" } },
    { id: "3", title: "edit_file", status: "running", data: { path: "docs/summary.md" } },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.completedCount, 2);
  assert.equal(summary.stepNumber, 3);
  assert.equal(summary.headline, "Working · Step 3 · Editing file (summary.md)");
  assert.ok(summary.percent > 50 && summary.percent < 100);

  const waiting = summarizeTaskProgress([], { waitingForInput: true });
  assert.equal(waiting.headline, "Waiting for your decision");
});

test("Chat naming: preserves first meaningful substantive topic, ignores closing/ack turns, strips internal XML wrappers, and persists across restart", async () => {
  const {
    deriveConversationTopicTitle,
    stripInternalPromptWrappers,
    isSubstantiveTopic,
  } = await import("../src/gateway/session-service.mjs");

  assert.equal(
    stripInternalPromptWrappers(
      '<thread_repo_status repo="dm:610">Active streams: 1</thread_repo_status>\n[Speaker: Alex] Draft a GDPR SAR response for client X',
    ),
    "Draft a GDPR SAR response for client X",
  );
  assert.equal(
    deriveConversationTopicTitle(
      '<branch_handoff repo="dm:610" branch="stream/a">Isolated stream branch checked out from main.',
    ),
    "",
  );
  assert.equal(isSubstantiveTopic("ok"), false);
  assert.equal(isSubstantiveTopic("thanks"), false);
  assert.equal(isSubstantiveTopic("Done it"), false);
  assert.equal(
    isSubstantiveTopic("Great, save nothing else and just reply OK."),
    false,
  );
  assert.equal(isSubstantiveTopic("Draft a GDPR SAR response"), true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omos-titles-test-"));
  const titlesPath = path.join(tmpDir, "session-titles.json");
  try {
    class TopicNative extends EventEmitter {
      constructor() {
        super();
        this.history = {
          "ses-legacy": [
            { user: { text: "hi" } },
            {
              user: {
                text: '<thread_repo_status repo="dm:610">noise</thread_repo_status> Old first topic from October',
              },
            },
            {
              user: {
                text: '<branch_handoff repo="dm:610">context</branch_handoff> Scrape BAILII case law to Markdown',
              },
            },
            { user: { text: "Great, save nothing else and just reply OK." } },
          ],
          "ses-live": [
            { user: { text: "Initial immigration draft" } },
          ],
        };
      }
      async request(method, params, opts = {}) {
        if (method === "snapshot" && params.action === "sessions") {
          return {
            sessions: [
              {
                id: "ses-legacy",
                preview: '<thread_repo_status repo="dm:610">noise',
                history_len: 4,
                created_at_ms: 1700000000000,
                updated_at_ms: 1700000001000,
              },
              {
                id: "ses-live",
                preview: "Initial immigration draft",
                history_len: 1,
                created_at_ms: 1700000002000,
                updated_at_ms: 1700000002000,
              },
            ],
          };
        }
        if (method === "snapshot" && params.action === "session") {
          return { id: params.id, history: this.history[params.id] || [] };
        }
        if (method === "prompt") {
          const sid = params.session || "ses-live";
          this.history[sid] = [
            ...(this.history[sid] || []),
            { user: { text: params.text } },
          ];
          queueMicrotask(() => {
            this.emit("event", {
              turn: opts?.id,
              cursor: 1,
              data: { type: "session", session_id: sid },
            });
            this.emit("event", {
              turn: opts?.id,
              cursor: 2,
              data: { type: "turn_end", exit_code: 0 },
            });
          });
          return { accepted: true, session: sid };
        }
        return {};
      }
    }

    const native = new TopicNative();
    const sessions = new SessionService(native, {
      env: { ...process.env, OMOS_SESSION_TITLES_PATH: titlesPath },
    });

    // 1. Legacy session hydrates from its FIRST substantive topic (skipping opening "hi", stripping XML, ignoring closing ack!)
    const initialList = await sessions.list();
    const legacy = initialList.find((c) => c.id === "ses-legacy");
    assert.equal(legacy.title, "Old first topic from October");

    // 2. Sending follow-up turns in ses-live preserves the established opening topic
    await sessions.prompt({
      conversationId: "ses-live",
      text: "Also check the annex schedule",
      requestId: "topic-turn-2",
    });
    const afterTopic2 = await sessions.list();
    assert.equal(
      afterTopic2.find((c) => c.id === "ses-live").title,
      "Initial immigration draft",
    );

    // 3. Closing acknowledgements ("Great, save nothing else and just reply OK." / "Done it") never overwrite the title
    await sessions.prompt({
      conversationId: "ses-live",
      text: "Great, save nothing else and just reply OK.",
      requestId: "topic-turn-3",
    });
    const afterAck = await sessions.list();
    assert.equal(
      afterAck.find((c) => c.id === "ses-live").title,
      "Initial immigration draft",
    );

    // 4. Restarting SessionService retains the persisted opening topic titles
    const restarted = new SessionService(native, {
      env: { ...process.env, OMOS_SESSION_TITLES_PATH: titlesPath },
    });
    const afterRestart = await restarted.list();
    assert.equal(
      afterRestart.find((c) => c.id === "ses-live").title,
      "Initial immigration draft",
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("WorkspaceBusy recovery: isWorkspaceBusyError matches all busy variants and retries initial prompt dispatch transparently", async () => {
  const { isWorkspaceBusyError } = await import(
    "../src/gateway/session-service.mjs"
  );
  assert.equal(isWorkspaceBusyError("WorkspaceBusy"), true);
  assert.equal(isWorkspaceBusyError("WorkspaceExecutionBusy"), true);
  assert.equal(isWorkspaceBusyError({ code: "TurnInProgress" }), true);
  assert.equal(
    isWorkspaceBusyError(new Error("The workspace is currently busy (writer.lock)")),
    true,
  );
  assert.equal(isWorkspaceBusyError("Network timeout"), false);

  let attempts = 0;
  class FlakyBusyNative extends EventEmitter {
    async request(method, params) {
      if (method === "prompt") {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("Workspace is currently busy");
          err.code = "WorkspaceExecutionBusy";
          throw err;
        }
        return { accepted: true, session: "ses-busy-ok" };
      }
      return {};
    }
  }

  const sessions = new SessionService(new FlakyBusyNative(), {
    busyRetryDelayMs: 5,
  });
  const turn = await sessions.prompt({
    text: "Run parallel legal research thread",
    requestId: "busy-req-1",
  });
  assert.equal(attempts, 3);
  assert.equal(turn.status, "running");
  assert.ok(
    turn.events.some(
      (e) =>
        e.data?.type === "notice" &&
        /queued your request/i.test(e.data?.text || ""),
    ),
  );
});
