import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SessionService } from "../src/gateway/session-service.mjs";
class Native extends EventEmitter {
  calls = [];
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === "session.events")
      return {
        events: [
          {
            turn: "old",
            cursor: 1,
            data: { type: "session", session_id: "session-one" },
          },
          {
            turn: "old",
            cursor: 2,
            data: { type: "text_delta", text: "Retained answer" },
          },
        ],
        next_offset: 128,
        active: false,
      };
    return {};
  }
}
test("reconnect replays retained public output and reports interrupted work without prompting", async () => {
  const native = new Native(),
    sessions = new SessionService(native);
  const turn = await sessions.restoreTurn("session-one");
  assert.equal(turn.text, "Retained answer");
  assert.equal(turn.status, "failed");
  assert.match(turn.error, /retained/);
  assert.deepEqual(
    native.calls.map((c) => c.method),
    ["session.events"],
  );
});
test("a full history page followed by an empty terminal page clears stale running state", async () => {
  const native = new Native();
  native.request = async (_method, { offset }) =>
    offset === 0
      ? {
          events: Array.from({ length: 32 }, (_, i) => ({
            turn: "interrupted",
            cursor: i + 1,
            data:
              i === 0
                ? { type: "session", session_id: "long-history" }
                : { type: "notice", text: "Retained tool output" },
          })),
          next_offset: 32,
          active: false,
        }
      : { events: [], next_offset: 32, active: false };
  const sessions = new SessionService(native);
  const turn = await sessions.restoreTurn("long-history");
  assert.equal(turn.status, "failed");
  assert.match(turn.error, /interrupted/);
  assert.deepEqual(turn.pending, []);
});
test("concurrent chat restoration waits for the same complete history", async () => {
  const native = new Native();
  let finishPage, pageStarted;
  const started = new Promise((resolve) => {
    pageStarted = resolve;
  });
  native.request = async (_method, { offset }) => {
    if (offset === 0)
      return {
        events: Array.from({ length: 32 }, (_, i) => ({
          turn: "restoring",
          cursor: i + 1,
          data:
            i === 0
              ? { type: "session", session_id: "shared-history" }
              : { type: "notice", text: "history" },
        })),
        next_offset: 32,
        active: false,
      };
    pageStarted();
    return new Promise((resolve) => {
      finishPage = resolve;
    });
  };
  const sessions = new SessionService(native);
  const first = sessions.restoreTurn("shared-history");
  await started;
  const second = sessions.restoreTurn("shared-history");
  let returnedEarly = false;
  second.then(() => {
    returnedEarly = true;
  });
  await Promise.resolve();
  assert.equal(returnedEarly, false);
  finishPage({ events: [], next_offset: 32, active: false });
  const results = await Promise.all([first, second]);
  assert.equal(results[0], results[1]);
  assert.equal(results[1].status, "failed");
});
test("native exit failures and exact question batches cannot become successful completion", async () => {
  const native = new Native(),
    sessions = new SessionService(native);
  let cursor = 0;
  const emit = (data) =>
    native.emit("event", { turn: "one", cursor: ++cursor, data });
  emit({ type: "session", session_id: "session-one" });
  emit({
    type: "input_required",
    kind: "question",
    request_id: 4,
    questions: [
      { question: "First?", options: [{ label: "A" }] },
      { question: "Second?", options: [{ label: "B" }] },
    ],
  });
  await sessions.answer("session-one", "4:0", "0");
  assert.equal(native.calls.length, 0);
  await sessions.answer("session-one", "4:1", "0");
  assert.deepEqual(native.calls[0], {
    method: "input",
    params: { turn: "one", request_id: 4, answers: ["A", "B"] },
  });
  await assert.rejects(
    sessions.answer("session-one", "4:1", "0"),
    /no longer active/,
  );
  emit({ type: "turn_end", exit_code: 1 });
  assert.equal(sessions.bySession.get("session-one").status, "failed");
});

