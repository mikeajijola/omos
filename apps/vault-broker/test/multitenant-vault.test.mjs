import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

import {
  DEFAULT_NAMESPACE,
  computeHmacSha256Hex,
  parseNamespace,
  resolveNeoMcpUrl,
  validateNamespace,
  validateNeoServiceName,
} from "../src/crypto.mjs";
import { createVaultBackend } from "../src/backends/index.mjs";
import { createOpenBaoBackend } from "../src/backends/openbao.mjs";
import { createSmsFilter } from "../src/sms-filter.mjs";
import { createNeoAutofill, defaultHostHeaderForUrl } from "../src/neo-autofill.mjs";
import { createVaultBroker } from "../src/server.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "omos-vault-mt-test-"));
}

test("1. validateNamespace & validateNeoServiceName enforce strict canonical rules and block traversal/SSRF", () => {
  // Valid namespaces & default
  assert.equal(validateNamespace(undefined), DEFAULT_NAMESPACE);
  assert.equal(validateNamespace(null), DEFAULT_NAMESPACE);
  assert.equal(validateNamespace(""), DEFAULT_NAMESPACE);
  assert.equal(validateNamespace("personal/owner"), "personal/owner");
  assert.equal(validateNamespace("personal/alice"), "personal/alice");
  assert.equal(validateNamespace("personal/alice.smith_2"), "personal/alice.smith_2");
  assert.equal(validateNamespace("company/ops"), "company/ops");
  assert.equal(validateNamespace("company/eng-platform"), "company/eng-platform");

  assert.deepEqual(parseNamespace("personal/alice"), {
    namespace: "personal/alice",
    kind: "personal",
    scope: "alice",
    ownerActorId: "alice",
  });
  assert.deepEqual(parseNamespace("company/ops"), {
    namespace: "company/ops",
    kind: "company",
    scope: "ops",
    ownerActorId: null,
  });

  const invalidNamespaces = [
    "personal",
    "personal/",
    "company/",
    "team/ops",
    "personal/Alice",
    "company/OPS",
    "personal/alice bob",
    "personal/../bob",
    "personal/a..b",
    "personal/alice/extra",
    "personal\\alice",
    "personal/alice%2fbob",
    "personal/-alice",
    "company/.ops",
    " ",
  ];
  for (const bad of invalidNamespaces) {
    assert.throws(
      () => validateNamespace(bad),
      /Invalid namespace/i,
      `Expected validateNamespace to reject ${JSON.stringify(bad)}`,
    );
  }

  // Valid neoServiceName allowlist
  assert.equal(validateNeoServiceName(null), null);
  assert.equal(validateNeoServiceName("neo"), "neo");
  assert.equal(validateNeoServiceName("neo-alice"), "neo-alice");
  assert.equal(validateNeoServiceName("neo-company-ops"), "neo-company-ops");
  assert.equal(resolveNeoMcpUrl("neo-alice"), "http://neo-alice:9010/mcp");
  assert.equal(
    resolveNeoMcpUrl("neo-alice", "omos-sandboxes"),
    "http://neo-alice.omos-sandboxes.svc.cluster.local:9010/mcp",
  );

  // SSRF / URL / IP / traversal rejections
  const invalidServices = [
    "http://169.254.169.254",
    "http://169.254.169.254/latest/meta-data",
    "169.254.169.254",
    "127.0.0.1",
    "evil.com",
    "neo.evil.com",
    "neo-alice:8080",
    "neo-alice/mcp",
    "neo-Alice",
    "neo--alice",
    "neo_alice",
    "../neo",
    "other-service",
  ];
  for (const bad of invalidServices) {
    assert.throws(
      () => validateNeoServiceName(bad),
      /Invalid neoServiceName/i,
      `Expected validateNeoServiceName to reject ${JSON.stringify(bad)}`,
    );
  }
});

