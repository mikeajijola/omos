import { test } from "node:test";
import assert from "node:assert/strict";
import { createCompanyActivity } from "../src/company-activity.mjs";

function clientFor(snapshots, current) {
  const calls = [];
  let revoked = false;
  return {
    calls,
    revoke() {
      revoked = true;
    },
    async call(method, input) {
      if (method === "company_context")
        return {
          content: [
            {
              text: JSON.stringify({
                company: { features: { actor_activity: true } },
              }),
            },
          ],
        };
      calls.push(structuredClone(input));
      if (revoked)
        return {
          isError: true,
          content: [
            { text: JSON.stringify({ error: "CompanyAccessRevoked" }) },
          ],
        };
      const revision = input.revision ?? current(calls.length);
      const snapshot = snapshots[revision];
      assert(snapshot, "Requested a real pinned snapshot");
      const generation = Number(input.record_id),
        events = snapshot.generations[generation] ?? [];
      const end = Math.min(input.offset + 2, events.length);
      return {
        content: [
          {
            text: JSON.stringify({
              version: "omos.company-activity-page/v1",
              view: input.view,
              generation,
              index_revision: revision,
              event_count: events.length,
              current_generation: snapshot.generation,
              events: events
                .slice(input.offset, end)
                .map((data, index) => ({ offset: input.offset + index, data })),
              next_offset: end < events.length ? end : null,
              resume_offset: end,
              next_generation:
                end === events.length && generation < snapshot.generation
                  ? generation + 1
                  : null,
              ended: events.at(-1)?.type === "turn_end",
              authority: "actor_public_activity_only",
            }),
          },
        ],
      };
    },
  };
}

test("company activity reuses native text and tool projection without completing private claims or skipping a replaced generation", async () => {
  const first = "a".repeat(64),
    second = "b".repeat(64);
  const initial = [
    { type: "assistant_started" },
    { type: "text_delta", text: "Partial work" },
    {
      type: "tool_start",
      call_id: "same-id",
      name: "write_file",
      path: "ui/theme.json",
    },
  ];
  const client = clientFor(
    {
      [first]: { generation: 1, generations: { 1: initial } },
      [second]: {
        generation: 2,
        generations: {
          1: [
            ...initial,
            {
              type: "tool_end",
              call_id: "same-id",
              outcome: "completed",
              text: "Retained",
            },
            { type: "turn_end", exit_code: 143 },
          ],
          2: [
            { type: "assistant_started" },
            { type: "text_delta", text: "Final **Markdown** response." },
            {
              type: "tool_start",
              call_id: "same-id",
              name: "read_file",
              path: "ui/theme.json",
            },
            {
              type: "tool_end",
              call_id: "same-id",
              outcome: "completed",
              text: "Checked",
            },
            { type: "turn_end", exit_code: 0 },
          ],
        },
      },
    },
    (count) => (count === 1 ? first : second),
  );
  const activity = createCompanyActivity({ client, view: "own-view" }),
    sent = [];
  const send = (type, data) => sent.push({ type, data });
  assert.equal(await activity.poll(send), true);
  assert.equal(client.calls[1].revision, first);
  assert.equal(
    client.calls[2].offset,
    3,
    "The live recheck retains the unfinished generation's position",
  );
  assert.equal(client.calls[2].revision, undefined);
  assert.equal(activity.snapshot().activeText, "Final **Markdown** response.");
  assert.deepEqual(
    activity
      .snapshot()
      .activeComponents.map((tool) => [
        tool.id,
        tool.status,
        tool.data.summary,
      ]),
    [
      ["1:same-id", "completed", "Retained"],
      ["2:same-id", "completed", "Checked"],
    ],
  );
  assert(
    sent.some(
      (event) => event.type === "text" && event.data.text.includes("Markdown"),
    ),
  );
  assert(sent.some((event) => event.type === "component.update"));
  assert(
    !sent.some((event) => event.type === "complete"),
    "Only company publication completes a company task",
  );
  assert.equal(
    activity.message("Canonical accepted response").text,
    "Canonical accepted response",
  );
  const before = sent.length;
  client.revoke();
  await assert.rejects(
    activity.poll(send),
    (error) => error.code === "CompanyAccessRevoked",
  );
  assert.equal(sent.length, before);
});

