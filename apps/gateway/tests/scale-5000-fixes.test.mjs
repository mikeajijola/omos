import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createApplication } from "../src/application.mjs";
import {
  WorkspaceBrowser,
  resolveActorBrowserMcpUrl,
} from "../src/workspace-browser.mjs";
import { ActorMintService } from "../src/gateway/actor-mint.mjs";
import { K8sSandboxDispatcher } from "../src/gateway/sandbox-dispatcher.mjs";
import { SurfaceLifecycleManager } from "../src/gateway/surface-lifecycle.mjs";
import { CheckinScheduler } from "../src/gateway/checkin-scheduler.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";
import { sha } from "../src/compiler.mjs";

const root = path.resolve(import.meta.dirname, "..");

function makeTempDir(prefix = "omos-scale-5000-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest(
  port,
  { method = "GET", path: reqPath, headers = {}, body = null },
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

class ScaleMockNative extends EventEmitter {
  offline = false;
  counts = {
    fossilStatus: 0,
    fossilDefinition: 0,
    sessions: 0,
    sessionRead: 0,
    background: 0,
    status: 0,
    models: 0,
  };
  promptCalls = [];
  constructor({ tasks = [], files = [], delayMs = 0 } = {}) {
    super();
    this.tasks = tasks;
    this.files = files;
    this.delayMs = delayMs;
    this.sessions = new Map();
    this.counter = 0;
  }

  async _delay() {
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
  }

  async request(method, params, options = {}) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      this.counts.status += 1;
      return { model: "claude-sonnet-4", provider: "anthropic" };
    }
    if (method === "snapshot" && params?.action === "models") {
      this.counts.models += 1;
      return { models: [{ id: "claude-sonnet-4", source: "anthropic" }] };
    }
    if (method === "snapshot" && params?.action === "sessions") {
      this.counts.sessions += 1;
      await this._delay();
      return {
        sessions: [...this.sessions.values()].map((s) => ({
          id: s.id,
          title: s.title,
          created_at_ms: s.createdAtMs,
          updated_at_ms: s.updatedAtMs,
          history_len: s.history.length,
        })),
      };
    }
    if (method === "snapshot" && params?.action === "session") {
      this.counts.sessionRead += 1;
      const s = this.sessions.get(params.id);
      return {
        id: params.id,
        created_at_ms: s?.createdAtMs || Date.now(),
        updated_at_ms: s?.updatedAtMs || Date.now(),
        history: s?.history || [],
      };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      this.counts.fossilStatus += 1;
      await this._delay();
      return {
        trunk_revision: "a".repeat(40),
        tasks: this.tasks,
        files: this.files,
      };
    }
    if (method === "snapshot" && params?.action === "fossil.definition") {
      this.counts.fossilDefinition += 1;
      await this._delay();
      return {
        workspace_id: "ws-scale",
        trunk_revision: "a".repeat(40),
        model_data: { basis: { definition_hash: "d".repeat(64) } },
      };
    }
    if (method === "ui.inspect") {
      throw Object.assign(Error("UI not installed"), {
        code: "UiNotInstalled",
      });
    }
    if (method === "background") {
      this.counts.background += 1;
      return { workers: [] };
    }
    if (method === "prompt") {
      this.promptCalls.push({ params, options });
      const sessionId = params.session || `sess-${++this.counter}`;
      const now = Date.now();
      let rec = this.sessions.get(sessionId);
      if (!rec) {
        rec = {
          id: sessionId,
          title: params.text,
          createdAtMs: now,
          updatedAtMs: now,
          history: [],
        };
        this.sessions.set(sessionId, rec);
      }
      rec.updatedAtMs = now;
      rec.history.push({
        user: { text: params.text },
        assistant: `Reply: ${params.text}`,
      });
      const turnId =
        typeof options === "string"
          ? options
          : options?.id || `turn-${this.counter}`;
      this.emit("event", {
        turn: turnId,
        cursor: 1,
        data: { type: "session", session_id: sessionId },
      });
      this.emit("event", {
        turn: turnId,
        cursor: 2,
        data: { type: "text_delta", text: `Reply: ${params.text}` },
      });
      this.emit("event", {
        turn: turnId,
        cursor: 3,
        data: { type: "turn_end", exit_code: 0 },
      });
      return { accepted: true };
    }
    return {};
  }

  async close() {
    this.offline = true;
  }
}

