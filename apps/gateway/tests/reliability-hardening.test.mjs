import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { createApplication } from "../src/application.mjs";
import { buildNeoSurfaceManifests } from "../src/gateway/surface-lifecycle.mjs";
import { scheduleBridge } from "../src/schedule-bridge.mjs";
import { FOSSIL_MAX_BUFFER } from "../src/gateway/company-control-plane.mjs";
import { eventStream } from "../src/gateway/routes.mjs";
import {
  pruneUiHostLogs,
  UI_HOST_LOG_MAX_BYTES,
  UI_HOST_LOG_MAX_AGE_MS,
} from "../src/gateway/actor-workspace.mjs";

const GATEWAY_ROOT = path.resolve(import.meta.dirname, "..");

class MockNativeClient extends EventEmitter {
  constructor({ scheduleSeriesError = null } = {}) {
    super();
    this.calls = [];
    this.offline = false;
    this.scheduleSeriesError = scheduleSeriesError;
  }

  async request(method, params) {
    this.calls.push({ method, params });
    if (method === "initialize") {
      return {
        version: "omos.ui-host/v1",
        workspace: "test-ws",
        provider: "mock",
        model: "mock-model",
        capabilities: [],
      };
    }
    if (method === "snapshot") {
      if (params?.action === "status") {
        return {
          workspace: "test-ws",
          revision: "rev-1",
          provider: "mock",
          model: "mock-model",
        };
      }
      if (params?.action === "models") {
        return { models: [{ id: "mock-model", source: "mock" }] };
      }
      if (params?.action === "ui_source") {
        return { revision: "rev-1", files: {} };
      }
      if (params?.action === "sessions") {
        return { sessions: [] };
      }
      return {};
    }
    if (method === "background") {
      return { workers: [], next_offset: null };
    }
    if (method === "schedule-series") {
      if (this.scheduleSeriesError) throw this.scheduleSeriesError;
      return { version: "omos.schedule-series/v1", revision: "rev-1", series: [] };
    }
    return {};
  }

  async close() {
    this.offline = true;
  }
}

function makeTempDir(prefix = "omos-reliability-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("HTTP server configures keepAliveTimeout >= 120s and headersTimeout > keepAliveTimeout", async () => {
  const tmpDir = makeTempDir();
  const mockClient = new MockNativeClient();
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "test-bearer-token",
    createClient: () => mockClient,
  });
  try {
    assert.ok(
      app.server.keepAliveTimeout >= 120_000,
      `Expected keepAliveTimeout >= 120000, got ${app.server.keepAliveTimeout}`,
    );
    assert.ok(
      app.server.headersTimeout > app.server.keepAliveTimeout,
      `Expected headersTimeout (${app.server.headersTimeout}) > keepAliveTimeout (${app.server.keepAliveTimeout})`,
    );
    assert.equal(app.server.keepAliveTimeout, 125_000);
    assert.equal(app.server.headersTimeout, 130_000);

    // Also verify standalone bin/gateway.mjs sets identical keepalive timeouts.
    const standaloneSrc = fs.readFileSync(
      path.join(GATEWAY_ROOT, "bin/gateway.mjs"),
      "utf8",
    );
    assert.match(standaloneSrc, /server\.keepAliveTimeout\s*=\s*125_000/);
    assert.match(standaloneSrc, /server\.headersTimeout\s*=\s*130_000/);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildNeoSurfaceManifests enables permanent BrowserOS neo tab persistence across all 3 causes", () => {
  const manifests = buildNeoSurfaceManifests({
    actorId: "employee-jane",
    namespace: "omos-sandboxes",
  });
  const container = manifests.statefulSet.spec.template.spec.containers[0];
  const startupScript = container.args.join("\n");
  const envMap = new Map((container.env || []).map((e) => [e.name, e.value]));

  // Cause A: Disable task cleanup tip in agent settings PUT.
  assert.ok(
    startupScript.includes('"humanHelpEnabled":false,"taskCleanupTipEnabled":false'),
    "Expected agent settings PUT to set taskCleanupTipEnabled:false alongside humanHelpEnabled:false",
  );

  // Cause B: Persistent neo.toml disabling 60-minute automatic tab cleanup via BROWSERCLAW_CONFIG_FILE.
  assert.equal(
    envMap.get("BROWSERCLAW_CONFIG_FILE"),
    "/data/home/.config/browserclaw/neo.toml",
  );
  assert.ok(
    startupScript.includes("BROWSERCLAW_CONFIG_FILE=/data/home/.config/browserclaw/neo.toml"),
  );
  assert.ok(startupScript.includes("/data/home/.config/browserclaw/neo.toml"));
  assert.match(startupScript, /close_after_minutes\s*=\s*\d+/);

  // Cause C: Restore session Preferences, --restore-last-session flag, and graceful preStop hook.
  assert.ok(startupScript.includes("/data/profile/Default/Preferences"));
  assert.ok(startupScript.includes("restore_on_startup = 1"));
  assert.ok(startupScript.includes('exit_type = "Normal"'));
  assert.ok(startupScript.includes("exited_cleanly = true"));
  assert.ok(startupScript.includes("--restore-last-session"));

  const preStopCmd = container.lifecycle?.preStop?.exec?.command;
  assert.ok(Array.isArray(preStopCmd), "Expected container lifecycle.preStop.exec.command");
  const preStopJoined = preStopCmd.join(" ");
  assert.ok(
    preStopJoined.includes("/usr/local/bin/neo-quit 9110"),
    `Expected preStop hook to call /usr/local/bin/neo-quit 9110, got: ${preStopJoined}`,
  );
});

