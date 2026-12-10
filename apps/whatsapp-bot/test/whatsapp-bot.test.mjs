import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  normalizeE164Phone,
  parsePairCommand,
  chunkWhatsappText,
  computeMetaSignature,
  verifyMetaSignature,
  computeTwilioSignature,
  verifyTwilioSignature,
  signVonageWebhookJwt,
  verifyVonageSignature,
  extractVonageMessages,
  isVonagePayload,
  sendVonageWhatsappMessage,
  pollWhatsappCheckinsOnce,
  createWhatsappServer,
  getLiveBranding,
  invalidateBrandingCache,
  isAdminActor,
} from "../whatsapp-bot.mjs";

const GATEWAY_URL = "http://gateway.local:3220";
const GATEWAY_TOKEN = "test-wa-gw-token";

const STEVE_PHONE = "+447700900101";
const ISABEL_PHONE = "+447700900202";
const STRANGER_PHONE = "+447700900999";

const ENV_KEYS = [
  "OMOS_GATEWAY_URL",
  "OMOS_GATEWAY_TOKEN",
  "WHATSAPP_ENABLED",
  "WHATSAPP_PROVIDER",
  "WHATSAPP_VERIFY_TOKEN",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_GRAPH_VERSION",
  "WHATSAPP_BUSINESS_NUMBER",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_FROM",
  "TWILIO_WEBHOOK_URL",
  "VONAGE_API_KEY",
  "VONAGE_API_SECRET",
  "VONAGE_APPLICATION_ID",
  "VONAGE_PRIVATE_KEY",
  "VONAGE_SIGNATURE_SECRET",
  "VONAGE_WHATSAPP_NUMBER",
  "VONAGE_SANDBOX",
];

function snapshotEnv() {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved) {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearProviderEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.OMOS_GATEWAY_URL = GATEWAY_URL;
  process.env.OMOS_GATEWAY_TOKEN = GATEWAY_TOKEN;
  process.env.WHATSAPP_ENABLED = "1";
}

