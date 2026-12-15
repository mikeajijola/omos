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

import {
  classifyNativeEventCacheAction,
  createApplication,
  canActorEditOrganisationTimezone,
  handleActorVaultProxy,
  isValidIanaTimezone,
  resolveHostMutationCacheInvalidation,
  shouldInvalidateReadCachesForHostMutation,
} from "../src/application.mjs";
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
  isValidWireCloseCode,
  normalizeWebSocketCloseCode,
  sanitizeWebSocketCloseFrame,
  createWebSocketCloseSanitizer,
} from "../src/workspace-browser.mjs";
import {
  DEFAULT_WORK_COMPLETED_LIMIT,
  SUMMARY_INTENT_MAX_CHARS,
  SUMMARY_MAX_AMENDMENTS,
  SUMMARY_MAX_EVIDENCE_PATHS,
  SUMMARY_MAX_STEPS,
  SUMMARY_PREVIEW_MAX_CHARS,
  parseWorkQueryOptions,
  selectSummaryTasks,
  shouldBypassContractsCache,
  shouldBypassWorkCache,
  trimWorkSummaryNode,
} from "../src/gateway/work-status.mjs";
import {
  DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS,
  DEFAULT_STARTUP_PREWARM_DELAY_MS,
  createFingerprintReadCache,
  fossilFingerprint,
  scheduleStartupCachePrewarm,
} from "../src/gateway/fossil-fingerprint.mjs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  buildNativeEnv,
  CONTROL_PLANE_SECRET_ENV_KEYS,
  NativePool,
} from "../src/gateway/native-client.mjs";
import {
  classifyInteractiveCardIntent,
  deterministicCardFallback,
} from "../src/gateway/card-router.mjs";
import {
  buildVaultLoginHint,
  SessionService,
} from "../src/gateway/session-service.mjs";
import {
  buildActorVaultProxyUrl,
  isValidCanonicalActorId,
  pruneUiHostLogs,
  UI_HOST_LOG_MAX_BYTES,
  UI_HOST_LOG_MAX_AGE_MS,
  UI_HOST_REPLAY_MAX_BYTES,
  UI_HOST_ACTIVE_GRACE_MS,
  UI_HOST_LOG_MAX_DEPTH,
} from "../src/gateway/actor-workspace.mjs";
import { createVaultBroker } from "../../vault-broker/src/server.mjs";
import { createLocalEnvelopeBackend } from "../../vault-broker/src/backends/local-envelope.mjs";
import { Readable } from "node:stream";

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

test("R4-1B: POST /api/chat flushes SSE 200 headers + turn_accepted immediately before slow native prompt resolves, and warm runner skips actor-home sync", async () => {
  const tmpDir = makeTempDir("omos-r4-sse-flush-");
  let releaseNativePrompt;
  const nativePromptStarted = new Promise((resolve) => {
    // resolved when native.request("prompt") starts
    releaseNativePrompt = { markStarted: resolve, release: null };
  });
  let promptGateResolve;
  const promptGate = new Promise((resolve) => {
    promptGateResolve = resolve;
  });

  class SlowPromptNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "prompt") {
        releaseNativePrompt.markStarted();
        await promptGate;
        const turnId = params?.id || "slow-turn";
        setTimeout(() => {
          this.emit("event", {
            turn: this._lastPromptId,
            data: { type: "session", session: "sess-r4-1" },
          });
          this.emit("event", {
            turn: this._lastPromptId,
            data: { type: "text_delta", text: "OK" },
          });
          this.emit("event", {
            turn: this._lastPromptId,
            data: { type: "turn_end", exit_code: 0 },
          });
        }, 5);
        return { accepted: true, session: "sess-r4-1", turn: turnId };
      }
      return super.request(method, params);
    }
  }

  const mockNative = new SlowPromptNativeClient();
  const origReq = mockNative.request.bind(mockNative);
  mockNative.request = async (method, params, opts) => {
    if (method === "prompt" && opts?.id) {
      mockNative._lastPromptId = opts.id;
    }
    return origReq(method, params, opts);
  };

  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "r4-test-token",
    createClient: () => mockNative,
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;

    // Fetch browser host page to get cookie + csrf token.
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(hostRes.status, 200);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrfMatch = html.match(/window\.__OMOS_HOST__=(\{.*?\});/);
    assert.ok(csrfMatch, "Expected __OMOS_HOST__ payload");
    const csrf = JSON.parse(csrfMatch[1]).csrf;

    // Fire POST /api/bridge -> POST /api/chat while native prompt is HELD OPEN.
    const tStart = Date.now();
    const headersPromise = new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/bridge",
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
            origin: `http://127.0.0.1:${port}`,
            "x-omos-client": randomUUID(),
            "x-omos-csrf": csrf,
          },
        },
        (res) => {
          let firstChunk = "";
          let settled = false;
          const onData = (chunk) => {
            firstChunk += chunk.toString("utf8");
            if (firstChunk.includes("turn_accepted")) {
              settled = true;
              res.off("data", onData);
              resolve({
                status: res.statusCode,
                contentType: res.headers["content-type"],
                firstChunk,
                elapsedMs: Date.now() - tStart,
                res,
              });
            }
          };
          res.on("data", onData);
          res.on("end", () => {
            if (!settled) {
              reject(
                new Error(
                  `Response ended (${res.statusCode}) without turn_accepted: ${firstChunk}`,
                ),
              );
            }
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({
          method: "POST",
          url: "/api/chat",
          body: JSON.stringify({ text: "Reply OK", requestId: "r4-fast-sse-1" }),
        }),
      );
    });

    // SSE 200 headers + : connected + turn_accepted MUST arrive while promptGate is STILL blocked!
    const early = await headersPromise;
    assert.equal(early.status, 200);
    assert.match(early.contentType || "", /text\/event-stream/);
    assert.ok(early.firstChunk.includes(": connected\n\n"));
    assert.ok(early.firstChunk.includes('"type":"turn_accepted"'));
    assert.ok(
      early.elapsedMs < 1000,
      `Expected immediate SSE flush (<1000ms), got ${early.elapsedMs}ms`,
    );

    // Release native prompt and verify the stream completes cleanly.
    await nativePromptStarted;
    promptGateResolve();
    const remaining = await new Promise((resolve) => {
      let buf = "";
      early.res.on("data", (c) => {
        buf += c.toString("utf8");
      });
      early.res.on("end", () => resolve(buf));
    });
    assert.ok(
      remaining.includes("OK") || early.firstChunk.includes("OK"),
      "Expected assistant reply after releasing prompt gate",
    );

    // Verify warm runner fast path in NativePool skips syncApprovedCapabilitiesToActorHome.
    let syncCalls = 0;
    const pool = new NativePool({
      binary: "/bin/true",
      baseHomeDir: tmpDir,
      companyControlPlane: {
        enabled: true,
        async syncApprovedCapabilitiesToActorHome() {
          syncCalls += 1;
          return { filesMaterialized: [], proposedDef: false };
        },
      },
      createClient: () => new MockNativeClient(),
    });
    try {
      const r1 = await pool.acquireRunnerForTurn({
        turnId: "t1",
        actorId: "alice",
        trustTier: "private",
      });
      assert.equal(syncCalls, 1, "Cold spawn should sync actor home once");
      r1.activeTurnId = null;

      const r2 = await pool.acquireRunnerForTurn({
        turnId: "t2",
        actorId: "alice",
        trustTier: "private",
      });
      assert.equal(r2, r1, "Warm runner must be reused");
      assert.equal(
        syncCalls,
        1,
        "Warm runner reuse must NOT re-run actor-home capability sync",
      );
    } finally {
      await pool.close();
    }
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R4-2: WebSocket close sanitizer normalizes reserved close codes (1005/1006/1015/1-byte) to 1000 across chunk boundaries and preserves valid frames", async () => {
  // Pure code validation checks.
  assert.equal(isValidWireCloseCode(1000), true);
  assert.equal(isValidWireCloseCode(1001), true);
  assert.equal(isValidWireCloseCode(4001), true);
  assert.equal(isValidWireCloseCode(1004), false);
  assert.equal(isValidWireCloseCode(1005), false);
  assert.equal(isValidWireCloseCode(1006), false);
  assert.equal(isValidWireCloseCode(1015), false);
  assert.equal(normalizeWebSocketCloseCode(1005), 1000);
  assert.equal(normalizeWebSocketCloseCode(1006), 1000);
  assert.equal(normalizeWebSocketCloseCode(1015), 1000);
  assert.equal(normalizeWebSocketCloseCode(1001), 1001);

  const makeCloseFrame = (code, reason = "", { masked = false } = {}) => {
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload =
      code === null
        ? Buffer.alloc(0)
        : code === "onebyte"
          ? Buffer.from([0x03])
          : Buffer.concat([
              Buffer.from([(code >> 8) & 0xff, code & 0xff]),
              reasonBuf,
            ]);
    if (!masked) {
      return Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
    }
    const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const maskedPayload = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) {
      maskedPayload[i] = payload[i] ^ maskKey[i & 3];
    }
    return Buffer.concat([
      Buffer.from([0x88, 0x80 | payload.length]),
      maskKey,
      maskedPayload,
    ]);
  };

  // Unmasked 1005 -> 1000, preserving reason.
  const fixed1005 = sanitizeWebSocketCloseFrame(makeCloseFrame(1005, "bye"));
  assert.equal(fixed1005[0], 0x88);
  assert.equal(fixed1005[1], 5);
  assert.equal(fixed1005.readUInt16BE(2), 1000);
  assert.equal(fixed1005.subarray(4).toString("utf8"), "bye");

  // Unmasked 1006 and 1015 -> 1000.
  assert.equal(
    sanitizeWebSocketCloseFrame(makeCloseFrame(1006)).readUInt16BE(2),
    1000,
  );
  assert.equal(
    sanitizeWebSocketCloseFrame(makeCloseFrame(1015)).readUInt16BE(2),
    1000,
  );

  // Invalid 1-byte close payload -> 2-byte 1000.
  const fixedOneByte = sanitizeWebSocketCloseFrame(makeCloseFrame("onebyte"));
  assert.equal(fixedOneByte[1], 2);
  assert.equal(fixedOneByte.readUInt16BE(2), 1000);

  // Masked client->server 1005 -> masked 1000.
  const fixedMasked = sanitizeWebSocketCloseFrame(
    makeCloseFrame(1005, "ok", { masked: true }),
  );
  assert.equal((fixedMasked[1] & 0x80) !== 0, true);
  const mk = fixedMasked.subarray(2, 6);
  const dec = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) dec[i] = fixedMasked[6 + i] ^ mk[i & 3];
  assert.equal(dec.readUInt16BE(0), 1000);
  assert.equal(dec.subarray(2).toString("utf8"), "ok");

  // Streaming Transform over binary data frame + fragmented 1006 close frame.
  const binPayload = Buffer.alloc(300, 0xab);
  const binHeader = Buffer.from([0x82, 126, (300 >> 8) & 0xff, 300 & 0xff]);
  const close1006 = makeCloseFrame(1006, "eof");
  const combined = Buffer.concat([binHeader, binPayload, close1006]);

  const sanitizer = createWebSocketCloseSanitizer();
  const outChunks = [];
  sanitizer.on("data", (c) => outChunks.push(c));
  const done = new Promise((resolve) => sanitizer.on("end", resolve));
  // Feed 1 byte at a time to stress-test frame boundary splitting.
  for (let i = 0; i < combined.length; i++) {
    sanitizer.write(combined.subarray(i, i + 1));
  }
  sanitizer.end();
  await done;

  const out = Buffer.concat(outChunks);
  assert.equal(out.length, combined.length);
  assert.deepEqual(
    out.subarray(0, 4 + 300),
    Buffer.concat([binHeader, binPayload]),
    "Binary data frame must pass through untouched",
  );
  const outClose = out.subarray(4 + 300);
  assert.equal(outClose[0], 0x88);
  assert.equal(outClose.readUInt16BE(2), 1000);
  assert.equal(outClose.subarray(4).toString("utf8"), "eof");
});

test("R4-2: browser-viewer tracks VideoDecoder outputs, closes late in-flight VideoFrames after pause, resets nested contexts, and closes WS with 1000", async () => {
  const vm = await import("node:vm");
  const viewerSrc = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/browser-viewer.js"),
    "utf8",
  );

  const listeners = new Map();
  const events = [];
  const wsCloseCalls = [];
  let capturedOutputCb = null;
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
      remove() {},
      querySelector() {
        return null;
      },
      getContext() {
        return { drawImage() {}, getImageData: () => ({ data: new Uint8Array(4) }) };
      },
    };
  }
  for (const id of ["desktop", "retained", "connection"])
    elements.set(id, makeEl(id));

  class MockVideoFrame {
    constructor(name) {
      this.name = name;
      this.closed = false;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      events.push(`frame.close:${this.name}`);
    }
  }

  class MockVideoDecoder {
    constructor(init) {
      this.state = "configured";
      this._init = init;
      capturedOutputCb = init.output;
    }
    reset() {
      events.push("decoder.reset");
      this.state = "unconfigured";
    }
    close() {
      if (this.state === "closed") return;
      this.state = "closed";
      events.push("decoder.close");
    }
  }

  const deliveredToRfb = [];
  let ctxDecoder;
  class MockRFB {
    constructor() {
      this._sock = {
        _websocket: {
          readyState: 1,
          close(code, reason) {
            wsCloseCalls.push({ code, reason });
          },
        },
      };
      this._display = {
        _renderQ: [],
        videoFrame(frame) {
          deliveredToRfb.push(frame);
        },
        flush() {},
      };
      ctxDecoder = new context.VideoDecoder({
        output: (frame) => {
          this._display.videoFrame(frame);
        },
      });
      this._decoders = {
        h264: {
          _contexts: {
            0: { _decoder: ctxDecoder },
          },
        },
      };
    }
    addEventListener() {}
    disconnect() {
      events.push("rfb.disconnect");
    }
  }

  const parent = { postMessage() {} };
  const context = vm.createContext({
    document: {
      visibilityState: "visible",
      getElementById: (id) => elements.get(id),
      createElement: () => makeEl(),
      addEventListener() {},
    },
    location: { protocol: "http:", origin: "http://localhost" },
    parent,
    URL,
    performance: { now: () => 0 },
    Date,
    VideoFrame: MockVideoFrame,
    VideoDecoder: MockVideoDecoder,
    loadRfb: async () => ({ default: MockRFB }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    queueMicrotask: (fn) => Promise.resolve().then(fn),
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

  // Emit an open frame BEFORE pause (unclosed in flight).
  const frameInFlight = new context.VideoFrame("in-flight-before-pause");
  capturedOutputCb(frameInFlight);
  assert.equal(frameInFlight.closed, false);

  // Trigger pause (route switch away from Browser tab).
  listeners.get("message")({
    source: parent,
    origin: "http://localhost",
    data: { type: "omos.browser.pause" },
  });

  // In-flight frame must be closed, decoder must reset+close BEFORE rfb.disconnect, and WS must close with 1000!
  assert.equal(frameInFlight.closed, true);
  assert.ok(events.includes("decoder.reset"));
  assert.ok(events.includes("decoder.close"));
  assert.ok(
    events.indexOf("decoder.close") < events.indexOf("rfb.disconnect"),
    `VideoDecoder must close before rfb.disconnect, got order: ${events.join(" -> ")}`,
  );
  assert.deepEqual(wsCloseCalls, [{ code: 1000, reason: "viewer paused" }]);

  // Simulate an asynchronous late VideoFrame arriving from WebCodecs AFTER pause!
  const lateFrame = new context.VideoFrame("late-async-after-pause");
  capturedOutputCb(lateFrame);
  assert.equal(
    lateFrame.closed,
    true,
    "Late in-flight VideoFrame arriving after pause MUST be immediately closed",
  );
  assert.equal(
    deliveredToRfb.includes(lateFrame),
    false,
    "Late VideoFrame must not be delivered to disposed RFB display",
  );
});

test("R4-3: GET /api/work slims large repos (<100 KB, caps completed tasks to 40, keeps all active tasks), supports ?limit/?includeHistory/?id, and caches for 10s", async () => {
  assert.equal(DEFAULT_WORK_COMPLETED_LIMIT, 40);
  assert.equal(shouldBypassWorkCache("/api/work"), false);
  assert.equal(shouldBypassWorkCache("/api/work?limit=10"), true);
  assert.equal(shouldBypassWorkCache("/api/work?includeHistory=1"), true);
  assert.equal(parseWorkQueryOptions("/api/work?limit=15").completedLimit, 15);
  assert.equal(
    parseWorkQueryOptions("/api/work?includeHistory=1").includeHistory,
    true,
  );

  // Build a large synthetic repo: 5 active/failed/waiting tasks + 120 completed tasks with huge objectives/amendments/history + 180 artifacts.
  const hugeObjective = "Detailed contract objective " + "x".repeat(2500);
  const hugeAmendments = Array.from({ length: 12 }, (_, idx) => ({
    note: `Amendment ${idx} ` + "y".repeat(600),
  }));
  const hugeObligations = Array.from({ length: 20 }, (_, idx) => ({
    description: `Obligation step ${idx} ` + "z".repeat(300),
  }));

  const tasks = [];
  const files = [];
  const nonHistoricalStates = [
    "active",
    "paused",
    "failed",
    "approval_required",
    "publication_pending",
  ];
  for (let i = 0; i < nonHistoricalStates.length; i++) {
    tasks.push({
      id: `active-task-${i}`,
      state: nonHistoricalStates[i],
      created_at_ms: 1700000000000 + i * 1000,
      session: `sess-active-${i}`,
      amendments: hugeAmendments,
      definition: {
        objective: hugeObjective,
        version: 1,
        obligations: hugeObligations,
      },
    });
  }
  for (let i = 0; i < 120; i++) {
    const id = `done-task-${String(i).padStart(3, "0")}`;
    tasks.push({
      id,
      state: "accepted",
      created_at_ms: 1700001000000 + i * 1000,
      session: `sess-${id}`,
      amendments: hugeAmendments,
      definition: {
        objective: hugeObjective,
        version: 1,
        obligations: hugeObligations,
      },
    });
    for (let h = 0; h < 20; h++) {
      files.push(`history/${id}/step-${h}.json`);
    }
    files.push(`acceptances/${id}.json`);
    files.push(`tasks/${id}.json`);
  }
  for (let a = 0; a < 180; a++) {
    files.push(`documents/report-${String(a).padStart(3, "0")}.md`);
  }

  let fossilStatusCalls = 0;
  class BigWorkNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        fossilStatusCalls += 1;
        return { tasks, files };
      }
      return super.request(method, params);
    }
  }

  const tmpDir = makeTempDir("omos-r4-work-slim-");
  const mockNative = new BigWorkNativeClient();
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "r4-work-token",
    createClient: () => mockNative,
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;

    const workClientId = randomUUID();
    const bridgeGet = async (targetUrl) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": workClientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({ method: "GET", url: targetUrl }),
      });
      const text = await res.text();
      return { status: res.status, bytes: Buffer.byteLength(text, "utf8"), json: JSON.parse(text) };
    };

    const baselineCalls = fossilStatusCalls;
    const summary = await bridgeGet("/api/work");
    assert.equal(summary.status, 200);
    assert.equal(fossilStatusCalls, baselineCalls + 1);
    assert.ok(
      summary.bytes < 100 * 1024,
      `Expected slim /api/work summary < 100 KB, got ${(summary.bytes / 1024).toFixed(1)} KB`,
    );

    const workNodes = summary.json.nodes.filter((n) => n.kind === "work");
    const artifactNodes = summary.json.nodes.filter((n) => n.kind === "artifact");
    // 5 non-historical + 40 most recent completed = 45 work nodes.
    assert.equal(workNodes.length, 45);
    assert.equal(artifactNodes.length, 40);
    assert.equal(summary.json.meta.totalTasks, 125);
    assert.equal(summary.json.meta.omittedCompletedTasks, 80);
    assert.equal(summary.json.meta.truncated, true);

    // All 5 non-historical tasks MUST be retained.
    for (let i = 0; i < nonHistoricalStates.length; i++) {
      assert.ok(
        workNodes.some((n) => n.id === `active-task-${i}`),
        `Active/non-historical task active-task-${i} must be present`,
      );
    }
    // Newest completed task (done-task-119) kept; oldest (done-task-000) omitted.
    assert.ok(workNodes.some((n) => n.id === "done-task-119"));
    assert.equal(
      workNodes.some((n) => n.id === "done-task-000"),
      false,
    );

    // Verify per-task field trimming in summary mode.
    const sampleNode = workNodes.find((n) => n.id === "done-task-119");
    assert.ok(sampleNode.content.intent.length <= SUMMARY_INTENT_MAX_CHARS);
    assert.ok(sampleNode.content.amendments.length <= SUMMARY_MAX_AMENDMENTS);
    assert.ok(sampleNode.content.steps.length <= SUMMARY_MAX_STEPS);
    assert.ok(
      sampleNode.content.evidencePaths.length <= SUMMARY_MAX_EVIDENCE_PATHS,
    );

    // Repeat GET /api/work hits workCache (0 extra fossil.status IPC calls).
    const cached = await bridgeGet("/api/work");
    assert.equal(fossilStatusCalls, baselineCalls + 1);
    assert.equal(cached.bytes, summary.bytes);

    // Detail lookup (?id=done-task-000) bypasses cap and returns FULL untruncated objective & steps!
    const detail = await bridgeGet("/api/work?id=done-task-000");
    assert.equal(detail.status, 200);
    const detailWork = detail.json.nodes.find((n) => n.id === "done-task-000");
    assert.ok(detailWork, "Detail lookup must find older historical task");
    assert.equal(detailWork.content.intent, hugeObjective);
    assert.equal(detailWork.content.amendments.length, 12);
    assert.equal(detailWork.content.steps.length, 20);

    // ?includeHistory=1 returns all 125 tasks.
    const full = await bridgeGet("/api/work?includeHistory=1");
    assert.equal(
      full.json.nodes.filter((n) => n.kind === "work").length,
      125,
    );
    assert.equal(full.json.meta.omittedCompletedTasks, 0);

    // Mutation / turn_start invalidates workCache immediately.
    const beforeMutationCalls = fossilStatusCalls;
    app.sessions.emit(
      "update",
      { id: "t-inv", session: "s-inv", status: "running", owner: null, tools: [] },
      { data: { type: "turn_start" } },
    );
    await bridgeGet("/api/work");
    assert.ok(
      fossilStatusCalls > beforeMutationCalls,
      "workCache must invalidate immediately on turn_start",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R4-4: Mobile 390x844 ergonomics invariants for Settings sub-nav, Chat composer buttons, and Calendar + buttons", () => {
  const adminCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/admin/admin.css"),
    "utf8",
  );
  const globalsCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/app/globals.css"),
    "utf8",
  );
  const calendarCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/calendar.css"),
    "utf8",
  );
  const settingsTsx = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/settings.tsx"),
    "utf8",
  );

  // 1. Settings sub-nav wraps cleanly within 390px mobile viewports.
  assert.ok(settingsTsx.includes('className="admin-tabs settings-subnav"'));
  const mobileAdminSection = adminCss.slice(adminCss.indexOf("@media (max-width: 700px)"));
  assert.match(mobileAdminSection, /\.admin-tabs\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(mobileAdminSection, /\.admin-tabs\s*\{[^}]*max-width:\s*100%/s);

  // 2. Chat composer Attach images (.composer-right .icon-button) and Send message (.send-button) are >= 40x40px.
  assert.match(
    globalsCss,
    /\.composer-right\s+\.icon-button\s*\{[^}]*min-width:\s*40px[^}]*min-height:\s*40px/s,
  );
  assert.match(
    globalsCss,
    /\.send-button\s*\{[^}]*width:\s*40px[^}]*height:\s*40px[^}]*min-width:\s*40px[^}]*min-height:\s*40px/s,
  );

  // 3. Calendar + quick-add buttons are >= 32x32px.
  assert.match(
    calendarCss,
    /\.calendar-day-heading\s+button\s*\{[^}]*width:\s*32px[^}]*height:\s*32px[^}]*min-width:\s*32px[^}]*min-height:\s*32px/s,
  );
});

