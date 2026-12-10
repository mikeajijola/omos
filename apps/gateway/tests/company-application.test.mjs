import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createCompanyApplication } from "../src/company-application.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

test("company event transport stays live while its first projection is still loading", async (t) => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omos-ui-stream-"));
  const loading = Promise.withResolvers(),
    release = Promise.withResolvers();
  const application = createCompanyApplication({
    origin: "https://company.example",
    cacheRoot,
    bridge: {
      origin: "https://company.example",
      async handle() {
        return false;
      },
      async authorize() {
        return {
          principal: { id: "alice", workspace: "fixture-company" },
          permissions: { actions: [], paths: ["ui/"] },
          client: {
            async call() {
              loading.resolve();
              await release.promise;
              throw Error("Stopped held projection");
            },
          },
        };
      },
      async close() {},
    },
  });
  await new Promise((resolve) =>
    application.server.listen(0, "127.0.0.1", resolve),
  );
  let request;
  t.after(async () => {
    request?.destroy();
    release.resolve();
    await application.close();
    await fs.rm(cacheRoot, { recursive: true, force: true });
  });
  const packets = [],
    waiting = [];
  const next = (timeout = 2500) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Company heartbeat is blocked by UI loading")),
        timeout,
      );
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  const connected = next();
  request = http.get(
    {
      hostname: "127.0.0.1",
      port: application.server.address().port,
      path: "/api/host/events",
      headers: { host: "company.example" },
    },
    (response) => {
      assert.equal(response.statusCode, 200);
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        packets.push(chunk);
        waiting.shift()?.();
      });
    },
  );
  request.on("error", () => {});
  await connected;
  await loading.promise;
  assert.match(packets.join(""), /^: heartbeat\n\n$/);
  const heartbeat = next(12000);
  await heartbeat;
  assert.equal(packets.join(""), ": heartbeat\n\n: heartbeat\n\n");
  request.destroy();
  await nextTurn();
  await nextTurn();
  assert.equal(packets.length, 2, "disconnect must stop heartbeat output");
});

test("the company shell declares browser availability without exposing a personal desktop", async (t) => {
  const application = createCompanyApplication({
    origin: "https://company.example",
    cacheRoot: "/unused-company-test-cache",
    bridge: {
      origin: "https://company.example",
      async handle() {
        return false;
      },
      async authorize() {
        return { principal: { id: "alice" }, csrf: "test-csrf", client: {} };
      },
      async close() {},
    },
  });
  await new Promise((resolve) =>
    application.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => application.close());
  const result = await new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port: application.server.address().port,
        path: "/browser",
        headers: { host: "company.example" },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    request.on("error", reject);
  });
  assert.equal(result.status, 200);
  const handshake = JSON.parse(
    result.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
  );
  assert.equal(handshake.browserAvailable, false);
});

test("a completed company response is not written again when pending work fails", async (t) => {
  const errors = [];
  const application = createCompanyApplication({
    origin: "https://company.example",
    cacheRoot: "/unused-company-test-cache",
    bridge: {
      origin: "https://company.example",
      async handle(req, res) {
        res.on("error", (error) => errors.push(error.code));
        // Reject in the same microtask that ends the stream, before Node's
        // queued finish callback marks the response destroyed.
        await Promise.resolve();
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("completed");
        throw Error("Pending work failed after the response ended");
      },
      async close() {},
    },
  });
  await new Promise((resolve) =>
    application.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => application.close());
  const result = await new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port: application.server.address().port,
        path: "/api/host/state",
        headers: { host: "company.example" },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    request.on("error", reject);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result, { status: 200, text: "completed" });
  assert.deepEqual(errors, []);
});

