import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { relayCompanyProjection } from "../src/company-events.mjs";

test("company build events remain live and stop after permission replacement, revocation or disconnect", async () => {
  const artifacts = new EventEmitter(),
    sent = [];
  let permission = "original",
    revoked = false,
    failures = 0;
  const close = relayCompanyProjection({
    artifacts,
    async authorize() {
      if (revoked) throw Error("Revoked");
      return permission;
    },
    current: (value) => value === "original",
    send: (type, data) => sent.push({ type, data }),
    failed: () => failures++,
  });
  artifacts.emit("activity", { targets: ["sidebar"], phase: "building" });
  await setImmediate();
  assert.deepEqual(sent, [
    { type: "ui-activity", data: { targets: ["sidebar"], phase: "building" } },
  ]);
  artifacts.emit("preview-error", { message: "Invalid workspace component" });
  await setImmediate();
  assert.deepEqual(sent.slice(1), [
    { type: "preview-error", data: { message: "Invalid workspace component" } },
    { type: "ui-activity", data: { targets: [], phase: "failed" } },
  ]);
  permission = "replacement";
  artifacts.emit("projection", { revision: "private-old-revision" });
  await setImmediate();
  assert.equal(sent.length, 3);
  revoked = true;
  artifacts.emit("activity", { targets: ["private"], phase: "building" });
  await setImmediate();
  assert.equal(sent.length, 3);
  assert.equal(failures, 1);
  assert.equal(artifacts.listenerCount("projection"), 0);
  close();
  close();
  artifacts.emit("projection", { revision: "disconnected" });
  await setImmediate();
  assert.equal(sent.length, 3);
});

test("company event backlog is coalesced while authority checks wait and disconnect discards pending output", async () => {
  const artifacts = new EventEmitter(),
    sent = [];
  let release,
    checks = 0;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const close = relayCompanyProjection({
    artifacts,
    async authorize() {
      checks++;
      await held;
      return true;
    },
    current: () => true,
    send: (type, data) => sent.push({ type, data }),
    failed: () => assert.fail("Unexpected authority failure"),
  });
  for (let count = 0; count < 1000; count++)
    artifacts.emit("activity", {
      phase: "building",
      sourceHash: String(count),
    });
  artifacts.emit("projection", { revision: "latest" });
  release();
  await setImmediate();
  assert.equal(checks, 3);
  assert.deepEqual(
    sent.map((value) => value.data.sourceHash ?? value.data.revision),
    ["0", "999", "latest"],
  );
  close();
  let releaseNext;
  const next = new Promise((resolve) => {
    releaseNext = resolve;
  });
  const stop = relayCompanyProjection({
    artifacts,
    authorize: () => next,
    current: () => true,
    send: () => assert.fail("Disconnected stream received output"),
    failed: () => assert.fail("Unexpected authority failure"),
  });
  artifacts.emit("projection", {});
  stop();
  releaseNext(true);
  await setImmediate();
});
