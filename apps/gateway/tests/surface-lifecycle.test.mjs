import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  SurfaceLifecycleManager,
  SURFACE_TYPES,
  SURFACE_MODES,
  buildNeoSurfaceManifests,
  buildAndroidSurfaceManifests,
} from "../src/gateway/surface-lifecycle.mjs";
import { createGateway } from "../src/gateway/index.mjs";

function makeTempDir(prefix = "omos-surface-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockTransport(handler = null) {
  const calls = [];
  const transport = async (url, init = {}) => {
    const parsedBody =
      typeof init.body === "string" && init.body
        ? JSON.parse(init.body)
        : undefined;
    const call = {
      url,
      method: init.method || "GET",
      headers: init.headers || {},
      body: parsedBody,
    };
    calls.push(call);
    if (handler) return handler(call, calls);
    return {
      ok: true,
      status: call.method === "POST" ? 201 : 200,
      async text() {
        return JSON.stringify(parsedBody || { status: "ok" });
      },
    };
  };
  return { transport, calls };
}

class FakeNative extends EventEmitter {
  calls = [];
  async request(method, params, options) {
    this.calls.push({ method, params, options });
    if (method === "initialize") {
      return { capabilities: ["trust_tiers_v1"] };
    }
    return {};
  }
  async close() {}
}