test("R4-5: telegram-bot polling backoff follows 1s -> 2s -> 5s and classifies transient fetch/socket errors cleanly", () => {
  const requireCjs = createRequire(import.meta.url);
  const bot = requireCjs(
    path.resolve(GATEWAY_ROOT, "../telegram-bot/telegram-bot.cjs"),
  );
  assert.deepEqual(bot.POLLING_BACKOFF_SCHEDULE_MS, [1000, 2000, 5000]);
  assert.equal(bot.computePollingBackoffMs(1), 1000);
  assert.equal(bot.computePollingBackoffMs(2), 2000);
  assert.equal(bot.computePollingBackoffMs(3), 5000);
  assert.equal(bot.computePollingBackoffMs(10), 5000);

  assert.equal(bot.isTransientPollingError(new TypeError("fetch failed")), true);
  assert.equal(
    bot.isTransientPollingError(
      Object.assign(new Error("read error"), { code: "ECONNRESET" }),
    ),
    true,
  );
  assert.equal(
    bot.isTransientPollingError(
      new Error("Telegram getUpdates failed: Unauthorized"),
    ),
    false,
  );
});

test("R5-2: fossilFingerprint cache hits across >10s when unchanged, invalidates immediately on .fossil-wal changes, and single-flight dedupes /api/work and /api/contracts", async () => {
  assert.equal(DEFAULT_FINGERPRINT_CACHE_TTL_MS, 5 * 60 * 1000);
  assert.equal(shouldBypassContractsCache("/api/contracts"), false);
  assert.equal(shouldBypassContractsCache("/api/contracts?fresh=1"), true);

  const tmpDir = makeTempDir("omos-r5-fp-cache-");
  const instancesDir = path.join(tmpDir, ".fx", "instances");
  fs.mkdirSync(instancesDir, { recursive: true });
  const personalFossil = path.join(instancesDir, "personal.fossil");
  const personalWal = `${personalFossil}-wal`;
  const companyFossil = path.join(instancesDir, "company.fossil");
  const companyWal = `${companyFossil}-wal`;
  fs.writeFileSync(personalFossil, "fossil-db-v1");
  fs.writeFileSync(companyFossil, "company-db-v1");

  // 1. Pure O(1) fossilFingerprint ignores ENOENT safely and changes immediately when -wal changes.
  const fpMissing = fossilFingerprint(
    path.join(tmpDir, "missing-actor"),
    path.join(tmpDir, "missing-company.fossil"),
  );
  assert.equal(fpMissing, "p=0:0:0|pw=0:0:0|c=0:0:0|cw=0:0:0");

  const fpBeforeWal = fossilFingerprint(tmpDir, companyFossil);
  fs.writeFileSync(personalWal, "wal-frame-1");
  const fpAfterPersonalWal = fossilFingerprint(tmpDir, companyFossil);
  assert.notEqual(fpAfterPersonalWal, fpBeforeWal);

  fs.writeFileSync(companyWal, "company-wal-frame-1");
  const fpAfterCompanyWal = fossilFingerprint(tmpDir, companyFossil);
  assert.notEqual(fpAfterCompanyWal, fpAfterPersonalWal);

  // 2. End-to-end HTTP test for BOTH /api/work and /api/contracts with controllable clock.
  let virtualNow = 1_700_000_000_000;
  let workCalls = 0;
  let workGate = null;
  let contractsCalls = 0;
  let contractsGate = null;

  class ControlledWorkClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workCalls += 1;
        if (workGate) await workGate;
        return {
          tasks: [
            {
              id: `task-v${workCalls}`,
              state: "active",
              created_at_ms: 1700000000000,
              session: "sess-1",
              definition: { objective: `Task version ${workCalls}`, version: 1, obligations: [] },
            },
          ],
          files: [],
        };
      }
      return super.request(method, params);
    }
  }

  const mockNative = new ControlledWorkClient();
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "r5-cache-token",
    createClient: () => mockNative,
    now: () => virtualNow,
    buildContractsPayload: async ({ requestActor }) => {
      contractsCalls += 1;
      if (contractsGate) await contractsGate;
      return {
        actorId: requestActor?.actorId || "local-owner",
        companyContracts: [{ id: `contract-v${contractsCalls}`, title: `Contract ${contractsCalls}` }],
        localDrafts: [],
        personalMemory: [],
      };
    },
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    const clientId = randomUUID();

    const bridgeGet = async (targetUrl, extraHeaders = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
          ...extraHeaders,
        },
        body: JSON.stringify({ method: "GET", url: targetUrl }),
      });
      return { status: res.status, json: await res.json() };
    };

    // Single-flight deduping for /api/work: 4 concurrent calls -> 1 fossil.status scan!
    const workBaseline = workCalls;
    let releaseWork;
    workGate = new Promise((r) => {
      releaseWork = r;
    });
    const workConcurrent = Promise.all([
      bridgeGet("/api/work"),
      bridgeGet("/api/work"),
      bridgeGet("/api/work"),
      bridgeGet("/api/work"),
    ]);
    await new Promise((r) => setTimeout(r, 30));
    releaseWork();
    workGate = null;
    const workResults = await workConcurrent;
    assert.equal(workCalls, workBaseline + 1, "Concurrent /api/work calls must single-flight dedupe");
    for (const r of workResults) {
      assert.equal(r.status, 200);
      assert.equal(r.json.nodes[0].id, `task-v${workCalls}`);
    }

    // Advance virtual clock by 45s (> old 10s TTL, < 5m ceiling) with UNCHANGED .fossil -> CACHE HIT!
    virtualNow += 45_000;
    const workHitAfter45s = await bridgeGet("/api/work");
    assert.equal(workCalls, workBaseline + 1, "Unchanged .fossil must stay cached across >10s (45s)");
    assert.equal(workHitAfter45s.json.nodes[0].id, `task-v${workCalls}`);

    // Mutate personal.fossil-wal size + mtime -> SWR serves warm snapshot immediately and refreshes in background!
    fs.writeFileSync(personalWal, "wal-frame-2-longer-content-to-change-size");
    const workAfterWalStale = await bridgeGet("/api/work");
    assert.equal(workAfterWalStale.status, 200);
    await app.workCache.waitForInFlight();
    assert.equal(
      workCalls,
      workBaseline + 2,
      "Changing personal.fossil-wal must trigger background refresh of /api/work",
    );
    const workAfterWalRefreshed = await bridgeGet("/api/work");
    assert.equal(workCalls, workBaseline + 2, "Refreshed /api/work must now serve from warm cache");
    assert.equal(workAfterWalRefreshed.json.nodes[0].id, `task-v${workCalls}`);

    // Single-flight deduping for /api/contracts: 4 concurrent calls -> 1 catalog build!
    const contractsBaseline = contractsCalls;
    let releaseContracts;
    contractsGate = new Promise((r) => {
      releaseContracts = r;
    });
    const contractsConcurrent = Promise.all([
      bridgeGet("/api/contracts"),
      bridgeGet("/api/contracts"),
      bridgeGet("/api/contracts"),
      bridgeGet("/api/contracts"),
    ]);
    await new Promise((r) => setTimeout(r, 30));
    releaseContracts();
    contractsGate = null;
    const contractsResults = await contractsConcurrent;
    assert.equal(
      contractsCalls,
      contractsBaseline + 1,
      "Concurrent /api/contracts calls must single-flight dedupe",
    );
    for (const r of contractsResults) {
      assert.equal(r.status, 200);
      assert.equal(r.json.companyContracts[0].id, `contract-v${contractsCalls}`);
    }

    // Advance virtual clock by 60s (>10s) with UNCHANGED .fossil -> CACHE HIT!
    virtualNow += 60_000;
    const contractsHitAfter60s = await bridgeGet("/api/contracts");
    assert.equal(
      contractsCalls,
      contractsBaseline + 1,
      "Unchanged .fossil must keep /api/contracts cached across >10s (60s)",
    );
    assert.equal(
      contractsHitAfter60s.json.companyContracts[0].id,
      `contract-v${contractsCalls}`,
    );

    // Mutate company.fossil-wal -> SWR returns warm snapshot immediately and refreshes in background!
    fs.writeFileSync(companyWal, "company-wal-frame-2-updated-payload");
    const contractsAfterWalStale = await bridgeGet("/api/contracts");
    assert.equal(contractsAfterWalStale.status, 200);
    await app.contractsCache.waitForInFlight();
    assert.equal(
      contractsCalls,
      contractsBaseline + 2,
      "Changing company.fossil-wal must trigger background refresh of /api/contracts",
    );
    const contractsAfterWalRefreshed = await bridgeGet("/api/contracts");
    assert.equal(
      contractsCalls,
      contractsBaseline + 2,
      "Refreshed /api/contracts must now serve from warm cache",
    );
    assert.equal(
      contractsAfterWalRefreshed.json.companyContracts[0].id,
      `contract-v${contractsCalls}`,
    );

    // Mutating bridge request (e.g. proposal decision / memory update) invalidates /api/contracts immediately!
    const beforeMutateContracts = contractsCalls;
    await fetch(`http://127.0.0.1:${port}/api/bridge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-client": clientId,
        "x-omos-csrf": csrf,
      },
      body: JSON.stringify({
        method: "POST",
        url: "/api/native/context/memory",
        body: JSON.stringify({ filename: "notes.md", content: "hello" }),
      }),
    });
    await bridgeGet("/api/contracts");
    assert.equal(
      contractsCalls,
      beforeMutateContracts + 1,
      "Mutating bridge request must invalidate /api/contracts immediately",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R5-2: GET /api/work keeps 96-task + 40-artifact summary under 60 KB and caps preview strings <=280 chars while ?id= detail remains full", async () => {
  // 1. Unit test trimWorkSummaryNode caps content/summary/note/result/intent <= 280 chars.
  const hugeBlob = "A".repeat(1200);
  const trimmed = trimWorkSummaryNode({
    id: "t-1",
    kind: "work",
    title: "T".repeat(250),
    content: {
      intent: hugeBlob,
      summary: hugeBlob,
      note: hugeBlob,
      result: hugeBlob,
      content: hugeBlob,
      amendments: [{ note: hugeBlob, result: hugeBlob }],
      steps: [
        { label: "S".repeat(200), status: "completed" },
        { label: "S".repeat(200), status: "pending" },
        { label: "S".repeat(200), status: "pending" },
      ],
    },
  });
  assert.ok(trimmed.content.intent.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.summary.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.note.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.result.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.content.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.amendments[0].note.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.amendments[0].result.length <= SUMMARY_PREVIEW_MAX_CHARS);
  assert.ok(trimmed.content.steps.length <= SUMMARY_MAX_STEPS);

  // 2. Full 150-task (56 active/paused + 94 completed -> 96 returned) + 120 artifacts payload < 60 KB!
  const hugeObjective = "Detailed multi-paragraph contract objective " + "x".repeat(2400);
  const hugeSummary = "Long task summary " + "s".repeat(1500);
  const hugeNote = "Long task note " + "n".repeat(1500);
  const hugeResult = "Long task result " + "r".repeat(1500);
  const hugeAmendments = Array.from({ length: 8 }, (_, idx) => ({
    note: `Amendment ${idx} ` + "y".repeat(600),
    result: `Result ${idx} ` + "z".repeat(600),
  }));
  const hugeObligations = Array.from({ length: 12 }, (_, idx) => ({
    description: `Obligation step ${idx} ` + "w".repeat(300),
  }));

  const tasks = [];
  const files = [];
  for (let i = 0; i < 56; i++) {
    const id = `active-big-${String(i).padStart(3, "0")}`;
    tasks.push({
      id,
      state: i % 2 === 0 ? "active" : "paused",
      created_at_ms: 1700000000000 + i * 1000,
      session: `sess-${id}`,
      summary: hugeSummary,
      note: hugeNote,
      result: hugeResult,
      amendments: hugeAmendments,
      definition: {
        objective: hugeObjective,
        version: 1,
        obligations: hugeObligations,
      },
    });
    for (let h = 0; h < 10; h++) files.push(`history/${id}/step-${h}.json`);
    files.push(`tasks/${id}.json`);
  }
  for (let i = 0; i < 94; i++) {
    const id = `done-big-${String(i).padStart(3, "0")}`;
    tasks.push({
      id,
      state: "accepted",
      created_at_ms: 1700005000000 + i * 1000,
      session: `sess-${id}`,
      summary: hugeSummary,
      note: hugeNote,
      result: hugeResult,
      amendments: hugeAmendments,
      definition: {
        objective: hugeObjective,
        version: 1,
        obligations: hugeObligations,
      },
    });
    for (let h = 0; h < 10; h++) files.push(`history/${id}/step-${h}.json`);
    files.push(`acceptances/${id}.json`);
    files.push(`tasks/${id}.json`);
  }
  for (let a = 0; a < 120; a++) {
    files.push(`documents/deliverable-${String(a).padStart(3, "0")}.md`);
  }

  class MassiveWorkClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        return { tasks, files };
      }
      return super.request(method, params);
    }
  }

  const tmpDir = makeTempDir("omos-r5-work-60kb-");
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
    },
    token: "r5-work-60kb-token",
    createClient: () => new MassiveWorkClient(),
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    const clientId = randomUUID();

    const bridgeGet = async (targetUrl) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({ method: "GET", url: targetUrl }),
      });
      const text = await res.text();
      return { status: res.status, bytes: Buffer.byteLength(text, "utf8"), json: JSON.parse(text) };
    };

    const summary = await bridgeGet("/api/work");
    assert.equal(summary.status, 200);
    assert.equal(summary.json.meta.returnedTasks, 96);
    assert.ok(
      summary.bytes < 60 * 1024,
      `Expected 96-task /api/work summary < 60 KB, got ${(summary.bytes / 1024).toFixed(1)} KB`,
    );

    const sampleSummary = summary.json.nodes.find((n) => n.id === "active-big-000");
    assert.ok(sampleSummary);
    assert.ok(sampleSummary.content.intent.length <= SUMMARY_PREVIEW_MAX_CHARS);
    assert.ok((sampleSummary.content.summary || "").length <= SUMMARY_PREVIEW_MAX_CHARS);
    assert.ok((sampleSummary.content.note || "").length <= SUMMARY_PREVIEW_MAX_CHARS);
    assert.ok((sampleSummary.content.result || "").length <= SUMMARY_PREVIEW_MAX_CHARS);

    // Single-task ?id= lookup must stay 100% untruncated!
    const detail = await bridgeGet("/api/work?id=active-big-000");
    assert.equal(detail.status, 200);
    const detailNode = detail.json.nodes.find((n) => n.id === "active-big-000");
    assert.equal(detailNode.content.intent, hugeObjective);
    assert.equal(detailNode.content.summary, hugeSummary);
    assert.equal(detailNode.content.note, hugeNote);
    assert.equal(detailNode.content.result, hugeResult);
    assert.equal(detailNode.content.steps.length, 12);
    assert.equal(detailNode.content.amendments.length, 8);
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R5-3 & R5-4: Mobile 390x844 polish (Calendar pills, >=36px banner/chat targets, Fleet Admin scroll tables), Documents instant delete feedback, and zero allow-scripts+allow-same-origin iframe warnings", async () => {
  const calendarCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/calendar.css"),
    "utf8",
  );
  const onboardingTsx = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/onboarding-banner.tsx"),
    "utf8",
  );
  const globalsCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/app/globals.css"),
    "utf8",
  );
  const adminCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/admin/admin.css"),
    "utf8",
  );
  const nativeCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/native.css"),
    "utf8",
  );
  const personalDocsTsx = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/personal-documents.tsx"),
    "utf8",
  );
  const browserHostJs = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/browser-host.js"),
    "utf8",
  );

  // R5-3A: Calendar day cells and event pills clamp width and truncate cleanly.
  assert.match(
    calendarCss,
    /\.calendar-day\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow:\s*hidden/s,
  );
  assert.match(
    calendarCss,
    /\.calendar-event\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/s,
  );
  assert.match(
    calendarCss,
    /\.calendar-chip\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/s,
  );

  // R5-3B: OnboardingBanner buttons & Chat composer chips have min-height >= 36px on mobile (<=700px).
  assert.match(
    onboardingTsx,
    /@media\s*\(max-width:\s*700px\)\s*\{[^}]*\[data-onboarding-banner="true"\]\s+button\s*\{[^}]*min-height:\s*36px/s,
  );
  const mobileGlobals = globalsCss.slice(globalsCss.indexOf("@media (max-width: 700px)"));
  assert.match(
    mobileGlobals,
    /\.composer-context,\s*\.composer-model-settings\s*\{[^}]*min-height:\s*36px/s,
  );

  // R5-3C: Fleet Admin responsive table containers clamp inside grid with touch horizontal scroll.
  assert.match(
    adminCss,
    /\.admin-table-wrap\s*\{[^}]*max-width:\s*100%[^}]*min-width:\s*0[^}]*overflow-x:\s*auto[^}]*-webkit-overflow-scrolling:\s*touch/s,
  );
  assert.match(
    nativeCss,
    /\.admin-console-section\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[^}]*min-width:\s*0[^}]*max-width:\s*100%/s,
  );

  // R5-4A: Documents delete immediately removes item from listing state and clears stale filename from notice/selection.
  assert.ok(
    personalDocsTsx.includes("applyDeletedItemToListing"),
    "PersonalDocuments must optimistically remove deleted items from listing state",
  );
  assert.equal(
    personalDocsTsx.includes('setNotice(`Deleted "${deletedName}".`)'),
    false,
    "Delete confirmation banner must not leave deleted filename lingering in the DOM",
  );
  // Compile and unit-test applyDeletedItemToListing directly.
  const cacheDir = path.join(GATEWAY_ROOT, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheDir, "omos-r5-docs-delete-"));
  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  globalThis.__OMOS_INITIAL__ = {
    channel: "r5-docs-delete-test",
    route: "/documents",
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
          "template/src/components/native/personal-documents.tsx",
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
    const modPath = path.join(tmpDir, "personal-documents.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const { applyDeletedItemToListing } = await import(pathToFileURL(modPath));
    const before = {
      actorId: "alice",
      folder: "",
      query: "",
      breadcrumbs: [{ name: "My Uploads", path: "" }],
      folders: [{ path: "briefs", name: "briefs", parent: "", createdAt: "", updatedAt: "" }],
      files: [
        { path: "temp-note.txt", name: "temp-note.txt", folder: "", size: 120, mimeType: "text/plain", sha256: null, uploadedAt: "", updatedAt: "" },
        { path: "keep.txt", name: "keep.txt", folder: "", size: 80, mimeType: "text/plain", sha256: null, uploadedAt: "", updatedAt: "" },
      ],
      allFolders: ["briefs"],
      summary: { totalFiles: 2, totalFolders: 1, totalBytes: 200 },
    };
    const after = applyDeletedItemToListing(before, { kind: "file", path: "temp-note.txt" });
    assert.equal(after.files.length, 1);
    assert.equal(after.files[0].name, "keep.txt");
    assert.equal(after.summary.totalFiles, 1);
    assert.equal(after.summary.totalBytes, 80);
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // R5-4B: Zero iframes anywhere in apps/gateway combine allow-scripts + allow-same-origin.
  assert.equal(
    /allow-scripts[^"']*allow-same-origin|allow-same-origin[^"']*allow-scripts/.test(
      browserHostJs,
    ),
    false,
    "browser-host.js must never combine allow-scripts and allow-same-origin on an iframe sandbox",
  );
  // Workspace UI srcdoc iframe retains strict opaque sandbox (no allow-same-origin).
  assert.ok(
    browserHostJs.includes('frame.setAttribute("sandbox", "allow-scripts allow-forms allow-downloads")'),
    "Editable workspace srcdoc iframe must remain strictly opaque without allow-same-origin",
  );
  // Unavailable browser srcdoc notice uses empty sandbox (no scripts, no same-origin).
  assert.ok(
    browserHostJs.includes('frame.setAttribute("sandbox", "")'),
    "Static unavailable-browser srcdoc iframe must use empty sandbox",
  );
});

test("R6-2A: createFingerprintReadCache stale-while-revalidate returns stale immediately (<10ms), single-flight dedupes background refresh, respects 60s max stale cap, and bypasses on fresh/invalidate", async () => {
  assert.equal(DEFAULT_FINGERPRINT_MAX_STALE_AGE_MS, 60_000);
  let virtualNow = 1_700_000_000_000;
  let computeCount = 0;
  let gate = null;
  let bgErrors = 0;
  const cache = createFingerprintReadCache({
    ttlMs: 5 * 60 * 1000,
    maxStaleAgeMs: 60_000,
    staleWhileRevalidate: true,
    now: () => virtualNow,
    onBackgroundError: () => {
      bgErrors += 1;
    },
  });

  // 1. Cold miss computes synchronously.
  const cold = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-1",
    compute: async () => {
      computeCount += 1;
      return { version: computeCount };
    },
  });
  assert.equal(cold.hit, false);
  assert.equal(cold.stale, false);
  assert.deepEqual(cold.value, { version: 1 });
  assert.equal(computeCount, 1);

  // 2. Fingerprint changes within 60s -> returns stale immediately while kicking off ONE single-flight background refresh!
  virtualNow += 15_000;
  let releaseRefresh;
  gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  const t0 = Date.now();
  const swr1 = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-2",
    compute: async ({ fingerprintChanged }) => {
      assert.equal(fingerprintChanged, true);
      computeCount += 1;
      await gate;
      return { version: computeCount };
    },
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 50, `SWR must return immediately without awaiting refresh, took ${elapsedMs}ms`);
  assert.equal(swr1.hit, true);
  assert.equal(swr1.stale, true);
  assert.equal(swr1.revalidating, true);
  assert.equal(swr1.deduped, false);
  assert.deepEqual(swr1.value, { version: 1 });

  // Concurrent second read during in-flight refresh ALSO gets stale immediately and dedupes background compute.
  const swr2 = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-2",
    compute: async () => {
      computeCount += 1;
      return { version: 999 };
    },
  });
  assert.equal(swr2.stale, true);
  assert.equal(swr2.deduped, true);
  assert.deepEqual(swr2.value, { version: 1 });

  // Finish background refresh -> next read gets fresh version 2 with 0 extra computes!
  releaseRefresh();
  await cache.waitForInFlight("actor-a");
  assert.equal(computeCount, 2);

  const warm2 = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-2",
    compute: async () => {
      computeCount += 1;
      return { version: 999 };
    },
  });
  assert.equal(warm2.hit, true);
  assert.equal(warm2.stale, false);
  assert.deepEqual(warm2.value, { version: 2 });
  assert.equal(computeCount, 2);

  // 3. Explicit fresh=true bypasses SWR and computes synchronously!
  const explicitFresh = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-3",
    fresh: true,
    compute: async () => {
      computeCount += 1;
      return { version: computeCount };
    },
  });
  assert.equal(explicitFresh.hit, false);
  assert.equal(explicitFresh.stale, false);
  assert.deepEqual(explicitFresh.value, { version: 3 });

  // 4. Advance clock past 60s maxStaleAgeMs ceiling -> fingerprint change must NOT serve arbitrarily stale data!
  virtualNow += 65_000;
  const expiredStale = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-4",
    compute: async () => {
      computeCount += 1;
      return { version: computeCount };
    },
  });
  assert.equal(expiredStale.hit, false);
  assert.equal(expiredStale.stale, false);
  assert.deepEqual(expiredStale.value, { version: 4 });

  // 5. Explicit invalidation clears warm entry so post-mutation read is strictly fresh.
  cache.invalidate("actor-a");
  const afterInvalidate = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-4",
    compute: async () => {
      computeCount += 1;
      return { version: computeCount };
    },
  });
  assert.equal(afterInvalidate.hit, false);
  assert.equal(afterInvalidate.stale, false);
  assert.deepEqual(afterInvalidate.value, { version: 5 });

  // 6. Background refresh error is isolated (no unhandled rejection) and retains warm snapshot.
  const bgFailRes = await cache.getOrCompute({
    scopeKey: "actor-a",
    fingerprint: "fp-5",
    compute: async () => {
      throw new Error("transient fossil lock");
    },
  });
  assert.equal(bgFailRes.stale, true);
  await cache.waitForInFlight("actor-a");
  assert.equal(bgErrors, 1);
});

test("R6-2B: scheduleStartupCachePrewarm and createApplication pre-warm /api/work and /api/contracts sequentially without blocking startup", async () => {
  assert.equal(DEFAULT_STARTUP_PREWARM_DELAY_MS, 1500);

  // 1. Unit test helper: bounded maxTargets, sequential order, and per-target error isolation.
  const visited = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const errors = [];
  const prewarmer = scheduleStartupCachePrewarm({
    delayMs: 60_000,
    maxTargets: 3,
    listTargets: () => ["a", "b-fail", "c", "d-capped"],
    warmTarget: async (target) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      visited.push(target);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      if (target === "b-fail") throw new Error("isolated failure");
    },
    onError: (err, target) => errors.push({ target, message: err.message }),
  });
  const summary = await prewarmer.runNow();
  prewarmer.cancel();
  assert.deepEqual(visited, ["a", "b-fail", "c"]);
  assert.equal(maxConcurrent, 1, "Pre-warm must run sequentially to avoid startup fork storms");
  assert.equal(summary.warmed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].target, "b-fail");

  // 2. End-to-end createApplication pre-warm: first HTTP /api/work and /api/contracts requests hit warm cache (0 extra computes).
  const tmpDir = makeTempDir("omos-r6-prewarm-");
  let workComputeCalls = 0;
  let contractComputeCalls = 0;
  class PrewarmNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workComputeCalls += 1;
        return { tasks: [], files: [] };
      }
      return super.request(method, params);
    }
  }
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_CACHE_PREWARM_DELAY_MS: "25",
    },
    token: "r6-prewarm-token",
    createClient: () => new PrewarmNativeClient(),
    buildContractsPayload: async () => {
      contractComputeCalls += 1;
      return {
        actorId: "local-owner",
        companyContracts: [{ id: "c-1", title: "Contract 1" }],
        localDrafts: [],
        personalMemory: [],
      };
    },
  });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    // Wait for non-blocking startup pre-warm to finish.
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(workComputeCalls >= 1, "Startup pre-warm must warm /api/work cache");
    assert.ok(contractComputeCalls >= 1, "Startup pre-warm must warm /api/contracts cache");

    const workCallsAfterPrewarm = workComputeCalls;
    const contractCallsAfterPrewarm = contractComputeCalls;
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1]).csrf;
    const clientId = randomUUID();

    const firstWork = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-client": clientId,
        "x-omos-csrf": csrf,
      },
      body: JSON.stringify({ method: "GET", url: "/api/work" }),
    });
    assert.equal(firstWork.status, 200);
    assert.equal(
      workComputeCalls,
      workCallsAfterPrewarm,
      "Very first user GET /api/work after boot must hit pre-warmed cache",
    );

    const firstContracts = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-client": clientId,
        "x-omos-csrf": csrf,
      },
      body: JSON.stringify({ method: "GET", url: "/api/contracts" }),
    });
    assert.equal(firstContracts.status, 200);
    assert.equal(
      contractComputeCalls,
      contractCallsAfterPrewarm,
      "Very first user GET /api/contracts after boot must hit pre-warmed cache",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R6-3 & R6-4: Composer textarea auto-grow (<=160px cap, reset on empty) and optimistic instant Stop/Cancel guard", async () => {
  const tmpDir = makeTempDir("omos-r6-composer-");
  try {
    const out = await esbuild({
      entryPoints: [
        path.join(GATEWAY_ROOT, "template/src/lib/chat/composer-helpers.ts"),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
    });
    const modPath = path.join(tmpDir, "composer-helpers.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const {
      COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
      resizeComposerTextarea,
      createOptimisticTurnGuard,
    } = await import(pathToFileURL(modPath));

    // 1. R6-3: Composer textarea auto-grow logic.
    assert.equal(COMPOSER_TEXTAREA_MAX_HEIGHT_PX, 160);
    const fakeEl = {
      value: "Line 1\nLine 2\nLine 3\nLine 4",
      scrollHeight: 96,
      style: { height: "", overflowY: "" },
    };
    const grown4Lines = resizeComposerTextarea(fakeEl, { minHeight: 65 });
    assert.equal(grown4Lines.heightPx, 96);
    assert.equal(fakeEl.style.height, "96px");
    assert.equal(fakeEl.style.overflowY, "hidden");
    assert.equal(grown4Lines.reset, false);

    // Beyond 160px caps height at 160px and enables vertical scrolling.
    fakeEl.scrollHeight = 240;
    const capped = resizeComposerTextarea(fakeEl, { minHeight: 65 });
    assert.equal(capped.heightPx, 160);
    assert.equal(fakeEl.style.height, "160px");
    assert.equal(fakeEl.style.overflowY, "auto");

    // Empty input resets smoothly back to CSS default height.
    fakeEl.value = "";
    fakeEl.scrollHeight = 65;
    const reset = resizeComposerTextarea(fakeEl, { minHeight: 65 });
    assert.equal(reset.reset, true);
    assert.equal(fakeEl.style.height, "");
    assert.equal(fakeEl.style.overflowY, "hidden");

    // 2. R6-4: Optimistic Stop/Cancel guard aborts synchronously and drops late events from aborted turnId.
    const guard = createOptimisticTurnGuard();
    const turn1 = guard.beginTurn("turn-1");
    assert.equal(guard.isCurrent(turn1.epoch, "turn-1"), true);
    assert.equal(turn1.controller.signal.aborted, false);

    const abortOutcome = guard.abortOptimistically();
    assert.equal(abortOutcome.wasAborted, true);
    assert.equal(abortOutcome.abortedTurnId, "turn-1");
    assert.equal(turn1.controller.signal.aborted, true);
    assert.equal(guard.isCurrent(turn1.epoch, "turn-1"), false);
    assert.equal(guard.isAbortedTurn("turn-1"), true);

    // Immediate follow-up turn starts cleanly while late events carrying aborted turn-1 are dropped!
    const turn2 = guard.beginTurn("turn-2");
    assert.equal(guard.isCurrent(turn2.epoch, "turn-2"), true);
    assert.equal(guard.isCurrent(turn2.epoch, "turn-1"), false);
    assert.equal(guard.isCurrent(turn1.epoch, "turn-2"), false);

    // 3. Static invariants on chat-experience.tsx and globals.css.
    const chatSrc = fs.readFileSync(
      path.join(GATEWAY_ROOT, "template/src/components/chat/chat-experience.tsx"),
      "utf8",
    );
    assert.ok(
      chatSrc.includes("resizeComposerTextarea("),
      "chat-experience.tsx must wire resizeComposerTextarea for auto-grow",
    );
    assert.ok(
      chatSrc.includes("turnGuard.current.abortOptimistically()"),
      "chat-experience.tsx Stop button must abort optimistically without awaiting /api/chat/cancel",
    );
    assert.ok(
      chatSrc.includes("cancelPayload.turnId = abortedTurnId"),
      "chat-experience.tsx background cancel must pass explicit turnId so fast follow-up turns are never cancelled",
    );
    const globalsCss = fs.readFileSync(
      path.join(GATEWAY_ROOT, "template/src/app/globals.css"),
      "utf8",
    );
    assert.match(globalsCss, /\.composer textarea[\s\S]*max-height:\s*160px/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R7-1: shouldInvalidateReadCachesForHostMutation scopes invalidation strictly and preserves warm /api/work and /api/contracts across invites, activity pings, and browser wake/sleep", async () => {
  // 1. Operational / pairing / surface / auth mutations MUST NOT invalidate read caches.
  for (const [method, pathname] of [
    ["GET", "/api/host/contracts"],
    ["GET", "/api/host/company"],
    ["POST", "/api/host/actors/alice/invite"],
    ["POST", "/api/host/actors/alice/activity"],
    ["POST", "/api/host/actors/alice/verify-session"],
    ["POST", "/api/host/actors/alice/channels"],
    ["POST", "/api/host/actors/alice/sandbox"],
    ["POST", "/api/host/surfaces/alice/browser/wake"],
    ["POST", "/api/host/surfaces/alice/browser/sleep"],
    ["POST", "/api/host/surfaces/alice/browser/provision"],
    ["POST", "/api/host/surfaces/reap-idle"],
    ["POST", "/api/host/channels/pair/redeem"],
    ["POST", "/api/host/invites/inspect"],
    ["POST", "/api/host/apps/verify-ticket"],
    ["PUT", "/api/host/branding"],
  ]) {
    assert.equal(
      shouldInvalidateReadCachesForHostMutation(method, pathname),
      false,
      `Expected ${method} ${pathname} NOT to invalidate read caches`,
    );
  }

  // 2. Contract / company / approval / capability / actor mutations MUST invalidate appropriately.
  for (const [method, pathname] of [
    ["POST", "/api/host/contracts"],
    ["PATCH", "/api/host/contracts/c-1"],
    ["POST", "/api/host/company"],
    ["POST", "/api/host/company/sync"],
    ["POST", "/api/host/approvals"],
    ["POST", "/api/host/proposals"],
    ["POST", "/api/host/proposals/decide"],
    ["POST", "/api/host/capabilities/cap-1"],
    ["POST", "/api/host/actors"],
    ["POST", "/api/host/actors/mint"],
    ["DELETE", "/api/host/actors/alice"],
    ["POST", "/api/host/actors/alice/role"],
    ["POST", "/api/host/actors/alice/revoke"],
    ["POST", "/api/host/actors/alice/reset"],
    ["POST", "/api/host/work"],
    ["POST", "/api/host/tasks/alice"],
  ]) {
    assert.equal(
      shouldInvalidateReadCachesForHostMutation(method, pathname),
      true,
      `Expected ${method} ${pathname} to invalidate read caches`,
    );
  }

  // 3. Verify fine-grained scoping in resolveHostMutationCacheInvalidation.
  const contractPlan = resolveHostMutationCacheInvalidation(
    "POST",
    "/api/host/contracts",
  );
  assert.equal(contractPlan.invalidateContracts, true);
  assert.equal(contractPlan.invalidateWork, false);

  const actorDeletePlan = resolveHostMutationCacheInvalidation(
    "DELETE",
    "/api/host/actors/alice",
  );
  assert.equal(actorDeletePlan.invalidateWork, true);
  assert.equal(actorDeletePlan.invalidateContracts, true);
  assert.equal(actorDeletePlan.actorId, "alice");

  const actorRolePlan = resolveHostMutationCacheInvalidation(
    "POST",
    "/api/host/actors/alice/role",
  );
  assert.equal(actorRolePlan.invalidateContracts, true);
  assert.equal(actorRolePlan.invalidateWork, false);
  assert.equal(actorRolePlan.actorId, "alice");

  // 4. Live HTTP check: POST /api/host/actors/:id/invite and /activity keep warm caches intact!
  const tmpDir = makeTempDir("omos-r7-cache-scope-");
  let workComputeCalls = 0;
  let contractComputeCalls = 0;
  class CountingNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workComputeCalls += 1;
        return { tasks: [], files: [] };
      }
      return super.request(method, params);
    }
  }
  const token = "r7-scope-token";
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_CACHE_PREWARM_DELAY_MS: "25",
    },
    token,
    createClient: () => new CountingNativeClient(),
    buildContractsPayload: async () => {
      contractComputeCalls += 1;
      return {
        actorId: "local-owner",
        companyContracts: [{ id: "c-1", title: "Contract 1" }],
        localDrafts: [],
        personalMemory: [],
      };
    },
  });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;

    // Mint an actor first so we can send invite + activity pings for it.
    const mintRes = await fetch(`http://127.0.0.1:${port}/api/host/actors/mint`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        actorId: "alice",
        name: "Alice Example",
        role: "member",
      }),
    });
    assert.equal(mintRes.status, 201);

    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1]).csrf;
    const clientId = randomUUID();
    const bridgeGet = (targetUrl) =>
      fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({ method: "GET", url: targetUrl }),
      });

    // Ensure startup pre-warm has completed before taking baseline cache counters.
    await app.startupPrewarmer?.runNow();
    // Warm both caches.
    assert.equal((await bridgeGet("/api/work")).status, 200);
    assert.equal((await bridgeGet("/api/contracts")).status, 200);
    const workAfterWarm = workComputeCalls;
    const contractsAfterWarm = contractComputeCalls;

    // Fire invite mint + activity ping via bearer API.
    const inviteRes = await fetch(
      `http://127.0.0.1:${port}/api/host/actors/alice/invite`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlMinutes: 30 }),
      },
    );
    assert.equal(inviteRes.status, 201);

    const activityRes = await fetch(
      `http://127.0.0.1:${port}/api/host/actors/alice/activity`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "telegram" }),
      },
    );
    assert.equal(activityRes.status, 200);

    // Both /api/work and /api/contracts MUST still be cache hits!
    assert.equal((await bridgeGet("/api/work")).status, 200);
    assert.equal((await bridgeGet("/api/contracts")).status, 200);
    assert.equal(
      workComputeCalls,
      workAfterWarm,
      "Invite/activity pings must not wipe warm workCache",
    );
    assert.equal(
      contractComputeCalls,
      contractsAfterWarm,
      "Invite/activity pings must not wipe warm contractsCache",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R7-3: Settings Advanced collapses raw diagnostics (<15 KB default) and editable organisation timezone enforces owner/admin vs member permissions", async () => {
  // 1. Backend timezone permissions & persistence via createApplication.
  assert.equal(canActorEditOrganisationTimezone(null), true);
  assert.equal(
    canActorEditOrganisationTimezone({
      actorId: null,
      role: "owner",
      isScopedEmployee: false,
    }),
    true,
  );
  assert.equal(
    canActorEditOrganisationTimezone({
      actorId: "alice",
      role: "org_admin",
      isScopedEmployee: true,
    }),
    true,
  );
  assert.equal(
    canActorEditOrganisationTimezone({
      actorId: "bob",
      role: "member",
      isScopedEmployee: true,
    }),
    false,
  );
  assert.equal(isValidIanaTimezone("Europe/London"), true);
  assert.equal(isValidIanaTimezone("Mars/Olympus_Mons"), false);

  const tmpDir = makeTempDir("omos-r7-settings-tz-");
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_ORG_TIMEZONE: "UTC",
    },
    token: "r7-tz-token",
    createClient: () => new MockNativeClient(),
  });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1]).csrf;

    // Single-user owner: direct GET /api/timezone works without x-omos-client and returns canEdit: true.
    const ownerGet = await fetch(`http://127.0.0.1:${port}/api/timezone`, {
      headers: { cookie },
    });
    assert.equal(ownerGet.status, 200);
    const ownerTz = await ownerGet.json();
    assert.equal(ownerTz.timezone, "UTC");
    assert.equal(ownerTz.canEdit, true);

    // Owner updates timezone via PUT /api/timezone.
    const ownerPut = await fetch(`http://127.0.0.1:${port}/api/timezone`, {
      method: "PUT",
      headers: {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        timezone: "Europe/London",
        expectedRevision: ownerTz.revision,
      }),
    });
    assert.equal(ownerPut.status, 200);
    const updatedTz = await ownerPut.json();
    assert.equal(updatedTz.timezone, "Europe/London");
    assert.equal(updatedTz.revision, ownerTz.revision + 1);
    assert.equal(updatedTz.canEdit, true);

    // Invalid IANA timezone returns 400.
    const badPut = await fetch(`http://127.0.0.1:${port}/api/timezone`, {
      method: "PUT",
      headers: {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ timezone: "Not/A_Real_Zone" }),
    });
    assert.equal(badPut.status, 400);

    // Non-admin member: GET returns canEdit: false, PUT returns 403.
    const memberGet = await fetch(`http://127.0.0.1:${port}/api/timezone`, {
      headers: {
        cookie,
        "x-omos-actor-id": "isabel",
        "x-omos-actor-name": "Isabel Member",
        "x-omos-actor-role": "member",
      },
    });
    assert.equal(memberGet.status, 200);
    const memberTz = await memberGet.json();
    assert.equal(memberTz.timezone, "Europe/London");
    assert.equal(memberTz.canEdit, false);

    const memberPut = await fetch(`http://127.0.0.1:${port}/api/timezone`, {
      method: "PUT",
      headers: {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "x-omos-csrf": csrf,
        "content-type": "application/json",
        "x-omos-actor-id": "isabel",
        "x-omos-actor-name": "Isabel Member",
        "x-omos-actor-role": "member",
      },
      body: JSON.stringify({ timezone: "America/New_York" }),
    });
    assert.equal(memberPut.status, 403);

    // 2. Render Settings -> Advanced and OrganisationTimezoneSetting via React SSR.
    globalThis.__OMOS_INITIAL__ = {
      channel: "r7-settings-test",
      route: "/settings/advanced",
      state: {},
      projection: { records: [] },
      bootstrap: {
        branding: {
          companyName: "Example Co",
          assistantName: "Assistant",
        },
      },
    };
    const origWindow = globalThis.window;
    const origAddEvent = globalThis.addEventListener;
    globalThis.addEventListener = () => {};
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      localStorage: { getItem: () => null, setItem: () => {} },
    };
    try {
      const cacheDir = path.join(GATEWAY_ROOT, ".cache-tests");
      fs.mkdirSync(cacheDir, { recursive: true });
      const bundleDir = fs.mkdtempSync(path.join(cacheDir, "omos-r7-settings-"));
      try {
        const out = await esbuild({
          entryPoints: [
            path.join(
              GATEWAY_ROOT,
              "template/src/components/native/settings.tsx",
            ),
          ],
          bundle: true,
          write: false,
          platform: "node",
          format: "esm",
          packages: "external",
          tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
        });
        const settingsModPath = path.join(bundleDir, "settings.mjs");
        fs.writeFileSync(settingsModPath, out.outputFiles[0].text);
        const React = (await import("react")).default;
        const { renderToStaticMarkup } = await import("react-dom/server");
        const {
          AdvancedSettingsPanel,
          OrganisationTimezoneSetting,
          buildTimezoneOptions,
        } = await import(pathToFileURL(settingsModPath));

        // Huge 400 KB raw diagnostic payload must collapse cleanly to <15 KB on default render.
        const hugePayload = {
          profile: "standard",
          schema_version: 2,
          execution_policy: { max_steps: 200 },
          verification_records: Array.from({ length: 400 }, (_, i) => ({
            id: `rec-${i}`,
            blob: "X".repeat(950),
          })),
        };
        const advHtml = renderToStaticMarkup(
          React.createElement(AdvancedSettingsPanel, {
            data: { model_data: hugePayload },
          }),
        );
        assert.ok(
          advHtml.length < 15 * 1024,
          `Expected collapsed Advanced DOM < 15 KB, got ${advHtml.length} chars`,
        );
        assert.ok(advHtml.includes("Show raw diagnostics"));
        assert.ok(advHtml.includes('aria-expanded="false"'));
        assert.equal(
          advHtml.includes("X".repeat(200)),
          false,
          "Raw 400 KB JSON dump must not render until expanded",
        );

        // Owner sees editable <select> including common zones + non-preset current zone.
        const ownerOptions = buildTimezoneOptions("Pacific/Auckland");
        assert.equal(ownerOptions[0], "Pacific/Auckland");
        assert.ok(ownerOptions.includes("Europe/London"));
        assert.ok(ownerOptions.includes("America/New_York"));
        assert.ok(ownerOptions.includes("Asia/Singapore"));

        const ownerTzHtml = renderToStaticMarkup(
          React.createElement(OrganisationTimezoneSetting, {
            initialConfig: {
              timezone: "Europe/London",
              revision: 2,
              updatedAt: "",
              canEdit: true,
            },
          }),
        );
        assert.ok(ownerTzHtml.includes('id="organisation-timezone-select"'));
        assert.ok(ownerTzHtml.includes("Europe/London"));
        assert.ok(ownerTzHtml.includes("America/New_York"));

        // Member sees read-only timezone without any <select> or alert.
        const memberTzHtml = renderToStaticMarkup(
          React.createElement(OrganisationTimezoneSetting, {
            initialConfig: {
              timezone: "Europe/London",
              revision: 2,
              updatedAt: "",
              canEdit: false,
            },
          }),
        );
        assert.ok(memberTzHtml.includes("Europe/London"));
        assert.ok(
          memberTzHtml.includes('data-testid="organisation-timezone-readonly"'),
        );
        assert.equal(memberTzHtml.includes("<select"), false);
        assert.equal(memberTzHtml.includes('role="alert"'), false);
      } finally {
        await fsp.rm(bundleDir, { recursive: true, force: true });
      }
    } finally {
      globalThis.window = origWindow;
      globalThis.addEventListener = origAddEvent;
      delete globalThis.__OMOS_INITIAL__;
    }
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R7-4: Synchronous optimistic Stop unlocks composer before microtasks, sidebar exposes rename button, and MessageResponse autolinks bare URLs while preserving code blocks", async () => {
  const cacheDir = path.join(GATEWAY_ROOT, ".cache-tests");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheDir, "omos-r7-chat-ux-"));
  try {
    // 1. Synchronous optimistic Stop ordering and stale-finally isolation.
    const composerOut = await esbuild({
      entryPoints: [
        path.join(GATEWAY_ROOT, "template/src/lib/chat/composer-helpers.ts"),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
    });
    const composerModPath = path.join(tmpDir, "composer-helpers.mjs");
    fs.writeFileSync(composerModPath, composerOut.outputFiles[0].text);
    const { createOptimisticTurnGuard, executeOptimisticStop } = await import(
      pathToFileURL(composerModPath)
    );

    const guard = createOptimisticTurnGuard();
    const oldTurn = guard.beginTurn("turn-slow");
    let busy = true;
    const timeline = [];

    executeOptimisticStop({
      abort: () => guard.abortOptimistically(),
      flushUnlock: () => {
        busy = false;
        timeline.push("sync-unlock");
      },
      onBackgroundCancel: ({ abortedTurnId }) => {
        timeline.push(`bg-cancel:${abortedTurnId}`);
      },
    });

    // Synchronously unlocked BEFORE any microtask runs!
    assert.equal(busy, false);
    assert.equal(oldTurn.controller.signal.aborted, true);
    assert.deepEqual(timeline, ["sync-unlock"]);

    // User immediately starts a follow-up turn before background cancel completes.
    const nextTurn = guard.beginTurn("turn-fast");
    busy = true;

    // Late finally from old aborted turn MUST NOT unlock or clobber the new turn.
    guard.finishTurn(oldTurn.epoch, oldTurn.controller);
    if (guard.isCurrent(oldTurn.epoch)) {
      busy = false;
    }
    assert.equal(busy, true, "Late aborted turn finally must not clobber active follow-up turn");
    assert.equal(guard.isCurrent(nextTurn.epoch, "turn-fast"), true);

    await Promise.resolve();
    assert.deepEqual(timeline, ["sync-unlock", "bg-cancel:turn-slow"]);

    // Verify chat-experience.tsx wires flushSync inside cancel().
    const chatSrc = fs.readFileSync(
      path.join(GATEWAY_ROOT, "template/src/components/chat/chat-experience.tsx"),
      "utf8",
    );
    assert.ok(chatSrc.includes('from "react-dom"'));
    assert.ok(chatSrc.includes("flushSync("));
    assert.ok(chatSrc.includes("executeOptimisticStop("));

    // 2. Sidebar rename button enabled in ui.json and accessible in recent-conversations.tsx.
    const uiJson = JSON.parse(
      fs.readFileSync(path.join(GATEWAY_ROOT, "template/src/ui.json"), "utf8"),
    );
    const recentTemplate = uiJson.records
      .map((r) => r.value)
      .find((v) => v.type === "template" && v.id === "template.layout.recent-conversations");
    assert.ok(recentTemplate, "Missing template.layout.recent-conversations in ui.json");
    assert.equal(recentTemplate.nodes.n4.props.className, "chat-rename-button");
    assert.notEqual(
      recentTemplate.nodes.n4.enabled,
      false,
      "chat-rename-button (n4) must be enabled in ui.json",
    );
    const recentSrc = fs.readFileSync(
      path.join(
        GATEWAY_ROOT,
        "template/src/components/layout/recent-conversations.tsx",
      ),
      "utf8",
    );
    assert.ok(recentSrc.includes('aria-label="Rename conversation"'));
    assert.ok(recentSrc.includes('className="chat-rename-button"'));

    // 3. GFM autolinks in MessageResponse render bare URLs as <a> while preserving inline & fenced code blocks.
    const msgOut = await esbuild({
      entryPoints: [
        path.join(
          GATEWAY_ROOT,
          "template/src/components/ai-elements/message.tsx",
        ),
      ],
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      packages: "external",
      loader: { ".css": "empty" },
      tsconfig: path.join(GATEWAY_ROOT, "tsconfig.json"),
    });
    const msgModPath = path.join(tmpDir, "message.mjs");
    fs.writeFileSync(msgModPath, msgOut.outputFiles[0].text);
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { MessageResponse } = await import(pathToFileURL(msgModPath));

    const md = [
      "Visit https://www.gov.uk/check-uk-visa for official guidance.",
      "Inline code: `https://inline.example.com/path`.",
      "",
      "```txt",
      "https://fenced.example.com/code",
      "```",
      "",
      "Blocked: [click](javascript:alert(1))",
    ].join("\n");
    const rendered = renderToStaticMarkup(
      React.createElement(MessageResponse, { streaming: false }, md),
    );
    assert.match(
      rendered,
      /<a[^>]+href="https:\/\/www\.gov\.uk\/check-uk-visa"[^>]*rel="noopener noreferrer"[^>]*target="_blank"[^>]*>https:\/\/www\.gov\.uk\/check-uk-visa<\/a>/,
      "Bare https:// URL must autolink into an external <a> tag with rel=noopener noreferrer target=_blank",
    );
    assert.equal(
      rendered.includes('href="https://inline.example.com/path"'),
      false,
      "Inline code URL must not be autolinked",
    );
    assert.ok(rendered.includes("https://inline.example.com/path"));
    assert.equal(
      rendered.includes('href="https://fenced.example.com/code"'),
      false,
      "Fenced code block URL must not be autolinked",
    );
    assert.ok(rendered.includes("https://fenced.example.com/code"));
    assert.equal(
      rendered.includes('href="javascript:'),
      false,
      "javascript: URLs must remain blocked",
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R8-4: Sidebar rename auto-disables automatic title on custom edit, preserves manual toggle back to auto, and server rename defaults to manual when titleMode is omitted", async () => {
  const cacheDir = path.join(GATEWAY_ROOT, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheDir, "omos-r8-rename-"));
  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  globalThis.__OMOS_INITIAL__ = {
    channel: "r8-rename-test",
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
    const modPath = path.join(tmpDir, "recent-conversations-r8.mjs");
    fs.writeFileSync(modPath, out.outputFiles[0].text);
    const { resolveSidebarRenameInputChange } = await import(
      pathToFileURL(modPath)
    );

    // 1. Typing a non-empty custom title automatically disables automatic mode.
    const edited = resolveSidebarRenameInputChange({
      nextTitle: "Q4 Board Prep",
      originalTitle: "Draft summary",
      currentAutomatic: true,
    });
    assert.equal(edited.title, "Q4 Board Prep");
    assert.equal(edited.automatic, false);

    // 2. Unchanged text or empty text preserves currentAutomatic (user can still toggle back to auto).
    const unchanged = resolveSidebarRenameInputChange({
      nextTitle: "Draft summary",
      originalTitle: "Draft summary",
      currentAutomatic: true,
    });
    assert.equal(unchanged.automatic, true);

    const cleared = resolveSidebarRenameInputChange({
      nextTitle: "   ",
      originalTitle: "Draft summary",
      currentAutomatic: true,
    });
    assert.equal(cleared.automatic, true);

    // 3. Static checks for Escape cancel, Enter form submit, and switch manual override.
    const recentSrc = fs.readFileSync(
      path.join(
        GATEWAY_ROOT,
        "template/src/components/layout/recent-conversations.tsx",
      ),
      "utf8",
    );
    assert.ok(recentSrc.includes("resolveSidebarRenameInputChange({"));
    assert.ok(recentSrc.includes("setAutomatic(event.target.checked)"));
    assert.ok(recentSrc.includes('if (event.key === "Escape" && !saving)'));

    // 4. Server-side SessionService.rename preserves custom title on manual or omitted titleMode,
    //    and re-derives automatic title when explicitly toggled back to titleMode: "auto".
    const { SessionService } = await import(
      "../src/gateway/session-service.mjs"
    );
    class RenameNative extends EventEmitter {
      async request(method, params) {
        if (method === "snapshot" && params?.action === "session") {
          return {
            history: [
              { user: { text: "Prepare Q3 compliance review checklist" } },
            ],
          };
        }
        return {};
      }
    }
    const sessions = new SessionService(new RenameNative(), {
      background: { sessions: new Set(), refresh: async () => {} },
    });
    const manualRes = await sessions.rename("sess-r8-1", {
      title: "Custom Sidebar Title",
      titleMode: "manual",
    });
    assert.equal(manualRes.conversation.title, "Custom Sidebar Title");
    assert.equal(manualRes.conversation.metadata.titleMode, "manual");

    const omittedModeRes = await sessions.rename("sess-r8-1", {
      title: "Renamed Without Explicit Mode",
    });
    assert.equal(
      omittedModeRes.conversation.title,
      "Renamed Without Explicit Mode",
    );
    assert.equal(omittedModeRes.conversation.metadata.titleMode, "manual");

    const resetAutoRes = await sessions.rename("sess-r8-1", {
      title: "Ignored When Resetting To Auto",
      titleMode: "auto",
    });
    assert.equal(resetAutoRes.conversation.metadata.titleMode, "auto");
    assert.match(
      resetAutoRes.conversation.title,
      /Prepare Q3 compliance review checklist/i,
    );
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R8-5: Post-turn debounced background /api/work refresh preserves SWR warm hits and multi-actor boot pre-warm runs with bounded concurrency", async () => {
  // 1. scheduleStartupCachePrewarm supports bounded concurrency: 2 across 4 targets with error isolation.
  let active = 0;
  let maxActive = 0;
  const warmedTargets = [];
  const prewarm = scheduleStartupCachePrewarm({
    delayMs: 60_000,
    maxTargets: 8,
    concurrency: 2,
    listTargets: () => ["actor-1", "actor-2", "actor-3-fail", "actor-4"],
    warmTarget: async (target) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      if (target === "actor-3-fail") throw new Error("isolated target failure");
      warmedTargets.push(target);
    },
  });
  const summary = await prewarm.runNow();
  prewarm.cancel();
  assert.equal(maxActive, 2, "Expected bounded concurrency of 2 across targets");
  assert.equal(summary.warmed, 3);
  assert.equal(summary.failed, 1);
  assert.equal(warmedTargets.length, 3);

  // 2. End-to-end createApplication: post-turn debounced background /api/work refresh keeps SWR warm
  //    immediately after turn_end and updates cache in the background within the debounce window.
  const tmpDir = makeTempDir("omos-r8-post-turn-");
  let workCalls = 0;
  let version = 1;
  class PostTurnNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workCalls += 1;
        return {
          tasks: [
            {
              id: `task-v${version}`,
              state: "accepted",
              created_at_ms: 1700000000000 + version * 1000,
              session: "sess-1",
              definition: {
                objective: `Completed turn v${version}`,
                version: 1,
                obligations: [],
              },
            },
          ],
          files: [],
        };
      }
      return super.request(method, params);
    }
  }
  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_CACHE_PREWARM: "0",
      OMOS_POST_TURN_WORK_REFRESH_MS: "40",
    },
    token: "r8-post-turn-token",
    createClient: () => new PostTurnNativeClient(),
  });
  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    const clientId = randomUUID();
    const bridgeGet = async (targetUrl) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({ method: "GET", url: targetUrl }),
      });
      return { status: res.status, json: await res.json() };
    };

    // Initial warm read -> v1 cached.
    const initial = await bridgeGet("/api/work");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.nodes[0].id, "task-v1");
    const callsAfterInitial = workCalls;

    // Simulate two rapid turn_end events after committing v2 to Fossil.
    version = 2;
    app.sessions.emit(
      "update",
      { id: "turn-a", session: "sess-1", status: "completed", owner: null, tools: [] },
      { data: { type: "turn_end" } },
    );
    app.sessions.emit(
      "update",
      { id: "turn-b", session: "sess-1", status: "completed", owner: null, tools: [] },
      { data: { type: "turn_end" } },
    );

    // Wait for the debounced background warm refresh (40ms) to finish.
    await new Promise((r) => setTimeout(r, 120));
    await app.workCache.waitForInFlight();
    assert.equal(
      workCalls,
      callsAfterInitial + 1,
      "Rapid turn_end events must debounce into a single background /api/work refresh",
    );

    // Subsequent GET /api/work immediately serves the refreshed v2 from warm cache (0 extra scans!).
    const callsAfterBgRefresh = workCalls;
    const afterRefresh = await bridgeGet("/api/work");
    assert.equal(afterRefresh.status, 200);
    assert.equal(afterRefresh.json.nodes[0].id, "task-v2");
    assert.equal(
      workCalls,
      callsAfterBgRefresh,
      "Post-turn background refresh must keep /api/work warm with zero foreground miss",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R8-6: telegram-bot buildChatMenuButtonPayload builds HTTPS web_app menu button and respects TELEGRAM_MENU_BUTTON_MODE=commands", () => {
  const requireCjs = createRequire(import.meta.url);
  const botPath = path.resolve(
    GATEWAY_ROOT,
    "../telegram-bot/telegram-bot.cjs",
  );
  const bot = requireCjs(botPath);

  // 1. Unset or non-HTTPS OMOS_PUBLIC_URL -> null (disabled).
  assert.equal(bot.buildChatMenuButtonPayload({ env: {} }), null);
  assert.equal(
    bot.buildChatMenuButtonPayload({
      env: { OMOS_PUBLIC_URL: "http://insecure.example.com" },
    }),
    null,
  );

  // 2. Explicit commands opt-out -> null even when HTTPS OMOS_PUBLIC_URL is set.
  assert.equal(
    bot.buildChatMenuButtonPayload({
      env: {
        OMOS_PUBLIC_URL: "https://app.example.com/",
        TELEGRAM_MENU_BUTTON_MODE: "commands",
      },
    }),
    null,
  );

  // 3. Valid HTTPS OMOS_PUBLIC_URL with default branding -> "Open App".
  assert.deepEqual(
    bot.buildChatMenuButtonPayload({
      env: { OMOS_PUBLIC_URL: "https://app.example.com/" },
      branding: { companyName: "OmniSeed" },
    }),
    {
      menu_button: {
        type: "web_app",
        text: "Open App",
        web_app: { url: "https://app.example.com" },
      },
    },
  );

  // 4. Valid HTTPS OMOS_PUBLIC_URL with short custom brand name -> uses brand name.
  assert.deepEqual(
    bot.buildChatMenuButtonPayload({
      env: { OMOS_PUBLIC_URL: "https://app.acme.example.com" },
      branding: { companyName: "Acme Desk" },
    }),
    {
      menu_button: {
        type: "web_app",
        text: "Acme Desk",
        web_app: { url: "https://app.acme.example.com" },
      },
    },
  );

  // 5. Startup wires setChatMenuButton alongside setMyCommands (non-fatal catch).
  const botSrc = fs.readFileSync(botPath, "utf8");
  assert.ok(botSrc.includes('tgCall("setChatMenuButton", menuButtonPayload)'));
});

