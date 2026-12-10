import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { hostDocument } from "./host-document.mjs";
import {
  createCompanyProjection,
  companyOperation,
  companyConversation,
} from "./company-projection.mjs";
import { sha } from "./compiler.mjs";
import { relayCompanyProjection } from "./company-events.mjs";
import { createCompanyInput } from "./company-input.mjs";
import { createCompanyActivity } from "./company-activity.mjs";

const send = (res, status, value) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(value));
};
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 1024 * 1024)
      throw Error("Company UI request exceeds limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}
const model = {
  id: "company-runtime",
  model: "company-runtime",
  provider: "company",
  label: "Company runtime",
  purpose: "chat",
  isDefault: true,
};
const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const buildLoginDocument = (companyName) => {
  const brand =
    typeof companyName === "string" && companyName.trim()
      ? companyName.trim()
      : "OmniSeed";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(brand)} sign in</title></head><body><main><h1>Sign in to your company workspace</h1><form><label>Access token <input name="token" type="password" required autocomplete="off"></label><button>Sign in</button></form><p role="status"></p></main><script src="/company-login.js"></script></body></html>`;
};
const loginScript = `document.querySelector('form').onsubmit=async event=>{event.preventDefault();const input=document.querySelector('input');const response=await fetch('/api/company/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:input.value})});input.value='';if(response.ok)location.replace('/');else document.querySelector('[role=status]').textContent='Sign-in failed. Check your access token and current company access.';};`;

// Same editable React projection and trusted browser shell as the personal UI.
// This server has signed user clients only: no owner bearer, CLI or agent process.
export function createCompanyApplication({
  bridge,
  origin,
  cacheRoot,
  env = process.env,
}) {
  if (bridge.origin !== origin)
    throw Error(
      "Company UI origin does not match its signed-session configuration",
    );
  const companyName =
    typeof env?.OMOS_COMPANY_NAME === "string" && env.OMOS_COMPANY_NAME.trim()
      ? env.OMOS_COMPANY_NAME.trim()
      : "OmniSeed";
  const loginDocument = buildLoginDocument(companyName);
  const publicOrigin = new URL(origin),
    renderers = new Map(),
    streams = new Set(),
    controllers = new Set(),
    subjects = new Map();
  let active = 0,
    closed = false;
  let builds = 0;
  const buildQueue = [];
  const inputs = createCompanyInput();
  const build = async (work) => {
    await new Promise((resolve, reject) => {
      if (closed) return reject(Error("Company UI stopped"));
      if (builds < 2) {
        builds++;
        resolve();
        return;
      }
      if (buildQueue.length >= 32)
        return reject(Error("Company UI compiler capacity reached"));
      const waiting = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject,
      };
      const timer = setTimeout(() => {
        const index = buildQueue.indexOf(waiting);
        if (index >= 0) {
          buildQueue.splice(index, 1);
          reject(Error("Company UI compiler queue timed out"));
        }
      }, 120000);
      waiting.cancel = () => {
        clearTimeout(timer);
        reject(Error("Company UI stopped"));
      };
      buildQueue.push(waiting);
    });
    try {
      if (closed) throw Error("Company UI stopped");
      return await work();
    } finally {
      const next = buildQueue.shift();
      if (next) next.resolve();
      else builds--;
    }
  };
  const renderingKey = (auth) =>
    sha(
      JSON.stringify([
        auth.principal,
        auth.permissions,
        auth.presentation?.client.identity,
        auth.presentation?.permissions,
      ]),
    );
  const rendering = async (auth) => {
    const key = renderingKey(auth);
    const id = auth.principal.id;
    const previous = renderers.get(id);
    if (previous?.key === key) return previous.pending;
    previous?.stop();
    if (renderers.size >= 64 && !previous)
      throw Error("Company UI capacity reached");
    let projection;
    const pending = (async () => {
      projection = createCompanyProjection({
        client: auth.presentation?.client ?? auth.client,
        allowPrivatePreviews:
          !auth.presentation ||
          auth.presentation.client.identity.grant ===
            auth.client.identity.grant,
        cacheRoot: path.join(cacheRoot, auth.principal.workspace, "objects"),
      });
      await build(() => projection.start());
      return projection;
    })();
    renderers.set(id, { key, pending, stop: () => projection?.stop() });
    try {
      return await pending;
    } catch (error) {
      projection?.stop();
      if (renderers.get(id)?.pending === pending) renderers.delete(id);
      throw error;
    }
  };
  const conversation = async (auth, view, signal) => {
    const recorded = await companyConversation(auth.client, view, signal);
    const messages = [recorded.original_request, ...recorded.amendments].map(
      (text, index) => ({
        id: `${view}-u-${index}`,
        role: "user",
        text,
        components: [],
      }),
    );
    if (recorded.candidate)
      messages.push({
        id: view + "-answer",
        role: "assistant",
        text: recorded.candidate,
        components: [],
      });
    return {
      conversation: {
        id: view,
        kind: "conversation",
        metadata: { turnCount: messages.length },
      },
      messages,
      modelId: model.id,
    };
  };
  async function chat(req, res, auth, view, signal, dispatch = false) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });
    streams.add(res);
    const emit = (type, data) => {
      if (!res.destroyed)
        res.write("data: " + JSON.stringify({ type, data }) + "\n\n");
    };
    emit("session", { conversationId: view });
    let previous = "";
    const activity = createCompanyActivity({
      client: auth.client,
      view,
      canControl: auth.permissions.actions.includes("execute_task"),
    });
    try {
      const saved = await conversation(auth, view, signal);
      renderers
        .get(auth.principal.id)
        ?.pending.then((projection) => projection.select(view))
        .catch(() => {});
      emit("snapshot", {
        conversationId: view,
        status: "running",
        messages: saved.messages,
        activeText: "",
        activeComponents: [],
        activeMessageId: view + "-answer",
        pendingRequests: [],
      });
      if (dispatch) {
        const state = await companyOperation(
          auth.client,
          { action: "status", view },
          signal,
        );
        if (!state.hosted_execution?.available) {
          emit("error", {
            message:
              "Your task is retained. Hosted execution requires a matching live company runtime and an explicit compute grant.",
            conversationId: view,
          });
          return;
        }
        await companyOperation(
          auth.client,
          { action: "execute_task", view, revision: state.revision },
          signal,
        );
      }
      const deadline = Date.now() + 240000;
      let recoveredInternalOperation = false;
      while (!res.destroyed && Date.now() < deadline) {
        const status = await companyOperation(
          auth.client,
          { action: "status", view },
          signal,
        );
        if (
          (status.pending_amendment || status.pending_verification) &&
          !recoveredInternalOperation &&
          auth.permissions.actions.includes("execute_task")
        ) {
          recoveredInternalOperation = true;
          await companyOperation(
            auth.client,
            { action: "reconcile", view, outcome: status.pending_operation },
            signal,
          );
          continue;
        }
        const caughtUp = await activity.poll(emit, signal);
        const label = status.publication
          ? "Verified and published"
          : status.hosted_execution?.job?.note ||
            status.job?.state ||
            status.hosted_execution?.job?.state ||
            status.state;
        const current = JSON.stringify([status.revision, status.state, label]);
        if (current !== previous) {
          emit("status", { label });
          previous = current;
        }
        if (!caughtUp) continue;
        if (status.publication) {
          const saved = await conversation(auth, view, signal);
          emit("complete", {
            conversationId: view,
            message: activity.message(
              saved.messages.findLast((message) => message.role === "assistant")
                ?.text ?? "",
            ),
          });
          return;
        }
        const worker = status.hosted_execution?.job;
        if (
          ["waiting", "failed", "cancelled", "exhausted"].includes(
            worker?.state,
          ) ||
          ["pending", "changes_required", "blocked", "failed"].includes(
            status.job?.state,
          )
        ) {
          const saved = await conversation(auth, view, signal);
          emit("snapshot", {
            conversationId: view,
            status: "waiting",
            messages: saved.messages,
            ...activity.snapshot(),
          });
          emit("error", {
            message:
              worker?.note ||
              status.job?.note ||
              "Work is retained and waiting for verification or further input.",
          });
          return;
        }
        await new Promise((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", aborted);
            resolve();
          };
          const aborted = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", aborted);
            reject(signal.reason);
          };
          const timer = setTimeout(done, caughtUp ? 1000 : 0);
          signal.addEventListener("abort", aborted, { once: true });
          if (signal.aborted) aborted();
        });
      }
    } finally {
      streams.delete(res);
      if (!res.destroyed) res.end();
    }
  }
  async function route(req, res, auth, url, signal) {
    const method = req.method,
      pathname = url.pathname;
    const call = (input) => companyOperation(auth.client, input, signal);
    if (method === "GET" && pathname === "/api/session")
      return send(res, 200, {
        userId: auth.principal.actor,
        organisationId: auth.principal.workspace,
        name: auth.principal.label,
        role: "member",
        demo: false,
        avatarUrl: null,
      });
    if (method === "GET" && pathname === "/api/conversations") {
      const page = await call({
        action: "status",
        entity: "omos_workspace_view",
        limit: 32,
      });
      return send(res, 200, {
        conversations: page.views.map((view) => ({
          id: view.view,
          kind: "conversation",
          title: view.objective,
          createdAt: new Date(view.created_at_ms).toISOString(),
          updatedAt: new Date(view.created_at_ms).toISOString(),
          metadata: {
            turnCount: 1,
            titleMode: "auto",
            task: view.task,
            state: view.state,
          },
        })),
        nextOffset: page.next_offset,
        revision: page.index_revision,
      });
    }
    if (
      method === "GET" &&
      /^\/api\/conversations\/[a-zA-Z0-9_-]+$/.test(pathname)
    )
      return send(
        res,
        200,
        await conversation(auth, pathname.split("/").pop(), signal),
      );
    if (method === "GET" && pathname === "/api/chat/models")
      return send(res, 200, { models: [model], defaultModelId: model.id });
    if (method === "GET" && pathname === "/api/context/classification")
      return send(res, 200, { enabled: false });
    if (method === "GET" && pathname === "/api/timezone")
      return send(res, 200, {
        timezone: "UTC",
        revision: 1,
        updatedAt: "",
        canEdit: false,
      });
    if (method === "GET" && pathname === "/api/chat")
      return chat(
        req,
        res,
        auth,
        url.searchParams.get("conversationId"),
        signal,
      );
    if (method === "POST" && pathname === "/api/chat/steer") {
      const input = await body(req);
      await inputs.amend(auth.client, input.conversationId, input.text, signal);
      return send(res, 200, { ok: true });
    }
    if (method === "POST" && pathname === "/api/chat/cancel") {
      const input = await body(req);
      await inputs.cancel(auth.client, input.conversationId, signal);
      return send(res, 200, { ok: true });
    }
    if (method === "POST" && pathname === "/api/chat/input")
      return send(res, 403, {
        error: "Use the protected agent request above the workspace interface.",
      });
    if (method === "POST" && pathname === "/api/chat") {
      const input = await body(req);
      if (
        typeof input.text !== "string" ||
        !input.text.trim() ||
        Buffer.byteLength(input.text) > 131072
      )
        return send(res, 400, {
          error: "Enter a message within the company request limit.",
        });
      if (input.attachmentIds?.length || input.images?.length)
        return send(res, 409, {
          error:
            "Store attachments through the scoped company content service before referencing them.",
        });
      if (input.conversationId) {
        await inputs.amend(
          auth.client,
          input.conversationId,
          input.text,
          signal,
        );
        return chat(req, res, auth, input.conversationId, signal);
      }
      const context = await auth.client.call("company_context", {});
      if (context.isError) throw Error("Company runtime unavailable");
      const boot = JSON.parse(context.content[0].text).company;
      const view = await call({
        action: "create_view",
        revision: boot.revision,
        objective: input.text,
      });
      renderers
        .get(auth.principal.id)
        ?.pending.then((projection) => projection.select(view.view))
        .catch(() => {});
      return chat(req, res, auth, view.view, signal, true);
    }
    return send(res, 409, {
      error:
        "This operation is not available through the current scoped company contract.",
    });
  }
  const server = http.createServer(async (req, res) => {
    if (closed || active >= 32)
      return send(res, 503, { error: "Company UI is busy" });
    const url = new URL(req.url, origin);
    if (
      req.headers.host !== publicOrigin.host ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return send(res, 403, { error: "Company origin denied" });
    active++;
    let subject;
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort(Error("Company browser detached"));
    const ended = () => {
      if (!res.writableEnded) abort();
    };
    req.once("aborted", abort);
    res.once("close", ended);
    try {
      if (await bridge.handle(req, res)) return;
      if (
        req.method === "GET" &&
        ["/login", "/company-login.js"].includes(url.pathname)
      ) {
        res.writeHead(200, {
          "content-type": url.pathname.endsWith(".js")
            ? "text/javascript"
            : "text/html",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'",
          "x-content-type-options": "nosniff",
        });
        res.end(url.pathname.endsWith(".js") ? loginScript : loginDocument);
        return;
      }
      const auth = await bridge.authorize(req, controller.signal);
      if ((subjects.get(auth.principal.id) ?? 0) >= 8)
        return send(res, 429, {
          error: "Company user request capacity reached",
        });
      subject = auth.principal.id;
      subjects.set(subject, (subjects.get(subject) ?? 0) + 1);
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
        const nonce = randomBytes(18).toString("base64"),
          source = await fs.readFile(
            new URL("./browser-host.js", import.meta.url),
            "utf8",
          );
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-src 'self' blob:; connect-src 'self' data: blob:; img-src 'self' https: data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
          "x-content-type-options": "nosniff",
        });
        res.end(
          hostDocument({
            nonce,
            csrf: auth.csrf,
            source,
            browserAvailable: false,
            branding: companyName !== "OmniSeed" ? { companyName } : null,
          }),
        );
        return;
      }
      if (url.pathname === "/api/host/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        });
        streams.add(res);
        const keepAlive = () => {
          if (!res.destroyed && !res.writableEnded)
            res.write(": heartbeat\n\n");
        };
        keepAlive();
        const heartbeat = setInterval(keepAlive, 10000);
        heartbeat.unref?.();
        let detach, subscribed, inputReader, inputView;
        const disconnected = () => {
          clearInterval(heartbeat);
          detach?.();
        };
        res.once("close", disconnected);
        try {
          for (
            let count = 0;
            count < 25 && !res.destroyed && !res.writableEnded;
            count++
          ) {
            const currentAuth = await bridge.authorize(req, controller.signal);
            const projection = await rendering(currentAuth);
            const owner = renderers.get(currentAuth.principal.id);
            if (subscribed !== projection) {
              detach?.();
              subscribed = projection;
              detach = relayCompanyProjection({
                artifacts: projection.artifacts,
                authorize: () => bridge.authorize(req, controller.signal),
                current: (latest) =>
                  !res.destroyed &&
                  !res.writableEnded &&
                  renderers.get(latest.principal.id) === owner &&
                  owner.key === renderingKey(latest),
                send: (type, data) =>
                  res.write(
                    `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`,
                  ),
                failed: () => {
                  controller.abort(Error("Company stream authority changed"));
                  res.end();
                },
              });
            }
            await build(() => projection.artifacts.refresh());
            const selected = projection.selectedView();
            if (
              selected &&
              currentAuth.permissions.actions.includes("execute_task")
            ) {
              if (selected !== inputView) {
                inputView = selected;
                inputReader = createCompanyActivity({
                  client: currentAuth.client,
                  view: selected,
                  canControl: true,
                });
              }
              await inputReader.poll(() => {}, controller.signal);
              const pending = inputs.pending(
                currentAuth.client,
                selected,
                inputReader.snapshot().pendingRequests,
              );
              if (!res.destroyed)
                res.write(
                  "event: protected-input\ndata: " +
                    JSON.stringify([{ session: selected, requests: pending }]) +
                    "\n\n",
                );
            }
            if (res.destroyed || res.writableEnded) break;
            res.write(": heartbeat\n\n");
            await new Promise((resolve) => {
              const finish = () => {
                clearTimeout(timer);
                res.removeListener("close", finish);
                resolve();
              };
              const timer = setTimeout(finish, 1000);
              res.once("close", finish);
            });
          }
        } finally {
          clearInterval(heartbeat);
          detach?.();
          res.removeListener("close", disconnected);
          streams.delete(res);
          res.end();
        }
        return;
      }
      if (url.pathname === "/api/host/projection" && req.method === "GET") {
        const projection = await rendering(auth),
          artifacts = projection.artifacts;
        await build(() => artifacts.refresh());
        return send(res, 200, {
          ...artifacts.publicState(),
          script: artifacts.current.script,
          css: artifacts.current.css,
          projection: artifacts.current.projection,
          bootstrap: {
            status: {
              workspace: auth.principal.workspace,
              provider: "company",
              model: model.id,
            },
            models: [model],
          },
        });
      }
      if (req.method === "POST" && url.pathname === "/api/host/input") {
        const input = await body(req);
        const outcome = await inputs.answer(
          auth.client,
          input.session,
          input,
          controller.signal,
        );
        return send(res, 200, {
          pending: outcome.draft
            ? [{ session: input.session, requests: outcome.pendingRequests }]
            : [],
        });
      }
      if (req.method === "POST" && url.pathname === "/api/host/cancel") {
        const input = await body(req);
        await inputs.cancel(auth.client, input.session, controller.signal);
        return send(res, 200, { ok: true });
      }
      if (["/api/host/state", "/api/host/recovery"].includes(url.pathname)) {
        const projection = await rendering(auth);
        if (req.method === "POST") {
          const input = await body(req);
          if (input.session) {
            await companyOperation(
              auth.client,
              { action: "status", view: input.session },
              controller.signal,
            );
            projection.select(input.session);
          }
          if (input.action === "saved") projection.artifacts.fallback();
          if (input.action === "retry")
            await build(() => projection.artifacts.retry());
        }
        return send(res, 200, projection.artifacts.publicState());
      }
      if (url.pathname === "/api/bridge" && req.method === "POST") {
        const input = await body(req);
        if (
          typeof input.url !== "string" ||
          !input.url.startsWith("/api/") ||
          input.url.startsWith("//") ||
          !["GET", "POST", "PATCH", "DELETE"].includes(input.method)
        )
          throw Error("Invalid company UI route");
        const target = new URL(input.url, origin);
        if (target.origin !== origin) throw Error("Company UI route denied");
        // The browser outer request carries the typed bridge envelope; route
        // bodies are kept in a bounded in-memory stream and never persisted here.
        const { Readable } = await import("node:stream");
        const inner = Readable.from([Buffer.from(input.body || "{}")]);
        inner.method = input.method;
        return await route(inner, res, auth, target, controller.signal);
      }
      send(res, 404, { error: "Company route unavailable" });
    } catch (error) {
      if (res.headersSent) {
        if (!res.destroyed && !res.writableEnded)
          res.end(
            "data: " +
              JSON.stringify({
                type: "error",
                data: {
                  message:
                    "Company connection paused; retained work can be reopened.",
                  ...(error.operation ? { operation: error.operation } : {}),
                  ...(error.request_hash
                    ? { request_hash: error.request_hash }
                    : {}),
                },
              }) +
              "\n\n",
          );
      } else if (
        error.status === 401 &&
        req.method === "GET" &&
        !url.pathname.startsWith("/api/")
      ) {
        res.writeHead(303, { location: "/login", "cache-control": "no-store" });
        res.end();
      } else
        send(
          res,
          Number.isInteger(error.status) &&
            error.status >= 400 &&
            error.status <= 599
            ? error.status
            : 503,
          {
            error: error.code ?? "Company operation unavailable",
            ...(error.failure_stage === "before_signed_dispatch"
              ? {
                  failure_stage: error.failure_stage,
                  failure_code: error.failure_code,
                }
              : {}),
            ...(error.operation ? { operation: error.operation } : {}),
            ...(error.request_hash ? { request_hash: error.request_hash } : {}),
          },
        );
    } finally {
      active--;
      if (subject) subjects.set(subject, subjects.get(subject) - 1);
      controllers.delete(controller);
      req.removeListener("aborted", abort);
      res.removeListener("close", ended);
    }
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 35000;
  server.maxRequestsPerSocket = 100;
  return {
    server,
    async close() {
      closed = true;
      for (const waiting of buildQueue.splice(0)) waiting.cancel();
      for (const controller of controllers) controller.abort();
      for (const res of streams) res.end();
      for (const renderer of renderers.values()) renderer.stop();
      await bridge.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