async function bootstrapClient(app, host = null) {
  if (!app.server.listening) {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  }
  const { port } = app.server.address();
  const resolvedHost = host || `127.0.0.1:${port}`;
  const origin = host ? `https://${resolvedHost}` : `http://${resolvedHost}`;
  const shell = await rawHttpRequest(port, {
    path: "/",
    headers: {
      host: resolvedHost,
      ...(host ? { "x-forwarded-proto": "https" } : {}),
    },
  });
  assert.equal(shell.status, 200);
  const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
    ";",
  )[0];
  const csrf = JSON.parse(
    shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
  ).csrf;
  const clientId = randomUUID();

  const get = async (reqPath, extraHeaders = {}) => {
    const res = await rawHttpRequest(port, {
      method: "GET",
      path: reqPath,
      headers: {
        host: resolvedHost,
        cookie: cookiePair,
        "x-omos-client": clientId,
        ...extraHeaders,
      },
    });
    let json = null;
    if (
      res.text &&
      String(res.headers["content-type"] || "").includes("application/json")
    ) {
      json = JSON.parse(res.text);
    }
    return { ...res, json };
  };

  const bridge = async (
    { method = "GET", url, body = null },
    extraHeaders = {},
    overrideClient = clientId,
  ) => {
    const res = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host: resolvedHost,
        origin,
        cookie: cookiePair,
        "x-omos-csrf": csrf,
        "x-omos-client": overrideClient,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({
        method,
        url,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      }),
    });
    let json = null;
    if (
      res.text &&
      String(res.headers["content-type"] || "").includes("application/json")
    ) {
      json = JSON.parse(res.text);
    }
    return { ...res, json };
  };

  return { port, resolvedHost, origin, cookiePair, csrf, clientId, get, bridge };
}