function startHttpServer(handler, { resolveContext = null } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const ctx = resolveContext ? resolveContext(req, url) : {};
      const handled = await handler(req, res, url, ctx);
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function httpJson(baseUrl, pathname, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

test("buildNeoSurfaceManifests builds per-actor StatefulSet (/dev/shm + encrypted PVC), ClusterIP Service, and strict per-actor NetworkPolicy", () => {
  assert.deepEqual(SURFACE_TYPES, ["browser", "phone"]);
  assert.deepEqual(SURFACE_MODES, ["local", "k8s-sandbox"]);

  const manifests = buildNeoSurfaceManifests({
    actorId: "alice",
    storageClassName: "encrypted-ssd",
  });

  assert.equal(manifests.serviceName, "neo-alice");
  assert.equal(manifests.pvcName, "neo-profile-alice");

  // Service exposes ClusterIP 9010 (MCP) and 6080 (viewer).
  assert.equal(manifests.service.kind, "Service");
  assert.equal(manifests.service.metadata.name, "neo-alice");
  assert.equal(manifests.service.metadata.namespace, "omos-system");
  assert.equal(manifests.service.spec.type, "ClusterIP");
  const svcPorts = manifests.service.spec.ports.map((p) => p.port).sort((a, b) => a - b);
  assert.deepEqual(svcPorts, [6080, 9010]);

  // StatefulSet defaults to dormant replicas: 0 with /dev/shm 1Gi Memory,
  // encrypted PVC template, and bounded CPU/RAM (250m/1000m, 512Mi/1536Mi).
  const sts = manifests.statefulSet;
  assert.equal(sts.kind, "StatefulSet");
  assert.equal(sts.metadata.name, "neo-alice");
  assert.equal(sts.spec.replicas, 0);
  const container = sts.spec.template.spec.containers[0];
  assert.equal(container.image, "ghcr.io/browseros-ai/neo:latest");
  assert.deepEqual(container.resources, {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "1000m", memory: "1536Mi" },
  });
  const shmMount = container.volumeMounts.find((m) => m.mountPath === "/dev/shm");
  assert.ok(shmMount, "/dev/shm volumeMount is required");
  const shmVolume = sts.spec.template.spec.volumes.find((v) => v.name === shmMount.name);
  assert.deepEqual(shmVolume.emptyDir, { medium: "Memory", sizeLimit: "1Gi" });
  const vct = sts.spec.volumeClaimTemplates[0];
  assert.equal(vct.metadata.name, "neo-profile-alice");
  assert.equal(vct.metadata.annotations["omos.io/encrypted"], "true");
  assert.equal(vct.spec.storageClassName, "encrypted-ssd");
  assert.deepEqual(vct.spec.accessModes, ["ReadWriteOnce"]);

  // Per-actor NetworkPolicy: strictly restricts MCP (9010) to omos-system
  // gateway + vault-broker AND omos-sandboxes pods with omos.io/actor-id=alice.
  const np = manifests.networkPolicy;
  assert.equal(np.kind, "NetworkPolicy");
  assert.equal(np.metadata.namespace, "omos-system");
  assert.equal(np.spec.podSelector.matchLabels["omos.io/actor-id"], "alice");
  assert.deepEqual(np.spec.policyTypes, ["Ingress"]);

  const mcpRule = np.spec.ingress.find((r) =>
    r.ports.some((p) => p.port === 9010),
  );
  assert.ok(mcpRule, "MCP 9010 ingress rule must exist");
  const fromApps = mcpRule.from
    .filter((f) => f.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === "omos-system")
    .map((f) => f.podSelector?.matchLabels?.["app.kubernetes.io/name"])
    .sort();
  assert.deepEqual(fromApps, ["gateway", "vault-broker"]);

  const sandboxSources = mcpRule.from.filter(
    (f) => f.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === "omos-sandboxes",
  );
  assert.equal(sandboxSources.length, 1);
  assert.deepEqual(sandboxSources[0].podSelector.matchLabels, {
    "omos.io/actor-id": "alice",
  });
  assert.notEqual(
    sandboxSources[0].podSelector.matchLabels["omos.io/actor-id"],
    "bob",
  );

  // Viewer 6080 must NEVER allow sandbox pods.
  const viewerRule = np.spec.ingress.find((r) =>
    r.ports.some((p) => p.port === 6080),
  );
  assert.ok(viewerRule, "Viewer 6080 ingress rule must exist");
  const viewerSandboxSources = viewerRule.from.filter(
    (f) => f.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === "omos-sandboxes",
  );
  assert.equal(viewerSandboxSources.length, 0);

  // DNS-1123 sanitization for mixed-case/special actor IDs.
  const sanitized = buildNeoSurfaceManifests({ actorId: "Alice.Ops_01" });
  assert.equal(sanitized.serviceName, "neo-alice-ops-01");
  assert.equal(sanitized.pvcName, "neo-profile-alice-ops-01");
});

test("buildAndroidSurfaceManifests sets ro.lmk.use_psi=false, bounded limits, and locks ADB 5555 strictly to android-bridge", () => {
  const manifests = buildAndroidSurfaceManifests({ actorId: "alice" });

  assert.equal(manifests.serviceName, "android-alice");
  assert.equal(manifests.pvcName, "android-data-alice");

  assert.equal(manifests.service.kind, "Service");
  assert.equal(manifests.service.spec.type, "ClusterIP");
  assert.deepEqual(manifests.service.spec.ports, [
    { name: "adb", protocol: "TCP", port: 5555, targetPort: "adb" },
  ]);

  const sts = manifests.statefulSet;
  assert.equal(sts.kind, "StatefulSet");
  assert.equal(sts.spec.replicas, 0);
  const container = sts.spec.template.spec.containers[0];
  assert.equal(container.image, "redroid/redroid:14.0.0_64only-latest");
  assert.ok(container.args.includes("androidboot.use_memfd=1"));
  assert.ok(container.args.includes("androidboot.redroid_gpu_mode=guest"));
  assert.ok(container.args.includes("ro.lmk.use_psi=false"));
  assert.deepEqual(container.resources, {
    requests: { cpu: "250m", memory: "768Mi" },
    limits: { cpu: "1000m", memory: "1536Mi" },
  });
  assert.equal(sts.spec.volumeClaimTemplates[0].metadata.name, "android-data-alice");

  // Strict NetworkPolicy: ONLY android-bridge in omos-system on port 5555.
  const np = manifests.networkPolicy;
  assert.equal(np.kind, "NetworkPolicy");
  assert.deepEqual(np.spec.policyTypes, ["Ingress"]);
  assert.equal(np.spec.ingress.length, 1);
  assert.deepEqual(np.spec.ingress[0], {
    from: [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "omos-system" },
        },
        podSelector: {
          matchLabels: { "app.kubernetes.io/name": "android-bridge" },
        },
      },
    ],
    ports: [{ protocol: "TCP", port: 5555 }],
  });
});

