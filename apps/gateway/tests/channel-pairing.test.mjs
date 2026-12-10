import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ActorMintService } from "../src/gateway/actor-mint.mjs";
import { SessionService } from "../src/gateway/session-service.mjs";
import { createGatewayAuth } from "../src/gateway/auth.mjs";
import {
  createGatewayHandler,
  resolveCompanyChannelsConfig,
} from "../src/gateway/routes.mjs";
import { createApplication } from "../src/application.mjs";

const AMBIGUOUS_RE = /[01IO]/;
const CROCKFORD_NO_AMBIGUOUS_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;

function makeTempDir(prefix = "omos-channel-pairing-") {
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

class FakeNativeClient extends EventEmitter {
  offline = false;
  async request(method, params) {
    if (method === "initialize") return { capabilities: [] };
    if (method === "snapshot" && params?.action === "status") {
      return { model: "test-model", provider: "test" };
    }
    if (method === "snapshot" && params?.action === "models") {
      return { models: [{ id: "test-model", source: "test" }] };
    }
    if (method === "snapshot" && params?.action === "sessions") {
      return { sessions: [] };
    }
    if (method === "snapshot" && params?.action === "fossil.status") {
      return { trunk_revision: "0".repeat(40), tasks: [], files: [] };
    }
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

test("ActorMintService channel pairing: Telegram & WhatsApp codes, deep links, normalization, persistence, single-use replay, expiry, and >24h auto-pruning", async () => {
  const dir = makeTempDir();
  let clock = 1_760_000_000_000;
  try {
    const mint = new ActorMintService({
      stateDir: dir,
      now: () => clock,
    });
    await mint.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });

    // Reject unknown channel with 400
    assert.throws(
      () => mint.createChannelPairCode("alex-chen", { channel: "discord" }),
      (err) => err.status === 400 && err.code === "InvalidChannel",
    );

    // 1. Telegram pairing code + deep link formatting (strips leading @)
    const tgPair = mint.createChannelPairCode("alex-chen", {
      channel: "telegram",
      ttlSeconds: 600,
      telegramBotUsername: "@AcmeWorkBot",
    });
    assert.match(tgPair.code, CROCKFORD_NO_AMBIGUOUS_RE);
    assert.equal(AMBIGUOUS_RE.test(tgPair.code), false);
    assert.equal(tgPair.channel, "telegram");
    assert.equal(tgPair.actorId, "alex-chen");
    assert.equal(tgPair.actorName, "Alex Chen");
    assert.equal(tgPair.ttlSeconds, 600);
    assert.equal(
      tgPair.deepLink,
      `https://t.me/AcmeWorkBot?start=pair_${tgPair.code}`,
    );
    assert.equal(tgPair.fallbackCommand, `/pair ${tgPair.code}`);

    // Verify channel-pair-codes.json persisted with mode 0600
    const pairFile = path.join(dir, "channel-pair-codes.json");
    assert.ok(fs.existsSync(pairFile));
    assert.equal(fs.statSync(pairFile).mode & 0o777, 0o600);

    // 2. WhatsApp pairing code + deep link formatting (digits only + encoded PAIR command)
    const waPair = mint.createChannelPairCode("alex-chen", {
      channel: "whatsapp",
      ttlSeconds: 600,
      whatsappNumber: "+44 7700 900-123",
    });
    assert.match(waPair.code, CROCKFORD_NO_AMBIGUOUS_RE);
    assert.equal(
      waPair.deepLink,
      `https://wa.me/447700900123?text=${encodeURIComponent(`PAIR ${waPair.code}`)}`,
    );
    assert.equal(waPair.fallbackCommand, `PAIR ${waPair.code}`);

    // 3. Slack pairing code has null deepLink
    const slackPair = mint.createChannelPairCode("alex-chen", {
      channel: "slack",
    });
    assert.equal(slackPair.deepLink, null);
    assert.equal(slackPair.fallbackCommand, `PAIR ${slackPair.code}`);

    // Channel mismatch on redeem is rejected with 400
    assert.throws(
      () =>
        mint.redeemChannelPairCode({
          code: tgPair.code,
          channel: "whatsapp",
          externalId: "447700900111",
        }),
      (err) => err.status === 400 && err.code === "PairCodeChannelMismatch",
    );

    // Redeem Telegram code using lowercase + `pair_` prefix
    const tgRedeemed = mint.redeemChannelPairCode({
      code: `  pair_${tgPair.code.toLowerCase()}  `,
      channel: "telegram",
      externalId: "5647393301",
      displayName: "@alexchen",
    });
    assert.equal(tgRedeemed.ok, true);
    assert.equal(tgRedeemed.actor.actorId, "alex-chen");
    assert.equal(tgRedeemed.actor.channels.telegramId, "5647393301");
    assert.equal(tgRedeemed.binding.channel, "telegram");
    assert.equal(tgRedeemed.binding.externalId, "5647393301");
    assert.equal(tgRedeemed.binding.displayName, "@alexchen");
    assert.ok(tgRedeemed.binding.boundAt);

    // Immediately resolvable via findActorByChannel
    const foundTg = mint.findActorByChannel("telegram", "5647393301");
    assert.equal(foundTg?.actorId, "alex-chen");

    // Single-use replay rejected with 410 PairCodeAlreadyUsed
    assert.throws(
      () =>
        mint.redeemChannelPairCode({
          code: tgPair.code,
          channel: "telegram",
          externalId: "5647393301",
        }),
      (err) => err.status === 410 && err.code === "PairCodeAlreadyUsed",
    );

    // Restart ActorMintService -> pending WA code & consumed TG code & bindings survive!
    const restarted = new ActorMintService({
      stateDir: dir,
      now: () => clock,
    });
    assert.equal(
      restarted.findActorByChannel("telegram", "5647393301")?.actorId,
      "alex-chen",
    );
    assert.throws(
      () =>
        restarted.redeemChannelPairCode({
          code: tgPair.code,
          channel: "telegram",
          externalId: "5647393301",
        }),
      (err) => err.status === 410 && err.code === "PairCodeAlreadyUsed",
    );

    // Redeem WhatsApp code with `PAIR-` prefix after restart
    const waRedeemed = restarted.redeemChannelPairCode({
      code: `PAIR-${waPair.code.toLowerCase()}`,
      channel: "whatsapp",
      externalId: "447700900555",
      displayName: "Steve Mobile",
    });
    assert.equal(waRedeemed.ok, true);
    assert.equal(waRedeemed.binding.channel, "whatsapp");
    assert.equal(waRedeemed.binding.externalId, "447700900555");
    assert.equal(
      restarted.findActorByChannel("whatsapp", "447700900555")?.actorId,
      "alex-chen",
    );

    // listActorChannels returns both Telegram & WhatsApp
    const bindings = restarted.listActorChannels("alex-chen");
    assert.equal(bindings.length, 2);
    assert.ok(
      bindings.some(
        (b) => b.channel === "telegram" && b.externalId === "5647393301",
      ),
    );
    assert.ok(
      bindings.some(
        (b) => b.channel === "whatsapp" && b.externalId === "447700900555",
      ),
    );

    // Expiry check: advance clock past 600s -> unused Slack code is rejected with 410 PairCodeExpired
    clock += 601_000;
    assert.throws(
      () =>
        restarted.redeemChannelPairCode({
          code: `PAIR ${slackPair.code}`,
          channel: "slack",
          externalId: "U12345",
        }),
      (err) => err.status === 410 && err.code === "PairCodeExpired",
    );

    // Auto-pruning: advance >24h past expiry and write a fresh code -> old expired codes pruned from disk
    clock += 25 * 3_600_000;
    const fresh = restarted.createChannelPairCode("alex-chen", {
      channel: "telegram",
    });
    const persisted = JSON.parse(fs.readFileSync(pairFile, "utf8"));
    assert.equal(Boolean(persisted.codes[tgPair.code]), false);
    assert.equal(Boolean(persisted.codes[waPair.code]), false);
    assert.equal(Boolean(persisted.codes[slackPair.code]), false);
    assert.equal(Boolean(persisted.codes[fresh.code]), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cross-actor channel hijacking is blocked with 409 ChannelAlreadyBound until owner disconnects", async () => {
  const dir = makeTempDir();
  try {
    const mint = new ActorMintService({ stateDir: dir });
    await mint.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });
    await mint.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });

    // Steve pairs Telegram 999888
    const steveCode = mint.createChannelPairCode("alex-chen", {
      channel: "telegram",
    });
    mint.redeemChannelPairCode({
      code: steveCode.code,
      channel: "telegram",
      externalId: "999888",
      displayName: "@steve",
    });

    // Isabel generates her own code and tries to hijack Steve's Telegram 999888 -> 409 ChannelAlreadyBound
    const isabelCode = mint.createChannelPairCode("isabel", {
      channel: "telegram",
    });
    assert.throws(
      () =>
        mint.redeemChannelPairCode({
          code: isabelCode.code,
          channel: "telegram",
          externalId: "999888",
          displayName: "@hijacker",
        }),
      (err) =>
        err.status === 409 &&
        err.code === "ChannelAlreadyBound" &&
        err.message.includes("already paired to another active workspace"),
    );

    // Ownership still belongs to Steve
    assert.equal(
      mint.findActorByChannel("telegram", "999888")?.actorId,
      "alex-chen",
    );

    // Steve disconnects his Telegram binding -> Isabel can now legitimately pair 999888 with her unused code!
    const unbound = mint.unbindActorChannel("alex-chen", {
      channel: "telegram",
      externalId: "999888",
    });
    assert.equal(unbound.ok, true);
    assert.deepEqual(unbound.bindings, []);
    assert.equal(mint.findActorByChannel("telegram", "999888"), null);

    const isabelRedeemed = mint.redeemChannelPairCode({
      code: isabelCode.code,
      channel: "telegram",
      externalId: "999888",
      displayName: "@isabel",
    });
    assert.equal(isabelRedeemed.ok, true);
    assert.equal(
      mint.findActorByChannel("telegram", "999888")?.actorId,
      "isabel",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Revoked/offboarded actor cannot create or redeem pairing codes and findActorByChannel stops matching", async () => {
  const dir = makeTempDir();
  try {
    const mint = new ActorMintService({ stateDir: dir });
    await mint.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });

    // Pair Telegram while active, plus mint a pending WhatsApp code
    const tgCode = mint.createChannelPairCode("isabel", {
      channel: "telegram",
    });
    mint.redeemChannelPairCode({
      code: tgCode.code,
      channel: "telegram",
      externalId: "777666",
      displayName: "@isabel",
    });
    const pendingWaCode = mint.createChannelPairCode("isabel", {
      channel: "whatsapp",
    });
    assert.equal(
      mint.findActorByChannel("telegram", "777666")?.actorId,
      "isabel",
    );

    // Offboard / revoke Isabel
    await mint.revokeActor("isabel", { reason: "offboarded" });

    // Active channel lookup immediately returns null (revoked lookup still sees historical record)
    assert.equal(mint.findActorByChannel("telegram", "777666"), null);
    const revokedMatch = mint.findActorByChannel("telegram", "777666", {
      includeRevoked: true,
    });
    assert.equal(revokedMatch?.actorId, "isabel");
    assert.equal(revokedMatch?.status, "revoked");
    assert.deepEqual(mint.listActorChannels("isabel"), []);

    // Unredeemed code for revoked actor is rejected with 409 ActorRevoked
    assert.throws(
      () =>
        mint.redeemChannelPairCode({
          code: pendingWaCode.code,
          channel: "whatsapp",
          externalId: "447700900777",
        }),
      (err) => err.status === 409 && err.code === "ActorRevoked",
    );

    // Creating a new pair code for a revoked actor is rejected with 409 ActorRevoked
    assert.throws(
      () => mint.createChannelPairCode("isabel", { channel: "telegram" }),
      (err) => err.status === 409 && err.code === "ActorRevoked",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP gateway routes: POST /api/host/channels/pair/redeem, GET /api/host/channels/config, and GET /api/host/actors/by-channel/:channel/:externalId", async () => {
  const dir = makeTempDir();
  const customEnv = {
    ...process.env,
    TELEGRAM_BOT_USERNAME: "@OmosFleetBot",
    WHATSAPP_BUSINESS_NUMBER: "+447700900888",
    SLACK_WORKSPACE_NAME: "acme-corp",
  };
  const actors = new ActorMintService({ stateDir: dir, env: customEnv });
  const auth = createGatewayAuth({ token: "adapter-secret-token" });
  const native = new FakeNativeClient();
  const sessions = new SessionService(native, {
    env: { ...customEnv, OMOS_SESSION_TITLES_PATH: path.join(dir, "titles.json") },
  });
  const handle = createGatewayHandler({
    sessions,
    background: null,
    auth,
    actors,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const handled = await handle(req, res, url);
    if (!handled) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const bearerHeaders = {
    authorization: "Bearer adapter-secret-token",
    "content-type": "application/json",
  };

  try {
    await actors.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });
    await actors.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });

    // Unauthenticated call returns 401
    const unauthConfig = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/channels/config",
    });
    assert.equal(unauthConfig.status, 401);

    // 1. GET /api/host/channels/config
    const configRes = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/channels/config",
      headers: bearerHeaders,
    });
    assert.equal(configRes.status, 200);
    const configBody = JSON.parse(configRes.text);
    assert.deepEqual(configBody.telegram, {
      configured: true,
      botUsername: "OmosFleetBot",
    });
    assert.deepEqual(configBody.whatsapp, {
      configured: true,
      number: "+447700900888",
      provider: "vonage",
    });
    assert.equal(configBody.slack.configured, true);

    // 2. POST /api/host/channels/pair/redeem (Telegram)
    const pair = actors.createChannelPairCode("alex-chen", {
      channel: "telegram",
      telegramBotUsername: configBody.telegram.botUsername,
    });
    const redeemRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/channels/pair/redeem",
      headers: bearerHeaders,
      body: JSON.stringify({
        code: `pair_${pair.code}`,
        channel: "telegram",
        externalId: "5511223344",
        displayName: "Alex Chen",
      }),
    });
    assert.equal(redeemRes.status, 200);
    const redeemBody = JSON.parse(redeemRes.text);
    assert.equal(redeemBody.ok, true);
    assert.equal(redeemBody.actor.actorId, "alex-chen");
    assert.equal(redeemBody.binding.channel, "telegram");
    assert.equal(redeemBody.binding.externalId, "5511223344");

    // Replay returns 410 with { ok: false, error, code }
    const replayRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/channels/pair/redeem",
      headers: bearerHeaders,
      body: JSON.stringify({
        code: pair.code,
        channel: "telegram",
        externalId: "5511223344",
      }),
    });
    assert.equal(replayRes.status, 410);
    const replayBody = JSON.parse(replayRes.text);
    assert.equal(replayBody.ok, false);
    assert.equal(replayBody.code, "PairCodeAlreadyUsed");

    // Hijack attempt returns 409 with { ok: false, error, code: "ChannelAlreadyBound" }
    const isabelPair = actors.createChannelPairCode("isabel", {
      channel: "telegram",
    });
    const hijackRes = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/channels/pair/redeem",
      headers: bearerHeaders,
      body: JSON.stringify({
        code: isabelPair.code,
        channel: "telegram",
        externalId: "5511223344",
      }),
    });
    assert.equal(hijackRes.status, 409);
    const hijackBody = JSON.parse(hijackRes.text);
    assert.equal(hijackBody.ok, false);
    assert.equal(hijackBody.code, "ChannelAlreadyBound");

    // 3. GET /api/host/actors/by-channel/telegram/5511223344 -> { found: true, actor }
    const lookupRes = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/host/actors/by-channel/telegram/5511223344",
      headers: bearerHeaders,
    });
    assert.equal(lookupRes.status, 200);
    const lookupBody = JSON.parse(lookupRes.text);
    assert.equal(lookupBody.found, true);
    assert.equal(lookupBody.active, true);
    assert.equal(lookupBody.status, "active");
    assert.equal(lookupBody.actor.actorId, "alex-chen");
    assert.equal(lookupBody.actor.status, "active");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Employee self-serve GET/POST/DELETE /api/channels is strictly scoped to x-omos-actor-id (Steve cannot touch Isabel's bindings) and handles owner fallback", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omos-app-channels-"));
  const native = new FakeNativeClient();
  const app = await createApplication({
    binary: "/nonexistent/fx",
    project: path.join(tmp, "project"),
    cacheRoot: path.join(tmp, "cache"),
    repoDir: path.join(tmp, "repos"),
    install: false,
    token: "app-gw-token",
    publicOrigin: "https://workspace.example.test",
    adminOrigin: "https://admin.example.test",
    env: {
      ...process.env,
      HOME: tmp,
      TELEGRAM_BOT_USERNAME: "@CompanyOmosBot",
      WHATSAPP_BUSINESS_NUMBER: "+447700900111",
      SLACK_WORKSPACE_NAME: "",
      OMOS_BROWSER_VIEWER_ORIGIN: "http://127.0.0.1:1",
    },
    createClient: () => native,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();

  try {
    // Bootstrap browser UI cookie + CSRF on workspace origin
    const shell = await rawHttpRequest(port, {
      path: "/",
      headers: {
        host: "workspace.example.test",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(shell.status, 200);
    const cookiePair = String(shell.headers["set-cookie"]?.[0] || "").split(
      ";",
    )[0];
    const csrf = JSON.parse(
      shell.text.match(/window\.__OMOS_HOST__=(\{.*?\});/)[1],
    ).csrf;

    const callBridge = (
      { method = "GET", url, body = null },
      extraHeaders = {},
    ) =>
      rawHttpRequest(port, {
        method: "POST",
        path: "/api/bridge",
        headers: {
          host: "workspace.example.test",
          origin: "https://workspace.example.test",
          cookie: cookiePair,
          "x-omos-csrf": csrf,
          "x-omos-client": "33333333-3333-4333-8333-333333333333",
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({
          method,
          url,
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        }),
      });

    // 1. Standalone owner fallback BEFORE any fleet actors exist -> clean fleetMode: false payload
    const standaloneRes = await callBridge({ url: "/api/channels" });
    assert.equal(standaloneRes.status, 200);
    const standaloneBody = JSON.parse(standaloneRes.text);
    assert.equal(standaloneBody.actorId, null);
    assert.equal(standaloneBody.fleetMode, false);
    assert.deepEqual(standaloneBody.bindings, []);
    assert.equal(standaloneBody.web.connected, true);
    assert.equal(standaloneBody.web.origin, "https://workspace.example.test");
    assert.equal(standaloneBody.companyChannels.telegram.configured, true);
    assert.equal(
      standaloneBody.companyChannels.telegram.botUsername,
      "CompanyOmosBot",
    );

    // Mint Steve, Isabel, and an active owner actor
    await app.gateway.actors.mintActor({
      actorId: "owner-boss",
      name: "Boss Owner",
      email: "boss@acme.test",
      role: "ceo",
      fleetRole: "owner",
    });
    await app.gateway.actors.mintActor({
      actorId: "alex-chen",
      name: "Alex Chen",
      email: "steve@acme.test",
      role: "sales_engineer",
      fleetRole: "member",
    });
    await app.gateway.actors.mintActor({
      actorId: "isabel",
      name: "Isabel Chen",
      email: "isabel@acme.test",
      role: "operations",
      fleetRole: "member",
    });

    const steveHeaders = {
      "x-omos-actor-id": "alex-chen",
      "x-omos-actor-name": "Alex Chen",
      "x-omos-actor-role": "member",
    };
    const isabelHeaders = {
      "x-omos-actor-id": "isabel",
      "x-omos-actor-name": "Isabel Chen",
      "x-omos-actor-role": "member",
    };

    // Unscoped owner session resolves to the active owner actor automatically
    const ownerChannelsRes = await callBridge({ url: "/api/channels" });
    assert.equal(ownerChannelsRes.status, 200);
    const ownerChannels = JSON.parse(ownerChannelsRes.text);
    assert.equal(ownerChannels.actorId, "owner-boss");
    assert.equal(ownerChannels.actorName, "Boss Owner");

    // 2. Isabel generates a Telegram pair code via POST /api/channels/pair -> 201
    const isabelPairRes = await callBridge(
      {
        method: "POST",
        url: "/api/channels/pair",
        body: { channel: "telegram" },
      },
      isabelHeaders,
    );
    assert.equal(isabelPairRes.status, 201);
    const isabelPair = JSON.parse(isabelPairRes.text);
    assert.equal(isabelPair.actorId, "isabel");
    assert.equal(
      isabelPair.deepLink,
      `https://t.me/CompanyOmosBot?start=pair_${isabelPair.code}`,
    );

    // Redeem Isabel's code via Bearer gateway adapter route
    const redeemIsabel = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/host/channels/pair/redeem",
      headers: {
        authorization: "Bearer app-gw-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        code: isabelPair.code,
        channel: "telegram",
        externalId: "222333444",
        displayName: "@isabel_c",
      }),
    });
    assert.equal(redeemIsabel.status, 200);

    // 3. Steve tries to spoof actorId: "isabel" in POST /api/channels/pair -> MUST ignore body actorId and pair for STEVE!
    const steveSpoofPairRes = await callBridge(
      {
        method: "POST",
        url: "/api/channels/pair",
        body: { channel: "whatsapp", actorId: "isabel" },
      },
      steveHeaders,
    );
    assert.equal(steveSpoofPairRes.status, 201);
    const steveSpoofPair = JSON.parse(steveSpoofPairRes.text);
    assert.equal(steveSpoofPair.actorId, "alex-chen");
    assert.ok(
      steveSpoofPair.deepLink.startsWith("https://wa.me/447700900111?text="),
    );

    // 4. Steve tries to disconnect Isabel's Telegram via DELETE /api/channels (both body & query spoof) -> MUST NOT touch Isabel!
    const steveSpoofDelete = await callBridge(
      {
        method: "DELETE",
        url: "/api/channels?channel=telegram&actorId=isabel&externalId=222333444",
        body: { channel: "telegram", actorId: "isabel", externalId: "222333444" },
      },
      steveHeaders,
    );
    assert.equal(steveSpoofDelete.status, 200);
    const steveSpoofDeleteBody = JSON.parse(steveSpoofDelete.text);
    assert.equal(steveSpoofDeleteBody.actorId, "alex-chen");

    // Isabel's Telegram binding is 100% intact!
    const isabelChannelsRes = await callBridge(
      { url: "/api/channels" },
      isabelHeaders,
    );
    assert.equal(isabelChannelsRes.status, 200);
    const isabelChannels = JSON.parse(isabelChannelsRes.text);
    assert.equal(isabelChannels.actorId, "isabel");
    assert.equal(isabelChannels.bindings.length, 1);
    assert.equal(isabelChannels.bindings[0].channel, "telegram");
    assert.equal(isabelChannels.bindings[0].externalId, "222333444");

    // Steve sees 0 bindings (never Isabel's!)
    const steveChannelsRes = await callBridge(
      { url: "/api/channels" },
      steveHeaders,
    );
    assert.equal(steveChannelsRes.status, 200);
    const steveChannels = JSON.parse(steveChannelsRes.text);
    assert.equal(steveChannels.actorId, "alex-chen");
    assert.deepEqual(steveChannels.bindings, []);

    // Isabel disconnects her OWN Telegram via DELETE /api/channels -> succeeds
    const isabelDelete = await callBridge(
      {
        method: "DELETE",
        url: "/api/channels",
        body: { channel: "telegram", externalId: "222333444" },
      },
      isabelHeaders,
    );
    assert.equal(isabelDelete.status, 200);
    assert.deepEqual(JSON.parse(isabelDelete.text).bindings, []);

    // Verify Isabel's GET /api/channels now shows empty bindings
    const isabelAfterDelete = JSON.parse(
      (await callBridge({ url: "/api/channels" }, isabelHeaders)).text,
    );
    assert.deepEqual(isabelAfterDelete.bindings, []);

    // Employee browser cannot poke /api/host/channels/pair/redeem on workspace origin (blocked with 403)
    const employeeHostPoke = await callBridge(
      {
        method: "POST",
        url: "/api/host/channels/pair/redeem",
        body: {
          code: steveSpoofPair.code,
          channel: "whatsapp",
          externalId: "447700900999",
        },
      },
      steveHeaders,
    );
    assert.equal(employeeHostPoke.status, 403);
  } finally {
    await app.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveCompanyChannelsConfig reads OMOS_TELEGRAM_BOT_USERNAME, OMOS_WHATSAPP_DISPLAY_NUMBER, and OMOS_WHATSAPP_PROVIDER with legacy fallbacks", () => {
  const newEnvConfig = resolveCompanyChannelsConfig({
    OMOS_TELEGRAM_BOT_USERNAME: "@acme_bot",
    OMOS_WHATSAPP_DISPLAY_NUMBER: "+44 7700 900222",
    OMOS_WHATSAPP_PROVIDER: "meta",
    TELEGRAM_BOT_USERNAME: "old_bot",
    WHATSAPP_BUSINESS_NUMBER: "+1000000000",
  });
  assert.deepEqual(newEnvConfig.telegram, {
    configured: true,
    botUsername: "acme_bot",
  });
  assert.deepEqual(newEnvConfig.whatsapp, {
    configured: true,
    number: "+44 7700 900222",
    provider: "meta",
  });

  const legacyEnvConfig = resolveCompanyChannelsConfig({
    TELEGRAM_BOT_USERNAME: "legacy_bot",
    VONAGE_WHATSAPP_NUMBER: "+447700900333",
  });
  assert.deepEqual(legacyEnvConfig.telegram, {
    configured: true,
    botUsername: "legacy_bot",
  });
  assert.deepEqual(legacyEnvConfig.whatsapp, {
    configured: true,
    number: "+447700900333",
    provider: "vonage",
  });
});
