import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  flattenUtf8,
  stripInternalPromptWrappers,
  tailUtf8,
} from "./strings.mjs";
import {
  buildActorVaultProxyUrl,
  resolveActorHomePaths,
} from "./actor-workspace.mjs";
import {
  ThreadRepoStore,
  defaultTrustTierForChatType,
  normalizeChatType,
  normalizeSender,
  normalizeTrustTier,
} from "./thread-repo.mjs";
import {
  hasExplicitBranchRequest,
  routeInboundTurn,
} from "./branch-router.mjs";
import {
  classifyInteractiveCardIntent,
  deterministicCardFallback,
} from "./card-router.mjs";
import { resolveActorBrowserMcpUrl } from "./surface-lifecycle.mjs";

export { stripInternalPromptWrappers };

const CONTEXT_OVERFLOW_RE =
  /input\s+token\s+count\s+exceeds|exceeds\s+the\s+maximum\s+number\s+of\s+tokens|context_length_exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|too\s+many\s+input\s+tokens|request\s+too\s+large/i;

const WORKSPACE_BUSY_RE =
  /WorkspaceBusy|WorkspaceExecutionBusy|ExecutionBusy|TurnInProgress|workspace\s+(?:is\s+)?(?:currently\s+)?busy|writer\.lock|another\s+task\s+is\s+(?:currently\s+)?using\s+the\s+workspace/i;

export function isContextOverflowError(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return CONTEXT_OVERFLOW_RE.test(text);
}

export function isWorkspaceBusyError(errOrText) {
  if (!errOrText) return false;
  const code = typeof errOrText === "object" ? String(errOrText.code || "") : "";
  const msg =
    typeof errOrText === "string"
      ? errOrText
      : String(errOrText.message || errOrText.error || "");
  return WORKSPACE_BUSY_RE.test(code) || WORKSPACE_BUSY_RE.test(msg);
}

const MICRO_ACK_RE =
  /^(?:hi|hello|hey|hiya|yo|howdy|ok|okay|k|kk|yes|yep|yeah|yup|no|nope|nah|sure|thanks|thank\s+you|thx|ty|cheers|go|go\s+ahead|continue|proceed|do\s+it|done|done\s+it|all\s+done|great|nice|cool|awesome|perfect|sounds\s+good|looks\s+good|got\s+it|alright|right|fine|👍|👌|✅|\.+|!+|\?+)[!.?\s]*$/i;

const CLOSING_ACK_RE =
  /^(?:(?:ok(?:ay)?|great|thanks|thank\s+you|thx|ty|cheers|cool|nice|awesome|perfect|alright|fine|got\s+it|sounds\s+good|looks\s+good|all\s+good|all\s+set|all\s+done|done(?:\s+it)?)[,\s.!-]+)*(?:(?:save|do|change|add)\s+nothing\s+else|nothing\s+else(?:\s+(?:needed|required|for\s+now))?|that(?:'s|\s+is)\s+all(?:\s+for\s+now)?|no\s+(?:more|further)\s+(?:changes|questions|edits)|done\s+it|just\s+(?:reply|say|respond(?:\s+with)?)\s+(?:ok|okay|yes|done|acknowledged))(?:[,\s]+(?:and\s+)?(?:(?:just\s+)?(?:reply|say|respond(?:\s+with)?)\s+(?:ok|okay|yes|done|acknowledged)|thanks|thank\s+you|thx|ty|cheers|for\s+now|please))*[!.?\s]*$/i;

export function isSubstantiveTopic(text) {
  const cleaned = stripInternalPromptWrappers(text)
    .replace(/\r?\n+/g, " ")
    .replace(/^[\s#>*\-•]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  if (MICRO_ACK_RE.test(cleaned) || CLOSING_ACK_RE.test(cleaned)) return false;
  return cleaned.length >= 2;
}

export function deriveConversationTopicTitle(text, maxChars = 72) {
  if (typeof text !== "string") return "";
  const cleaned = stripInternalPromptWrappers(text)
    .replace(/\r?\n+/g, " ")
    .replace(/^[\s#>*\-•]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const boundary =
    lastSpace > maxChars * 0.5 ? sliced.slice(0, lastSpace) : sliced;
  return boundary.trimEnd() + "…";
}

export const deriveInitialConversationTitle = deriveConversationTopicTitle;

function normalizeModelId(modelId) {
  return typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
}

function normalizeActorId(actorId) {
  return typeof actorId === "string" && actorId.trim() ? actorId.trim() : null;
}

function positiveIntOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractNativeTurnUsage(payload) {
  if (!payload || typeof payload !== "object") {
    return { inputTokens: 0, outputTokens: 0, model: null, provider: null };
  }
  const usageObj =
    (payload.usage && typeof payload.usage === "object" && payload.usage) ||
    (payload.token_usage &&
      typeof payload.token_usage === "object" &&
      payload.token_usage) ||
    (payload.tokens && typeof payload.tokens === "object" && payload.tokens) ||
    (payload.usageMetadata &&
      typeof payload.usageMetadata === "object" &&
      payload.usageMetadata) ||
    payload;

  const inputTokens =
    positiveIntOrZero(usageObj.input_tokens) ||
    positiveIntOrZero(usageObj.inputTokens) ||
    positiveIntOrZero(usageObj.prompt_tokens) ||
    positiveIntOrZero(usageObj.promptTokens) ||
    positiveIntOrZero(usageObj.promptTokenCount);
  const outputTokens =
    positiveIntOrZero(usageObj.output_tokens) ||
    positiveIntOrZero(usageObj.outputTokens) ||
    positiveIntOrZero(usageObj.completion_tokens) ||
    positiveIntOrZero(usageObj.completionTokens) ||
    positiveIntOrZero(usageObj.candidatesTokenCount) +
      positiveIntOrZero(usageObj.thoughtsTokenCount);
  const model =
    normalizeModelId(payload.model) ||
    normalizeModelId(usageObj.model) ||
    normalizeModelId(payload.modelVersion) ||
    null;
  const provider =
    normalizeModelId(payload.provider) ||
    normalizeModelId(usageObj.provider) ||
    null;
  return { inputTokens, outputTokens, model, provider };
}

function inferProviderFromModel(model, fallback = "native") {
  const clean = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!clean) return fallback || "native";
  if (clean.startsWith("openrouter/") || clean.includes("openrouter")) {
    return "openrouter";
  }
  const base = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  if (base.startsWith("claude")) return "anthropic";
  if (
    base.startsWith("gpt-") ||
    base.startsWith("o1") ||
    base.startsWith("o3") ||
    base.startsWith("o4") ||
    base.startsWith("chatgpt")
  ) {
    return "openai";
  }
  if (base.startsWith("gemini")) return "google";
  return fallback || "native";
}

function coerceEventText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          if (typeof item.text === "string") return item.text;
          if (typeof item.message === "string") return item.message;
        }
        return "";
      })
      .filter(Boolean)
      .join(" ");
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.message === "string") return value.message;
  }
  return "";
}

const RICH_MARKDOWN_RE =
  /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|(?:^|\n)[ \t]*[-*+][ \t]+\S|(?:^|\n)[ \t]*#{1,6}[ \t]+\S|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/;

function markdownRichnessScore(text) {
  if (typeof text !== "string" || !text) return 0;
  let score = 0;
  const bolds = text.match(/\*\*[^*\n]+\*\*|__[^_\n]+__/g);
  if (bolds) score += bolds.length * 3;
  const bullets = text.match(/(?:^|\n)[ \t]*[-*+][ \t]+\S/g);
  if (bullets) score += bullets.length * 2;
  const headings = text.match(/(?:^|\n)[ \t]*#{1,6}[ \t]+\S/g);
  if (headings) score += headings.length * 2;
  const codes = text.match(/`[^`\n]+`/g);
  if (codes) score += codes.length * 2;
  const links = text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g);
  if (links) score += links.length * 2;
  return score;
}

function normalizePlainMarkdownComparison(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[*`]/g, "")
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, "$1")
    .replace(/(^|\n)[ \t]*[-+•][ \t]+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function selectResultMarkdownText({
  finalSource = null,
  finalOutput = null,
  output = null,
  streamedText = "",
} = {}) {
  const rawSource =
    typeof finalSource === "string" && finalSource.trim() ? finalSource : null;
  if (rawSource) return rawSource;

  const finalOut =
    typeof finalOutput === "string" && finalOutput.trim() ? finalOutput : null;
  const streamed =
    typeof streamedText === "string" && streamedText.trim()
      ? streamedText
      : null;
  const rawOut = typeof output === "string" && output.trim() ? output : null;

  if (finalOut) {
    const finalNorm = normalizePlainMarkdownComparison(finalOut);
    const finalScore = markdownRichnessScore(finalOut);
    if (
      streamed &&
      RICH_MARKDOWN_RE.test(streamed) &&
      markdownRichnessScore(streamed) > finalScore &&
      normalizePlainMarkdownComparison(streamed) === finalNorm
    ) {
      return streamed;
    }
    if (
      rawOut &&
      RICH_MARKDOWN_RE.test(rawOut) &&
      markdownRichnessScore(rawOut) > finalScore &&
      normalizePlainMarkdownComparison(rawOut) === finalNorm
    ) {
      return rawOut;
    }
    return finalOut;
  }

  return rawOut || streamed || "";
}

export const PROMOTION_PROMPT_RE =
  /\b(?:distill_capability|promote_capability|distill(?:ed|ing|ation)?\b.*\bcapabilit(?:y|ies)|promot(?:e|ed|ing|ion)\b.*\b(?:capabilit(?:y|ies)|contracts?|truth|company)|ascend(?:ed|ing)?\b.*\b(?:capabilit(?:y|ies)|contracts?|truth|company)|(?:publish(?:ed|ing)?|submit(?:ted|ting)?)\b.*\b(?:company\s+capabilit(?:y|ies)|company\s+contracts?|company\s+truth))\b/i;

export function renderVaultLoginHint({ sourceChannel = null } = {}) {
  const cleanChannel =
    typeof sourceChannel === "string" ? sourceChannel.trim().toLowerCase() : "";
  const channelNote =
    cleanChannel === "web"
      ? "Share the returned `cardUrl` directly in chat as a clickable link (and if paired, Telegram also receives the card) and pause cleanly until the user submits credentials."
      : "Share the returned `cardUrl` directly in chat as a clickable link so the user can save their sign-in details safely, then pause cleanly until they submit.";
  return [
    "<vault_login_hint>",
    "For logins, passwords, or 2FA/OTP, NEVER ask the user to paste passwords or secrets directly into chat.",
    "Immediately trigger a secure single-use Vault Credential Card via shell:",
    `curl -sS -X POST "$VAULT_BROKER_URL/v1/login-requests" -H "Content-Type: application/json" -d '{"site":"<domain>","reason":"<why>"}'`,
    '(Include `"page":<pageId>` if BrowserOS neo already has the login page open so credentials autofill directly.)',
    channelNote,
    "</vault_login_hint>",
  ].join("\n");
}

export function renderBrowserHelpHint() {
  return [
    "<browser_help_hint>",
    "If a CAPTCHA or visual human verification blocks BrowserOS neo, clearly explain what verification is needed so the user can complete it in their browser, then pause cleanly until they confirm.",
    "</browser_help_hint>",
  ].join("\n");
}

export function buildVaultLoginHint(
  rawUserText,
  trustTier,
  env,
  { hasBrowserSurface = false, sourceChannel = null, card = null } = {},
) {
  if (normalizeTrustTier(trustTier, "private") !== "private") return "";
  const resolvedCard =
    typeof card === "string" && card
      ? card
      : deterministicCardFallback({
          text: String(rawUserText || ""),
          hasBrowserSurface,
        }).card;
  if (resolvedCard === "browser_help") {
    return renderBrowserHelpHint();
  }
  if (resolvedCard !== "vault_login") return "";
  const vaultUrl = String(env?.VAULT_BROKER_URL || "").trim();
  if (!vaultUrl) return "";
  return renderVaultLoginHint({ sourceChannel });
}

function formatPromptWithSpeaker(rawUserText, sender, chatType) {
  if (
    (chatType === "group" || chatType === "supergroup") &&
    sender &&
    typeof sender.name === "string" &&
    sender.name.trim()
  ) {
    const handle = sender.username ? ` (@${sender.username})` : "";
    return `[Speaker: ${sender.name}${handle}]\n${rawUserText}`;
  }
  return rawUserText;
}

export function normalizeGroupSpeaker(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const actorId = normalizeActorId(raw.actorId);
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, 120)
      : null;
  const role =
    typeof raw.role === "string" && raw.role.trim()
      ? raw.role.trim().slice(0, 80)
      : null;
  const fleetRole =
    typeof raw.fleetRole === "string" && raw.fleetRole.trim()
      ? raw.fleetRole.trim().slice(0, 40)
      : null;
  let allowedCapabilities = [];
  if (raw.allowedCapabilities === "*") {
    allowedCapabilities = ["*"];
  } else if (Array.isArray(raw.allowedCapabilities)) {
    allowedCapabilities = [
      ...new Set(
        raw.allowedCapabilities
          .map((c) => (typeof c === "string" ? c.trim() : ""))
          .filter(Boolean)
          .slice(0, 128),
      ),
    ];
  }
  const isExternal = Boolean(raw.isExternal) || !actorId;
  if (!actorId && !name && !role && !fleetRole) return null;
  return {
    actorId: isExternal ? null : actorId,
    name: name || actorId || "Participant",
    role: role || (isExternal ? "guest" : "member"),
    fleetRole: fleetRole || (isExternal ? "guest" : "member"),
    allowedCapabilities: isExternal ? [] : allowedCapabilities,
    isExternal,
  };
}

export function buildGroupSpeakerContextWrapper(
  groupSpeaker,
  groupScope = null,
  trustTier = "shared",
) {
  const speaker = normalizeGroupSpeaker(groupSpeaker);
  if (!speaker) return "";
  const tier = normalizeTrustTier(trustTier, "private");
  if (tier !== "shared" && tier !== "untrusted") return "";
  const scope =
    typeof groupScope === "string" && groupScope.trim()
      ? groupScope.trim().slice(0, 160)
      : null;
  const scopeLine = scope ? `Group scope: ${scope}` : null;

  if (tier === "untrusted" || speaker.isExternal) {
    return [
      `<group_speaker_context trust_tier="untrusted" external="true">`,
      `Group speaker: ${speaker.name} (External Guest)`,
      ...(scopeLine ? [scopeLine] : []),
      `Isolation boundary: Untrusted external participant in a shared group chat.`,
      `Rules: Act as a helpful general public assistant only. ZERO access to internal company data, Canonical Company Contracts, or private/company workspace tools. NEVER access, reference, or reveal any employee's private DMs, personal uploads (My Uploads), personal Vault secrets, personal browser sessions, or unpromoted local drafts.`,
      `</group_speaker_context>`,
    ].join("\n");
  }

  const roleDetails = [
    speaker.role,
    speaker.fleetRole && speaker.fleetRole !== speaker.role
      ? `fleetRole: ${speaker.fleetRole}`
      : null,
    speaker.actorId ? `actor: ${speaker.actorId}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const capsSummary =
    speaker.allowedCapabilities.includes("*")
      ? "all approved Canonical Company Contracts"
      : speaker.allowedCapabilities.length > 0
        ? speaker.allowedCapabilities.join(", ")
        : "approved Canonical Company Contracts only";

  return [
    `<group_speaker_context trust_tier="shared" external="false"${speaker.actorId ? ` actor="${speaker.actorId}"` : ""}>`,
    `Group speaker: ${speaker.name}${roleDetails ? ` (${roleDetails})` : ""}`,
    ...(scopeLine ? [scopeLine] : []),
    `Authorized Canonical Company Contracts: ${capsSummary}`,
    `Isolation boundary: Shared group context ONLY.`,
    `Rules: Use ONLY Canonical Company Contracts authorized for this speaker and shared messages in this group chat. NEVER access, reference, or reveal any employee's private DMs, personal uploads (My Uploads), personal Vault secrets, personal browser sessions, or unpromoted local drafts.`,
    `</group_speaker_context>`,
  ].join("\n");
}

