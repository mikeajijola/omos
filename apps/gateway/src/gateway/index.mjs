import os from "node:os";
import path from "node:path";
import { NativePool } from "./native-client.mjs";
import { BackgroundService } from "./background-service.mjs";
import { SessionService, deriveConversationTopicTitle } from "./session-service.mjs";
import { ThreadRepoStore } from "./thread-repo.mjs";
import { createGatewayAuth } from "./auth.mjs";
import { createGatewayHandler } from "./routes.mjs";
import { K8sSandboxDispatcher } from "./sandbox-dispatcher.mjs";
import { ActorMintService } from "./actor-mint.mjs";
import { SurfaceLifecycleManager } from "./surface-lifecycle.mjs";
import { IdentityRouter } from "./identity-router.mjs";
import { createAiGateway } from "./ai-gateway.mjs";
import { createCheckinScheduler } from "./checkin-scheduler.mjs";
import { createPersonalDocumentStore } from "./personal-documents.mjs";
import { createBrandingStore } from "./branding-store.mjs";
import {
  CompanyControlPlane,
  createCompanyControlPlane,
} from "./company-control-plane.mjs";
import { sanitizeWorkObjective } from "./work-status.mjs";

// The standalone, channel-agnostic layer in front of omos. It owns the native
// host pool, durable thread-repository state, control-plane primitives
// (sandbox dispatcher, actor minting, & identity router), and session/background
// services, and exposes an HTTP `handle` that every channel adapter (browser UI,
// chat channels, CLI) mounts. It serves no HTML, cookies or CSP; those belong to
// the browser adapter.
export async function createGateway({
  binary,
  project,
  cacheRoot,
  repoDir = null,
  controlPlaneStateDir = null,
  env = process.env,
  token = null,
  publicOrigin = null,
  maxBranchRunners,
  idleTimeoutMs,
  busyRetryDelayMs = null,
  createClient = null,
  fetchImpl = globalThis.fetch,
  sandboxDispatcher = null,
  actorMint = null,
  surfaceLifecycle = null,
  identityRouter = null,
  aiGateway = null,
  aiUpstreamFetch = null,
  wildcardAppHost = null,
  appTicketSecret = null,
  disableOwnerWorkspaceAccess = undefined,
  onActorRevoke = null,
  offboardWebhookUrl = null,
  k8sTransport = null,
  brandingStore = null,
  companyControlPlane = undefined,
}) {
  const native = new NativePool({
    binary,
    project,
    env,
    maxBranchRunners,
    idleTimeoutMs,
    createClient,
  });
  try {
    const repos = new ThreadRepoStore({ repoDir, env });
    const background = new BackgroundService(native);
    const sessions = new SessionService(native, {
      background,
      repos,
      env,
      fetchImpl,
      busyRetryDelayMs,
    });
    const resolvedControlPlaneDir =
      controlPlaneStateDir ||
      env?.OMOS_CONTROL_PLANE_DIR ||
      (cacheRoot
        ? path.join(cacheRoot, "control-plane")
        : repoDir
          ? path.join(path.dirname(repoDir), "control-plane")
          : path.join(env?.HOME || os.homedir(), ".fx", "control-plane"));
    const sandboxes =
      sandboxDispatcher ||
      new K8sSandboxDispatcher({
        env,
        stateDir: resolvedControlPlaneDir,
        ...(k8sTransport ? { transport: k8sTransport } : {}),
      });
    const surfaces =
      surfaceLifecycle ||
      new SurfaceLifecycleManager({
        stateDir: resolvedControlPlaneDir,
        env,
        ...(k8sTransport ? { transport: k8sTransport } : {}),
      });
    const resolvedCheckins = createCheckinScheduler({
      stateDir: resolvedControlPlaneDir,
    });
    resolvedCheckins.start();
    const resolvedBranding =
      brandingStore ||
      createBrandingStore({
        stateDir: resolvedControlPlaneDir,
        env,
      });
    const shouldAutoCompanyControlPlane =
      companyControlPlane !== false &&
      env?.OMOS_COMPANY_CONTROL_PLANE !== "0" &&
      (Boolean(companyControlPlane) ||
        !createClient ||
        env?.OMOS_COMPANY_CONTROL_PLANE === "1");
    const resolvedCompanyControlPlane =
      companyControlPlane && typeof companyControlPlane === "object"
        ? companyControlPlane
        : shouldAutoCompanyControlPlane
          ? createCompanyControlPlane({ binary, env })
          : null;
    if (
      resolvedCompanyControlPlane?.enabled &&
      typeof resolvedCompanyControlPlane.start === "function"
    ) {
      try {
        await resolvedCompanyControlPlane.start();
      } catch (err) {
        console.warn(
          `[gateway] CompanyControlPlane start warning: ${err?.message || err}`,
        );
      }
    }
    const resolvedAuthRevokeUrl =
      typeof env?.AUTH_REVOKE_WEBHOOK_URL === "string" &&
      env.AUTH_REVOKE_WEBHOOK_URL.trim()
        ? env.AUTH_REVOKE_WEBHOOK_URL.trim()
        : typeof env?.TELEGRAM_AUTH_URL === "string" &&
            env.TELEGRAM_AUTH_URL.trim()
          ? "http://telegram-bot:8090/internal/actor-revoked"
          : null;
    const resolvedGatewayBearer =
      (typeof token === "string" && token.trim() ? token.trim() : null) ||
      (typeof env?.OMOS_GATEWAY_TOKEN === "string" &&
      env.OMOS_GATEWAY_TOKEN.trim()
        ? env.OMOS_GATEWAY_TOKEN.trim()
        : null);
    const combinedOnRevoke = async (revokeEvent) => {
      const revokedActorId = revokeEvent?.actorId;
      const revokeReason = revokeEvent?.reason || "actor_revoked";
      await surfaces.teardownActorSurfaces(revokedActorId, {
        reason: revokeReason,
      });
      // Pause any active company check-ins assigned to the revoked actor cleanly
      // (without touching private local check-ins).
      if (resolvedCheckins && revokedActorId) {
        try {
          const listed = resolvedCheckins.listCheckins({
            actorId: revokedActorId,
            scope: "company",
          });
          for (const item of listed?.checkins || []) {
            if (item?.status === "active") {
              try {
                resolvedCheckins.updateCheckin(
                  item.id,
                  { status: "paused" },
                  { actorId: revokedActorId },
                );
              } catch {}
            }
          }
        } catch {}
      }
      // Cancel any active or queued sessions belonging to the revoked actor.
      if (
        revokedActorId &&
        typeof sessions.cancelActorSessions === "function"
      ) {
        try {
          await sessions.cancelActorSessions(revokedActorId, {
            reason: revokeReason,
          });
        } catch {}
      }
      // Best-effort instant push invalidation to the auth proxy / telegram-bot
      // so revoked employees' browser sessions & caches drop immediately.
      if (resolvedAuthRevokeUrl && typeof fetchImpl === "function") {
        try {
          await fetchImpl(resolvedAuthRevokeUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-omos-event": "actor.revoked",
              ...(resolvedGatewayBearer
                ? { authorization: `Bearer ${resolvedGatewayBearer}` }
                : {}),
            },
            body: JSON.stringify({
              actorId: revokedActorId,
              grantEpoch: revokeEvent?.grantEpoch,
              reason: revokeReason,
            }),
            ...(typeof AbortSignal?.timeout === "function"
              ? { signal: AbortSignal.timeout(2000) }
              : {}),
          });
        } catch {
          // Best-effort push invalidation never fails actor revocation.
        }
      }
      if (typeof onActorRevoke === "function") {
        await onActorRevoke(revokeEvent);
      }
    };
    const actors =
      actorMint ||
      new ActorMintService({
        stateDir: resolvedControlPlaneDir,
        sandboxDispatcher: sandboxes,
        env,
        onMint:
          resolvedCompanyControlPlane?.enabled &&
          typeof resolvedCompanyControlPlane.ensureActorPromotionConfig ===
            "function"
            ? (minted) =>
                resolvedCompanyControlPlane.ensureActorPromotionConfig(
                  minted.actorId,
                  {
                    name: minted.name,
                    role: minted.role,
                    fleetRole: minted.fleetRole,
                  },
                )
            : null,
        onRevoke: combinedOnRevoke,
        offboardWebhookUrl,
        fetchImpl,
      });
    const resolvedIdentityRouter =
      identityRouter ||
      new IdentityRouter({
        stateDir: resolvedControlPlaneDir,
        env,
        actors,
        signingSecret: appTicketSecret,
        wildcardPattern: wildcardAppHost,
        primaryOrigin: publicOrigin,
        disableOwnerWorkspaceAccess,
      });
    const resolvedAiGateway =
      aiGateway ||
      createAiGateway({
        stateDir: resolvedControlPlaneDir,
        env,
        ...(aiUpstreamFetch ? { upstreamFetch: aiUpstreamFetch } : {}),
        verifyActor: (actorId, grantEpoch) => {
          const rec = actors.getActor(actorId);
          if (!rec) return { valid: false, reason: "actor_not_found" };
          if (rec.status !== "active")
            return { valid: false, reason: "actor_revoked" };
          if (
            Number.isFinite(grantEpoch) &&
            Number(rec.grantEpoch) !== Number(grantEpoch)
          )
            return { valid: false, reason: "grant_superseded" };
          return {
            valid: true,
            actor: {
              actorId: rec.actorId,
              role: rec.role,
              fleetRole: rec.fleetRole,
              grantEpoch: rec.grantEpoch,
              spendQuotaUsd:
                rec.spendQuotaUsd ?? rec.grant?.spendQuotaUsd ?? null,
              tokenBudget: rec.tokenBudget ?? rec.grant?.tokenBudget ?? null,
            },
          };
        },
      });
    if (typeof sessions.setAiGateway === "function") {
      sessions.setAiGateway(resolvedAiGateway);
    }
    if (typeof sessions.setActors === "function") {
      sessions.setActors(actors);
    }
    if (
      typeof sessions.setCompanyControlPlane === "function" &&
      resolvedCompanyControlPlane
    ) {
      sessions.setCompanyControlPlane(resolvedCompanyControlPlane);
    }
    if (
      typeof native.setCompanyControlPlane === "function" &&
      resolvedCompanyControlPlane
    ) {
      native.setCompanyControlPlane(resolvedCompanyControlPlane);
    }
    if (
      resolvedCompanyControlPlane?.enabled &&
      resolvedCompanyControlPlane.started &&
      typeof resolvedCompanyControlPlane.ensureActorPromotionConfig ===
        "function"
    ) {
      void (async () => {
        try {
          await resolvedCompanyControlPlane.ensureActorPromotionConfig(
            "local-owner",
            { name: "Workspace owner", role: "Owner", fleetRole: "owner" },
          );
          for (const actor of actors.listActors()) {
            if (actor?.status !== "active") continue;
            await resolvedCompanyControlPlane.ensureActorPromotionConfig(
              actor.actorId,
              {
                name: actor.name,
                role: actor.role,
                fleetRole: actor.fleetRole,
              },
            );
          }
        } catch (err) {
          console.warn(
            `[gateway] CompanyControlPlane actor promotion backfill warning: ${err?.message || err}`,
          );
        }
      })();
    }
    if (typeof sessions.setRunnerMode === "function" && sandboxes?.runnerMode) {
      sessions.setRunnerMode(sandboxes.runnerMode);
    }
    const resolvedPersonalDocuments = createPersonalDocumentStore({
      rootDir: project || env?.OMOS_WORKSPACE || resolvedControlPlaneDir,
    });
    if (typeof sessions.setPersonalDocuments === "function") {
      sessions.setPersonalDocuments(resolvedPersonalDocuments);
    }
    // Wire live background worker lifecycle into the autonomous "Just Happens" watcher.
    const seenWorkerStates = new Map();
    background.on("update", (worker) => {
      const taskId = worker?.record?.task;
      const state = worker?.record?.state;
      if (!taskId || !state) return;
      const prev = seenWorkerStates.get(taskId);
      const pendingCount = Array.isArray(worker.pending)
        ? worker.pending.length
        : 0;
      const sig = `${state}:${pendingCount}`;
      if (prev === sig) return;
      seenWorkerStates.set(taskId, sig);
      const title =
        sanitizeWorkObjective(worker.record?.objective || "") ||
        sanitizeWorkObjective(worker.record?.title || "") ||
        `Background task ${taskId}`;
      try {
        if (pendingCount > 0) {
          resolvedCheckins.recordWorkEvent({
            kind: "blocker_waiting",
            taskId,
            title,
            summary: worker.pending[0]?.prompt || "Waiting for your input.",
            urgent: true,
          });
        } else if (state === "starting" || state === "running") {
          resolvedCheckins.recordWorkEvent({
            kind: prev ? "task_progress" : "task_started",
            taskId,
            title,
            summary: worker.progress || `Task is ${state}.`,
          });
        } else if (state === "completed" || state === "accepted") {
          resolvedCheckins.recordWorkEvent({
            kind: "task_completed",
            taskId,
            title,
            summary: "Background task completed.",
          });
        }
      } catch {
        // Check-in observation never interrupts background worker delivery.
      }
    });

    // Wire live multi-thread session turns (Telegram branches, Web UI multi-step
    // work, and waiting blockers) into the autonomous "Just Happens" watcher so
    // omos proactively gets back to the user across different threads.
    const trackedTurns = new Map();
    const parseChannelTargetFromRepo = (repoId) => {
      if (typeof repoId !== "string") return null;
      const m = /^(?:dm|group):(-?\d+)$/.exec(repoId.trim());
      return m ? m[1] : null;
    };
    const buildSummaryExcerpt = (text, fallback) => {
      const clean = String(text || "")
        .replace(/\r?\n+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean) return fallback;
      return clean.length > 220 ? clean.slice(0, 217).trimEnd() + "…" : clean;
    };
    sessions.on("update", (turn, event) => {
      try {
        if (!turn?.id || !event?.data?.type) return;
        const evType = event.data.type;
        let state = trackedTurns.get(turn.id);
        if (!state) {
          state = {
            startedAtMs: Date.now(),
            toolCalls: 0,
            autoTracked: false,
            lastEventKey: "",
          };
          trackedTurns.set(turn.id, state);
          if (trackedTurns.size > 256) {
            trackedTurns.delete(trackedTurns.keys().next().value);
          }
        }
        if (evType === "tool_start") state.toolCalls += 1;
        const actorId = turn.actorId || "local-owner";
        const isBranchThread = Boolean(turn.branch && turn.branch !== "main");
        const isTelegramRepo = Boolean(parseChannelTargetFromRepo(turn.repoId));
        const channelTarget = parseChannelTargetFromRepo(turn.repoId);
        const topic =
          deriveConversationTopicTitle(turn.userMessage?.text || "", 80) ||
          turn.branchTitle ||
          "Active thread";
        const threadTitle = isBranchThread
          ? `[${turn.branchTitle || turn.branch}] ${topic}`
          : topic;
        const taskKey = `turn:${turn.session || turn.id}`;
        const elapsedMs = Date.now() - state.startedAtMs;

        // 1. Waiting for human input / approval -> immediate urgent proactive check-in
        if (evType === "input_required" && turn.status === "waiting") {
          const sig = `waiting:${turn.pending?.length || 1}`;
          if (state.lastEventKey !== sig) {
            state.lastEventKey = sig;
            state.autoTracked = true;
            const promptText =
              turn.pending?.[0]?.prompt ||
              "Your input or approval is needed to continue.";
            resolvedCheckins.recordWorkEvent({
              actorId,
              kind: "blocker_waiting",
              taskId: taskKey,
              conversationId: turn.session || null,
              title: threadTitle,
              summary: buildSummaryExcerpt(promptText, "Waiting for your input."),
              urgent: true,
              channel: "telegram",
              channelTarget,
            });
            resolvedCheckins.tick();
          }
          return;
        }

        // 2. Non-trivial work (separate branch thread OR >= 3 tools OR > 30s) ->
        //    attach a lightweight Auto Check-In visible on Calendar with backoff.
        if (
          !state.autoTracked &&
          turn.status === "running" &&
          (isBranchThread || state.toolCalls >= 3 || elapsedMs >= 30_000)
        ) {
          state.autoTracked = true;
          resolvedCheckins.recordWorkEvent({
            actorId,
            kind: "task_started",
            taskId: taskKey,
            conversationId: turn.session || null,
            title: threadTitle,
            summary: isBranchThread
              ? `Working on thread "${turn.branchTitle || turn.branch}" (${state.toolCalls} steps so far).`
              : `Working on multi-step request (${state.toolCalls} steps so far).`,
            channel: "telegram",
            channelTarget,
          });
          return;
        }

        // 3. Turn finished -> proactively get back to the user when it was a
        //    separate branch thread, a long Web UI multi-step run, or an
        //    auto-tracked task (skipping trivial quick replies on main Telegram
        //    so we never double-ping simple chat replies).
        if (evType === "turn_end") {
          trackedTurns.delete(turn.id);
          const shouldNotifyCompletion =
            isBranchThread ||
            state.autoTracked ||
            (!isTelegramRepo && (state.toolCalls >= 2 || elapsedMs >= 25_000));
          if (!shouldNotifyCompletion) return;

          if (turn.error) {
            resolvedCheckins.recordWorkEvent({
              actorId,
              kind: "blocker_waiting",
              taskId: taskKey,
              conversationId: turn.session || null,
              title: threadTitle,
              summary: buildSummaryExcerpt(
                `Thread stopped with an issue: ${turn.error}`,
                "Thread hit an error and needs attention.",
              ),
              urgent: true,
              channel: "telegram",
              channelTarget,
            });
          } else {
            resolvedCheckins.recordWorkEvent({
              actorId,
              kind: "task_completed",
              taskId: taskKey,
              conversationId: turn.session || null,
              title: threadTitle,
              summary: buildSummaryExcerpt(
                turn.text,
                "Finished working on this thread.",
              ),
              channel: "telegram",
              channelTarget,
            });
          }
          resolvedCheckins.tick();
        }
      } catch {
        // Proactive check-in observation never interrupts active sessions.
      }
    });
    const auth = createGatewayAuth({ token });
    const initResult = await native.request("initialize");
    if (Array.isArray(initResult?.capabilities)) {
      sessions.setNativeCapabilities(initResult.capabilities);
    }
    if (
      typeof sessions.setDefaultModel === "function" &&
      (initResult?.model || initResult?.provider)
    ) {
      sessions.setDefaultModel(initResult.model || null, initResult.provider || null);
    }
    const handle = createGatewayHandler({
      sessions,
      background,
      auth,
      sandboxes,
      actors,
      surfaces,
      identityRouter: resolvedIdentityRouter,
      aiGateway: resolvedAiGateway,
      checkins: resolvedCheckins,
      personalDocuments: resolvedPersonalDocuments,
      branding: resolvedBranding,
      companyControlPlane: resolvedCompanyControlPlane,
      publicOrigin,
      env,
    });
    const close = async () => {
      resolvedCheckins.stop();
      if (typeof resolvedCompanyControlPlane?.close === "function") {
        await resolvedCompanyControlPlane.close().catch(() => {});
      }
      if (typeof actors?.close === "function") actors.close();
      else if (typeof actors?.flushSync === "function") actors.flushSync();
      await native.close();
    };
    return {
      native,
      repos,
      sessions,
      background,
      sandboxes,
      actors,
      surfaces,
      identityRouter: resolvedIdentityRouter,
      aiGateway: resolvedAiGateway,
      checkins: resolvedCheckins,
      personalDocuments: resolvedPersonalDocuments,
      branding: resolvedBranding,
      companyControlPlane: resolvedCompanyControlPlane,
      auth,
      handle,
      close,
      tokenRequired: auth.required,
    };
  } catch (error) {
    await native.close().catch(() => {});
    throw error;
  }
}