test("GET /api/native/schedule-series returns 200 { series: [], supported: false } on UnsupportedUiMethod (direct, bridge, and unit)", async () => {
  const unsupportedErr = Object.assign(
    new Error("UnsupportedUiMethod: schedule-series"),
    { code: "UnsupportedUiMethod" },
  );

  // 1. Direct scheduleBridge unit call.
  const unitResult = await scheduleBridge(
    {
      async request() {
        throw unsupportedErr;
      },
    },
    {
      method: "GET",
      url: new URL(
        "/api/native/schedule-series?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z",
        "http://workspace.invalid",
      ),
      data: {},
    },
  );
  assert.deepEqual(unitResult.series, []);
  assert.equal(unitResult.supported, false);

  // 2. Full HTTP server: direct bearer GET + browser POST /api/bridge.
  const tmpDir = makeTempDir();
  const mockClient = new MockNativeClient({
    scheduleSeriesError: unsupportedErr,
  });
  const token = "schedule-series-test-token";
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token,
    createClient: () => mockClient,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Direct bearer-authenticated GET /api/native/schedule-series
    const directRes = await fetch(
      `${baseUrl}/api/native/schedule-series?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z`,
      {
        headers: {
          authorization: `Bearer ${token}`,
        },
      },
    );
    assert.equal(directRes.status, 200);
    const directJson = await directRes.json();
    assert.deepEqual(directJson.series, []);
    assert.equal(directJson.supported, false);

    // Fetch browser shell to establish cookie + CSRF token for /api/bridge
    const shellRes = await fetch(`${baseUrl}/`, {
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(shellRes.status, 200);
    const html = await shellRes.text();
    const rawCookies = shellRes.headers.getSetCookie
      ? shellRes.headers.getSetCookie()
      : [shellRes.headers.get("set-cookie") || ""];
    const cookieHeader = rawCookies
      .map((c) => c.split(";")[0])
      .filter(Boolean)
      .join("; ");
    const csrfMatch = /"csrf":"([^"]+)"/.exec(html);
    assert.ok(csrfMatch?.[1], "Expected CSRF token in host document");

    // Browser POST /api/bridge -> GET /api/native/schedule-series
    const bridgeRes = await fetch(`${baseUrl}/api/bridge`, {
      method: "POST",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: baseUrl,
        cookie: cookieHeader,
        "x-omos-client": "11111111-1111-4111-8111-111111111111",
        "x-omos-csrf": csrfMatch[1],
        "content-type": "application/json",
      },
      body: JSON.stringify({
        method: "GET",
        url: "/api/native/schedule-series?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z",
      }),
    });
    assert.equal(bridgeRes.status, 200);
    const bridgeJson = await bridgeRes.json();
    assert.deepEqual(bridgeJson.series, []);
    assert.equal(bridgeJson.supported, false);

    // Browser cookie-authenticated direct GET /api/native/schedule-series
    const cookieDirectRes = await fetch(
      `${baseUrl}/api/native/schedule-series?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z`,
      {
        headers: {
          host: `127.0.0.1:${port}`,
          cookie: cookieHeader,
          "x-omos-client": "11111111-1111-4111-8111-111111111111",
        },
      },
    );
    assert.equal(cookieDirectRes.status, 200);
    const cookieDirectJson = await cookieDirectRes.json();
    assert.deepEqual(cookieDirectJson.series, []);
    assert.equal(cookieDirectJson.supported, false);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("company-control-plane passes 32 MiB maxBuffer to all fossil execFileAsync calls", () => {
  assert.equal(FOSSIL_MAX_BUFFER, 32 * 1024 * 1024);
  const src = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/gateway/company-control-plane.mjs"),
    "utf8",
  );
  const execCalls = src.match(/await execFileAsync\([\s\S]*?\);/g) || [];
  assert.ok(execCalls.length >= 6, `Expected >= 6 execFileAsync calls, found ${execCalls.length}`);
  for (const call of execCalls) {
    assert.ok(
      call.includes("maxBuffer: FOSSIL_MAX_BUFFER"),
      `execFileAsync call missing maxBuffer: FOSSIL_MAX_BUFFER:\n${call}`,
    );
  }
});