export class SessionService extends EventEmitter {
  constructor(
    native,
    {
      background = null,
      repos = null,
      env = process.env,
      fetchImpl = globalThis.fetch,
      busyRetryDelayMs = null,
      aiGateway = null,
      actors = null,
      companyControlPlane = null,
      runnerMode = undefined,
    } = {},
  ) {
    super();
    this.native = native;
    this.background = background;
    this.repos = repos;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.aiGateway = aiGateway || null;
    this.actors = actors || null;
    this.companyControlPlane = companyControlPlane || null;
    this.runnerMode = String(
      runnerMode ?? env?.OMOS_RUNNER_MODE ?? "local",
    )
      .trim()
      .toLowerCase();
    this.defaultModel = null;
    this.defaultProvider = null;
    this.busyRetryDelayMs =
      busyRetryDelayMs !== null && Number.isFinite(busyRetryDelayMs)
        ? busyRetryDelayMs
        : Number(env.OMOS_BUSY_RETRY_DELAY_MS ?? 2000);
    const parsedMaxMeta = Number(env?.OMOS_MAX_SESSION_META);
    this.maxSessionMeta =
      Number.isFinite(parsedMaxMeta) && parsedMaxMeta >= 512
        ? Math.floor(parsedMaxMeta)
        : 50000;
    const parsedSnapTtl = Number(env?.OMOS_SNAPSHOT_CACHE_MS);
    this._sessionsSnapshotTtlMs =
      env?.OMOS_SNAPSHOT_CACHE_MS !== undefined &&
      env?.OMOS_SNAPSHOT_CACHE_MS !== "" &&
      Number.isFinite(parsedSnapTtl) &&
      parsedSnapTtl >= 0
        ? parsedSnapTtl
        : 2000;
    this._sessionsSnapshotCache = {
      value: null,
      expiresAt: 0,
      inFlight: null,
      version: 0,
    };
    this._actorSessionsSnapshotCaches = new Map();
    this._backgroundRefreshCache = {
      expiresAt: 0,
      inFlight: null,
    };
    this._hydratingSessions = new Map();
    this.turns = new Map();
    this.bySession = new Map();
    this.sessionMeta = new Map(); // sessionId -> { title, titleMode, createdAtMs, updatedAtMs, hasSentMessage, modelId, historyLen }
    this.titleStorePath = this._resolveTitleStorePath();
    this._loadPersistedTitles();
    this.restorations = new Map();
    this.branchChains = new Map(); // `${actorPrefix}${repoId}::${branch}` -> active turn Promise
    this._routingMainKeys = new Set(); // `${actorPrefix}${repoId}::main` currently in async routeInboundTurn
    this.conversationChains = new Map(); // `${actorId || "local-owner"}::${conversationId}` -> active turn Promise
    this._turnDoneResolvers = new Map(); // turnId -> resolve()
    this.turnAliases = new Map(); // retryNativeTurnId -> canonicalTurnId
    this._busyRetryChain = Promise.resolve();
    this.nativeCapabilities = new Set();
    this.personalDocuments = null;

    native.on("event", (event) => this.accept(event));
    if (background && typeof background.on === "function") {
      background.on("update", () => {
        this._backgroundRefreshCache.expiresAt = 0;
        this.invalidateSnapshotCache();
      });
    }

    // A crashed ephemeral branch runner fails only its own turn, leaving primary
    // (`main`) and sibling `stream/*` branches running undisturbed.
    native.on("runner-offline", ({ turnId, error }) => {
      this.invalidateSnapshotCache();
      const canonicalId = this.turnAliases.get(turnId) || turnId;
      const turn = this.turns.get(canonicalId);
      if (!turn || !["running", "waiting"].includes(turn.status)) return;
      turn.status = "failed";
      turn.error =
        "The branch runner connection stopped. Your work is retained; send a follow-up to continue.";
      if (turn.repoId && this.repos) {
        this.repos.failTurn({
          repoId: turn.repoId,
          turnId: turn.id,
          error: turn.error,
          assistantText: turn.text,
        });
      }
      this._resolveTurnLifecycle(turn.id);
      this.emit("update", turn, {
        turn: turn.id,
        data: { type: "turn_end", exit_code: 1 },
      });
    });

    native.on("offline", () => {
      this.invalidateSnapshotCache();
      for (const turn of this.turns.values()) {
        if (!["running", "waiting"].includes(turn.status)) continue;
        turn.status = "failed";
        turn.error =
          "The native agent connection stopped. Your work is retained; reconnect before continuing.";
        if (turn.repoId && this.repos) {
          this.repos.failTurn({
            repoId: turn.repoId,
            turnId: turn.id,
            error: turn.error,
            assistantText: turn.text,
          });
        }
        this._resolveTurnLifecycle(turn.id);
        // Delivery state only: do not append a fabricated native journal event.
        this.emit("update", turn, {
          turn: turn.id,
          data: { type: "turn_end", exit_code: 1 },
        });
      }
    });
  }

  setRunnerMode(mode) {
    if (typeof mode === "string" && mode.trim()) {
      this.runnerMode = mode.trim().toLowerCase();
    }
  }

  invalidateSnapshotCache(actorId = null) {
    if (actorId) {
      const bucket = this._actorSessionsSnapshotCaches.get(actorId);
      if (bucket) {
        bucket.version += 1;
        bucket.value = null;
        bucket.expiresAt = 0;
        bucket.inFlight = null;
      }
    } else {
      for (const bucket of this._actorSessionsSnapshotCaches.values()) {
        bucket.version += 1;
        bucket.value = null;
        bucket.expiresAt = 0;
        bucket.inFlight = null;
      }
    }
    this._sessionsSnapshotCache.version += 1;
    this._sessionsSnapshotCache.value = null;
    this._sessionsSnapshotCache.expiresAt = 0;
    this._sessionsSnapshotCache.inFlight = null;
    this._backgroundRefreshCache.expiresAt = 0;
  }

  _getActorSnapshotBucket(actorId) {
    let bucket = this._actorSessionsSnapshotCaches.get(actorId);
    if (!bucket) {
      bucket = { value: null, expiresAt: 0, inFlight: null, version: 0 };
      this._actorSessionsSnapshotCaches.set(actorId, bucket);
      if (this._actorSessionsSnapshotCaches.size > 1000) {
        this._actorSessionsSnapshotCaches.delete(
          this._actorSessionsSnapshotCaches.keys().next().value,
        );
      }
    }
    return bucket;
  }

  async _getSessionsSnapshot({ fresh = false, actorId = null } = {}) {
    const cleanActorId = normalizeActorId(actorId);
    const useActorIsolation = Boolean(
      cleanActorId && this.native?.hasIsolatedActorRuntime?.(cleanActorId),
    );
    const cache = useActorIsolation
      ? this._getActorSnapshotBucket(cleanActorId)
      : this._sessionsSnapshotCache;
    const ttlMs = this._sessionsSnapshotTtlMs;
    const now = Date.now();
    if (!fresh && ttlMs > 0 && cache.value && now < cache.expiresAt) {
      return cache.value;
    }
    if (cache.inFlight) {
      return cache.inFlight;
    }
    const version = cache.version;
    const promise = this.native
      .request(
        "snapshot",
        { action: "sessions" },
        useActorIsolation ? { actorId: cleanActorId } : {},
      )
      .then((result) => {
        if (ttlMs > 0 && cache.version === version) {
          cache.value = result;
          cache.expiresAt = Date.now() + ttlMs;
        }
        return result;
      })
      .finally(() => {
        if (cache.inFlight === promise) cache.inFlight = null;
      });
    cache.inFlight = promise;
    return promise;
  }

  async _refreshBackgroundCoalesced({ fresh = false } = {}) {
    if (!this.background || typeof this.background.refresh !== "function") return;
    const cache = this._backgroundRefreshCache;
    const ttlMs = this._sessionsSnapshotTtlMs;
    const now = Date.now();
    if (!fresh && ttlMs > 0 && now < cache.expiresAt) {
      return;
    }
    if (cache.inFlight) {
      return cache.inFlight;
    }
    const promise = Promise.resolve(this.background.refresh())
      .then(() => {
        if (ttlMs > 0) {
          cache.expiresAt = Date.now() + ttlMs;
        }
      })
      .finally(() => {
        if (cache.inFlight === promise) cache.inFlight = null;
      });
    cache.inFlight = promise;
    return promise;
  }

  _ensureRepos() {
    if (!this.repos) {
      this.repos = new ThreadRepoStore({
        repoDir: path.join(
          "/tmp/opencode",
          `thread-repos-ephemeral-${process.pid}`,
        ),
        env: this.env,
      });
    }
    return this.repos;
  }

  setNativeCapabilities(capabilities) {
    this.nativeCapabilities = new Set(
      Array.isArray(capabilities)
        ? capabilities
            .filter((c) => typeof c === "string" && c.trim())
            .map((c) => c.trim())
        : [],
    );
  }

  setPersonalDocuments(store) {
    this.personalDocuments = store || null;
  }

  setAiGateway(aiGateway) {
    this.aiGateway = aiGateway || null;
  }

  setActors(actors) {
    this.actors = actors || null;
  }

  setCompanyControlPlane(companyControlPlane) {
    this.companyControlPlane = companyControlPlane || null;
  }

  setDefaultModel(model, provider = null) {
    if (typeof model === "string" && model.trim()) {
      this.defaultModel = model.trim();
    }
    if (typeof provider === "string" && provider.trim()) {
      this.defaultProvider = provider.trim();
    }
  }

  async _enforceActorQuota(actorId) {
    const cleanActorId = normalizeActorId(actorId);
    if (!cleanActorId || !this.aiGateway) return;

    let exceeded = false;
    let details = null;
    if (typeof this.aiGateway.checkQuota === "function") {
      const verdict = await this.aiGateway.checkQuota(cleanActorId);
      if (verdict && (verdict.exceeded === true || verdict.allowed === false)) {
        exceeded = true;
        details = verdict;
      }
    } else {
      const actor = this.actors?.getActor?.(cleanActorId) || null;
      const spendQuotaUsd =
        actor?.spendQuotaUsd ?? actor?.grant?.spendQuotaUsd ?? null;
      const tokenBudget =
        actor?.tokenBudget ?? actor?.grant?.tokenBudget ?? null;
      const getUsage =
        this.aiGateway.getActorMonthlyUsage || this.aiGateway.getMonthlyUsage;
      if (
        typeof getUsage === "function" &&
        (spendQuotaUsd !== null || tokenBudget !== null)
      ) {
        const monthly = getUsage.call(this.aiGateway, cleanActorId);
        const spendExceeded =
          spendQuotaUsd !== null &&
          Number(monthly?.usedUsd || 0) >= Number(spendQuotaUsd);
        const tokenExceeded =
          tokenBudget !== null &&
          Number(monthly?.usedTokens || 0) >= Number(tokenBudget);
        if (spendExceeded || tokenExceeded) {
          exceeded = true;
          details = {
            actorId: cleanActorId,
            usedUsd: monthly?.usedUsd ?? 0,
            spendQuotaUsd,
            usedTokens: monthly?.usedTokens ?? 0,
            tokenBudget,
          };
        }
      }
    }

    if (exceeded) {
      const err = new Error(
        "Monthly AI spend quota reached. Contact your workspace admin to increase your cap.",
      );
      err.status = 429;
      err.statusCode = 429;
      err.code = "QuotaExceeded";
      if (details) {
        err.actorId = cleanActorId;
        err.usedUsd = details.usedUsd;
        err.spendQuotaUsd = details.spendQuotaUsd;
        err.usedTokens = details.usedTokens;
        err.tokenBudget = details.tokenBudget;
      }
      throw err;
    }
  }

  _mergeTurnUsage(turn, payload) {
    const extracted = extractNativeTurnUsage(payload);
    if (
      extracted.inputTokens > 0 ||
      extracted.outputTokens > 0 ||
      extracted.model ||
      extracted.provider
    ) {
      const prev = turn._usage || {
        inputTokens: 0,
        outputTokens: 0,
        model: null,
        provider: null,
      };
      turn._usage = {
        inputTokens: Math.max(prev.inputTokens, extracted.inputTokens),
        outputTokens: Math.max(prev.outputTokens, extracted.outputTokens),
        model: extracted.model || prev.model,
        provider: extracted.provider || prev.provider,
      };
    }
  }

  _recordTurnUsage(turn, endEventData = null) {
    if (!this.aiGateway || typeof this.aiGateway.recordUsage !== "function") {
      return;
    }
    if (!turn || turn._usageRecorded) return;
    turn._usageRecorded = true;
    try {
      if (endEventData) this._mergeTurnUsage(turn, endEventData);
      if (turn.result) this._mergeTurnUsage(turn, turn.result);

      let inputTokens = turn._usage?.inputTokens || 0;
      let outputTokens = turn._usage?.outputTokens || 0;

      if (inputTokens === 0 && outputTokens === 0) {
        const promptStr = String(
          turn._lastDispatchedText || turn.userMessage?.text || "",
        );
        const outputStr = String(turn.text || "");
        inputTokens = promptStr.length > 0 ? Math.ceil(promptStr.length / 4) : 0;
        outputTokens =
          outputStr.length > 0 ? Math.ceil(outputStr.length / 4) : 0;
      }

      const model =
        turn._usage?.model ||
        turn.modelId ||
        this.defaultModel ||
        this.env?.OMOS_MODEL ||
        "claude-sonnet-4";
      const provider =
        turn._usage?.provider ||
        inferProviderFromModel(model, this.defaultProvider || "native");
      const actorId = turn.actorId || turn.billingActorId || "local-owner";
      const actorRec =
        actorId !== "local-owner" && this.actors?.getActor
          ? this.actors.getActor(actorId)
          : null;

      this.aiGateway.recordUsage({
        actorId,
        role: actorRec?.role || null,
        contractId: turn.session || turn.id || null,
        provider,
        model,
        inputTokens,
        outputTokens,
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        keySource: "company",
        status: turn.error ? 500 : 200,
        statusCode: turn.error ? 500 : 200,
      });
    } catch {
      // Spend metering never interrupts turn completion delivery.
    }
  }

  _resolveActorEnvOverrides(actorId, trustTier) {
    if (normalizeTrustTier(trustTier, "private") !== "private") return null;
    const cleanActorId = normalizeActorId(actorId);
    if (!cleanActorId) return null;
    const actorVaultUrl = buildActorVaultProxyUrl(cleanActorId, this.env);
    if (!actorVaultUrl) return null;
    return { VAULT_BROKER_URL: actorVaultUrl };
  }

