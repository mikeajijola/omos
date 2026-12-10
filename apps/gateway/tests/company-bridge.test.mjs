import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createCompanyBridge } from "../src/company-bridge.mjs";

const origin = "https://company.example";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const reply = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

async function fixture(t, options = {}) {
  const tokens = {
    alice: randomBytes(32).toString("base64url"),
    bob: randomBytes(32).toString("base64url"),
  };
  const calls = [],
    revoked = new Set();
  const config = {
    origin,
    key: randomBytes(32),
    principals: Object.entries(tokens).map(([id, token]) => ({
      id,
      label: id,
      token_sha256: digest(token),
    })),
    createClient: async (principal) => {
      const identity = {
        workspace: "a".repeat(64),
        actor: principal.id,
        grant: principal.id + "-grant",
        issuer: "b".repeat(64),
        epoch: 1,
      };
      return {
        identity,
        close() {},
        async call(tool, input, signal) {
          calls.push({ actor: identity.actor, tool, input });
          if (revoked.has(identity.actor))
            return {
              isError: true,
              content: [
                { type: "text", text: '{"error":"CompanyGrantRevoked"}' },
              ],
            };
          if (input.action === "status" && !input.entity)
            return reply({
              ...identity,
              actions: ["status", "create_view"],
              paths: ["ui/"],
              expires_ms: Date.now() + 600000,
            });
          if (options.call) return options.call(identity, input, signal);
          return reply({ actor: identity.actor, accepted: input.operation });
        },
      };
    },
    ...options.config,
  };
  let bridge = createCompanyBridge(config);
  const server = http.createServer(async (req, res) => {
    if (!(await bridge.handle(req, res))) {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await bridge.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(
    route,
    { method = "GET", data, cookie, csrf, from = origin } = {},
  ) {
    const response = await fetch(base + route, {
      method,
      headers: {
        origin: from,
        ...(data === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
        ...(csrf ? { "x-omos-csrf": csrf } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await response.text();
    return {
      status: response.status,
      cookie: response.headers.get("set-cookie")?.split(";")[0],
      headers: response.headers,
      data: text ? JSON.parse(text) : null,
    };
  }
  async function login(actor = "alice") {
    const result = await request("/api/company/login", {
      method: "POST",
      data: { token: tokens[actor] },
    });
    assert.equal(result.status, 200);
    assert.match(
      result.headers.get("set-cookie"),
      /HttpOnly; SameSite=Strict; Secure/,
    );
    return { cookie: result.cookie, csrf: result.data.csrf };
  }
  return {
    request,
    login,
    calls,
    revoked,
    tokens,
    config,
    async restart(overrides = {}) {
      await bridge.close();
      bridge = createCompanyBridge({ ...config, ...overrides });
    },
  };
}

test("company browser sessions bind each login to its signed actor and enforce origin and CSRF", async (t) => {
  const f = await fixture(t),
    alice = await f.login(),
    bob = await f.login("bob");
  assert.equal((await f.request("/api/company/session")).status, 401);
  assert.equal(
    (
      await f.request("/api/company/session", {
        ...alice,
        from: "https://attacker.example",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request("/api/company/request", {
        cookie: alice.cookie,
        method: "POST",
        data: { action: "create_view" },
      })
    ).status,
    403,
  );
  for (const field of ["actor", "workspace", "grant", "constructor"]) {
    assert.equal(
      (
        await f.request("/api/company/request", {
          ...alice,
          method: "POST",
          data: { action: "status", [field]: "bob" },
        })
      ).status,
      400,
    );
  }
  for (const [actor, session] of [
    ["alice", alice],
    ["bob", bob],
  ]) {
    const result = await f.request("/api/company/request", {
      ...session,
      method: "POST",
      data: {
        action: "status",
        entity: "omos_workspace_view",
        operation: actor,
      },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.actor, actor);
    assert.equal(result.data.data.actor, actor);
  }
  assert.equal(
    (await f.request("/api/native/cli", { ...alice, method: "POST", data: {} }))
      .status,
    404,
  );
  assert.equal(
    (
      await f.request("/api/company/owner", {
        ...alice,
        method: "POST",
        data: {},
      })
    ).status,
    404,
  );
  f.revoked.add("alice");
  assert.equal(
    (await f.request("/api/company/session", alice)).data.error,
    "CompanyGrantRevoked",
  );
  assert.equal((await f.request("/api/company/session", bob)).status, 200);
});

test("company sessions survive bridge restart but expire and reject changed keys or identity pins", async (t) => {
  let clock = Date.now();
  const f = await fixture(t, {
    config: { now: () => clock++, sessionMs: 60000 },
  });
  const alice = await f.login();
  await f.restart();
  assert.equal((await f.request("/api/company/session", alice)).status, 200);
  clock += 60001;
  assert.equal((await f.request("/api/company/session", alice)).status, 401);
  const renewed = await f.login();
  await f.restart({ key: randomBytes(32) });
  assert.equal((await f.request("/api/company/session", renewed)).status, 401);
});

test("uncertain mutations are sent once and errors do not disclose private service details", async (t) => {
  const f = await fixture(t, {
      call() {
        throw Error("secret token and private path");
      },
    }),
    session = await f.login();
  const response = await f.request("/api/company/request", {
    ...session,
    method: "POST",
    data: { action: "create_view", operation: "once" },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(response.data, { error: "CompanyServiceUnavailable" });
  assert.equal(
    f.calls.filter((call) => call.input.operation === "once").length,
    1,
  );
});

test("rejected concurrent requests do not release another request's capacity", async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
      async call() {
        await held;
        return reply({ completed: true });
      },
    }),
    session = await f.login();
  const pending = Array.from({ length: 8 }, (_, i) =>
    f.request("/api/company/request", {
      ...session,
      method: "POST",
      data: { action: "create_view", operation: "held" + i },
    }),
  );
  while (
    f.calls.filter((call) => call.input.action === "create_view").length < 8
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 3; i++)
    assert.equal(
      (
        await f.request("/api/company/request", {
          ...session,
          method: "POST",
          data: { action: "create_view" },
        })
      ).status,
      429,
    );
  release();
  assert.ok(
    (await Promise.all(pending)).every((value) => value.status === 200),
  );
  assert.equal((await f.request("/api/company/session", session)).status, 200);
});