test("R9-1: resolveMenuButtonPublicUrl falls back OMOS_PUBLIC_URL -> OPENCODE_PUBLIC_URL -> https://${PUBLIC_HOST}", () => {
  const requireCjs = createRequire(import.meta.url);
  const botPath = path.resolve(
    GATEWAY_ROOT,
    "../telegram-bot/telegram-bot.cjs",
  );
  const bot = requireCjs(botPath);

  // 1. OMOS_PUBLIC_URL wins when all three are present.
  assert.equal(
    bot.resolveMenuButtonPublicUrl({
      OMOS_PUBLIC_URL: "https://primary.example.com/",
      OPENCODE_PUBLIC_URL: "https://secondary.example.com/",
      PUBLIC_HOST: "fallback.example.com",
    }),
    "https://primary.example.com",
  );

  // 2. Falls back to OPENCODE_PUBLIC_URL when OMOS_PUBLIC_URL is unset.
  assert.equal(
    bot.resolveMenuButtonPublicUrl({
      OPENCODE_PUBLIC_URL: "https://opencode.example.com/",
      PUBLIC_HOST: "fallback.example.com",
    }),
    "https://opencode.example.com",
  );

  // 3. Falls back to PUBLIC_HOST (prepending https:// for bare hostname).
  assert.equal(
    bot.resolveMenuButtonPublicUrl({
      PUBLIC_HOST: "workspace.example.com",
    }),
    "https://workspace.example.com",
  );
  assert.equal(
    bot.resolveMenuButtonPublicUrl({
      PUBLIC_HOST: "https://already-https.example.com/",
    }),
    "https://already-https.example.com",
  );

  // 4. Insecure http:// PUBLIC_HOST is rejected, while valid fallback succeeds.
  assert.equal(
    bot.resolveMenuButtonPublicUrl({
      PUBLIC_HOST: "http://insecure.example.com",
    }),
    "",
  );
  assert.deepEqual(
    bot.buildChatMenuButtonPayload({
      env: {
        OPENCODE_PUBLIC_URL: "https://miniapp.example.com/",
      },
      branding: { companyName: "Acme Legal" },
    }),
    {
      menu_button: {
        type: "web_app",
        text: "Acme Legal",
        web_app: { url: "https://miniapp.example.com" },
      },
    },
  );
});

