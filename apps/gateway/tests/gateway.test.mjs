import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { SessionService } from "../src/gateway/session-service.mjs";
import { BackgroundService } from "../src/gateway/background-service.mjs";
import { createGatewayAuth } from "../src/gateway/auth.mjs";
import { createGatewayHandler } from "../src/gateway/routes.mjs";

// Fake native host: the gateway test exercises the HTTP contract, bearer auth
// and turn event framing without spawning a binary or loading the browser shell.
class Native extends EventEmitter {
  calls = [];
  constructor() {
    super();
    this.behaviour = null;
  }
  async request(method, params, options) {
    this.calls.push({ method, params, options });
    if (this.behaviour) return this.behaviour(method, params, options);
    if (method === "snapshot" && params.action === "sessions")
      return { sessions: [] };
    if (method === "snapshot" && params.action === "session")
      return { history: [] };
    return {};
  }
}

function harness(token = "test-token") {
  const native = new Native();
  const background = new BackgroundService(native);
  const sessions = new SessionService(native, { background });
  const auth = createGatewayAuth({ token });
  const handle = createGatewayHandler({ sessions, background, auth });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await handle(req, res, url)) return;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return { native, sessions, background, auth, handle, server };
}
async function listen(h) {
  await new Promise((resolve) => h.server.listen(0, "127.0.0.1", resolve));
  h.url = "http://127.0.0.1:" + h.server.address().port;
}
async function close(h) {
  h.server.closeAllConnections?.();
  await new Promise((resolve) => h.server.close(resolve));
}
async function call(h, path, { method = "GET", token, body, principal } = {}) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(h.url + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return response;
}
async function sse(response) {
  let raw = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body)
    raw += decoder.decode(chunk, { stream: true });
  raw += decoder.decode();
  return raw
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice(6)));
}

test("direct gateway routes require bearer authentication", async () => {
  const h = harness();
  await listen(h);
  try {
    assert.equal((await call(h, "/api/host/agent")).status, 401);
    assert.equal(
      (await call(h, "/api/host/agent", { token: "wrong" })).status,
      401,
    );
    const ok = await call(h, "/api/host/agent", { token: "test-token" });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      turn: null,
      session: null,
      status: "idle",
      messages: [],
    });
    assert.equal(
      (await call(h, "/api/nope", { token: "test-token" })).status,
      404,
    );
  } finally {
    await close(h);
  }
});

test("token-derived principal scopes a prompt and optimistic conflicts stay 409", async () => {
  const h = harness("secret");
  h.native.behaviour = (method) => {
    if (method === "prompt" || method === "coordinate")
      throw Object.assign(Error("TurnInProgress"), { code: "TurnInProgress" });
    return {};
  };
  await listen(h);
  try {
    const response = await call(h, "/api/host/agent", {
      method: "POST",
      token: "secret",
      body: { text: "hello", session: "scope-session" },
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "TurnInProgress");
  } finally {
    await close(h);
  }
});

test("prompt streams turn events, answers protected input and cancels by principal", async () => {
  const h = harness("secret");
  await listen(h);
  try {
    // A channel adapter can supply the principal it already authenticated;
    // turns are then owned by that identity rather than an HTTP header.
    const principal = { id: "browser-client-1", name: "ui", scopes: ["*"] };
    const prompt = await fetch(h.url + "/api/host/agent", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "hello", session: "chat-1" }),
    });
    assert.equal(prompt.status, 200);
    const { turn, session } = await prompt.json();
    assert.equal(session, "chat-1");
    const expectedOwner = h.auth.verify("secret").id;
    assert.equal(h.sessions.turns.get(turn).owner, expectedOwner);

    // An adapter-supplied principal overrides the token identity for scoping.
    const url = new URL("/api/host/agent", h.url);
    const handled = await h.handle(
      {
        method: "POST",
        headers: { host: url.host, "content-type": "application/json" },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            JSON.stringify({ text: "from adapter", session: "chat-2" }),
          );
        },
      },
      {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        writeHead() {},
        end() {},
        write() {},
      },
      url,
      { principal },
    );
    assert.equal(handled, true);
    assert.equal(
      [...h.sessions.turns.values()].find((t) => t.session === "chat-2").owner,
      "browser-client-1",
    );

    // Feed the turn's public journal, then read it back as channel-agnostic SSE.
    const emit = (data) =>
      h.native.emit("event", {
        turn,
        cursor: h.native.calls.length + Math.random(),
        data,
      });
    emit({ type: "session", session_id: "chat-1" });
    emit({ type: "text_delta", text: "Hi there" });
    emit({ type: "input_required", kind: "approval", request_id: 4 });
    const stream = await call(h, `/api/host/events?turn=${turn}`, {
      token: "secret",
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const frames = await sse(stream);
    assert.ok(frames.some((frame) => frame.type === "text"));
    assert.ok(frames.some((frame) => frame.type === "input"));

    // Protected input is answered by session/request id, then the turn is
    // cancelled under the same principal.
    const answer = await call(h, "/api/host/input", {
      method: "POST",
      token: "secret",
      body: { session: "chat-1", requestId: "4", optionId: "approve" },
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { pending: [] });
    assert.ok(
      h.native.calls.some(
        (call) => call.method === "input" && call.params.approved === true,
      ),
    );

    const cancel = await call(h, "/api/host/cancel", {
      method: "POST",
      token: "secret",
      body: { session: "chat-1" },
    });
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { ok: true });
    assert.ok(h.native.calls.some((call) => call.method === "cancel"));
  } finally {
    await close(h);
  }
});