test("eventStream emits SSE keepalive heartbeats and clears interval on close", async () => {
  const chunks = [];
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = () => {};
  res.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
  };

  const sessions = new EventEmitter();
  sessions.envelope = () => null;
  sessions.message = () => ({});
  const turn = {
    id: "turn-hb-1",
    session: "sess-hb-1",
    status: "running",
    events: [],
    pending: [],
    text: "",
    tools: [],
  };

  eventStream({}, res, "sess-hb-1", turn, sessions, {
    heartbeatIntervalMs: 25,
  });

  await new Promise((resolve) => setTimeout(resolve, 90));
  const keepalivesBeforeClose = chunks.filter((c) => c === ": keepalive\n\n").length;
  assert.ok(
    keepalivesBeforeClose >= 2,
    `Expected >= 2 keepalive frames, got ${keepalivesBeforeClose}`,
  );

  res.emit("close");
  const countAtClose = chunks.filter((c) => c === ": keepalive\n\n").length;
  await new Promise((resolve) => setTimeout(resolve, 70));
  const countAfterClose = chunks.filter((c) => c === ": keepalive\n\n").length;
  assert.equal(countAfterClose, countAtClose, "Heartbeat timer must stop after close");
});

test("pruneUiHostLogs removes oversized (>25 MiB) and stale (>7d) ndjson files while keeping recent small files", async () => {
  const tmpDir = makeTempDir("omos-log-prune-");
  try {
    const hostLogDir = path.join(tmpDir, ".fx", "ui-host");
    const actorLogDir = path.join(tmpDir, "actors", "alice", ".fx", "ui-host");
    fs.mkdirSync(hostLogDir, { recursive: true });
    fs.mkdirSync(actorLogDir, { recursive: true });

    const now = Date.now();
    const recentSmall = path.join(hostLogDir, "recent.ndjson");
    const staleOld = path.join(hostLogDir, "stale.ndjson");
    const nonNdjson = path.join(hostLogDir, "keep.txt");
    const actorOversized = path.join(actorLogDir, "huge.ndjson");

    fs.writeFileSync(recentSmall, '{"ok":true}\n');
    fs.writeFileSync(staleOld, '{"old":true}\n');
    fs.writeFileSync(nonNdjson, "keep me");
    fs.writeFileSync(actorOversized, "x".repeat(2048));

    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(staleOld, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(nonNdjson, eightDaysAgo, eightDaysAgo);

    assert.equal(UI_HOST_LOG_MAX_BYTES, 25 * 1024 * 1024);
    assert.equal(UI_HOST_LOG_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);

    // Use a small maxBytes override in test to avoid writing 26 MiB to disk.
    const report = pruneUiHostLogs({
      baseHomeDir: tmpDir,
      maxBytes: 1024,
      maxAgeMs: UI_HOST_LOG_MAX_AGE_MS,
      now,
    });

    assert.equal(report.scanned, 3);
    assert.equal(report.removed, 2);
    assert.equal(fs.existsSync(recentSmall), true);
    assert.equal(fs.existsSync(nonNdjson), true);
    assert.equal(fs.existsSync(staleOld), false);
    assert.equal(fs.existsSync(actorOversized), false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Dockerfile.gateway installs tini and uses it as PID 1 entrypoint", () => {
  const dockerfile = fs.readFileSync(
    path.join(GATEWAY_ROOT, "Dockerfile.gateway"),
    "utf8",
  );
  assert.match(dockerfile, /\btini\b/);
  assert.ok(
    dockerfile.includes('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]'),
    "Expected tini PID 1 ENTRYPOINT in Dockerfile.gateway",
  );
});

test("adaptive background polling stays idle instead of hammering native background.list every 1s", async () => {
  const tmpDir = makeTempDir("omos-adaptive-poll-");
  const mockClient = new MockNativeClient();
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "adaptive-poll-token",
    createClient: () => mockClient,
  });
  try {
    const initialBgCalls = mockClient.calls.filter(
      (c) => c.method === "background",
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const afterIdleBgCalls = mockClient.calls.filter(
      (c) => c.method === "background",
    ).length;
    assert.equal(
      afterIdleBgCalls,
      initialBgCalls,
      "Expected 0 idle background polls in 1.5s (25s idle interval instead of 1s storm)",
    );
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