test("R9-2: Post-turn SWR keeps /api/work and /api/contracts warm (<20ms) across turn_start/turn_end and chat turns while hard-invalidating explicit contract mutations", async () => {
  const tmpDir = makeTempDir("omos-r9-swr-");
  const personalFossilPath = path.join(tmpDir, ".fx", "instances", "personal.fossil");
  fs.mkdirSync(path.dirname(personalFossilPath), { recursive: true });
  fs.writeFileSync(personalFossilPath, "v1-fossil-bytes");

  let workVersion = 1;
  let workComputeCalls = 0;
  let workGate = null;
  let contractsVersion = 1;
  let contractsComputeCalls = 0;
  let contractsGate = null;

  class SwrNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workComputeCalls += 1;
        if (workGate) await workGate;
        return {
          tasks: [
            {
              id: `r9-task-v${workVersion}`,
              state: "accepted",
              created_at_ms: 1700000000000 + workVersion * 1000,
              session: "sess-r9",
              definition: {
                objective: `Work snapshot v${workVersion}`,
                version: 1,
                obligations: [],
              },
            },
          ],
          files: [],
        };
      }
      return super.request(method, params);
    }
  }

  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_CACHE_PREWARM: "0",
      OMOS_POST_TURN_WORK_REFRESH_MS: "50",
    },
    token: "r9-swr-token",
    createClient: () => new SwrNativeClient(),
    buildContractsPayload: async () => {
      contractsComputeCalls += 1;
      if (contractsGate) await contractsGate;
      return {
        version: contractsVersion,
        companyContracts: [{ id: `contract-v${contractsVersion}` }],
        personalContracts: [],
        drafts: [],
      };
    },
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    const clientId = randomUUID();
    const bridgeCall = async (method, targetUrl, bodyObj = null) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({
          method,
          url: targetUrl,
          ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        }),
      });
      return { status: res.status, json: await res.json() };
    };

    // 1. Warm both /api/work and /api/contracts.
    const w1 = await bridgeCall("GET", "/api/work");
    assert.equal(w1.status, 200);
    assert.equal(w1.json.nodes[0].id, "r9-task-v1");
    const c1 = await bridgeCall("GET", "/api/contracts");
    assert.equal(c1.status, 200);
    assert.equal(c1.json.version, 1);
    assert.equal(contractsComputeCalls, 1);

    // 2. Simulate turn_start + session + tool_end + personal.fossil write + turn_end while
    //    holding both compute gates open so any synchronous rebuild would block >100ms!
    let releaseWorkGate;
    workGate = new Promise((resolve) => {
      releaseWorkGate = resolve;
    });
    let releaseContractsGate;
    contractsGate = new Promise((resolve) => {
      releaseContractsGate = resolve;
    });
    workVersion = 2;
    contractsVersion = 2;

    app.sessions.emit(
      "update",
      { id: "t-r9", session: "sess-r9", status: "running", owner: null, tools: [] },
      { data: { type: "turn_start" } },
    );
    app.sessions.emit(
      "update",
      { id: "t-r9", session: "sess-r9", status: "running", owner: null, tools: [] },
      { data: { type: "tool_end" } },
    );
    fs.writeFileSync(personalFossilPath, "v2-fossil-bytes-longer-after-chat-turn");
    app.sessions.emit(
      "update",
      { id: "t-r9", session: "sess-r9", status: "completed", owner: null, tools: [] },
      { data: { type: "turn_end" } },
    );

    // 3. Immediate GET /api/work and GET /api/contracts MUST return stale v1 via SWR immediately (<100ms, never blocked by gate!).
    const tWork = Date.now();
    const wSwr = await bridgeCall("GET", "/api/work");
    const workSwrMs = Date.now() - tWork;
    assert.equal(wSwr.status, 200);
    assert.equal(wSwr.json.nodes[0].id, "r9-task-v1");
    assert.ok(
      workSwrMs < 100,
      `Post-turn /api/work SWR must return immediately without awaiting slow rebuild, took ${workSwrMs}ms`,
    );

    const tContracts = Date.now();
    const cSwr = await bridgeCall("GET", "/api/contracts");
    const contractsSwrMs = Date.now() - tContracts;
    assert.equal(cSwr.status, 200);
    assert.equal(cSwr.json.version, 1);
    assert.ok(
      contractsSwrMs < 100,
      `Post-turn /api/contracts SWR must return immediately without awaiting slow rebuild, took ${contractsSwrMs}ms`,
    );

    // 4. Release background refresh gates and wait -> subsequent reads get v2 from warm memory with 0 extra computes!
    releaseWorkGate();
    releaseContractsGate();
    workGate = null;
    contractsGate = null;
    await app.workCache.waitForInFlight();
    await app.contractsCache.waitForInFlight();
    await new Promise((r) => setTimeout(r, 80));
    await app.workCache.waitForInFlight();
    await app.contractsCache.waitForInFlight();

    const workCallsAfterBg = workComputeCalls;
    const contractsCallsAfterBg = contractsComputeCalls;
    const w2 = await bridgeCall("GET", "/api/work");
    const c2 = await bridgeCall("GET", "/api/contracts");
    assert.equal(w2.json.nodes[0].id, "r9-task-v2");
    assert.equal(c2.json.version, 2);
    assert.equal(workComputeCalls, workCallsAfterBg);
    assert.equal(contractsComputeCalls, contractsCallsAfterBg);

    // 5. A turn_end that does NOT change personal.fossil must NOT trigger an unnecessary contractsCache rebuild!
    app.sessions.emit(
      "update",
      { id: "t-r9-noop", session: "sess-r9", status: "completed", owner: null, tools: [] },
      { data: { type: "turn_end" } },
    );
    await new Promise((r) => setTimeout(r, 100));
    await app.contractsCache.waitForInFlight();
    assert.equal(
      contractsComputeCalls,
      contractsCallsAfterBg,
      "turn_end without contracts fingerprint change must not recompute contractsCache",
    );

    // 6. Explicit contract mutations and ?fresh=1 MUST hard-invalidate contractsCache (strictly fresh).
    for (const [method, pathname] of [
      ["POST", "/api/contracts"],
      ["PATCH", "/api/contracts/c-1"],
      ["POST", "/api/host/contracts"],
      ["POST", "/api/host/company"],
      ["POST", "/api/host/approvals"],
    ]) {
      const plan = resolveHostMutationCacheInvalidation(method, pathname);
      assert.equal(
        plan.invalidateContracts,
        true,
        `Expected ${method} ${pathname} to hard-invalidate contractsCache`,
      );
    }

    contractsVersion = 3;
    const cFresh = await bridgeCall("GET", "/api/contracts?fresh=1");
    assert.equal(cFresh.status, 200);
    assert.equal(cFresh.json.version, 3);
    assert.ok(contractsComputeCalls > contractsCallsAfterBg);
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R9-3: browser-viewer wraps HTMLCanvasElement.prototype.getContext once to default willReadFrequently: true for 2d contexts", async () => {
  const vm = await import("node:vm");
  const viewerSrc = fs.readFileSync(
    path.join(GATEWAY_ROOT, "src/browser-viewer.js"),
    "utf8",
  );

  const recordedCalls = [];
  function MockHTMLCanvasElement() {}
  MockHTMLCanvasElement.prototype.getContext = function mockGetContext(
    contextId,
    options,
  ) {
    recordedCalls.push({ contextId, options });
    return {
      drawImage() {},
      getImageData: () => ({ data: new Uint8Array([1, 2, 3, 255]) }),
    };
  };
  const originalFn = MockHTMLCanvasElement.prototype.getContext;

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    style: {},
    hidden: true,
    width: 0,
    height: 0,
    append() {},
    remove() {},
    querySelector: () => null,
    getContext: (...args) =>
      MockHTMLCanvasElement.prototype.getContext.apply({}, args),
  });
  for (const id of ["desktop", "retained", "connection"]) {
    elements.set(id, makeEl(id));
  }

  const context = vm.createContext({
    HTMLCanvasElement: MockHTMLCanvasElement,
    document: {
      visibilityState: "visible",
      getElementById: (id) => elements.get(id),
      createElement: () => makeEl("canvas"),
      addEventListener: () => {},
    },
    location: { protocol: "http:", origin: "http://localhost" },
    parent: { postMessage() {} },
    URL,
    performance: { now: () => 0 },
    Date,
    loadRfb: async () => ({
      default: class {
        addEventListener() {}
        disconnect() {}
      },
    }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  const runnable = viewerSrc
    .replaceAll(
      "import.meta.url",
      JSON.stringify("http://localhost/api/browser/desktop/viewer.js"),
    )
    .replace('import("./rfb.js")', "loadRfb()");
  vm.runInContext(runnable, context);

  const wrappedFn = MockHTMLCanvasElement.prototype.getContext;
  assert.notEqual(wrappedFn, originalFn, "getContext must be wrapped");
  assert.equal(wrappedFn.__omosWillReadFrequently, true);

  // Calling installCanvasReadbackHint again is an idempotent no-op.
  vm.runInContext("installCanvasReadbackHint();", context);
  assert.equal(
    MockHTMLCanvasElement.prototype.getContext,
    wrappedFn,
    "getContext wrapper must guard against double-wrapping",
  );

  // 2d without options -> defaults { willReadFrequently: true }.
  const canvas = new MockHTMLCanvasElement();
  canvas.getContext("2d");
  // 2d with options lacking willReadFrequently -> merges willReadFrequently: true.
  canvas.getContext("2d", { alpha: false });
  // 2d with explicit willReadFrequently: false -> preserves explicit caller option.
  canvas.getContext("2d", { willReadFrequently: false, alpha: true });
  // Non-2d context (webgl) -> forwarded untouched.
  canvas.getContext("webgl", { antialias: true });

  assert.deepEqual(JSON.parse(JSON.stringify(recordedCalls.slice(-4))), [
    { contextId: "2d", options: { willReadFrequently: true } },
    { contextId: "2d", options: { willReadFrequently: true, alpha: false } },
    {
      contextId: "2d",
      options: { willReadFrequently: false, alpha: true },
    },
    { contextId: "webgl", options: { antialias: true } },
  ]);
});

test("R9-4: SSE online/visibilitychange reconnect guard recovers cleanly without duplicate EventSources and cleans up on unmount", async () => {
  const tmpDir = makeTempDir("omos-r9-sse-guard-");
  const outFile = path.join(tmpDir, "bridge-client.mjs");
  await esbuild({
    entryPoints: [
      path.join(GATEWAY_ROOT, "template/src/bridge/client.tsx"),
    ],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    nodePaths: [path.join(GATEWAY_ROOT, "node_modules")],
  });

  const prevInitial = globalThis.__OMOS_INITIAL__;
  const prevParent = globalThis.parent;
  const prevAddEventListener = globalThis.addEventListener;
  const prevCustomEvent = globalThis.CustomEvent;
  globalThis.__OMOS_INITIAL__ = {
    channel: "r9-sse-channel",
    route: "/chat",
    bootstrap: { activeSession: "sess-1" },
    projection: {},
    state: {},
  };
  globalThis.parent = { postMessage() {} };
  globalThis.addEventListener = () => {};
  if (typeof globalThis.CustomEvent !== "function") {
    globalThis.CustomEvent = class MockCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    };
  }

  try {
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
    assert.equal(typeof mod.installHostEventReconnectGuard, "function");

    const winListeners = new Map();
    const docListeners = new Map();
    const dispatched = [];
    const mockWin = {
      navigator: { onLine: true },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        dispatched.push(ev);
        return true;
      },
    };
    const mockDoc = {
      visibilityState: "visible",
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    };

    let currentEs = { readyState: 1 }; // OPEN
    let reconnectCalls = 0;
    const cleanup = mod.installHostEventReconnectGuard({
      targetWindow: mockWin,
      targetDocument: mockDoc,
      getEventSource: () => currentEs,
      reconnect: () => {
        reconnectCalls += 1;
        currentEs = { readyState: 0 }; // CONNECTING
      },
    });

    const fireWin = (type) => {
      for (const fn of [...(winListeners.get(type) || [])]) fn();
    };
    const fireDoc = (type) => {
      for (const fn of [...(docListeners.get(type) || [])]) fn();
    };

    // 1. Healthy OPEN stream on visibilitychange does NOT churn/duplicate EventSource.
    fireDoc("visibilitychange");
    assert.equal(reconnectCalls, 0);

    // 2. Offline -> online blip triggers exactly ONE reconnect even when EventSource still reports OPEN!
    fireWin("offline");
    fireWin("online");
    assert.equal(reconnectCalls, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, "omos:host-reconnected");

    // 3. While CONNECTING (readyState 0), visibilitychange does NOT open a duplicate parallel EventSource.
    fireDoc("visibilitychange");
    assert.equal(reconnectCalls, 1);

    // 4. CLOSED EventSource (readyState 2) on visibilitychange triggers reconnect cleanly.
    currentEs = { readyState: 2 };
    fireDoc("visibilitychange");
    assert.equal(reconnectCalls, 2);
    assert.equal(dispatched.length, 2);

    // 5. Cleanup removes all listeners cleanly so subsequent events are ignored.
    cleanup();
    assert.equal(winListeners.get("online")?.size || 0, 0);
    assert.equal(winListeners.get("offline")?.size || 0, 0);
    assert.equal(docListeners.get("visibilitychange")?.size || 0, 0);
    currentEs = { readyState: 2 };
    fireWin("online");
    fireDoc("visibilitychange");
    assert.equal(reconnectCalls, 2);

    // 6. Verify browser-host.js also guards EventSource reconnects on online/visibilitychange.
    const hostSrc = fs.readFileSync(
      path.join(GATEWAY_ROOT, "src/browser-host.js"),
      "utf8",
    );
    assert.ok(hostSrc.includes("function ensureEventsConnected"));
    assert.ok(hostSrc.includes('addEventListener("online", handleHostOnline)'));
    assert.ok(
      hostSrc.includes(
        'document.addEventListener("visibilitychange", handleHostVisibilityChange)',
      ),
    );
    assert.ok(hostSrc.includes('type: "host-reconnected"'));
  } finally {
    globalThis.__OMOS_INITIAL__ = prevInitial;
    globalThis.parent = prevParent;
    globalThis.addEventListener = prevAddEventListener;
    globalThis.CustomEvent = prevCustomEvent;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R9-5: Mobile wide markdown table scroll CSS, Fleet Admin branding >=36px touch targets, and mid-stream composer draft preservation + cue", async () => {
  const messageCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/ai-elements/message.css"),
    "utf8",
  );
  const globalsCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/app/globals.css"),
    "utf8",
  );
  const adminCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/admin/admin.css"),
    "utf8",
  );
  const nativeCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/native.css"),
    "utf8",
  );
  const chatTsx = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/chat/chat-experience.tsx"),
    "utf8",
  );

  // 1. Wide markdown tables scroll horizontally with readable min-width cells and nowrap headers.
  assert.match(messageCss, /overflow-x:\s*auto/);
  assert.match(messageCss, /-webkit-overflow-scrolling:\s*touch/);
  assert.match(messageCss, /width:\s*max-content/);
  assert.match(messageCss, /min-width:\s*96px/);
  assert.match(messageCss, /white-space:\s*nowrap/);
  assert.match(globalsCss, /\.markdown-response\s+\[data-streamdown="table-wrapper"\]/);
  assert.match(globalsCss, /\.composer-streaming-hint/);

  // 2. Fleet Admin Branding mobile controls are >=36px touch targets in both admin.css and native.css.
  for (const [label, css] of [
    ["admin.css", adminCss],
    ["native.css", nativeCss],
  ]) {
    assert.match(
      css,
      /\.branding-swatch\s*\{[^}]*min-width:\s*36px[^}]*min-height:\s*36px/s,
      `Expected .branding-swatch >=36px mobile touch targets in ${label}`,
    );
    assert.match(
      css,
      /\.branding-form-actions button\s*\{[^}]*min-height:\s*36px/s,
      `Expected branding form buttons >=36px on mobile in ${label}`,
    );
  }

  // 3. Mid-stream composer helper preserves draft text intact and surfaces inline cue without sending.
  const tmpDir = makeTempDir("omos-r9-composer-");
  const outFile = path.join(tmpDir, "composer-helpers.mjs");
  try {
    await esbuild({
      entryPoints: [
        path.join(GATEWAY_ROOT, "template/src/lib/chat/composer-helpers.ts"),
      ],
      outfile: outFile,
      bundle: true,
      format: "esm",
      platform: "neutral",
    });
    const helpers = await import(
      `${pathToFileURL(outFile).href}?t=${Date.now()}`
    );
    const midStream = helpers.resolveComposerSubmitAction({
      busy: true,
      draftText: "Follow up question in draft",
    });
    assert.equal(midStream.action, "defer_streaming");
    assert.equal(midStream.preserveDraft, true);
    assert.equal(midStream.hint, helpers.STREAMING_COMPOSER_HINT);
    assert.ok(!midStream.hint.includes("\u2014"), "Cue must contain zero em dashes");

    const idleSend = helpers.resolveComposerSubmitAction({
      busy: false,
      draftText: "Ready to send",
    });
    assert.equal(idleSend.action, "send");
    assert.equal(idleSend.hint, null);

    assert.ok(chatTsx.includes("resolveComposerSubmitAction"));
    assert.ok(chatTsx.includes("composer-streaming-hint"));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R10-1: classifyNativeEventCacheAction uses an explicit state-mutation allowlist and native streaming/notice events never hard-wipe warm workCache or contractsCache", async () => {
  // 1. Unit assertions for classifyNativeEventCacheAction
  for (const evType of [
    "notice",
    "assistant_started",
    "tool_progress",
    "text_delta",
    "thinking_delta",
    "reasoning_delta",
    "tool_start",
    "result",
    "heartbeat",
    "status",
    "validate_ui",
    "unknown_custom_event",
    "",
    null,
    undefined,
  ]) {
    assert.equal(
      classifyNativeEventCacheAction(evType),
      "none",
      `Expected ${String(evType)} to classify as "none"`,
    );
  }

  for (const evType of [
    "turn_start",
    "session",
    "tool_end",
    "input_required",
    "input_resolved",
  ]) {
    assert.equal(
      classifyNativeEventCacheAction(evType),
      "mark_work_stale",
      `Expected ${evType} to classify as "mark_work_stale"`,
    );
  }

  assert.equal(classifyNativeEventCacheAction("turn_end"), "turn_end");

  for (const evType of [
    "contracts_changed",
    "company_changed",
    "definition_changed",
    "capability_changed",
    "approval_changed",
    "proposal_changed",
  ]) {
    assert.equal(
      classifyNativeEventCacheAction(evType),
      "invalidate_contracts",
      `Expected ${evType} to classify as "invalidate_contracts"`,
    );
  }

  // 2. Live integration test: emit notice + assistant_started + tool_progress + text_delta + turn_end
  // directly on native client during a turn and verify 0ms post-turn /api/work and /api/contracts
  // both return warm SWR hits immediately without blocking on slow compute gates.
  const tmpDir = makeTempDir("omos-r10-native-allowlist-");
  const instancesDir = path.join(tmpDir, ".fx", "instances");
  await fsp.mkdir(instancesDir, { recursive: true });
  const personalFossilPath = path.join(instancesDir, "personal.fossil");
  await fsp.writeFile(personalFossilPath, "v1-fossil-bytes");

  let workVersion = 1;
  let contractsVersion = 1;
  let workGate = null;
  let contractsGate = null;
  let workComputeCalls = 0;
  let contractsComputeCalls = 0;
  let nativeRef = null;

  class AllowlistNativeClient extends MockNativeClient {
    async request(method, params) {
      if (method === "snapshot" && params?.action === "fossil.status") {
        workComputeCalls += 1;
        if (workGate) await workGate;
        return {
          tasks: [
            {
              id: `r10-task-v${workVersion}`,
              state: "accepted",
              created_at_ms: 1700000000000 + workVersion * 1000,
              session: "sess-r10",
              definition: {
                objective: `Work snapshot v${workVersion}`,
                version: 1,
                obligations: [],
              },
            },
          ],
          files: [],
        };
      }
      return super.request(method, params);
    }
  }

  const app = await createApplication({
    binary: "/bin/true",
    project: tmpDir,
    cacheRoot: path.join(tmpDir, "cache"),
    repoDir: path.join(tmpDir, "repos"),
    install: false,
    env: {
      ...process.env,
      HOME: tmpDir,
      OMOS_COMPANY_CONTROL_PLANE: "0",
      OMOS_CACHE_PREWARM: "0",
      OMOS_POST_TURN_WORK_REFRESH_MS: "50",
    },
    token: "r10-swr-token",
    createClient: () => {
      nativeRef = new AllowlistNativeClient();
      return nativeRef;
    },
    buildContractsPayload: async () => {
      contractsComputeCalls += 1;
      if (contractsGate) await contractsGate;
      return {
        version: contractsVersion,
        companyContracts: [{ id: `r10-contract-v${contractsVersion}` }],
        personalContracts: [],
        drafts: [],
      };
    },
  });

  try {
    await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const port = app.server.address().port;
    const hostRes = await fetch(`http://127.0.0.1:${port}/`);
    const cookie = (hostRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await hostRes.text();
    const csrf = JSON.parse(
      html.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;
    const clientId = randomUUID();
    const bridgeCall = async (method, targetUrl, bodyObj = null) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-omos-client": clientId,
          "x-omos-csrf": csrf,
        },
        body: JSON.stringify({
          method,
          url: targetUrl,
          ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        }),
      });
      return { status: res.status, json: await res.json() };
    };

    // Warm both caches first.
    const w1 = await bridgeCall("GET", "/api/work");
    assert.equal(w1.status, 200);
    assert.equal(w1.json.nodes[0].id, "r10-task-v1");
    const c1 = await bridgeCall("GET", "/api/contracts");
    assert.equal(c1.status, 200);
    assert.equal(c1.json.version, 1);
    const workCallsAfterWarm = workComputeCalls;
    const contractsCallsAfterWarm = contractsComputeCalls;

    // Hold both compute gates open so any synchronous hard-wipe rebuild would block forever.
    let releaseWorkGate;
    workGate = new Promise((resolve) => {
      releaseWorkGate = resolve;
    });
    let releaseContractsGate;
    contractsGate = new Promise((resolve) => {
      releaseContractsGate = resolve;
    });
    workVersion = 2;
    contractsVersion = 2;

    // Emit realistic live native turn event stream directly on native client.
    for (const ev of [
      { turn: "t-r10", data: { type: "turn_start" } },
      { turn: "t-r10", data: { type: "notice", message: "Starting turn" } },
      { turn: "t-r10", data: { type: "assistant_started" } },
      { turn: "t-r10", data: { type: "reasoning_delta", text: "thinking..." } },
      { turn: "t-r10", data: { type: "tool_start", name: "read_file" } },
      { turn: "t-r10", data: { type: "tool_progress", progress: 50 } },
      { turn: "t-r10", data: { type: "status", state: "running" } },
      { turn: "t-r10", data: { type: "tool_end", name: "read_file" } },
      { turn: "t-r10", data: { type: "text_delta", text: "Hello" } },
      { turn: "t-r10", data: { type: "turn_end", exit_code: 0 } },
    ]) {
      nativeRef.emit("event", ev);
    }

    // Immediate (0ms) post-turn reads MUST hit warm SWR in <100ms without awaiting slow gates.
    const tWork = Date.now();
    const wSwr = await bridgeCall("GET", "/api/work");
    const workMs = Date.now() - tWork;
    assert.equal(wSwr.status, 200);
    assert.equal(wSwr.json.nodes[0].id, "r10-task-v1");
    assert.ok(
      workMs < 100,
      `0ms post-turn /api/work must return warm SWR hit immediately, took ${workMs}ms`,
    );

    const tContracts = Date.now();
    const cSwr = await bridgeCall("GET", "/api/contracts");
    const contractsMs = Date.now() - tContracts;
    assert.equal(cSwr.status, 200);
    assert.equal(cSwr.json.version, 1);
    assert.ok(
      contractsMs < 100,
      `0ms post-turn /api/contracts must return warm SWR hit immediately, took ${contractsMs}ms`,
    );
    assert.equal(
      contractsComputeCalls,
      contractsCallsAfterWarm,
      "Informational/turn events must not hard-wipe or synchronously recompute contractsCache",
    );

    // Release gates and let debounced post-turn refresh complete.
    releaseWorkGate();
    releaseContractsGate();
    workGate = null;
    contractsGate = null;
    await app.workCache.waitForInFlight();
    await app.contractsCache.waitForInFlight();
    await new Promise((r) => setTimeout(r, 80));
    await app.workCache.waitForInFlight();
    await app.contractsCache.waitForInFlight();
    assert.ok(workComputeCalls > workCallsAfterWarm);

    // Genuine native contracts_changed mutation MUST invalidate contractsCache while keeping workCache warm.
    contractsVersion = 3;
    nativeRef.emit("event", { turn: "t-r10", data: { type: "contracts_changed" } });
    // Verify workCache still retains its warm scope entry after contracts_changed.
    const warmWorkScopes = [...app.workCache.scopes.values()].filter(
      (bucket) => Boolean(bucket?.entry),
    );
    assert.ok(
      warmWorkScopes.length > 0,
      "contracts_changed must not wipe warm workCache entries",
    );
    const cAfterMut = await bridgeCall("GET", "/api/contracts");
    assert.equal(cAfterMut.status, 200);
    assert.equal(cAfterMut.json.version, 3);
    const workCallsBeforeWorkRead = workComputeCalls;
    const wAfterContractsMut = await bridgeCall("GET", "/api/work");
    assert.equal(wAfterContractsMut.status, 200);
    assert.equal(
      workComputeCalls,
      workCallsBeforeWorkRead,
      "GET /api/work after contracts_changed must hit warm workCache with 0 extra computes",
    );
  } finally {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("R10-2, R10-3, R10-4: telegram-bot Recreate rollout across IaC, Employee >=32px/36px controls, and Desktop Fleet Admin 32px branding swatches", () => {
  const globalsCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/app/globals.css"),
    "utf8",
  );
  const nativeCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/native/native.css"),
    "utf8",
  );
  const adminCss = fs.readFileSync(
    path.join(GATEWAY_ROOT, "template/src/components/admin/admin.css"),
    "utf8",
  );

  // R10-3: Mobile .chat-rename-button >=36px inside @media (max-width: 700px)
  assert.match(
    globalsCss,
    /@media\s*\(max-width:\s*700px\)\s*\{[^}]*\.chat-rename-button\s*\{[^}]*min-width:\s*36px[^}]*min-height:\s*36px/s,
    "Expected mobile .chat-rename-button >=36px inside @media (max-width: 700px)",
  );
  // R10-3: Mobile .mobile-topbar-brand >=36px height
  assert.match(
    globalsCss,
    /\.mobile-topbar-brand\s*\{[^}]*min-height:\s*36px/s,
    "Expected .mobile-topbar-brand min-height: 36px",
  );
  // R10-3: Desktop sidebar theme toggle button >=32px
  assert.match(
    globalsCss,
    /\.sidebar-settings button\s*\{[^}]*min-width:\s*32px[^}]*min-height:\s*32px/s,
    "Expected desktop .sidebar-settings button >=32px",
  );

  // R10-4: Desktop Fleet Admin Branding swatches 32x32px (while keeping mobile 36x36px)
  for (const [label, css] of [
    ["native.css", nativeCss],
    ["admin.css", adminCss],
  ]) {
    assert.match(
      css,
      /\.branding-swatch\s*\{[^}]*min-width:\s*32px[^}]*min-height:\s*32px[^}]*width:\s*32px[^}]*height:\s*32px/s,
      `Expected Desktop .branding-swatch 32x32px in ${label}`,
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*700px\)[\s\S]*?\.branding-swatch\s*\{[^}]*min-width:\s*36px[^}]*min-height:\s*36px/s,
      `Expected Mobile .branding-swatch 36x36px preserved in ${label}`,
    );
  }

  // R10-2: telegram-bot Recreate strategy across Terraform, K8s base, and Pulumi
  const repoRoot = path.resolve(GATEWAY_ROOT, "../..");
  const tfMain = fs.readFileSync(
    path.join(repoRoot, "deploy/terraform/modules/omniseed-fleet-k8s/main.tf"),
    "utf8",
  );
  const tfTgBlock =
    /resource\s+"kubernetes_deployment_v1"\s+"telegram_bot"\s*\{[\s\S]*?\n\}/.exec(
      tfMain,
    )?.[0] || "";
  assert.match(
    tfTgBlock,
    /strategy\s*\{\s*type\s*=\s*"Recreate"\s*\}/,
    "Terraform telegram_bot must use strategy Recreate",
  );

  const k8sControlPlane = fs.readFileSync(
    path.join(repoRoot, "deploy/k8s/base/control-plane.yaml"),
    "utf8",
  );
  assert.match(
    k8sControlPlane,
    /kind:\s*Deployment\s*\nmetadata:\s*\n\s*name:\s*telegram-bot[\s\S]*?strategy:\s*\n\s*type:\s*Recreate/,
    "K8s base control-plane.yaml telegram-bot must use strategy Recreate",
  );

  const pulumiK8s = fs.readFileSync(
    path.join(repoRoot, "deploy/pulumi/src/k8s.ts"),
    "utf8",
  );
  assert.match(
    pulumiK8s,
    /"deploy-telegram-bot"[\s\S]*?strategy:\s*\{\s*type:\s*"Recreate"\s*\}/,
    "Pulumi deploy-telegram-bot must use strategy Recreate",
  );
});

