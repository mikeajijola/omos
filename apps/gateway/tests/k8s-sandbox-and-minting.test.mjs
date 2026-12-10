import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  K8sSandboxDispatcher,
  SANDBOX_TEMPLATES,
  StaleExecutionGenerationError,
  sanitizeK8sName,
  deterministicClaimName,
} from "../src/gateway/sandbox-dispatcher.mjs";
import {
  ActorMintService,
  buildScopedBundle,
  canonicalJson,
} from "../src/gateway/actor-mint.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";
import { BackgroundService } from "../src/gateway/background-service.mjs";
import { createGatewayAuth, adapterPrincipal } from "../src/gateway/auth.mjs";
import { createGatewayHandler } from "../src/gateway/routes.mjs";
import { createGateway } from "../src/gateway/index.mjs";

function makeTempDir(prefix = "omos-cp-test-") {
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
    return {};
  }
}

test("K8sSandboxDispatcher maps all 3 trust tiers, rejects invalid tiers, and builds DNS-1123 SandboxClaim payloads", async () => {
  const dir = makeTempDir();
  try {
    // DNS-1123 sanitization and deterministic naming
    assert.equal(sanitizeK8sName("My_Contract/Branch! 123"), "my-contract-branch-123");
    assert.ok(sanitizeK8sName("a".repeat(120)).length <= 63);
    const claimA = deterministicClaimName({
      kind: "Worker_Tier",
      contractId: "contract:alpha/1",
      generation: 1,
    });
    const claimB = deterministicClaimName({
      kind: "Worker_Tier",
      contractId: "contract:alpha/1",
      generation: 1,
    });
    const claimGen2 = deterministicClaimName({
      kind: "Worker_Tier",
      contractId: "contract:alpha/1",
      generation: 2,
    });
    assert.equal(claimA, claimB);
    assert.notEqual(claimA, claimGen2);
    assert.match(claimA, /^omos-worker-tier-[a-f0-9]{12}$/);
    assert.ok(claimA.length <= 63);

    const { transport, calls } = createMockTransport();
    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "k8s-sandbox",
      namespace: "omos-prod",
      apiUrl: "https://k8s.example.internal:6443",
      token: "sa-jwt-token",
      transport,
      stateDir: dir,
    });

    assert.equal(SANDBOX_TEMPLATES.private, "omos-worker-private");
    assert.equal(SANDBOX_TEMPLATES.shared, "omos-worker-shared");
    assert.equal(SANDBOX_TEMPLATES.untrusted, "omos-reader-untrusted");

    const privateLease = await dispatcher.claimSandbox({
      contractId: "contract-priv-1",
      branch: "stream/billing",
      actorId: "alice",
      trustTier: "private",
      pvcName: "actor-fossil-alice",
    });
    assert.equal(privateLease.templateRef, "omos-worker-private");
    assert.equal(privateLease.status, "claimed");
    assert.equal(privateLease.generation, 1);

    const sharedLease = await dispatcher.claimSandbox({
      contractId: "contract-shared-1",
      branch: "stream/team",
      trustTier: "shared",
    });
    assert.equal(sharedLease.templateRef, "omos-worker-shared");

    const untrustedLease = await dispatcher.claimSandbox({
      contractId: "contract-untrusted-1",
      branch: "stream/guest",
      trustTier: "untrusted",
    });
    assert.equal(untrustedLease.templateRef, "omos-reader-untrusted");
    assert.match(untrustedLease.claimName, /^omos-reader-[a-f0-9]{12}$/);

    // Verify exact Kubernetes API POST payload shape for SandboxClaim
    assert.equal(calls.length, 3);
    assert.equal(calls[0].method, "POST");
    assert.equal(
      calls[0].url,
      "https://k8s.example.internal:6443/apis/extensions.agents.x-k8s.io/v1alpha1/namespaces/omos-prod/sandboxclaims",
    );
    assert.equal(calls[0].headers.authorization, "Bearer sa-jwt-token");
    assert.equal(calls[0].body.kind, "SandboxClaim");
    assert.equal(
      calls[0].body.spec.sandboxTemplateRef.name,
      "omos-worker-private",
    );
    assert.equal(calls[0].body.spec.workspaceClaimName, "actor-fossil-alice");
    assert.equal(calls[0].body.metadata.labels["omos.io/trust-tier"], "private");
    assert.equal(calls[0].body.metadata.labels["omos.io/contract-id"], "contract-priv-1");
    assert.equal(calls[0].body.metadata.labels["omos.io/generation"], "1");
    assert.equal(calls[0].body.metadata.labels["omos.io/actor-id"], "alice");

    assert.equal(
      calls[1].body.spec.sandboxTemplateRef.name,
      "omos-worker-shared",
    );
    assert.equal(
      calls[2].body.spec.sandboxTemplateRef.name,
      "omos-reader-untrusted",
    );

    // Invalid trust tier rejected
    await assert.rejects(
      () =>
        dispatcher.claimSandbox({
          contractId: "contract-bad",
          trustTier: "superadmin",
        }),
      (err) => err.status === 400 && /Invalid trustTier/i.test(err.message),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("K8sSandboxDispatcher generation fencing, crash failover gen 1 -> gen 2, hibernate, release, and local mode", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_700_000_000_000;
    const events = [];
    let dispatcherRef = null;
    const { transport, calls } = createMockTransport((call) => {
      events.push(`${call.method} ${call.url}`);
      // Verify generation was ALREADY fenced to 2 before DELETE of old claim runs!
      if (call.method === "DELETE" && dispatcherRef) {
        assert.throws(
          () => dispatcherRef.assertGeneration("contract-failover", 1),
          (err) =>
            err instanceof StaleExecutionGenerationError && err.status === 409,
        );
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ok: true });
        },
      };
    });

    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "k8s-sandbox",
      namespace: "omos",
      apiUrl: "https://k8s.local",
      transport,
      stateDir: dir,
      now: () => clock,
    });
    dispatcherRef = dispatcher;

    const lease1 = await dispatcher.claimSandbox({
      contractId: "contract-failover",
      branch: "stream/research",
      actorId: "bob",
      trustTier: "private",
      leaseTtlMs: 30_000,
    });
    assert.equal(lease1.generation, 1);
    assert.equal(lease1.leaseExpiresAt, clock + 30_000);

    // Valid heartbeat extends lease
    clock += 10_000;
    const beat1 = dispatcher.heartbeat("contract-failover", 1, {
      leaseTtlMs: 45_000,
    });
    assert.equal(beat1.leaseExpiresAt, clock + 45_000);

    // Advance past expiry -> detected by findExpiredLeases
    clock += 50_000;
    const expired = dispatcher.findExpiredLeases();
    assert.equal(expired.length, 1);
    assert.equal(expired[0].contractId, "contract-failover");

    // Trigger crash failover: gen 1 -> gen 2
    const failover = await dispatcher.reconcileAndFence("contract-failover", {
      reason: "node_preempted",
    });
    assert.equal(failover.previousGeneration, 1);
    assert.equal(failover.generation, 2);
    assert.equal(failover.previousClaimName, lease1.claimName);
    assert.notEqual(failover.claimName, lease1.claimName);
    assert.equal(failover.templateRef, "omos-worker-private");
    assert.equal(failover.reason, "node_preempted");

    // Verify DELETE old claim happened BEFORE POST new claim
    assert.equal(calls.length, 3);
    assert.equal(calls[1].method, "DELETE");
    assert.ok(calls[1].url.endsWith(`/sandboxclaims/${lease1.claimName}`));
    assert.equal(calls[2].method, "POST");
    assert.equal(calls[2].body.metadata.name, failover.claimName);
    assert.equal(calls[2].body.metadata.labels["omos.io/generation"], "2");

    // Zombie pod from gen 1 is fenced with HTTP 409 StaleExecutionGenerationError
    assert.throws(
      () => dispatcher.heartbeat("contract-failover", 1),
      (err) =>
        err instanceof StaleExecutionGenerationError &&
        err.status === 409 &&
        err.code === "StaleExecutionGeneration" &&
        err.providedGeneration === 1 &&
        err.activeGeneration === 2,
    );

    // Active gen 2 heartbeat succeeds
    const beat2 = dispatcher.heartbeat("contract-failover", 2);
    assert.equal(beat2.generation, 2);

    // Hibernate sends PATCH and updates lease status
    const hibernated = await dispatcher.hibernateSandbox("contract-failover");
    assert.equal(hibernated.status, "hibernated");
    assert.equal(calls[3].method, "PATCH");
    assert.equal(calls[3].headers["content-type"], "application/merge-patch+json");

    // Release sends DELETE and removes from active listLeases()
    const released = await dispatcher.releaseSandbox("contract-failover");
    assert.equal(released.released, true);
    assert.equal(calls[4].method, "DELETE");
    assert.equal(dispatcher.listLeases().length, 0);
    assert.equal(dispatcher.listLeases({ includeReleased: true }).length, 1);

    // Zombie gen 2 pod after release is also fenced with 409
    assert.throws(
      () => dispatcher.assertGeneration("contract-failover", 2),
      (err) => err instanceof StaleExecutionGenerationError && err.status === 409,
    );

    // Default local mode tracks leases cleanly with zero K8s API calls
    const localMock = createMockTransport();
    const localDispatcher = new K8sSandboxDispatcher({
      transport: localMock.transport,
    });
    assert.equal(localDispatcher.runnerMode, "local");
    const localLease = await localDispatcher.claimSandbox({
      contractId: "local-1",
      trustTier: "shared",
    });
    assert.equal(localLease.templateRef, "omos-worker-shared");
    await localDispatcher.reconcileAndFence("local-1");
    await localDispatcher.hibernateSandbox("local-1");
    await localDispatcher.releaseSandbox("local-1");
    assert.equal(localMock.calls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ActorMintService Ed25519 signing, tamper rejection, scoped bundle stripping, Day-2 role update, and 1-click revocation", async () => {
  const dir = makeTempDir();
  try {
    const { transport, calls } = createMockTransport();
    const dispatcher = new K8sSandboxDispatcher({
      runnerMode: "k8s-sandbox",
      namespace: "omos",
      apiUrl: "https://k8s.local",
      transport,
      stateDir: dir,
    });
    const mintService = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
    });

    // Root key file created with strict 0600 permissions inside 0700 dir
    const keyFile = path.join(dir, "company-root-key.json");
    assert.ok(fs.existsSync(keyFile));
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

    // Invalid actorId rejected
    await assert.rejects(
      () =>
        mintService.mintActor({
          actorId: "Bad/Actor ID!",
          name: "Bad",
          role: "analyst",
        }),
      (err) => err.status === 400,
    );

    const companyCatalog = {
      capabilities: [
        {
          id: "crm.read",
          description: "Read customer CRM entries",
          paths: [
            "skills/crm/SKILL.md",
            "memory/ceo-journal.md",
            "secrets/stripe-live.key",
            "vault/master.json",
            "private/board-notes.md",
            "../outside.txt",
          ],
        },
        {
          id: "support.reply",
          description: "Draft support replies",
          paths: ["skills/support/SKILL.md", "skills/support/.env"],
        },
        {
          id: "finance.wire",
          description: "Execute wire transfers",
          paths: ["skills/finance/SKILL.md"],
        },
      ],
      files: [
        "docs/handbook.md",
        "memory/private-memory.md",
        "secrets/aws.env",
        "vault/tokens.json",
        "private/salaries.csv",
      ],
    };

    const minted = await mintService.mintActor({
      actorId: "alice.sales",
      name: "Alice Smith",
      email: "alice@example.com",
      role: "sales-rep",
      capabilities: ["crm.read", "support.reply"],
      trustTier: "private",
      spendQuotaUsd: 50,
      tokenBudget: 500_000,
      requireHumanApproval: true,
      companyCatalog,
      eagerSandbox: true,
    });

    // Private key is NEVER exposed in mint response or actor listings
    assert.ok(!JSON.stringify(minted).includes("PRIVATE KEY"));
    assert.ok(!JSON.stringify(mintService.listActors()).includes("PRIVATE KEY"));

    // Dedicated PVC name + sandbox claimed
    assert.equal(minted.actor.pvcName, "actor-fossil-alice.sales");
    assert.equal(minted.sandbox.pvcName, "actor-fossil-alice.sales");
    assert.equal(minted.sandbox.templateRef, "omos-worker-private");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].body.spec.workspaceClaimName, "actor-fossil-alice.sales");

    // Ed25519 grant verifies cleanly (even if object keys are reordered)
    assert.equal(minted.grant.version, "omos.actor-grant/v1");
    assert.equal(minted.grant.grantEpoch, 1);
    const reorderedGrant = Object.fromEntries(
      Object.entries(minted.grant).reverse(),
    );
    assert.equal(canonicalJson(reorderedGrant), canonicalJson(minted.grant));
    const okCheck = mintService.verifyGrant(reorderedGrant, minted.signature);
    assert.equal(okCheck.valid, true);
    assert.equal(okCheck.grantEpoch, 1);

    // Tampering with grant fails Ed25519 verification
    const tampered = {
      ...minted.grant,
      capabilities: [...minted.grant.capabilities, "finance.wire"],
    };
    const tamperCheck = mintService.verifyGrant(tampered, minted.signature);
    assert.equal(tamperCheck.valid, false);
    assert.equal(tamperCheck.reason, "invalid_signature");

    // Role-scoped bundle includes ONLY authorized capabilities and strips restricted paths
    const capIds = minted.bundle.capabilities.map((c) => c.id);
    assert.deepEqual(capIds, ["crm.read", "support.reply"]);
    assert.ok(!capIds.includes("finance.wire"));
    assert.deepEqual(minted.bundle.files, [
      "skills/crm/SKILL.md",
      "skills/support/SKILL.md",
      "docs/handbook.md",
    ]);
    assert.ok(minted.bundle.strippedCount >= 9);
    const bundleText = JSON.stringify(minted.bundle);
    assert.ok(!bundleText.includes("memory/"));
    assert.ok(!bundleText.includes("secrets/"));
    assert.ok(!bundleText.includes("vault/"));
    assert.ok(!bundleText.includes("private/"));
    assert.ok(!bundleText.includes(".env"));

    // Standalone buildScopedBundle helper check
    const standaloneBundle = buildScopedBundle(minted.grant, companyCatalog);
    assert.deepEqual(standaloneBundle, minted.bundle);

    // Day-2 role update preserves pvcName, bumps grantEpoch, re-signs, invalidates Epoch 1 grant
    const updated = await mintService.updateActorRole("alice.sales", {
      role: "senior-sales",
      capabilities: ["crm.read", "support.reply", "finance.wire"],
      spendQuotaUsd: 150,
      companyCatalog,
    });
    assert.equal(updated.actor.pvcName, "actor-fossil-alice.sales");
    assert.equal(updated.grant.grantEpoch, 2);
    assert.equal(updated.grant.role, "senior-sales");
    assert.equal(updated.grant.spendQuotaUsd, 150);
    assert.ok(updated.bundle.capabilities.some((c) => c.id === "finance.wire"));

    const oldEpochCheck = mintService.verifyGrant(
      minted.grant,
      minted.signature,
    );
    assert.equal(oldEpochCheck.valid, false);
    assert.equal(oldEpochCheck.reason, "grant_epoch_superseded");

    const newEpochCheck = mintService.verifyGrant(
      updated.grant,
      updated.signature,
    );
    assert.equal(newEpochCheck.valid, true);
    assert.equal(newEpochCheck.grantEpoch, 2);

    // Persistence across restart: reload ActorMintService from same stateDir
    const reloaded = new ActorMintService({
      stateDir: dir,
      sandboxDispatcher: dispatcher,
    });
    assert.equal(reloaded.publicKeyPem(), mintService.publicKeyPem());
    assert.equal(
      reloaded.verifyGrant(updated.grant, updated.signature).valid,
      true,
    );

    // Instant 1-click offboarding: revokes actor, rejects grant immediately, releases sandbox!
    const revoked = await reloaded.revokeActor("alice.sales", {
      reason: "departed",
    });
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.actor.status, "revoked");
    assert.ok(revoked.actor.revokedAt);
    assert.equal(revoked.sandboxReleased.released, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "DELETE");
    assert.ok(calls[1].url.endsWith(`/sandboxclaims/${minted.sandbox.claimName}`));

    const afterRevoke = reloaded.verifyGrant(updated.grant, updated.signature);
    assert.equal(afterRevoke.valid, false);
    assert.equal(afterRevoke.reason, "actor_revoked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP control plane routes: /api/host/health, actor lifecycle, auth enforcement, and 409 stale generation heartbeat", async () => {
  const dir = makeTempDir();
  const native = new FakeNative();
  const background = new BackgroundService(native);
  const sessions = new SessionService(native, { background });
  const auth = createGatewayAuth({ token: "cp-admin-token" });
  const sandboxes = new K8sSandboxDispatcher({
    runnerMode: "local",
    stateDir: dir,
  });
  const actors = new ActorMintService({
    stateDir: dir,
    sandboxDispatcher: sandboxes,
  });
  const handle = createGatewayHandler({
    sessions,
    background,
    auth,
    sandboxes,
    actors,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await handle(req, res, url)) return;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const authHeaders = {
    authorization: "Bearer cp-admin-token",
    "content-type": "application/json",
  };

  try {
    // 1. GET /api/host/health succeeds immediately with zero auth and zero native IPC
    const healthRes = await fetch(`${baseUrl}/api/host/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.status, "ready");
    assert.equal(health.runnerMode, "local");
    assert.equal(typeof health.uptimeSec, "number");
    assert.equal(health.activeSandboxes, 0);
    assert.equal(health.actorsCount, 0);
    assert.equal(native.calls.length, 0);

    // 2. Unauthenticated callers are rejected with 401 on control plane routes
    assert.equal((await fetch(`${baseUrl}/api/host/sandboxes`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/host/actors`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/host/actors/mint`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ actorId: "eve", name: "Eve", role: "guest" }),
        })
      ).status,
      401,
    );

    // Restricted adapter principal without owner/admin scope gets 403
    let restrictedStatus = 0;
    const mockReq = { method: "GET", headers: {} };
    const mockRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead(code) {
        restrictedStatus = code;
      },
      end() {
        this.writableEnded = true;
      },
    };
    await handle(
      mockReq,
      mockRes,
      new URL("http://127.0.0.1/api/host/actors"),
      {
        principal: adapterPrincipal("viewer-1", {
          name: "telegram",
          scopes: ["sessions:read"],
        }),
      },
    );
    assert.equal(restrictedStatus, 403);

    // 3. POST /api/host/actors/mint -> GET /api/host/actors
    const mintRes = await fetch(`${baseUrl}/api/host/actors/mint`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        actorId: "carol.eng",
        name: "Carol Engineer",
        email: "carol@example.com",
        role: "engineer",
        capabilities: ["repo.read", "ci.run"],
        trustTier: "private",
        spendQuotaUsd: 100,
        eagerSandbox: true,
      }),
    });
    assert.equal(mintRes.status, 201);
    const minted = await mintRes.json();
    assert.equal(minted.actor.actorId, "carol.eng");
    assert.equal(minted.actor.pvcName, "actor-fossil-carol.eng");
    assert.equal(minted.grant.grantEpoch, 1);
    assert.ok(!JSON.stringify(minted).includes("PRIVATE KEY"));

    const listActorsRes = await fetch(`${baseUrl}/api/host/actors`, {
      headers: authHeaders,
    });
    assert.equal(listActorsRes.status, 200);
    const listActorsBody = await listActorsRes.json();
    assert.equal(listActorsBody.actors.length, 1);
    assert.equal(
      listActorsBody.publicKeyFingerprint,
      actors.publicKeyFingerprint(),
    );
    assert.ok(!JSON.stringify(listActorsBody).includes("PRIVATE KEY"));

    // Health reflects 1 active sandbox and 1 active actor
    const healthAfterMint = await (
      await fetch(`${baseUrl}/api/host/health`)
    ).json();
    assert.equal(healthAfterMint.activeSandboxes, 1);
    assert.equal(healthAfterMint.actorsCount, 1);

    // 4. PATCH /api/host/actors/:actorId/role
    const roleRes = await fetch(`${baseUrl}/api/host/actors/carol.eng/role`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        role: "staff-engineer",
        capabilities: ["repo.read", "repo.write", "ci.run"],
      }),
    });
    assert.equal(roleRes.status, 200);
    const roleBody = await roleRes.json();
    assert.equal(roleBody.grant.grantEpoch, 2);
    assert.equal(roleBody.actor.role, "staff-engineer");
    assert.equal(roleBody.actor.pvcName, "actor-fossil-carol.eng");

    // 5. Sandboxes list + heartbeat + reconcile + stale generation 409!
    const sbListRes = await fetch(`${baseUrl}/api/host/sandboxes`, {
      headers: authHeaders,
    });
    assert.equal(sbListRes.status, 200);
    const sbList = await sbListRes.json();
    assert.equal(sbList.runnerMode, "local");
    assert.equal(sbList.sandboxes.length, 1);
    const contractId = encodeURIComponent(sbList.sandboxes[0].contractId);

    const hb1 = await fetch(
      `${baseUrl}/api/host/sandboxes/${contractId}/heartbeat`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ generation: 1 }),
      },
    );
    assert.equal(hb1.status, 200);

    const rec = await fetch(
      `${baseUrl}/api/host/sandboxes/${contractId}/reconcile`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "pod_evicted" }),
      },
    );
    assert.equal(rec.status, 200);
    const recBody = await rec.json();
    assert.equal(recBody.previousGeneration, 1);
    assert.equal(recBody.generation, 2);

    // Stale gen 1 heartbeat MUST return 409 StaleExecutionGeneration!
    const staleHb = await fetch(
      `${baseUrl}/api/host/sandboxes/${contractId}/heartbeat`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ generation: 1 }),
      },
    );
    assert.equal(staleHb.status, 409);
    const staleBody = await staleHb.json();
    assert.equal(staleBody.code, "StaleExecutionGeneration");
    assert.equal(staleBody.providedGeneration, 1);
    assert.equal(staleBody.activeGeneration, 2);

    // Gen 2 heartbeat succeeds
    const hb2 = await fetch(
      `${baseUrl}/api/host/sandboxes/${contractId}/heartbeat`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ generation: 2 }),
      },
    );
    assert.equal(hb2.status, 200);

    // 6. POST /api/host/actors/:actorId/revoke
    const revokeRes = await fetch(
      `${baseUrl}/api/host/actors/carol.eng/revoke`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "contract_ended" }),
      },
    );
    assert.equal(revokeRes.status, 200);
    const revokeBody = await revokeRes.json();
    assert.equal(revokeBody.revoked, true);
    assert.equal(revokeBody.actor.status, "revoked");
    assert.equal(revokeBody.sandboxReleased.released, true);

    assert.equal(
      actors.verifyGrant(roleBody.grant, roleBody.signature).reason,
      "actor_revoked",
    );

    const healthAfterRevoke = await (
      await fetch(`${baseUrl}/api/host/health`)
    ).json();
    assert.equal(healthAfterRevoke.activeSandboxes, 0);
    assert.equal(healthAfterRevoke.actorsCount, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createGateway wires sandboxes, actors, and /api/host/health with zero native IPC on health probes", async () => {
  const dir = makeTempDir("omos-gateway-cp-");
  let nativeCalls = 0;
  class MinimalNative extends EventEmitter {
    offline = false;
    async request(method) {
      nativeCalls += 1;
      if (method === "initialize") return { capabilities: [] };
      return {};
    }
    async close() {
      this.offline = true;
    }
  }

  const gateway = await createGateway({
    binary: "/nonexistent/fx",
    project: path.join(dir, "project"),
    cacheRoot: path.join(dir, "cache"),
    repoDir: path.join(dir, "repos"),
    token: "kube-admin-secret",
    env: {
      ...process.env,
      HOME: dir,
      OMOS_RUNNER_MODE: "local",
    },
    createClient: () => new MinimalNative(),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await gateway.handle(req, res, url)) return;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const rawRequest = (reqPath, { method = "GET", headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path: reqPath, headers },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

  try {
    const callsBefore = nativeCalls;
    // Simulate kubelet HTTP probe using pod IP Host header and zero auth headers
    const health = await rawRequest("/api/host/health", {
      headers: { host: "10.42.0.15:3220" },
    });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.status, "ready");
    assert.equal(health.body.runnerMode, "local");
    // Zero native IPC triggered by health probe!
    assert.equal(nativeCalls, callsBefore);

    // Unauthenticated call to control plane route is rejected with 401
    const unauth = await rawRequest("/api/host/actors", {
      headers: { host: "10.42.0.15:3220" },
    });
    assert.equal(unauth.status, 401);

    // Bearer-authenticated control plane call succeeds even from internal Host header
    const authed = await rawRequest("/api/host/actors", {
      headers: {
        host: "omos-gateway.omos.svc.cluster.local:3220",
        authorization: "Bearer kube-admin-secret",
      },
    });
    assert.equal(authed.status, 200);
    assert.deepEqual(authed.body.actors, []);
    assert.ok(typeof authed.body.publicKeyFingerprint === "string");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await gateway.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
