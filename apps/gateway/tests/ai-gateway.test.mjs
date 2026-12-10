import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  createAiGateway,
  AI_GATEWAY_PROVIDERS,
  estimateUsageCost,
} from "../src/gateway/ai-gateway.mjs";

function makeTempDir(prefix = "omos-ai-gw-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startProxyServer(gateway) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await gateway.handleProxyRequest(req, res, url)) return;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

test("scoped actor proxy tokens: issue, verify via Bearer/x-api-key/?key=, tamper rejection, and instant 401 ActorRevoked on offboarding or stale grantEpoch", async () => {
  const dir = makeTempDir();
  try {
    const actorDirectory = new Map([
      [
        "alice.eng",
        {
          actorId: "alice.eng",
          role: "engineer",
          status: "active",
          grantEpoch: 1,
          spendQuotaUsd: 50,
          tokenBudget: 1_000_000,
        },
      ],
    ]);

    let upstreamCalls = 0;
    const gw = createAiGateway({
      stateDir: dir,
      env: { OPENAI_API_KEY: "sk-company-openai-secret" },
      verifyActor: (actorId, grantEpoch) => {
        const actor = actorDirectory.get(actorId);
        if (!actor || actor.status === "revoked") {
          return { valid: false, reason: "actor_revoked" };
        }
        if (actor.grantEpoch !== grantEpoch) {
          return { valid: false, reason: "grant_epoch_superseded" };
        }
        return { valid: true, actor };
      },
      upstreamFetch: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            model: "gpt-4o",
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const tokenV1 = gw.issueActorToken("alice.eng", { grantEpoch: 1 });
    assert.ok(tokenV1.startsWith("omos_llm."));
    const parts = tokenV1.split(".");
    assert.equal(parts.length, 3);

    const decodedPayload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    assert.equal(decodedPayload.actorId, "alice.eng");
    assert.equal(decodedPayload.grantEpoch, 1);
    assert.equal(decodedPayload.scope, "ai_gateway");
    assert.ok(typeof decodedPayload.issuedAt === "string");

    // Verify via Bearer header, x-api-key header, and ?key= query param
    const viaBearer = await gw.authenticateActorToken(`Bearer ${tokenV1}`);
    assert.equal(viaBearer.actorId, "alice.eng");
    assert.equal(viaBearer.grantEpoch, 1);
    assert.equal(viaBearer.role, "engineer");

    const viaAnthropicHeader = await gw.authenticateActorToken({
      headers: { "x-api-key": tokenV1 },
    });
    assert.equal(viaAnthropicHeader.actorId, "alice.eng");

    const viaGeminiQuery = await gw.authenticateActorToken(
      { headers: {} },
      new URL(`http://127.0.0.1/api/ai-gateway/google/models/gemini-2.5-pro:generateContent?key=${tokenV1}`),
    );
    assert.equal(viaGeminiQuery.actorId, "alice.eng");

    // Tampered payload or signature is rejected with 401 InvalidActorToken
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...decodedPayload, actorId: "admin.ceo" }),
      "utf8",
    ).toString("base64url");
    const tamperedToken = `omos_llm.${tamperedPayload}.${parts[2]}`;
    await assert.rejects(
      () => gw.authenticateActorToken(`Bearer ${tamperedToken}`),
      (err) => err.status === 401 && err.code === "InvalidActorToken",
    );

    const badSigToken = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -4)}AAAA`;
    await assert.rejects(
      () => gw.authenticateActorToken(`Bearer ${badSigToken}`),
      (err) => err.status === 401 && err.code === "InvalidActorToken",
    );

    // Day-2 role update bumps grantEpoch -> epoch 1 token immediately rejected!
    actorDirectory.get("alice.eng").grantEpoch = 2;
    await assert.rejects(
      () => gw.authenticateActorToken(`Bearer ${tokenV1}`),
      (err) => err.status === 401 && err.code === "ActorRevoked",
    );

    const tokenV2 = gw.issueActorToken("alice.eng", { grantEpoch: 2 });
    const v2Auth = await gw.authenticateActorToken(`Bearer ${tokenV2}`);
    assert.equal(v2Auth.grantEpoch, 2);

    // Offboarding revokes actor -> HTTP proxy immediately returns 401 ActorRevoked with zero upstream calls
    const server = await startProxyServer(gw);
    try {
      const okRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenV2}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(okRes.status, 200);
      assert.equal(upstreamCalls, 1);

      actorDirectory.get("alice.eng").status = "revoked";
      const revokedRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenV2}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(revokedRes.status, 401);
      const revokedBody = await revokedRes.json();
      assert.equal(revokedBody.code, "ActorRevoked");
      // Upstream was NOT called for revoked actor
      assert.equal(upstreamCalls, 1);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-provider proxy forwarding (OpenAI, Anthropic, Google Gemini, OpenRouter), SSE streaming, header stripping, and metadata-only audit log", async () => {
  const dir = makeTempDir();
  try {
    const upstreamRequests = [];
    const env = {
      OPENAI_API_KEY: "sk-company-openai-live-secret",
      ANTHROPIC_API_KEY: "sk-ant-company-live-secret",
      GEMINI_API_KEY: "test-gemini-fixture-token",
      OPENROUTER_API_KEY: "sk-or-company-live-secret",
    };

    const gw = createAiGateway({
      stateDir: dir,
      env,
      verifyActor: (actorId) => ({
        valid: true,
        actor: {
          actorId,
          role: "analyst",
          contractId: "contract-101",
          grantEpoch: 1,
        },
      }),
      upstreamFetch: async (url, init) => {
        const bodyText = init.body ? Buffer.from(init.body).toString("utf8") : "";
        upstreamRequests.push({
          url,
          method: init.method,
          headers: { ...init.headers },
          bodyText,
        });

        if (url.includes("api.openai.com")) {
          // Intentionally echo sensitive headers from upstream to prove gateway strips them!
          return new Response(
            JSON.stringify({
              id: "chatcmpl-openai",
              model: "gpt-4o",
              choices: [{ message: { role: "assistant", content: "Hello from OpenAI" } }],
              usage: { prompt_tokens: 1000, completion_tokens: 500 },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                authorization: "Bearer sk-company-openai-live-secret",
                "x-api-key": "should-never-reach-caller",
                "x-request-id": "req-openai-1",
              },
            },
          );
        }

        if (url.includes("api.anthropic.com")) {
          if (bodyText.includes('"stream":true')) {
            const sseBody = createSseStream([
              'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-5-sonnet-20241022","usage":{"input_tokens":800,"output_tokens":0}}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"Streamed hello"}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":400}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
            return new Response(sseBody, {
              status: 200,
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "x-api-key": "sk-ant-company-live-secret",
              },
            });
          }
          return new Response(
            JSON.stringify({
              id: "msg-anthropic",
              model: "claude-3-5-sonnet-20241022",
              content: [{ type: "text", text: "Hello from Claude" }],
              usage: { input_tokens: 2000, output_tokens: 1000 },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        if (url.includes("generativelanguage.googleapis.com")) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "Hello from Gemini" }] } }],
              usageMetadata: {
                promptTokenCount: 1500,
                candidatesTokenCount: 600,
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-goog-api-key": "test-gemini-fixture-token",
              },
            },
          );
        }

        if (url.includes("openrouter.ai")) {
          return new Response(
            JSON.stringify({
              id: "gen-or-1",
              model: "openai/gpt-4o-mini",
              usage: { prompt_tokens: 400, completion_tokens: 200 },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        return new Response("unexpected", { status: 500 });
      },
    });

    const token = gw.issueActorToken("bob.analyst", { grantEpoch: 1 });
    const server = await startProxyServer(gw);

    try {
      // 1. OpenAI forwarding
      const openaiRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-api-key": "spoofed-caller-key",
            "x-omos-contract-id": "contract-override-42",
          },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [{ role: "user", content: "TOP_SECRET_PROMPT_BODY_DO_NOT_LOG" }],
          }),
        },
      );
      assert.equal(openaiRes.status, 200);
      assert.equal(openaiRes.headers.get("authorization"), null);
      assert.equal(openaiRes.headers.get("x-api-key"), null);
      assert.equal(openaiRes.headers.get("x-request-id"), "req-openai-1");
      const openaiData = await openaiRes.json();
      assert.equal(openaiData.id, "chatcmpl-openai");

      assert.equal(
        upstreamRequests[0].url,
        "https://api.openai.com/v1/chat/completions",
      );
      assert.equal(
        upstreamRequests[0].headers.authorization,
        "Bearer sk-company-openai-live-secret",
      );
      assert.equal(upstreamRequests[0].headers["x-api-key"], undefined);
      assert.equal(upstreamRequests[0].headers["x-omos-contract-id"], undefined);
      assert.ok(!JSON.stringify(upstreamRequests[0].headers).includes(token));

      // 2. Anthropic forwarding (via x-api-key SDK auth)
      const anthRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/anthropic/messages`,
        {
          method: "POST",
          headers: {
            "x-api-key": token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "claude-3-5-sonnet-20241022",
            messages: [{ role: "user", content: "CONFIDENTIAL_ANTHROPIC_PROMPT" }],
          }),
        },
      );
      assert.equal(anthRes.status, 200);
      assert.equal(
        upstreamRequests[1].url,
        "https://api.anthropic.com/v1/messages",
      );
      assert.equal(
        upstreamRequests[1].headers["x-api-key"],
        "sk-ant-company-live-secret",
      );
      assert.equal(
        upstreamRequests[1].headers["anthropic-version"],
        "2023-06-01",
      );
      assert.equal(upstreamRequests[1].headers.authorization, undefined);

      // 3. Google Gemini forwarding (via ?key= query param, stripped upstream!)
      const geminiRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/google/models/gemini-2.5-pro:generateContent?key=${encodeURIComponent(token)}&alt=json`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: "PRIVATE_GEMINI_PROMPT" }] }],
          }),
        },
      );
      assert.equal(geminiRes.status, 200);
      assert.equal(geminiRes.headers.get("x-goog-api-key"), null);
      assert.equal(
        upstreamRequests[2].url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?alt=json",
      );
      assert.ok(!upstreamRequests[2].url.includes(token));
      assert.equal(
        upstreamRequests[2].headers["x-goog-api-key"],
        "test-gemini-fixture-token",
      );

      // 4. OpenRouter forwarding
      const orRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openrouter/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [] }),
        },
      );
      assert.equal(orRes.status, 200);
      assert.equal(
        upstreamRequests[3].url,
        "https://openrouter.ai/api/v1/chat/completions",
      );
      assert.equal(
        upstreamRequests[3].headers.authorization,
        "Bearer sk-or-company-live-secret",
      );

      // 5. SSE Streaming preserves text/event-stream and records streamed token usage
      const sseRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/anthropic/messages`,
        {
          method: "POST",
          headers: {
            "x-api-key": token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "claude-3-5-sonnet-20241022",
            stream: true,
            messages: [{ role: "user", content: "STREAM_PROMPT_DO_NOT_LOG" }],
          }),
        },
      );
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type"), /text\/event-stream/i);
      assert.equal(sseRes.headers.get("x-api-key"), null);
      const sseText = await sseRes.text();
      assert.ok(sseText.includes("Streamed hello"));
      assert.ok(sseText.includes("message_stop"));

      // 6. Path traversal blocked before upstream fetch
      const traversalRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openai/..%2F..%2Fadmin`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        },
      );
      assert.equal(traversalRes.status, 400);
      assert.equal((await traversalRes.json()).code, "InvalidPath");
      assert.equal(upstreamRequests.length, 5);

      // 7. Verify ai-usage.json on disk stores metadata ONLY (zero prompt bodies, zero secrets)
      const usageFilePath = path.join(dir, "ai-usage.json");
      assert.ok(fs.existsSync(usageFilePath));
      assert.equal(fs.statSync(usageFilePath).mode & 0o777, 0o600);
      const rawUsageDisk = fs.readFileSync(usageFilePath, "utf8");
      assert.ok(!rawUsageDisk.includes("TOP_SECRET_PROMPT_BODY_DO_NOT_LOG"));
      assert.ok(!rawUsageDisk.includes("CONFIDENTIAL_ANTHROPIC_PROMPT"));
      assert.ok(!rawUsageDisk.includes("PRIVATE_GEMINI_PROMPT"));
      assert.ok(!rawUsageDisk.includes("STREAM_PROMPT_DO_NOT_LOG"));
      assert.ok(!rawUsageDisk.includes("sk-company-openai-live-secret"));
      assert.ok(!rawUsageDisk.includes("sk-ant-company-live-secret"));
      assert.ok(!rawUsageDisk.includes("test-gemini-fixture-token"));

      const summary = gw.getUsageSummary({ actorId: "bob.analyst" });
      assert.equal(summary.requests, 5);
      // 1500 + 3000 + 2100 + 600 + 1200 = 8400 tokens
      assert.equal(summary.totalTokens, 8400);
      assert.equal(summary.recentAudit[0].model, "claude-3-5-sonnet-20241022");
      assert.equal(summary.recentAudit[0].promptTokens, 800);
      assert.equal(summary.recentAudit[0].completionTokens, 400);
      // Gemini model inferred cleanly from URL path
      const geminiAudit = summary.recentAudit.find((e) => e.provider === "google");
      assert.equal(geminiAudit.model, "gemini-2.5-pro");
      assert.equal(geminiAudit.promptTokens, 1500);
      assert.equal(geminiAudit.completionTokens, 600);
      // Contract ID header override captured in audit
      const openaiAudit = summary.recentAudit.find((e) => e.provider === "openai");
      assert.equal(openaiAudit.contractId, "contract-override-42");
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hard 429 QuotaExceeded enforcement (spendQuotaUsd & tokenBudget), monthly rollover, and ledger persistence across restart", async () => {
  const dir = makeTempDir();
  try {
    // Deterministic clock: 2026-11-15T12:00:00Z
    let clockMs = Date.parse("2026-11-15T12:00:00.000Z");
    let upstreamCount = 0;

    const actors = {
      "spend.limited": {
        actorId: "spend.limited",
        role: "contractor",
        grantEpoch: 1,
        spendQuotaUsd: 0.05,
        tokenBudget: null,
      },
      "token.limited": {
        actorId: "token.limited",
        role: "intern",
        grantEpoch: 1,
        spendQuotaUsd: null,
        tokenBudget: 1000,
      },
    };

    const makeGateway = () =>
      createAiGateway({
        stateDir: dir,
        env: { OPENAI_API_KEY: "sk-company-quota-test" },
        now: () => clockMs,
        verifyActor: (actorId) => {
          const actor = actors[actorId];
          return actor ? { valid: true, actor } : { valid: false };
        },
        upstreamFetch: async () => {
          upstreamCount += 1;
          // gpt-4o: $2.50/1M in + $10/1M out
          // 4000 in ($0.01) + 5000 out ($0.05) = $0.06 USD, 9000 tokens
          return new Response(
            JSON.stringify({
              id: `resp-${upstreamCount}`,
              model: "gpt-4o",
              usage: { prompt_tokens: 4000, completion_tokens: 5000 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

    const gw1 = makeGateway();
    assert.equal(estimateUsageCost("gpt-4o", 4000, 5000), 0.06);

    const spendToken = gw1.issueActorToken("spend.limited", { grantEpoch: 1 });
    const tokenBudgetToken = gw1.issueActorToken("token.limited", {
      grantEpoch: 1,
    });

    const server1 = await startProxyServer(gw1);
    try {
      // First call for spend.limited succeeds ($0.06 accrued >= $0.05 quota)
      const r1 = await fetch(
        `${server1.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${spendToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(r1.status, 200);
      assert.equal(upstreamCount, 1);

      // Second call blocked with 429 QuotaExceeded BEFORE calling upstream
      const r2 = await fetch(
        `${server1.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${spendToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(r2.status, 429);
      const qBody = await r2.json();
      assert.equal(qBody.code, "QuotaExceeded");
      assert.equal(qBody.actorId, "spend.limited");
      assert.equal(qBody.usedUsd, 0.06);
      assert.equal(qBody.spendQuotaUsd, 0.05);
      assert.equal(qBody.usedTokens, 9000);
      assert.equal(qBody.tokenBudget, null);
      assert.equal(upstreamCount, 1);

      // Token-budgeted actor: first call accrues 9000 tokens (>= 1000 budget)
      const t1 = await fetch(
        `${server1.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenBudgetToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(t1.status, 200);
      assert.equal(upstreamCount, 2);

      // Second call blocked by tokenBudget with 429 QuotaExceeded
      const t2 = await fetch(
        `${server1.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenBudgetToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(t2.status, 429);
      const tBody = await t2.json();
      assert.equal(tBody.code, "QuotaExceeded");
      assert.equal(tBody.usedTokens, 9000);
      assert.equal(tBody.tokenBudget, 1000);
      assert.equal(upstreamCount, 2);
    } finally {
      await server1.close();
    }

    // Simulate gateway restart from the same stateDir: monthly ledger persists!
    const gw2 = makeGateway();
    const server2 = await startProxyServer(gw2);
    try {
      const stillBlocked = await fetch(
        `${server2.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${spendToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(stillBlocked.status, 429);
      assert.equal((await stillBlocked.json()).usedUsd, 0.06);
      assert.equal(upstreamCount, 2);

      // Advance clock into next rolling month (2026-12-01) -> quota resets cleanly!
      clockMs = Date.parse("2026-12-01T00:05:00.000Z");
      const nextMonthRes = await fetch(
        `${server2.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${spendToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(nextMonthRes.status, 200);
      assert.equal(upstreamCount, 3);
    } finally {
      await server2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("encrypted per-actor BYOK key store (AES-256-GCM + AAD): zero plaintext exposure, precedence over company key, restart persistence, AAD tamper rejection, and fallback on delete", async () => {
  const dir = makeTempDir();
  try {
    const personalKey = "sk-personal-alice-byok-secret-987654";
    const companyKey = "sk-company-shared-openai-key-111111";
    const seenAuthHeaders = [];

    const makeGateway = ({ enforceQuotaOnByok = false } = {}) =>
      createAiGateway({
        stateDir: dir,
        env: { OPENAI_API_KEY: companyKey },
        enforceQuotaOnByok,
        verifyActor: (actorId) => ({
          valid: true,
          actor: {
            actorId,
            role: "staff",
            grantEpoch: 1,
            spendQuotaUsd: 0.01,
          },
        }),
        upstreamFetch: async (_url, init) => {
          seenAuthHeaders.push(init.headers.authorization);
          return new Response(
            JSON.stringify({
              id: "chatcmpl-byok",
              model: "gpt-4o",
              usage: { prompt_tokens: 2000, completion_tokens: 2000 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

    const gw1 = makeGateway();
    assert.deepEqual(
      [...AI_GATEWAY_PROVIDERS],
      ["anthropic", "openai", "google", "openrouter", "openai_compatible"],
    );

    // Invalid provider rejected
    assert.throws(
      () => gw1.setByokKey("alice", "unknown-llm", "sk-123"),
      (err) => err.status === 400 && err.code === "InvalidProvider",
    );

    // Store personal BYOK key
    const setRes = gw1.setByokKey("alice", "openai", personalKey);
    assert.equal(setRes.actorId, "alice");
    assert.equal(setRes.provider, "openai");
    assert.equal(setRes.configured, true);
    assert.ok(typeof setRes.updatedAt === "string");
    assert.ok(!JSON.stringify(setRes).includes(personalKey));

    // listByokStatus returns non-secret metadata ONLY
    const statusList = gw1.listByokStatus("alice");
    assert.equal(statusList.length, 1);
    assert.deepEqual(Object.keys(statusList[0]).sort(), [
      "configured",
      "provider",
      "updatedAt",
    ]);
    assert.equal(statusList[0].provider, "openai");
    assert.equal(statusList[0].configured, true);
    assert.ok(!JSON.stringify(statusList).includes(personalKey));

    // Disk persistence check: ciphertext only, strict 0600 permissions, zero plaintext
    const byokFile = path.join(dir, "ai-byok.json");
    const masterKeyFile = path.join(dir, "ai-gateway-master.key");
    assert.ok(fs.existsSync(byokFile));
    assert.ok(fs.existsSync(masterKeyFile));
    assert.equal(fs.statSync(byokFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(masterKeyFile).mode & 0o777, 0o600);

    const rawByokDisk = fs.readFileSync(byokFile, "utf8");
    assert.ok(!rawByokDisk.includes(personalKey));
    const parsedDisk = JSON.parse(rawByokDisk);
    assert.equal(parsedDisk.actors.alice.openai.alg, "aes-256-gcm");
    assert.ok(typeof parsedDisk.actors.alice.openai.iv === "string");
    assert.ok(typeof parsedDisk.actors.alice.openai.tag === "string");
    assert.ok(typeof parsedDisk.actors.alice.openai.ciphertext === "string");

    // Reload gateway from disk (restart) -> BYOK decrypts and takes precedence over company key
    const gw2 = makeGateway();
    const aliceToken = gw2.issueActorToken("alice", { grantEpoch: 1 });
    const server = await startProxyServer(gw2);
    try {
      // Call 1 & Call 2 both use personal BYOK key even though spend ($0.025) > company spendQuotaUsd ($0.01)
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(
          `${server.baseUrl}/api/ai-gateway/openai/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${aliceToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [] }),
          },
        );
        assert.equal(res.status, 200);
      }
      assert.equal(seenAuthHeaders[0], `Bearer ${personalKey}`);
      assert.equal(seenAuthHeaders[1], `Bearer ${personalKey}`);

      const audit = gw2.getUsageSummary({ actorId: "alice" });
      assert.equal(audit.requests, 2);
      assert.equal(audit.recentAudit[0].keySource, "byok");
      assert.equal(audit.byActor.alice.byokUsd, audit.totalUsd);
      assert.equal(audit.byActor.alice.companyUsd, 0);

      // Delete BYOK key -> falls back seamlessly to centralized company key
      const delRes = gw2.deleteByokKey("alice", "openai");
      assert.equal(delRes.deleted, true);
      assert.equal(delRes.configured, false);
      assert.deepEqual(gw2.listByokStatus("alice"), []);

      const fallbackRes = await fetch(
        `${server.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${aliceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(fallbackRes.status, 200);
      assert.equal(seenAuthHeaders[2], `Bearer ${companyKey}`);
      assert.equal(
        gw2.getUsageSummary({ actorId: "alice" }).recentAudit[0].keySource,
        "company",
      );
    } finally {
      await server.close();
    }

    // Verify AES-256-GCM AAD binding: copying Alice's ciphertext to Bob fails authentication!
    const gw3 = makeGateway();
    gw3.setByokKey("alice", "openai", personalKey);
    const diskForTamper = JSON.parse(fs.readFileSync(byokFile, "utf8"));
    diskForTamper.actors.bob = { openai: { ...diskForTamper.actors.alice.openai } };
    fs.writeFileSync(byokFile, JSON.stringify(diskForTamper, null, 2));

    const gwTampered = makeGateway();
    const bobToken = gwTampered.issueActorToken("bob", { grantEpoch: 1 });
    const tamperServer = await startProxyServer(gwTampered);
    try {
      const tamperRes = await fetch(
        `${tamperServer.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${bobToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(tamperRes.status, 500);
      assert.equal((await tamperRes.json()).code, "ByokDecryptionFailed");
    } finally {
      await tamperServer.close();
    }

    // Verify enforceQuotaOnByok=true enforces spendQuotaUsd even on BYOK calls
    const gwStrict = makeGateway({ enforceQuotaOnByok: true });
    const strictToken = gwStrict.issueActorToken("alice", { grantEpoch: 1 });
    const strictServer = await startProxyServer(gwStrict);
    try {
      const blockedByok = await fetch(
        `${strictServer.baseUrl}/api/ai-gateway/openai/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${strictToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        },
      );
      assert.equal(blockedByok.status, 429);
      assert.equal((await blockedByok.json()).code, "QuotaExceeded");
    } finally {
      await strictServer.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getUsageSummary() aggregates fleet totals, byActor, byProvider, recentAudit, and supports actorId + month filtering", async () => {
  const dir = makeTempDir();
  try {
    let clockMs = Date.parse("2026-10-20T10:00:00.000Z");

    const roles = {
      "alice.sales": "sales-rep",
      "bob.eng": "engineer",
    };

    const gw = createAiGateway({
      stateDir: dir,
      env: {
        OPENAI_API_KEY: "sk-company-openai",
        ANTHROPIC_API_KEY: "sk-company-anthropic",
      },
      now: () => clockMs,
      pricingMap: {
        "gpt-4o": { inputPerMillion: 2, outputPerMillion: 10 },
        "claude-sonnet-4": { inputPerMillion: 3, outputPerMillion: 15 },
      },
      verifyActor: (actorId) => ({
        valid: true,
        actor: { actorId, role: roles[actorId], grantEpoch: 1 },
      }),
      upstreamFetch: async (url) => {
        if (url.includes("anthropic")) {
          // 10,000 in ($0.03) + 2,000 out ($0.03) = $0.06, 12,000 tokens
          return new Response(
            JSON.stringify({
              model: "claude-sonnet-4",
              usage: { input_tokens: 10_000, output_tokens: 2_000 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // 5,000 in ($0.01) + 3,000 out ($0.03) = $0.04, 8,000 tokens
        return new Response(
          JSON.stringify({
            model: "gpt-4o",
            usage: { prompt_tokens: 5_000, completion_tokens: 3_000 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    gw.setByokKey("bob.eng", "anthropic", "sk-bob-personal-anthropic");

    const aliceToken = gw.issueActorToken("alice.sales", { grantEpoch: 1 });
    const bobToken = gw.issueActorToken("bob.eng", { grantEpoch: 1 });

    const server = await startProxyServer(gw);
    try {
      // October call by Alice (OpenAI, company key): $0.04, 8,000 tokens
      await fetch(`${server.baseUrl}/api/ai-gateway/openai/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-4o" }),
      });

      // November calls
      clockMs = Date.parse("2026-11-10T15:00:00.000Z");

      // Alice (OpenAI, company key): $0.04, 8,000 tokens
      await fetch(`${server.baseUrl}/api/ai-gateway/openai/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-4o" }),
      });

      // Bob (Anthropic, BYOK key): $0.06, 12,000 tokens
      clockMs += 1000;
      await fetch(`${server.baseUrl}/api/ai-gateway/anthropic/messages`, {
        method: "POST",
        headers: {
          "x-api-key": bobToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "claude-sonnet-4" }),
      });

      // Fleet-wide summary (all months)
      const fleet = gw.getUsageSummary();
      assert.equal(fleet.requests, 3);
      assert.equal(fleet.totalTokens, 28_000);
      assert.equal(fleet.totalUsd, 0.14);
      assert.equal(fleet.byActor["alice.sales"].requests, 2);
      assert.equal(fleet.byActor["alice.sales"].role, "sales-rep");
      assert.equal(fleet.byActor["alice.sales"].totalUsd, 0.08);
      assert.equal(fleet.byActor["alice.sales"].companyUsd, 0.08);
      assert.equal(fleet.byActor["alice.sales"].byokUsd, 0);
      assert.equal(fleet.byActor["bob.eng"].requests, 1);
      assert.equal(fleet.byActor["bob.eng"].role, "engineer");
      assert.equal(fleet.byActor["bob.eng"].totalUsd, 0.06);
      assert.equal(fleet.byActor["bob.eng"].byokUsd, 0.06);
      assert.equal(fleet.byActor["bob.eng"].companyUsd, 0);
      assert.equal(fleet.byProvider.openai.totalUsd, 0.08);
      assert.equal(fleet.byProvider.anthropic.totalUsd, 0.06);
      assert.equal(fleet.recentAudit.length, 3);
      assert.equal(fleet.recentAudit[0].actorId, "bob.eng");
      assert.equal(fleet.recentAudit[0].keySource, "byok");

      // Month-filtered summary (November only)
      const nov = gw.getUsageSummary({ month: "2026-11" });
      assert.equal(nov.month, "2026-11");
      assert.equal(nov.requests, 2);
      assert.equal(nov.totalTokens, 20_000);
      assert.equal(nov.totalUsd, 0.1);

      // Actor + month filtered summary
      const aliceNov = gw.getUsageSummary({
        actorId: "alice.sales",
        month: "2026-11",
      });
      assert.equal(aliceNov.actorId, "alice.sales");
      assert.equal(aliceNov.requests, 1);
      assert.equal(aliceNov.totalTokens, 8_000);
      assert.equal(aliceNov.totalUsd, 0.04);
      assert.deepEqual(Object.keys(aliceNov.byActor), ["alice.sales"]);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