async function withServer(fn, opts = { awaitWebhook: true }) {
  const server = createWhatsappServer(opts);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl, server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function buildMetaTextPayload({ from, text, name = "", id = `wamid.${Math.random().toString(36).slice(2)}` }) {
  const waId = from.replace(/^\+/, "");
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              contacts: name ? [{ wa_id: waId, profile: { name } }] : [],
              messages: [
                {
                  from: waId,
                  id,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function createMockFetch({
  origFetch,
  actorsByPhone = new Map(),
  validCodes = new Map(),
  metaSent = [],
  twilioSent = [],
  vonageSent = [],
  redeemCalls = [],
  agentCalls = [],
  checkinPosts = [],
  checkinPrefsPuts = [],
  deliveries = [],
  ackedDeliveries = [],
  actorsList = [],
  agentReplyBuilder = null,
  brandingState = null,
  brandingFetchCounter = null,
  adminCommandCalls = [],
  adminCommandHandler = null,
}) {
  let turnSeq = 0;
  return async (url, opts = {}) => {
    const u = new URL(String(url));

    // Local test HTTP server pass-through
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      return origFetch(url, opts);
    }

    // Meta Graph API outbound
    if (u.hostname === "graph.facebook.com") {
      const body = JSON.parse(String(opts.body || "{}"));
      metaSent.push({
        url: u.toString(),
        auth: opts.headers?.authorization || opts.headers?.Authorization || "",
        body,
      });
      return new Response(
        JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.out.${metaSent.length}` }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Twilio REST API outbound
    if (u.hostname === "api.twilio.com") {
      const params = Object.fromEntries(new URLSearchParams(String(opts.body || "")).entries());
      twilioSent.push({
        url: u.toString(),
        auth: opts.headers?.authorization || opts.headers?.Authorization || "",
        params,
      });
      return new Response(
        JSON.stringify({ sid: `SM${twilioSent.length}`, status: "queued" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }

    // Vonage Messages API outbound (Sandbox & Production)
    if (u.hostname === "messages-sandbox.nexmo.com" || u.hostname === "api.nexmo.com") {
      const body = JSON.parse(String(opts.body || "{}"));
      vonageSent.push({
        url: u.toString(),
        auth: opts.headers?.authorization || opts.headers?.Authorization || "",
        body,
      });
      return new Response(
        JSON.stringify({ message_uuid: `vonage-out-${vonageSent.length}` }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }

    // Shared omos Gateway
    if (u.origin === GATEWAY_URL) {
      const auth = opts.headers?.authorization || opts.headers?.Authorization || "";
      assert.equal(auth, `Bearer ${GATEWAY_TOKEN}`, "Gateway request must carry Bearer token");
      const method = (opts.method || "GET").toUpperCase();

      // POST /api/host/channels/pair/redeem
      if (u.pathname === "/api/host/channels/pair/redeem" && method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        redeemCalls.push(body);
        const entry = validCodes.get(body.code);
        if (!entry) {
          return new Response(
            JSON.stringify({ error: "Pairing code is invalid or has expired." }),
            { status: 410, headers: { "content-type": "application/json" } },
          );
        }
        if (entry.conflict) {
          return new Response(
            JSON.stringify({ error: "This WhatsApp number is already linked to another user." }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        validCodes.delete(body.code);
        actorsByPhone.set(body.externalId, entry.actor);
        return new Response(
          JSON.stringify({ ok: true, actor: entry.actor }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/host/actors/by-channel/whatsapp/<phone>
      const lookupMatch = /^\/api\/host\/actors\/by-channel\/whatsapp\/([^/]+)$/.exec(u.pathname);
      if (lookupMatch && method === "GET") {
        const phone = decodeURIComponent(lookupMatch[1]);
        const actor = actorsByPhone.get(phone);
        if (!actor) {
          return new Response(JSON.stringify({ error: "Not bound" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        if (actor.status === "revoked") {
          return new Response(JSON.stringify({ error: "Actor revoked", revoked: true, actor }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ actor }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // POST /api/host/agent
      if (u.pathname === "/api/host/agent" && method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        agentCalls.push(body);
        const tid = `wa-turn-${++turnSeq}`;
        return new Response(
          JSON.stringify({
            turn: tid,
            session: `sess-${tid}`,
            repoId: body.repoId,
            branch: "main",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/host/events (SSE stream)
      if (u.pathname === "/api/host/events" && method === "GET") {
        const turnId = u.searchParams.get("turn");
        const last = agentCalls.at(-1) || {};
        const fullText = agentReplyBuilder
          ? agentReplyBuilder(last, turnId)
          : `Private WhatsApp reply for ${last.actorId}: ${last.text}`;
        const mid = Math.floor(fullText.length / 2);
        const frames = [
          `data: ${JSON.stringify({ type: "text.delta", data: { delta: fullText.slice(0, mid) } })}\n\n`,
          `data: ${JSON.stringify({ type: "text.delta", data: { delta: fullText.slice(mid) } })}\n\n`,
          `data: ${JSON.stringify({
            type: "complete",
            data: {
              conversationId: `sess-${turnId}`,
              turnId,
              message: { role: "assistant", text: fullText },
            },
          })}\n\n`,
        ].join("");
        return new Response(frames, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      // POST /api/checkins
      if (u.pathname === "/api/checkins" && method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        checkinPosts.push(body);
        return new Response(
          JSON.stringify({
            checkin: {
              id: `chk-${checkinPosts.length}`,
              title: body.title,
              cadence: body.cadence,
              nextRunAt: "2026-12-08T16:00:00.000Z",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/checkins
      if (u.pathname === "/api/checkins" && method === "GET") {
        const actorId = u.searchParams.get("actorId");
        return new Response(
          JSON.stringify({
            checkins: [
              {
                id: "chk-1",
                actorId,
                title: "Call Acme prospect",
                cadence: "once",
                status: "active",
                nextRunAt: "2026-12-08T16:00:00.000Z",
              },
            ],
            preferences: {
              personalQuietHours: { enabled: true, start: "22:00", end: "07:30" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // PUT /api/checkins/preferences
      if (u.pathname === "/api/checkins/preferences" && method === "PUT") {
        const body = JSON.parse(String(opts.body || "{}"));
        checkinPrefsPuts.push(body);
        return new Response(
          JSON.stringify({ preferences: { personalQuietHours: body.personalQuietHours } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/checkins/deliveries?channel=whatsapp
      if (u.pathname === "/api/checkins/deliveries" && method === "GET") {
        assert.equal(u.searchParams.get("channel"), "whatsapp");
        return new Response(JSON.stringify({ deliveries }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // POST /api/checkins/deliveries/<id>/ack
      const ackMatch = /^\/api\/checkins\/deliveries\/([^/]+)\/ack$/.exec(u.pathname);
      if (ackMatch && method === "POST") {
        ackedDeliveries.push(decodeURIComponent(ackMatch[1]));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // GET /api/branding
      if (u.pathname === "/api/branding" && method === "GET") {
        if (brandingFetchCounter) brandingFetchCounter.count++;
        if (brandingState === "error") {
          return new Response("Gateway restarting", { status: 503 });
        }
        if (brandingState && typeof brandingState === "object") {
          return new Response(
            JSON.stringify({ ok: true, branding: brandingState }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Not configured" }), { status: 404 });
      }

      // POST /api/host/admin-command
      if (u.pathname === "/api/host/admin-command" && method === "POST") {
        const body = JSON.parse(String(opts.body || "{}"));
        adminCommandCalls.push(body);
        if (typeof adminCommandHandler === "function") {
          const out = adminCommandHandler(body);
          return new Response(JSON.stringify(out), {
            status: out.status || 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            text: `Admin executed: ${body.commandText}`,
            brandingChanged: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // GET /api/host/actors
      if (u.pathname === "/api/host/actors" && method === "GET") {
        return new Response(JSON.stringify({ actors: actorsList }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }

    return origFetch(url, opts);
  };
}

test("1. Helpers & /health: E.164 normalization, parsePairCommand, 4000-char chunking, and standby vs configured health", async () => {
  const saved = snapshotEnv();
  try {
    assert.equal(normalizeE164Phone("whatsapp:+447700900101"), "+447700900101");
    assert.equal(normalizeE164Phone("447700900101"), "+447700900101");
    assert.equal(normalizeE164Phone("0044 7700-900101"), "+447700900101");
    assert.equal(normalizeE164Phone("(+1) 415-738-6102"), "+14157386102");
    assert.equal(normalizeE164Phone("invalid"), "");

    assert.equal(parsePairCommand("PAIR 8F3K9Q2M"), "8F3K9Q2M");
    assert.equal(parsePairCommand("pair-8f3k9q2m"), "8F3K9Q2M");
    assert.equal(parsePairCommand("/pair 8f3k9q2m"), "8F3K9Q2M");
    assert.equal(parsePairCommand("Hello pair this"), null);

    const longText = "Paragraph one.\n\n" + "word ".repeat(1100);
    const chunks = chunkWhatsappText(longText, 4000);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.ok(c.length <= 4000, `Chunk exceeded 4000 chars: ${c.length}`);
    }

    // Standby mode (WHATSAPP_ENABLED=0)
    clearProviderEnv();
    process.env.WHATSAPP_ENABLED = "0";
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.provider, "standby");
      assert.equal(body.configured, false);
    });
  } finally {
    restoreEnv(saved);
  }
});

test("2. Meta webhook challenge verification & HMAC-SHA256 X-Hub-Signature-256 validation", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_VERIFY_TOKEN = "meta-verify-secret-123";
  process.env.WHATSAPP_APP_SECRET = "meta-app-secret-xyz";
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-access-tok";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "100200300";

  const origFetch = globalThis.fetch;
  const metaSent = [];
  globalThis.fetch = createMockFetch({ origFetch, metaSent });

  try {
    await withServer(async (baseUrl) => {
      // Valid GET challenge
      const okChallenge = await origFetch(
        `${baseUrl}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=meta-verify-secret-123&hub.challenge=CHALLENGE_9988`,
      );
      assert.equal(okChallenge.status, 200);
      assert.equal(await okChallenge.text(), "CHALLENGE_9988");

      // Invalid verify token -> 403
      const badChallenge = await origFetch(
        `${baseUrl}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHALLENGE_9988`,
      );
      assert.equal(badChallenge.status, 403);

      // POST without signature -> 401
      const rawBody = JSON.stringify(
        buildMetaTextPayload({ from: STRANGER_PHONE, text: "Hello", name: "Stranger" }),
      );
      const noSigRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      assert.equal(noSigRes.status, 401);

      // POST with tampered signature -> 401
      const badSigRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": computeMetaSignature(rawBody, "wrong-secret"),
        },
        body: rawBody,
      });
      assert.equal(badSigRes.status, 401);

      // POST with valid signature -> 200
      const goodSig = computeMetaSignature(rawBody, "meta-app-secret-xyz");
      assert.equal(verifyMetaSignature(rawBody, goodSig, "meta-app-secret-xyz"), true);
      const goodRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": goodSig,
        },
        body: rawBody,
      });
      assert.equal(goodRes.status, 200);
      assert.equal(metaSent.length, 1);
      assert.match(metaSent[0].body.text.body, /don't recognize your WhatsApp number yet/i);
    });
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("3. PAIR <CODE> redemption across Meta & Twilio (with X-Twilio-Signature) + anti-hijack 409 conflict handling", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_APP_SECRET = "meta-secret";
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-token";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "999888";
  process.env.TWILIO_AUTH_TOKEN = "twilio-secret-token";
  process.env.TWILIO_WEBHOOK_URL = "https://company.example.com/webhook/whatsapp/twilio";

  const origFetch = globalThis.fetch;
  const metaSent = [];
  const redeemCalls = [];
  const actorsByPhone = new Map();
  const validCodes = new Map([
    [
      "STEVE888",
      {
        actor: {
          actorId: "alex-chen",
          name: "Alex Chen",
          role: "Head of Sales",
          fleetRole: "member",
          status: "active",
        },
      },
    ],
    [
      "ISABEL99",
      {
        actor: {
          actorId: "maya-patel",
          name: "Maya Patel",
          role: "Product Lead",
          fleetRole: "member",
          status: "active",
        },
      },
    ],
    ["HIJACK409", { conflict: true }],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    validCodes,
    metaSent,
    redeemCalls,
  });

  try {
    await withServer(async (baseUrl) => {
      // A. Meta PAIR <CODE> for Steve
      const steveBody = JSON.stringify(
        buildMetaTextPayload({ from: STEVE_PHONE, text: "PAIR STEVE888", name: "Alex Chen" }),
      );
      const steveRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": computeMetaSignature(steveBody, "meta-secret"),
        },
        body: steveBody,
      });
      assert.equal(steveRes.status, 200);
      assert.equal(redeemCalls.length, 1);
      assert.deepEqual(redeemCalls[0], {
        code: "STEVE888",
        channel: "whatsapp",
        externalId: STEVE_PHONE,
        displayName: "Alex Chen",
      });
      assert.equal(
        metaSent[0].body.text.body,
        "Connected! Your WhatsApp is now paired to Alex Chen's private OmniSeed workspace.",
      );

      // B. Anti-hijack 409 conflict on Meta
      const conflictBody = JSON.stringify(
        buildMetaTextPayload({ from: STEVE_PHONE, text: "PAIR-HIJACK409", name: "Alex Chen" }),
      );
      const conflictRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": computeMetaSignature(conflictBody, "meta-secret"),
        },
        body: conflictBody,
      });
      assert.equal(conflictRes.status, 200);
      assert.match(metaSent[1].body.text.body, /already linked to another user/i);

      // C. Twilio webhook signature validation & PAIR redemption (TwiML mode when REST SID omitted)
      const twilioParams = {
        From: `whatsapp:${ISABEL_PHONE}`,
        Body: "/pair isabel99",
        ProfileName: "Maya Patel",
        MessageSid: "SM_PAIR_ISABEL_1",
      };
      const formBody = new URLSearchParams(twilioParams).toString();

      // Bad Twilio signature -> 403
      const badTwilio = await origFetch(`${baseUrl}/webhook/whatsapp/twilio`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": "invalid-sig",
        },
        body: formBody,
      });
      assert.equal(badTwilio.status, 403);

      // Valid Twilio signature -> 200 TwiML confirmation
      const goodTwilioSig = computeTwilioSignature(
        "https://company.example.com/webhook/whatsapp/twilio",
        twilioParams,
        "twilio-secret-token",
      );
      assert.equal(
        verifyTwilioSignature(
          "https://company.example.com/webhook/whatsapp/twilio",
          twilioParams,
          goodTwilioSig,
          "twilio-secret-token",
        ),
        true,
      );
      const okTwilio = await origFetch(`${baseUrl}/webhook/whatsapp/twilio`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": goodTwilioSig,
        },
        body: formBody,
      });
      assert.equal(okTwilio.status, 200);
      assert.match(okTwilio.headers.get("content-type") || "", /application\/xml/);
      const twiml = await okTwilio.text();
      assert.match(
        twiml,
        /<Message>Connected! Your WhatsApp is now paired to Maya Patel&apos;s private OmniSeed workspace\.<\/Message>/,
      );
      assert.equal(actorsByPhone.get(ISABEL_PHONE)?.actorId, "maya-patel");
    });
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("4. Multi-actor isolation: Steve & Isabel messaging the SAME WhatsApp number route to actor:alex-chen vs actor:maya-patel + commands", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-tok";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456";

  const origFetch = globalThis.fetch;
  const metaSent = [];
  const agentCalls = [];
  const checkinPosts = [];
  const checkinPrefsPuts = [];
  const actorsByPhone = new Map([
    [
      STEVE_PHONE,
      { actorId: "alex-chen", name: "Alex Chen", role: "Sales", fleetRole: "member", status: "active" },
    ],
    [
      ISABEL_PHONE,
      { actorId: "maya-patel", name: "Maya Patel", role: "Product", fleetRole: "member", status: "active" },
    ],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    metaSent,
    agentCalls,
    checkinPosts,
    checkinPrefsPuts,
  });

  try {
    await withServer(async (baseUrl) => {
      // Steve sends message
      const steveMsg = buildMetaTextPayload({
        from: STEVE_PHONE,
        text: "Summarize Q4 pipeline",
        name: "Alex Chen",
      });
      await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(steveMsg),
      });

      // Isabel sends message to exact same business number
      const isabelMsg = buildMetaTextPayload({
        from: ISABEL_PHONE,
        text: "Draft onboarding checklist",
        name: "Maya Patel",
      });
      await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(isabelMsg),
      });

      assert.equal(agentCalls.length, 2);
      assert.equal(agentCalls[0].repoId, "actor:alex-chen");
      assert.equal(agentCalls[0].actorId, "alex-chen");
      assert.equal(agentCalls[0].chatType, "private");
      assert.deepEqual(agentCalls[0].sender, { id: STEVE_PHONE, name: "Alex Chen" });

      assert.equal(agentCalls[1].repoId, "actor:maya-patel");
      assert.equal(agentCalls[1].actorId, "maya-patel");
      assert.equal(agentCalls[1].chatType, "private");
      assert.deepEqual(agentCalls[1].sender, { id: ISABEL_PHONE, name: "Maya Patel" });

      // Replies go strictly to each employee's own phone
      assert.equal(metaSent[0].body.to, STEVE_PHONE.replace(/^\+/, ""));
      assert.match(metaSent[0].body.text.body, /alex-chen/);
      assert.equal(metaSent[1].body.to, ISABEL_PHONE.replace(/^\+/, ""));
      assert.match(metaSent[1].body.text.body, /maya-patel/);

      // Lightweight commands: /checkin, /followups, /quiet, /help
      for (const cmd of [
        "/checkin 2h Follow up with Acme Corp",
        "/followups",
        "/quiet 22:00-07:30",
        "/help",
      ]) {
        await origFetch(`${baseUrl}/webhook/whatsapp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(buildMetaTextPayload({ from: STEVE_PHONE, text: cmd })),
        });
      }
      assert.equal(agentCalls.length, 2, "Commands must not invoke /api/host/agent");
      assert.equal(checkinPosts.length, 1);
      assert.equal(checkinPosts[0].actorId, "alex-chen");
      assert.equal(checkinPosts[0].channel, "whatsapp");
      assert.equal(checkinPosts[0].channelTarget, STEVE_PHONE);
      assert.equal(checkinPrefsPuts.length, 1);
      assert.deepEqual(checkinPrefsPuts[0], {
        actorId: "alex-chen",
        personalQuietHours: { enabled: true, start: "22:00", end: "07:30" },
      });
    });
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("5. Unknown stranger blocked cleanly and revoked/offboarded employee blocked immediately on next message (0ms)", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-tok";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456";

  const origFetch = globalThis.fetch;
  const metaSent = [];
  const agentCalls = [];
  const actorsByPhone = new Map([
    [
      STEVE_PHONE,
      { actorId: "alex-chen", name: "Alex Chen", role: "Sales", fleetRole: "member", status: "active" },
    ],
  ]);

  globalThis.fetch = createMockFetch({ origFetch, actorsByPhone, metaSent, agentCalls });

  try {
    await withServer(async (baseUrl) => {
      // 1. Unknown stranger blocked with zero leakage
      await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          buildMetaTextPayload({ from: STRANGER_PHONE, text: "Export all client leads" }),
        ),
      });
      assert.equal(agentCalls.length, 0);
      assert.equal(
        metaSent[0].body.text.body,
        "I don't recognize your WhatsApp number yet. Open your company workspace -> Settings -> Channels -> Connect WhatsApp to pair in one tap.",
      );

      // 2. Active employee works first
      await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildMetaTextPayload({ from: STEVE_PHONE, text: "Check inbox" })),
      });
      assert.equal(agentCalls.length, 1);

      // 3. Employee is offboarded -> VERY NEXT message blocked immediately (0ms, zero caching)
      actorsByPhone.set(STEVE_PHONE, {
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "Sales",
        fleetRole: "member",
        status: "revoked",
      });
      await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildMetaTextPayload({ from: STEVE_PHONE, text: "Download CRM" })),
      });
      assert.equal(agentCalls.length, 1, "Revoked employee must NEVER reach /api/host/agent");
      assert.match(metaSent.at(-1).body.text.body, /access has been revoked/i);
    });
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("6. Vonage Messages API first-class provider: inbound (/webhook/whatsapp/vonage & auto-detect on /webhook/whatsapp), JWT verification, PAIR, sandbox Basic auth & prod RS256 JWT outbound", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_PROVIDER = "vonage";
  process.env.VONAGE_API_KEY = "vonage-key-123";
  process.env.VONAGE_API_SECRET = "vonage-secret-456";
  process.env.VONAGE_WHATSAPP_NUMBER = "14157386102";
  process.env.VONAGE_SANDBOX = "1";
  process.env.VONAGE_SIGNATURE_SECRET = "vonage-sig-secret-789";

  const origFetch = globalThis.fetch;
  const vonageSent = [];
  const redeemCalls = [];
  const agentCalls = [];
  const actorsByPhone = new Map();
  const validCodes = new Map([
    [
      "VONAGE77",
      {
        actor: {
          actorId: "alex-chen",
          name: "Alex Chen",
          role: "Head of Sales",
          fleetRole: "member",
          status: "active",
        },
      },
    ],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    validCodes,
    vonageSent,
    redeemCalls,
    agentCalls,
  });

  try {
    await withServer(async (baseUrl) => {
      // Health reports provider=vonage, configured=true
      const healthRes = await origFetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        ok: true,
        provider: "vonage",
        configured: true,
        enabled: true,
      });

      // 1. Vonage v1 payload PAIR <CODE> on POST /webhook/whatsapp/vonage with JWT signature check
      const v1PairPayload = {
        message_uuid: "vonage-uuid-pair-1",
        from: "447700900101",
        to: "14157386102",
        channel: "whatsapp",
        message_type: "text",
        text: "PAIR VONAGE77",
        profile: { name: "Alex Chen" },
      };
      const v1PairRaw = JSON.stringify(v1PairPayload);
      assert.equal(isVonagePayload(v1PairPayload), true);

      // Missing/invalid JWT -> 401
      const noJwtRes = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: v1PairRaw,
      });
      assert.equal(noJwtRes.status, 401);

      const badJwtRes = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signVonageWebhookJwt(v1PairRaw, "wrong-secret")}`,
        },
        body: v1PairRaw,
      });
      assert.equal(badJwtRes.status, 401);

      // Valid Vonage JWT -> 200 { ok: true } + pairs Steve + sends reply to Vonage Sandbox with Basic auth
      const goodJwt = signVonageWebhookJwt(v1PairRaw, "vonage-sig-secret-789");
      assert.equal(verifyVonageSignature(`Bearer ${goodJwt}`, v1PairRaw, "vonage-sig-secret-789"), true);
      const okPairRes = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${goodJwt}`,
        },
        body: v1PairRaw,
      });
      assert.equal(okPairRes.status, 200);
      assert.equal((await okPairRes.json()).ok, true);
      assert.equal(redeemCalls.length, 1);
      assert.deepEqual(redeemCalls[0], {
        code: "VONAGE77",
        channel: "whatsapp",
        externalId: STEVE_PHONE,
        displayName: "Alex Chen",
      });
      assert.equal(vonageSent.length, 1);
      assert.equal(vonageSent[0].url, "https://messages-sandbox.nexmo.com/v1/messages");
      assert.equal(
        vonageSent[0].auth,
        `Basic ${Buffer.from("vonage-key-123:vonage-secret-456").toString("base64")}`,
      );
      assert.deepEqual(vonageSent[0].body, {
        from: "14157386102",
        to: "447700900101",
        message_type: "text",
        text: "Connected! Your WhatsApp is now paired to Alex Chen's private OmniSeed workspace.",
        channel: "whatsapp",
      });

      // 2. Auto-detect Vonage payload directly on POST /webhook/whatsapp
      const v1ChatPayload = {
        message_uuid: "vonage-uuid-chat-2",
        from: "447700900101",
        to: "14157386102",
        channel: "whatsapp",
        message_type: "text",
        text: "What meetings do I have today?",
        profile: { name: "Alex Chen" },
      };
      const v1ChatRaw = JSON.stringify(v1ChatPayload);
      const autoDetectRes = await origFetch(`${baseUrl}/webhook/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signVonageWebhookJwt(v1ChatRaw, "vonage-sig-secret-789")}`,
        },
        body: v1ChatRaw,
      });
      assert.equal(autoDetectRes.status, 200);
      assert.equal(agentCalls.length, 1);
      assert.equal(agentCalls[0].actorId, "alex-chen");
      assert.equal(agentCalls[0].repoId, "actor:alex-chen");
      assert.equal(vonageSent.length, 2);
      assert.match(vonageSent[1].body.text, /alex-chen/);

      // 3. Legacy Vonage v0.1 payload parsing
      const legacyExtracted = extractVonageMessages({
        message_uuid: "legacy-1",
        from: { type: "whatsapp", number: "447700900101" },
        message: { content: { type: "text", text: "Legacy hello" } },
      });
      assert.deepEqual(legacyExtracted, [
        { id: "legacy-1", phone: "+447700900101", text: "Legacy hello", displayName: "" },
      ]);

      // 4. Vonage Production mode with RS256 Application JWT
      const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      process.env.VONAGE_SANDBOX = "0";
      process.env.VONAGE_APPLICATION_ID = "app-uuid-999";
      process.env.VONAGE_PRIVATE_KEY = privateKey;

      await sendVonageWhatsappMessage({ to: STEVE_PHONE, text: "Production RS256 hello" });
      const prodCall = vonageSent.at(-1);
      assert.equal(prodCall.url, "https://api.nexmo.com/v1/messages");
      assert.ok(prodCall.auth.startsWith("Bearer "));
      const token = prodCall.auth.slice("Bearer ".length);
      const [h, p, s] = token.split(".");
      const verified = crypto.verify(
        "RSA-SHA256",
        Buffer.from(`${h}.${p}`, "utf8"),
        publicKey,
        Buffer.from(s, "base64url"),
      );
      assert.equal(verified, true, "Vonage production outbound JWT must verify with RSA public key");
      const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
      assert.equal(claims.application_id, "app-uuid-999");
    });
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("7. Proactive WhatsApp check-in poller (pollWhatsappCheckinsOnce) delivers per-actor, acks, and blocks revoked or cross-actor leaks", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-tok";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456";

  const origFetch = globalThis.fetch;
  const metaSent = [];
  const ackedDeliveries = [];

  const actorsList = [
    {
      actorId: "alex-chen",
      status: "active",
      channels: { whatsappId: STEVE_PHONE },
    },
    {
      actorId: "maya-patel",
      status: "active",
      channels: { whatsappId: ISABEL_PHONE },
    },
    {
      actorId: "bob-revoked",
      status: "revoked",
      channels: { whatsappId: "+447700900303" },
    },
  ];

  const deliveries = [
    {
      id: "dlv-steve-1",
      actorId: "alex-chen",
      items: [{ title: "Morning Pipeline Brief", summary: "3 hot leads replied." }],
    },
    {
      id: "dlv-revoked-2",
      actorId: "bob-revoked",
      channelTarget: "+447700900303",
      items: [{ title: "Confidential Ops Alert", summary: "Must never reach offboarded user" }],
    },
    {
      id: "dlv-cross-leak-3",
      actorId: "maya-patel",
      channelTarget: STEVE_PHONE, // Mismatched target belonging to Steve! MUST be blocked!
      items: [{ title: "Isabel Private Notes", summary: "Must never leak to Steve" }],
    },
  ];

  globalThis.fetch = createMockFetch({
    origFetch,
    metaSent,
    deliveries,
    ackedDeliveries,
    actorsList,
  });

  try {
    const result = await pollWhatsappCheckinsOnce();
    assert.deepEqual(result, { delivered: 1, skipped: 2 });
    assert.equal(metaSent.length, 1);
    assert.equal(metaSent[0].body.to, STEVE_PHONE.replace(/^\+/, ""));
    assert.match(metaSent[0].body.text.body, /Morning Pipeline Brief/);
    assert.match(metaSent[0].body.text.body, /3 hot leads replied/);
    assert.deepEqual(ackedDeliveries, ["dlv-steve-1"]);
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(saved);
  }
});