test("2. Multi-tenant Vault Broker enforces personal/alice vs personal/bob vs company/ops isolation, SSRF-safe neoServiceName routing, SMS OTP isolation, and per-actor notifyUrl payloads", async () => {
  const dir = makeTempDir();
  const brokerToken = "mt-broker-secret-token-256bit";
  const smsSecret = "mt-sms-webhook-secret-256bit";
  const neoRpcCalls = [];
  const notifyCalls = [];

  const mockNeoFetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    neoRpcCalls.push({
      url: String(url),
      host: init.headers.Host || init.headers.host,
      body: parsedBody,
    });
    if (parsedBody.method === "initialize") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: parsedBody.id, result: { protocolVersion: "2025-03-26" } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "neo-mt-sess" } },
      );
    }
    if (parsedBody.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (parsedBody.method === "tools/call" && parsedBody.params?.name === "credentials") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsedBody.id,
          result: {
            structuredContent: {
              action: "fill",
              status: "filled",
              filledFields: ["username", "password"],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (parsedBody.method === "tools/call" && parsedBody.params?.name === "act") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsedBody.id,
          result: { structuredContent: { ok: true } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 400 });
  };

  const mockNotifyFetch = async (url, init) => {
    notifyCalls.push({
      url: String(url),
      body: JSON.parse(init.body),
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const backend = await createVaultBackend({
    backend: "local-envelope",
    dataDir: dir,
    masterKey: randomBytes(32).toString("hex"),
  });
  const smsFilter = createSmsFilter({ webhookSecret: smsSecret });
  const neoAutofill = createNeoAutofill({
    mcpUrl: "http://neo:9010/mcp",
    fetchImpl: mockNeoFetch,
  });
  const broker = createVaultBroker({
    backend,
    smsFilter,
    neoAutofill,
    brokerToken,
    publicOrigin: "https://vault.example.test",
    notifyUrl: "http://telegram-bot:8090/internal/vault-event",
    fetchImpl: mockNotifyFetch,
  });

  const server = broker.createHttpServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { Authorization: `Bearer ${brokerToken}`, "Content-Type": "application/json" };
  const aliceHeaders = { ...adminHeaders, "x-omos-actor-id": "alice" };
  const bobHeaders = { ...adminHeaders, "x-omos-actor-id": "bob" };

  try {
    // Seed credentials in 4 distinct namespaces
    await backend.putSecret({
      id: "owner-github",
      site: "github.com",
      username: "owner@example.test",
      password: "OwnerPassword!1",
    });
    await backend.putSecret({
      id: "alice-github",
      site: "github.com",
      username: "alice@example.test",
      password: "AlicePassword!1",
      namespace: "personal/alice",
    });
    await backend.putSecret({
      id: "bob-github",
      site: "github.com",
      username: "bob@example.test",
      password: "BobPassword!1",
      namespace: "personal/bob",
    });
    await backend.putSecret({
      id: "ops-datadog",
      site: "app.datadoghq.com",
      username: "ops@company.test",
      password: "OpsCompanyPassword!1",
      namespace: "company/ops",
    });
    await backend.putSecret({
      id: "finance-stripe",
      site: "dashboard.stripe.com",
      username: "fin@company.test",
      password: "FinancePassword!1",
      namespace: "company/finance",
    });

    // Cross-namespace overwrite on same handle ID is rejected
    await assert.rejects(
      () =>
        backend.putSecret({
          id: "alice-github",
          site: "github.com",
          username: "evil@example.test",
          password: "OverwriteAttempt!1",
          namespace: "personal/bob",
        }),
      (err) => err.status === 403 && err.code === "NamespaceForbidden",
    );

    // 2a. GET /v1/handles?namespace=personal/alice returns ONLY Alice's handles
    const aliceListRes = await fetch(`${baseUrl}/v1/handles?namespace=personal/alice`, {
      headers: aliceHeaders,
    });
    assert.equal(aliceListRes.status, 200);
    const aliceList = await aliceListRes.json();
    assert.equal(aliceList.handles.length, 1);
    assert.equal(aliceList.handles[0].id, "alice-github");
    assert.equal(aliceList.handles[0].namespace, "personal/alice");

    // Default namespace for Alice when ?namespace omitted is personal/alice
    const aliceDefaultRes = await fetch(`${baseUrl}/v1/handles`, { headers: aliceHeaders });
    assert.equal(aliceDefaultRes.status, 200);
    const aliceDefault = await aliceDefaultRes.json();
    assert.deepEqual(
      aliceDefault.handles.map((h) => h.id),
      ["alice-github"],
    );

    // 2b. Alice trying to list personal/bob MUST get 403 NamespaceForbidden
    const crossListRes = await fetch(`${baseUrl}/v1/handles?namespace=personal/bob`, {
      headers: aliceHeaders,
    });
    assert.equal(crossListRes.status, 403);
    const crossListJson = await crossListRes.json();
    assert.equal(crossListJson.code, "NamespaceForbidden");

    // 2c. Alice can read authorized company/ops handles, but gets 403 for unauthorized company/finance
    const opsReadRes = await fetch(`${baseUrl}/v1/handles?namespace=company/ops`, {
      headers: { ...aliceHeaders, "x-omos-company-scopes": "company/ops" },
    });
    assert.equal(opsReadRes.status, 200);
    const opsRead = await opsReadRes.json();
    assert.deepEqual(
      opsRead.handles.map((h) => ({ id: h.id, namespace: h.namespace })),
      [{ id: "ops-datadog", namespace: "company/ops" }],
    );

    const financeBlockedRes = await fetch(`${baseUrl}/v1/handles?namespace=company/finance`, {
      headers: { ...aliceHeaders, "x-omos-company-scopes": "company/ops" },
    });
    assert.equal(financeBlockedRes.status, 403);
    assert.equal((await financeBlockedRes.json()).code, "NamespaceForbidden");

    // 2d. Alice cannot DELETE Bob's handle OR company/ops handle (403 NamespaceForbidden)
    const delBobRes = await fetch(`${baseUrl}/v1/handles/bob-github`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    assert.equal(delBobRes.status, 403);
    assert.equal((await delBobRes.json()).code, "NamespaceForbidden");

    const delOpsRes = await fetch(`${baseUrl}/v1/handles/ops-datadog`, {
      method: "DELETE",
      headers: { ...aliceHeaders, "x-omos-company-scopes": "company/ops" },
    });
    assert.equal(delOpsRes.status, 403);
    assert.equal((await delOpsRes.json()).code, "NamespaceForbidden");

    // 2e. Alice cannot mint a Vault Card in personal/bob or company/ops
    const badCardRes = await fetch(`${baseUrl}/v1/cards`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ site: "github.com", namespace: "personal/bob" }),
    });
    assert.equal(badCardRes.status, 403);
    assert.equal((await badCardRes.json()).code, "NamespaceForbidden");

    // Alice minting her own card seals strictly into personal/alice and notifies with ownerActorId: "alice"
    const aliceCardRes = await fetch(`${baseUrl}/v1/cards`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ site: "gitlab.com", reason: "Seal Alice GitLab" }),
    });
    assert.equal(aliceCardRes.status, 201);
    const aliceCard = await aliceCardRes.json();
    assert.equal(aliceCard.namespace, "personal/alice");
    assert.equal(notifyCalls.at(-1).body.namespace, "personal/alice");
    assert.equal(notifyCalls.at(-1).body.ownerActorId, "alice");

    const sealRes = await fetch(`${baseUrl}${aliceCard.cardPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        site: "gitlab.com",
        username: "alice@gitlab.test",
        password: "AliceGitLabPassword!99",
      }),
    });
    assert.equal(sealRes.status, 200);
    const sealed = await sealRes.json();
    assert.equal(sealed.namespace, "personal/alice");

    // 2f. SSRF rejections on neoServiceName and arbitrary neoMcpUrl
    for (const badService of ["http://169.254.169.254", "evil.com", "127.0.0.1", "neo.evil.com"]) {
      const res = await fetch(`${baseUrl}/v1/login-requests`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({
          site: "github.com",
          page: 2,
          neoServiceName: badService,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for neoServiceName=${badService}`);
    }

    const rawUrlRes = await fetch(`${baseUrl}/v1/login-requests`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        site: "github.com",
        page: 2,
        neoMcpUrl: "http://169.254.169.254/latest/meta-data",
      }),
    });
    assert.equal(rawUrlRes.status, 400);

    // Alice trying to route autofill to neo-bob MUST get 403 NamespaceForbidden
    const wrongNeoRes = await fetch(`${baseUrl}/v1/login-requests`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        site: "github.com",
        page: 2,
        neoServiceName: "neo-bob",
      }),
    });
    assert.equal(wrongNeoRes.status, 403);
    assert.equal((await wrongNeoRes.json()).code, "NamespaceForbidden");

    // Alice trying to use Bob's handleId MUST get 403 NamespaceForbidden
    const crossHandleRes = await fetch(`${baseUrl}/v1/login-requests`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        site: "github.com",
        handleId: "bob-github",
        page: 2,
        neoServiceName: "neo-alice",
      }),
    });
    assert.equal(crossHandleRes.status, 403);
    assert.equal((await crossHandleRes.json()).code, "NamespaceForbidden");

    // 2g. Alice creates valid login request routed to neo-alice + SMS OTP namespace isolation
    const bobSmsBody = JSON.stringify({ from: "GitHub", body: "Your GitHub code is 111222" });
    const bobSmsSig = "sha256=" + computeHmacSha256Hex(smsSecret, bobSmsBody);
    const bobSmsRes = await fetch(`${baseUrl}/v1/sms/webhook?namespace=personal/bob`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Vault-Signature": bobSmsSig },
      body: bobSmsBody,
    });
    assert.equal(bobSmsRes.status, 200);
    assert.equal((await bobSmsRes.json()).namespace, "personal/bob");

    const aliceReqRes = await fetch(`${baseUrl}/v1/login-requests`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        site: "github.com",
        page: 5,
        otpRef: "e15",
        useSmsOtp: true,
        neoServiceName: "neo-alice",
        reason: "Alice sign in to GitHub",
      }),
    });
    assert.equal(aliceReqRes.status, 201);
    const aliceReq = await aliceReqRes.json();
    assert.equal(aliceReq.namespace, "personal/alice");
    assert.equal(aliceReq.handleId, "alice-github");
    assert.equal(aliceReq.neoServiceName, "neo-alice");

    // Verify notifyUrl received Alice's namespace and ownerActorId
    const aliceNotify = notifyCalls.at(-1).body;
    assert.equal(aliceNotify.type, "login_request");
    assert.equal(aliceNotify.namespace, "personal/alice");
    assert.equal(aliceNotify.ownerActorId, "alice");

    // Bob cannot view, approve, or reject Alice's login request
    assert.equal(
      (await fetch(`${baseUrl}/v1/login-requests/${aliceReq.requestId}`, { headers: bobHeaders })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/login-requests/${aliceReq.requestId}/approve`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({}),
        })
      ).status,
      403,
    );

    // Approving Alice's request before Alice has an SMS OTP MUST NOT consume Bob's OTP (409)
    const noAliceOtpRes = await fetch(`${baseUrl}/v1/login-requests/${aliceReq.requestId}/approve`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(noAliceOtpRes.status, 409);

    // Now ingest Alice's SMS OTP -> approve succeeds and hits http://neo-alice:9010/mcp strictly!
    const aliceSmsBody = JSON.stringify({ from: "GitHub", body: "Your GitHub code is 884422" });
    const aliceSmsSig = "sha256=" + computeHmacSha256Hex(smsSecret, aliceSmsBody);
    await fetch(`${baseUrl}/v1/sms/webhook?namespace=personal/alice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Vault-Signature": aliceSmsSig },
      body: aliceSmsBody,
    });

    const approveAliceRes = await fetch(`${baseUrl}/v1/login-requests/${aliceReq.requestId}/approve`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(approveAliceRes.status, 200);
    const approveAliceJson = await approveAliceRes.json();
    assert.equal(approveAliceJson.status, "filled");
    assert.equal(approveAliceJson.usedSmsOtp, true);

    assert.ok(neoRpcCalls.length >= 3);
    for (const call of neoRpcCalls) {
      assert.equal(call.url, "http://neo-alice:9010/mcp");
      assert.equal(call.host, "localhost:9010");
    }
    const otpActCall = neoRpcCalls.find(
      (c) => c.body.method === "tools/call" && c.body.params?.name === "act",
    );
    assert.equal(otpActCall.body.params.arguments.value, "884422");

    // 2h. Company namespace login request pings Company Admins (ownerActorId: null) and blocks non-admin approval
    const opsReqRes = await fetch(`${baseUrl}/v1/login-requests`, {
      method: "POST",
      headers: { ...aliceHeaders, "x-omos-company-scopes": "company/ops" },
      body: JSON.stringify({
        site: "app.datadoghq.com",
        namespace: "company/ops",
        page: 3,
        neoServiceName: "neo-company-ops",
        reason: "Check production metrics",
      }),
    });
    assert.equal(opsReqRes.status, 201);
    const opsReq = await opsReqRes.json();
    assert.equal(opsReq.namespace, "company/ops");

    const opsNotify = notifyCalls.at(-1).body;
    assert.equal(opsNotify.namespace, "company/ops");
    assert.equal(opsNotify.ownerActorId, null);

    // Non-admin Alice cannot approve company/ops request -> 403 NamespaceForbidden
    const aliceApproveOps = await fetch(`${baseUrl}/v1/login-requests/${opsReq.requestId}/approve`, {
      method: "POST",
      headers: { ...aliceHeaders, "x-omos-company-scopes": "company/ops" },
      body: JSON.stringify({}),
    });
    assert.equal(aliceApproveOps.status, 403);
    assert.equal((await aliceApproveOps.json()).code, "NamespaceForbidden");

    // Unscoped Company Admin approves -> hits http://neo-company-ops:9010/mcp
    const adminApproveOps = await fetch(`${baseUrl}/v1/login-requests/${opsReq.requestId}/approve`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(adminApproveOps.status, 200);
    assert.equal(neoRpcCalls.at(-1).url, "http://neo-company-ops:9010/mcp");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. OpenBao backend stores namespace in custom_metadata and filters handles strictly by namespace", async () => {
  const kvData = new Map();
  const kvMeta = new Map();

  const mockFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v1/secret/metadata/omos-vault" && parsed.searchParams.get("list") === "true") {
      return new Response(JSON.stringify({ data: { keys: [...kvMeta.keys()] } }), { status: 200 });
    }
    const dataMatch = /^\/v1\/secret\/data\/omos-vault\/([^/]+)$/.exec(parsed.pathname);
    if (dataMatch) {
      const id = dataMatch[1];
      if (init.method === "POST") {
        kvData.set(id, JSON.parse(init.body).data);
        return new Response(JSON.stringify({ data: { version: 1 } }), { status: 200 });
      }
      if (init.method === "GET") {
        if (!kvData.has(id)) return new Response("", { status: 404 });
        return new Response(JSON.stringify({ data: { data: kvData.get(id) } }), { status: 200 });
      }
    }
    const metaMatch = /^\/v1\/secret\/metadata\/omos-vault\/([^/]+)$/.exec(parsed.pathname);
    if (metaMatch) {
      const id = metaMatch[1];
      if (init.method === "POST") {
        kvMeta.set(id, JSON.parse(init.body).custom_metadata);
        return new Response(null, { status: 204 });
      }
      if (init.method === "GET") {
        if (!kvMeta.has(id)) return new Response(null, { status: 404 });
        return new Response(JSON.stringify({ data: { custom_metadata: kvMeta.get(id) } }), { status: 200 });
      }
    }
    return new Response(null, { status: 404 });
  };

  const openbao = await createOpenBaoBackend({
    addr: "http://openbao.internal:8200",
    token: "hvs.mt-token",
    fetchImpl: mockFetch,
  });

  await openbao.putSecret({
    id: "alice-sso",
    site: "sso.example.com",
    username: "alice@example.com",
    password: "AliceBaoPassword!",
    namespace: "personal/alice",
  });
  await openbao.putSecret({
    id: "ops-sso",
    site: "sso.example.com",
    username: "ops@example.com",
    password: "OpsBaoPassword!",
    namespace: "company/ops",
  });

  assert.equal(kvMeta.get("alice-sso").namespace, "personal/alice");
  assert.equal(kvMeta.get("ops-sso").namespace, "company/ops");

  const aliceHandles = await openbao.listHandles({ namespace: "personal/alice" });
  assert.deepEqual(
    aliceHandles.map((h) => ({ id: h.id, namespace: h.namespace })),
    [{ id: "alice-sso", namespace: "personal/alice" }],
  );

  const dec = await openbao.getDecrypted("alice-sso");
  try {
    assert.equal(dec.namespace, "personal/alice");
  } finally {
    dec.wipe();
  }

  // Reject cross-namespace overwrite on OpenBao backend too
  await assert.rejects(
    () =>
      openbao.putSecret({
        id: "alice-sso",
        site: "sso.example.com",
        username: "bob@example.com",
        password: "BobOverwrite!",
        namespace: "personal/bob",
      }),
    (err) => err.status === 403 && err.code === "NamespaceForbidden",
  );
});

