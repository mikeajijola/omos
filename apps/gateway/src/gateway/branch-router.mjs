import {
  compactSingleLine,
  defaultTrustTierForChatType,
  normalizeChatType,
  normalizeSender,
  normalizeTrustTier,
  senderDisplayName,
  senderMatches,
} from "./thread-repo.mjs";

function isBranchVisibleToTier(branch, viewerTier, fallbackRepoTier = "private") {
  if (!branch) return false;
  if (!viewerTier || viewerTier === "private") return true;
  const bTier = normalizeTrustTier(branch.trustTier, fallbackRepoTier);
  if (viewerTier === "untrusted") return bTier === "untrusted";
  if (viewerTier === "shared") return bTier !== "private";
  return true;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "from",
  "into",
  "about",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "it",
  "this",
  "that",
  "these",
  "those",
  "i",
  "me",
  "my",
  "we",
  "our",
  "you",
  "your",
  "please",
  "can",
  "could",
  "would",
  "should",
  "just",
  "now",
  "right",
  "also",
  "too",
  "very",
  "some",
  "any",
  "all",
  "new",
  "up",
  "out",
  "off",
  "ro",
  "fo",
  "ti",
  "ot",
]);

const GENERIC_BOILERPLATE_WORDS = new Set([
  "create",
  "write",
  "make",
  "put",
  "save",
  "do",
  "run",
  "start",
  "kick",
  "look",
  "looking",
  "develop",
  "developing",
  "ability",
  "capability",
  "capabilities",
  "explore",
  "exploring",
  "file",
  "files",
  "folder",
  "directory",
  "data",
  "workspace",
  "tmp",
  "path",
  "text",
  "txt",
  "md",
  "json",
  "summary",
  "report",
  "task",
  "stream",
  "branch",
  "thread",
  "separate",
  "parallel",
  "fork",
  "help",
  "let",
  "lets",
  "go",
  "ahead",
  "exact",
  "followed",
  "newline",
  "state",
  "byte",
  "bytes",
  "size",
  "line",
  "lines",
]);

const ACTION_VERBS_RE =
  /\b(?:create|write|build|implement|deploy|apply|fix|refactor|research|draft|generate|setup|configure|install|open|browse|navigate|download|upload|scrape|audit|analyze|analyse|migrate|update|edit|patch|delete|remove|compile|execute|launch|provision|verify|inspect|fetch|extract|summarize|summarise)\b/i;

const QUESTION_STARTER_RE =
  /^(?:(?:what|why|how|when|where|who|which)\b(?!\s+(?:if|about)\s+(?:you|we)\b)|(?:is|are|was|were|did|does)\b|do\s+(?:you|we|i|they|these|those|any|all)\b|have\s+(?:you|we|they|any|all)\b|has\s+(?:it|that|this|anything|everything|the)\b|can\s+you\s+(?:explain|tell)|could\s+you\s+(?:explain|tell)|status\b)/i;

const IMPERATIVE_MUTATION_RE =
  /\b(?:please|now|also|then|and\s+(?:also\s+)?)\s+(?:create|write|build|implement|deploy|apply|fix|refactor|research|draft|generate|setup|configure|install|open|browse|navigate|download|upload|scrape|audit|analyze|analyse|migrate|update|edit|patch|delete|remove|compile|execute|launch|provision|verify|inspect|fetch|extract)\b/i;