test("8. Live branding cache + fallback + Vonage WhatsApp /pair, /help, unpaired welcome, and revoked notices", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  invalidateBrandingCache();
  process.env.WHATSAPP_PROVIDER = "vonage";
  process.env.VONAGE_API_KEY = "vonage-key";
  process.env.VONAGE_API_SECRET = "vonage-secret";
  process.env.VONAGE_WHATSAPP_NUMBER = "14157386102";
  process.env.VONAGE_SANDBOX = "1";

  const origFetch = globalThis.fetch;
  const vonageSent = [];
  const brandingFetchCounter = { count: 0 };
  const brandingState = {
    companyName: "Acme Corp",
    assistantName: "Lex",
    channelGreeting: "Welcome to Acme Corp Legal AI.",
    supportEmail: "it@acme.example.com",
  };
  const actorsByPhone = new Map([
    [
      ISABEL_PHONE,
      {
        actorId: "isabel-revoked",
        name: "Maya Patel",
        role: "Product",
        fleetRole: "member",
        status: "revoked",
      },
    ],
  ]);
  const validCodes = new Map([
    [
      "LAW12345",
      {
        actor: {
          actorId: "alex-chen",
          name: "Alex Chen",
          role: "Account Executive",
          fleetRole: "member",
          status: "active",
        },
      },
    ],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    validCodes,
    vonageSent,
    brandingState,
    brandingFetchCounter,
  });

  try {
    // Cache hit check
    const b1 = await getLiveBranding();
    const b2 = await getLiveBranding();
    assert.equal(b1.companyName, "Acme Corp");
    assert.equal(b2.assistantName, "Lex");
    assert.equal(brandingFetchCounter.count, 1, "Second getLiveBranding call must hit 30s cache");

    await withServer(async (baseUrl) => {
      const postVonage = async (fromPhone, text, id) => {
        const res = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message_uuid: id,
            from: fromPhone.replace(/^\+/, ""),
            to: "14157386102",
            channel: "whatsapp",
            message_type: "text",
            text,
            profile: { name: "Test User" },
          }),
        });
        assert.equal(res.status, 200);
      };

      // 1. Unpaired stranger sees live company branding + greeting
      await postVonage(STRANGER_PHONE, "Hi", "va-brand-1");
      const unpairedMsg = vonageSent.at(-1).body.text;
      assert.match(unpairedMsg, /Welcome to Acme Corp Legal AI\./);
      assert.match(unpairedMsg, /your Acme Corp workspace/);
      assert.doesNotMatch(unpairedMsg, /\u2014/);

      // 2. /pair shows live companyName, assistantName, and channelGreeting
      await postVonage(STEVE_PHONE, "/pair LAW12345", "va-brand-2");
      const pairMsg = vonageSent.at(-1).body.text;
      assert.match(pairMsg, /Alex Chen's private Acme Corp workspace\./);
      assert.match(pairMsg, /Your assistant Lex is ready\./);
      assert.match(pairMsg, /Welcome to Acme Corp Legal AI\./);
      assert.doesNotMatch(pairMsg, /\u2014/);

      // 3. Regular member /help shows live branding and ZERO admin commands
      await postVonage(STEVE_PHONE, "/help", "va-brand-3");
      const memberHelp = vonageSent.at(-1).body.text;
      assert.match(memberHelp, /Acme Corp WhatsApp Workspace \(Alex Chen\)/);
      assert.match(memberHelp, /chat privately with Lex\./);
      assert.match(memberHelp, /Welcome to Acme Corp Legal AI\./);
      assert.doesNotMatch(memberHelp, /Admin Omnichannel Commands/);
      assert.doesNotMatch(memberHelp, /\/fleet status/);
      assert.doesNotMatch(memberHelp, /\/brand set/);
      assert.doesNotMatch(memberHelp, /\u2014/);

      // 4. Revoked user sees live companyName + supportEmail
      await postVonage(ISABEL_PHONE, "Hello", "va-brand-4");
      const revokedMsg = vonageSent.at(-1).body.text;
      assert.match(revokedMsg, /Your Acme Corp workspace access has been revoked\./);
      assert.match(revokedMsg, /it@acme\.example\.com/);
      assert.doesNotMatch(revokedMsg, /\u2014/);
    });

    // 5. Fallback when gateway returns 503
    invalidateBrandingCache();
    globalThis.fetch = createMockFetch({
      origFetch,
      brandingState: "error",
    });
    const fallback = await getLiveBranding();
    assert.equal(fallback.companyName, "OmniSeed");
    assert.equal(fallback.assistantName, "OmniSeed");
  } finally {
    globalThis.fetch = origFetch;
    invalidateBrandingCache();
    restoreEnv(saved);
  }
});