test("company chat admission preserves another user's capacity and immediately retains unavailable dispatch", async (t) => {
  const origin = "https://company.example";
  let release,
    started = 0;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const reply = (data) => ({
    content: [{ type: "text", text: JSON.stringify(data) }],
  });
  const client = {
    async call(tool, input) {
      if (tool === "company_context")
        return reply({ company: { revision: "a".repeat(64) } });
      if (input.action === "create_view") {
        started++;
        await held;
        return reply({ view: "b".repeat(64), revision: "a".repeat(64) });
      }
      if (input.entity === "omos_company_conversation") {
        const data = Buffer.from(
          JSON.stringify({
            original_request: "Retained request",
            amendments: [],
            candidate: null,
          }),
        );
        const { createHash } = await import("node:crypto");
        return reply({
          view: input.view,
          revision: "a".repeat(64),
          conversation: {
            offset: 0,
            bytes: data.length,
            encoding: "base64",
            content: data.toString("base64"),
            sha256: createHash("sha256").update(data).digest("hex"),
            next_offset: null,
          },
        });
      }
      if (input.action === "status")
        return reply({ hosted_execution: { available: false } });
      throw Error("No actor or owner operation is allowed");
    },
  };
  const bridge = {
    origin,
    async handle() {
      return false;
    },
    async authorize(req) {
      const id = req.headers["x-test-subject"];
      return {
        client,
        principal: { id, actor: id },
        permissions: { actions: ["create_view", "status"] },
      };
    },
    async close() {},
  };
  const application = createCompanyApplication({
    bridge,
    origin,
    cacheRoot: "/unused-company-test-cache",
  });
  await new Promise((resolve) =>
    application.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    release();
    await application.close();
  });
  const request = (subject) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: application.server.address().port,
          path: "/api/bridge",
          method: "POST",
          headers: {
            host: "company.example",
            origin,
            "content-type": "application/json",
            "x-test-subject": subject,
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (part) => {
            text += part;
          });
          res.on("end", () => resolve({ status: res.statusCode, text }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({
          url: "/api/chat",
          method: "POST",
          body: JSON.stringify({ text: "A retained task" }),
        }),
      );
    });
  const waiting = Array.from({ length: 8 }, () => request("alice"));
  const deadline = Date.now() + 5000;
  while (started < 8 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started, 8);
  assert.equal((await request("alice")).status, 429);
  assert.equal((await request("alice")).status, 429);
  const bob = request("bob");
  while (started < 9 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started, 9);
  release();
  for (const result of await Promise.all([...waiting, bob])) {
    assert.equal(result.status, 200);
    const events = result.text
      .trim()
      .split("\n\n")
      .map((line) => JSON.parse(line.slice(6)));
    assert.equal(events[0].type, "session");
    assert.match(
      events.find((event) => event.type === "error").data.message,
      /task is retained/,
    );
    assert.equal(
      events.some((event) => event.type === "complete"),
      false,
    );
  }
});

test("company follow-ups and steering submit native amendments for the existing conversation", async (t) => {
  const origin = "https://company.example",
    updates = [],
    calls = [];
  const { createHash } = await import("node:crypto");
  const client = {
    async call(method, input) {
      calls.push({ method, input });
      let value;
      if (method === "company_context")
        value = {
          company: {
            features: { task_amendments: true, actor_activity: false },
          },
        };
      else if (input.action === "execute_task") {
        updates.push(JSON.parse(input.content).text);
        value = { state: "planning", view: input.view };
      } else if (input.entity === "omos_company_conversation") {
        const bytes = Buffer.from(
          JSON.stringify({
            original_request: "Original request",
            amendments: updates,
            candidate: null,
          }),
        );
        value = {
          view: input.view,
          revision: "a".repeat(64),
          conversation: {
            offset: 0,
            bytes: bytes.length,
            encoding: "base64",
            content: bytes.toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
            next_offset: null,
          },
        };
      } else if (input.action === "status")
        value = {
          revision: "a".repeat(64),
          execution: { runtime: "worker", generation: 2 },
          hosted_execution: {
            job: { state: "waiting", note: "Retained for native verification" },
          },
        };
      else throw Error("Unexpected company operation");
      return { content: [{ text: JSON.stringify(value) }] };
    },
  };
  const bridge = {
    origin,
    async handle() {
      return false;
    },
    async authorize() {
      return {
        client,
        principal: { id: "alice", actor: "alice" },
        permissions: { actions: ["read", "status", "execute_task"] },
      };
    },
    async close() {},
  };
  const application = createCompanyApplication({
    bridge,
    origin,
    cacheRoot: "/unused-company-amendment-cache",
  });
  await new Promise((resolve) =>
    application.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => application.close());
  const request = (url) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: application.server.address().port,
          path: "/api/bridge",
          method: "POST",
          headers: {
            host: "company.example",
            origin,
            "content-type": "application/json",
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (part) => {
            text += part;
          });
          res.on("end", () => resolve({ status: res.statusCode, text }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({
          url,
          method: "POST",
          body: JSON.stringify({
            conversationId: "own-view",
            text: "Use blue and preserve the summary.",
          }),
        }),
      );
    });
  const steering = await request("/api/chat/steer");
  assert.equal(steering.status, 200);
  assert.deepEqual(JSON.parse(steering.text), { ok: true });
  const followup = await request("/api/chat");
  assert.equal(followup.status, 200);
  assert.match(followup.text, /Use blue and preserve the summary/);
  const commands = calls.filter((call) => call.input.action === "execute_task");
  assert.equal(commands.length, 2);
  for (const { input } of commands) {
    assert.equal(input.view, "own-view");
    assert.deepEqual(input.execution, { runtime: "worker", generation: 2 });
    assert.equal(
      JSON.parse(input.content).version,
      "omos.company-task-amend/v1",
    );
  }
  assert.equal(
    calls.some((call) => call.input.action === "create_view"),
    false,
  );
});