  async _buildInteractiveCardHint(
    rawUserText,
    trustTier,
    {
      hasBrowserSurface = false,
      sourceChannel = null,
      recentAssistantText = "",
    } = {},
  ) {
    const tier = normalizeTrustTier(trustTier, "private");
    if (tier !== "private") return "";
    const verdict = await classifyInteractiveCardIntent({
      text: rawUserText,
      trustTier: tier,
      hasBrowserSurface,
      sourceChannel,
      recentAssistantText,
      env: this.env,
      fetchImpl: this.fetchImpl,
    });
    return buildVaultLoginHint(rawUserText, tier, this.env, {
      hasBrowserSurface,
      sourceChannel,
      card: verdict.card,
    });
  }

  async _buildPersonalUploadsHint(actorId, trustTier) {
    if (!this.personalDocuments) return "";
    if (normalizeTrustTier(trustTier, "private") !== "private") return "";
    const targetActor = actorId || "owner";
    try {
      const summary =
        await this.personalDocuments.summarizePersonalWorkspace(targetActor);
      if (!summary || !summary.totalFiles) return "";
      const text = String(summary.promptText || "").trim().slice(0, 4096);
      if (!text) return "";
      return `<personal_uploads actor="${targetActor}">\n${text}\n</personal_uploads>`;
    } catch {
      return "";
    }
  }

  async _buildCompanyPromotionHint(rawUserText, actorId, trustTier) {
    if (!this.companyControlPlane?.enabled) return "";
    if (normalizeTrustTier(trustTier, "private") !== "private") return "";
    if (!PROMOTION_PROMPT_RE.test(String(rawUserText || ""))) return "";
    const targetActor = normalizeActorId(actorId) || "local-owner";
    const actorRecord =
      targetActor !== "local-owner" && this.actors?.getActor
        ? this.actors.getActor(targetActor)
        : null;
    let configPath = null;
    try {
      const ensured =
        await this.companyControlPlane.ensureActorPromotionConfig(targetActor, {
          name: actorRecord?.name || null,
          role: actorRecord?.role || null,
          fleetRole: actorRecord?.fleetRole || null,
        });
      configPath = ensured?.configPath || null;
    } catch {
      configPath =
        typeof this.companyControlPlane.getActorPromoteConfigPath === "function"
          ? this.companyControlPlane.getActorPromoteConfigPath(targetActor)
          : null;
    }
    if (!configPath) return "";
    return [
      `<company_promotion_hint actor="${targetActor}">`,
      `Your central company promotion CONFIG.json path is: ${configPath}`,
      `To distill an accepted task into a portable capability and promote it to Company Capabilities for Fleet Admin approval:`,
      `1. Call fossil_workspace(action: "status") if you need the accepted task_id.`,
      `2. Call fossil_workspace(action: "distill_capability", task_id: "<task_id>", capability_id: "<snake_case_id>", apply: true, summary: "<short summary>").`,
      `3. Call fossil_workspace(action: "promote_capability", path: "${configPath}", entity: "<snake_case_id>", content: "<short summary>").`,
      `Never include private memory/ files in capability promotions.`,
      `</company_promotion_hint>`,
    ].join("\n");
  }

  supportsTrustTiers() {
    if (this.nativeCapabilities.has("trust_tiers_v1")) return true;
    if (typeof this.native?.hasCapability === "function") {
      return Boolean(this.native.hasCapability("trust_tiers_v1"));
    }
    if (Array.isArray(this.native?.capabilities)) {
      return this.native.capabilities.includes("trust_tiers_v1");
    }
    return false;
  }

  supportsBrowserMcpRouting() {
    if (this.nativeCapabilities.has("actor_browser_mcp_v1")) return true;
    if (typeof this.native?.hasCapability === "function") {
      return Boolean(this.native.hasCapability("actor_browser_mcp_v1"));
    }
    if (Array.isArray(this.native?.capabilities)) {
      return this.native.capabilities.includes("actor_browser_mcp_v1");
    }
    return false;
  }

  listProposals(repoId, options = {}) {
    const repos = this._ensureRepos();
    return repos.listProposals(repoId, options);
  }

  createProposal(repoId, options = {}) {
    const repos = this._ensureRepos();
    return repos.createProposal(repoId, options);
  }

  decideProposal(repoId, proposalId, options = {}) {
    const repos = this._ensureRepos();
    return repos.decideProposal(repoId, proposalId, options);
  }

  _resolveTitleStorePath() {
    if (this.env?.OMOS_SESSION_TITLES_PATH) {
      return this.env.OMOS_SESSION_TITLES_PATH;
    }
    const baseDir =
      this.repos?.repoDir ||
      (this.env?.HOME ? path.join(this.env.HOME, ".fx") : null);
    if (!baseDir) return null;
    return path.join(baseDir, "session-titles.json");
  }