test("losing the native process closes live delivery without replaying work or inventing native evidence", () => {
  const native = new Native(),
    sessions = new SessionService(native);
  native.emit("event", {
    turn: "one",
    cursor: 1,
    data: { type: "session", session_id: "session-one" },
  });
  const turn = sessions.turns.get("one");
  let ended = false;
  sessions.on("update", (_turn, event) => {
    if (event.data.type === "turn_end") ended = true;
  });
  native.emit("offline", Error("Disconnected"));
  assert.equal(turn.status, "failed");
  assert.match(turn.error, /retained/);
  assert.ok(ended);
  assert.equal(turn.events.length, 1);
  assert.deepEqual(native.calls, []);
});

test("public activity retains targets, exact outcomes and useful status across blank notices", () => {
  const native = new Native(),
    sessions = new SessionService(native);
  let cursor = 0;
  const emit = (data) => {
    const event = { turn: "progress", cursor: ++cursor, data };
    native.emit("event", event);
    return sessions.envelope(sessions.turns.get("progress"), event);
  };
  emit({ type: "session", session_id: "session-progress" });
  const started = emit({
    type: "tool_start",
    call_id: "write",
    name: "fossil_workspace",
    path: "ui/src/ui.json",
    action: "write",
  });
  assert.equal(started.data.data.path, "ui/src/ui.json");
  assert.equal(emit({ type: "notice", text: "\n" }), null);
  assert.equal(
    emit({ type: "notice", text: "Updating navigation\n" }).data.label,
    "Updating navigation",
  );
  const denied = emit({
    type: "tool_end",
    call_id: "write",
    outcome: { kind: "denied", summary: "Review unavailable" },
  });
  assert.equal(denied.data.status, "denied");
  assert.equal(denied.data.data.summary, "Review unavailable");
});

test("saved tool batches preserve individual names, targets and failures after a reload", async () => {
  const native = new Native(),
    sessions = new SessionService(native);
  native.request = async () => ({
    created_at_ms: 0,
    updated_at_ms: 0,
    history: [
      {
        assistant: "",
        execution: {
          tool_steps: [
            {
              tool_calls: [
                {
                  id: "read",
                  name: "fossil_workspace",
                  arguments_json: JSON.stringify({
                    action: "read",
                    path: "ui/src/ui.json",
                    content: "not public",
                  }),
                },
                { id: "write", name: "write_file", arguments_json: "{}" },
              ],
              tool_results: [
                { tool_call_id: "read", status: "success" },
                { tool_call_id: "write", status: "failure" },
              ],
            },
          ],
        },
      },
    ],
  });
  const { messages } = await sessions.read("retained");
  assert.equal(messages[0].components.length, 2);
  assert.equal(messages[0].components[0].title, "fossil_workspace");
  assert.deepEqual(messages[0].components[0].data, {
    path: "ui/src/ui.json",
    action: "read",
  });
  assert.equal(messages[0].components[1].status, "failed");
});
test("a hot-load snapshot retains the active user request without replaying it", async () => {
  const native = new Native(),
    sessions = new SessionService(native);
  await sessions.prompt({
    text: "Change the sidebar",
    conversationId: "active",
    requestId: "message-one",
  });
  const { messages } = await sessions.read("active");
  assert.equal(messages.at(-1).text, "Change the sidebar");
  assert.equal(native.calls.filter((c) => c.method === "prompt").length, 1);
});

test("worker runtime sessions do not become duplicate recent conversations", async () => {
  const native = new Native();
  native.request = async () => ({
    sessions: [
      { id: "main", created_at_ms: 1, updated_at_ms: 2 },
      { id: "worker", created_at_ms: 1, updated_at_ms: 2 },
    ],
  });
  const background = {
    sessions: new Set(),
    refresh: async () => background.sessions.add("worker"),
  };
  const sessions = new SessionService(native, { background });
  assert.deepEqual(
    (await sessions.list()).map((session) => session.id),
    ["main"],
  );
});
