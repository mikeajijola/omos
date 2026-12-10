import { test } from "node:test";
import assert from "node:assert/strict";
import { createCompanyInput } from "../src/company-input.mjs";

function client({
  generation = 2,
  questions = 1,
  state = "unanswered",
  queued = false,
  kind = "question",
} = {}) {
  const calls = [];
  const data = {
    type: "input_required",
    kind,
    request_id: 7,
    prompt: "Allow the native action?",
    questions: Array.from({ length: questions }, (_, index) => ({
      question: "Choice " + index,
      options: [{ label: "Brief" }, { label: "Detailed" }],
    })),
  };
  return {
    calls,
    identity: { actor: "alice", grant: "own" },
    async call(_method, input) {
      calls.push(input);
      let value;
      if (input.entity === "omos_company_activity")
        value = { view: input.view, generation, events: [{ offset: 8, data }] };
      else if (input.entity === "omos_company_task_input") value = { state };
      else if (input.action === "execute_task")
        value = {
          state:
            JSON.parse(input.content).mode === "cancel"
              ? "cancelled"
              : "pending",
        };
      else
        value = {
          publication: null,
          revision: "current-source",
          execution: queued ? null : { runtime: "native-worker", generation },
        };
      return { content: [{ text: JSON.stringify(value) }] };
    },
  };
}

test("company answers bind the exact native request and current worker fence", async () => {
  const selected = client();
  const result = await createCompanyInput().answer(selected, "own-view", {
    requestId: "2:8:7:0",
    optionId: "1",
  });
  assert.equal(result.draft, false);
  const mutation = selected.calls.find(
    (call) => call.action === "execute_task",
  );
  assert.equal(mutation.revision, "current-source");
  assert.deepEqual(mutation.execution, {
    runtime: "native-worker",
    generation: 2,
  });
  assert.deepEqual(JSON.parse(mutation.content), {
    version: "omos.company-task-control/v1",
    mode: "input",
    event_offset: 8,
    request_id: 7,
    answers: ["Detailed"],
  });
});

test("partial question selections remain drafts until the whole native batch has answers", async () => {
  const selected = client({ questions: 2 }),
    input = createCompanyInput();
  const first = await input.answer(selected, "own-view", {
    requestId: "2:8:7:0",
    text: "First custom answer",
  });
  assert.equal(first.draft, true);
  assert.deepEqual(
    first.pendingRequests.map((request) => request.requestId),
    ["2:8:7:1"],
  );
  assert(!selected.calls.some((call) => call.action === "execute_task"));
  const second = await input.answer(selected, "own-view", {
    requestId: "2:8:7:1",
    optionId: "0",
  });
  assert.equal(second.draft, false);
  assert.deepEqual(JSON.parse(selected.calls.at(-1).content).answers, [
    "First custom answer",
    "Brief",
  ]);
});

test("replaced workers, changed requests, duplicate decisions and invented choices cannot submit input", async () => {
  for (const [settings, decision] of [
    [{ generation: 3 }, { requestId: "2:8:7:0", optionId: "0" }],
    [{}, { requestId: "2:8:9:0", optionId: "0" }],
    [{ state: "dispatching" }, { requestId: "2:8:7:0", optionId: "0" }],
    [{}, { requestId: "2:8:7:0", optionId: "invented" }],
    [{ kind: "approval" }, { requestId: "2:8:7", optionId: "invented" }],
  ]) {
    const selected = client(settings);
    await assert.rejects(
      createCompanyInput().answer(selected, "own-view", decision),
      (error) => error.status === 409,
    );
    assert(!selected.calls.some((call) => call.action === "execute_task"));
  }
});

test("cancellation uses the canonical source and includes a live fence only when claimed", async () => {
  for (const queued of [false, true]) {
    const selected = client({ queued });
    await createCompanyInput().cancel(selected, "own-view");
    const mutation = selected.calls.at(-1);
    assert.equal(mutation.action, "execute_task");
    assert.equal(mutation.revision, "current-source");
    assert.equal(Object.hasOwn(mutation, "execution"), !queued);
    assert.equal(JSON.parse(mutation.content).mode, "cancel");
  }
});

test("company updates use the current contract revision and native execution fence", async () => {
  for (const claimed of [false, true]) {
    const calls = [];
    const client = {
      async call(method, input) {
        calls.push({ method, input });
        const value =
          method === "company_context"
            ? { company: { features: { task_amendments: true } } }
            : input.action === "status"
              ? {
                  revision: "current-contract",
                  execution: claimed
                    ? { runtime: "native-owner", generation: 3 }
                    : null,
                }
              : { state: "planning", view: "own-view" };
        return { content: [{ text: JSON.stringify(value) }] };
      },
    };
    await createCompanyInput().amend(
      client,
      "own-view",
      "Use blue and keep the summary.",
    );
    const command = calls.at(-1).input;
    assert.equal(command.revision, "current-contract");
    assert.equal(command.view, "own-view");
    assert.deepEqual(
      command.execution,
      claimed ? { runtime: "native-owner", generation: 3 } : undefined,
    );
    assert.deepEqual(JSON.parse(command.content), {
      version: "omos.company-task-amend/v1",
      text: "Use blue and keep the summary.",
    });
  }
});

test("company updates require an advertised native contract and bounded text", async () => {
  let mutations = 0;
  const client = {
    async call() {
      mutations++;
      return {
        content: [{ text: JSON.stringify({ company: { features: {} } }) }],
      };
    },
  };
  await assert.rejects(
    createCompanyInput().amend(client, "own", " "),
    /within 16 KiB/,
  );
  await assert.rejects(
    createCompanyInput().amend(client, "own", "x".repeat(16385)),
    /within 16 KiB/,
  );
  assert.equal(mutations, 0);
  await assert.rejects(
    createCompanyInput().amend(client, "own", "Keep the summary"),
    /adopt the task amendment contract/,
  );
  assert.equal(mutations, 1);
});

for (const verificationOnly of [false, true])
  test(`continue requests retained execution without creating a contract amendment${verificationOnly ? " when only an independent review remains" : ""}`, async () => {
    const calls = [];
    const selected = {
      async call(method, input) {
        calls.push(input);
        const data =
          method === "company_context"
            ? { company: { features: {} } }
            : input.action === "status"
              ? {
                  revision: "retained-source",
                  execution: { runtime: "old-worker", generation: 2 },
                }
              : verificationOnly
                ? {
                    available: false,
                    job: null,
                    verification: {
                      id: "review",
                      state: "queued",
                      generation: 1,
                      budget_epoch: 2,
                    },
                  }
                : {
                    job: {
                      state: "queued",
                      invocations: 2,
                      max_invocations: 3,
                    },
                  };
        return { content: [{ text: JSON.stringify(data) }] };
      },
    };
    const outcome = await createCompanyInput().amend(
      selected,
      "own-view",
      " Continue ",
    );
    if (verificationOnly) {
      assert.equal(outcome.job, null);
      assert.equal(outcome.verification.state, "queued");
    }
    const sent = calls.at(-1);
    assert.equal(sent.action, "execute_task");
    assert.equal(sent.revision, "retained-source");
    assert.equal(sent.content, undefined);
    assert.equal(sent.execution, undefined);
  });