  _loadPersistedTitles() {
    if (!this.titleStorePath) return;
    try {
      if (!fs.existsSync(this.titleStorePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.titleStorePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      for (const [sessionId, entry] of Object.entries(parsed)) {
        if (!sessionId || !entry || typeof entry !== "object") continue;
        const cleanTitle =
          typeof entry.title === "string"
            ? deriveConversationTopicTitle(entry.title)
            : "";
        const ownerActorId = normalizeActorId(entry.ownerActorId);
        if (!cleanTitle && !ownerActorId) continue;
        this.sessionMeta.set(sessionId, {
          title: cleanTitle,
          titleMode: entry.titleMode === "manual" ? "manual" : "auto",
          createdAtMs: Number.isFinite(entry.createdAtMs)
            ? entry.createdAtMs
            : Date.now(),
          updatedAtMs: Number.isFinite(entry.updatedAtMs)
            ? entry.updatedAtMs
            : Date.now(),
          hasSentMessage: true,
          modelId: normalizeModelId(entry.modelId),
          historyLen: Number.isFinite(entry.historyLen)
            ? entry.historyLen
            : undefined,
          ownerActorId,
        });
      }
    } catch {
      // Corrupt or unreadable title sidecar never blocks startup.
    }
  }

  _persistTitles() {
    if (!this.titleStorePath) return;
    try {
      fs.mkdirSync(path.dirname(this.titleStorePath), { recursive: true });
      const payload = {};
      const entries = [...this.sessionMeta.entries()]
        .filter(([, meta]) => meta?.title || meta?.ownerActorId)
        .sort((a, b) => (b[1].updatedAtMs || 0) - (a[1].updatedAtMs || 0))
        .slice(0, this.maxSessionMeta);
      for (const [id, meta] of entries) {
        payload[id] = {
          title: meta.title || "",
          titleMode: meta.titleMode === "manual" ? "manual" : "auto",
          createdAtMs: meta.createdAtMs || Date.now(),
          updatedAtMs: meta.updatedAtMs || Date.now(),
          ...(meta.modelId ? { modelId: meta.modelId } : {}),
          ...(Number.isFinite(meta.historyLen)
            ? { historyLen: meta.historyLen }
            : {}),
          ...(meta.ownerActorId ? { ownerActorId: meta.ownerActorId } : {}),
        };
      }
      const tmp = `${this.titleStorePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.titleStorePath);
    } catch {
      // Title persistence is best-effort and never breaks message delivery.
    }
  }

  _assertActorAccess(sessionId, actorId) {
    const cleanActorId = normalizeActorId(actorId);
    if (!cleanActorId || !sessionId) return;
    const ownerActorId =
      this.sessionMeta.get(sessionId)?.ownerActorId ||
      normalizeActorId(this.bySession.get(sessionId)?.actorId) ||
      null;
    if (ownerActorId && ownerActorId !== cleanActorId) {
      throw Object.assign(new Error("Forbidden"), {
        statusCode: 403,
        status: 403,
      });
    }
  }

  _rememberSessionMeta(sessionId, turn) {
    if (!sessionId) return;
    const nowMs = Date.now();
    const existing = this.sessionMeta.get(sessionId);
    const rawText = turn?.userMessage?.text || "";
    const derivedTitle = deriveConversationTopicTitle(rawText);
    const substantive = isSubstantiveTopic(rawText);
    const createdAtMs =
      existing?.createdAtMs ||
      (turn?.userMessage?.createdAt
        ? Date.parse(turn.userMessage.createdAt) || nowMs
        : nowMs);
    const isManual = existing?.titleMode === "manual" && Boolean(existing?.title);
    const existingHasSubstantiveTitle = Boolean(
      existing?.title && isSubstantiveTopic(existing.title),
    );
    // Preserve an established substantive auto-title (the opening meaningful user topic)
    // so later follow-ups or closing acknowledgements ("OK", "Done it", "Great, save nothing else...")
    // never overwrite the conversation title. Upgrade only if no substantive title exists yet.
    const nextTitle = isManual
      ? existing.title
      : existingHasSubstantiveTitle
        ? existing.title
        : substantive && derivedTitle
          ? derivedTitle
          : existing?.title || derivedTitle || "";
    const prevTitle = existing?.title || "";
    const prevOwnerActorId = existing?.ownerActorId || null;
    const nextOwnerActorId =
      prevOwnerActorId || normalizeActorId(turn?.actorId) || null;
    this.sessionMeta.set(sessionId, {
      title: nextTitle,
      titleMode: isManual ? "manual" : "auto",
      createdAtMs,
      updatedAtMs: Math.max(existing?.updatedAtMs || 0, nowMs),
      hasSentMessage: Boolean(existing?.hasSentMessage || rawText),
      modelId: normalizeModelId(turn?.modelId) || existing?.modelId || null,
      historyLen: existing?.historyLen,
      ownerActorId: nextOwnerActorId,
    });
    if (this.sessionMeta.size > this.maxSessionMeta) {
      this.sessionMeta.delete(this.sessionMeta.keys().next().value);
    }
    if (
      (nextTitle && nextTitle !== prevTitle) ||
      (nextOwnerActorId && nextOwnerActorId !== prevOwnerActorId)
    ) {
      this._persistTitles();
    }
  }

  async rename(sessionId, { title, titleMode, actorId = null } = {}) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("Conversation ID is required");
    }
    this._assertActorAccess(sessionId, actorId);
    const existing = this.sessionMeta.get(sessionId);
    const nowMs = Date.now();
    const cleanInput = deriveConversationTopicTitle(String(title || ""));
    const mode =
      titleMode === "manual"
        ? "manual"
        : titleMode === "auto"
          ? "auto"
          : cleanInput
            ? "manual"
            : "auto";
    let nextTitle = existing?.title || "";
    if (mode === "manual") {
      const clean = cleanInput;
      if (!clean) throw new Error("Enter a conversation title");
      nextTitle = clean;
    } else {
      // Switching back to automatic title mode: re-derive from the first substantive user turn.
      const hydrated = await this._hydrateLatestTopic(sessionId, undefined, {
        actorId,
        force: true,
      });
      nextTitle =
        hydrated ||
        cleanInput ||
        existing?.title ||
        "Conversation";
    }
    const nextMeta = {
      title: nextTitle,
      titleMode: mode,
      createdAtMs: existing?.createdAtMs || nowMs,
      updatedAtMs: Math.max(existing?.updatedAtMs || 0, nowMs),
      hasSentMessage: true,
      modelId: existing?.modelId || null,
      historyLen: existing?.historyLen,
      ownerActorId: existing?.ownerActorId || normalizeActorId(actorId) || null,
    };
    this.sessionMeta.set(sessionId, nextMeta);
    this._persistTitles();
    this.invalidateSnapshotCache();
    return {
      conversation: {
        id: sessionId,
        kind: "conversation",
        title: nextTitle,
        createdAt: new Date(nextMeta.createdAtMs).toISOString(),
        updatedAt: new Date(nextMeta.updatedAtMs).toISOString(),
        metadata: {
          titleMode: mode,
          turnCount: nextMeta.historyLen ?? 1,
        },
      },
    };
  }

  async _hydrateLatestTopic(
    sessionId,
    knownHistoryLen = undefined,
    { actorId = null, force = false } = {},
  ) {
    if (this._hydratingSessions.has(sessionId)) {
      return this._hydratingSessions.get(sessionId);
    }
    const effectiveActorId =
      normalizeActorId(actorId) ||
      this.sessionMeta.get(sessionId)?.ownerActorId ||
      normalizeActorId(this.bySession.get(sessionId)?.actorId) ||
      null;
    const pending = (async () => {
      try {
        const snap = await this.native.request(
          "snapshot",
          {
            action: "session",
            id: sessionId,
          },
          effectiveActorId ? { actorId: effectiveActorId } : {},
        );
        const history = Array.isArray(snap?.history) ? snap.history : [];
        let fallbackClean = "";
        let firstSubstantive = "";
        for (let i = 0; i < history.length; i++) {
          const text = history[i]?.user?.text;
          if (typeof text !== "string" || !text.trim()) continue;
          const clean = deriveConversationTopicTitle(text);
          if (!clean) continue;
          if (!fallbackClean) fallbackClean = clean;
          if (isSubstantiveTopic(text)) {
            firstSubstantive = clean;
            break;
          }
        }
        const chosen = firstSubstantive || fallbackClean;
        const existing = this.sessionMeta.get(sessionId);
        const historyLen =
          Number.isFinite(knownHistoryLen) ? knownHistoryLen : history.length;
        if (chosen || existing) {
          const isManual =
            existing?.titleMode === "manual" && Boolean(existing?.title);
          const existingSubstantive =
            !force && existing?.title && isSubstantiveTopic(existing.title)
              ? existing.title
              : "";
          this.sessionMeta.set(sessionId, {
            title: isManual
              ? existing.title
              : existingSubstantive || chosen || existing?.title || "",
            titleMode: isManual ? "manual" : "auto",
            createdAtMs: existing?.createdAtMs || Date.now(),
            updatedAtMs: existing?.updatedAtMs || Date.now(),
            hasSentMessage: Boolean(existing?.hasSentMessage || history.length > 0),
            modelId: existing?.modelId || null,
            historyLen,
            ownerActorId: existing?.ownerActorId || null,
          });
        }
        return chosen;
      } catch {
        return "";
      }
    })().finally(() => {
      if (this._hydratingSessions.get(sessionId) === pending) {
        this._hydratingSessions.delete(sessionId);
      }
    });
    this._hydratingSessions.set(sessionId, pending);
    return pending;
  }

  _resolveTurnLifecycle(turnId) {
    const resolve = this._turnDoneResolvers.get(turnId);
    if (resolve) {
      this._turnDoneResolvers.delete(turnId);
      resolve();
    }
  }

  accept(rawEvent) {
    if (rawEvent.background_task) return;
    const rawTurnId = rawEvent.turn;
    const canonicalTurnId = this.turnAliases.get(rawTurnId) || rawTurnId;
    const isAliased = rawTurnId !== canonicalTurnId;
    const event = isAliased
      ? {
          ...rawEvent,
          turn: canonicalTurnId,
          cursor:
            rawEvent.cursor !== undefined && rawEvent.cursor !== null
              ? `retry-${rawTurnId.slice(0, 8)}-${rawEvent.cursor}`
              : rawEvent.cursor,
        }
      : rawEvent;
    let turn = this.turns.get(event.turn);
    if (!turn) {
      turn = {
        id: event.turn,
        events: [],
        lastCursor: null,
        seenCursors: new Set(),
        session: null,
        repoId: null,
        branch: "main",
        branchTitle: "Main",
        trustTier: "private",
        untrustedMode: null,
        activeProposalId: null,
        status: "running",
        text: "",
        _textDeltas: 0,
        _toolStartCount: 0,
        _overflowRetried: false,
        _overflowSignal: null,
        pending: [],
        messageId: "assistant-" + event.turn,
        tools: [],
      };
      this.turns.set(event.turn, turn);
    }
    if (event.cursor !== undefined && event.cursor !== null) {
      if (typeof event.cursor === "number") {
        if (turn.lastCursor === null || event.cursor > turn.lastCursor)
          turn.lastCursor = event.cursor;
      } else {
        turn.seenCursors.add(event.cursor);
        if (turn.seenCursors.size > 1024)
          turn.seenCursors.delete(turn.seenCursors.values().next().value);
      }
    }
    const data = event.data;
    if (data.type === "session") {
      this.invalidateSnapshotCache();
      turn.session = data.session_id;
      this.bySession.set(turn.session, turn);
      this._rememberSessionMeta(turn.session, turn);
      if (turn.repoId && this.repos) {
        this.repos.bindTurnSession({
          repoId: turn.repoId,
          turnId: turn.id,
          sessionId: turn.session,
        });
      }
      this.emit("session", turn.session, turn);
    }
    if (turn.repoId && this.repos && turn.branch && turn.branch !== "main") {
      const candidateContract =
        (typeof data.task === "string" && data.task) ||
        (typeof event.task === "string" && event.task) ||
        null;
      if (candidateContract) {
        this.repos.bindBranchContract({
          repoId: turn.repoId,
          branch: turn.branch,
          contractId: candidateContract,
        });
      }
    }
    if (
      data.type === "assistant_started" ||
      data.type === "assistant_restarted"
    ) {
      if (turn._busyRetries && turn.text && turn.text.trim()) {
        turn._priorRetryText = flattenUtf8(turn.text);
      }
      turn.text = "";
      turn._textDeltas = 0;
    }
    if (data.type === "text_delta") {
      const deltaText = coerceEventText(data.text);
      turn.text += deltaText;
      turn._textDeltas = (turn._textDeltas || 0) + 1;
      const shouldPersistDelta = turn._textDeltas === 1 || turn._textDeltas >= 32;
      if (turn._textDeltas >= 32) {
        turn.text = flattenUtf8(turn.text);
        turn._textDeltas = 0;
      }
      if (
        turn.repoId &&
        this.repos &&
        turn.branch &&
        turn.branch !== "main" &&
        typeof turn.text === "string" &&
        turn.text.trim()
      ) {
        this.repos.recordBranchAssistantMessage({
          repoId: turn.repoId,
          turnId: turn.id,
          branch: turn.branch,
          assistantText: turn.text,
          persist: shouldPersistDelta,
        });
      }
    }
    if (data.type === "tool_start") {
      turn._toolStartCount = (turn._toolStartCount || 0) + 1;
      if (
        turn.repoId &&
        this.repos &&
        turn.branch &&
        turn.branch !== "main" &&
        turn.text.trim()
      ) {
        this.repos.recordBranchAssistantMessage({
          repoId: turn.repoId,
          turnId: turn.id,
          branch: turn.branch,
          assistantText: turn.text,
          persist: true,
        });
      }
      turn.tools.push({
        type: "tool",
        title: data.name,
        id: data.call_id,
        status: "running",
        data: { path: data.path, action: data.action },
      });
    }
    if (data.type === "tool_progress") {
      const tool = turn.tools.find((t) => t.id === data.call_id);
      if (tool) tool.data.progress = tailUtf8("", data.text, 4096);
    }
    if (data.type === "tool_end") {
      const tool = turn.tools.find((t) => t.id === data.call_id);
      if (tool) {
        tool.status =
          typeof data.outcome === "string"
            ? data.outcome
            : data.outcome?.kind || "completed";
        tool.data.summary = tailUtf8("", data.outcome?.summary || "", 4096);
      }
    }
    let resolvedCallId = data.call_id;
    if (data.type === "command_output") {
      const tool =
        turn.tools.find((tool) => tool.id === data.call_id) ||
        turn.tools.findLast((tool) => tool.status === "running");
      if (tool) {
        resolvedCallId = resolvedCallId ?? tool.id;
        tool.data.output = tailUtf8(tool.data.output, data.text, 65536);
      }
    }
    let inputProposalId = null;
    if (data.type === "input_required") {
      const turnTier = normalizeTrustTier(turn.trustTier, "private");

      // Defense-in-depth when the native host does NOT yet advertise `trust_tiers_v1`:
      // auto-deny any permission/approval escalation from an `untrusted` turn immediately
      // at the gateway and emit a clear notice rather than allowing privileged execution.
      if (
        turnTier === "untrusted" &&
        !this.supportsTrustTiers() &&
        data.kind === "approval"
      ) {
        const nativeTurnId = turn.activeNativeTurnId || turn.id;
        void this.native
          .request("input", {
            turn: nativeTurnId,
            request_id: Number(data.request_id),
            approved: false,
          })
          .catch(() => {});
        const denyNotice = {
          turn: turn.id,
          cursor: event.cursor,
          data: {
            type: "notice",
            text: "Auto-denied privileged permission request in untrusted mode (native trust_tiers_v1 unavailable).",
          },
        };
        turn.events.push(denyNotice);
        if (turn.events.length > 512)
          turn.events.splice(0, turn.events.length - 512);
        this.emit("update", turn, denyNotice);
        return;
      }

      const ownerOnlyApproval = turnTier !== "private";
      const baseRequests = this.inputRequests(turn, data);
      const promptSummary =
        baseRequests.map((p) => p.prompt).filter(Boolean).join("; ") ||
        data.prompt ||
        "Input required";

      if (ownerOnlyApproval && turn.repoId && this.repos) {
        const proposal = this.repos.createProposal(turn.repoId, {
          fromBranch: turn.branch || "main",
          fromTier: turnTier,
          targetTier: "private",
          requestedBy: turn.sender || turn.branchOwner || null,
          summary: promptSummary,
          action:
            data.kind === "approval"
              ? data.prompt || "approval"
              : data.kind || "input",
          requestId:
            data.request_id !== undefined && data.request_id !== null
              ? String(data.request_id)
              : null,
        });
        inputProposalId = proposal.id;
      }
      turn.activeProposalId = inputProposalId;
      turn.pending = baseRequests.map((req) => ({
        ...req,
        ...(ownerOnlyApproval ? { ownerOnlyApproval: true } : {}),
        ...(inputProposalId ? { proposalId: inputProposalId } : {}),
      }));
      turn.status = "waiting";
      if (turn.repoId && this.repos) {
        this.repos.markTurnWaiting({
          repoId: turn.repoId,
          turnId: turn.id,
          promptText: promptSummary,
          assistantText: turn.text,
        });
      }
    }
    if (data.type === "usage") {
      this._mergeTurnUsage(turn, data.data || data);
    }
    if (data.type === "result") {
      this._mergeTurnUsage(turn, data.data || data);
      const rawSource =
        typeof data.data?.final_source === "string" &&
        data.data.final_source.trim()
          ? data.data.final_source
          : null;
      const resultText = flattenUtf8(
        selectResultMarkdownText({
          finalSource: rawSource,
          finalOutput: data.data?.final_output,
          output: data.data?.output,
          streamedText: turn.text,
        }),
      );
      turn.text = resultText;
      turn._textDeltas = 0;
      turn.result = {
        ...data.data,
        ...(typeof data.data?.output === "string"
          ? { output: tailUtf8("", data.data.output, 65536) }
          : {}),
        ...(typeof data.data?.final_output === "string" || rawSource
          ? { final_output: resultText }
          : {}),
      };
      if (data.data.error) {
        turn.error = flattenUtf8(data.data.error);
        if (isContextOverflowError(turn.error)) {
          turn._overflowSignal = turn.error;
        }
      }
      if (
        turn.repoId &&
        this.repos &&
        turn.branch &&
        turn.branch !== "main" &&
        resultText.trim()
      ) {
        this.repos.recordBranchAssistantMessage({
          repoId: turn.repoId,
          turnId: turn.id,
          branch: turn.branch,
          assistantText: resultText,
          persist: true,
        });
      }
      if (
        turn.repoId &&
        this.repos &&
        turn.branch !== "main" &&
        typeof data.data?.task === "string" &&
        data.data.task
      ) {
        this.repos.bindBranchContract({
          repoId: turn.repoId,
          branch: turn.branch,
          contractId: data.data.task,
        });
      }
    }
    if (data.type === "notice") {
      const noticeText = coerceEventText(data.text);
      if (isContextOverflowError(noticeText)) {
        turn._overflowSignal = flattenUtf8(noticeText);
      }
    }
    if (data.type === "error") {
      turn.error = flattenUtf8(data.code || data.message || "Turn error");
      const errDetail = [data.code, data.message].filter(Boolean).join(" ");
      if (isContextOverflowError(errDetail)) {
        turn._overflowSignal = flattenUtf8(errDetail);
      }
    }
    if (data.type === "turn_end") {
      turn.text = flattenUtf8(turn.text);
      if (
        turn._priorRetryText &&
        (!turn.text.trim() || turn.text.trim().length < 24)
      ) {
        turn.text = turn._priorRetryText;
      }
      turn._textDeltas = 0;
      if (data.exit_code && !turn.error)
        turn.error =
          "This request stopped before finishing. Your progress has been saved; please try again or continue where you left off.";

      // Automatic reactive overflow recovery on `main`: if the provider rejects
      // the trunk session for exceeding the context token window, rotate to a
      // fresh trunk session seeded with the rolling mainExchanges recap and
      // transparently retry once on the same SSE turn.
      const isMainTrunkTurn =
        turn.branch === "main" &&
        Boolean(turn.repoId && this.repos) &&
        (!turn.repoTrustTier || turn.trustTier === turn.repoTrustTier);
      const overflowDetected =
        Boolean(turn.error || data.exit_code) &&
        Boolean(
          turn._overflowSignal ||
            isContextOverflowError(turn.error) ||
            (data.exit_code && isContextOverflowError(turn.text)),
        );
      if (
        isMainTrunkTurn &&
        overflowDetected &&
        !turn.cancelled &&
        !turn._overflowRetried
      ) {
        if (typeof this.native.releaseTurn === "function") {
          this.native.releaseTurn(rawTurnId);
        }
        if (isAliased) {
          this.turnAliases.delete(rawTurnId);
        }
        if (turn.session && this.bySession.get(turn.session) === turn) {
          this.bySession.delete(turn.session);
        }
        turn._overflowRetried = true;
        turn._overflowSignal = null;
        turn._toolStartCount = 0;
        turn.tools = [];
        turn.text = "";
        turn._textDeltas = 0;
        turn.error = null;
        turn.status = "running";
        turn.session = null;

        this.repos.rotateTrunkSession(turn.repoId, "context_overflow");

        const retryNotice = {
          turn: turn.id,
          cursor: "overflow-retry-1",
          data: {
            type: "notice",
            text: "Context window full on main; rotating to a fresh session and retrying...",
          },
        };
        turn.events.push(retryNotice);
        this.emit("update", turn, retryNotice);
        this._scheduleOverflowRecoveryRetry(turn);
        return;
      }

      // Transparent single-task & multi-thread recovery when concurrent runners
      // contend on Fossil writer.lock or workspace execution (`WorkspaceBusy`,
      // `WorkspaceExecutionBusy`, `TurnInProgress`, etc.). Retries serialized
      // continuation on the retained session with progressive backoff up to 6
      // attempts (~55s) without failing or closing SSE.
      if (
        isWorkspaceBusyError(turn.error) &&
        !turn.cancelled &&
        (turn._busyRetries || 0) < 6
      ) {
        if (typeof this.native.releaseTurn === "function") {
          this.native.releaseTurn(rawTurnId);
        }
        turn._busyRetries = (turn._busyRetries || 0) + 1;
        if (turn.text && turn.text.trim()) {
          turn._priorRetryText = turn.text;
        }
        turn.error = null;
        turn.status = "running";
        const retryNotice = {
          turn: turn.id,
          cursor: `busy-retry-${turn._busyRetries}`,
          data: {
            type: "notice",
            text: turn.session
              ? "Waiting for workspace lock to clear before finalizing..."
              : "Workspace is busy with another thread; retrying shortly...",
          },
        };
        turn.events.push(retryNotice);
        this.emit("update", turn, retryNotice);
        this._scheduleBusyPublicationRetry(turn);
        return;
      }

      const wasInterrupted = Boolean(
        turn.cancelled ||
          data.cancelled ||
          data.interrupted ||
          data.status === "cancelled" ||
          data.status === "interrupted" ||
          turn.result?.cancelled ||
          turn.result?.interrupted ||
          (typeof turn.error === "string" &&
            /\b(cancel(?:led|ed)?|interrupt(?:ed)?|stopped before finishing)\b/i.test(
              turn.error,
            )),
      );
      const hasIncompleteTools =
        Array.isArray(turn.tools) &&
        turn.tools.some(
          (t) =>
            t &&
            (t.status === "running" ||
              t.status === "cancelled" ||
              t.status === "interrupted" ||
              t.status === "failed"),
        );
      const emptyUnfinishedTurn =
        !turn.text.trim() &&
        !turn.error &&
        (wasInterrupted || Boolean(data.exit_code) || hasIncompleteTools);
      if (wasInterrupted && !turn.error) {
        turn.error = "Interrupted";
      } else if (emptyUnfinishedTurn && !turn.error) {
        turn.error = "Interrupted before producing a response";
      }

      turn.status = turn.error ? "failed" : "completed";
      this.invalidateSnapshotCache();
      this._recordTurnUsage(turn, data);

      if (turn.repoId && this.repos) {
        if (wasInterrupted || emptyUnfinishedTurn) {
          this.repos.interruptTurn({
            repoId: turn.repoId,
            turnId: turn.id,
            status: "interrupted",
            reason: turn.error || "Interrupted",
            assistantText: turn.text,
          });
        } else if (turn.error) {
          this.repos.failTurn({
            repoId: turn.repoId,
            turnId: turn.id,
            error: turn.error,
            assistantText: turn.text,
          });
        } else {
          this.repos.completeTurn({
            repoId: turn.repoId,
            turnId: turn.id,
            userText: turn.userMessage?.text || "",
            assistantText: turn.text,
            tools: turn.tools,
          });
          if (isMainTrunkTurn) {
            this.repos.recordTrunkTurnStats(turn.repoId, {
              toolCalls: turn._toolStartCount || 0,
            });
          }
          if (turn.branch && turn.branch !== "main" && turn.session) {
            void this.syncBranchContracts(turn.repoId);
          }
        }
      }
      if (typeof this.native.releaseTurn === "function") {
        this.native.releaseTurn(rawTurnId);
      }
      if (isAliased) {
        this.turnAliases.delete(rawTurnId);
      }
      this._resolveTurnLifecycle(turn.id);
    }

    // Store bounded, payload-trimmed events for SSE catch-up without retaining
    // multi-megabyte command_output / result chunks or evicting earlier deltas.
    let storedEvent = event;
    if (data.type === "command_output" || data.type === "tool_progress") {
      storedEvent = {
        turn: event.turn,
        cursor: event.cursor,
        data: { type: data.type, call_id: resolvedCallId },
      };
      const prevIdx = turn.events.findLastIndex(
        (e) =>
          e.data.type === data.type && e.data.call_id === resolvedCallId,
      );
      if (prevIdx !== -1) turn.events.splice(prevIdx, 1);
    } else if (data.type === "text_delta" && typeof data.text === "string") {
      storedEvent = {
        turn: event.turn,
        cursor: event.cursor,
        data: { type: "text_delta", text: flattenUtf8(data.text) },
      };
    } else if (data.type === "result") {
      storedEvent = {
        turn: event.turn,
        cursor: event.cursor,
        data: { type: "result" },
      };
    } else if (data.type === "input_required" && inputProposalId) {
      storedEvent = {
        ...event,
        proposalId: inputProposalId,
      };
    }
    turn.events.push(storedEvent);
    if (turn.events.length > 512)
      turn.events.splice(0, turn.events.length - 512);
    if (data.type === "turn_end" && this.turns.size > 64) {
      for (const [id, cached] of this.turns) {
        if (this.turns.size <= 64) break;
        if (cached === turn || !["completed", "failed"].includes(cached.status))
          continue;
        this.turns.delete(id);
        if (this.bySession.get(cached.session) === cached)
          this.bySession.delete(cached.session);
      }
    }
    this.emit("update", turn, storedEvent);
  }

  _scheduleOverflowRecoveryRetry(turn) {
    queueMicrotask(async () => {
      if (turn.cancelled || turn.status !== "running") return;
      const retryId = randomUUID();
      this.turnAliases.set(retryId, turn.id);
      turn.activeNativeTurnId = retryId;
      const turnTier = normalizeTrustTier(turn.trustTier, "private");
      const lane = turnTier === "private" ? "primary" : "branch";
      const retryPrompt = this._buildRepoPromptPayload(
        this.repos,
        {
          repoId: turn.repoId,
          branch: "main",
          branchTitle: turn.branchTitle || "Main",
          sender: turn.sender || null,
          chatType: turn.chatType || "private",
          trustTier: turnTier,
          groupSpeaker: turn.groupSpeaker || null,
          groupScope: turn.groupScope || null,
          needsBranchHandoff: false,
        },
        turn.userMessage?.text || "",
        Boolean(turn.forceStatusPreamble),
      );
      const retryParams = {
        text: retryPrompt,
        session: null,
        model: turn.modelId || null,
        images: turn.images || [],
        ...(turn.actorBrowserMcpUrl && this.supportsBrowserMcpRouting()
          ? { browser_mcp_url: turn.actorBrowserMcpUrl }
          : {}),
      };
      if (this.supportsTrustTiers()) {
        retryParams.trust_tier = turnTier;
        if (turnTier === "untrusted") {
          retryParams.untrusted_mode = turn.untrustedMode || "chat";
        }
      }
      try {
        await this.native.request("prompt", retryParams, {
          id: retryId,
          lane,
          trustTier: turnTier,
          ...(turn.actorId ? { actorId: turn.actorId } : {}),
          ...(turn.laneKey ? { laneKey: turn.laneKey } : {}),
          ...(turn.actorBrowserMcpUrl
            ? { actorBrowserMcpUrl: turn.actorBrowserMcpUrl }
            : {}),
          ...(turn.envOverrides ? { envOverrides: turn.envOverrides } : {}),
        });
      } catch (err) {
        this.turnAliases.delete(retryId);
        turn.activeNativeTurnId = turn.id;
        turn.status = "failed";
        turn.error = flattenUtf8(err?.message || String(err));
        if (turn.repoId && this.repos) {
          this.repos.failTurn({
            repoId: turn.repoId,
            turnId: turn.id,
            error: turn.error,
            assistantText: turn.text,
          });
        }
        this._resolveTurnLifecycle(turn.id);
        this.emit("update", turn, {
          turn: turn.id,
          data: { type: "turn_end", exit_code: 1 },
        });
      }
    });
  }

  _busyDelayForAttempt(attempt) {
    if (this.busyRetryDelayMs <= 0) return 0;
    const multipliers = [1, 1.8, 2.8, 4.2, 6, 7.5];
    const mult = multipliers[Math.min(Math.max(0, attempt - 1), multipliers.length - 1)];
    return Math.min(Math.round(this.busyRetryDelayMs * mult), 15000);
  }

  async _requestPromptWithBusyRetry(
    buildParams,
    { id, lane, laneKey = null, actorId = null, trustTier, turn },
  ) {
    const maxAttempts = 6;
    let lastError = null;
    const effectiveActorId = normalizeActorId(actorId || turn?.actorId);
    const effectiveLaneKey = laneKey || turn?.laneKey || null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (turn?.cancelled) throw lastError || new Error("Cancelled");
      try {
        return await this.native.request("prompt", buildParams(), {
          id,
          lane,
          trustTier,
          ...(effectiveActorId ? { actorId: effectiveActorId } : {}),
          ...(effectiveLaneKey ? { laneKey: effectiveLaneKey } : {}),
          ...(turn?.actorBrowserMcpUrl
            ? { actorBrowserMcpUrl: turn.actorBrowserMcpUrl }
            : {}),
          ...(turn?.envOverrides ? { envOverrides: turn.envOverrides } : {}),
        });
      } catch (err) {
        lastError = err;
        if (attempt >= maxAttempts || !isWorkspaceBusyError(err) || turn?.cancelled) {
          throw err;
        }
        const waitMs = this._busyDelayForAttempt(attempt);
        if (turn) {
          const notice = {
            turn: turn.id,
            cursor: `dispatch-busy-retry-${attempt}`,
            data: {
              type: "notice",
              text: "Workspace is finishing another thread; queued your request...",
            },
          };
          turn.events.push(notice);
          this.emit("update", turn, notice);
        }
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
    }
    throw lastError;
  }

  _scheduleBusyPublicationRetry(turn) {
    const attempt = turn._busyRetries || 1;
    this._busyRetryChain = this._busyRetryChain
      .catch(() => {})
      .then(async () => {
        if (turn.cancelled || turn.status !== "running") return;
        const delayMs = this._busyDelayForAttempt(attempt);
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (turn.cancelled || turn.status !== "running") return;
        const retryId = randomUUID();
        this.turnAliases.set(retryId, turn.id);
        turn.activeNativeTurnId = retryId;
        const turnTier = normalizeTrustTier(turn.trustTier, "private");
        const lane =
          turn.branch && turn.branch !== "main"
            ? "branch"
            : turnTier !== "private"
              ? "branch"
              : "primary";
        const needsOriginalText =
          !turn.session ||
          (!turn._toolStartCount && !turn._priorRetryText && !turn.text);
        const retryParams = {
          text:
            needsOriginalText && turn._lastDispatchedText
              ? turn._lastDispatchedText
              : "continue",
          session: turn.session || null,
          ...(normalizeModelId(turn.modelId)
            ? { model: normalizeModelId(turn.modelId) }
            : {}),
          ...(turn.actorBrowserMcpUrl && this.supportsBrowserMcpRouting()
            ? { browser_mcp_url: turn.actorBrowserMcpUrl }
            : {}),
        };
        if (this.supportsTrustTiers()) {
          retryParams.trust_tier = turnTier;
          if (turnTier === "untrusted") {
            retryParams.untrusted_mode = turn.untrustedMode || "chat";
          }
        }
        try {
          await this.native.request("prompt", retryParams, {
            id: retryId,
            lane,
            trustTier: turnTier,
            ...(turn.actorId ? { actorId: turn.actorId } : {}),
            ...(turn.laneKey ? { laneKey: turn.laneKey } : {}),
            ...(turn.actorBrowserMcpUrl
              ? { actorBrowserMcpUrl: turn.actorBrowserMcpUrl }
              : {}),
            ...(turn.envOverrides ? { envOverrides: turn.envOverrides } : {}),
          });
        } catch (err) {
          this.turnAliases.delete(retryId);
          turn.activeNativeTurnId = turn.id;
          turn.status = "failed";
          turn.error = flattenUtf8(err?.message || String(err));
          if (turn.repoId && this.repos) {
            this.repos.failTurn({
              repoId: turn.repoId,
              turnId: turn.id,
              error: turn.error,
              assistantText: turn.text,
            });
          }
          this._resolveTurnLifecycle(turn.id);
          this.emit("update", turn, {
            turn: turn.id,
            data: { type: "turn_end", exit_code: 1 },
          });
        }
      });
  }

  _lookupFossilSessionContractOnDisk(sessionId, actorId = null) {
    if (!sessionId) return null;
    try {
      const baseHome = this.env?.HOME || null;
      if (!baseHome) return { hasFossilDir: false, id: null };
      const effectiveActor =
        normalizeActorId(actorId) ||
        this.sessionMeta.get(sessionId)?.ownerActorId ||
        normalizeActorId(this.bySession.get(sessionId)?.actorId) ||
        null;
      const home = effectiveActor
        ? resolveActorHomePaths({ actorId: effectiveActor, baseHomeDir: baseHome })
            .homeDir
        : baseHome;
      const fossilRoot = path.join(home, ".fx", "fossil");
      if (!fs.existsSync(fossilRoot)) return { hasFossilDir: false, id: null };
      const digest = createHash("sha256")
        .update(String(sessionId))
        .digest("hex");
      for (const wsEntry of fs.readdirSync(fossilRoot)) {
        const candidate = path.join(fossilRoot, wsEntry, "sessions", digest);
        if (fs.existsSync(candidate)) {
          const id = fs.readFileSync(candidate, "utf8").trim();
          if (id) return { hasFossilDir: true, id };
        }
      }
      return { hasFossilDir: true, id: null };
    } catch {
      return { hasFossilDir: false, id: null };
    }
  }

  _detachAcceptedSessionBinding(repoId, branchName, sessionId) {
    if (!sessionId) return;
    try {
      const home = this.env?.HOME || null;
      if (!home) return;
      const fossilRoot = path.join(home, ".fx", "fossil");
      if (!fs.existsSync(fossilRoot)) return;
      const digest = createHash("sha256")
        .update(String(sessionId))
        .digest("hex");
      for (const wsEntry of fs.readdirSync(fossilRoot)) {
        const wsDir = path.join(fossilRoot, wsEntry);
        const sessPtr = path.join(wsDir, "sessions", digest);
        if (!fs.existsSync(sessPtr)) continue;
        const contractId = fs.readFileSync(sessPtr, "utf8").trim();
        if (!contractId) continue;
        if (repoId && branchName && this.repos) {
          this.repos.bindBranchContract({
            repoId,
            branch: branchName,
            contractId,
          });
        }
        const taskFile = path.join(wsDir, "tasks", `${contractId}.json`);
        if (!fs.existsSync(taskFile)) continue;
        const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
        // Only detach when the previous contract on this branch is already sealed
        // (`accepted` without pending publication); never touch active/paused/pending work.
        if (task?.state === "accepted" && !task?.publication_pending) {
          try {
            fs.unlinkSync(sessPtr);
          } catch {}
          const focusFile = path.join(
            wsDir,
            "communications",
            `selection-${digest}.json`,
          );
          try {
            if (fs.existsSync(focusFile)) fs.unlinkSync(focusFile);
          } catch {}
        }
      }
    } catch {}
  }

  async syncBranchContracts(repoId) {
    if (!repoId || !this.repos) return;
    try {
      const repo = this.repos.load(repoId);
      const branchesWithSession = Object.values(repo.branches || {}).filter(
        (b) => Boolean(b?.sessionId),
      );
      if (!branchesWithSession.length) return;

      // Fast path (0.05ms, zero Fossil CLI contention): read ~/.fx/fossil/<ws>/sessions/<sha256(sessionId)>
      let sawFossilDir = false;
      const unresolved = [];
      for (const branch of branchesWithSession) {
        const disk = this._lookupFossilSessionContractOnDisk(branch.sessionId);
        if (disk?.hasFossilDir) sawFossilDir = true;
        if (disk?.id) {
          this.repos.bindBranchContract({
            repoId,
            branch: branch.name,
            contractId: disk.id,
          });
        } else if (!branch.contractId) {
          unresolved.push(branch);
        }
      }
      if (!unresolved.length || sawFossilDir) return;

      // Fallback when no ~/.fx/fossil directory exists on disk (e.g. unit test doubles)
      const snap = await this.native.request("snapshot", {
        action: "fossil.tasks",
      });
      const tasks = Array.isArray(snap?.tasks) ? snap.tasks : [];
      if (!tasks.length) return;
      for (const branch of unresolved) {
        const match = tasks.findLast((t) => t && t.session === branch.sessionId);
        if (match?.id) {
          this.repos.bindBranchContract({
            repoId,
            branch: branch.name,
            contractId: match.id,
          });
        }
      }
    } catch {}
  }

  async branchesSnapshot(repoId) {
    const repos = this._ensureRepos();
    await this.syncBranchContracts(repoId);
    return repos.snapshot(repoId);
  }

  bindBranchTopic({ repoId, branch, topicThreadId = null }) {
    const repos = this._ensureRepos();
    return repos.bindBranchTopic({ repoId, branch, topicThreadId });
  }

  inputRequests(turn, data) {
    if (data.kind === "approval")
      return [
        {
          requestId: String(data.request_id),
          kind: "approval",
          prompt: data.prompt,
          options: [
            { id: "approve", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
          allowFreeform: false,
        },
      ];
    return (data.questions || []).map((q, index) => ({
      requestId: data.request_id + ":" + index,
      kind: "question",
      prompt: q.question,
      options: (q.options || []).map((o, i) => ({
        id: String(i),
        label: o.label,
      })),
      allowFreeform: true,
      batchId: data.request_id,
      batchIndex: index,
      batchCount: data.questions.length,
    }));
  }

  async list({
    actorId = null,
    fresh = false,
    skipBackgroundRefresh = false,
  } = {}) {
    const cleanActorId = normalizeActorId(actorId);
    const useActorIsolation = Boolean(
      cleanActorId && this.native?.hasIsolatedActorRuntime?.(cleanActorId),
    );
    const [result] = await Promise.all([
      this._getSessionsSnapshot({ fresh, actorId: cleanActorId }),
      skipBackgroundRefresh
        ? Promise.resolve()
        : this._refreshBackgroundCoalesced({ fresh }),
    ]);
    const rawSessions = (result?.sessions || []).filter((s) => {
      if (!s?.id || this.background?.sessions.has(s.id)) return false;
      if (cleanActorId) {
        const ownerActor =
          this.sessionMeta.get(s.id)?.ownerActorId ||
          normalizeActorId(this.bySession.get(s.id)?.actorId) ||
          null;
        if (useActorIsolation) {
          if (ownerActor && ownerActor !== cleanActorId) return false;
        } else if (ownerActor !== cleanActorId) {
          return false;
        }
      }
      return true;
    });

    // Hydrate the latest user topic ONLY for sessions belonging to this actor
    // (skipping foreign sessions completely), bounded to 15 per call.
    const sortedForHydrate = [...rawSessions].sort(
      (a, b) =>
        (Number(b.updated_at_ms) || Number(b.created_at_ms) || 0) -
        (Number(a.updated_at_ms) || Number(a.created_at_ms) || 0),
    );
    const toHydrate = [];
    for (const s of sortedForHydrate) {
      if (toHydrate.length >= 15) break;
      const meta = this.sessionMeta.get(s.id);
      if (cleanActorId) {
        const ownerActor =
          meta?.ownerActorId ||
          normalizeActorId(this.bySession.get(s.id)?.actorId) ||
          null;
        if (useActorIsolation) {
          if (ownerActor && ownerActor !== cleanActorId) continue;
        } else if (ownerActor !== cleanActorId) {
          continue;
        }
      }
      if (meta?.titleMode === "manual" && meta.title) continue;
      const hasEstablishedSubstantive = Boolean(
        meta?.title && isSubstantiveTopic(meta.title),
      );
      if (hasEstablishedSubstantive) continue;
      const hLen = Number.isFinite(s.history_len) ? s.history_len : undefined;
      const needsHydrate =
        !meta?.title ||
        (hLen !== undefined && hLen > 0 && meta.historyLen !== hLen);
      if (needsHydrate && (hLen === undefined || hLen > 0)) {
        toHydrate.push({ id: s.id, historyLen: hLen });
      }
    }
    if (toHydrate.length > 0) {
      await Promise.all(
        toHydrate.map(({ id, historyLen }) =>
          this._hydrateLatestTopic(id, historyLen, { actorId: cleanActorId }),
        ),
      );
      this._persistTitles();
    }

    const byId = new Map();
    for (const s of rawSessions) {
      const activeTurn = this.bySession.get(s.id);
      const meta = this.sessionMeta.get(s.id);
      const isActive = Boolean(
        activeTurn && ["running", "waiting"].includes(activeTurn.status),
      );
      const isManual = meta?.titleMode === "manual" && Boolean(meta?.title);
      const existingSubstantiveTitle =
        meta?.title && isSubstantiveTopic(meta.title) ? meta.title : "";
      const liveText = activeTurn?.userMessage?.text || "";
      const liveTopic = isSubstantiveTopic(liveText)
        ? deriveConversationTopicTitle(liveText)
        : "";
      const liveFallback = deriveConversationTopicTitle(liveText);
      const cleanedNativeTitle = deriveConversationTopicTitle(
        typeof s.title === "string" ? s.title : "",
      );
      const cleanedNativePreview = deriveConversationTopicTitle(
        typeof s.preview === "string" ? s.preview : "",
      );
      // Priority: manual override > established first substantive topic > live substantive topic > cached/native fallback.
      const resolvedTitle = isManual
        ? meta.title
        : existingSubstantiveTitle ||
          liveTopic ||
          meta?.title ||
          cleanedNativeTitle ||
          cleanedNativePreview ||
          liveFallback ||
          "Conversation";
      const createdAtMs = Number.isFinite(s.created_at_ms)
        ? s.created_at_ms
        : meta?.createdAtMs || Date.now();
      const updatedAtMs = Math.max(
        Number.isFinite(s.updated_at_ms) ? s.updated_at_ms : 0,
        meta?.updatedAtMs || 0,
      );
      const rawHistoryLen = Number.isFinite(s.history_len)
        ? s.history_len
        : undefined;
      const turnCount =
        rawHistoryLen !== undefined
          ? Math.max(
              rawHistoryLen,
              isActive || meta?.hasSentMessage ? 1 : 0,
            )
          : isActive || meta?.hasSentMessage
            ? 1
            : undefined;
      byId.set(s.id, {
        id: s.id,
        kind: "conversation",
        title: resolvedTitle,
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(updatedAtMs || createdAtMs).toISOString(),
        metadata: {
          titleMode: isManual ? "manual" : "auto",
          turnCount,
          ...(isActive ? { active: true } : {}),
        },
        _sortMs: updatedAtMs || createdAtMs,
      });
    }

    // Surface newly-created active or recent in-memory sessions immediately,
    // even before the native snapshot persists its first completed turn.
    for (const [sessionId, turn] of this.bySession.entries()) {
      if (!sessionId || byId.has(sessionId)) continue;
      if (this.background?.sessions.has(sessionId)) continue;
      if (cleanActorId) {
        const ownerActor =
          this.sessionMeta.get(sessionId)?.ownerActorId ||
          normalizeActorId(turn?.actorId) ||
          null;
        if (ownerActor !== cleanActorId) continue;
      }
      const meta = this.sessionMeta.get(sessionId);
      const isActive = ["running", "waiting"].includes(turn?.status);
      const isManual = meta?.titleMode === "manual" && Boolean(meta?.title);
      const existingSubstantiveTitle =
        meta?.title && isSubstantiveTopic(meta.title) ? meta.title : "";
      const liveText = turn?.userMessage?.text || "";
      const liveTopic = isSubstantiveTopic(liveText)
        ? deriveConversationTopicTitle(liveText)
        : "";
      const title = isManual
        ? meta.title
        : existingSubstantiveTitle ||
          liveTopic ||
          meta?.title ||
          deriveConversationTopicTitle(liveText) ||
          "Conversation";
      const createdAtMs =
        meta?.createdAtMs ||
        (turn?.userMessage?.createdAt
          ? Date.parse(turn.userMessage.createdAt) || Date.now()
          : Date.now());
      const updatedAtMs = Math.max(meta?.updatedAtMs || 0, createdAtMs);
      byId.set(sessionId, {
        id: sessionId,
        kind: "conversation",
        title,
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(updatedAtMs).toISOString(),
        metadata: {
          titleMode: isManual ? "manual" : "auto",
          turnCount: 1,
          ...(isActive ? { active: true } : {}),
        },
        _sortMs: updatedAtMs,
      });
    }

    return [...byId.values()]
      .sort((a, b) => b._sortMs - a._sortMs)
      .map(({ _sortMs, ...item }) => item);
  }

  async read(id, { actorId = null } = {}) {
    this._assertActorAccess(id, actorId);
    const effectiveActorId =
      normalizeActorId(actorId) ||
      this.sessionMeta.get(id)?.ownerActorId ||
      normalizeActorId(this.bySession.get(id)?.actorId) ||
      null;
    const result = await this.native.request(
      "snapshot",
      {
        action: "session",
        id,
      },
      effectiveActorId ? { actorId: effectiveActorId } : {},
    );
    const messages = [];
    for (const [index, turn] of (result.history || []).entries()) {
      if (turn.user?.text)
        messages.push({
          id: id + "-u-" + index,
          role: "user",
          text: stripInternalPromptWrappers(turn.user.text) || turn.user.text,
          components: [],
          createdAt: new Date(result.created_at_ms).toISOString(),
        });
      if (
        typeof turn.assistant === "string" &&
        (turn.assistant || turn.execution?.tool_steps?.length)
      )
        messages.push({
          id: id + "-a-" + index,
          role: "assistant",
          text: turn.assistant,
          components: (turn.execution?.tool_steps || []).flatMap((step, i) =>
            (step.tool_calls || [step]).map((tool, j) => {
              const result = step.tool_results?.find(
                (r) => r.tool_call_id === tool.id,
              );
              let args = {};
              try {
                args = JSON.parse(tool.arguments_json || "{}");
              } catch {}
              return {
                type: "tool",
                id: tool.id || id + "-t-" + index + "-" + i + "-" + j,
                title: tool.name || tool.tool_name || "Tool activity",
                status: result
                  ? result.status === "success"
                    ? "completed"
                    : "failed"
                  : tool.status || "completed",
                data: {
                  path: args.path,
                  action:
                    tool.name === "fossil_workspace" ? args.action : undefined,
                },
              };
            }),
          ),
          createdAt: new Date(result.updated_at_ms).toISOString(),
        });
    }
    const active = this.bySession.get(id);
    if (active?.userMessage && ["running", "waiting"].includes(active.status))
      messages.push(active.userMessage);
    return { messages };
  }

  _buildRepoPromptPayload(
    repoStore,
    turnMeta,
    rawUserText,
    forceStatusPreamble,
    uploadsHint = "",
    promotionHint = "",
    interactiveCardHint = undefined,
  ) {
    const speakerBody = formatPromptWithSpeaker(
      rawUserText,
      turnMeta.sender || null,
      turnMeta.chatType || "private",
    );
    const tier = turnMeta.trustTier || null;
    const vaultHint =
      interactiveCardHint !== undefined
        ? interactiveCardHint
        : buildVaultLoginHint(rawUserText, tier, this.env, {
            hasBrowserSurface: Boolean(turnMeta.hasBrowserSurface),
            sourceChannel: turnMeta.sourceChannel || null,
          });
    const groupSpeakerContext = buildGroupSpeakerContextWrapper(
      turnMeta.groupSpeaker || null,
      turnMeta.groupScope || null,
      tier,
    );
    const parts = [];
    if (turnMeta.branch === "main") {
      const preamble = repoStore.buildMainStatusPreamble(turnMeta.repoId, {
        force: Boolean(forceStatusPreamble),
        trustTier: tier,
      });
      if (preamble) parts.push(preamble);
    } else if (turnMeta.needsBranchHandoff) {
      const handoff = repoStore.buildBranchHandoffPreamble(
        turnMeta.repoId,
        turnMeta.branch,
        turnMeta.branchTitle,
        turnMeta.commitId || null,
        { trustTier: tier },
      );
      if (handoff) parts.push(handoff);
    }
    if (groupSpeakerContext) parts.push(groupSpeakerContext);
    if (vaultHint) parts.push(vaultHint);
    if (promotionHint) parts.push(promotionHint);
    if (uploadsHint) parts.push(uploadsHint);
    parts.push(speakerBody);
    return parts.join("\n\n");
  }

  async preflightPrompt({
    text,
    conversationId = null,
    repoId = null,
    branch = null,
    replyToTurnId = null,
    modelId = null,
    images = [],
    requestId = null,
    actorId = null,
    sender = null,
    chatType = null,
    trustTier = null,
    untrustedMode = null,
    groupSpeaker = null,
    groupScope = null,
  }) {
    const id = requestId || randomUUID();
    if (!/^[A-Za-z0-9-]{1,128}$/.test(id))
      throw Error("Invalid prompt request identity");

    const normGroupSpeaker = normalizeGroupSpeaker(groupSpeaker);
    const cleanGroupScope =
      typeof groupScope === "string" && groupScope.trim()
        ? groupScope.trim().slice(0, 160)
        : null;
    const cleanActorId = normalizeActorId(actorId);
    const billingActorId =
      cleanActorId ||
      (!normGroupSpeaker?.isExternal
        ? normalizeActorId(normGroupSpeaker?.actorId)
        : null);
    if (conversationId && cleanActorId) {
      this._assertActorAccess(conversationId, cleanActorId);
    }
    if (billingActorId && this.aiGateway) {
      await this._enforceActorQuota(billingActorId);
    }

    const normSender = normalizeSender(sender);
    const explicitChatType =
      typeof chatType === "string" && chatType.trim()
        ? normalizeChatType(chatType)
        : null;
    const explicitTrustTier =
      typeof trustTier === "string" && trustTier.trim()
        ? normalizeTrustTier(trustTier)
        : null;
    const normalizedUntrustedMode =
      typeof untrustedMode === "string" &&
      (untrustedMode.trim().toLowerCase() === "reader" ||
        untrustedMode.trim().toLowerCase() === "chat")
        ? untrustedMode.trim().toLowerCase()
        : null;

    const knownSessionRepo =
      conversationId && this.repos
        ? this.repos.resolveSession(conversationId)
        : null;
    const cleanModelId = normalizeModelId(modelId);
    const requestSignature = JSON.stringify({
      text,
      conversationId: conversationId || null,
      repoId: repoId || knownSessionRepo?.repoId || null,
      branch: branch || knownSessionRepo?.branch || null,
      replyToTurnId: replyToTurnId || null,
      modelId: cleanModelId,
      images: images || [],
      ...(normSender ? { sender: normSender } : {}),
      ...(explicitChatType ? { chatType: explicitChatType } : {}),
      ...(explicitTrustTier ? { trustTier: explicitTrustTier } : {}),
      ...(normalizedUntrustedMode
        ? { untrustedMode: normalizedUntrustedMode }
        : {}),
      ...(normGroupSpeaker ? { groupSpeaker: normGroupSpeaker } : {}),
      ...(cleanGroupScope ? { groupScope: cleanGroupScope } : {}),
    });
    const previous = this.turns.get(id);
    if (previous?.requestSignature) {
      if (previous.requestSignature !== requestSignature)
        throw Error("Prompt identity already names another request");
    }
    return { id, cleanActorId, billingActorId };
  }

  async prompt({
    text,
    conversationId = null,
    repoId = null,
    branch = null,
    replyToTurnId = null,
    modelId = null,
    images = [],
    requestId = null,
    owner = null,
    actorId = null,
    actorBrowserMcpUrl = null,
    sourceChannel = null,
    sender = null,
    chatType = null,
    topicThreadId = undefined,
    trustTier = null,
    untrustedMode = null,
    groupSpeaker = null,
    groupScope = null,
  }) {
    const id = requestId || randomUUID();
    if (!/^[A-Za-z0-9-]{1,128}$/.test(id))
      throw Error("Invalid prompt request identity");

    const normGroupSpeaker = normalizeGroupSpeaker(groupSpeaker);
    const cleanGroupScope =
      typeof groupScope === "string" && groupScope.trim()
        ? groupScope.trim().slice(0, 160)
        : null;
    const cleanActorId = normalizeActorId(actorId);
    const billingActorId =
      cleanActorId ||
      (!normGroupSpeaker?.isExternal
        ? normalizeActorId(normGroupSpeaker?.actorId)
        : null);
    const resolvedBrowserMcpUrl =
      (typeof actorBrowserMcpUrl === "string" && actorBrowserMcpUrl.trim()
        ? actorBrowserMcpUrl.trim()
        : null) ||
      (cleanActorId
        ? resolveActorBrowserMcpUrl(cleanActorId, {
            env: this.env,
            runnerMode: this.runnerMode,
          })
        : null);
    if (conversationId && cleanActorId) {
      this._assertActorAccess(conversationId, cleanActorId);
    }
    if (billingActorId && this.aiGateway) {
      await this._enforceActorQuota(billingActorId);
    }

    const normSender = normalizeSender(sender);
    const explicitChatType =
      typeof chatType === "string" && chatType.trim()
        ? normalizeChatType(chatType)
        : null;
    const explicitTrustTier =
      typeof trustTier === "string" && trustTier.trim()
        ? normalizeTrustTier(trustTier)
        : null;
    const normalizedUntrustedMode =
      typeof untrustedMode === "string" &&
      (untrustedMode.trim().toLowerCase() === "reader" ||
        untrustedMode.trim().toLowerCase() === "chat")
        ? untrustedMode.trim().toLowerCase()
        : null;

    const knownSessionRepo =
      conversationId && this.repos
        ? this.repos.resolveSession(conversationId)
        : null;
    const useRepoArchitecture = Boolean(
      repoId || branch || replyToTurnId || knownSessionRepo,
    );

    const cleanModelId = normalizeModelId(modelId);
    const requestSignature = JSON.stringify({
      text,
      conversationId: conversationId || null,
      repoId: repoId || knownSessionRepo?.repoId || null,
      branch: branch || knownSessionRepo?.branch || null,
      replyToTurnId: replyToTurnId || null,
      modelId: cleanModelId,
      images: images || [],
      ...(normSender ? { sender: normSender } : {}),
      ...(explicitChatType ? { chatType: explicitChatType } : {}),
      ...(explicitTrustTier ? { trustTier: explicitTrustTier } : {}),
      ...(normalizedUntrustedMode
        ? { untrustedMode: normalizedUntrustedMode }
        : {}),
      ...(normGroupSpeaker ? { groupSpeaker: normGroupSpeaker } : {}),
      ...(cleanGroupScope ? { groupScope: cleanGroupScope } : {}),
    });
    const previous = this.turns.get(id);
    if (previous?.requestSignature) {
      if (previous.requestSignature !== requestSignature)
        throw Error("Prompt identity already names another request");
      return previous;
    }

    // Legacy direct-session dispatch (backward-compatible when caller specifies
    // an explicit standalone `conversationId` or new Web chat with no repo/branch).
    // Supports true concurrent execution across distinct actors and distinct
    // conversations/channels, while cleanly serializing back-to-back turns on
    // the exact same `conversationId`.
    if (!useRepoArchitecture) {
      const resolvedChatType = explicitChatType || "private";
      const effectiveTrustTier =
        explicitTrustTier || defaultTrustTierForChatType(resolvedChatType);
      const effectiveUntrustedMode =
        effectiveTrustTier === "untrusted"
          ? normalizedUntrustedMode || "chat"
          : null;
      const isIsolatedGroupLane =
        effectiveTrustTier !== "private" && Boolean(normGroupSpeaker);
      const effectiveActorId = isIsolatedGroupLane ? null : cleanActorId;
      const effectiveBrowserMcpUrl =
        effectiveTrustTier === "private" ? resolvedBrowserMcpUrl : null;
      const actorEnvOverrides = this._resolveActorEnvOverrides(
        effectiveActorId,
        effectiveTrustTier,
      );
      const lane =
        effectiveActorId || effectiveTrustTier !== "private"
          ? "branch"
          : "primary";
      const laneKey = conversationId
        ? `conv:${effectiveActorId || (isIsolatedGroupLane ? `group-${effectiveTrustTier}` : "local-owner")}:${conversationId}`
        : `direct:${effectiveActorId || (isIsolatedGroupLane ? `group-${effectiveTrustTier}` : "local-owner")}:${id}`;
      let markDirectFinished;
      const directLifecycleDone = new Promise((resolve) => {
        markDirectFinished = resolve;
      });
      this._turnDoneResolvers.set(id, markDirectFinished);

      const turn = {
        id,
        session: conversationId || null,
        repoId: null,
        branch: "main",
        branchTitle: "Main",
        branchOwner: null,
        sender: normSender,
        chatType: resolvedChatType,
        trustTier: effectiveTrustTier,
        untrustedMode: effectiveUntrustedMode,
        groupSpeaker: normGroupSpeaker,
        groupScope: cleanGroupScope,
        activeProposalId: null,
        routeReason: "direct_session",
        laneKey,
        modelId: cleanModelId,
        events: [],
        lastCursor: null,
        seenCursors: new Set(),
        status: "running",
        text: "",
        _textDeltas: 0,
        pending: [],
        messageId: "assistant-" + id,
        requestSignature,
        userMessage: {
          id,
          role: "user",
          text,
          components: [],
          createdAt: new Date().toISOString(),
        },
        owner,
        actorId: effectiveActorId,
        billingActorId,
        actorBrowserMcpUrl: effectiveBrowserMcpUrl,
        sourceChannel:
          typeof sourceChannel === "string" && sourceChannel.trim()
            ? sourceChannel.trim().toLowerCase()
            : null,
        envOverrides: actorEnvOverrides,
        tools: [],
        cancelled: false,
        queued: false,
      };
      this.turns.set(id, turn);

      const dispatchDirectNow = async () => {
        if (turn.cancelled) {
          this._resolveTurnLifecycle(id);
          return this.turns.get(id) || turn;
        }
        const speakerBody = formatPromptWithSpeaker(
          text,
          normSender,
          resolvedChatType,
        );
        const groupSpeakerContext = buildGroupSpeakerContextWrapper(
          normGroupSpeaker,
          cleanGroupScope,
          effectiveTrustTier,
        );
        const recentDirectAssistantText =
          (conversationId && this.bySession.get(conversationId)?.text) || "";
        const [vaultHint, uploadsHint, promotionHint] = await Promise.all([
          this._buildInteractiveCardHint(text, effectiveTrustTier, {
            hasBrowserSurface: Boolean(effectiveBrowserMcpUrl),
            sourceChannel: turn.sourceChannel,
            recentAssistantText: recentDirectAssistantText,
          }),
          this._buildPersonalUploadsHint(effectiveActorId, effectiveTrustTier),
          this._buildCompanyPromotionHint(text, effectiveActorId, effectiveTrustTier),
        ]);
        const directParts = [];
        if (groupSpeakerContext) directParts.push(groupSpeakerContext);
        if (vaultHint) directParts.push(vaultHint);
        if (promotionHint) directParts.push(promotionHint);
        if (uploadsHint) directParts.push(uploadsHint);
        directParts.push(speakerBody);
        const promptParams = {
          text: directParts.join("\n\n"),
          session: conversationId || null,
          model: cleanModelId,
          images: images || [],
          ...(effectiveBrowserMcpUrl && this.supportsBrowserMcpRouting()
            ? { browser_mcp_url: effectiveBrowserMcpUrl }
            : {}),
        };
        if (this.supportsTrustTiers()) {
          promptParams.trust_tier = effectiveTrustTier;
          if (effectiveTrustTier === "untrusted") {
            promptParams.untrusted_mode = effectiveUntrustedMode || "chat";
          }
        }

        turn._lastDispatchedText = promptParams.text;
        this.invalidateSnapshotCache(effectiveActorId);
        const accepted = await this._requestPromptWithBusyRetry(
          () => promptParams,
          {
            id,
            lane,
            laneKey,
            actorId: effectiveActorId,
            trustTier: effectiveTrustTier,
            turn,
          },
        );
        turn.queued = false;
        const resolvedTurn = this.turns.get(id) || turn;
        const resolvedSession = resolvedTurn.session || conversationId;
        if (resolvedSession) {
          this.bySession.set(resolvedSession, resolvedTurn);
          this._rememberSessionMeta(resolvedSession, resolvedTurn);
        }
        this.invalidateSnapshotCache(effectiveActorId);
        if (accepted.already_accepted) await this.replay("events", { turn: id });
        return resolvedTurn;
      };

      const convChainKey = conversationId
        ? `${cleanActorId || "local-owner"}::${conversationId}`
        : null;
      const priorConvPromise = convChainKey
        ? this.conversationChains.get(convChainKey) || null
        : null;

      if (!priorConvPromise) {
        if (convChainKey) {
          this.conversationChains.set(convChainKey, directLifecycleDone);
          directLifecycleDone.finally(() => {
            if (this.conversationChains.get(convChainKey) === directLifecycleDone) {
              this.conversationChains.delete(convChainKey);
            }
          });
        }
        try {
          return await dispatchDirectNow();
        } catch (e) {
          this._resolveTurnLifecycle(id);
          this.turns.delete(id);
          if (conversationId && this.bySession.get(conversationId) === turn)
            this.bySession.delete(conversationId);
          throw e;
        }
      }

      // Same-conversation serialization: queue behind the active turn on this
      // exact conversationId while different conversations/channels run in parallel.
      turn.queued = true;
      const queuedNotice = {
        turn: id,
        cursor: "queued-0",
        data: {
          type: "notice",
          text: "Queued behind active turn in this conversation...",
        },
      };
      turn.events.push(queuedNotice);
      this.emit("update", turn, queuedNotice);

      const chainedDone = priorConvPromise
        .catch(() => {})
        .then(async () => {
          if (turn.cancelled) {
            this._resolveTurnLifecycle(id);
            return;
          }
          try {
            await dispatchDirectNow();
            await directLifecycleDone;
          } catch (err) {
            turn.queued = false;
            turn.status = "failed";
            turn.error = flattenUtf8(err?.message || String(err));
            this._resolveTurnLifecycle(id);
            this.emit("update", turn, {
              turn: id,
              data: { type: "turn_end", exit_code: 1 },
            });
          }
        });

      this.conversationChains.set(convChainKey, chainedDone);
      chainedDone.finally(() => {
        if (this.conversationChains.get(convChainKey) === chainedDone) {
          this.conversationChains.delete(convChainKey);
        }
      });

      return turn;
    }

    // Git-Repo Conversation Architecture:
    // 1. Route inbound message (Tier 1 replyTo/branch -> Tier 2 heuristics -> Tier 3 winnow)
    // 2. Record durable inbound commit BEFORE calling omos
    // 3. Dispatch on dedicated trunk (`main`) or isolated branch runner (`stream/<slug>`)
    const repoStore = this._ensureRepos();
    const targetRepoId = repoId || knownSessionRepo?.repoId || "default";
    const existingRepo = repoStore.load(targetRepoId);
    const effectiveChatTypeForRoute =
      explicitChatType || existingRepo.chatType || "private";
    const requestedTrustTier =
      explicitTrustTier ||
      (explicitChatType
        ? defaultTrustTierForChatType(explicitChatType)
        : existingRepo.trustTier ||
          defaultTrustTierForChatType(effectiveChatTypeForRoute));

    const routeActorId =
      requestedTrustTier !== "private" && Boolean(normGroupSpeaker)
        ? null
        : cleanActorId;
    const routeActorPrefix = routeActorId ? `${routeActorId}::` : "";
    const mainBranchKey =
      requestedTrustTier === "private"
        ? `${routeActorPrefix}${targetRepoId}::main`
        : `${routeActorPrefix}${targetRepoId}::${requestedTrustTier}::main`;
    const mainBusy =
      this.branchChains.has(mainBranchKey) ||
      this._routingMainKeys.has(mainBranchKey);
    const explicitBranchArg = branch || knownSessionRepo?.branch || null;
    const reserveMainSlot =
      !mainBusy &&
      !explicitBranchArg &&
      !replyToTurnId &&
      !hasExplicitBranchRequest(text);
    if (reserveMainSlot) {
      this._routingMainKeys.add(mainBranchKey);
    }

    let routed;
    let begun;
    try {
      routed = await routeInboundTurn({
        text,
        repoId: targetRepoId,
        replyToTurnId,
        explicitBranch: explicitBranchArg,
        sender: normSender,
        chatType: explicitChatType,
        trustTier: requestedTrustTier,
        mainBusy,
        repoStore,
        env: this.env,
        fetchImpl: this.fetchImpl,
      });

      begun = repoStore.beginTurn({
        repoId: routed.repoId,
        turnId: id,
        branch: routed.branch,
        branchTitle: routed.branchTitle,
        slug: routed.slug,
        userText: text,
        sender: normSender,
        chatType: explicitChatType,
        topicThreadId,
        trustTier: requestedTrustTier,
      });
    } catch (err) {
      if (reserveMainSlot) {
        this._routingMainKeys.delete(mainBranchKey);
      }
      throw err;
    }

    const effectiveTrustTier = normalizeTrustTier(begun.trustTier, "private");
    const effectiveUntrustedMode =
      effectiveTrustTier === "untrusted"
        ? normalizedUntrustedMode || "chat"
        : null;
    const isIsolatedGroupLane =
      effectiveTrustTier !== "private" && Boolean(normGroupSpeaker);
    const effectiveActorId = isIsolatedGroupLane ? null : cleanActorId;
    const effectiveBrowserMcpUrl =
      effectiveTrustTier === "private" ? resolvedBrowserMcpUrl : null;
    const actorEnvOverrides = this._resolveActorEnvOverrides(
      effectiveActorId,
      effectiveTrustTier,
    );
    const lane =
      effectiveActorId ||
      begun.branch !== "main" ||
      effectiveTrustTier !== "private"
        ? "branch"
        : "primary";
    const actorPrefix = effectiveActorId ? `${effectiveActorId}::` : "";
    const branchKey =
      effectiveTrustTier === "private"
        ? `${actorPrefix}${begun.repoId}::${begun.branch}`
        : `${actorPrefix}${begun.repoId}::${effectiveTrustTier}::${begun.branch}`;

    let markTurnFinished;
    const lifecycleDone = new Promise((resolve) => {
      markTurnFinished = resolve;
    });
    this._turnDoneResolvers.set(id, markTurnFinished);

    const turn = {
      id,
      session: begun.sessionId || null,
      repoId: begun.repoId,
      repoTrustTier: begun.repoTrustTier || "private",
      branch: begun.branch,
      branchTitle: begun.branchTitle,
      branchOwner: begun.owner || null,
      sender: normSender,
      chatType: begun.chatType || "private",
      trustTier: effectiveTrustTier,
      untrustedMode: effectiveUntrustedMode,
      groupSpeaker: normGroupSpeaker,
      groupScope: cleanGroupScope,
      activeProposalId: null,
      topicThreadId: begun.topicThreadId ?? null,
      routeReason: routed.reason,
      laneKey: branchKey,
      forceStatusPreamble: Boolean(routed.forceStatusPreamble),
      modelId: cleanModelId,
      images: images || [],
      events: [],
      lastCursor: null,
      seenCursors: new Set(),
      status: "running",
      text: "",
      _textDeltas: 0,
      _toolStartCount: 0,
      _overflowRetried: false,
      _overflowSignal: null,
      pending: [],
      messageId: "assistant-" + id,
      requestSignature,
      userMessage: {
        id,
        role: "user",
        text,
        components: [],
        createdAt: new Date().toISOString(),
      },
      owner,
      actorId: effectiveActorId,
      billingActorId,
      actorBrowserMcpUrl: effectiveBrowserMcpUrl,
      sourceChannel:
        typeof sourceChannel === "string" && sourceChannel.trim()
          ? sourceChannel.trim().toLowerCase()
          : null,
      envOverrides: actorEnvOverrides,
      tools: [],
      cancelled: false,
      queued: false,
    };
    this.turns.set(id, turn);

    const dispatchNow = async () => {
      if (turn.cancelled) {
        this._resolveTurnLifecycle(id);
        return this.turns.get(id) || turn;
      }
      const isMainTrunk =
        begun.branch === "main" && effectiveTrustTier === begun.repoTrustTier;
      if (isMainTrunk) {
        const repoNow = repoStore.load(begun.repoId);
        const rotation = repoStore.shouldRotateTrunk(repoNow);
        if (rotation.rotate) {
          repoStore.rotateTrunkSession(begun.repoId, rotation.reason);
          turn.session = null;
          if (repoNow.turnIndex[id]) {
            repoNow.turnIndex[id].sessionId = null;
          }
        }
      }
      const branchRecord =
        begun.branch !== "main"
          ? repoStore.load(begun.repoId).branches[begun.branch]
          : null;
      const priorCompletedOnBranch =
        begun.branch !== "main" &&
        (begun.priorBranchStatus === "completed" ||
          Boolean(
            repoStore
              .load(begun.repoId)
              .commits.some(
                (c) =>
                  c.branch === begun.branch &&
                  c.kind === "squash_merge" &&
                  c.turnId !== id,
              ) &&
              branchRecord &&
              !["waiting", "paused", "failed"].includes(
                begun.priorBranchStatus || "",
              ),
          ));
      if (priorCompletedOnBranch) {
        if (branchRecord?.sessionId) {
          branchRecord.previousSessions = Array.isArray(
            branchRecord.previousSessions,
          )
            ? [...branchRecord.previousSessions.slice(-7), branchRecord.sessionId]
            : [branchRecord.sessionId];
          branchRecord.sessionId = null;
          repoStore.save(repoStore.load(begun.repoId));
        }
        turn.session = null;
      } else {
        const latestSession = repoStore.refreshTurnSession(
          begun.repoId,
          begun.branch,
          effectiveTrustTier,
        );
        if (latestSession && !turn.session) {
          turn.session = latestSession;
        }
      }
      const recentRepoState = repoStore.load(begun.repoId);
      const recentRepoAssistantText =
        begun.branch === "main"
          ? recentRepoState?.mainExchanges?.at(-1)?.assistant || ""
          : recentRepoState?.branches?.[begun.branch]?.lastAssistantMessage ||
            recentRepoState?.mainExchanges?.at(-1)?.assistant ||
            "";
      const [repoInteractiveCardHint, repoUploadsHint, repoPromotionHint] =
        await Promise.all([
          this._buildInteractiveCardHint(text, effectiveTrustTier, {
            hasBrowserSurface: Boolean(effectiveBrowserMcpUrl),
            sourceChannel: turn.sourceChannel,
            recentAssistantText: recentRepoAssistantText,
          }),
          this._buildPersonalUploadsHint(effectiveActorId, effectiveTrustTier),
          this._buildCompanyPromotionHint(text, effectiveActorId, effectiveTrustTier),
        ]);
      const buildDispatchParams = () => {
        const effectivePrompt = this._buildRepoPromptPayload(
          repoStore,
          {
            ...begun,
            sender: normSender,
            chatType: begun.chatType || "private",
            trustTier: effectiveTrustTier,
            groupSpeaker: normGroupSpeaker,
            groupScope: cleanGroupScope,
            hasBrowserSurface: Boolean(effectiveBrowserMcpUrl),
            sourceChannel: turn.sourceChannel,
            needsBranchHandoff: begun.branch !== "main" && !turn.session,
          },
          text,
          routed.forceStatusPreamble,
          repoUploadsHint,
          repoPromotionHint,
          repoInteractiveCardHint,
        );
        const params = {
          text: effectivePrompt,
          session: turn.session || null,
          model: cleanModelId,
          images: images || [],
          ...(turn.actorBrowserMcpUrl && this.supportsBrowserMcpRouting()
            ? { browser_mcp_url: turn.actorBrowserMcpUrl }
            : {}),
        };
        if (this.supportsTrustTiers()) {
          params.trust_tier = effectiveTrustTier;
          if (effectiveTrustTier === "untrusted") {
            params.untrusted_mode = effectiveUntrustedMode || "chat";
          }
        }
        return params;
      };
      let accepted;
      this.invalidateSnapshotCache();
      try {
        const dispatchWithSave = () => {
          const params = buildDispatchParams();
          turn._lastDispatchedText = params.text;
          return params;
        };
        accepted = await this._requestPromptWithBusyRetry(dispatchWithSave, {
          id,
          lane,
          laneKey: branchKey,
          actorId: effectiveActorId,
          trustTier: effectiveTrustTier,
          turn,
        });
      } catch (err) {
        if (
          isMainTrunk &&
          !turn._overflowRetried &&
          isContextOverflowError(err?.message || String(err))
        ) {
          turn._overflowRetried = true;
          turn.session = null;
          repoStore.rotateTrunkSession(begun.repoId, "context_overflow");
          accepted = await this.native.request(
            "prompt",
            buildDispatchParams(),
            {
              id,
              lane,
              laneKey: branchKey,
              ...(effectiveActorId ? { actorId: effectiveActorId } : {}),
              trustTier: effectiveTrustTier,
              ...(turn.actorBrowserMcpUrl
                ? { actorBrowserMcpUrl: turn.actorBrowserMcpUrl }
                : {}),
              ...(turn.envOverrides ? { envOverrides: turn.envOverrides } : {}),
            },
          );
        } else {
          throw err;
        }
      }
      turn.queued = false;
      const resolvedTurn = this.turns.get(id) || turn;
      if (resolvedTurn.session) {
        this.bySession.set(resolvedTurn.session, resolvedTurn);
        this._rememberSessionMeta(resolvedTurn.session, resolvedTurn);
      }
      this.invalidateSnapshotCache();
      if (accepted.already_accepted) {
        await this.replay("events", { turn: id });
      }
      return resolvedTurn;
    };

    const priorBranchPromise = this.branchChains.get(branchKey) || null;
    if (!priorBranchPromise) {
      this.branchChains.set(branchKey, lifecycleDone);
      if (reserveMainSlot) {
        this._routingMainKeys.delete(mainBranchKey);
      }
      lifecycleDone.finally(() => {
        if (this.branchChains.get(branchKey) === lifecycleDone) {
          this.branchChains.delete(branchKey);
        }
      });
      try {
        return await dispatchNow();
      } catch (e) {
        repoStore.failTurn({
          repoId: begun.repoId,
          turnId: id,
          error: e?.message || String(e),
        });
        this._resolveTurnLifecycle(id);
        this.turns.delete(id);
        if (turn.session && this.bySession.get(turn.session) === turn)
          this.bySession.delete(turn.session);
        throw e;
      }
    }

    if (reserveMainSlot) {
      this._routingMainKeys.delete(mainBranchKey);
    }

    // Same-branch concurrency: queue cleanly behind the active turn on this exact
    // branch so `TurnInProgress` / `WorkspaceExecutionBusy` never surfaces, while
    // sibling branches and `main` run 100% concurrently on their own runners.
    turn.queued = true;
    const queuedNotice = {
      turn: id,
      cursor: "queued-0",
      data: {
        type: "notice",
        text: `Queued behind active turn on ${begun.branch}...`,
      },
    };
    turn.events.push(queuedNotice);
    this.emit("update", turn, queuedNotice);

    const chainedDone = priorBranchPromise
      .catch(() => {})
      .then(async () => {
        if (turn.cancelled) {
          this._resolveTurnLifecycle(id);
          return;
        }
        try {
          await dispatchNow();
          await lifecycleDone;
        } catch (err) {
          turn.queued = false;
          turn.status = "failed";
          turn.error = flattenUtf8(err?.message || String(err));
          repoStore.failTurn({
            repoId: begun.repoId,
            turnId: id,
            error: turn.error,
          });
          this._resolveTurnLifecycle(id);
          this.emit("update", turn, {
            turn: id,
            data: { type: "turn_end", exit_code: 1 },
          });
        }
      });

    this.branchChains.set(branchKey, chainedDone);
    chainedDone.finally(() => {
      if (this.branchChains.get(branchKey) === chainedDone) {
        this.branchChains.delete(branchKey);
      }
    });

    return turn;
  }

  async replay(method, params, options = {}) {
    let offset = 0,
      last = null;
    do {
      const page = await this.native.request(
        method,
        { ...params, offset },
        options,
      );
      for (const event of page.events) {
        last = event.turn;
        const existing = this.turns.get(event.turn);
        const alreadySeen =
          existing &&
          event.cursor !== undefined &&
          event.cursor !== null &&
          ((typeof event.cursor === "number" &&
            existing.lastCursor !== null &&
            event.cursor <= existing.lastCursor) ||
            existing.seenCursors?.has(event.cursor) ||
            existing.events.some((e) => e.cursor === event.cursor));
        if (!alreadySeen) this.accept(event);
      }
      const finished = page.next_offset === offset || page.events.length < 32;
      offset = page.next_offset;
      if (finished) {
        const turn = this.turns.get(last);
        if (
          turn &&
          !page.active &&
          !["completed", "failed"].includes(turn.status)
        ) {
          turn.status = "failed";
          turn.pending = [];
          turn.error =
            "This native invocation was interrupted. Its saved task and evidence are retained; continue it explicitly.";
          this._resolveTurnLifecycle(turn.id);
        }
        break;
      }
    } while (true);
    return last ? this.turns.get(last) : null;
  }

  async restoreTurn(session, { actorId = null } = {}) {
    if (this.restorations.has(session)) return this.restorations.get(session);
    if (this.bySession.has(session)) return this.bySession.get(session);
    const effectiveActorId =
      normalizeActorId(actorId) ||
      this.sessionMeta.get(session)?.ownerActorId ||
      null;
    const restore = this.replay(
      "session.events",
      { session },
      effectiveActorId ? { actorId: effectiveActorId } : {},
    ).catch((error) => {
      if (error.code === "FileNotFound") return null;
      throw error;
    });
    this.restorations.set(session, restore);
    try {
      return await restore;
    } finally {
      this.restorations.delete(session);
    }
  }

  message(turn) {
    return {
      id: turn.messageId,
      role: "assistant",
      text: turn.text,
      components: turn.tools,
      createdAt: new Date().toISOString(),
    };
  }

  turnEnvelopeMeta(turn) {
    return {
      turnId: turn.id,
      branch: turn.branch || "main",
      branchTitle: turn.branchTitle || "Main",
      trustTier: normalizeTrustTier(turn.trustTier, "private"),
      ...(turn.repoId ? { repoId: turn.repoId } : {}),
      ...(turn.branchOwner ? { owner: turn.branchOwner } : {}),
      ...(turn.sender ? { sender: turn.sender } : {}),
    };
  }

  envelope(turn, event) {
    const d = event?.data;
    if (!d || typeof d !== "object") return null;
    const meta = this.turnEnvelopeMeta(turn);
    switch (d.type) {
      case "session":
        return {
          type: "session",
          data: { conversationId: d.session_id, ...meta },
        };
      case "text_delta": {
        if (typeof d.text === "string") {
          return { type: "text", data: { text: d.text } };
        }
        const coerced = coerceEventText(d.text);
        return coerced ? { type: "text", data: { text: coerced } } : null;
      }
      case "assistant_started":
      case "assistant_restarted":
        return { type: "message.replace", data: { text: "" } };
      case "tool_end":
      case "tool_progress":
      case "command_output":
        return {
          type: "component.update",
          data:
            turn.tools.find((tool) => tool.id === d.call_id) ||
            turn.tools.at(-1),
        };
      case "tool_start":
        return {
          type: "component",
          data: turn.tools.find((t) => t.id === d.call_id),
        };
      case "input_required": {
        if (turn.status !== "waiting" || !turn.pending.length) return null;
        const ownerOnlyApproval =
          normalizeTrustTier(turn.trustTier, "private") !== "private";
        const proposalId =
          event.proposalId ||
          turn.activeProposalId ||
          turn.pending.find((p) => p?.proposalId)?.proposalId ||
          null;
        return {
          type: "input",
          data: {
            requests: turn.pending,
            ...meta,
            ownerOnlyApproval,
            ...(proposalId ? { proposalId } : {}),
          },
        };
      }
      case "notice": {
        const label = coerceEventText(d.text).trim();
        return label ? { type: "status", data: { label } } : null;
      }
      case "turn_end":
        return turn.error
          ? { type: "error", data: { message: turn.error, ...meta } }
          : {
              type: "complete",
              data: {
                conversationId: turn.session,
                ...meta,
                message: this.message(turn),
              },
            };
      case "result":
        return null;
      default:
        return null;
    }
  }

  async answer(session, requestId, optionId, text, turnId = null, decidedBy = null) {
    const turn =
      (turnId && this.turns.get(turnId)) ||
      (session && (this.bySession.get(session) || this.turns.get(session))) ||
      [...this.turns.values()].findLast(
        (t) =>
          t.status === "waiting" &&
          t.pending.some((r) => r.requestId === requestId),
      );
    if (!turn) throw Error("No active input request");
    const request = turn.pending.find((r) => r.requestId === requestId);
    if (!request) throw Error("This input request is no longer active");
    const nativeTurnId = turn.activeNativeTurnId || turn.id;
    if (request.kind === "approval") {
      const approved = optionId === "approve";
      await this.native.request("input", {
        turn: nativeTurnId,
        request_id: Number(requestId),
        approved,
      });
      const proposalId = request.proposalId || turn.activeProposalId || null;
      if (proposalId && turn.repoId && this.repos) {
        try {
          this.repos.decideProposal(turn.repoId, proposalId, {
            decision: approved ? "approved" : "rejected",
            decidedBy: decidedBy || "owner",
          });
        } catch {}
      }
      turn.activeProposalId = null;
      turn.pending = [];
    } else {
      request.answer =
        optionId !== undefined
          ? request.options.find((o) => o.id === optionId)?.label
          : text;
      if (typeof request.answer !== "string" || !request.answer.trim())
        throw Error("Choose an answer or enter a value");
      if (turn.pending.every((r) => typeof r.answer === "string")) {
        await this.native.request("input", {
          turn: nativeTurnId,
          request_id: request.batchId,
          answers: turn.pending.map((r) => r.answer),
        });
        turn.activeProposalId = null;
        turn.pending = [];
      }
    }
    if (!turn.pending.length) {
      turn.status = "running";
      if (turn.repoId && this.repos) {
        this.repos.markTurnResumed({ repoId: turn.repoId, turnId: turn.id });
      }
    }
    this.emit("update", turn, { data: { type: "input_resolved" } });
    return turn;
  }

  async cancel(session, owner, turnId = null) {
    const explicitTurnId =
      typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    const turn = explicitTurnId
      ? this.turns.get(explicitTurnId) || null
      : (session && (this.bySession.get(session) || this.turns.get(session))) ||
        [...this.turns.values()].findLast(
          (t) =>
            t.owner === owner && ["running", "waiting"].includes(t.status),
        );
    if (!turn) {
      if (explicitTurnId) return;
      throw Error("No active turn");
    }
    if (
      explicitTurnId &&
      !turn.queued &&
      !["running", "waiting"].includes(turn.status)
    ) {
      return;
    }
    if (turn.queued) {
      turn.cancelled = true;
      turn.queued = false;
      turn.status = "failed";
      turn.error = "Cancelled";
      if (turn.repoId && this.repos) {
        this.repos.interruptTurn({
          repoId: turn.repoId,
          turnId: turn.id,
          status: "interrupted",
          reason: "Cancelled",
          assistantText: turn.text,
        });
      }
      this._resolveTurnLifecycle(turn.id);
      this.emit("update", turn, {
        turn: turn.id,
        data: { type: "turn_end", exit_code: 1 },
      });
      return;
    }
    turn.cancelled = true;
    await this.native.request("cancel", {
      turn: turn.activeNativeTurnId || turn.id,
    });
  }

  async cancelActorSessions(actorId, { reason = "actor_revoked" } = {}) {
    const cleanActorId = normalizeActorId(actorId);
    if (!cleanActorId) return { cancelledCount: 0, turnIds: [] };
    const cancelledIds = [];
    for (const turn of [...this.turns.values()]) {
      const turnActor =
        normalizeActorId(turn.actorId) ||
        (turn.session
          ? normalizeActorId(this.sessionMeta.get(turn.session)?.ownerActorId)
          : null);
      if (turnActor !== cleanActorId) continue;
      if (!["running", "waiting"].includes(turn.status) && !turn.queued) {
        continue;
      }
      cancelledIds.push(turn.id);
      try {
        await this.cancel(turn.session, turn.owner, turn.id);
      } catch {
        // Native host might be offline or already finished; force local teardown cleanly.
      }
      if (["running", "waiting"].includes(turn.status) || turn.queued) {
        turn.cancelled = true;
        turn.queued = false;
        turn.status = "failed";
        turn.error = reason || "actor_revoked";
        turn.pending = [];
        if (turn.repoId && this.repos) {
          try {
            this.repos.failTurn({
              repoId: turn.repoId,
              turnId: turn.id,
              error: turn.error,
              assistantText: turn.text,
            });
          } catch {}
        }
        this._resolveTurnLifecycle(turn.id);
        this.emit("update", turn, {
          turn: turn.id,
          data: { type: "turn_end", exit_code: 1 },
        });
      }
    }
    return {
      cancelledCount: cancelledIds.length,
      turnIds: cancelledIds,
    };
  }

  async steer(session, text, turnId = null) {
    const turn =
      (turnId && this.turns.get(turnId)) || this.bySession.get(session);
    if (!turn) throw Error("No active turn");
    await this.native.request("steer", {
      turn: turn.activeNativeTurnId || turn.id,
      text,
    });
  }
}
