import { createHash, randomUUID } from "node:crypto";
import { send, readBody, sendError } from "./http.mjs";
import { tailUtf8 } from "./strings.mjs";
import {
  IdentityRouter,
  canPerform,
  normalizeFleetRole,
} from "./identity-router.mjs";
import { handlePersonalDocumentsRequest } from "./personal-documents.mjs";
import { resolveActorBrowserMcpUrl } from "./surface-lifecycle.mjs";
import { executeAdminCommand } from "./admin-omnichannel.mjs";

// The channel-agnostic contract. Every surface (browser UI, chat channels, CLI)
// reaches sessions, branches and background work through these routes rather
// than speaking to the native host directly.
const GATEWAY_PATHS = new Set([
  "/api/background",
  "/api/host/health",
  "/api/host/agent",
  "/api/host/input",
  "/api/host/cancel",
  "/api/host/events",
  "/api/host/branches",
  "/api/host/proposals",
  "/api/host/proposals/decide",
  "/api/host/sandboxes",
  "/api/host/surfaces",
  "/api/host/surfaces/reap-idle",
  "/api/host/actors",
  "/api/host/actors/mint",
  "/api/host/channels/pair/redeem",
  "/api/host/channels/config",
  "/api/host/invites/inspect",
  "/api/host/invites/accept",
  "/api/host/fleet/idle",
  "/api/host/apps/auth-redirect",
  "/api/host/apps/verify-ticket",
  "/api/host/ai-gateway/usage",
  "/api/host/ai-gateway/token",
  "/api/host/ai-gateway/byok",
  "/api/branding",
  "/api/branding/logo",
  "/api/host/branding",
  "/api/host/branding/logo",
  "/api/host/branding/reset",
  "/api/host/admin-command",
]);

const SANDBOX_ACTION_RE =
  /^\/api\/host\/sandboxes\/([^/]+)\/(reconcile|heartbeat)$/;
const SURFACE_ACTION_RE =
  /^\/api\/host\/surfaces\/([^/]+)\/([^/]+)\/(provision|wake|sleep)$/;
const ACTOR_BY_CHANNEL_RE =
  /^\/api\/host\/actors\/by-channel\/([^/]+)\/([^/]+)$/;
const ACTOR_ACTION_RE =
  /^\/api\/host\/actors\/([^/]+)\/(role|revoke|channels|schedule|activity|invite|verify-session|sandbox)$/;

function resolvePrincipalFleetRole(principal, actors = null) {
  if (!principal) return null;
  if (principal.source === "bearer") {
    return principal.fleetRole
      ? normalizeFleetRole(principal.fleetRole, { fallback: "owner" })
      : "owner";
  }
  if (
    principal.source === "adapter" &&
    Array.isArray(principal.scopes) &&
    principal.scopes.includes("*")
  ) {
    return principal.fleetRole
      ? normalizeFleetRole(principal.fleetRole, { fallback: "owner" })
      : "owner";
  }
  if (principal.fleetRole) {
    return normalizeFleetRole(principal.fleetRole, { fallback: "member" });
  }
  if (principal.role === "admin") return "org_admin";
  if (principal.role) {
    return normalizeFleetRole(principal.role, { fallback: "member" });
  }
  const actorId = principal.actorId || principal.id;
  const actor = actorId && actors ? actors.getActor(actorId) : null;
  if (actor?.fleetRole) return actor.fleetRole;
  return "member";
}

function requiredControlPlaneAction(
  pathname,
  { sandboxActionMatch, surfaceActionMatch, actorByChannelMatch, actorActionMatch },
) {
  if (
    pathname === "/api/host/sandboxes" ||
    pathname === "/api/host/surfaces/reap-idle" ||
    pathname === "/api/host/fleet/idle" ||
    sandboxActionMatch
  ) {
    return "admin.sandboxes.manage";
  }
  if (pathname === "/api/host/surfaces") {
    return "surface.list";
  }
  if (surfaceActionMatch) {
    const action = surfaceActionMatch[3];
    if (action === "provision") return "surface.provision";
    return "surface.lifecycle";
  }
  if (
    pathname === "/api/host/actors" ||
    pathname === "/api/host/actors/mint" ||
    pathname === "/api/host/channels/pair/redeem" ||
    pathname === "/api/host/invites/inspect" ||
    pathname === "/api/host/invites/accept" ||
    actorByChannelMatch
  ) {
    return "admin.users.manage";
  }
  if (pathname === "/api/host/channels/config") {
    return "admin.audit.read";
  }
  if (actorActionMatch) {
    const action = actorActionMatch[2];
    if (action === "role") return "admin.roles.assign";
    if (action === "activity") return "actor.activity";
    if (action === "verify-session") return "admin.audit.read";
    if (action === "sandbox") return "admin.sandboxes.manage";
    return "admin.users.manage";
  }
  if (pathname === "/api/host/apps/verify-ticket") {
    return "admin.audit.read";
  }
  if (
    pathname === "/api/host/branding" ||
    pathname === "/api/host/branding/logo" ||
    pathname === "/api/host/branding/reset"
  ) {
    return "admin.roles.assign";
  }
  if (pathname === "/api/host/admin-command") {
    return "admin.users.manage";
  }
  return null;
}