test("SurfaceLifecycleManager k8s-sandbox full lifecycle: provision -> wake -> touchActivity -> reapIdleSurfaces (PVC preserved) -> restart persistence -> teardown", async () => {
  const dir = makeTempDir();
  const { transport, calls } = createMockTransport();
  let clock = Date.parse("2026-11-27T10:00:00.000Z");

  const mgr = new SurfaceLifecycleManager({
    mode: "k8s-sandbox",
    stateDir: dir,
    apiUrl: "https://k8s.internal",
    token: "sa-token",
    transport,
    now: () => clock,
  });

  // 1. Provision browser surface (dormant replicas: 0).
  const provisioned = await mgr.provisionSurface("alice", "browser", {
    idleTimeoutMinutes: 15,
  });
  assert.equal(provisioned.actorId, "alice");
  assert.equal(provisioned.type, "browser");
  assert.equal(provisioned.serviceName, "neo-alice");
  assert.equal(provisioned.pvcName, "neo-profile-alice");
  assert.equal(provisioned.status, "sleeping");
  assert.equal(provisioned.replicas, 0);
  assert.equal(provisioned.idleTimeoutMinutes, 15);

  // Verify 3 K8s POST calls: Service, StatefulSet (replicas 0), NetworkPolicy.
  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].url, /\/api\/v1\/namespaces\/omos-system\/services$/);
  assert.equal(calls[0].headers.authorization, "Bearer sa-token");
  assert.equal(calls[1].method, "POST");
  assert.match(calls[1].url, /\/apis\/apps\/v1\/namespaces\/omos-system\/statefulsets$/);
  assert.equal(calls[1].body.spec.replicas, 0);
  assert.equal(calls[2].method, "POST");
  assert.match(calls[2].url, /\/apis\/networking\.k8s\.io\/v1\/namespaces\/omos-system\/networkpolicies$/);

  // 2. Wake surface (0 -> 1).
  const woke = await mgr.wakeSurface("alice", "browser", { now: clock });
  assert.equal(woke.status, "awake");
  assert.equal(woke.replicas, 1);
  assert.equal(woke.lastActivityAt, clock);
  assert.equal(woke.mcpUrl, "http://neo-alice.omos-system.svc.cluster.local:9010/mcp");
  assert.equal(woke.viewerOrigin, "http://neo-alice.omos-system.svc.cluster.local:6080");

  assert.equal(calls.length, 4);
  assert.equal(calls[3].method, "PATCH");
  assert.match(
    calls[3].url,
    /\/apis\/apps\/v1\/namespaces\/omos-system\/statefulsets\/neo-alice\/scale$/,
  );
  assert.deepEqual(calls[3].body, { spec: { replicas: 1 } });

  // 3. Touch activity at +10m; reap at +20m should NOT sleep it.
  mgr.touchActivity("alice", "browser", { now: clock + 10 * 60_000 });
  const sleptEarly = await mgr.reapIdleSurfaces(clock + 20 * 60_000);
  assert.equal(sleptEarly.length, 0);
  assert.equal(mgr.getSurface("alice", "browser").status, "awake");

  // 4. Reap at +25m (15m after touch): scales 1 -> 0, preserves PVC!
  const slept = await mgr.reapIdleSurfaces(clock + 25 * 60_000);
  assert.equal(slept.length, 1);
  assert.equal(slept[0].actorId, "alice");
  assert.equal(slept[0].status, "sleeping");
  assert.equal(slept[0].replicas, 0);
  assert.equal(slept[0].sleptReason, "idle");

  assert.equal(calls.length, 5);
  assert.equal(calls[4].method, "PATCH");
  assert.match(
    calls[4].url,
    /\/apis\/apps\/v1\/namespaces\/omos-system\/statefulsets\/neo-alice\/scale$/,
  );
  assert.deepEqual(calls[4].body, { spec: { replicas: 0 } });
  assert.equal(
    calls.some((c) => c.method === "DELETE" && c.url.includes("persistentvolumeclaims")),
    false,
    "sleeping an idle surface must never delete the PVC",
  );

  // 5. Verify surfaces.json persistence across restart.
  assert.ok(fs.existsSync(path.join(dir, "surfaces.json")));
  const reloaded = new SurfaceLifecycleManager({
    mode: "k8s-sandbox",
    stateDir: dir,
    apiUrl: "https://k8s.internal",
    transport,
  });
  const persisted = reloaded.getSurface("alice", "browser");
  assert.equal(persisted.status, "sleeping");
  assert.equal(persisted.pvcName, "neo-profile-alice");

  // 6. Teardown with default deletePvc: false removes STS/Service/NetworkPolicy but keeps PVC.
  const teardown = await reloaded.teardownActorSurfaces("alice");
  assert.equal(teardown.count, 1);
  assert.equal(teardown.deletePvc, false);
  assert.equal(reloaded.listSurfaces({ actorId: "alice" }).length, 0);

  const deleteCalls = calls.filter((c) => c.method === "DELETE");
  assert.equal(deleteCalls.length, 3);
  assert.ok(deleteCalls.some((c) => c.url.endsWith("/statefulsets/neo-alice")));
  assert.ok(deleteCalls.some((c) => c.url.endsWith("/services/neo-alice")));
  assert.ok(deleteCalls.some((c) => c.url.endsWith("/networkpolicies/neo-alice-isolation")));
  assert.equal(
    deleteCalls.some((c) => c.url.includes("persistentvolumeclaims")),
    false,
  );

  // 7. Teardown with deletePvc: true also deletes PVC.
  await reloaded.provisionSurface("bob", "browser");
  const bobTeardown = await reloaded.teardownActorSurfaces("bob", { deletePvc: true });
  assert.equal(bobTeardown.count, 1);
  assert.equal(bobTeardown.deletePvc, true);
  assert.ok(
    calls.some(
      (c) =>
        c.method === "DELETE" &&
        c.url.endsWith("/persistentvolumeclaims/neo-profile-bob"),
    ),
  );
});