test("company activity loads a bounded recent tail through pinned pages and resumes its remaining backlog", async () => {
  const revision = "c".repeat(64),
    events = Array.from({ length: 601 }, (_, index) => ({
      type: "text_delta",
      text: `[${index}]`,
    }));
  const client = clientFor(
    { [revision]: { generation: 1, generations: { 1: events } } },
    () => revision,
  );
  const activity = createCompanyActivity({ client, view: "busy-view" }),
    delivered = [];
  const send = (type, data) => {
    if (type === "text") delivered.push(data.text);
  };
  assert.equal(await activity.poll(send), false);
  assert.equal(client.calls.length, 16);
  assert.equal(client.calls[1].offset, 89);
  assert.equal(client.calls[1].revision, revision);
  for (let pass = 0; pass < 32; pass++) if (await activity.poll(send)) break;
  assert.equal(delivered.length, 512);
  assert.equal(
    delivered.join(""),
    events
      .slice(89)
      .map((event) => event.text)
      .join(""),
  );
  assert.equal(activity.snapshot().activeText, delivered.join(""));
});

test("an older company transport keeps its existing phase projection", async () => {
  let calls = 0;
  const activity = createCompanyActivity({
    client: {
      async call(method) {
        calls++;
        assert.equal(method, "company_context");
        return {
          content: [{ text: JSON.stringify({ company: { features: {} } }) }],
        };
      },
    },
    view: "legacy-view",
  });
  assert.equal(
    await activity.poll(() => assert.fail("No native events were advertised")),
    true,
  );
  assert.equal(
    await activity.poll(() => assert.fail("No native events were advertised")),
    true,
  );
  assert.equal(calls, 1);
  assert.equal(activity.snapshot().activeText, "");
});

test("native input is scoped to its generation and event, and recorded decisions stop showing actionable choices", async () => {
  const revision = "f".repeat(64);
  const source = clientFor(
    {
      [revision]: {
        generation: 1,
        generations: {
          1: [
            { type: "assistant_started" },
            { type: "text_delta", text: "Retained visible progress" },
            {
              type: "input_required",
              kind: "question",
              request_id: 7,
              questions: [
                { question: "Which report?", options: [{ label: "Brief" }] },
              ],
            },
          ],
        },
      },
    },
    () => revision,
  );
  let state = "unanswered";
  const client = {
    async call(method, input) {
      if (method === "company_context")
        return {
          content: [
            {
              text: JSON.stringify({
                company: {
                  features: { actor_activity: true, task_input: true },
                },
              }),
            },
          ],
        };
      if (input.entity === "omos_company_task_input")
        return {
          content: [
            {
              text: JSON.stringify({
                version: "omos.company-task-input-state/v1",
                view: input.view,
                generation: 1,
                event_offset: 2,
                state,
              }),
            },
          ],
        };
      return source.call(method, input);
    },
  };
  const activity = createCompanyActivity({
      client,
      view: "own-view",
      canControl: true,
    }),
    sent = [];
  const send = (type, data) => sent.push({ type, data });
  await activity.poll(send);
  assert.equal(activity.snapshot().activeText, "Retained visible progress");
  assert.deepEqual(
    activity.snapshot().pendingRequests.map((request) => request.requestId),
    ["1:2:7:0"],
  );
  assert(
    sent.some(
      (event) =>
        event.type === "input" &&
        event.data.requests[0]?.requestId === "1:2:7:0",
    ),
  );
  state = "pending";
  await activity.poll(send);
  assert.equal(activity.snapshot().pendingRequests.length, 0);
  assert.equal(activity.snapshot().activeText, "Retained visible progress");
  state = "applied";
  await activity.poll(send);
  assert.equal(activity.snapshot().pendingRequests.length, 0);
});