test("Per-Actor Loopback Vault Proxy enforces loopback-only, endpoint allowlist, strict actor scoping, and zero VAULT_BROKER_TOKEN exposure", async () => {
  // 1. VAULT_BROKER_TOKEN MUST stay strictly in CONTROL_PLANE_SECRET_ENV_KEYS and NEVER leak into buildNativeEnv().
  assert.ok(CONTROL_PLANE_SECRET_ENV_KEYS.includes("VAULT_BROKER_TOKEN"));
  const nativeEnv = buildNativeEnv({
    HOME: "/tmp/example-home",
    PATH: "/usr/bin:/bin",
    VAULT_BROKER_URL: "http://vault-broker:3230",
    VAULT_BROKER_TOKEN: "super-secret-broker-token-never-expose",
  });
  assert.equal(nativeEnv.VAULT_BROKER_TOKEN, undefined);
  assert.equal(nativeEnv.VAULT_BROKER_URL, "http://vault-broker:3230");

  // 2. NativePool overrides VAULT_BROKER_URL to loopback actor proxy for private scoped actors,
  //    never exposes VAULT_BROKER_TOKEN, and strips VAULT_BROKER_URL on shared/untrusted runners.
  const capturedRunnerEnvs = [];
  const pool = new NativePool({
    binary: "/bin/true",
    project: process.cwd(),
    env: {
      HOME: "/tmp/example-home",
      PATH: "/usr/bin:/bin",
      OMOS_GATEWAY_PORT: "3220",
      VAULT_BROKER_URL: "http://vault-broker:3230",
      VAULT_BROKER_TOKEN: "super-secret-broker-token-never-expose",
    },
    createClient: (opts) => {
      capturedRunnerEnvs.push({
        lane: opts.lane,
        actorId: opts.actorId,
        trustTier: opts.trustTier,
        env: opts.env,
      });
      const fake = new EventEmitter();
      fake.offline = false;
      fake.request = async (method) =>
        method === "initialize" ? { capabilities: [] } : { accepted: true };
      fake.close = async () => {
        fake.offline = true;
      };
      return fake;
    },
  });
  try {
    await pool.request(
      "prompt",
      { text: "hello" },
      { actorId: "alice-chen", trustTier: "private", lane: "branch" },
    );
    const aliceEntry = capturedRunnerEnvs.find(
      (e) => e.actorId === "alice-chen" && e.trustTier === "private",
    );
    assert.ok(aliceEntry, "Expected scoped private runner for alice-chen");
    assert.equal(
      aliceEntry.env.VAULT_BROKER_URL,
      "http://127.0.0.1:3220/internal/actor-vault/alice-chen",
    );
    assert.equal(aliceEntry.env.VAULT_BROKER_TOKEN, undefined);

    await pool.request(
      "prompt",
      { text: "group hello" },
      { actorId: null, trustTier: "shared", lane: "branch" },
    );
    const sharedEntry = capturedRunnerEnvs.find(
      (e) => e.trustTier === "shared",
    );
    assert.ok(sharedEntry, "Expected shared group runner");
    assert.equal(sharedEntry.env.VAULT_BROKER_URL, undefined);
    assert.equal(sharedEntry.env.VAULT_BROKER_TOKEN, undefined);
  } finally {
    await pool.close();
  }

  assert.equal(isValidCanonicalActorId("alice-chen"), true);
  assert.equal(isValidCanonicalActorId("Alice-Chen"), false);
  assert.equal(isValidCanonicalActorId("../alice"), false);
  assert.equal(isValidCanonicalActorId("local-owner"), false);
  assert.equal(
    buildActorVaultProxyUrl("alice-chen", {
      OMOS_GATEWAY_PORT: "3220",
      VAULT_BROKER_URL: "http://vault-broker:3230",
      VAULT_BROKER_TOKEN: "tok-123",
    }),
    "http://127.0.0.1:3220/internal/actor-vault/alice-chen",
  );
  assert.equal(
    buildActorVaultProxyUrl("alice-chen", {
      VAULT_BROKER_URL: "http://vault-broker:3230",
    }),
    null,
    "Must not build proxy URL when VAULT_BROKER_TOKEN is unset on gateway",
  );

  // 3. Spin up a real Vault Broker + test handleActorVaultProxy security boundaries end-to-end!
  const tmpVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "omos-actor-vault-proxy-"));
  const brokerToken = "test-vault-broker-secret-token-64bytes-abcdef0123456789";
  const backend = await createLocalEnvelopeBackend({
    dataDir: tmpVaultDir,
    masterKey: "a".repeat(64),
  });
  const broker = createVaultBroker({
    backend,
    brokerToken,
    publicOrigin: "https://sandbox.example.test",
  });
  const brokerServer = http.createServer((req, res) => {
    void broker.handle(req, res);
  });
  await new Promise((resolve) => brokerServer.listen(0, "127.0.0.1", resolve));
  const brokerPort = brokerServer.address().port;
  const proxyEnv = {
    VAULT_BROKER_URL: `http://127.0.0.1:${brokerPort}`,
    VAULT_BROKER_TOKEN: brokerToken,
  };

  async function invokeProxy({
    method = "GET",
    reqPath,
    remoteAddress = "127.0.0.1",
    headers = {},
    body = null,
  }) {
    const rawBody = body === null ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const req = Readable.from(rawBody ? [Buffer.from(rawBody, "utf8")] : []);
    req.method = method;
    req.url = reqPath;
    req.headers = headers;
    req.socket = { remoteAddress };

    let statusCode = 0;
    let resHeaders = {};
    const chunks = [];
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        resHeaders = hdrs;
      },
      end(chunk) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        this.writableEnded = true;
      },
    };
    const url = new URL(reqPath, "http://127.0.0.1");
    await handleActorVaultProxy(req, res, url, { env: proxyEnv });
    const text = Buffer.concat(chunks).toString("utf8");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: statusCode, headers: resHeaders, text, json };
  }

  try {
    // 3a. Non-loopback remoteAddress -> 403 Forbidden
    const nonLoopback = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/login-requests",
      remoteAddress: "10.244.0.18",
      body: { site: "example.com", notify: false },
    });
    assert.equal(nonLoopback.status, 403);

    // 3b. Spoofed x-forwarded-for on loopback -> 403 Forbidden
    const forwarded = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/login-requests",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.5" },
      body: { site: "example.com", notify: false },
    });
    assert.equal(forwarded.status, 403);

    // 3c. Invalid actorIds (uppercase, traversal, local-owner) -> 400
    for (const badActor of ["Alice-Chen", "local-owner", "alice..bob", "alice%2fbob"]) {
      const badRes = await invokeProxy({
        method: "GET",
        reqPath: `/internal/actor-vault/${badActor}/v1/credentials`,
      });
      assert.equal(badRes.status, 400, `Expected 400 for invalid actorId=${badActor}`);
    }

    // 3d. Disallowed endpoints and methods -> 403 Forbidden
    const disallowed = [
      { method: "DELETE", reqPath: "/internal/actor-vault/alice-chen/v1/handles/some-id" },
      { method: "POST", reqPath: "/internal/actor-vault/alice-chen/v1/login-requests/req_0123456789abcdef01234567/approve" },
      { method: "POST", reqPath: "/internal/actor-vault/alice-chen/v1/login-requests/req_0123456789abcdef01234567/reject" },
      { method: "POST", reqPath: "/internal/actor-vault/alice-chen/v1/sms/webhook" },
      { method: "GET", reqPath: "/internal/actor-vault/alice-chen/v1/secrets" },
      { method: "GET", reqPath: "/internal/actor-vault/alice-chen/health" },
      { method: "DELETE", reqPath: "/internal/actor-vault/alice-chen/v1/credentials" },
    ];
    for (const item of disallowed) {
      const blocked = await invokeProxy(item);
      assert.equal(
        blocked.status,
        403,
        `Expected 403 for disallowed ${item.method} ${item.reqPath}, got ${blocked.status}`,
      );
    }

    // 3e. POST /v1/login-requests auto-injects x-omos-actor-id, namespace=personal/alice-chen, neoServiceName=neo-alice-chen!
    const created = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/login-requests",
      headers: {
        // Spoofed headers from untrusted caller must be ignored/stripped!
        "x-omos-actor-id": "bob-smith",
        authorization: "Bearer wrong",
      },
      body: {
        site: "portal.example.com",
        reason: "Sign in to portal",
        notify: false,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.namespace, "personal/alice-chen");
    assert.equal(created.json.neoServiceName, "neo-alice-chen");
    assert.match(
      created.json.cardUrl,
      /^https:\/\/sandbox\.example\.test\/vault\/card\/[A-Za-z0-9_-]+$/,
    );

    // 3f. Cross-actor namespace & neoServiceName overrides rejected with 403!
    const crossNs = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/login-requests",
      body: {
        site: "portal.example.com",
        namespace: "personal/bob-smith",
        notify: false,
      },
    });
    assert.equal(crossNs.status, 403);

    const crossNeo = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/login-requests",
      body: {
        site: "portal.example.com",
        neoServiceName: "neo-bob-smith",
        notify: false,
      },
    });
    assert.equal(crossNeo.status, 403);

    // 3g. Same actor polls GET /v1/login-requests/:id -> 200; Bob polling Alice's requestId -> 403!
    const reqId = created.json.requestId;
    const alicePoll = await invokeProxy({
      method: "GET",
      reqPath: `/internal/actor-vault/alice-chen/v1/login-requests/${reqId}`,
    });
    assert.equal(alicePoll.status, 200);
    assert.equal(alicePoll.json.requestId, reqId);
    assert.equal(alicePoll.json.namespace, "personal/alice-chen");

    const bobPoll = await invokeProxy({
      method: "GET",
      reqPath: `/internal/actor-vault/bob-smith/v1/login-requests/${reqId}`,
    });
    assert.equal(bobPoll.status, 403);

    // 3h. POST /v1/cards enforces personal/<actorId> and rejects cross-actor/company namespace
    const aliceCard = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/cards",
      body: { site: "portal.example.com", notify: false },
    });
    assert.equal(aliceCard.status, 201);
    assert.equal(aliceCard.json.namespace, "personal/alice-chen");
    assert.match(aliceCard.json.cardUrl, /^https:\/\/sandbox\.example\.test\/vault\/card\//);

    const companyCardBlocked = await invokeProxy({
      method: "POST",
      reqPath: "/internal/actor-vault/alice-chen/v1/cards",
      body: { site: "portal.example.com", namespace: "company/ops", notify: false },
    });
    assert.equal(companyCardBlocked.status, 403);

    // 3i. GET /v1/credentials returns metadata handles ONLY (zero plaintext secrets) scoped strictly to actor!
    await backend.putSecret({
      id: "alice-portal",
      site: "portal.example.com",
      username: "alice@example.com",
      password: "UltraSecretPassword123!",
      namespace: "personal/alice-chen",
    });
    await backend.putSecret({
      id: "bob-portal",
      site: "portal.example.com",
      username: "bob@example.com",
      password: "BobSecretPassword456!",
      namespace: "personal/bob-smith",
    });
    const aliceCreds = await invokeProxy({
      method: "GET",
      reqPath: "/internal/actor-vault/alice-chen/v1/credentials?all=1",
    });
    assert.equal(aliceCreds.status, 200);
    assert.equal(aliceCreds.json.handles.length, 1);
    assert.equal(aliceCreds.json.handles[0].id, "alice-portal");
    assert.equal(aliceCreds.text.includes("UltraSecretPassword123!"), false);
    assert.equal(aliceCreds.text.includes("bob-portal"), false);
  } finally {
    await new Promise((resolve) => brokerServer.close(resolve));
    await fsp.rm(tmpVaultDir, { recursive: true, force: true });
  }
});