export {
  NativeClient,
  NativePool,
  buildNativeEnv,
  CONTROL_PLANE_SECRET_ENV_KEYS,
  NATIVE_RUNTIME_ALLOWED_ENV_KEYS,
} from "./native-client.mjs";
export {
  CompanyControlPlane,
  createCompanyControlPlane,
  ACTOR_PROMOTION_ACTIONS,
  ACTOR_PROMOTION_PATHS,
  toCompanySafeIdentity,
} from "./company-control-plane.mjs";
export {
  ThreadRepoStore,
  TRUST_TIERS,
  normalizeTrustTier,
  trustTierRank,
  defaultTrustTierForChatType,
  extractSquashSummary,
  normalizeSender,
  normalizeChatType,
  senderDisplayName,
} from "./thread-repo.mjs";
export {
  routeInboundTurn,
  deriveBranchSlugAndTitle,
  normalizeBranchName,
  classifyWithWinnow,
  deterministicFallbackRoute,
} from "./branch-router.mjs";
export {
  K8sSandboxDispatcher,
  RUNNER_MODES,
  SANDBOX_TEMPLATES,
  StaleExecutionGenerationError,
  sanitizeK8sName,
  deterministicClaimName,
  resolveSandboxTemplate,
} from "./sandbox-dispatcher.mjs";
export {
  ActorMintService,
  ACTOR_ID_RE,
  GRANT_VERSION,
  BUNDLE_VERSION,
  ACTIVE_ACTIVITY_SOURCES,
  DEFAULT_ACTOR_SCHEDULE,
  canonicalJson,
  isRestrictedPath,
  buildScopedBundle,
} from "./actor-mint.mjs";
export {
  IdentityRouter,
  createIdentityRouter,
  FLEET_ROLES,
  FLEET_PERMISSIONS,
  APP_TICKET_SCOPE,
  APP_TICKET_PREFIX,
  DEFAULT_APP_TICKET_TTL_MS,
  normalizeFleetRole,
  parseDisableOwnerWorkspaceAccess,
  canPerform,
  parseWildcardAppHost,
  issueAppTicket,
  verifyAppTicket,
  buildAppRedirectUrl,
} from "./identity-router.mjs";
export {
  SurfaceLifecycleManager,
  SURFACE_TYPES,
  SURFACE_MODES,
  buildNeoSurfaceManifests,
  buildAndroidSurfaceManifests,
} from "./surface-lifecycle.mjs";
export { createGatewayAuth } from "./auth.mjs";
export { createGatewayHandler, eventStream } from "./routes.mjs";
export { send, readBody, errorStatus, sendError } from "./http.mjs";
export {
  BrandingStore,
  createBrandingStore,
  computeBrandCssVars,
  validateBrandingUrl,
  validateHexColor,
  detectLogoMagic,
  resolveWelcomeHeadline,
  resolveWelcomeSubtext,
  resolveChannelGreeting,
  MAX_LOGO_BYTES,
} from "./branding-store.mjs";
export { executeAdminCommand } from "./admin-omnichannel.mjs";
export {
  ensureActorNativeHome,
  resolveActorHomePaths,
  listProvisionedActorHomes,
  isScopedActorId,
  toSafeActorDirName,
  syncActorCompanyKeyToHome,
} from "./actor-workspace.mjs";
export {
  sanitizeWorkObjective,
  formatWorkTitle,
  resolveWorkStatus,
  resolveWorkSteps,
  shouldBypassWorkCache,
  formatWorkStatusLabel,
} from "./work-status.mjs";