function etagMatchesHeader(header, etag) {
  if (!header || !etag) return false;
  const raw = String(header).trim();
  if (raw === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return raw
    .split(",")
    .some((part) => part.trim().replace(/^W\//i, "") === target);
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function resolveCompanyChannelsConfig(env = process.env) {
  const source = env || process.env;
  const pick = (...keys) => {
    for (const key of keys) {
      const val = source?.[key];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    return "";
  };
  const rawBot = pick("OMOS_TELEGRAM_BOT_USERNAME", "TELEGRAM_BOT_USERNAME");
  const bot = rawBot ? rawBot.replace(/^@+/, "").trim() : null;
  const rawWa = pick(
    "OMOS_WHATSAPP_DISPLAY_NUMBER",
    "WHATSAPP_BUSINESS_NUMBER",
    "VONAGE_WHATSAPP_NUMBER",
  );
  const wa = rawWa || null;
  const waProvider =
    pick("OMOS_WHATSAPP_PROVIDER", "WHATSAPP_PROVIDER") || "vonage";
  const rawSlack = pick("OMOS_SLACK_WORKSPACE_NAME", "SLACK_WORKSPACE_NAME");
  const slack = rawSlack || null;
  return {
    telegram: { configured: Boolean(bot), botUsername: bot },
    whatsapp: { configured: Boolean(wa), number: wa, provider: waProvider },
    slack: {
      configured: Boolean(slack),
      ...(slack ? { workspaceName: slack } : {}),
    },
  };
}

// Streaming framing for an agent turn. Every channel adapter receives the same
// event envelope, enriched with `turnId`, `branch`, `branchTitle` and `repoId`.
export function eventStream(
  req,
  res,
  session,
  turn,
  sessions,
  { replay = false, heartbeatIntervalMs = 15_000, headersAlreadySent = false } = {},
) {
  if (!headersAlreadySent && !res.headersSent) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");
  }
  const emit = (type, data) =>
    res.write("data: " + JSON.stringify({ type, data }) + "\n\n");
  const meta =
    typeof sessions.turnEnvelopeMeta === "function"
      ? sessions.turnEnvelopeMeta(turn)
      : {
          turnId: turn.id,
          branch: turn.branch || "main",
          branchTitle: turn.branchTitle || "Main",
          ...(turn.repoId ? { repoId: turn.repoId } : {}),
        };
  let closed = false;
  let keepalive = null;
  const stop = () => {
    if (closed) return;
    closed = true;
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
    sessions.off("update", listener);
  };
  if (session) emit("session", { conversationId: session, ...meta });
  const listener = (updated, event) => {
    if (updated !== turn || closed) return;
    if (event.data.type === "input_resolved") emit("input.resolved", { ...meta });
    else {
      const value = sessions.envelope(turn, event);
      if (value) emit(value.type, value.data);
    }
    const isActiveInput =
      event.data.type === "input_required" &&
      turn.status === "waiting" &&
      turn.pending.some(
        (r) =>
          r.requestId === String(event.data.request_id) ||
          r.batchId === event.data.request_id,
      );
    if (event.data.type === "turn_end" || isActiveInput) {
      stop();
      res.end();
    }
  };
  sessions.on("update", listener);
  if (replay) {
    emit("snapshot", {
      conversationId: session,
      ...meta,
      status: turn.status,
      messages: [],
      activeText: turn.text,
      activeComponents: turn.tools,
      activeMessageId: turn.messageId,
      pendingRequests: turn.pending,
    });
  } else for (const event of turn.events) listener(turn, event);
  if (turn.status === "waiting") {
    stop();
    res.end();
  }
  if (turn.status === "completed" || turn.status === "failed") {
    if (!closed)
      emit(
        turn.error ? "error" : "complete",
        turn.error
          ? { message: turn.error, ...meta }
          : {
              conversationId: turn.session,
              ...meta,
              message: sessions.message(turn),
            },
      );
    stop();
    res.end();
  }
  if (!closed) {
    const intervalMs =
      Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
        ? heartbeatIntervalMs
        : 15_000;
    keepalive = setInterval(() => {
      if (closed || res.destroyed || res.writableEnded) {
        stop();
        return;
      }
      try {
        res.write(": keepalive\n\n");
      } catch {
        stop();
      }
    }, intervalMs);
    keepalive.unref?.();
  }
  res.on("close", () => {
    stop();
  });
}

export function createGatewayHandler({
  sessions,
  background,
  auth,
  sandboxes = null,
  actors = null,
  surfaces = null,
  identityRouter = null,
  aiGateway = null,
  checkins = null,
  personalDocuments = null,
  branding = null,
  companyControlPlane = null,
  publicOrigin = null,
  env = process.env,
}) {
  const startedAt = Date.now();
  const router = identityRouter || new IdentityRouter({ actors });
  // Returns true when the request was handled (a response was written), false
  // when it belongs to the calling channel adapter instead.
  return async function handle(req, res, url, context = {}) {
    const pathname = url.pathname;
    // AI Metering Gateway proxy (/api/ai-gateway/<provider>/*) uses its own
    // revocable per-actor HMAC proxy tokens (zero raw provider keys in sandboxes).
    if (pathname.startsWith("/api/ai-gateway/")) {
      if (!aiGateway) {
        send(res, 503, { error: "AI Metering Gateway is not configured" });
        return true;
      }
      await aiGateway.handleProxyRequest(req, res, url);
      return true;
    }
    const sandboxActionMatch = SANDBOX_ACTION_RE.exec(pathname);
    const surfaceActionMatch = SURFACE_ACTION_RE.exec(pathname);
    const actorByChannelMatch = ACTOR_BY_CHANNEL_RE.exec(pathname);
    const actorActionMatch = !actorByChannelMatch
      ? ACTOR_ACTION_RE.exec(pathname)
      : null;
    const isCheckinRoute =
      Boolean(checkins) && pathname.startsWith("/api/checkins");
    const isPersonalDocRoute =
      Boolean(personalDocuments) &&
      pathname.startsWith("/api/documents/uploads");
    if (
      !GATEWAY_PATHS.has(pathname) &&
      !sandboxActionMatch &&
      !surfaceActionMatch &&
      !actorByChannelMatch &&
      !actorActionMatch &&
      !isCheckinRoute &&
      !isPersonalDocRoute
    ) {
      return false;
    }
    // The projection event stream (no turn selector) is a UI-only concern.
    if (
      pathname === "/api/host/events" &&
      !url.searchParams.has("turn") &&
      !url.searchParams.has("conversationId")
    )
      return false;

    const reply = (status, data) => {
      send(res, status, data);
      return true;
    };

    // Fast, zero native-IPC health probe for Kubernetes kubelet liveness/readiness
    // checks. Exposes only non-sensitive readiness metadata.
    if (pathname === "/api/host/health") {
      if (req.method !== "GET") {
        return reply(405, { error: "Method not allowed" });
      }
      const activeSandboxes = sandboxes ? sandboxes.listLeases().length : 0;
      let actorsCount = 0;
      if (actors) {
        if (actors.actors instanceof Map) {
          for (const a of actors.actors.values()) {
            if (a.status === "active") actorsCount += 1;
          }
        } else {
          actorsCount = actors.listActors().filter((a) => a.status === "active").length;
        }
      }
      return reply(200, {
        ok: true,
        status: "ready",
        runnerMode: sandboxes?.runnerMode || process.env.OMOS_RUNNER_MODE || "local",
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        activeSandboxes,
        actorsCount,
      });
    }

    // Public branding endpoints: accessible on Employee origin, Admin origin,
    // Welcome/Invite page, and channel bots without auth tokens.
    if (pathname === "/api/branding") {
      if (req.method !== "GET") {
        return reply(405, { error: "Method not allowed" });
      }
      if (!branding) {
        return reply(503, { error: "Branding store is not configured" });
      }
      const payload = branding.getPublicPayload();
      const json = JSON.stringify({ ok: true, ...payload });
      const etag = `"brand-${createHash("sha256").update(json).digest("hex").slice(0, 24)}"`;
      const headers = {
        etag,
        "cache-control": "public, max-age=5",
        "x-content-type-options": "nosniff",
      };
      if (etagMatchesHeader(req.headers["if-none-match"], etag)) {
        res.writeHead(304, headers);
        res.end();
        return true;
      }
      res.writeHead(200, {
        ...headers,
        "content-type": "application/json",
      });
      res.end(json);
      return true;
    }

    if (pathname === "/api/branding/logo") {
      if (req.method !== "GET") {
        return reply(405, { error: "Method not allowed" });
      }
      if (!branding) {
        return reply(503, { error: "Branding store is not configured" });
      }
      const binary = branding.getLogoBinary();
      if (!binary) {
        return reply(404, { error: "No company logo uploaded" });
      }
      const headers = {
        etag: binary.etag,
        "cache-control": "public, max-age=300",
        "x-content-type-options": "nosniff",
      };
      if (etagMatchesHeader(req.headers["if-none-match"], binary.etag)) {
        res.writeHead(304, headers);
        res.end();
        return true;
      }
      res.writeHead(200, {
        ...headers,
        "content-type": binary.mimeType,
        "content-length": String(binary.buffer.length),
      });
      res.end(binary.buffer);
      return true;
    }

    // An adapter may pass a principal it already authenticated (the UI ran its
    // host/origin allowlist and cookie/CSRF gate first). Otherwise this is a
    // direct gateway call: the bearer token is the only authentication.
    let principal = context.principal || null;
    if (!principal) {
      principal = auth.authorize(req);
      if (!principal) {
        send(res, 401, { error: "A valid gateway bearer token is required" });
        return true;
      }
    }
    const fleetRole = resolvePrincipalFleetRole(principal, actors);
    const headerActorId =
      String(req.headers["x-omos-actor-id"] || "").trim() || null;
    const resolvedActorId =
      principal.actorId ||
      headerActorId ||
      (principal.source === "bearer" ? "local-owner" : principal.id) ||
      "local-owner";
    const isChannelServiceAdapter =
      principal.source === "bearer" && !principal.actorId && !headerActorId;
    if (isCheckinRoute) {
      return await checkins.handleCheckinRequest(req, res, {
        url,
        actorId: resolvedActorId,
        isAdmin: canPerform(fleetRole, "admin.audit.read"),
        allowActorOverride: isChannelServiceAdapter,
        readBody,
      });
    }
    if (isPersonalDocRoute) {
      return await handlePersonalDocumentsRequest(req, res, {
        url,
        actorId:
          principal.actorId ||
          (principal.source === "bearer" ? "owner" : principal.id) ||
          "owner",
        readBody,
        store: personalDocuments,
      });
    }
    const requiredAction = requiredControlPlaneAction(pathname, {
      sandboxActionMatch,
      surfaceActionMatch,
      actorByChannelMatch,
      actorActionMatch,
    });
    if (requiredAction) {
      let authorized = false;
      if (requiredAction === "actor.activity") {
        const targetActorId = decodeSegment(actorActionMatch[1]);
        const principalActorId = principal.actorId || principal.id;
        authorized =
          canPerform(fleetRole, "admin.users.manage") ||
          principalActorId === targetActorId;
      } else if (requiredAction === "surface.list") {
        const queryActorId = url.searchParams.get("actorId");
        const principalActorId = principal.actorId || principal.id;
        authorized =
          canPerform(fleetRole, "admin.sandboxes.manage") ||
          (Boolean(queryActorId) && principalActorId === queryActorId);
      } else if (requiredAction === "surface.provision") {
        const targetActorId = decodeSegment(surfaceActionMatch[1]);
        const targetType = decodeSegment(surfaceActionMatch[2])
          .trim()
          .toLowerCase();
        const principalActorId = principal.actorId || principal.id;
        authorized =
          canPerform(fleetRole, "admin.users.manage") ||
          (targetType === "browser" && principalActorId === targetActorId);
      } else if (requiredAction === "surface.lifecycle") {
        const targetActorId = decodeSegment(surfaceActionMatch[1]);
        const principalActorId = principal.actorId || principal.id;
        authorized =
          canPerform(fleetRole, "admin.sandboxes.manage") ||
          principalActorId === targetActorId;
      } else {
        authorized = canPerform(fleetRole, requiredAction);
      }
      if (!authorized) {
        return reply(403, {
          error: "Owner or admin principal is required for control plane operations",
          requiredAction,
          role: fleetRole,
        });
      }
    }
    const owner = principal.id;

    try {
      if (pathname === "/api/background") {
        if (req.method === "GET") {
          const session = url.searchParams.get("session");
          const workers = await background.refresh(session);
          return reply(200, {
            workers: session ? background.forSession(session) : workers,
          });
        }
        if (req.method === "POST")
          return reply(200, await background.request(await readBody(req)));
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/branches") {
        if (req.method === "GET") {
          const repoId =
            url.searchParams.get("repo") ||
            url.searchParams.get("repoId") ||
            context.repoId ||
            owner ||
            "default";
          const snap = await sessions.branchesSnapshot(repoId);
          const pool =
            typeof sessions.native?.stats === "function"
              ? sessions.native.stats()
              : null;
          return reply(200, {
            ...snap,
            ...(pool ? { pool } : {}),
          });
        }
        if (req.method === "PATCH") {
          const data = await readBody(req);
          const repoId =
            data.repoId ||
            data.repo ||
            url.searchParams.get("repo") ||
            url.searchParams.get("repoId") ||
            context.repoId ||
            owner ||
            "default";
          const branch = typeof data.branch === "string" ? data.branch.trim() : "";
          if (!branch || branch === "main") {
            return reply(400, { error: "A stream branch name is required" });
          }
          const updated = sessions.bindBranchTopic({
            repoId,
            branch,
            topicThreadId: data.topicThreadId ?? null,
          });
          if (!updated) {
            return reply(404, { error: "Branch not found" });
          }
          return reply(200, { repoId, branch: updated });
        }
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/proposals") {
        if (req.method === "GET") {
          const repoId =
            url.searchParams.get("repo") ||
            url.searchParams.get("repoId") ||
            context.repoId ||
            owner ||
            "default";
          const status = url.searchParams.get("status") || null;
          const threadProposals = sessions.listProposals(repoId, { status }) || [];
          let companyProposals = [];
          if (
            companyControlPlane &&
            typeof companyControlPlane.listAllProposals === "function"
          ) {
            try {
              companyProposals =
                (await companyControlPlane.listAllProposals({ status })) || [];
            } catch {}
          }
          const proposals = [...companyProposals, ...threadProposals].sort(
            (a, b) => Date.parse(b?.createdAt || 0) - Date.parse(a?.createdAt || 0),
          );
          return reply(200, { repoId, proposals });
        }
        if (req.method === "POST") {
          const data = await readBody(req);
          const repoId =
            data.repoId ||
            data.repo ||
            url.searchParams.get("repo") ||
            url.searchParams.get("repoId") ||
            context.repoId ||
            owner ||
            "default";
          const proposal = sessions.createProposal(repoId, {
            fromBranch: data.fromBranch || "main",
            fromTier: data.fromTier || "shared",
            targetTier: data.targetTier || "private",
            requestedBy: data.requestedBy || null,
            summary: data.summary || "",
            action: data.action || "",
            requestId: data.requestId ?? null,
          });
          return reply(200, { proposal });
        }
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/proposals/decide") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        const data = await readBody(req);
        const repoId =
          data.repoId ||
          data.repo ||
          url.searchParams.get("repo") ||
          url.searchParams.get("repoId") ||
          context.repoId ||
          owner ||
          "default";
        const proposalId =
          typeof data.proposalId === "string" ? data.proposalId.trim() : "";
        if (!proposalId) {
          return reply(400, { error: "proposalId is required" });
        }
        if (
          proposalId.startsWith("company:") ||
          data.kind === "capability_promotion"
        ) {
          if (
            !companyControlPlane ||
            typeof companyControlPlane.decideProposal !== "function"
          ) {
            return reply(503, {
              error: "Company control plane is not configured",
            });
          }
          const decided = await companyControlPlane.decideProposal(
            proposalId,
            data.decision,
            {
              decidedBy: data.decidedBy || owner || null,
              reason: typeof data.reason === "string" ? data.reason : null,
            },
          );
          return reply(200, { ok: true, ...decided, proposal: decided });
        }
        const proposal = sessions.decideProposal(repoId, proposalId, {
          decision: data.decision,
          decidedBy: data.decidedBy || owner || null,
        });
        return reply(200, { proposal });
      }

      if (pathname === "/api/host/agent") {
        if (req.method === "GET") {
          const requestedTurn = url.searchParams.get("turn");
          const requestedRepo =
            url.searchParams.get("repo") || url.searchParams.get("repoId") || null;
          const requestedBranch = url.searchParams.get("branch") || null;
          let turn = requestedTurn ? sessions.turns.get(requestedTurn) : null;
          let session =
            url.searchParams.get("session") ||
            turn?.session ||
            context.currentSession ||
            null;
          if (!session && !turn && requestedRepo && sessions.repos) {
            const targetBranch = requestedBranch || "main";
            session = sessions.repos.refreshTurnSession(
              requestedRepo,
              targetBranch,
            );
            const branchObj =
              targetBranch !== "main"
                ? sessions.repos.load(requestedRepo).branches[targetBranch]
                : null;
            if (branchObj?.lastTurnId && sessions.turns.has(branchObj.lastTurnId)) {
              turn = sessions.turns.get(branchObj.lastTurnId);
            }
          }
          if (!session && !turn) {
            const available = await sessions.list(
              principal.actorId ? { actorId: principal.actorId } : undefined,
            );
            session = available[0]?.id || null;
          }
          if (!session && !turn)
            return reply(200, {
              turn: null,
              session: null,
              status: "idle",
              messages: [],
            });
          if (!turn && session) turn = await sessions.restoreTurn(session);
          let messages = [];
          if (session) {
            try {
              messages = (
                await sessions.read(
                  session,
                  principal.actorId ? { actorId: principal.actorId } : undefined,
                )
              ).messages
                .slice(-8)
                .map((message) => ({
                  role: message.role,
                  text: tailUtf8("", message.text, 16384),
                }));
            } catch {}
          }
          const repoMeta =
            turn?.repoId
              ? {
                  repoId: turn.repoId,
                  branch: turn.branch || "main",
                  branchTitle: turn.branchTitle || "Main",
                }
              : session && sessions.repos?.resolveSession(session)
                ? {
                    repoId: sessions.repos.resolveSession(session).repoId,
                    branch: sessions.repos.resolveSession(session).branch,
                  }
                : requestedRepo
                  ? {
                      repoId: requestedRepo,
                      branch: requestedBranch || "main",
                    }
                  : {};
          return reply(200, {
            turn: turn?.id || null,
            session: turn?.session || session,
            ...repoMeta,
            status: turn?.status || "idle",
            text: turn?.text || "",
            error: turn?.error || null,
            messages,
          });
        }
        if (req.method === "POST") {
          const data = await readBody(req);
          if (typeof data.text !== "string" || !data.text.trim())
            throw Error("Enter a message");
          if (context.onPrompt) context.onPrompt();
          const explicitSession = data.session || context.currentSession || null;
          const explicitRepoId =
            data.repoId || data.threadRepoId || context.repoId || null;
          const explicitBranch = data.branch || null;
          const replyToTurnId = data.replyToTurnId || null;
          const resolvedRepoId =
            explicitRepoId ||
            (!explicitSession && !explicitBranch && !replyToTurnId
              ? owner || "default"
              : null);
          const isNonPrivateGroupTurn =
            data.trustTier === "shared" ||
            data.trustTier === "untrusted" ||
            Boolean(data.groupSpeaker);
          const resolvedAgentActorId =
            isNonPrivateGroupTurn
              ? null
              : principal.actorId ||
                (principal.source === "bearer" &&
                typeof data.actorId === "string" &&
                data.actorId.trim()
                  ? data.actorId.trim()
                  : null);
          const actorBrowserMcpUrl =
            resolvedAgentActorId && !isNonPrivateGroupTurn
              ? resolveActorBrowserMcpUrl(resolvedAgentActorId, {
                  env: sessions?.env || process.env,
                  runnerMode:
                    sandboxes?.runnerMode || sessions?.runnerMode || undefined,
                  namespace: surfaces?.namespace,
                })
              : null;
          const resolvedSourceChannel =
            typeof data.sourceChannel === "string" && data.sourceChannel.trim()
              ? data.sourceChannel.trim().toLowerCase()
              : typeof data.channel === "string" && data.channel.trim()
                ? data.channel.trim().toLowerCase()
                : typeof owner === "string" && owner.startsWith("tg:")
                  ? "telegram"
                  : typeof owner === "string" && owner.startsWith("wa:")
                    ? "whatsapp"
                    : null;
          const turn = await sessions.prompt({
            text: data.text,
            conversationId: explicitSession,
            repoId: resolvedRepoId,
            branch: explicitBranch,
            replyToTurnId,
            modelId: data.model || null,
            images: Array.isArray(data.images) ? data.images : [],
            requestId: randomUUID(),
            owner,
            ...(resolvedAgentActorId ? { actorId: resolvedAgentActorId } : {}),
            ...(actorBrowserMcpUrl ? { actorBrowserMcpUrl } : {}),
            ...(resolvedSourceChannel
              ? { sourceChannel: resolvedSourceChannel }
              : {}),
            sender: data.sender || null,
            chatType: data.chatType || null,
            topicThreadId: data.topicThreadId,
            trustTier: data.trustTier || null,
            untrustedMode: data.untrustedMode || null,
            ...(data.groupSpeaker ? { groupSpeaker: data.groupSpeaker } : {}),
            ...(data.groupScope ? { groupScope: data.groupScope } : {}),
          });
          return reply(200, {
            turn: turn.id,
            session: turn.session,
            repoId: turn.repoId || null,
            branch: turn.branch || "main",
            branchTitle: turn.branchTitle || "Main",
            trustTier: turn.trustTier || "private",
            ...(turn.branchOwner ? { owner: turn.branchOwner } : {}),
            ...(turn.routeReason ? { routeReason: turn.routeReason } : {}),
            ...(turn.queued ? { queued: true } : {}),
          });
        }
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/input" && req.method === "POST") {
        const data = await readBody(req);
        if (data.task)
          await background.answer(
            data.task,
            data.generation,
            String(data.requestId),
            data.optionId,
            data.text,
          );
        else
          await sessions.answer(
            data.session,
            String(data.requestId),
            data.optionId,
            data.text,
            data.turn || null,
            data.decidedBy || null,
          );
        const pending = context.pendingInputs
          ? context.pendingInputs(owner)
          : [];
        return reply(200, { pending });
      }

      if (pathname === "/api/host/cancel" && req.method === "POST") {
        const data = await readBody(req);
        if (data.task)
          await background.request({
            action: "cancel",
            task: data.task,
            generation: data.generation,
          });
        else await sessions.cancel(data.session, owner, data.turn || null);
        return reply(200, { ok: true });
      }

      if (pathname === "/api/host/sandboxes") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!sandboxes) {
          return reply(503, { error: "Sandbox dispatcher is not configured" });
        }
        const includeReleased = url.searchParams.get("includeReleased") === "1";
        return reply(200, {
          runnerMode: sandboxes.runnerMode,
          sandboxes: sandboxes.listLeases({ includeReleased }),
        });
      }

      if (sandboxActionMatch) {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!sandboxes) {
          return reply(503, { error: "Sandbox dispatcher is not configured" });
        }
        const contractId = decodeSegment(sandboxActionMatch[1]);
        const action = sandboxActionMatch[2];
        const data = await readBody(req);
        if (action === "reconcile") {
          const result = await sandboxes.reconcileAndFence(contractId, {
            reason:
              typeof data.reason === "string" && data.reason.trim()
                ? data.reason.trim()
                : "manual_reconcile",
            ...(data.leaseTtlMs !== undefined
              ? { leaseTtlMs: data.leaseTtlMs }
              : {}),
          });
          return reply(200, result);
        }
        if (action === "heartbeat") {
          if (!Number.isInteger(data.generation)) {
            return reply(400, { error: "generation must be an integer" });
          }
          const lease = sandboxes.heartbeat(contractId, data.generation, {
            ...(data.leaseTtlMs !== undefined
              ? { leaseTtlMs: data.leaseTtlMs }
              : {}),
          });
          return reply(200, { ok: true, lease });
        }
      }

      if (pathname === "/api/host/surfaces") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!surfaces) {
          return reply(503, {
            error: "Surface lifecycle manager is not configured",
          });
        }
        const actorId = url.searchParams.get("actorId") || null;
        const type = url.searchParams.get("type") || null;
        return reply(200, {
          mode: surfaces.mode,
          surfaces: surfaces.listSurfaces({ actorId, type }),
        });
      }

      if (pathname === "/api/host/surfaces/reap-idle") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!surfaces) {
          return reply(503, {
            error: "Surface lifecycle manager is not configured",
          });
        }
        const data = await readBody(req);
        const slept = await surfaces.reapIdleSurfaces(
          data.now !== undefined ? data.now : undefined,
        );
        return reply(200, {
          ok: true,
          count: slept.length,
          slept,
        });
      }

      if (surfaceActionMatch) {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!surfaces) {
          return reply(503, {
            error: "Surface lifecycle manager is not configured",
          });
        }
        const actorId = decodeSegment(surfaceActionMatch[1]);
        const type = decodeSegment(surfaceActionMatch[2]);
        const action = surfaceActionMatch[3];
        const data = await readBody(req);
        if (action === "provision") {
          const reconcileParam = url.searchParams.get("reconcile");
          const reconcile =
            data.reconcile !== undefined
              ? Boolean(data.reconcile)
              : reconcileParam === "true" || reconcileParam === "1";
          const surface = await surfaces.provisionSurface(actorId, type, {
            ...(data.idleTimeoutMinutes !== undefined
              ? { idleTimeoutMinutes: data.idleTimeoutMinutes }
              : {}),
            ...(data.storageClassName !== undefined
              ? { storageClassName: data.storageClassName }
              : {}),
            ...(reconcile ? { reconcile: true } : {}),
            ...(data.now !== undefined ? { now: data.now } : {}),
          });
          const status =
            surface?.reconciled === true && surface?.created !== true
              ? 200
              : 201;
          return reply(status, { ok: true, surface });
        }
        if (action === "wake") {
          const allowAutoProvision =
            type.trim().toLowerCase() !== "phone" ||
            canPerform(fleetRole, "admin.users.manage");
          const surface = await surfaces.wakeSurface(actorId, type, {
            ...(data.now !== undefined ? { now: data.now } : {}),
            ...(allowAutoProvision && data.autoProvision !== undefined
              ? { autoProvision: Boolean(data.autoProvision) }
              : {}),
            ...(data.idleTimeoutMinutes !== undefined
              ? { idleTimeoutMinutes: data.idleTimeoutMinutes }
              : {}),
          });
          return reply(200, { ok: true, surface });
        }
        if (action === "sleep") {
          const surface = await surfaces.sleepSurface(actorId, type, {
            ...(typeof data.reason === "string" && data.reason.trim()
              ? { reason: data.reason.trim() }
              : {}),
            ...(data.now !== undefined ? { now: data.now } : {}),
          });
          return reply(200, { ok: true, surface });
        }
      }

      if (pathname === "/api/host/actors") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        return reply(200, {
          publicKeyFingerprint: actors.publicKeyFingerprint(),
          publicKeyPem: actors.publicKeyPem(),
          actors: actors.listActors(),
        });
      }

      if (pathname === "/api/host/actors/mint") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const data = await readBody(req);
        const result = await actors.mintActor(data);
        return reply(201, result);
      }

      if (pathname === "/api/host/channels/pair/redeem") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const data = await readBody(req);
        try {
          const result = actors.redeemChannelPairCode({
            code: data.code,
            channel: data.channel,
            externalId: data.externalId,
            displayName: data.displayName ?? "",
          });
          return reply(200, result);
        } catch (err) {
          const status = Number.isInteger(err?.status) ? err.status : 400;
          return reply(status, {
            ok: false,
            error: err?.message || String(err),
            code: err?.code || "PairRedeemFailed",
          });
        }
      }

      if (pathname === "/api/host/channels/config") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        return reply(
          200,
          resolveCompanyChannelsConfig(actors?.env || env || process.env),
        );
      }

      if (actorByChannelMatch) {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const channel = decodeSegment(actorByChannelMatch[1]);
        const externalId = decodeSegment(actorByChannelMatch[2]);
        const activeActor = actors.findActorByChannel(channel, externalId);
        if (activeActor) {
          return reply(200, {
            found: true,
            active: true,
            revoked: false,
            status: "active",
            channel,
            externalId,
            actorId: activeActor.actorId,
            actor: activeActor,
          });
        }
        const revokedActor = actors.findActorByChannel(channel, externalId, {
          includeRevoked: true,
        });
        if (revokedActor) {
          return reply(200, {
            found: true,
            active: false,
            revoked: true,
            status: "revoked",
            channel,
            externalId,
            actorId: revokedActor.actorId,
            revokedAt: revokedActor.revokedAt,
            actor: revokedActor,
          });
        }
        return reply(404, {
          found: false,
          active: false,
          revoked: false,
          status: "not_found",
          channel,
          externalId,
          actor: null,
        });
      }

      if (actorActionMatch) {
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const actorId = decodeSegment(actorActionMatch[1]);
        const action = actorActionMatch[2];
        if (action === "role") {
          if (req.method !== "PATCH") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const result = await actors.updateActorRole(actorId, data);
          return reply(200, result);
        }
        if (action === "revoke") {
          if (req.method !== "POST") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const reason =
            typeof data.reason === "string" && data.reason.trim()
              ? data.reason.trim()
              : "offboarded";
          const callerActorId =
            principal.actorId ||
            headerActorId ||
            (typeof data.callerActorId === "string" && data.callerActorId.trim()
              ? data.callerActorId.trim()
              : null);
          const result = await actors.revokeActor(actorId, {
            reason,
            callerActorId,
          });
          if (surfaces && surfaces.listSurfaces({ actorId }).length > 0) {
            await surfaces.teardownActorSurfaces(actorId, { reason });
          }
          if (sessions && typeof sessions.cancelActorSessions === "function") {
            try {
              await sessions.cancelActorSessions(actorId, { reason });
            } catch {}
          }
          if (checkins && typeof checkins.listCheckins === "function") {
            try {
              const listed = checkins.listCheckins({
                actorId,
                scope: "company",
              });
              for (const item of listed?.checkins || []) {
                if (item?.status === "active") {
                  try {
                    checkins.updateCheckin(
                      item.id,
                      { status: "paused" },
                      { actorId },
                    );
                  } catch {}
                }
              }
            } catch {}
          }
          return reply(200, result);
        }
        if (action === "channels") {
          if (req.method !== "POST") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const result = actors.bindChannels(actorId, data);
          return reply(200, result);
        }
        if (action === "schedule") {
          if (req.method !== "PATCH") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const result = actors.updateSchedule(actorId, data);
          return reply(200, result);
        }
        if (action === "activity") {
          if (req.method !== "POST") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const result = actors.recordActivity(actorId, {
            source: data.source ?? "web",
            at: data.at,
          });
          return reply(200, result);
        }
        if (action === "invite") {
          if (req.method !== "POST") {
            return reply(405, { error: "Method not allowed" });
          }
          const data = await readBody(req);
          const publicOrigin =
            data.publicOrigin ||
            process.env.OMOS_UI_PUBLIC_ORIGIN ||
            process.env.OMOS_GATEWAY_PUBLIC_ORIGIN ||
            null;
          const result = actors.createInviteToken(actorId, {
            ...(data.ttlSeconds !== undefined
              ? { ttlSeconds: data.ttlSeconds }
              : {}),
            publicOrigin,
          });
          return reply(201, result);
        }
        if (action === "verify-session") {
          if (req.method !== "GET") {
            return reply(405, { error: "Method not allowed" });
          }
          const epoch =
            url.searchParams.get("epoch") ??
            url.searchParams.get("grantEpoch");
          const result = actors.verifyActiveSession(actorId, epoch);
          return reply(200, result);
        }
        if (action === "sandbox") {
          if (req.method !== "POST") {
            return reply(405, { error: "Method not allowed" });
          }
          const result = await actors.ensureActorSandbox(actorId);
          return reply(200, { ok: true, ...result });
        }
      }

      if (pathname === "/api/host/invites/inspect") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const token = url.searchParams.get("token") || "";
        return reply(200, actors.inspectInviteToken(token));
      }

      if (pathname === "/api/host/invites/accept") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const data = await readBody(req);
        const token = typeof data.token === "string" ? data.token.trim() : "";
        const result = actors.consumeInviteToken(token);
        if (result.valid) {
          return reply(200, result);
        }
        const status =
          result.reason === "invite_expired" ||
          result.reason === "invite_already_consumed"
            ? 410
            : result.reason === "missing_token" ||
                result.reason === "malformed_token" ||
                result.reason === "malformed_payload" ||
                result.reason === "invalid_token_kind"
              ? 400
              : 401;
        const errorMessages = {
          missing_token: "Invite token is required",
          malformed_token: "Invite token is malformed",
          malformed_payload: "Invite token payload is malformed",
          invalid_token_kind: "Invite token kind is invalid",
          invalid_signature: "Invite token signature is invalid",
          invite_expired: "Invite token has expired",
          invite_already_consumed: "Invite token has already been used",
          actor_not_found: "Invited actor no longer exists",
          actor_revoked: "Invited actor has been revoked",
          actor_inactive: "Invited actor is inactive",
          grant_epoch_superseded: "Invite token has been superseded",
        };
        return reply(status, {
          valid: false,
          reason: result.reason,
          error: errorMessages[result.reason] || "Invite token is invalid",
        });
      }

      if (pathname === "/api/host/fleet/idle") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!actors) {
          return reply(503, { error: "Actor mint service is not configured" });
        }
        const nowParam = url.searchParams.get("now");
        const nowInput =
          nowParam !== null && nowParam !== ""
            ? /^\d+$/.test(nowParam)
              ? Number(nowParam)
              : nowParam
            : actors.now();
        const idle = actors.findIdleActors(nowInput);
        const dormant = actors.findDormantActors(nowInput);
        const nowMs =
          typeof nowInput === "number" ? nowInput : Date.parse(String(nowInput));
        return reply(200, {
          now: new Date(nowMs).toISOString(),
          idle,
          dormant,
        });
      }

      if (pathname === "/api/host/apps/auth-redirect") {
        if (req.method !== "GET") {
          return reply(405, { error: "Method not allowed" });
        }
        const redirectUri =
          url.searchParams.get("redirect_uri") ||
          url.searchParams.get("redirectUri") ||
          "";
        const isBearer = principal.source === "bearer";
        const callerActorId = isBearer
          ? url.searchParams.get("caller_actor_id") ||
            url.searchParams.get("actor_id") ||
            String(req.headers["x-omos-actor-id"] || "").trim() ||
            principal.actorId ||
            principal.id
          : principal.actorId || principal.id;

        const explicitCallerRole = isBearer
          ? url.searchParams.get("caller_role") ||
            url.searchParams.get("actor_role") ||
            String(req.headers["x-omos-actor-role"] || "").trim() ||
            null
          : null;

        const callerRecord =
          actors && callerActorId ? actors.getActor(callerActorId) : null;
        if (callerRecord?.status === "revoked") {
          return reply(403, {
            error: `Actor "${callerRecord.actorId}" is revoked`,
            code: "ActorRevoked",
          });
        }
        const callerRole = explicitCallerRole
          ? normalizeFleetRole(explicitCallerRole, { strict: true })
          : callerRecord?.fleetRole || fleetRole;

        // Resolve target actor grantEpoch so revocation immediately invalidates tickets.
        let grantEpoch = 1;
        if (actors && redirectUri) {
          try {
            const parsedTargetUrl = new URL(redirectUri);
            const parsedHost = router.parseWildcardAppHost(
              parsedTargetUrl.hostname,
            );
            if (parsedHost) {
              const targetRecord = actors.getActor(parsedHost.actorId);
              if (targetRecord) {
                if (targetRecord.status === "revoked") {
                  return reply(403, {
                    error: `Actor "${targetRecord.actorId}" is revoked`,
                    code: "ActorRevoked",
                  });
                }
                grantEpoch = targetRecord.grantEpoch;
              }
            }
          } catch {}
        }

        const result = router.buildAppRedirectUrl({
          redirectUri,
          callerActorId,
          callerRole,
          grantEpoch,
        });

        if (url.searchParams.get("format") === "json") {
          return reply(200, result);
        }
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(302, {
            location: result.redirectUrl,
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(
            JSON.stringify({
              redirectUrl: result.redirectUrl,
              host: result.host,
              app: result.app,
              actorId: result.actorId,
              grantEpoch: result.grantEpoch,
              expiresAt: result.expiresAt,
            }),
          );
        }
        return true;
      }

      if (pathname === "/api/host/apps/verify-ticket") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        const data = await readBody(req);
        const ticket = typeof data.ticket === "string" ? data.ticket.trim() : "";
        const expectedHost =
          typeof data.host === "string" && data.host.trim()
            ? data.host.trim()
            : typeof data.expectedHost === "string" && data.expectedHost.trim()
              ? data.expectedHost.trim()
              : "";
        if (!ticket || !expectedHost) {
          return reply(400, { error: "ticket and host are required" });
        }
        const verification = await router.verifyAppTicket(ticket, {
          expectedHost,
        });
        return reply(verification.valid ? 200 : 401, verification);
      }

      if (pathname === "/api/host/ai-gateway/usage") {
        if (req.method !== "GET")
          return reply(405, { error: "Method not allowed" });
        if (!aiGateway)
          return reply(503, { error: "AI Metering Gateway is not configured" });
        const role = resolvePrincipalFleetRole(principal, actors);
        if (!canPerform(role, "admin.audit.read"))
          return reply(403, { error: "Insufficient role for usage audit" });
        const actorId = url.searchParams.get("actorId") || undefined;
        const month = url.searchParams.get("month") || undefined;
        return reply(200, aiGateway.getUsageSummary({ actorId, month }));
      }

      if (pathname === "/api/host/ai-gateway/token") {
        if (req.method !== "POST")
          return reply(405, { error: "Method not allowed" });
        if (!aiGateway || !actors)
          return reply(503, { error: "AI Metering Gateway is not configured" });
        const data = await readBody(req);
        const actorId =
          typeof data.actorId === "string" ? data.actorId.trim() : "";
        if (!actorId) return reply(400, { error: "actorId is required" });
        const role = resolvePrincipalFleetRole(principal, actors);
        if (
          principal?.id !== actorId &&
          !canPerform(role, "admin.users.manage")
        ) {
          return reply(403, { error: "Insufficient role to issue LLM token" });
        }
        const actor = actors.getActor(actorId);
        if (!actor || actor.status !== "active") {
          return reply(404, { error: "Active actor not found" });
        }
        const issued = aiGateway.issueActorToken(actorId, {
          grantEpoch: actor.grantEpoch,
        });
        return reply(200, {
          actorId,
          grantEpoch: actor.grantEpoch,
          token: issued.token || issued,
        });
      }

      if (pathname === "/api/host/ai-gateway/byok") {
        if (!aiGateway)
          return reply(503, { error: "AI Metering Gateway is not configured" });
        const role = resolvePrincipalFleetRole(principal, actors);
        if (req.method === "GET") {
          const actorId =
            url.searchParams.get("actorId") || principal?.id || "";
          if (!actorId) return reply(400, { error: "actorId is required" });
          if (
            principal?.id !== actorId &&
            !canPerform(role, "admin.users.manage")
          )
            return reply(403, { error: "Forbidden" });
          return reply(200, {
            actorId,
            providers: aiGateway.listByokStatus(actorId),
          });
        }
        const data = await readBody(req);
        const actorId =
          typeof data.actorId === "string" && data.actorId.trim()
            ? data.actorId.trim()
            : principal?.id || "";
        const provider =
          typeof data.provider === "string" ? data.provider.trim() : "";
        if (!actorId || !provider)
          return reply(400, { error: "actorId and provider are required" });
        if (
          principal?.id !== actorId &&
          !canPerform(role, "admin.users.manage")
        )
          return reply(403, { error: "Forbidden" });
        if (req.method === "DELETE") {
          const removed = aiGateway.deleteByokKey(actorId, provider);
          return reply(200, { ok: true, actorId, provider, removed });
        }
        if (req.method === "POST") {
          const apiKey =
            typeof data.apiKey === "string" ? data.apiKey.trim() : "";
          if (!apiKey) return reply(400, { error: "apiKey is required" });
          const saved = aiGateway.setByokKey(actorId, provider, apiKey);
          return reply(200, { ok: true, actorId, provider, ...saved });
        }
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/branding") {
        if (!branding) {
          return reply(503, { error: "Branding store is not configured" });
        }
        if (req.method === "GET") {
          return reply(200, { ok: true, ...branding.getPublicPayload() });
        }
        if (req.method === "PUT" || req.method === "PATCH") {
          const data = await readBody(req);
          const actorTag =
            principal.actorId ||
            (principal.source === "bearer" ? "owner" : "local-owner");
          const updatedBy =
            typeof data.updatedBy === "string" && data.updatedBy.trim()
              ? data.updatedBy.trim()
              : `admin:web:${actorTag}`;
          const updated = branding.updateBranding(data, { updatedBy });
          return reply(200, { ok: true, ...updated });
        }
        return reply(405, { error: "Method not allowed" });
      }

      if (pathname === "/api/host/branding/logo") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!branding) {
          return reply(503, { error: "Branding store is not configured" });
        }
        const data = await readBody(req, 1024 * 1024);
        const actorTag =
          principal.actorId ||
          (principal.source === "bearer" ? "owner" : "local-owner");
        const updatedBy =
          typeof data.updatedBy === "string" && data.updatedBy.trim()
            ? data.updatedBy.trim()
            : `admin:web:${actorTag}`;
        const saved = branding.saveLogoBase64({
          dataBase64: data.dataBase64 || data.dataUrl || "",
          mimeType: data.mimeType || null,
          updatedBy,
        });
        return reply(200, { ok: true, ...saved });
      }

      if (pathname === "/api/host/branding/reset") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        if (!branding) {
          return reply(503, { error: "Branding store is not configured" });
        }
        const data = await readBody(req);
        const actorTag =
          principal.actorId ||
          (principal.source === "bearer" ? "owner" : "local-owner");
        const updatedBy =
          typeof data?.updatedBy === "string" && data.updatedBy.trim()
            ? data.updatedBy.trim()
            : `admin:web:${actorTag}`;
        const reset = branding.resetBranding({ updatedBy });
        return reply(200, { ok: true, ...reset });
      }

      if (pathname === "/api/host/admin-command") {
        if (req.method !== "POST") {
          return reply(405, { error: "Method not allowed" });
        }
        const data = await readBody(req);
        const commandText =
          typeof data.commandText === "string"
            ? data.commandText
            : typeof data.command === "string"
              ? data.command
              : typeof data.text === "string"
                ? data.text
                : "";
        const channel =
          typeof data.channel === "string" && data.channel.trim()
            ? data.channel.trim().toLowerCase()
            : "web";
        const explicitActorId =
          typeof data.actorId === "string" && data.actorId.trim()
            ? data.actorId.trim()
            : principal.source !== "bearer" && principal.actorId
              ? principal.actorId
              : null;
        const explicitExternalId =
          data.externalId !== undefined &&
          data.externalId !== null &&
          String(data.externalId).trim()
            ? String(data.externalId).trim()
            : null;
        const trustedOwnerFallback =
          !explicitActorId &&
          !explicitExternalId &&
          channel === "web" &&
          (principal.source === "bearer" ||
            (principal.source === "adapter" &&
              canPerform(fleetRole, "admin.roles.assign")));

        const revokeActorFlow = async (
          targetActorId,
          { reason, callerActorId = null } = {},
        ) => {
          const result = await actors.revokeActor(targetActorId, {
            reason,
            callerActorId,
          });
          if (surfaces && surfaces.listSurfaces({ actorId: targetActorId }).length > 0) {
            await surfaces.teardownActorSurfaces(targetActorId, { reason });
          }
          if (sessions && typeof sessions.cancelActorSessions === "function") {
            try {
              await sessions.cancelActorSessions(targetActorId, { reason });
            } catch {}
          }
          if (checkins && typeof checkins.listCheckins === "function") {
            try {
              const listed = checkins.listCheckins({
                actorId: targetActorId,
                scope: "company",
              });
              for (const item of listed?.checkins || []) {
                if (item?.status === "active") {
                  try {
                    checkins.updateCheckin(
                      item.id,
                      { status: "paused" },
                      { actorId: targetActorId },
                    );
                  } catch {}
                }
              }
            } catch {}
          }
          return result;
        };

        const result = await executeAdminCommand({
          commandText,
          actorId: explicitActorId,
          channel,
          externalId: explicitExternalId,
          trustedOwnerFallback,
          deps: {
            actors,
            sandboxes,
            surfaces,
            aiGateway,
            sessions,
            checkins,
            branding,
            companyControlPlane,
            publicOrigin,
            env,
            revokeActorFlow,
          },
        });
        return reply(result.status || (result.ok ? 200 : 400), result);
      }

      if (pathname === "/api/host/events" && req.method === "GET") {
        const turnId = url.searchParams.get("turn");
        const conversationId = url.searchParams.get("conversationId");
        let turn = turnId ? sessions.turns.get(turnId) : null;
        if (!turn && conversationId)
          turn = await sessions.restoreTurn(conversationId);
        if (!turn) return reply(404, { error: "No active turn" });
        eventStream(
          req,
          res,
          turn.session || conversationId || null,
          turn,
          sessions,
          { replay: url.searchParams.get("replay") === "1" },
        );
        return true;
      }

      return reply(405, { error: "Method not allowed" });
    } catch (error) {
      if (error?.code === "StaleExecutionGeneration") {
        return reply(409, {
          error: error.message,
          code: error.code,
          contractId: error.contractId,
          providedGeneration: error.providedGeneration,
          activeGeneration: error.activeGeneration,
        });
      }
      sendError(res, error);
      return true;
    }
  };
}