const UNBLOCK_CONFIRMATION_RE =
  /\b(?:is\s+logged\s+in|logged\s+in|i(?:'ve|\s+have)?\s+logged|is\s+signed\s+in|signed\s+in|i(?:'ve|\s+have)?\s+signed|authenticated|finished\s+(?:logging|signing)|approved|approve|go\s+ahead|proceed|continue|resume|try\s+again|retry|ready\s+now|all\s+set|unblocked|solved\s+(?:the\s+)?captcha|completed\s+(?:the\s+)?(?:login|2fa|verification|captcha))\b|^(?:ok(?:ay)?[,\s]+)?(?:all\s+)?done\b|\bi(?:'m|\s+am)?\s+done\b/i;

const GENERIC_UNBLOCK_WORDS = new Set([
  "logged",
  "signed",
  "login",
  "signin",
  "authenticated",
  "finished",
  "logging",
  "signing",
  "approved",
  "approve",
  "proceed",
  "continue",
  "resume",
  "try",
  "again",
  "retry",
  "ready",
  "set",
  "unblocked",
  "solved",
  "captcha",
  "completed",
  "verification",
  "done",
  "okay",
]);

const CASUAL_GREETING_RE =
  /^(?:hi|hello|hey|yo|hiya|howdy|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ty|ok|okay|k|cool|got\s+it|nice|great|awesome|perfect|sounds\s+good|ping)[!.?\s]*$/i;

const REPO_STATUS_QUERY_RE =
  /^(?:\/branches\b|(?:what|which)\s+(?:branches|streams|work\s+streams|background\s+streams|tasks|jobs)\s+(?:are|is|have|did)\b[^;\n]*\??|(?:did|have|are)\s+(?:both|all|the|my|our)\s+(?:branches|streams)\b[^;\n]*\??|(?:briefly\s+)?(?:summarize|summarise|show|list|check)\s+[^;\n]*\b(?:branches|streams)\b[^;\n]*|(?:git\s+status|branch\s+status|stream\s+status)[!.?\s]*|what(?:'s|\s+is)\s+(?:currently\s+)?(?:running|happening|going\s+on)(?:\s+right\s+now|\s+at\s+the\s+moment)?[!.?\s]*)$/i;

const EXPLICIT_BRANCH_SLASH_RE = /^\/(?:branch|new|fork|parallel|stream)\b/i;

const EXPLICIT_BRANCH_PHRASE_RE =
  /\b(?:in\s+(?:a\s+)?(?:new|separate)\s+(?:thread|branch|stream|chat)|on\s+(?:a\s+)?(?:new|separate)\s+(?:thread|branch|stream)|(?:start|open|create|spin\s+up|run(?:\s+(?:this|it|that))?)\s+(?:a\s+)?(?:new|separate)\s+(?:thread|branch|stream)|in\s+parallel(?:\s+while\b|\b)|parallel\s+(?:thread|branch|stream)|fork\s+(?:this|a|into)\s+(?:a\s+)?(?:new\s+)?(?:thread|branch|stream))\b/i;

export function hasExplicitBranchRequest(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (EXPLICIT_BRANCH_SLASH_RE.test(trimmed)) return true;
  if (
    QUESTION_STARTER_RE.test(trimmed) &&
    !IMPERATIVE_MUTATION_RE.test(trimmed)
  ) {
    return false;
  }
  return EXPLICIT_BRANCH_PHRASE_RE.test(trimmed);
}

export function normalizeBranchName(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "main" || trimmed.toLowerCase() === "trunk") {
    return "main";
  }
  const withoutPrefix = trimmed.replace(/^stream\//i, "");
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) return "main";
  return `stream/${slug}`;
}

export function deriveBranchSlugAndTitle(text, existingBranches = {}) {
  const cleaned = String(text || "")
    .replace(EXPLICIT_BRANCH_SLASH_RE, " ")
    .replace(/https?:\/\/(?:www\.)?([a-z0-9-]+)\.[a-z.]+[^\s]*/gi, " $1 ")
    .replace(/\/data\/workspace\//gi, " ")
    .replace(/\.(?:txt|md|json|yaml|yml|csv|pdf|png|jpg|mjs|cjs|js|ts|zig|py)\b/gi, " ")
    .toLowerCase();

  const rawTokens = cleaned
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && tok.length <= 24 && !/^\d+$/.test(tok));

  const nonStop = [];
  for (const tok of rawTokens) {
    if (STOPWORDS.has(tok)) continue;
    if (!nonStop.includes(tok)) nonStop.push(tok);
  }

  const richTokens = nonStop.filter((tok) => !GENERIC_BOILERPLATE_WORDS.has(tok));
  const chosen =
    richTokens.length >= 2
      ? richTokens.slice(0, 4)
      : nonStop.length >= 1
        ? nonStop.slice(0, 4)
        : ["work-stream"];

  let baseSlug = chosen.join("-").slice(0, 40).replace(/-+$/g, "");
  if (!baseSlug) baseSlug = "work-stream";

  let slug = baseSlug;
  let seq = 2;
  while (existingBranches && existingBranches[`stream/${slug}`]) {
    slug = `${baseSlug}-${seq++}`;
  }

  const titleWords = (richTokens.length >= 2 ? richTokens : chosen)
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  const title = titleWords.join(" ") || "Work Stream";

  return {
    name: `stream/${slug}`,
    slug,
    title,
  };
}

export function checkFastHeuristics(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return { matched: true, target: "main", reason: "empty" };
  if (trimmed.length <= 56 && CASUAL_GREETING_RE.test(trimmed)) {
    return { matched: true, target: "main", reason: "heuristic_greeting" };
  }
  if (trimmed.length <= 160 && REPO_STATUS_QUERY_RE.test(trimmed)) {
    // Guard against compound prompts like "What streams are running? Also create /tmp/foo"
    if (
      !/\b(?:and\s+(?:also\s+)?(?:create|write|build|run|start|deploy|apply|fix)|also\s+(?:create|write|build|run|start|deploy|apply|fix))\b/i.test(
        trimmed,
      )
    ) {
      return {
        matched: true,
        target: "main",
        reason: "heuristic_status",
        forceStatusPreamble: true,
      };
    }
  }
  return { matched: false };
}

function extractKeywords(text) {
  const tokens = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(
      (tok) =>
        tok.length >= 3 &&
        !/^\d+$/.test(tok) &&
        !STOPWORDS.has(tok) &&
        !GENERIC_BOILERPLATE_WORDS.has(tok),
    );
  return new Set(tokens);
}

function buildBranchSnippet(b, { includeUser = false } = {}) {
  const parts = [];
  const summary = b?.summary ? compactSingleLine(b.summary, 140) : "";
  const lastAssistant = b?.lastAssistantMessage
    ? compactSingleLine(b.lastAssistantMessage, 180)
    : "";
  const lastUser = b?.lastUserMessage
    ? compactSingleLine(b.lastUserMessage, 140)
    : "";
  const err =
    b?.status === "failed" && b?.error ? compactSingleLine(b.error, 100) : "";

  if (b?.status === "completed" && summary) {
    parts.push(`summary: ${summary}`);
  } else {
    if (includeUser && lastUser) {
      parts.push(`last user: ${lastUser}`);
    }
    if (lastAssistant) {
      parts.push(`last assistant: ${lastAssistant}`);
    } else if (summary) {
      parts.push(`summary: ${summary}`);
    } else if (!includeUser && lastUser) {
      parts.push(`last user: ${lastUser}`);
    }
    if (err) {
      parts.push(`error: ${err}`);
    }
  }
  return parts.join("; ");
}

function buildBranchOwnershipMeta(b) {
  const ownerName = senderDisplayName(b?.owner);
  const lastSpeakerName = senderDisplayName(b?.lastSpeaker);
  const parts = [];
  if (ownerName) {
    parts.push(`owner: ${compactSingleLine(ownerName, 40)}`);
  }
  if (lastSpeakerName && lastSpeakerName !== ownerName) {
    parts.push(`last speaker: ${compactSingleLine(lastSpeakerName, 40)}`);
  }
  return parts.join(", ");
}

function speakerBranchAffinity(branch, normSender) {
  if (!branch || !normSender) return 0;
  if (branch.owner && senderMatches(branch.owner, normSender)) return 2;
  if (branch.lastSpeaker && senderMatches(branch.lastSpeaker, normSender)) return 1;
  return 0;
}

export function deterministicFallbackRoute(
  text,
  sortedBranches = [],
  { sender = null, chatType = "private" } = {},
) {
  const trimmed = String(text || "").trim();
  const lower = trimmed.toLowerCase();
  const normSender = normalizeSender(sender);
  void chatType;

  // 1. Explicit mention of an existing stream/<slug> branch in text
  for (const b of sortedBranches) {
    if (!b?.name) continue;
    if (lower.includes(b.name.toLowerCase())) {
      return { target: `continue:${b.name}`, reason: "fallback_branch_mention" };
    }
  }

  const hasFileOrCode =
    /(?:\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|```|https?:\/\/)/i.test(trimmed);
  const isPureQuestion =
    QUESTION_STARTER_RE.test(trimmed) &&
    !IMPERATIVE_MUTATION_RE.test(trimmed) &&
    !hasFileOrCode;

  // 2. Unblock / confirmation cues route to the matching or most recently updated
  //    waiting / running / failed branch instead of spawning a new_branch.
  //    In multi-user chats, prefer branches owned by (or last spoken on by) the sender.
  if (!isPureQuestion && UNBLOCK_CONFIRMATION_RE.test(trimmed)) {
    const activeCandidates = sortedBranches.filter(
      (b) => b && b.name && ["waiting", "running", "failed"].includes(b.status),
    );
    if (activeCandidates.length > 0) {
      const userKeywords = extractKeywords(trimmed);
      const statusTieRank = (status) => {
        if (status === "waiting") return 0;
        if (status === "failed") return 1;
        return 2;
      };
      const scored = activeCandidates.map((b) => {
        const branchKeywords = extractKeywords(
          [
            b.slug,
            b.title,
            b.lastAssistantMessage,
            b.lastUserMessage,
            b.summary,
          ]
            .filter(Boolean)
            .join(" "),
        );
        let overlap = 0;
        for (const kw of userKeywords) {
          if (branchKeywords.has(kw)) overlap++;
        }
        const affinity = speakerBranchAffinity(b, normSender);
        return { branch: b, overlap, affinity };
      });
      scored.sort((a, b) => {
        if (b.overlap !== a.overlap) return b.overlap - a.overlap;
        if (b.affinity !== a.affinity) return b.affinity - a.affinity;
        const timeDiff = String(b.branch.updatedAt || "").localeCompare(
          String(a.branch.updatedAt || ""),
        );
        if (timeDiff !== 0) return timeDiff;
        return statusTieRank(a.branch.status) - statusTieRank(b.branch.status);
      });
      return {
        target: `continue:${scored[0].branch.name}`,
        reason: "fallback_unblock_continue",
      };
    }

    // If no active branch is waiting/running/failed, still match a completed
    // branch when the unblock confirmation names a specific service/domain
    // keyword from that branch (e.g. "Gmail is logged in").
    const domainKeywords = [...extractKeywords(trimmed)].filter(
      (kw) => !GENERIC_UNBLOCK_WORDS.has(kw),
    );
    if (domainKeywords.length > 0) {
      const matchedCompleted = sortedBranches
        .filter((b) => b && b.name && b.status === "completed")
        .map((b) => {
          const branchKeywords = extractKeywords(
            [
              b.slug,
              b.title,
              b.lastAssistantMessage,
              b.lastUserMessage,
              b.summary,
            ]
              .filter(Boolean)
              .join(" "),
          );
          let overlap = 0;
          for (const kw of domainKeywords) {
            if (branchKeywords.has(kw)) overlap++;
          }
          const affinity = speakerBranchAffinity(b, normSender);
          return { branch: b, overlap, affinity };
        })
        .filter((item) => item.overlap > 0);
      if (matchedCompleted.length > 0) {
        matchedCompleted.sort((a, b) => {
          if (b.overlap !== a.overlap) return b.overlap - a.overlap;
          if (b.affinity !== a.affinity) return b.affinity - a.affinity;
          return String(b.branch.updatedAt || "").localeCompare(
            String(a.branch.updatedAt || ""),
          );
        });
        return {
          target: `continue:${matchedCompleted[0].branch.name}`,
          reason: "fallback_unblock_continue",
        };
      }
    }
  }

  // 3. Follow-up cues matching a waiting or active branch's keywords
  const followUpCue =
    /^(?:continue|resume|retry|update|on\s+that|for\s+that|add\s+to|also\s+in)\b/i.test(
      trimmed,
    );
  if (!isPureQuestion) {
    for (const b of sortedBranches) {
      if (!b?.slug) continue;
      const slugParts = b.slug.split("-").filter((p) => p.length >= 3);
      if (slugParts.length === 0) continue;
      const matchCount = slugParts.filter((p) => lower.includes(p)).length;
      if (
        (matchCount >= 2 && ["running", "waiting", "failed"].includes(b.status)) ||
        (followUpCue && matchCount >= 1)
      ) {
        return {
          target: `continue:${b.name}`,
          reason: "fallback_keyword_continue",
        };
      }
    }
  }

  // 4. Pure conversational questions without imperative mutation intent stay on main
  if (isPureQuestion) {
    return { target: "main", reason: "fallback_question" };
  }
  if (trimmed.endsWith("?") && !ACTION_VERBS_RE.test(trimmed) && !hasFileOrCode) {
    return { target: "main", reason: "fallback_question" };
  }

  // 5. Substantive task / imperative work request -> new_branch
  if (ACTION_VERBS_RE.test(trimmed) || hasFileOrCode || trimmed.length > 100) {
    return { target: "new_branch", reason: "fallback_new_branch" };
  }

  return { target: "main", reason: "fallback_main" };
}

export async function classifyWithWinnow({
  text,
  mainExchanges = [],
  branches = [],
  sender = null,
  chatType = "private",
  trustTier = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const rawEndpoint = env.OMOS_CLASSIFIER_URL || "";
  if (!rawEndpoint || typeof fetchImpl !== "function") return null;

  const trimmedEndpoint = rawEndpoint.replace(/\/+$/, "");
  const url = trimmedEndpoint.endsWith("/v1/systemone")
    ? trimmedEndpoint
    : `${trimmedEndpoint}/v1/systemone`;
  const model = env.OMOS_CLASSIFIER_MODEL || "winnow:e4b";
  const token = env.OMOS_CLASSIFIER_TOKEN || "";
  const timeoutMs = Number(env.OMOS_ROUTER_TIMEOUT_MS || 5000);
  const rawMinConfidence = env.OMOS_ROUTER_MIN_CONFIDENCE;
  const parsedMinConfidence =
    rawMinConfidence !== undefined &&
    rawMinConfidence !== null &&
    String(rawMinConfidence).trim() !== ""
      ? Number(rawMinConfidence)
      : 0;
  const minConfidence = Number.isFinite(parsedMinConfidence)
    ? parsedMinConfidence
    : 0;

  const normSender = normalizeSender(sender);
  const effectiveChatType = normalizeChatType(chatType);
  const isGroup =
    effectiveChatType === "group" || effectiveChatType === "supergroup";
  const speakerName = senderDisplayName(normSender);
  const effectiveTrustTier = trustTier ? normalizeTrustTier(trustTier) : null;

  // Rule #1: Untrusted speakers MUST NEVER see higher-tier branches or main exchanges.
  const filteredBranches =
    effectiveTrustTier === "untrusted"
      ? branches.filter((b) => normalizeTrustTier(b?.trustTier, "private") === "untrusted")
      : effectiveTrustTier === "shared"
        ? branches.filter((b) => normalizeTrustTier(b?.trustTier, "shared") !== "private")
        : branches;
  const filteredMainExchanges =
    effectiveTrustTier === "untrusted"
      ? []
      : effectiveTrustTier === "shared"
        ? mainExchanges.filter((ex) => ex?.trustTier !== "private")
        : mainExchanges;

  const candidateBranches = filteredBranches.slice(0, 8);
  const criteria = {
    main: "Front-desk conversation, casual chat, general questions, follow-up explanations, meta-questions about how the bot or branching works, or high-level status checks that do not start a new multi-step task and are NOT a retry/unblock reply (such as 'done', 'try again', 'approved', or 'logged in') for a waiting branch.",
    new_branch:
      "Start a genuinely new, independent multi-step task (coding, file edits, building, deploying, browser automation, or deep research) that is NOT a question, NOT meta-chat, and NOT a continuation or unblock reply for an existing branch.",
  };

  for (const b of candidateBranches) {
    const ownerMeta = buildBranchOwnershipMeta(b);
    const isSpeakerOwned =
      normSender && speakerBranchAffinity(b, normSender) >= 2;
    const ownerTag = isSpeakerOwned
      ? `${ownerMeta ? `, ${ownerMeta}` : ""}, OWNED BY CURRENT SPEAKER ${speakerName}`
      : ownerMeta
        ? `, ${ownerMeta}`
        : "";
    const snippet = buildBranchSnippet(b, { includeUser: false });
    const descDetail = snippet ? `, ${snippet}` : "";
    criteria[`continue:${b.name}`] =
      `Follow-ups, answers, retries, or unblock confirmations (such as logging in, approving, or saying done/try again) for existing branch ${b.name} (${b.title || b.slug}, status: ${b.status}${ownerTag}${descDetail}).`;
  }

  const latestHeaderLines = [];
  if (speakerName) {
    const handle = normSender?.username ? ` (@${normSender.username})` : "";
    latestHeaderLines.push(
      `Latest speaker: ${speakerName}${handle}${isGroup ? ` (chat: ${effectiveChatType})` : ""}`,
    );
  }
  latestHeaderLines.push(`Latest user message:\n${compactSingleLine(text, 900)}`);
  const stateLines = [latestHeaderLines.join("\n")];
  if (filteredMainExchanges.length > 0) {
    stateLines.push(
      "Recent main exchanges:\n" +
        filteredMainExchanges
          .slice(-2)
          .map(
            (ex) =>
              `User: ${compactSingleLine(ex.user, 160)}\nAssistant: ${compactSingleLine(ex.assistant, 200)}`,
          )
          .join("\n"),
    );
  }
  if (candidateBranches.length > 0) {
    stateLines.push(
      "Repository branches:\n" +
        candidateBranches
          .map((b) => {
            const ownerMeta = buildBranchOwnershipMeta(b);
            const ownerPart = ownerMeta ? ` | ${ownerMeta}` : "";
            const snippet = buildBranchSnippet(b, { includeUser: true });
            return `- ${b.name} [${b.status}] (${b.title || b.slug})${ownerPart}${snippet ? " | " + snippet : ""}`;
          })
          .join("\n"),
    );
  } else {
    stateLines.push("Repository branches: none yet (only main).");
  }

  const instructions =
    "Select which branch in the conversation repository should handle the latest user message. Choose `main` for questions, explanations, clarifications, meta-questions about the assistant or branching, status checks, or quick chat. Choose `continue:<branch>` when the user replies to, follows up on, retries, confirms unblocking (for example \"I've logged in\", \"Gmail is logged in\", \"done\", \"approved\", or \"try again\"), or asks specifically about an existing branch's work. Choose `new_branch` ONLY when the user requests starting a genuinely new, independent multi-step task, build, edit, research job, or workflow." +
    (isGroup || speakerName
      ? " In multi-user group chats, pay close attention to who is speaking and who owns each waiting or active branch: an unblock reply like \"done\" or \"logged in\" from a speaker belongs to that speaker's waiting or active branch, not another user's branch."
      : "");

  const body = {
    model,
    state: stateLines.join("\n\n"),
    questions: {
      branch_route: {
        type: "choice",
        instructions,
        criteria,
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const headers = { "content-type": "application/json" };
    if (token && !/[\r\n]/.test(token)) {
      headers.authorization = `Bearer ${token}`;
    }
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const parsed = await res.json();
    if (parsed?.state_truncated === true) return null;
    const answer = parsed?.answers?.branch_route;
    if (!answer || answer.type !== "choice" || typeof answer.choice !== "string") {
      return null;
    }
    const confidence = Number(answer.confidence ?? 0);
    if (!Number.isFinite(confidence) || confidence < minConfidence) {
      return null;
    }
    if (!Object.hasOwn(criteria, answer.choice)) {
      return null;
    }
    return {
      target: answer.choice,
      confidence,
      reason: "winnow",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function routeInboundTurn({
  text,
  repoId,
  replyToTurnId = null,
  explicitBranch = null,
  sender = null,
  chatType = null,
  trustTier = null,
  mainBusy = false,
  repoStore,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const initialRepo = repoStore.load(repoId || "default");
  const initialChatType =
    typeof chatType === "string" && chatType.trim()
      ? normalizeChatType(chatType)
      : initialRepo.chatType || "private";
  const initialRepoTier = normalizeTrustTier(
    initialRepo.trustTier,
    defaultTrustTierForChatType(initialChatType),
  );
  const effectiveTrustTier = trustTier
    ? normalizeTrustTier(trustTier, initialRepoTier)
    : initialRepoTier;

  // Tier 1a: replyToTurnId (O(1) deterministic routing across restarts)
  if (replyToTurnId) {
    const resolved = repoStore.resolveTurn(replyToTurnId, repoId);
    if (resolved) {
      const targetRepo = repoStore.load(resolved.repoId);
      const targetRepoTier = normalizeTrustTier(
        targetRepo.trustTier,
        defaultTrustTierForChatType(targetRepo.chatType),
      );
      const branch = resolved.branch || "main";
      const existing = branch === "main" ? null : targetRepo.branches[branch];
      const allowedReply =
        effectiveTrustTier === "private"
          ? true
          : effectiveTrustTier === "untrusted"
            ? Boolean(
                branch !== "main" &&
                  existing &&
                  normalizeTrustTier(existing.trustTier, targetRepoTier) === "untrusted",
              )
            : branch === "main"
              ? targetRepoTier !== "private"
              : Boolean(
                  existing &&
                    normalizeTrustTier(existing.trustTier, targetRepoTier) !== "private",
                );
      if (allowedReply) {
        return {
          repoId: targetRepo.repoId,
          branch,
          slug:
            existing?.slug ||
            (branch === "main" ? null : branch.replace(/^stream\//, "")),
          branchTitle:
            existing?.title ||
            resolved.branchTitle ||
            (branch === "main" ? "Main" : branch),
          reason: "reply_to",
          forceStatusPreamble: branch === "main",
        };
      }
    }
  }

  const repo = initialRepo;

  // Tier 1b: explicit branch parameter
  if (explicitBranch) {
    const normalized = normalizeBranchName(explicitBranch);
    if (normalized === "main") {
      if (effectiveTrustTier === "untrusted") {
        return {
          repoId: repo.repoId,
          branch: "stream/guest",
          slug: "guest",
          branchTitle: "Guest",
          reason: "explicit_branch_guest_isolated",
          forceStatusPreamble: false,
        };
      }
      return {
        repoId: repo.repoId,
        branch: "main",
        slug: null,
        branchTitle: "Main",
        reason: "explicit_branch",
        forceStatusPreamble: false,
      };
    }
    if (normalized) {
      const existing = repo.branches[normalized];
      const existingTier = existing
        ? normalizeTrustTier(existing.trustTier, initialRepoTier)
        : null;
      const blockedCrossTier =
        existing &&
        ((effectiveTrustTier === "untrusted" && existingTier !== "untrusted") ||
          (effectiveTrustTier === "shared" && existingTier === "private"));
      if (!blockedCrossTier) {
        const slug = normalized.replace(/^stream\//, "");
        const title =
          existing?.title ||
          slug
            .split("-")
            .filter(Boolean)
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(" ") ||
          normalized;
        return {
          repoId: repo.repoId,
          branch: normalized,
          slug,
          branchTitle: title,
          reason: "explicit_branch",
          forceStatusPreamble: false,
        };
      }
    }
  }

  // Tier 2: 0 ms fast heuristics for greetings & explicit repo/branch status queries
  const fast = checkFastHeuristics(text);
  if (fast.matched) {
    if (effectiveTrustTier === "untrusted") {
      // Untrusted guests NEVER share the shared/private `main` trunkSessionId.
      return {
        repoId: repo.repoId,
        branch: "stream/guest",
        slug: "guest",
        branchTitle: "Guest",
        reason: fast.reason,
        forceStatusPreamble: false,
      };
    }
    return {
      repoId: repo.repoId,
      branch: "main",
      slug: null,
      branchTitle: "Main",
      reason: fast.reason,
      forceStatusPreamble: Boolean(fast.forceStatusPreamble),
    };
  }

  const sortedBranches = repoStore
    .sortedBranches(repo.repoId)
    .filter((b) => isBranchVisibleToTier(b, effectiveTrustTier, initialRepoTier));
  const effectiveChatType = initialChatType;
  const isPrivateDm =
    effectiveChatType === "private" && effectiveTrustTier === "private";
  const explicitBranchRequest = hasExplicitBranchRequest(text);

  // Tier 2b: Explicit user request for a separate/parallel branch or thread
  // (for example "/branch ...", "/new ...", "in a separate branch", "in a new thread", "in parallel").
  if (explicitBranchRequest) {
    const lowerText = String(text || "").toLowerCase();
    for (const b of sortedBranches) {
      if (b?.name && lowerText.includes(b.name.toLowerCase())) {
        return {
          repoId: repo.repoId,
          branch: b.name,
          slug: b.slug,
          branchTitle: b.title,
          reason: "explicit_branch_request",
          forceStatusPreamble: false,
        };
      }
    }
    const derived = deriveBranchSlugAndTitle(text, repo.branches);
    return {
      repoId: repo.repoId,
      branch: derived.name,
      slug: derived.slug,
      branchTitle: derived.title,
      reason: "explicit_branch_request",
      forceStatusPreamble: false,
    };
  }

  // Tier 2c: Idle 1:1 private DM fast path.
  // Keep sequential private 1:1 conversations in one cohesive `main` thread without
  // auto-forking `stream/*` branches or paying a classifier round-trip when `main` is idle.
  // If an unresolved branch (running/waiting/failed) exists, still allow continuation/unblock
  // routing via Tier 3, while clamping any spurious `new_branch` back to `main`.
  const hasUnresolvedBranch = sortedBranches.some(
    (b) => b && ["running", "waiting", "failed"].includes(b.status),
  );
  if (isPrivateDm && !mainBusy && !hasUnresolvedBranch) {
    return {
      repoId: repo.repoId,
      branch: "main",
      slug: null,
      branchTitle: "Main",
      reason: "private_dm_main",
      forceStatusPreamble: false,
    };
  }

  const visibleMainExchanges =
    effectiveTrustTier === "untrusted"
      ? []
      : effectiveTrustTier === "shared" && initialRepoTier === "private"
        ? []
        : repo.mainExchanges || [];

  // Tier 3: winnow:e4b typed-choice classifier against compact repo status
  let decision = await classifyWithWinnow({
    text,
    mainExchanges: visibleMainExchanges,
    branches: sortedBranches,
    sender,
    chatType: effectiveChatType,
    trustTier: effectiveTrustTier,
    env,
    fetchImpl,
  });

  if (!decision) {
    decision = deterministicFallbackRoute(text, sortedBranches, {
      sender,
      chatType: effectiveChatType,
    });
  }

  if (decision.target === "new_branch" && isPrivateDm && !mainBusy) {
    decision = { target: "main", reason: "private_dm_main" };
  }

  if (decision.target === "main") {
    if (effectiveTrustTier === "untrusted") {
      return {
        repoId: repo.repoId,
        branch: "stream/guest",
        slug: "guest",
        branchTitle: "Guest",
        reason: decision.reason,
        forceStatusPreamble: false,
      };
    }
    return {
      repoId: repo.repoId,
      branch: "main",
      slug: null,
      branchTitle: "Main",
      reason: decision.reason,
      forceStatusPreamble: false,
    };
  }

  if (decision.target.startsWith("continue:")) {
    const contBranch = decision.target.slice("continue:".length);
    const existing = sortedBranches.find((b) => b.name === contBranch) || null;
    if (existing) {
      return {
        repoId: repo.repoId,
        branch: existing.name,
        slug: existing.slug,
        branchTitle: existing.title,
        reason: decision.reason,
        forceStatusPreamble: false,
      };
    }
  }

  // new_branch -> generate clean stream/<2-4-word-kebab-slug>
  const derived = deriveBranchSlugAndTitle(text, repo.branches);
  return {
    repoId: repo.repoId,
    branch: derived.name,
    slug: derived.slug,
    branchTitle: derived.title,
    reason: decision.reason,
    forceStatusPreamble: false,
  };
}
