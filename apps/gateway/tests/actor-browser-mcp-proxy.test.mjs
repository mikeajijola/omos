import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  createApplication,
  handleActorBrowserMcpProxy,
  isLoopbackRemoteAddress,
} from "../src/application.mjs";
import {
  buildActorBrowserMcpProxyUrl,
  ensureActorNativeHome,
  refreshProvisionedActorMcpConfigs,
} from "../src/gateway/actor-workspace.mjs";

class MockNativeClient extends EventEmitter {
  offline = false;
  async request(method, params) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      return { model: "test-model", provider: "test" };
    }
    if (method === "snapshot" && params?.action === "models") {
      return { models: [{ id: "test-model", source: "test" }] };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      return { trunk_revision: "a".repeat(40), tasks: [], files: [] };
    }
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") return { workers: [] };
    return {};
  }
  async close() {
    this.offline = true;
  }
}

function sendHttpRequest(port, { method = "POST", reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("loopback actor browser MCP proxy rewrites Host to localhost:9010 and preserves Mcp-Session-Id and SSE streams", async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    seen.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      sessionId: req.headers["mcp-session-id"] || null,
      accept: req.headers.accept || null,
      body: bodyText,
    });

    if (req.method === "POST") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "mcp-session-id": "neo-sess-42",
      });
      res.write("data: \nid: 0\nretry: 3000\n\n");
      res.write(
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n\n`,
      );
      res.end();
      return;
    }

    if (req.method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "mcp-session-id": req.headers["mcp-session-id"] || "neo-sess-42",
      });
      res.write("event: message\ndata: {\"ping\":true}\n\n");
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204, {
        "mcp-session-id": req.headers["mcp-session-id"] || "neo-sess-42",
      });
      res.end();
      return;
    }

    res.writeHead(405).end();
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const tmpRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), "omos-actor-browser-mcp-proxy-"),
  );
  const projectDir = path.join(tmpRoot, "workspace");
  const homeDir = path.join(tmpRoot, "home");
  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(homeDir, { recursive: true });

  const app = await createApplication({
    binary: "/bin/false",
    project: projectDir,
    cacheRoot: path.join(tmpRoot, "cache"),
    install: false,
    env: {
      ...process.env,
      HOME: homeDir,
      OMOS_RUNNER_MODE: "k8s-sandbox",
      OMOS_BROWSER_ALLOW_LOCAL_FALLBACK: "0",
      OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE:
        "http://neo-{actorId}.omos-sandboxes.svc.cluster.local:6080",
    },
    createClient: () => new MockNativeClient(),
    actorBrowserMcpResolver: (actorId) =>
      actorId === "alice-chen"
        ? `http://127.0.0.1:${upstreamPort}/mcp`
        : null,
  });

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const gwPort = app.server.address().port;

  try {
    // 1. POST initialize with SSE response and Mcp-Session-Id preservation.
    const postRes = await sendHttpRequest(gwPort, {
      method: "POST",
      reqPath: "/internal/actor-browser-mcp/alice-chen?trace=1",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": "client-init-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers["mcp-session-id"], "neo-sess-42");
    assert.match(postRes.headers["content-type"], /text\/event-stream/);
    assert.match(postRes.body, /"ok":true/);
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].url, "/mcp?trace=1");
    assert.equal(seen[0].host, "localhost:9010");
    assert.equal(seen[0].sessionId, "client-init-1");

    // 2. GET SSE stream with subpath preservation.
    const getRes = await sendHttpRequest(gwPort, {
      method: "GET",
      reqPath: "/internal/actor-browser-mcp/alice-chen/events",
      headers: {
        accept: "text/event-stream",
        "mcp-session-id": "neo-sess-42",
      },
    });
    assert.equal(getRes.status, 200);
    assert.match(getRes.body, /"ping":true/);
    assert.equal(seen[1].method, "GET");
    assert.equal(seen[1].url, "/mcp/events");
    assert.equal(seen[1].host, "localhost:9010");

    // 3. DELETE session teardown.
    const delRes = await sendHttpRequest(gwPort, {
      method: "DELETE",
      reqPath: "/internal/actor-browser-mcp/alice-chen",
      headers: { "mcp-session-id": "neo-sess-42" },
    });
    assert.equal(delRes.status, 204);
    assert.equal(seen[2].method, "DELETE");
    assert.equal(seen[2].host, "localhost:9010");

    // 4. Rejects loopback requests carrying X-Forwarded-For with 403.
    const xffRes = await sendHttpRequest(gwPort, {
      method: "POST",
      reqPath: "/internal/actor-browser-mcp/alice-chen",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: "{}",
    });
    assert.equal(xffRes.status, 403);
    assert.match(xffRes.body, /loopback/i);

    // 5. Rejects Forwarded header with 403.
    const fwdRes = await sendHttpRequest(gwPort, {
      method: "POST",
      reqPath: "/internal/actor-browser-mcp/alice-chen",
      headers: {
        "content-type": "application/json",
        forwarded: "for=203.0.113.10",
      },
      body: "{}",
    });
    assert.equal(fwdRes.status, 403);

    // 6. Unprovisioned actor returns 503 without falling back to shared neo.
    const unprovRes = await sendHttpRequest(gwPort, {
      method: "POST",
      reqPath: "/internal/actor-browser-mcp/unprovisioned-actor",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unprovRes.status, 503);
  } finally {
    await app.close();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("handleActorBrowserMcpProxy strictly rejects non-loopback remoteAddress and wakes sleeping browser surfaces", async () => {
  assert.equal(isLoopbackRemoteAddress("127.0.0.1"), true);
  assert.equal(isLoopbackRemoteAddress("::1"), true);
  assert.equal(isLoopbackRemoteAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackRemoteAddress("10.42.0.11"), false);
  assert.equal(isLoopbackRemoteAddress("192.168.1.5"), false);

  // Non-loopback remoteAddress -> 403.
  let deniedStatus = null;
  let deniedBody = "";
  const deniedRes = {
    headersSent: false,
    writableEnded: false,
    writeHead(code) {
      deniedStatus = code;
      this.headersSent = true;
      return this;
    },
    end(payload = "") {
      deniedBody = String(payload);
      this.writableEnded = true;
    },
  };
  await handleActorBrowserMcpProxy(
    {
      method: "POST",
      headers: {},
      socket: { remoteAddress: "10.42.0.11" },
    },
    deniedRes,
    new URL("http://127.0.0.1:3220/internal/actor-browser-mcp/alice-chen"),
    {
      resolveUpstream: () => "http://127.0.0.1:9010/mcp",
    },
  );
  assert.equal(deniedStatus, 403);
  assert.match(deniedBody, /loopback/i);

  // Sleeping surface (replicas === 0) triggers wakeBrowserSurface before forwarding.
  const wakeCalls = [];
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ host: req.headers.host, ok: true }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  try {
    const reqStream = Readable.from([Buffer.from('{"jsonrpc":"2.0","id":1}')]);
    reqStream.method = "POST";
    reqStream.headers = { "content-type": "application/json" };
    reqStream.socket = { remoteAddress: "127.0.0.1" };
    reqStream.setTimeout = () => {};

    let statusCode = null;
    const chunks = [];
    const mockRes = new EventEmitter();
    mockRes.headersSent = false;
    mockRes.writableEnded = false;
    mockRes.setTimeout = () => {};
    mockRes.writeHead = (code) => {
      statusCode = code;
      mockRes.headersSent = true;
      return mockRes;
    };
    mockRes.flushHeaders = () => {};
    mockRes.write = (chunk) => {
      chunks.push(Buffer.from(chunk));
      return true;
    };
    mockRes.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      mockRes.writableEnded = true;
      mockRes.emit("finish");
      mockRes.emit("close");
    };

    const fakeSurfaces = {
      replicas: 0,
      getSurface(actorId, type) {
        if (actorId === "bob-smith" && type === "browser") {
          return { actorId, type, replicas: this.replicas, status: "sleeping" };
        }
        return null;
      },
      async wakeBrowserSurface(actorId) {
        wakeCalls.push(actorId);
        this.replicas = 1;
        return { actorId, type: "browser", replicas: 1, status: "awake" };
      },
    };

    await handleActorBrowserMcpProxy(
      reqStream,
      mockRes,
      new URL("http://127.0.0.1:3220/internal/actor-browser-mcp/bob-smith"),
      {
        surfaces: fakeSurfaces,
        resolveUpstream: () => `http://127.0.0.1:${upstreamPort}/mcp`,
        wakeReadyTimeoutMs: 5000,
      },
    );

    assert.deepEqual(wakeCalls, ["bob-smith"]);
    assert.equal(statusCode, 200);
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.host, "localhost:9010");
  } finally {
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("ensureActorNativeHome and refreshProvisionedActorMcpConfigs rewrite browseros-neo to loopback actor proxy", async () => {
  const tmpHome = await fsp.mkdtemp(
    path.join(os.tmpdir(), "omos-actor-mcp-home-"),
  );
  try {
    const baseFx = path.join(tmpHome, ".fx");
    await fsp.mkdir(baseFx, { recursive: true });
    await fsp.writeFile(
      path.join(baseFx, "mcp.json"),
      JSON.stringify({
        mcp: {
          "browseros-neo": {
            type: "http",
            url: "http://127.0.0.1:9010/mcp",
            enabled: true,
            always_loaded: true,
            always_loaded_tools: ["run", "tabs", "snapshot"],
          },
          otherServer: {
            type: "http",
            url: "https://mcp.example.test/rpc",
            enabled: true,
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = { ...process.env, OMOS_GATEWAY_PORT: "3220" };
    assert.equal(
      buildActorBrowserMcpProxyUrl("alice-chen", env),
      "http://127.0.0.1:3220/internal/actor-browser-mcp/alice-chen",
    );

    // 1. Fresh scoped actor gets rewritten proxy URL instead of 127.0.0.1:9010.
    const aliceHome = await ensureActorNativeHome({
      actorId: "alice-chen",
      baseHomeDir: tmpHome,
      env,
    });
    const aliceMcpPath = path.join(aliceHome.fxDir, "mcp.json");
    const aliceMcp = JSON.parse(fs.readFileSync(aliceMcpPath, "utf8"));
    assert.equal(
      aliceMcp.mcp["browseros-neo"].url,
      "http://127.0.0.1:3220/internal/actor-browser-mcp/alice-chen",
    );
    assert.equal(
      aliceMcp.mcp.otherServer.url,
      "https://mcp.example.test/rpc",
    );

    // 2. Existing actor home still pointing at dead 127.0.0.1:9010 is migrated automatically.
    const bobFxDir = path.join(tmpHome, "actors", "bob-smith", ".fx");
    await fsp.mkdir(bobFxDir, { recursive: true });
    await fsp.writeFile(
      path.join(bobFxDir, "mcp.json"),
      JSON.stringify({
        mcp: {
          "browseros-neo": {
            type: "http",
            url: "http://127.0.0.1:9010/mcp",
            enabled: true,
          },
        },
      }),
      { mode: 0o600 },
    );

    const refreshed = refreshProvisionedActorMcpConfigs({
      baseHomeDir: tmpHome,
      env: { ...process.env, PORT: "3456" },
    });
    assert.equal(refreshed.scanned, 2);
    assert.equal(refreshed.updated, 2);

    const bobMcp = JSON.parse(
      fs.readFileSync(path.join(bobFxDir, "mcp.json"), "utf8"),
    );
    assert.equal(
      bobMcp.mcp["browseros-neo"].url,
      "http://127.0.0.1:3456/internal/actor-browser-mcp/bob-smith",
    );

    // Re-running with the same env is idempotent (0 writes).
    const secondPass = refreshProvisionedActorMcpConfigs({
      baseHomeDir: tmpHome,
      env: { ...process.env, PORT: "3456" },
    });
    assert.equal(secondPass.updated, 0);
  } finally {
    await fsp.rm(tmpHome, { recursive: true, force: true });
  }
});

test("WorkspaceBrowser in k8s-sandbox resolves legacy local-owner role=owner to active fleet owner pod while strictly isolating non-owners", async () => {
  const { WorkspaceBrowser } = await import("../src/workspace-browser.mjs");
  const probedUrls = [];
  const browser = new WorkspaceBrowser({
    origin: "http://127.0.0.1:6080",
    allowInternal: true,
    runnerMode: "k8s-sandbox",
    actorOriginTemplate:
      "http://neo-{actorId}.omos-sandboxes.svc.cluster.local:6080",
    resolveOwnerActorId: () => "founder-owner",
    env: {
      OMOS_RUNNER_MODE: "k8s-sandbox",
      OMOS_BROWSER_ALLOW_LOCAL_FALLBACK: "0",
      OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE:
        "http://neo-{actorId}.omos-sandboxes.svc.cluster.local:6080",
    },
    fetchImpl: async (url) => {
      const target = String(url);
      probedUrls.push(target);
      if (target.startsWith("http://neo-founder-owner.omos-sandboxes.svc.cluster.local:6080/")) {
        return { ok: true, body: { cancel: async () => {} } };
      }
      throw new Error("ECONNREFUSED");
    },
  });

  // 1. Legacy owner session (local-owner or null with actorRole="owner") resolves to active fleet owner's dedicated pod.
  const ownerFromLocal = await browser.resolveActiveBrowserTarget({
    actorId: "local-owner",
    actorRole: "owner",
  });
  assert.equal(ownerFromLocal.available, true);
  assert.equal(ownerFromLocal.dedicated, true);
  assert.equal(
    ownerFromLocal.targetOrigin,
    "http://neo-founder-owner.omos-sandboxes.svc.cluster.local:6080",
  );

  const ownerFromNull = await browser.resolveActiveBrowserTarget({
    actorId: null,
    actorRole: "owner",
  });
  assert.equal(ownerFromNull.available, true);
  assert.equal(ownerFromNull.dedicated, true);
  assert.equal(
    ownerFromNull.targetOrigin,
    "http://neo-founder-owner.omos-sandboxes.svc.cluster.local:6080",
  );
  assert.equal(
    browser.resolveActorBrowserMcpUrl("local-owner", { actorRole: "owner" }),
    "http://neo-founder-owner.omos-sandboxes.svc.cluster.local:9010/mcp",
  );

  // 2. Non-owner employees NEVER resolve to the owner's browser or local fallback.
  const memberTarget = await browser.resolveActiveBrowserTarget({
    actorId: "alice-chen",
    actorRole: "member",
  });
  assert.equal(memberTarget.available, false);
  assert.equal(memberTarget.fallback, false);
  assert.equal(
    memberTarget.targetOrigin,
    "http://neo-alice-chen.omos-sandboxes.svc.cluster.local:6080",
  );

  const spoofedMember = await browser.resolveActiveBrowserTarget({
    actorId: "local-owner",
    actorRole: "member",
  });
  assert.equal(spoofedMember.available, false);
  assert.equal(spoofedMember.fallback, false);
  assert.notEqual(
    spoofedMember.targetOrigin,
    "http://neo-founder-owner.omos-sandboxes.svc.cluster.local:6080",
  );
  assert.equal(
    probedUrls.some((u) => u.startsWith("http://127.0.0.1:6080")),
    false,
  );
});
