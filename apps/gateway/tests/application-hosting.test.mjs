import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApplication } from "../src/application.mjs";
import { WorkspaceBrowser } from "../src/workspace-browser.mjs";

class FakeNativeClient extends EventEmitter {
  offline = false;
  async request(method, params) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "sessions")
      return { sessions: [] };
    if (method === "snapshot" && params?.action === "session")
      return { history: [] };
    if (method === "snapshot" && params?.action === "fossil.status")
      return { trunk_revision: "0".repeat(40), tasks: [], files: [] };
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

test("createApplication serves Bearer gateway API routes alongside cookie-authenticated browser UI behind TLS proxy", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omos-ui-hosting-"));
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(tmp, "project"),
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    token: "super-secret-gateway-token",
    publicOrigin: "https://sandbox.example.test/",
    env: {
      ...process.env,
      HOME: tmp,
      OMOS_BROWSER_VIEWER_ORIGIN: "http://neo:6080",
    },
    createClient: () => new FakeNativeClient(),
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  try {
    // 1. Bearer-authenticated /api/host/branches works even with internal Docker Host header and no cookies
    const branches = await rawHttpRequest(port, {
      path: "/api/host/branches?repo=tg-owner",
      headers: {
        host: "gateway:3220",
        authorization: "Bearer super-secret-gateway-token",
      },
    });
    assert.equal(branches.status, 200);
    const branchesJson = JSON.parse(branches.text);
    assert.equal(branchesJson.repoId, "tg-owner");
    assert.ok(Array.isArray(branchesJson.branches));

    // 2. Bearer-authenticated /api/host/agent works without browser cookies
    const agent = await rawHttpRequest(port, {
      path: "/api/host/agent",
      headers: {
        host: "gateway:3220",
        authorization: "Bearer super-secret-gateway-token",
      },
    });
    assert.equal(agent.status, 200);
    assert.equal(JSON.parse(agent.text).status, "idle");

    // 3. Invalid Bearer token on gateway routes returns 401
    const badBearer = await rawHttpRequest(port, {
      path: "/api/host/branches",
      headers: {
        host: "gateway:3220",
        authorization: "Bearer wrong-token",
      },
    });
    assert.equal(badBearer.status, 401);

    // 4. Unauthenticated /api/* requests are rejected with 403
    const unauth = await rawHttpRequest(port, {
      path: "/api/host/branches",
      headers: { host: "127.0.0.1:" + port },
    });
    assert.equal(unauth.status, 403);

    const unauthHost = await rawHttpRequest(port, {
      path: "/api/host/agent",
      headers: { host: "evil.example.com" },
    });
    assert.equal(unauthHost.status, 403);

    // 5. Full HTML UI shell is served at / behind Caddy TLS reverse proxy (sets HttpOnly + Secure cookie)
    const shell = await rawHttpRequest(port, {
      path: "/",
      headers: {
        host: "sandbox.example.test",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(shell.status, 200);
    assert.match(shell.headers["content-type"], /text\/html/);
    assert.match(shell.text, /<title>omniseedos<\/title>/);
    const setCookie = String(shell.headers["set-cookie"]?.[0] || "");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Secure/);

    const cookiePair = setCookie.split(";")[0];
    const csrf = JSON.parse(
      shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;

    // 6. Browser client with cookie + CSRF + public Origin accesses /api/host/* behind proxy
    const browserGet = await rawHttpRequest(port, {
      path: "/api/host/branches",
      headers: {
        host: "sandbox.example.test",
        cookie: `omos_neo_auth=abc==; ${cookiePair}`,
        "x-omos-client": "11111111-1111-4111-8111-111111111111",
      },
    });
    assert.equal(browserGet.status, 200);

    const browserPost = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/state",
      headers: {
        host: "sandbox.example.test",
        origin: "https://sandbox.example.test",
        cookie: cookiePair,
        "x-omos-client": "11111111-1111-4111-8111-111111111111",
        "x-omos-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(browserPost.status, 200);
    assert.deepEqual(JSON.parse(browserPost.text), { ok: true });

    // 7. Kubelet pod-IP HTTP health probe succeeds with zero cookies/CSRF/Bearer
    const kubeHealth = await rawHttpRequest(port, {
      path: "/api/host/health",
      headers: { host: "10.42.0.15:3220" },
    });
    assert.equal(kubeHealth.status, 200);
    const kubeHealthBody = JSON.parse(kubeHealth.text);
    assert.equal(kubeHealthBody.ok, true);
    assert.equal(kubeHealthBody.status, "ready");
    assert.equal(kubeHealthBody.runnerMode, "local");
  } finally {
    await app.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("WorkspaceBrowser permits explicit internal Docker origins while rejecting public origins", () => {
  const internal = new WorkspaceBrowser({
    origin: "http://neo:6080",
    allowInternal: true,
  });
  assert.equal(internal.origin.href, "http://neo:6080/");

  assert.throws(
    () => new WorkspaceBrowser({ origin: "http://neo:6080" }),
    /loopback/,
  );
  assert.throws(
    () =>
      new WorkspaceBrowser({
        origin: "http://example.com:6080",
        allowInternal: true,
      }),
    /loopback/,
  );
  assert.throws(
    () =>
      new WorkspaceBrowser({
        origin: "https://neo:6080",
        allowInternal: true,
      }),
    /loopback/,
  );
});