test("SurfaceLifecycleManager enforces explicit opt-in provisioning for phone while auto-provisioning browser on wake", async () => {
  const dir = makeTempDir();
  const mgr = new SurfaceLifecycleManager({
    mode: "local",
    stateDir: dir,
  });

  // Browser auto-provisions on first wake.
  const browser = await mgr.wakeSurface("bob", "browser");
  assert.equal(browser.status, "awake");
  assert.equal(browser.replicas, 1);
  assert.equal(browser.serviceName, "neo-bob");
  assert.equal(browser.mcpUrl, "http://neo-bob:9010/mcp");

  // Phone CANNOT auto-wake without explicit opt-in provisioning.
  await assert.rejects(
    () => mgr.wakeSurface("bob", "phone"),
    (err) => err.status === 403 && err.code === "PhoneOptInRequired",
  );
  assert.equal(mgr.getSurface("bob", "phone"), null);

  // Explicit provision enables wake.
  const provPhone = await mgr.provisionSurface("bob", "phone", {
    idleTimeoutMinutes: 10,
  });
  assert.equal(provPhone.status, "sleeping");
  assert.equal(provPhone.serviceName, "android-bob");
  assert.equal(provPhone.pvcName, "android-data-bob");

  const awakePhone = await mgr.wakeSurface("bob", "phone");
  assert.equal(awakePhone.status, "awake");
  assert.equal(awakePhone.replicas, 1);
  assert.equal(awakePhone.adbHost, "android-bob:5555");
  assert.equal(awakePhone.viewerOrigin, "http://android-bridge:3240");

  // Explicit autoProvision: true override also works when caller opts in directly.
  const carolPhone = await mgr.wakeSurface("carol", "phone", {
    autoProvision: true,
  });
  assert.equal(carolPhone.status, "awake");
  assert.equal(carolPhone.serviceName, "android-carol");
});