test("ollaya (winnow:e4b) classifyInteractiveCardIntent classifies vault_login, browser_help, none, handles timeouts, and fires <vault_login_hint> on private portal turns while suppressing shared/untrusted turns", async () => {
  // 1. Mock ollaya /v1/systemone returning vault_login, browser_help, and none
  const seenClassifierCalls = [];
  const makeMockOllayaFetch = (choice, { delayMs = 0 } = {}) => async (url, init) => {
    seenClassifierCalls.push({ url: String(url), body: JSON.parse(init.body) });
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        });
      });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: "winnow:e4b",
          state_truncated: false,
          answers: {
            interactive_card: {
              type: "choice",
              choice,
              confidence: 0.94,
              probabilities: {
                vault_login: choice === "vault_login" ? 0.94 : 0.03,
                browser_help: choice === "browser_help" ? 0.94 : 0.03,
                none: choice === "none" ? 0.94 : 0.03,
              },
            },
          },
        };
      },
    };
  };

  const ollayaEnv = {
    OMOS_CLASSIFIER_URL: "http://ollaya:11434",
    OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    VAULT_BROKER_URL: "http://vault-broker:3230",
    VAULT_BROKER_TOKEN: "tok-vault-secret",
  };

  const vaultVerdict = await classifyInteractiveCardIntent({
    text: "Open JobServe and check my latest contract applications",
    trustTier: "private",
    hasBrowserSurface: true,
    sourceChannel: "web",
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("vault_login"),
  });
  assert.equal(vaultVerdict.card, "vault_login");
  assert.equal(vaultVerdict.source, "ollaya");
  assert.equal(seenClassifierCalls.at(-1).url, "http://ollaya:11434/v1/systemone");
  assert.equal(seenClassifierCalls.at(-1).body.model, "winnow:e4b");

  const captchaVerdict = await classifyInteractiveCardIntent({
    text: "There is a Cloudflare turnstile robot check blocking the page",
    trustTier: "private",
    hasBrowserSurface: true,
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("browser_help"),
  });
  assert.equal(captchaVerdict.card, "browser_help");
  assert.equal(captchaVerdict.source, "ollaya");

  const noneVerdict = await classifyInteractiveCardIntent({
    text: "Summarize the architecture diagram in docs/overview.md",
    trustTier: "private",
    hasBrowserSurface: true,
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("none"),
  });
  assert.equal(noneVerdict.card, "none");
  assert.equal(noneVerdict.source, "ollaya");

  // 2. Timeout falls back cleanly to deterministic classifier without throwing
  const timeoutVerdict = await classifyInteractiveCardIntent({
    text: "Check my JobServe applications and apply to matching roles",
    trustTier: "private",
    hasBrowserSurface: true,
    env: ollayaEnv,
    timeoutMs: 60,
    fetchImpl: makeMockOllayaFetch("none", { delayMs: 500 }),
  });
  assert.equal(timeoutVerdict.card, "vault_login");
  assert.equal(timeoutVerdict.source, "fallback");

  // 3. Non-private trust tiers (shared / untrusted) NEVER call ollaya and ALWAYS return none!
  const callCountBefore = seenClassifierCalls.length;
  const sharedVerdict = await classifyInteractiveCardIntent({
    text: "Please log in to my bank account with my password",
    trustTier: "shared",
    hasBrowserSurface: true,
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("vault_login"),
  });
  const untrustedVerdict = await classifyInteractiveCardIntent({
    text: "Please sign in to JobServe with 2FA",
    trustTier: "untrusted",
    hasBrowserSurface: true,
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("vault_login"),
  });
  assert.equal(sharedVerdict.card, "none");
  assert.equal(untrustedVerdict.card, "none");
  assert.equal(seenClassifierCalls.length, callCountBefore, "Non-private turns must make ZERO classifier calls");

  // 3b. Expired/resend follow-up right after a /vault/card/ reply triggers vault_login on private turns only
  const resendVerdict = await classifyInteractiveCardIntent({
    text: "It seems to have expired can you send it again",
    trustTier: "private",
    hasBrowserSurface: true,
    recentAssistantText:
      "Please sign in using this secure link: https://example.com/vault/card/abc123",
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("none"),
  });
  assert.equal(resendVerdict.card, "vault_login");
  assert.equal(resendVerdict.reason, "vault_card_resend_followup");

  const sharedResendVerdict = await classifyInteractiveCardIntent({
    text: "It seems to have expired can you send it again",
    trustTier: "shared",
    hasBrowserSurface: true,
    recentAssistantText:
      "Please sign in using this secure link: https://example.com/vault/card/abc123",
    env: ollayaEnv,
    fetchImpl: makeMockOllayaFetch("vault_login"),
  });
  assert.equal(sharedResendVerdict.card, "none");

  // 4. Deterministic fallback fires on portal/application/browser turns even WITHOUT literal word "login"
  assert.equal(
    deterministicCardFallback({
      text: "Check my JobServe applications and submit a tailored CV",
      hasBrowserSurface: true,
    }).card,
    "vault_login",
  );
  assert.equal(
    deterministicCardFallback({
      text: "Open https://portal.example.com/client-dashboard in my browser and review messages",
      hasBrowserSurface: true,
    }).card,
    "vault_login",
  );
  const directHint = buildVaultLoginHint(
    "Check my JobServe applications",
    "private",
    ollayaEnv,
    { hasBrowserSurface: true, sourceChannel: "web" },
  );
  assert.match(directHint, /<vault_login_hint>/);
  assert.match(
    directHint,
    /curl -sS -X POST "\$VAULT_BROKER_URL\/v1\/login-requests"/,
  );
  assert.equal(
    buildVaultLoginHint("Log into my account", "shared", ollayaEnv, {
      hasBrowserSurface: true,
    }),
    "",
  );
  assert.equal(
    buildVaultLoginHint("Log into my account", "untrusted", ollayaEnv, {
      hasBrowserSurface: true,
    }),
    "",
  );

  // 5. SessionService injects <vault_login_hint> AND passes loopback VAULT_BROKER_URL envOverrides on private portal turn,
  //    and strictly suppresses both on shared/untrusted turns!
  const dispatched = [];
  const fakeNative = new EventEmitter();
  fakeNative.request = async (method, params, opts) => {
    dispatched.push({ method, params, opts });
    return { accepted: true };
  };
  const sessionSvc = new SessionService(fakeNative, {
    env: {
      ...ollayaEnv,
      OMOS_GATEWAY_PORT: "3220",
    },
    fetchImpl: makeMockOllayaFetch("vault_login"),
  });

  await sessionSvc.prompt({
    text: "Open JobServe and check my active contract applications",
    actorId: "alice-chen",
    actorBrowserMcpUrl: "http://127.0.0.1:3220/internal/actor-browser-mcp/alice-chen",
    sourceChannel: "web",
    trustTier: "private",
  });
  const privatePrompt = dispatched.find((d) => d.method === "prompt");
  assert.ok(privatePrompt);
  assert.match(privatePrompt.params.text, /<vault_login_hint>/);
  assert.match(
    privatePrompt.params.text,
    /curl -sS -X POST "\$VAULT_BROKER_URL\/v1\/login-requests"/,
  );
  assert.equal(
    privatePrompt.opts.envOverrides?.VAULT_BROKER_URL,
    "http://127.0.0.1:3220/internal/actor-vault/alice-chen",
  );

  dispatched.length = 0;
  await sessionSvc.prompt({
    text: "Please sign in to JobServe with my password",
    trustTier: "shared",
    chatType: "group",
    groupSpeaker: {
      actorId: "alice-chen",
      name: "Alice Chen",
      role: "member",
      fleetRole: "member",
    },
  });
  const sharedPrompt = dispatched.find((d) => d.method === "prompt");
  assert.ok(sharedPrompt);
  assert.equal(
    sharedPrompt.params.text.includes("<vault_login_hint>"),
    false,
    "Shared group turns must NEVER receive <vault_login_hint>",
  );
  assert.equal(sharedPrompt.opts.envOverrides, undefined);
});