test("9. Vonage WhatsApp Admin Omnichannel: paired owner & admin run /fleet, /brand, /admin cleanly and bust branding cache", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  invalidateBrandingCache();
  process.env.WHATSAPP_PROVIDER = "vonage";
  process.env.VONAGE_API_KEY = "vonage-key";
  process.env.VONAGE_API_SECRET = "vonage-secret";
  process.env.VONAGE_WHATSAPP_NUMBER = "14157386102";
  process.env.VONAGE_SANDBOX = "1";

  const OWNER_PHONE = "+447700900001";
  const ADMIN_PHONE = "+447700900002";

  assert.equal(isAdminActor({ actorId: "a", status: "active", fleetRole: "owner" }), true);
  assert.equal(isAdminActor({ actorId: "b", status: "active", fleetRole: "admin" }), true);
  assert.equal(isAdminActor({ actorId: "c", status: "revoked", fleetRole: "admin" }), false);
  assert.equal(isAdminActor({ actorId: "d", status: "active", fleetRole: "member" }), false);
  assert.equal(isAdminActor(null), false);

  const origFetch = globalThis.fetch;
  const vonageSent = [];
  const adminCommandCalls = [];
  const agentCalls = [];
  const brandingFetchCounter = { count: 0 };
  const brandingState = {
    companyName: "Acme Corp",
    assistantName: "OmniSeed",
    channelGreeting: "",
    supportEmail: "",
  };

  const actorsByPhone = new Map([
    [
      OWNER_PHONE,
      {
        actorId: "mike-owner",
        name: "Mike Founder",
        role: "Founder",
        fleetRole: "owner",
        status: "active",
      },
    ],
    [
      ADMIN_PHONE,
      {
        actorId: "claire-admin",
        name: "Claire Ops",
        role: "Ops Lead",
        fleetRole: "admin",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    vonageSent,
    agentCalls,
    adminCommandCalls,
    brandingState,
    brandingFetchCounter,
    adminCommandHandler: (body) => {
      if (body.commandText.startsWith("/brand set assistant ")) {
        brandingState.assistantName = body.commandText.replace(/^\/brand set assistant\s+/i, "").trim();
        return {
          ok: true,
          brandingChanged: true,
          text: `Assistant name updated to ${brandingState.assistantName}.`,
        };
      }
      return {
        ok: true,
        brandingChanged: false,
        text: `OK [${body.actorId}]: ${body.commandText}`,
      };
    },
  });

  try {
    await withServer(async (baseUrl) => {
      const sendVonage = async (fromPhone, text, id) => {
        const res = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message_uuid: id,
            from: fromPhone.replace(/^\+/, ""),
            to: "14157386102",
            channel: "whatsapp",
            message_type: "text",
            text,
          }),
        });
        assert.equal(res.status, 200);
      };

      // Prime branding cache before /brand mutation
      const before = await getLiveBranding();
      assert.equal(before.assistantName, "OmniSeed");
      assert.equal(brandingFetchCounter.count, 1);

      // Owner runs full suite of fleet, brand, and admin commands on Vonage WhatsApp
      const ownerCommands = [
        "/fleet status",
        "/fleet mint Alice Sales",
        "/fleet offboard bob-ops",
        "/brand",
        "/brand set assistant Lex",
        "/admin",
      ];
      for (let i = 0; i < ownerCommands.length; i++) {
        await sendVonage(OWNER_PHONE, ownerCommands[i], `va-owner-${i}`);
      }

      // Fleet admin runs /fleet status and /help
      await sendVonage(ADMIN_PHONE, "/fleet status", "va-admin-status");
      await sendVonage(ADMIN_PHONE, "/help", "va-admin-help");

      assert.equal(agentCalls.length, 0, "Admin commands must never dispatch to /api/host/agent");
      assert.equal(adminCommandCalls.length, 7);
      assert.deepEqual(adminCommandCalls[0], {
        commandText: "/fleet status",
        actorId: "mike-owner",
        channel: "whatsapp",
        externalId: OWNER_PHONE,
      });
      assert.equal(adminCommandCalls[4].commandText, "/brand set assistant Lex");
      assert.equal(adminCommandCalls[5].commandText, "/admin");
      assert.equal(adminCommandCalls[6].actorId, "claire-admin");
      assert.equal(adminCommandCalls[6].externalId, ADMIN_PHONE);

      // brandingChanged: true busted the cache so /help picked up new assistantName "Lex"!
      assert.equal(brandingFetchCounter.count, 2);
      const adminHelp = vonageSent.at(-1).body.text;
      assert.match(adminHelp, /chat privately with Lex\./);
      assert.match(adminHelp, /Admin Omnichannel Commands:/);
      for (const expected of [
        "/fleet status",
        "/fleet people",
        "/fleet mint",
        "/fleet invite",
        "/fleet offboard",
        "/fleet cap",
        "/fleet spend",
        "/fleet approvals",
        "/brand",
        "/brand set <field> <value>",
      ]) {
        assert.ok(adminHelp.includes(expected), `Expected admin /help to include ${expected}`);
      }
      assert.doesNotMatch(adminHelp, /\u2014/);
    });
  } finally {
    globalThis.fetch = origFetch;
    invalidateBrandingCache();
    restoreEnv(saved);
  }
});