test("HTTP surface routes enforce RBAC and POST /api/host/actors/:actorId/revoke automatically tears down all actor surfaces", async () => {
  const dir = makeTempDir();
  const { transport, calls } = createMockTransport();
  const gw = await createGateway({
    binary: "/bin/false",
    project: dir,
    cacheRoot: dir,
    token: "owner-secret",
    env: {
      ...process.env,
      OMOS_RUNNER_MODE: "k8s-sandbox",
      OMOS_SURFACE_MODE: "k8s-sandbox",
      K8S_API_URL: "https://k8s.internal",
    },
    createClient: () => new FakeNative(),
    k8sTransport: transport,
  });

  // Allow tests to inject an adapter principal via x-test-principal header to
  // verify non-admin member self-scoping alongside bearer owner access.
  const srv = await startHttpServer(gw.handle, {
    resolveContext: (req) => {
      const raw = req.headers["x-test-principal"];
      if (!raw) return {};
      return { principal: JSON.parse(String(raw)) };
    },
  });

  try {
    const ownerHeaders = { authorization: "Bearer owner-secret" };
    const aliceHeaders = {
      "x-test-principal": JSON.stringify({
        id: "alice",
        actorId: "alice",
        source: "adapter",
        fleetRole: "member",
      }),
    };

    // 1. Mint actor alice.
    const mintRes = await httpJson(srv.baseUrl, "/api/host/actors/mint", {
      method: "POST",
      headers: ownerHeaders,
      body: {
        actorId: "alice",
        name: "Alice",
        role: "engineer",
        fleetRole: "member",
        capabilities: ["web.browse"],
      },
    });
    assert.equal(mintRes.status, 201);

    // 2. Member RBAC enforcement on surface routes.
    const unscopedList = await httpJson(srv.baseUrl, "/api/host/surfaces", {
      headers: aliceHeaders,
    });
    assert.equal(unscopedList.status, 403);

    const otherList = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces?actorId=bob",
      { headers: aliceHeaders },
    );
    assert.equal(otherList.status, 403);

    // Member cannot self-provision phone (requires admin.users.manage).
    const selfPhoneProv = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/phone/provision",
      { method: "POST", headers: aliceHeaders, body: {} },
    );
    assert.equal(selfPhoneProv.status, 403);

    // Member cannot bypass phone opt-in via wake autoProvision: true.
    const selfPhoneWakeBypass = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/phone/wake",
      { method: "POST", headers: aliceHeaders, body: { autoProvision: true } },
    );
    assert.equal(selfPhoneWakeBypass.status, 403);

    // Member cannot trigger global reap-idle.
    const memberReap = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/reap-idle",
      { method: "POST", headers: aliceHeaders, body: {} },
    );
    assert.equal(memberReap.status, 403);

    // Member CAN provision, wake, list (self), and sleep own browser surface.
    const t0 = Date.parse("2026-11-27T12:00:00.000Z");
    const selfBrowserProv = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/browser/provision",
      {
        method: "POST",
        headers: aliceHeaders,
        body: { idleTimeoutMinutes: 15, now: t0 },
      },
    );
    assert.equal(selfBrowserProv.status, 201);
    assert.equal(selfBrowserProv.json.surface.serviceName, "neo-alice");
    assert.equal(selfBrowserProv.json.surface.status, "sleeping");

    const selfBrowserWake = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/browser/wake",
      { method: "POST", headers: aliceHeaders, body: { now: t0 } },
    );
    assert.equal(selfBrowserWake.status, 200);
    assert.equal(selfBrowserWake.json.surface.status, "awake");
    assert.equal(
      selfBrowserWake.json.surface.mcpUrl,
      "http://neo-alice.omos-system.svc.cluster.local:9010/mcp",
    );

    const selfList = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces?actorId=alice",
      { headers: aliceHeaders },
    );
    assert.equal(selfList.status, 200);
    assert.equal(selfList.json.surfaces.length, 1);
    assert.equal(selfList.json.surfaces[0].type, "browser");

    // 3. Admin provisions & wakes Alice's opt-in phone surface.
    const adminPhoneProv = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/phone/provision",
      {
        method: "POST",
        headers: ownerHeaders,
        body: { idleTimeoutMinutes: 10, now: t0 },
      },
    );
    assert.equal(adminPhoneProv.status, 201);
    assert.equal(adminPhoneProv.json.surface.serviceName, "android-alice");

    const adminPhoneWake = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/phone/wake",
      { method: "POST", headers: ownerHeaders, body: { now: t0 } },
    );
    assert.equal(adminPhoneWake.status, 200);
    assert.equal(adminPhoneWake.json.surface.status, "awake");
    assert.equal(
      adminPhoneWake.json.surface.adbHost,
      "android-alice.omos-system.svc.cluster.local:5555",
    );

    // 4. Admin reap-idle after 12m sleeps phone (10m timeout) while keeping browser (15m timeout) awake.
    const reapRes = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/reap-idle",
      {
        method: "POST",
        headers: ownerHeaders,
        body: { now: t0 + 12 * 60_000 },
      },
    );
    assert.equal(reapRes.status, 200);
    assert.equal(reapRes.json.count, 1);
    assert.equal(reapRes.json.slept[0].type, "phone");
    assert.equal(reapRes.json.slept[0].status, "sleeping");

    // Member can manually sleep own browser surface.
    const selfSleep = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/browser/sleep",
      {
        method: "POST",
        headers: aliceHeaders,
        body: { reason: "user_sleep", now: t0 + 13 * 60_000 },
      },
    );
    assert.equal(selfSleep.status, 200);
    assert.equal(selfSleep.json.surface.status, "sleeping");
    assert.equal(selfSleep.json.surface.sleptReason, "user_sleep");

    // 5. Revoke Alice -> automatically tears down BOTH browser and phone surfaces!
    const revokeRes = await httpJson(
      srv.baseUrl,
      "/api/host/actors/alice/revoke",
      {
        method: "POST",
        headers: ownerHeaders,
        body: { reason: "departed" },
      },
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.revoked, true);

    const postRevokeList = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces",
      { headers: ownerHeaders },
    );
    assert.equal(postRevokeList.status, 200);
    assert.equal(postRevokeList.json.surfaces.length, 0);

    // Confirm K8s DELETE calls ran for both neo-alice and android-alice,
    // with zero duplicate DELETEs and PVCs preserved by default.
    const neoStsDeletes = calls.filter(
      (c) => c.method === "DELETE" && c.url.endsWith("/statefulsets/neo-alice"),
    );
    const androidStsDeletes = calls.filter(
      (c) => c.method === "DELETE" && c.url.endsWith("/statefulsets/android-alice"),
    );
    assert.equal(neoStsDeletes.length, 1);
    assert.equal(androidStsDeletes.length, 1);
    assert.ok(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith("/services/neo-alice")),
    );
    assert.ok(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith("/services/android-alice")),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.url.endsWith("/networkpolicies/neo-alice-isolation"),
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.url.endsWith("/networkpolicies/android-alice-adb-isolation"),
      ),
    );
    assert.equal(
      calls.some((c) => c.method === "DELETE" && c.url.includes("persistentvolumeclaims")),
      false,
    );
  } finally {
    await srv.close();
    await gw.close();
  }
});

