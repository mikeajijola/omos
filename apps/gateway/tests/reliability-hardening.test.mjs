import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { build as esbuild } from "esbuild";

import { createApplication } from "../src/application.mjs";
import { buildNeoSurfaceManifests } from "../src/gateway/surface-lifecycle.mjs";
import { scheduleBridge } from "../src/schedule-bridge.mjs";
import {
  CompanyControlPlane,
  DEFINITION_PROPOSE_RETRY_DELAY_MS,
  FOSSIL_MAX_BUFFER,
  canonicalJsonStringify,
  shouldProposePersonalDefinition,
} from "../src/gateway/company-control-plane.mjs";
import { eventStream } from "../src/gateway/routes.mjs";
import {
  pruneUiHostLogs,
  UI_HOST_LOG_MAX_BYTES,
  UI_HOST_LOG_MAX_AGE_MS,
  UI_HOST_REPLAY_MAX_BYTES,
  UI_HOST_ACTIVE_GRACE_MS,
  UI_HOST_LOG_MAX_DEPTH,
} from "../src/gateway/actor-workspace.mjs";

const execFileAsync = promisify(execFile);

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
    const fifteenMinutesAgo = new Date(now - 15 * 60 * 1000);
    fs.utimesSync(staleOld, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(nonNdjson, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(actorOversized, fifteenMinutesAgo, fifteenMinutesAgo);

    assert.equal(UI_HOST_LOG_MAX_BYTES, 25 * 1024 * 1024);
    assert.equal(UI_HOST_LOG_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(UI_HOST_REPLAY_MAX_BYTES, 50 * 1024 * 1024);
    assert.equal(UI_HOST_ACTIVE_GRACE_MS, 10 * 60 * 1000);
    assert.equal(UI_HOST_LOG_MAX_DEPTH, 2);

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

test("pruneUiHostLogs recurses into .fx/ui-host/<hash>/*.ndjson and prunes fx-command-replay-*.bin while preserving active (<10m) and .fossil files", async () => {
  const tmpDir = makeTempDir("omos-log-prune-r2-");
  try {
    const now = Date.now();
    const fifteenMinutesAgo = new Date(now - 15 * 60 * 1000);
    const twoMinutesAgo = new Date(now - 2 * 60 * 1000);
    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);

    // Actor nested .fx/ui-host/<workspace-hash>/*.ndjson (depth 1 & depth 2) plus depth 3 cap check
    const actorFx = path.join(tmpDir, "actors", "bob", ".fx");
    const hashDir = path.join(actorFx, "ui-host", "ws-hash-abc123");
    const depth2Dir = path.join(hashDir, "nested");
    const depth3Dir = path.join(depth2Dir, "too-deep");
    const replayDir = path.join(actorFx, "command-replay");
    const sessionToolResults = path.join(actorFx, "sessions", "sess-1", "tool-results");
    const instancesDir = path.join(actorFx, "instances");
    for (const d of [depth3Dir, replayDir, sessionToolResults, instancesDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const hugeCrashedLog = path.join(hashDir, "crashed-935mb.ndjson");
    const activeHugeLog = path.join(hashDir, "active-live.ndjson");
    const depth2StaleLog = path.join(depth2Dir, "old-depth2.ndjson");
    const depth3Untouched = path.join(depth3Dir, "deep.ndjson");

    const directReplayOversized = path.join(actorFx, "fx-command-replay-001.bin");
    const dirReplayStale = path.join(replayDir, "fx-command-replay-002.bin");
    const dirReplayActive = path.join(replayDir, "fx-command-replay-active.bin");
    const sessionToolOversized = path.join(sessionToolResults, "fx-command-replay-tool.bin");
    const sessionToolSmallRecent = path.join(sessionToolResults, "small-tool.bin");

    // Protected .fossil files (including a .fossil placed inside tool-results!)
    const personalFossil = path.join(instancesDir, "personal.fossil");
    const rogueFossil = path.join(sessionToolResults, "never-delete.fossil");
    const rogueFossilWal = path.join(sessionToolResults, "never-delete.fossil-wal");

    fs.writeFileSync(hugeCrashedLog, "x".repeat(2048));
    fs.writeFileSync(activeHugeLog, "x".repeat(2048));
    fs.writeFileSync(depth2StaleLog, '{"old":true}\n');
    fs.writeFileSync(depth3Untouched, "x".repeat(2048));
    fs.writeFileSync(directReplayOversized, "r".repeat(4096));
    fs.writeFileSync(dirReplayStale, "r".repeat(64));
    fs.writeFileSync(dirReplayActive, "r".repeat(4096));
    fs.writeFileSync(sessionToolOversized, "t".repeat(4096));
    fs.writeFileSync(sessionToolSmallRecent, "t".repeat(64));
    fs.writeFileSync(personalFossil, "f".repeat(8192));
    fs.writeFileSync(rogueFossil, "f".repeat(8192));
    fs.writeFileSync(rogueFossilWal, "f".repeat(8192));

    fs.utimesSync(hugeCrashedLog, fifteenMinutesAgo, fifteenMinutesAgo);
    fs.utimesSync(activeHugeLog, twoMinutesAgo, twoMinutesAgo);
    fs.utimesSync(depth2StaleLog, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(depth3Untouched, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(directReplayOversized, fifteenMinutesAgo, fifteenMinutesAgo);
    fs.utimesSync(dirReplayStale, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(dirReplayActive, twoMinutesAgo, twoMinutesAgo);
    fs.utimesSync(sessionToolOversized, fifteenMinutesAgo, fifteenMinutesAgo);
    fs.utimesSync(sessionToolSmallRecent, fifteenMinutesAgo, fifteenMinutesAgo);
    fs.utimesSync(personalFossil, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(rogueFossil, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(rogueFossilWal, eightDaysAgo, eightDaysAgo);

    const report = pruneUiHostLogs({
      baseHomeDir: tmpDir,
      maxBytes: 1024,
      replayMaxBytes: 2048,
      maxAgeMs: UI_HOST_LOG_MAX_AGE_MS,
      now,
    });

    // Pruned: hugeCrashedLog, depth2StaleLog, directReplayOversized, dirReplayStale, sessionToolOversized
    assert.equal(report.removed, 5);
    assert.equal(fs.existsSync(hugeCrashedLog), false);
    assert.equal(fs.existsSync(depth2StaleLog), false);
    assert.equal(fs.existsSync(directReplayOversized), false);
    assert.equal(fs.existsSync(dirReplayStale), false);
    assert.equal(fs.existsSync(sessionToolOversized), false);

    // Preserved: active (<10m) oversized files, depth-3 cap file, small recent tool result, and all .fossil DB files
    assert.equal(fs.existsSync(activeHugeLog), true);
    assert.equal(fs.existsSync(dirReplayActive), true);
    assert.equal(fs.existsSync(depth3Untouched), true);
    assert.equal(fs.existsSync(sessionToolSmallRecent), true);
    assert.equal(fs.existsSync(personalFossil), true);
    assert.equal(fs.existsSync(rogueFossil), true);
    assert.equal(fs.existsSync(rogueFossilWal), true);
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

test("OnboardingBanner throttles probeSteps across rapid route changes (>=30s cooldown) and avoids re-probing on omos:host-event ticks", async () => {
  const cacheDir = path.join(GATEWAY_ROOT, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(
    path.join(cacheDir, "omos-onboarding-throttle-"),
  );
  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  globalThis.__OMOS_INITIAL__ = {
    channel: "onboarding-throttle-test",
    route: "/chat",
    state: {},
    projection: { records: [] },
    bootstrap: {
      session: { userId: "member-1", name: "Member One", role: "member" },
    },
  };
  globalThis.parent = { postMessage() {} };
  globalThis.addEventListener = () => {};
  try {
    const out = await esbuild({
      entryPoints: [
        path.join(
          GATEWAY_ROOT,
          "template/src/components/native/onboarding-banner.tsx",
        ),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      packages: "external",
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
      loader: { ".css": "empty" },
    });
    const modPath = path.join(tmpDir, "onboarding-banner.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const {
      ONBOARDING_PROBE_COOLDOWN_MS,
      createOnboardingProbeThrottle,
    } = await import(pathToFileURL(modPath));

    assert.ok(
      ONBOARDING_PROBE_COOLDOWN_MS >= 30_000,
      `Expected cooldown >= 30000ms, got ${ONBOARDING_PROBE_COOLDOWN_MS}`,
    );

    const throttle = createOnboardingProbeThrottle(ONBOARDING_PROBE_COOLDOWN_MS);
    let probesFired = 0;
    const simulateAutoProbe = (now) => {
      if (!throttle.shouldRun({ now })) return false;
      throttle.markStarted(now);
      probesFired += 1;
      throttle.markFinished();
      return true;
    };

    // Simulate initial mount + 15 rapid route changes spaced 1s apart (16 routes total).
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 16; i += 1) {
      simulateAutoProbe(t0 + i * 1_000);
    }
    assert.equal(
      probesFired,
      1,
      "Expected exactly 1 automatic probe batch across 16 rapid route transitions within 30s",
    );

    // Still inside 30s cooldown at +29.9s -> must remain throttled.
    assert.equal(simulateAutoProbe(t0 + 29_900), false);
    assert.equal(probesFired, 1);

    // Explicit user action (force: true) bypasses cooldown immediately.
    assert.equal(throttle.shouldRun({ force: true, now: t0 + 10_000 }), true);

    // Concurrent in-flight automatic trigger is deduplicated.
    throttle.markStarted(t0 + 30_000);
    assert.equal(throttle.shouldRun({ now: t0 + 90_000 }), false);
    throttle.markFinished();

    // After 30s cooldown elapses from last started time, automatic probe runs again.
    assert.equal(simulateAutoProbe(t0 + 60_000), true);
    assert.equal(probesFired, 2);

    // Static guard: OnboardingBanner effect must NOT re-run on cleanPath changes and
    // omos:host-event must not trigger probeSteps().
    const bannerSrc = fs.readFileSync(
      path.join(
        GATEWAY_ROOT,
        "template/src/components/native/onboarding-banner.tsx",
      ),
      "utf8",
    );
    assert.equal(
      bannerSrc.includes("}, [shouldShow, cleanPath, probeSteps]);"),
      false,
      "OnboardingBanner probe effect must not depend on cleanPath",
    );
    assert.ok(
      bannerSrc.includes("}, [shouldShow, userId, probeSteps]);"),
      "OnboardingBanner probe effect must scope to [shouldShow, userId, probeSteps]",
    );
    assert.ok(
      bannerSrc.includes('if (eventType === "browser.status")'),
      "omos:host-event handler should handle browser.status in-memory without API chatter",
    );
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

async function seedMinimalFossil(repoPath, files) {
  fs.mkdirSync(path.dirname(repoPath), { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omos-cp-seed-"));
  const fossilEnv = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: workDir,
    USER: "testuser",
  };
  try {
    await execFileAsync("fossil", ["init", repoPath, "--admin-user", "testuser"], {
      env: fossilEnv,
    });
    await execFileAsync("fossil", ["open", repoPath, "--force"], {
      cwd: workDir,
      env: fossilEnv,
    });
    for (const [relPath, content] of Object.entries(files)) {
      const dest = path.join(workDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
      await execFileAsync("fossil", ["add", relPath], {
        cwd: workDir,
        env: fossilEnv,
      });
    }
    await execFileAsync(
      "fossil",
      ["commit", "-m", "seed", "--user", "testuser", "--no-warnings"],
      { cwd: workDir, env: fossilEnv },
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

test("company-control-plane skips redundant definition propose when personal.fossil omniform/company.json is unchanged (zero startup warnings)", async () => {
  // 1. Pure unit checks on shouldProposePersonalDefinition & canonicalJsonStringify.
  const defA = {
    version: "omniform.company/v1",
    spec: {
      capabilities: [
        {
          id: "cap_alpha",
          name: "Alpha",
          rubric_summary: { pass_threshold: 0.85, hard_gates: 2 },
        },
      ],
      realisations: [],
      resources: { skills: [] },
    },
  };
  const defAReordered = {
    spec: {
      resources: { skills: [] },
      realisations: [],
      capabilities: [
        {
          name: "Alpha",
          id: "cap_alpha",
          rubric_summary: { hard_gates: 2, pass_threshold: 0.85 },
        },
      ],
    },
    version: "omniform.company/v1",
  };
  assert.equal(
    canonicalJsonStringify(defA),
    canonicalJsonStringify(defAReordered),
  );
  assert.equal(
    shouldProposePersonalDefinition(JSON.stringify(defA), defA, JSON.stringify(defA)),
    false,
  );
  assert.equal(
    shouldProposePersonalDefinition(
      JSON.stringify(defA, null, 2) + "\n",
      defAReordered,
      JSON.stringify(defA),
    ),
    false,
  );
  const defB = structuredClone(defA);
  defB.spec.capabilities.push({ id: "cap_beta", name: "Beta" });
  assert.equal(
    shouldProposePersonalDefinition(JSON.stringify(defA), defB, JSON.stringify(defB)),
    true,
  );

  // 2. End-to-end syncApprovedCapabilities against real Fossil DBs.
  const homeDir = makeTempDir("omos-cp-noop-");
  const companyRepo = path.join(
    homeDir,
    ".fx",
    "instances",
    "company.fossil",
  );
  const hostPersonalRepo = path.join(
    homeDir,
    ".fx",
    "instances",
    "personal.fossil",
  );
  const actorHome = path.join(homeDir, "actors", "alice");
  const actorPersonalRepo = path.join(
    actorHome,
    ".fx",
    "instances",
    "personal.fossil",
  );

  try {
    const companyJsonRaw = JSON.stringify(defA, null, 2) + "\n";
    await seedMinimalFossil(companyRepo, {
      "omniform/company.json": companyJsonRaw,
      "records/omos_capability_promotion/promo-alpha.json": JSON.stringify({
        task: "task-alpha",
        actor: "alice",
        data: { capabilities: ["cap_alpha"], files: [] },
      }),
    });
    // Host personal.fossil is byte-identical to company.fossil.
    await seedMinimalFossil(hostPersonalRepo, {
      "omniform/company.json": companyJsonRaw,
    });
    // Actor personal.fossil is semantically identical with different whitespace & key order.
    await seedMinimalFossil(actorPersonalRepo, {
      "omniform/company.json": JSON.stringify(defAReordered),
    });

    const warnings = [];
    const proposeCalls = [];
    const cp = new CompanyControlPlane({
      binary: "/bin/sh",
      env: { HOME: homeDir, PATH: process.env.PATH || "/usr/bin:/bin" },
      homeDir,
      companyRepoPath: companyRepo,
      logger: {
        info() {},
        warn(msg) {
          warnings.push(String(msg));
        },
      },
    });
    cp.enabled = true;
    cp.started = true;
    cp._runOmosJson = async (args, opts) => {
      proposeCalls.push({ args, home: opts?.env?.HOME });
      return {};
    };

    const syncRes = await cp.syncApprovedCapabilities();
    assert.equal(syncRes.synced, 1);
    assert.equal(syncRes.proposedPersonalDef, false);
    assert.equal(
      proposeCalls.length,
      0,
      `Expected 0 redundant definition propose calls, got ${proposeCalls.length}`,
    );
    assert.equal(
      warnings.length,
      0,
      `Expected 0 startup sync warnings, got: ${warnings.join("; ")}`,
    );

    // Now test metadata-only FossilCommandFailed suppression when all caps already exist.
    const actorBobHome = path.join(homeDir, "actors", "bob");
    const actorBobRepo = path.join(
      actorBobHome,
      ".fx",
      "instances",
      "personal.fossil",
    );
    await seedMinimalFossil(actorBobRepo, {
      "omniform/company.json": JSON.stringify({
        version: "omniform.company/v1",
        spec: {
          capabilities: [{ id: "cap_alpha", name: "Alpha" }],
          realisations: [],
          resources: { skills: [] },
        },
      }),
    });
    cp._runOmosJson = async (args, opts) => {
      proposeCalls.push({ args, home: opts?.env?.HOME });
      throw Object.assign(new Error("Command failed: fx: FossilCommandFailed"), {
        stderr: "fx: FossilCommandFailed",
      });
    };

    const res2 = await cp.syncApprovedCapabilities();
    assert.equal(res2.synced, 1);
    assert.equal(
      proposeCalls.length,
      1,
      "Only bob (missing rubric_summary) should attempt definition propose",
    );
    assert.equal(
      warnings.length,
      0,
      `Expected 0 warnings when already-synced capability metadata propose returns FossilCommandFailed, got: ${warnings.join("; ")}`,
    );
  } finally {
    await fsp.rm(homeDir, { recursive: true, force: true });
  }
});

test("company-control-plane retries once on WorkspaceRevisionChanged after re-reading trunk with zero startup warnings", async () => {
  assert.equal(DEFINITION_PROPOSE_RETRY_DELAY_MS, 300);

  const companyDef = {
    version: "omniform.company/v1",
    spec: {
      capabilities: [{ id: "cap_r3", name: "Round 3 Capability" }],
      realisations: [],
      resources: { skills: [] },
    },
  };
  const emptyPersonalDef = {
    version: "omniform.company/v1",
    spec: {
      capabilities: [],
      realisations: [],
      resources: { skills: [] },
    },
  };

  const homeDir = makeTempDir("omos-cp-rev-retry-");
  const companyRepo = path.join(homeDir, ".fx", "instances", "company.fossil");
  const hostPersonalRepo = path.join(homeDir, ".fx", "instances", "personal.fossil");

  try {
    await seedMinimalFossil(companyRepo, {
      "omniform/company.json": JSON.stringify(companyDef, null, 2) + "\n",
      "records/omos_capability_promotion/promo-r3.json": JSON.stringify({
        task: "task-r3",
        actor: "alice",
        data: { capabilities: ["cap_r3"], files: [] },
      }),
    });
    await seedMinimalFossil(hostPersonalRepo, {
      "omniform/company.json": JSON.stringify(emptyPersonalDef, null, 2) + "\n",
    });

    const warnings = [];
    const cpDefault = new CompanyControlPlane({
      binary: "/bin/sh",
      env: { HOME: homeDir, PATH: process.env.PATH || "/usr/bin:/bin" },
      homeDir,
      companyRepoPath: companyRepo,
    });
    assert.equal(cpDefault.definitionRetryDelayMs, 300);

    // Scenario A: first definition propose fails with WorkspaceRevisionChanged, retry succeeds cleanly.
    const cp = new CompanyControlPlane({
      binary: "/bin/sh",
      env: { HOME: homeDir, PATH: process.env.PATH || "/usr/bin:/bin" },
      homeDir,
      companyRepoPath: companyRepo,
      definitionRetryDelayMs: 5,
      logger: {
        info() {},
        warn(msg) {
          warnings.push(String(msg));
        },
      },
    });
    cp.enabled = true;
    cp.started = true;

    let catCount = 0;
    const origFossilCat = cp._fossilCat.bind(cp);
    cp._fossilCat = async (filePath, rev, repoPath) => {
      if (repoPath === hostPersonalRepo && filePath === "omniform/company.json") {
        catCount += 1;
      }
      return origFossilCat(filePath, rev, repoPath);
    };

    let proposeAttempts = 0;
    cp._runOmosJson = async () => {
      proposeAttempts += 1;
      if (proposeAttempts === 1) {
        throw Object.assign(
          new Error("Command failed: fx: WorkspaceRevisionChanged"),
          { stderr: "fx: WorkspaceRevisionChanged" },
        );
      }
      return { ok: true };
    };

    const resA = await cp.syncApprovedCapabilities();
    assert.equal(resA.proposedPersonalDef, true);
    assert.equal(proposeAttempts, 2, "Expected initial propose + 1 clean retry");
    assert.equal(catCount, 2, "Expected latest personal.fossil trunk re-read before retry");
    assert.equal(
      warnings.length,
      0,
      `Expected 0 warnings after WorkspaceRevisionChanged retry, got: ${warnings.join("; ")}`,
    );

    // Scenario B: first propose hits WorkspaceRevisionChanged, and by retry trunk is already synced -> skips 2nd propose!
    proposeAttempts = 0;
    catCount = 0;
    cp._fossilCat = async (filePath, rev, repoPath) => {
      if (repoPath === hostPersonalRepo && filePath === "omniform/company.json") {
        catCount += 1;
        return catCount === 1
          ? JSON.stringify(emptyPersonalDef)
          : JSON.stringify(companyDef);
      }
      return origFossilCat(filePath, rev, repoPath);
    };
    cp._runOmosJson = async () => {
      proposeAttempts += 1;
      throw Object.assign(
        new Error("Command failed: fx: WorkspaceRevisionChanged"),
        { stderr: "fx: WorkspaceRevisionChanged" },
      );
    };

    const resB = await cp.syncApprovedCapabilities();
    assert.equal(resB.proposedPersonalDef, false);
    assert.equal(catCount, 2, "Expected trunk re-read on retry");
    assert.equal(proposeAttempts, 1, "Must skip 2nd propose once trunk is already synced");
    assert.equal(
      warnings.length,
      0,
      `Expected 0 warnings when already synced on retry, got: ${warnings.join("; ")}`,
    );
  } finally {
    await fsp.rm(homeDir, { recursive: true, force: true });
  }
});

test("time-context caches GET /api/timezone once per session, dedupes concurrent fetches, and invalidates on omniseedos:timezone-changed", async () => {
  const cacheDir = path.join(GATEWAY_ROOT, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheDir, "omos-time-context-"));
  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  const prevWindow = globalThis.window;
  const listeners = new Map();
  globalThis.__OMOS_INITIAL__ = {
    channel: "time-context-test",
    route: "/chat",
    state: {},
    projection: { records: [] },
    bootstrap: {},
  };
  globalThis.parent = { postMessage() {} };
  globalThis.addEventListener = (name, fn) => {
    const arr = listeners.get(name) || [];
    arr.push(fn);
    listeners.set(name, arr);
  };
  globalThis.window = {
    addEventListener: globalThis.addEventListener,
    removeEventListener: () => {},
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
  };
  try {
    const out = await esbuild({
      entryPoints: [
        path.join(
          GATEWAY_ROOT,
          "template/src/components/layout/time-context.tsx",
        ),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      packages: "external",
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
      loader: { ".css": "empty" },
    });
    const modPath = path.join(tmpDir, "time-context.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const {
      fetchOrganisationTimezone,
      invalidateTimezoneCache,
      getCachedTimezone,
    } = await import(pathToFileURL(modPath));

    invalidateTimezoneCache();
    let fetchCount = 0;
    let resolveFirst;
    const mockFetcher = () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              ok: true,
              async json() {
                return {
                  timezone: "Europe/London",
                  revision: 1,
                  updatedAt: "2026-12-14T10:00:00.000Z",
                  canEdit: true,
                };
              },
            });
        });
      }
      return Promise.resolve({
        ok: true,
        async json() {
          return {
            timezone: "America/New_York",
            revision: 2,
            updatedAt: "2026-12-14T10:05:00.000Z",
            canEdit: true,
          };
        },
      });
    };

    // 1. Concurrent callers share a single in-flight fetch.
    const p1 = fetchOrganisationTimezone({ fetcher: mockFetcher });
    const p2 = fetchOrganisationTimezone({ fetcher: mockFetcher });
    const p3 = fetchOrganisationTimezone({ fetcher: mockFetcher });
    assert.equal(fetchCount, 1);
    resolveFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.timezone, "Europe/London");
    assert.equal(r2.timezone, "Europe/London");
    assert.equal(r3.timezone, "Europe/London");

    // 2. Subsequent passive reads across 15 route transitions hit cache (still 1 fetch total).
    for (let i = 0; i < 15; i += 1) {
      const cached = await fetchOrganisationTimezone({ fetcher: mockFetcher });
      assert.equal(cached.timezone, "Europe/London");
    }
    assert.equal(fetchCount, 1, "Timezone must be fetched only once per session");

    // 3. omniseedos:timezone-changed invalidates the cache immediately.
    globalThis.window.dispatchEvent({ type: "omniseedos:timezone-changed" });
    assert.equal(getCachedTimezone(), null);
    const refreshed = await fetchOrganisationTimezone({ fetcher: mockFetcher });
    assert.equal(fetchCount, 2);
    assert.equal(refreshed.timezone, "America/New_York");
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    globalThis.window = prevWindow;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("recent-conversations dedupes concurrent fetches, caches passive transitions for 10s, and refreshes immediately on invalidation/force", async () => {
  const cacheDir = path.join(GATEWAY_ROOT, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(
    path.join(cacheDir, "omos-recent-conversations-"),
  );
  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  globalThis.__OMOS_INITIAL__ = {
    channel: "recent-conv-test",
    route: "/chat",
    state: {},
    projection: { records: [] },
    bootstrap: {},
  };
  globalThis.parent = { postMessage() {} };
  globalThis.addEventListener = () => {};
  try {
    const out = await esbuild({
      entryPoints: [
        path.join(
          GATEWAY_ROOT,
          "template/src/components/layout/recent-conversations.tsx",
        ),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      packages: "external",
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
      loader: { ".css": "empty" },
    });
    const modPath = path.join(tmpDir, "recent-conversations.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const {
      RECENT_CONVERSATIONS_TTL_MS,
      fetchRecentConversations,
      invalidateRecentConversationsCache,
    } = await import(pathToFileURL(modPath));

    assert.equal(RECENT_CONVERSATIONS_TTL_MS, 10_000);
    invalidateRecentConversationsCache();

    let fetchCount = 0;
    let resolveFirst;
    const mockFetcher = () => {
      fetchCount += 1;
      const callNum = fetchCount;
      const payload = {
        conversations: [{ id: `conv-${callNum}`, title: `Chat ${callNum}` }],
      };
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              ok: true,
              async json() {
                return payload;
              },
            });
        });
      }
      return Promise.resolve({
        ok: true,
        async json() {
          return payload;
        },
      });
    };

    const t0 = 1_700_000_000_000;
    // 1. Concurrent callers dedupe into 1 in-flight fetch.
    const a = fetchRecentConversations({ now: t0, fetcher: mockFetcher });
    const b = fetchRecentConversations({ now: t0 + 50, fetcher: mockFetcher });
    assert.equal(fetchCount, 1);
    resolveFirst();
    const [resA, resB] = await Promise.all([a, b]);
    assert.equal(resA[0].id, "conv-1");
    assert.equal(resB[0].id, "conv-1");

    // 2. Passive route transitions inside the 10s TTL window hit cache (0 extra fetches).
    for (let i = 1; i <= 9; i += 1) {
      const res = await fetchRecentConversations({
        now: t0 + i * 1_000,
        fetcher: mockFetcher,
      });
      assert.equal(res[0].id, "conv-1");
    }
    assert.equal(fetchCount, 1);

    // 3. After 10s TTL elapses, passive fetch refreshes cleanly.
    const afterTtl = await fetchRecentConversations({
      now: t0 + 10_000,
      fetcher: mockFetcher,
    });
    assert.equal(fetchCount, 2);
    assert.equal(afterTtl[0].id, "conv-2");

    // 4. Forced refresh (omniseed:conversations-updated / new chat) bypasses TTL immediately.
    invalidateRecentConversationsCache();
    const forced = await fetchRecentConversations({
      force: true,
      now: t0 + 10_500,
      fetcher: mockFetcher,
    });
    assert.equal(fetchCount, 3);
    assert.equal(forced[0].id, "conv-3");
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("browser-viewer closes WebCodecs VideoFrames/VideoDecoders and disconnects RFB cleanly on pause, visibilitychange, and unload", async () => {
  const vm = await import("node:vm");
  const viewerSrc = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/browser-viewer.js"),
    "utf8",
  );
  const hostSrc = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/browser-host.js"),
    "utf8",
  );

  // Host wires pause/resume/dispose messages cleanly.
  assert.ok(hostSrc.includes('notifyBrowserViewer("omos.browser.pause")'));
  assert.ok(hostSrc.includes('notifyBrowserViewer("omos.browser.resume")'));
  assert.ok(hostSrc.includes('notifyBrowserViewer("omos.browser.dispose")'));

  const listeners = new Map();
  const docListeners = new Map();
  const attempts = [];
  const closedHandles = [];
  const elements = new Map();
  function makeEl(id) {
    return {
      id,
      style: {},
      hidden: true,
      width: 0,
      height: 0,
      children: [],
      append(c) {
        this.children.push(c);
        c.parent = this;
      },
      remove() {
        if (this.parent) {
          this.parent.children = this.parent.children.filter((x) => x !== this);
        }
      },
      querySelector() {
        return this.canvas;
      },
      getContext() {
        return {
          drawImage() {},
          getImageData: () => ({ data: new Uint8Array([30, 40, 50, 255]) }),
        };
      },
    };
  }
  for (const id of ["desktop", "retained", "connection"])
    elements.set(id, makeEl(id));

  class MockRFB {
    constructor(stage) {
      this.stage = stage;
      this.listeners = new Map();
      this.disconnected = false;
      this._display = {
        _renderQ: [
          {
            type: "img",
            img: {
              close() {
                closedHandles.push("videoFrame");
              },
            },
          },
        ],
        flush() {
          closedHandles.push("displayFlush");
        },
      };
      this._decoders = {
        h264: {
          _decoder: {
            state: "configured",
            close() {
              this.state = "closed";
              closedHandles.push("videoDecoder");
            },
          },
        },
      };
      attempts.push(this);
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const parent = { postMessage() {} };
  const doc = {
    visibilityState: "visible",
    getElementById: (id) => elements.get(id),
    createElement: () => makeEl(),
    addEventListener: (name, fn) => docListeners.set(name, fn),
  };
  const context = vm.createContext({
    document: doc,
    location: { protocol: "http:", origin: "http://localhost" },
    parent,
    URL,
    performance: { now: () => 0 },
    Date,
    loadRfb: async () => ({ default: MockRFB }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: () => {},
  });
  const runnable = viewerSrc
    .replaceAll(
      "import.meta.url",
      JSON.stringify("http://localhost/api/browser/desktop/viewer.js"),
    )
    .replace('import("./rfb.js")', "loadRfb()");
  vm.runInContext(runnable, context);
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(attempts.length, 1);

  // Sending omos.browser.pause disconnects RFB and closes queued VideoFrames + VideoDecoder.
  listeners.get("message")({
    source: parent,
    origin: "http://localhost",
    data: { type: "omos.browser.pause" },
  });
  assert.equal(attempts[0].disconnected, true);
  assert.ok(closedHandles.includes("videoFrame"));
  assert.ok(closedHandles.includes("videoDecoder"));
  assert.equal(attempts[0]._display._renderQ.length, 0);

  // Sending omos.browser.resume reconnects cleanly.
  listeners.get("message")({
    source: parent,
    origin: "http://localhost",
    data: { type: "omos.browser.resume" },
  });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(attempts.length, 2);

  // Document visibilitychange -> hidden pauses cleanly, visible resumes cleanly.
  doc.visibilityState = "hidden";
  docListeners.get("visibilitychange")();
  assert.equal(attempts[1].disconnected, true);

  doc.visibilityState = "visible";
  docListeners.get("visibilitychange")();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(attempts.length, 3);

  // beforeunload disposes cleanly.
  listeners.get("beforeunload")();
  assert.equal(attempts[2].disconnected, true);
});