test("Legacy Bug #3: routeInboundTurn keeps idle sequential 1:1 private DMs on main while preserving branching on busy main, explicit parallel requests, and group chats", async () => {
  const { routeInboundTurn, hasExplicitBranchRequest } = await import(
    "../src/gateway/branch-router.mjs"
  );
  const { ThreadRepoStore } = await import("../src/gateway/thread-repo.mjs");
  const repoDir = makeTempDir("omos-bug3-route-");
  try {
    const repoStore = new ThreadRepoStore({ repoDir });
    let classifierCalls = 0;
    const mockWinnowNewBranch = async () => {
      classifierCalls += 1;
      return new Response(
        JSON.stringify({
          model: "winnow:e4b",
          answers: {
            branch_route: {
              type: "choice",
              choice: "new_branch",
              confidence: 0.91,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const envWithWinnow = {
      OMOS_CLASSIFIER_URL: "http://127.0.0.1:11435",
      OMOS_CLASSIFIER_MODEL: "winnow:e4b",
    };

    // 1. Idle 1:1 private DM routes straight to main with 0 winnow calls
    for (const msg of [
      "Remember my project codename is Horizon",
      "Open gov.uk and check visa fees",
      "Open jobserve.com and check roles",
    ]) {
      assert.equal(hasExplicitBranchRequest(msg), false);
      const decision = await routeInboundTurn({
        text: msg,
        repoId: "dm:private-1",
        chatType: "private",
        trustTier: "private",
        mainBusy: false,
        repoStore,
        env: envWithWinnow,
        fetchImpl: mockWinnowNewBranch,
      });
      assert.equal(decision.branch, "main");
      assert.equal(decision.reason, "private_dm_main");
    }
    assert.equal(classifierCalls, 0);

    // 2. Busy main in 1:1 private DM branches cleanly via winnow
    const busyDecision = await routeInboundTurn({
      text: "Open jobserve.com and check roles",
      repoId: "dm:private-1",
      chatType: "private",
      trustTier: "private",
      mainBusy: true,
      repoStore,
      env: envWithWinnow,
      fetchImpl: mockWinnowNewBranch,
    });
    assert.match(busyDecision.branch, /^stream\//);
    assert.equal(busyDecision.reason, "winnow");
    assert.equal(classifierCalls, 1);

    // 3. Explicit parallel/branch requests on idle DM branch cleanly
    for (const msg of [
      "In a new thread, draft the vendor brief",
      "Run this in a separate branch to check billing",
      "Open gov.uk in parallel while you summarize notes",
      "/branch compare two proposals",
      "/new review quarterly forecast",
    ]) {
      assert.equal(hasExplicitBranchRequest(msg), true, `Expected explicit branch match for: ${msg}`);
      const expDecision = await routeInboundTurn({
        text: msg,
        repoId: "dm:private-1",
        chatType: "private",
        trustTier: "private",
        mainBusy: false,
        repoStore,
        env: envWithWinnow,
        fetchImpl: mockWinnowNewBranch,
      });
      assert.match(expDecision.branch, /^stream\//);
      assert.equal(expDecision.reason, "explicit_branch_request");
    }

    // 4. Multi-person group chat still branches cleanly even when idle
    const groupDecision = await routeInboundTurn({
      text: "Build Q4 budget spreadsheet",
      repoId: "group:-100888",
      chatType: "supergroup",
      trustTier: "shared",
      mainBusy: false,
      repoStore,
      env: envWithWinnow,
      fetchImpl: mockWinnowNewBranch,
    });
    assert.match(groupDecision.branch, /^stream\//);
    assert.equal(groupDecision.reason, "winnow");
    assert.equal(classifierCalls, 2);
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true });
  }
});

test("Legacy Bug #4: Conversation auto-title preserves the first meaningful user topic against closing/acknowledgement turns and allows manual rename override", async () => {
  const { isSubstantiveTopic } = await import("../src/gateway/session-service.mjs");
  assert.equal(isSubstantiveTopic("Great, save nothing else and just reply OK."), false);
  assert.equal(isSubstantiveTopic("Done it"), false);
  assert.equal(isSubstantiveTopic("Done it, thanks!"), false);
  assert.equal(isSubstantiveTopic("OK"), false);
  assert.equal(isSubstantiveTopic("Thanks"), false);
  assert.equal(isSubstantiveTopic("Remember my project codename is Horizon"), true);

  const tmpDir = makeTempDir("omos-bug4-titles-");
  const titlesPath = path.join(tmpDir, "session-titles.json");
  try {
    const history = [];
    class MultiTurnNative extends EventEmitter {
      async request(method, params, opts = {}) {
        if (method === "snapshot" && params?.action === "sessions") {
          return {
            sessions: [
              {
                id: "sess-10-turn",
                preview: history[0]?.user?.text || "",
                history_len: history.length,
                created_at_ms: 1700000000000,
                updated_at_ms: 1700000005000,
              },
            ],
          };
        }
        if (method === "snapshot" && params?.action === "session") {
          return { id: params.id, history };
        }
        if (method === "prompt") {
          history.push({ user: { text: params.text } });
          queueMicrotask(() => {
            this.emit("event", {
              turn: opts.id,
              cursor: 1,
              data: { type: "session", session_id: "sess-10-turn" },
            });
            this.emit("event", {
              turn: opts.id,
              cursor: 2,
              data: { type: "turn_end", exit_code: 0 },
            });
          });
          return { accepted: true, session: "sess-10-turn" };
        }
        return {};
      }
    }

    const native = new MultiTurnNative();
    const sessions = new SessionService(native, {
      env: { ...process.env, OMOS_SESSION_TITLES_PATH: titlesPath },
    });

    // Opening greeting upgrades cleanly to the first meaningful user topic
    await sessions.prompt({
      conversationId: "sess-10-turn",
      text: "Hi",
      requestId: "b4-turn-0",
    });
    await new Promise((r) => setTimeout(r, 10));
    await sessions.prompt({
      conversationId: "sess-10-turn",
      text: "Prepare the Q4 compliance audit checklist",
      requestId: "b4-turn-1",
    });
    await new Promise((r) => setTimeout(r, 10));
    let list = await sessions.list({ fresh: true });
    assert.equal(list[0].title, "Prepare the Q4 compliance audit checklist");

    // Later follow-up and closing acknowledgement turns must NOT overwrite the established topic
    for (const [idx, closingText] of [
      "Done it",
      "Also note section 3 is reviewed",
      "Great, save nothing else and just reply OK.",
    ].entries()) {
      await sessions.prompt({
        conversationId: "sess-10-turn",
        text: closingText,
        requestId: `b4-turn-follow-${idx}`,
      });
      await new Promise((r) => setTimeout(r, 10));
      list = await sessions.list({ fresh: true });
      assert.equal(
        list[0].title,
        "Prepare the Q4 compliance audit checklist",
        `Turn "${closingText}" must not overwrite the opening conversation auto-title`,
      );
    }

    // Explicit manual rename overrides immediately and stays pinned
    const renamed = await sessions.rename("sess-10-turn", {
      title: "Q4 Audit Sign-Off",
      titleMode: "manual",
    });
    assert.equal(renamed.conversation.title, "Q4 Audit Sign-Off");
    assert.equal(renamed.conversation.metadata.titleMode, "manual");

    // Toggling back to auto restores the first meaningful topic (never Turn 10's closing ack)
    const backToAuto = await sessions.rename("sess-10-turn", {
      titleMode: "auto",
    });
    assert.equal(
      backToAuto.conversation.title,
      "Prepare the Q4 compliance audit checklist",
    );
    assert.equal(backToAuto.conversation.metadata.titleMode, "auto");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Legacy Bug #5: Collapsed OnboardingBanner mobile 390px layout prevents mid-word text clipping with flex-wrap, concise mobile label, and >=36px buttons", async () => {
  const bannerSrc = fs.readFileSync(
    path.join(
      GATEWAY_ROOT,
      "template/src/components/native/onboarding-banner.tsx",
    ),
    "utf8",
  );

  // Collapsed bar uses flex-wrap + gap and concise responsive mobile copy with zero .truncate clipping
  assert.match(bannerSrc, /\.onboarding-collapsed-bar\s*\{[^}]*flex-wrap:\s*wrap[^}]*gap:\s*8px/s);
  assert.match(bannerSrc, /data-onboarding-collapsed-bar="true"/);
  assert.match(bannerSrc, /className="onboarding-collapsed-bar flex flex-wrap items-center justify-between/);
  assert.match(bannerSrc, /data-onboarding-label-mobile="true"/);
  assert.match(bannerSrc, /Setup:\s*\{completedCount\}\/\{totalSteps\}\s*complete/);
  assert.match(bannerSrc, /Setup progress:\s*\{completedCount\}\/\{totalSteps\}\s*complete/);
  assert.match(bannerSrc, /<span>Expand<\/span>\s*<span className="hidden sm:inline">checklist<\/span>/s);

  // Ensure the collapsed header block has zero `.truncate` clipping and keeps >=36px mobile button targets
  const collapsedStart = bannerSrc.indexOf("data-onboarding-collapsed-bar=");
  const expandedStart = bannerSrc.indexOf("First-Run Setup");
  assert.ok(collapsedStart > 0 && expandedStart > collapsedStart);
  const collapsedBlock = bannerSrc.slice(collapsedStart, expandedStart);
  assert.equal(
    collapsedBlock.includes("truncate"),
    false,
    "Collapsed OnboardingBanner header must not use .truncate that clips mid-word at 390px",
  );
  assert.match(
    bannerSrc,
    /@media\s*\(max-width:\s*700px\)\s*\{[^}]*\[data-onboarding-banner="true"\]\s+button\s*\{[^}]*min-height:\s*36px/s,
  );
  assert.equal(bannerSrc.includes("\u2014"), false, "OnboardingBanner must contain zero em dashes");
});


