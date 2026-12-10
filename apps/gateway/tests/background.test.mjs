import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BackgroundService } from "../src/gateway/background-service.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";

class Native extends EventEmitter {
  calls = [];
  generation = 1;
  state = "running";
  events = [
    { type: "session", session_id: "private-worker" },
    { type: "assistant_started" },
    { type: "text_delta", text: "Working on the original contract" },
    { type: "turn_end", exit_code: 0 },
  ];
  async request(method, params) {
    this.calls.push({ method, params });
    const record = {
      task: "a".repeat(64),
      generation: this.generation,
      state: this.state,
    };
    if (params.action === "list")
      return {
        workers: [{ record, session: "main-session" }],
        next_offset: null,
      };
    if (params.action === "events")
      return {
        events: this.events.slice(params.offset).map((data, index) => ({
          turn: `worker-${this.generation}`,
          cursor: params.offset + index + 1,
          data,
        })),
        next_offset: this.events.length,
        active: this.state === "running",
      };
    return { accepted: true, operation: params.operation };
  }
}

test("worker delivery leaves the main chat session and completion status independent", async () => {
  const native = new Native(),
    sessions = new SessionService(native),
    workers = new BackgroundService(native);
  sessions.accept({
    turn: "foreground",
    cursor: 1,
    data: { type: "session", session_id: "main-session" },
  });
  sessions.accept({
    turn: "foreground",
    cursor: 2,
    data: { type: "turn_end", exit_code: 0 },
  });
  const [worker] = await workers.refresh();
  assert.equal(worker.record.state, "running");
  assert.equal(worker.session, "main-session");
  assert.equal(worker.text, "Working on the original contract");
  assert.equal(sessions.bySession.get("main-session").id, "foreground");
  assert.equal(sessions.bySession.has("private-worker"), false);
  assert.equal(sessions.turns.size, 1);
});

test("bounded cursor delivery does not replay a validation request and resets on a new invocation", async () => {
  const native = new Native(),
    workers = new BackgroundService(native);
  let validations = 0;
  native.events = [
    { type: "validate_ui", request_id: 3, revision: "b".repeat(64) },
  ];
  native.on("event", (event) => {
    assert.equal(event.background_task, "a".repeat(64));
    validations++;
  });
  await workers.refresh();
  await workers.refresh();
  assert.equal(validations, 1);
  native.generation = 2;
  await workers.refresh();
  assert.equal(validations, 2);
  assert.equal(
    native.calls.filter((call) => call.params.action === "events").at(-1).params
      .offset,
    0,
  );
});

test("controls use native generation fences and do not invent verification", async () => {
  const native = new Native(),
    workers = new BackgroundService(native);
  const command = {
    action: "cancel",
    task: "a".repeat(64),
    generation: 1,
    operation: "c".repeat(64),
  };
  assert.equal((await workers.request(command)).accepted, true);
  assert.deepEqual(native.calls.at(-1), {
    method: "background",
    params: command,
  });
  assert.equal(workers.workers.size, 0);
});

test("failed protected worker answers remain visible and never become completion", async () => {
  const native = new Native();
  native.events = [
    {
      type: "input_required",
      kind: "question",
      request_id: 7,
      questions: [
        {
          question: "Choose a format",
          options: [{ label: "Brief" }, { label: "Detailed" }],
        },
        { question: "Choose a title", options: [] },
      ],
    },
  ];
  const request = native.request.bind(native);
  native.request = async (method, params) =>
    params.action === "receipt"
      ? { applied: false, failure: "StaleInputRequest" }
      : request(method, params);
  const background = new BackgroundService(native);
  await background.refresh();
  const task = "a".repeat(64);
  assert.equal(background.pendingInputs()[0].requests.length, 2);
  await background.answer(task, 1, "7:0", "0");
  assert.equal(
    native.calls.filter((call) => call.params.action === "input").length,
    0,
  );
  await background.answer(task, 1, "7:1", undefined, "Report");
  assert.deepEqual(native.calls.at(-1).params.answers, ["Brief", "Report"]);
  await background.refresh();
  assert.equal(background.pendingInputs()[0].requests.length, 2);
  assert.equal(background.workers.get(task).error, "StaleInputRequest");
  assert.equal(background.workers.get(task).record.state, "running");
});

test("idle worker history is retrieved only when its conversation is visible", async () => {
  const native = new Native(),
    background = new BackgroundService(native);
  native.state = "completed";
  await background.refresh();
  assert.equal(
    native.calls.filter((call) => call.params.action === "events").length,
    0,
  );
  await background.refresh("main-session");
  assert.equal(
    native.calls.filter((call) => call.params.action === "events").length,
    1,
  );
});

test("retained failure events cannot replace a reconciled publication", async () => {
  const native = new Native(),
    background = new BackgroundService(native);
  native.state = "completed";
  native.events = [
    {
      type: "input_required",
      kind: "question",
      request_id: 7,
      questions: [{ question: "An expired question", options: [] }],
    },
    { type: "error", code: "UninspectedContractEvidence" },
    {
      type: "background_outcome",
      record: {
        task: "a".repeat(64),
        generation: 1,
        state: "waiting",
        reason: "An earlier review failed",
      },
    },
  ];
  const request = native.request.bind(native);
  native.request = async (method, params) =>
    params.action === "receipt"
      ? { applied: false, failure: "StaleInputRequest" }
      : request(method, params);
  background.controls.set("c".repeat(64), {
    task: "a".repeat(64),
    generation: 1,
    request_id: 7,
  });
  const updates = [];
  background.on("update", (worker) =>
    updates.push({ state: worker.record.state, error: worker.error }),
  );
  const [worker] = await background.refresh("main-session");
  assert.equal(worker.record.state, "completed");
  assert.equal(worker.error, null);
  assert.deepEqual(worker.pending, []);
  assert.deepEqual(background.pendingInputs(), []);
  assert.ok(
    updates.every((update) => update.state === "completed" && !update.error),
  );
});

test("an outcome event cannot establish completion before the canonical record", async () => {
  const native = new Native(),
    background = new BackgroundService(native);
  native.events = [
    {
      type: "background_outcome",
      record: {
        task: "a".repeat(64),
        generation: 1,
        state: "completed",
        publication_revision: "b".repeat(64),
      },
    },
  ];
  const [pending] = await background.refresh("main-session");
  assert.equal(pending.record.state, "running");
  assert.equal(pending.record.publication_revision, undefined);
  native.state = "completed";
  const [completed] = await background.refresh("main-session");
  assert.equal(completed.record.state, "completed");
});

test("a late control failure cannot alter a newer worker invocation", async () => {
  const native = new Native(),
    background = new BackgroundService(native);
  await background.refresh();
  background.controls.set("d".repeat(64), {
    task: "a".repeat(64),
    generation: 1,
    request_id: 7,
  });
  native.generation = 2;
  native.events = [
    {
      type: "input_required",
      kind: "question",
      request_id: 8,
      questions: [{ question: "A current question", options: [] }],
    },
  ];
  const request = native.request.bind(native);
  native.request = async (method, params) =>
    params.action === "receipt"
      ? { applied: false, failure: "StaleBackgroundOwner" }
      : request(method, params);
  const [worker] = await background.refresh("main-session");
  assert.equal(worker.record.generation, 2);
  assert.equal(worker.error, null);
  assert.equal(background.pendingInputs()[0].requests[0].requestId, "8:0");
  assert.equal(background.controls.size, 0);
});