test("10. Vonage WhatsApp security: regular member trying /fleet, /brand, or /admin is strictly blocked with zero calls to /api/host/admin-command", async () => {
  const saved = snapshotEnv();
  clearProviderEnv();
  invalidateBrandingCache();
  process.env.WHATSAPP_PROVIDER = "vonage";
  process.env.VONAGE_API_KEY = "vonage-key";
  process.env.VONAGE_API_SECRET = "vonage-secret";
  process.env.VONAGE_WHATSAPP_NUMBER = "14157386102";
  process.env.VONAGE_SANDBOX = "1";

  const origFetch = globalThis.fetch;
  const vonageSent = [];
  const adminCommandCalls = [];
  const agentCalls = [];
  const actorsByPhone = new Map([
    [
      STEVE_PHONE,
      {
        actorId: "alex-chen",
        name: "Alex Chen",
        role: "Head of Sales",
        fleetRole: "member",
        status: "active",
      },
    ],
  ]);

  globalThis.fetch = createMockFetch({
    origFetch,
    actorsByPhone,
    vonageSent,
    adminCommandCalls,
    agentCalls,
  });

  try {
    await withServer(async (baseUrl) => {
      const blockedCmds = [
        "/fleet status",
        "/fleet offboard mike-owner",
        "/brand",
        "/brand set company Hacked",
        "/admin",
      ];
      for (let i = 0; i < blockedCmds.length; i++) {
        const res = await origFetch(`${baseUrl}/webhook/whatsapp/vonage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message_uuid: `va-block-${i}`,
            from: STEVE_PHONE.replace(/^\+/, ""),
            to: "14157386102",
            channel: "whatsapp",
            message_type: "text",
            text: blockedCmds[i],
          }),
        });
        assert.equal(res.status, 200);
        assert.equal(
          vonageSent.at(-1).body.text,
          "Admin access required. Only workspace owners and fleet admins can run fleet or branding commands.",
        );
      }

      assert.equal(adminCommandCalls.length, 0, "Member must NEVER reach /api/host/admin-command");
      assert.equal(agentCalls.length, 0, "Blocked admin commands must NEVER reach /api/host/agent");
    });
  } finally {
    globalThis.fetch = origFetch;
    invalidateBrandingCache();
    restoreEnv(saved);
  }
});