test("provisionBrowserSurface(..., { reconcile: true }) patches existing StatefulSet in-place without touching PVCs or replicas, and works via HTTP route", async () => {
  const dir = makeTempDir("omos-surface-reconcile-");
  const { transport, calls } = createMockTransport();
  let clock = Date.parse("2026-12-14T10:00:00.000Z");

  const mgr = new SurfaceLifecycleManager({
    mode: "k8s-sandbox",
    stateDir: dir,
    apiUrl: "https://k8s.internal",
    token: "sa-token",
    transport,
    now: () => clock,
  });

  // 1. Initial provision + wake (replicas: 1).
  await mgr.provisionBrowserSurface("alice", { idleTimeoutMinutes: 15 });
  await mgr.wakeBrowserSurface("alice", { now: clock });
  const callsAfterWake = calls.length;
  assert.equal(callsAfterWake, 4);

  // 2. Default provision (reconcile: false) returns cached state with 0 extra K8s calls.
  const cached = await mgr.provisionBrowserSurface("alice", {
    idleTimeoutMinutes: 15,
    now: clock + 1_000,
  });
  assert.equal(calls.length, callsAfterWake);
  assert.equal(cached.status, "awake");
  assert.equal(cached.replicas, 1);

  // 3. Reconcile provision (reconcile: true) patches Service, StatefulSet, NetworkPolicy in-place!
  const reconciled = await mgr.provisionBrowserSurface("alice", {
    reconcile: true,
    now: clock + 5_000,
  });
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.status, "awake");
  assert.equal(reconciled.replicas, 1);
  assert.equal(reconciled.pvcName, "neo-profile-alice");
  assert.ok(reconciled.reconciledAt);

  const patchCalls = calls.slice(callsAfterWake);
  assert.equal(patchCalls.length, 3);
  assert.ok(
    patchCalls.every((c) => c.method === "PATCH"),
    "Reconcile on existing surface must use in-place PATCH calls",
  );

  const stsPatchCall = patchCalls.find((c) =>
    c.url.endsWith("/apis/apps/v1/namespaces/omos-system/statefulsets/neo-alice"),
  );
  assert.ok(stsPatchCall, "Expected PATCH call against statefulsets/neo-alice");
  assert.equal(
    stsPatchCall.body.spec.volumeClaimTemplates,
    undefined,
    "In-place StatefulSet PATCH must never include immutable volumeClaimTemplates",
  );
  assert.equal(
    stsPatchCall.body.spec.replicas,
    undefined,
    "In-place StatefulSet PATCH must preserve existing replica count",
  );
  assert.equal(
    stsPatchCall.body.spec.selector,
    undefined,
    "In-place StatefulSet PATCH must omit immutable selector",
  );
  assert.equal(
    stsPatchCall.body.spec.serviceName,
    undefined,
    "In-place StatefulSet PATCH must omit immutable serviceName",
  );
  const patchedContainer = stsPatchCall.body.spec.template.spec.containers[0];
  const patchedArgs = patchedContainer.args.join("\n");
  assert.ok(patchedArgs.includes("neo.toml"));
  assert.ok(patchedArgs.includes('"taskCleanupTipEnabled":false'));
  assert.ok(patchedArgs.includes("--restore-last-session"));
  assert.ok(Array.isArray(patchedContainer.lifecycle?.preStop?.exec?.command));
  assert.equal(
    calls.some((c) => c.method === "DELETE"),
    false,
    "Reconcile must never DELETE PVCs or StatefulSets",
  );

  // 4. Reconcile when local state is empty but K8s already has resources (POST 409 -> PATCH fallback).
  const dirFresh = makeTempDir("omos-surface-reconcile-409-");
  const { transport: conflictTransport, calls: conflictCalls } = createMockTransport(
    (call) => {
      if (call.method === "POST") {
        return {
          ok: false,
          status: 409,
          async text() {
            return JSON.stringify({ message: "AlreadyExists" });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(call.body || { status: "ok" });
        },
      };
    },
  );
  const freshMgr = new SurfaceLifecycleManager({
    mode: "k8s-sandbox",
    stateDir: dirFresh,
    apiUrl: "https://k8s.internal",
    token: "sa-token",
    transport: conflictTransport,
    now: () => clock,
  });
  const recovered = await freshMgr.provisionBrowserSurface("alice", {
    reconcile: true,
  });
  assert.equal(recovered.reconciled, true);
  const fallbackStsPatch = conflictCalls.find(
    (c) =>
      c.method === "PATCH" &&
      c.url.endsWith("/apis/apps/v1/namespaces/omos-system/statefulsets/neo-alice"),
  );
  assert.ok(fallbackStsPatch, "Expected PATCH fallback after 409 on reconcile: true");
  assert.equal(fallbackStsPatch.body.spec.volumeClaimTemplates, undefined);

  // 5. HTTP POST /api/host/surfaces/alice/browser/provision forwards { reconcile: true }.
  const gwDir = makeTempDir("omos-surface-http-reconcile-");
  const { transport: httpTransport, calls: httpCalls } = createMockTransport();
  const gw = await createGateway({
    binary: "/bin/false",
    project: gwDir,
    cacheRoot: gwDir,
    token: "owner-secret",
    env: {
      ...process.env,
      OMOS_RUNNER_MODE: "k8s-sandbox",
      OMOS_SURFACE_MODE: "k8s-sandbox",
      K8S_API_URL: "https://k8s.internal",
    },
    createClient: () => new FakeNative(),
    k8sTransport: httpTransport,
  });
  const srv = await startHttpServer(gw.handle);
  try {
    const ownerHeaders = { authorization: "Bearer owner-secret" };
    const prov1 = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/browser/provision",
      { method: "POST", headers: ownerHeaders, body: {} },
    );
    assert.equal(prov1.status, 201);
    const beforeReconcile = httpCalls.length;

    const prov2 = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/alice/browser/provision",
      { method: "POST", headers: ownerHeaders, body: { reconcile: true } },
    );
    assert.equal(prov2.status, 200);
    assert.equal(prov2.json.surface.reconciled, true);
    assert.equal(prov2.json.surface.created, false);
    const httpPatches = httpCalls
      .slice(beforeReconcile)
      .filter((c) => c.method === "PATCH");
    assert.equal(httpPatches.length, 3);
    const httpStsPatch = httpPatches.find((c) =>
      c.url.endsWith("/statefulsets/neo-alice"),
    );
    assert.ok(httpStsPatch);
    assert.equal(httpStsPatch.body.spec.volumeClaimTemplates, undefined);

    // Brand-new surface provisioned with { reconcile: true } still returns 201,
    // while subsequent reconcile on the now-existing surface returns 200.
    const provNewWithReconcile = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/bob/browser/provision",
      { method: "POST", headers: ownerHeaders, body: { reconcile: true } },
    );
    assert.equal(provNewWithReconcile.status, 201);
    assert.equal(provNewWithReconcile.json.surface.created, true);
    assert.equal(provNewWithReconcile.json.surface.reconciled, true);

    const provExistingWithReconcile = await httpJson(
      srv.baseUrl,
      "/api/host/surfaces/bob/browser/provision",
      { method: "POST", headers: ownerHeaders, body: { reconcile: true } },
    );
    assert.equal(provExistingWithReconcile.status, 200);
    assert.equal(provExistingWithReconcile.json.surface.created, false);
    assert.equal(provExistingWithReconcile.json.surface.reconciled, true);
  } finally {
    await srv.close();
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dirFresh, { recursive: true, force: true });
    fs.rmSync(gwDir, { recursive: true, force: true });
  }
});