test("4. Cross-namespace Neo FQDN (VAULT_NEO_NAMESPACE=omos-sandboxes) always sends Host: localhost:9010", async () => {
  assert.equal(defaultHostHeaderForUrl("http://neo:9010/mcp"), "localhost:9010");
  assert.equal(defaultHostHeaderForUrl("http://neo-alice:9010/mcp"), "localhost:9010");
  assert.equal(
    defaultHostHeaderForUrl("http://neo-alice.omos-sandboxes.svc.cluster.local:9010/mcp"),
    "localhost:9010",
  );
  assert.equal(
    defaultHostHeaderForUrl("http://neo-company-ops.custom-ns.svc.cluster.local:9010/mcp"),
    "localhost:9010",
  );
  assert.equal(defaultHostHeaderForUrl("http://other-service.default.svc.cluster.local:9010/mcp"), "other-service.default.svc.cluster.local:9010");

  const seenCalls = [];
  const mockFetch = async (url, init = {}) => {
    const parsedBody = JSON.parse(init.body);
    const hostHeader = init.headers.Host || init.headers.host;
    seenCalls.push({ url: String(url), host: hostHeader, method: parsedBody.method });

    // Simulate BrowserOS Neo's strict loopback Host DNS-rebinding guard (403 on non-localhost Host)
    if (hostHeader !== "localhost:9010") {
      return new Response("Forbidden", { status: 403 });
    }

    if (parsedBody.method === "initialize") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: parsedBody.id, result: { protocolVersion: "2025-03-26" } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "neo-fqdn-sess" } },
      );
    }
    if (parsedBody.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (parsedBody.method === "tools/call" && parsedBody.params?.name === "credentials") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsedBody.id,
          result: {
            structuredContent: {
              action: "fill",
              status: "filled",
              filledFields: ["username", "password"],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 400 });
  };

  const neo = createNeoAutofill({
    mcpUrl: "http://neo.omos-sandboxes.svc.cluster.local:9010/mcp",
    neoNamespace: "omos-sandboxes",
    fetchImpl: mockFetch,
  });
  assert.equal(neo.hostHeader, "localhost:9010");

  const outcome = await neo.fillLogin({
    page: 5,
    username: "alice@example.com",
    password: "CrossNsPassword!2026",
    neoServiceName: "neo-alice",
  });
  assert.equal(outcome.status, "filled");
  assert.deepEqual(outcome.filledFields, ["username", "password"]);
  assert.equal(seenCalls.length, 3);
  for (const call of seenCalls) {
    assert.equal(call.url, "http://neo-alice.omos-sandboxes.svc.cluster.local:9010/mcp");
    assert.equal(call.host, "localhost:9010");
  }
});