test("1. Split /api/host/projection?split=1 (< 8 KB JSON) + immutable /api/host/bundle/<hash>.js & .css with 304 + browser-host.js syntax", async () => {
  const dir = makeTempDir();
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    install: false,
    publicOrigin: "https://workspace.scale.test",
    adminOrigin: "https://admin.scale.test",
    env: { ...process.env, HOME: dir },
    createClient: () => new ScaleMockNative(),
  });

  // Simulate a real ~2.7 MB React + CSS workspace bundle
  const bigScript = "window.__APP__=1;//" + "x".repeat(2_500_000);
  const bigCss = "body{margin:0}/* " + "y".repeat(200_000) + " */";
  const fakeBundle = {
    revision: "b".repeat(40),
    script: bigScript,
    css: bigCss,
    projection: { records: [] },
    sourceHash: "c".repeat(64),
    bundleHash: "d".repeat(64),
    workspace: "ws-scale",
  };
  app.artifacts.saved = fakeBundle;
  app.artifacts.current = fakeBundle;

  try {
    const client = await bootstrapClient(app, "workspace.scale.test");

    // 1a. Split projection returns tiny JSON (< 8 KB) with scriptUrl & cssUrl, ZERO duplicated 2.7 MB strings
    const splitRes = await client.get("/api/host/projection?split=1");
    assert.equal(splitRes.status, 200);
    assert.ok(
      Buffer.byteLength(splitRes.text, "utf8") < 8192,
      `Expected split projection < 8 KB, got ${Buffer.byteLength(splitRes.text, "utf8")} bytes`,
    );
    assert.equal(splitRes.json.script, undefined);
    assert.equal(splitRes.json.css, undefined);
    assert.match(
      splitRes.json.scriptUrl,
      /^\/api\/host\/bundle\/[a-f0-9]{16,64}\.js$/,
    );
    assert.match(
      splitRes.json.cssUrl,
      /^\/api\/host\/bundle\/[a-f0-9]{16,64}\.css$/,
    );

    // 1b. Immutable JS asset returns exact pre-encoded Buffer, immutable headers, and 304 on If-None-Match
    const jsRes = await client.get(splitRes.json.scriptUrl);
    assert.equal(jsRes.status, 200);
    assert.equal(
      jsRes.headers["content-type"],
      "application/javascript; charset=utf-8",
    );
    assert.equal(
      jsRes.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.equal(jsRes.headers["x-content-type-options"], "nosniff");
    assert.ok(jsRes.headers.etag);
    assert.equal(jsRes.text, bigScript);

    const js304 = await client.get(splitRes.json.scriptUrl, {
      "if-none-match": jsRes.headers.etag,
    });
    assert.equal(js304.status, 304);
    assert.equal(js304.text, "");

    // 1c. Immutable CSS asset returns exact Buffer, immutable headers, and 304 on If-None-Match
    const cssRes = await client.get(splitRes.json.cssUrl);
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers["content-type"], "text/css; charset=utf-8");
    assert.equal(
      cssRes.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.equal(cssRes.headers["x-content-type-options"], "nosniff");
    assert.equal(cssRes.text, bigCss);

    const css304 = await client.get(splitRes.json.cssUrl, {
      "if-none-match": cssRes.headers.etag,
    });
    assert.equal(css304.status, 304);
    assert.equal(css304.text, "");

    // 1d. Admin origin can also fetch split projection & immutable bundle assets
    const adminClient = await bootstrapClient(app, "admin.scale.test");
    const adminSplit = await adminClient.get("/api/host/projection?split=1");
    assert.equal(adminSplit.status, 200);
    assert.equal(adminSplit.json.bootstrap.surfaceMode, "admin");
    const adminJs = await adminClient.get(adminSplit.json.scriptUrl);
    assert.equal(adminJs.status, 200);
    assert.equal(adminJs.text.length, bigScript.length);

    // 1e. Legacy inline /api/host/projection (without ?split=1) still works for backward compatibility
    const legacyRes = await client.get("/api/host/projection");
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.json.script, bigScript);
    assert.equal(legacyRes.json.css, bigCss);

    // 1f. Verify browser-host.js AND its inline boot script parse cleanly with new Function(...)
    const hostSource = await fsp.readFile(
      path.join(root, "src/browser-host.js"),
      "utf8",
    );
    assert.match(hostSource, /api\("host\/projection\?split=1"\)/);
    assert.match(hostSource, /bundleAssetCache/);
    new Function(hostSource);
    const bootMatch = hostSource.match(/const boot = `([\s\S]*?)`;/);
    assert.ok(bootMatch, "boot template must exist in browser-host.js");
    const renderedBoot = bootMatch[1].replace(
      '${JSON.stringify(initial).replaceAll("<", "\\\\u003c")}',
      JSON.stringify({
        channel: "test-ch",
        route: "/chat",
        state: { theme: "light", showToolTraces: "false", model: null },
        projection: {},
        bootstrap: {},
      }),
    );
    new Function(renderedBoot);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Deterministic uiCookie & csrf survive simulated server restart when OMOS_GATEWAY_TOKEN is set + > 50 simultaneous client views (no 32-tab cap)", async () => {
  const dir = makeTempDir();
  const sharedEnv = {
    ...process.env,
    HOME: dir,
    OMOS_GATEWAY_TOKEN: "prod-cluster-shared-secret-5000",
  };

  const makeApp = () =>
    createApplication({
      binary: "/nonexistent/fx",
      project: path.join(dir, "project"),
      cacheRoot: path.join(dir, "cache"),
      repoDir: path.join(dir, "repos"),
      install: false,
      publicOrigin: "https://workspace.scale.test",
      env: sharedEnv,
      createClient: () => new ScaleMockNative(),
    });

  const app1 = await makeApp();
  let savedCookiePair;
  let savedCsrf;
  try {
    const client1 = await bootstrapClient(app1, "workspace.scale.test");
    savedCookiePair = client1.cookiePair;
    savedCsrf = client1.csrf;

    // Open 65 simultaneous distinct browser client views (> old 32-tab cap!)
    const clientIds = Array.from({ length: 65 }, () => randomUUID());
    const results = await Promise.all(
      clientIds.map((cid) =>
        client1.bridge({ url: "/api/timezone" }, {}, cid),
      ),
    );
    for (const r of results) {
      assert.equal(r.status, 200);
    }
    assert.equal(app1.views.size, 65);
  } finally {
    await app1.close();
  }

  // Simulate pod restart (brand new createApplication instance with same OMOS_GATEWAY_TOKEN)
  const app2 = await makeApp();
  try {
    await new Promise((resolve) => app2.server.listen(0, "127.0.0.1", resolve));
    const { port } = app2.server.address();

    // Existing browser tab's cookie + CSRF from app1 works IMMEDIATELY on app2 without 403!
    const afterRestart = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/bridge",
      headers: {
        host: "workspace.scale.test",
        origin: "https://workspace.scale.test",
        cookie: savedCookiePair,
        "x-omos-csrf": savedCsrf,
        "x-omos-client": randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ method: "GET", url: "/api/timezone" }),
    });
    assert.equal(afterRestart.status, 200);
    assert.ok(JSON.parse(afterRestart.text).timezone);
  } finally {
    await app2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Minting 1,000 actors in < 2s with lazy SandboxClaim (0 eager SandboxClaim calls) + ensureActorSandbox + debounced persistence flush & readback", async () => {
  const dir = makeTempDir();
  try {
    const k8sCalls = [];
    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "k8s-sandbox",
      namespace: "omos-sandboxes",
      apiUrl: "https://k8s.local",
      stateDir: dir,
      transport: async (url, init = {}) => {
        k8sCalls.push({ url, method: init.method });
        return {
          ok: true,
          status: 201,
          async text() {
            return JSON.stringify({ status: "ok" });
          },
        };
      },
    });
    const mintService = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
      env: { ...process.env, OMOS_PERSIST_DEBOUNCE_MS: "50" },
    });

    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      await mintService.mintActor({
        actorId: `emp-${String(i).padStart(4, "0")}`,
        name: `Employee ${i}`,
        email: `emp-${i}@scale.test`,
        role: "analyst",
        fleetRole: "member",
      });
    }
    const elapsedMs = performance.now() - t0;

    // 1,000 actors minted well under 2 seconds!
    assert.ok(
      elapsedMs < 2000,
      `Expected minting 1,000 actors < 2000ms, took ${elapsedMs.toFixed(1)}ms`,
    );
    // ZERO eager SandboxClaim calls during mint!
    assert.equal(k8sCalls.length, 0);
    assert.equal(dispatcher.listLeases().length, 0);
    assert.equal(mintService.getActor("emp-0999").sandboxClaimName, null);
    assert.equal(mintService.actors.size, 1000);

    // Coalesced persistence avoided 1,000 synchronous disk writes!
    assert.ok(
      mintService._actorsPersister.writeCount < 20,
      `Expected coalesced writes < 20, got ${mintService._actorsPersister.writeCount}`,
    );

    // Lazy sandbox claim on demand via ensureActorSandbox(actorId)
    const ensured = await mintService.ensureActorSandbox("emp-0042");
    assert.equal(ensured.alreadyProvisioned, false);
    assert.ok(ensured.sandbox.claimName);
    assert.equal(k8sCalls.length, 1);

    // Second ensureActorSandbox call reuses existing claim idempotently (no duplicate K8s call)
    const ensuredAgain = await mintService.ensureActorSandbox("emp-0042");
    assert.equal(ensuredAgain.alreadyProvisioned, true);
    assert.equal(k8sCalls.length, 1);

    // Flush and verify 100% accurate readback across restart
    mintService.flushSync();
    const reloaded = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
    });
    assert.equal(reloaded.actors.size, 1000);
    assert.equal(reloaded.getActor("emp-0000").email, "emp-0@scale.test");
    assert.equal(reloaded.getActor("emp-0999").email, "emp-999@scale.test");
    assert.equal(
      reloaded.getActor("emp-0042").sandboxClaimName,
      ensured.sandbox.claimName,
    );
    assert.equal(
      reloaded.findActorByChannel("email", "emp-777@scale.test")?.actorId,
      "emp-0777",
    );

    // Also verify CheckinScheduler coalesced persistence + flushSync readback
    const checkins = new CheckinScheduler({
      stateDir: dir,
      persistDebounceMs: 50,
    });
    for (let i = 0; i < 100; i++) {
      checkins.createCheckin({
        actorId: `emp-${String(i).padStart(4, "0")}`,
        title: `Check-in ${i}`,
        inMinutes: 30,
      });
    }
    checkins.flushSync();
    const reloadedCheckins = new CheckinScheduler({ stateDir: dir });
    assert.equal(
      reloadedCheckins.listCheckins({ actorId: "emp-0099" }).checkins.length,
      1,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Strict zero shared-browser fallback in k8s-sandbox mode (auto-wakes via surfaces, NEVER falls back to neo-0) + resolveActorBrowserMcpUrl", async () => {
  const dir = makeTempDir();
  // Start a healthy mock shared browser (neo-0) to prove employees NEVER fall back to it!
  const sharedNeo = http.createServer((req, res) =>
    res.writeHead(200).end("shared-neo-0"),
  );
  sharedNeo.on("upgrade", (req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n",
    );
    socket.end();
  });
  await new Promise((resolve) => sharedNeo.listen(0, "127.0.0.1", resolve));
  const sharedPort = sharedNeo.address().port;

  try {
    const wakeCalls = [];
    const surfaces = new SurfaceLifecycleManager({
      mode: "k8s-sandbox",
      namespace: "omos-system",
      stateDir: dir,
      apiUrl: "https://k8s.local",
      transport: async (url, init = {}) => {
        wakeCalls.push({ url, method: init.method });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ ok: true });
          },
        };
      },
    });

    const browser = new WorkspaceBrowser({
      origin: `http://127.0.0.1:${sharedPort}`,
      allowInternal: true,
      actorOriginTemplate: "http://neo-{actorId}.omos-system.svc.cluster.local:6080",
      runnerMode: "k8s-sandbox",
      surfaces,
      env: {
        OMOS_RUNNER_MODE: "k8s-sandbox",
        OMOS_SURFACE_NAMESPACE: "omos-system",
      },
      fetchImpl: async (url) => {
        // Dedicated neo-alex is sleeping (unreachable), while shared neo-0 WOULD return 200!
        if (String(url).includes("neo-alex")) {
          throw new Error("ECONNREFUSED");
        }
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });

    // 4a. Multiple concurrent status() calls return waking: true, NEVER fallback, and deduplicate wakeSurface!
    const [s1, s2, s3] = await Promise.all([
      browser.status({ actorId: "alex-chen" }),
      browser.status({ actorId: "alex-chen" }),
      browser.status({ actorId: "alex-chen", wake: true }),
    ]);
    for (const s of [s1, s2, s3]) {
      assert.equal(s.available, false);
      assert.equal(s.waking, true);
      assert.equal(s.fallback, false);
      assert.equal(s.isolation, "dedicated");
      assert.match(s.message, /Waking your dedicated private browser/i);
    }
    // Wait a tick for async wakeSurface to execute
    await new Promise((r) => setTimeout(r, 30));
    // SurfaceLifecycleManager provisioned + scaled neo-alex-chen ONCE (deduplicated across 3 probes)
    const surf = surfaces.getSurface("alex-chen", "browser");
    assert.ok(surf, "browser surface should be provisioned & waking");
    assert.equal(surf.status, "awake");
    assert.equal(surf.replicas, 1);

    // 4b. WebSocket upgrade in k8s-sandbox mode NEVER connects to shared neo-0 (returns 503 while waking)!
    const wsServer = http.createServer();
    wsServer.on("upgrade", (req, socket, head) => {
      browser.upgrade(req, socket, head, { actorId: "alex-chen" });
    });
    await new Promise((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
    const wsPort = wsServer.address().port;
    try {
      const wsResp = await new Promise((resolve, reject) => {
        const sock = net.connect(wsPort, "127.0.0.1", () => {
          sock.write(
            "GET /api/browser/desktop/websockify HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${wsPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\n\r\n",
          );
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (data.includes("\r\n\r\n")) {
            sock.destroy();
            resolve(data);
          }
        });
        sock.on("error", reject);
      });
      assert.match(wsResp, /^HTTP\/1\.1 503 Service Unavailable/);
    } finally {
      browser.close();
      wsServer.closeAllConnections?.();
      await new Promise((resolve) => wsServer.close(resolve));
    }

    // 4c. resolveActorBrowserMcpUrl returns isolated per-actor MCP URL in k8s-sandbox / templated mode
    assert.equal(
      resolveActorBrowserMcpUrl("alex-chen", {
        runnerMode: "k8s-sandbox",
        env: { OMOS_SURFACE_NAMESPACE: "omos-system" },
      }),
      "http://neo-alex-chen.omos-system.svc.cluster.local:9010/mcp",
    );
    assert.equal(
      browser.resolveActorBrowserMcpUrl("alice.sales"),
      "http://neo-alice-sales.omos-system.svc.cluster.local:9010/mcp",
    );
    assert.equal(
      resolveActorBrowserMcpUrl("alex-chen", {
        runnerMode: "local",
        env: {},
      }),
      null,
    );

    // 4d. SessionService.prompt forwards per-actor actorBrowserMcpUrl into native request
    const native = new ScaleMockNative();
    native.capabilities = ["actor_browser_mcp_v1"];
    const sessions = new SessionService(native, {
      runnerMode: "k8s-sandbox",
      env: {
        ...process.env,
        OMOS_RUNNER_MODE: "k8s-sandbox",
        OMOS_SURFACE_NAMESPACE: "omos-system",
        OMOS_SESSION_TITLES_PATH: path.join(dir, "titles.json"),
      },
    });
    const turn = await sessions.prompt({
      text: "Open CRM portal",
      actorId: "alex-chen",
      owner: "client-steve",
    });
    assert.equal(
      turn.actorBrowserMcpUrl,
      "http://neo-alex-chen.omos-system.svc.cluster.local:9010/mcp",
    );
    assert.equal(
      native.promptCalls[0].params.browser_mcp_url,
      "http://neo-alex-chen.omos-system.svc.cluster.local:9010/mcp",
    );
    assert.equal(
      native.promptCalls[0].options.actorBrowserMcpUrl,
      "http://neo-alex-chen.omos-system.svc.cluster.local:9010/mcp",
    );
  } finally {
    sharedNeo.closeAllConnections?.();
    await new Promise((resolve) => sharedNeo.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Coalesced native snapshot cache serves 200 concurrent /api/work, /api/conversations, and /api/native/context requests across distinct actors with 1 IPC call and 0 cross-actor leaks", async () => {
  const dir = makeTempDir();
  const native = new ScaleMockNative({
    delayMs: 25, // Artificial IPC latency so all 200 concurrent requests overlap in flight!
    files: [
      "memory/owner-confidential.md",
      "skills/legal-ops/SKILL.md",
      "documents/shared/company-handbook.md",
      "documents/actor-0-secret.md",
      "documents/actor-1-secret.md",
      "documents/actor-2-secret.md",
    ],
    tasks: [],
  });

  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: dir,
      OMOS_SNAPSHOT_CACHE_MS: "2000",
      OMOS_WORK_CACHE_MS: "2000",
    },
    createClient: () => native,
  });

  try {
    const client = await bootstrapClient(app);

    // Seed 3 distinct employees with private sessions, tasks, and personal memory
    const seededActors = ["actor-0", "actor-1", "actor-2"];
    const convoByActor = new Map();
    for (const actorId of seededActors) {
      const headers = {
        "x-omos-actor-id": actorId,
        "x-omos-actor-name": `User ${actorId}`,
        "x-omos-actor-role": "member",
      };
      await client.bridge(
        {
          method: "POST",
          url: "/api/chat",
          body: { text: `Private task for ${actorId}` },
        },
        headers,
      );
      const listRes = await client.bridge({ url: "/api/conversations" }, headers);
      convoByActor.set(actorId, listRes.json.conversations[0].id);

      await client.bridge(
        {
          method: "POST",
          url: "/api/native/context/memory",
          body: {
            filename: `${actorId}-notes.md`,
            content: `Private memory for ${actorId}`,
          },
        },
        headers,
      );
    }

    native.tasks = seededActors.map((actorId) => ({
      id: `task-${actorId}`,
      state: "accepted",
      session: sha(convoByActor.get(actorId)),
      created_at_ms: Date.now(),
      definition: { objective: `Confidential ${actorId} work`, version: 1 },
      documents: [`documents/${actorId}-secret.md`],
    }));

    // Invalidate caches & reset counters right before the 200-request burst!
    native.emit("event", { data: { type: "reset_for_burst" } });
    native.counts.fossilStatus = 0;
    native.counts.sessions = 0;
    native.counts.sessionRead = 0;

    // Fire 200 concurrent requests across 200 distinct actor scopes (hitting /api/work, /api/conversations, /api/native/context)
    const burst = [];
    for (let i = 0; i < 200; i++) {
      const actorId = i < 3 ? seededActors[i] : `actor-${i}`;
      const headers = {
        "x-omos-actor-id": actorId,
        "x-omos-actor-name": `User ${actorId}`,
        "x-omos-actor-role": "member",
      };
      const targetUrl =
        i % 3 === 0
          ? "/api/work"
          : i % 3 === 1
            ? "/api/conversations"
            : "/api/native/context";
      burst.push(
        client.bridge({ url: targetUrl }, headers).then((res) => ({
          actorId,
          targetUrl,
          res,
        })),
      );
    }

    const results = await Promise.all(burst);

    // Every single one of the 200 concurrent requests succeeded!
    for (const { actorId, targetUrl, res } of results) {
      assert.equal(res.status, 200, `${targetUrl} failed for ${actorId}`);
      if (targetUrl === "/api/work") {
        const workIds = res.json.nodes
          .filter((n) => n.kind === "work")
          .map((n) => n.id);
        const artifactPaths = res.json.nodes
          .filter((n) => n.kind === "artifact")
          .map((n) => n.content.path);
        if (actorId === "actor-0") {
          assert.deepEqual(workIds, ["task-actor-0"]);
          assert.ok(artifactPaths.includes("documents/actor-0-secret.md"));
          assert.ok(!artifactPaths.includes("documents/actor-1-secret.md"));
          assert.ok(!artifactPaths.includes("documents/actor-2-secret.md"));
        } else if (!seededActors.includes(actorId)) {
          assert.deepEqual(workIds, []);
          assert.deepEqual(artifactPaths, [
            "documents/shared/company-handbook.md",
          ]);
        }
      } else if (targetUrl === "/api/conversations") {
        const ids = res.json.conversations.map((c) => c.id);
        if (seededActors.includes(actorId)) {
          assert.deepEqual(ids, [convoByActor.get(actorId)]);
        } else {
          assert.deepEqual(ids, []);
        }
      } else if (targetUrl === "/api/native/context") {
        const memPaths = res.json.memory.map((m) => m.path);
        assert.ok(!memPaths.includes("memory/owner-confidential.md"));
        if (seededActors.includes(actorId)) {
          assert.deepEqual(memPaths, [`memory/${actorId}-notes.md`]);
        } else {
          assert.deepEqual(memPaths, []);
        }
        assert.equal(res.json.skills.length, 1);
      }
    }

    // CRITICAL SCALING ASSERTION: 200 concurrent multi-actor requests coalesced to ONLY 1 IPC call each!
    assert.equal(
      native.counts.fossilStatus,
      1,
      `Expected 1 coalesced fossil.status IPC call across 200 requests, got ${native.counts.fossilStatus}`,
    );
    assert.equal(
      native.counts.sessions,
      1,
      `Expected 1 coalesced sessions IPC call across 200 requests, got ${native.counts.sessions}`,
    );
    // Foreign sessions were NEVER hydrated!
    assert.equal(
      native.counts.sessionRead,
      0,
      `Expected 0 foreign session hydration calls, got ${native.counts.sessionRead}`,
    );
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
