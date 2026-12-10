import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduleBridge, scheduleParams } from "../src/schedule-bridge.mjs";
const request = (method, path, data) => ({
  method,
  url: new URL(path, "http://workspace.invalid"),
  data,
});

test("calendar reads retain explicit offsets, range bounds and schedule identity", () => {
  const query = new URLSearchParams({
    from: "2026-10-01T00:00:00+01:00",
    to: "2026-11-01T00:00:00Z",
  });
  assert.deepEqual(
    scheduleParams(request("GET", "/api/native/schedules?" + query)),
    {
      action: "list",
      from: "2026-10-01T00:00:00+01:00",
      to: "2026-11-01T00:00:00Z",
    },
  );
  assert.deepEqual(
    scheduleParams(request("GET", "/api/native/schedules/saved-start")),
    { action: "show", id: "saved-start" },
  );
  assert.throws(
    () =>
      scheduleParams(
        request(
          "GET",
          "/api/native/schedules?from=2026-11-01T00:00:00Z&to=2026-10-01T00:00:00Z",
        ),
      ),
    /end after/,
  );
});

test("calendar mutations forward only typed scheduling fields and preserve the revision fence", async () => {
  const calls = [];
  const reply = {
    version: "omos.schedule/v1",
    revision: "next",
    schedules: [],
  };
  const native = {
    request: async (...args) => {
      calls.push(args);
      return reply;
    },
  };
  assert.equal(
    await scheduleBridge(
      native,
      request("POST", "/api/native/schedules", {
        action: "add",
        task: "task-1",
        at: "2026-10-23T09:00:00.000Z",
        revision: "old",
        method: "prompt",
        approved: true,
        command: "sh",
      }),
    ),
    reply,
  );
  assert.deepEqual(calls, [
    [
      "schedule",
      {
        action: "add",
        task: "task-1",
        at: "2026-10-23T09:00:00.000Z",
        revision: "old",
      },
    ],
  ]);
  assert.deepEqual(
    scheduleParams(
      request("POST", "/api/native/schedules", {
        action: "move",
        id: "start",
        at: "2026-11-02T10:00:00-05:00",
        revision: "old",
        task: "other",
      }),
    ),
    {
      action: "move",
      id: "start",
      at: "2026-11-02T10:00:00-05:00",
      revision: "old",
    },
  );
  assert.deepEqual(
    scheduleParams(
      request("POST", "/api/native/schedules", {
        action: "cancel",
        id: "start",
        revision: "old",
        at: "ignored",
      }),
    ),
    { action: "cancel", id: "start", revision: "old" },
  );
  assert.equal(
    await scheduleBridge(native, request("POST", "/api/native/action", {})),
    null,
  );
  assert.equal(calls.length, 1);
});

test("invalid times and unfenced mutations never reach the native host", async () => {
  let called = false;
  const native = {
    request: async () => {
      called = true;
    },
  };
  for (const data of [
    {
      action: "prompt",
      task: "task",
      revision: "old",
      at: "2026-10-23T09:00:00Z",
    },
    { action: "add", task: "task", at: "2026-10-23T09:00:00Z" },
    {
      action: "add",
      task: "../elsewhere",
      revision: "old",
      at: "2026-10-23T09:00:00Z",
    },
    ...[
      "2026-10-23T09:00",
      "2026-02-30T09:00:00Z",
      "2026-13-01T09:00:00Z",
      "2026-10-23T25:00:00Z",
      "2026-10-23T09:00:00+25:00",
      "1970-01-01T00:00:00+01:00",
      "9999-12-31T23:59:59.999-01:00",
    ].map((at) => ({ action: "add", task: "task", revision: "old", at })),
  ])
    await assert.rejects(
      scheduleBridge(native, request("POST", "/api/native/schedules", data)),
    );
  assert.equal(called, false);
});

test("native revision conflicts remain errors and are explained without retrying the mutation", async () => {
  let calls = 0;
  const native = {
    request: async () => {
      calls++;
      throw Object.assign(Error("WorkspaceRevisionChanged"), {
        code: "WorkspaceRevisionChanged",
      });
    },
  };
  await assert.rejects(
    scheduleBridge(
      native,
      request("POST", "/api/native/schedules", {
        action: "cancel",
        id: "start",
        revision: "old",
      }),
    ),
    (error) =>
      error.code === "WorkspaceRevisionChanged" &&
      /calendar changed/.test(error.message),
  );
  assert.equal(calls, 1);
});
