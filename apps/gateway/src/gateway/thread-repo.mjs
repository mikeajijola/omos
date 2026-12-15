import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { flattenUtf8, tailUtf8 } from "./strings.mjs";

const REPO_VERSION = "omos.thread-repo/v1";
const MAX_COMMITS = 50;
const MAX_PROPOSALS = 50;
const MAX_MAIN_EXCHANGES = 8;
const MAX_ARCHIVED_TRUNK_SESSIONS = 20;
const DEFAULT_TRUNK_MAX_TURNS = 200;
const DEFAULT_TRUNK_MAX_TOOLS = 500;
const MAX_REPO_TURN_INDEX = 500;
const MAX_GLOBAL_TURN_INDEX = 2000;
const MAX_MAIN_STATUS_BYTES = 1500;
const MAX_MAIN_STATUS_RECAP_BYTES = 2800;
const MAX_BRANCH_HANDOFF_BYTES = 1000;
const MAX_BRANCH_USER_MSG_CHARS = 240;
const MAX_BRANCH_ASSISTANT_MSG_CHARS = 360;
const MAX_BRANCH_PARTICIPANTS = 16;

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export const TRUST_TIERS = ["private", "shared", "untrusted"];
const TRUST_TIER_RANK = {
  untrusted: 0,
  shared: 1,
  private: 2,
};

export function normalizeTrustTier(value, fallback = "private") {
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (TRUST_TIERS.includes(clean)) return clean;
  }
  return TRUST_TIERS.includes(fallback) ? fallback : "private";
}

export function trustTierRank(value) {
  return TRUST_TIER_RANK[normalizeTrustTier(value, "private")] ?? 2;
}

export function defaultTrustTierForChatType(chatType) {
  const norm = normalizeChatType(chatType);
  return norm === "group" || norm === "supergroup" ? "shared" : "private";
}

function sanitizeNoEmDash(value) {
  return flattenUtf8(value || "").replace(/\u2014/g, " - ");
}

export function normalizeChatType(raw) {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "group" || v === "supergroup" || v === "private") return v;
  return "private";
}

export function normalizeSender(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id =
    raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== ""
      ? compactSingleLine(String(raw.id), 64)
      : null;
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? compactSingleLine(raw.name, 80)
      : null;
  const rawUsername =
    typeof raw.username === "string" && raw.username.trim()
      ? compactSingleLine(raw.username.trim().replace(/^@+/, ""), 64)
      : null;
  const username = rawUsername || null;
  if (!id && !name && !username) return null;
  return { id, name, username };
}

export function senderDisplayName(sender) {
  if (!sender || typeof sender !== "object") return null;
  if (typeof sender.name === "string" && sender.name.trim()) {
    return compactSingleLine(sender.name, 80);
  }
  if (typeof sender.username === "string" && sender.username.trim()) {
    return `@${compactSingleLine(sender.username.replace(/^@+/, ""), 64)}`;
  }
  if (sender.id !== undefined && sender.id !== null && String(sender.id).trim()) {
    return compactSingleLine(String(sender.id), 64);
  }
  return null;
}

export function senderMatches(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return String(a.id) === String(b.id);
  if (a.username && b.username) {
    return String(a.username).toLowerCase() === String(b.username).toLowerCase();
  }
  if (a.name && b.name) {
    return String(a.name).toLowerCase() === String(b.name).toLowerCase();
  }
  return false;
}

function normalizeTopicThreadId(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    return compactSingleLine(raw.trim(), 64);
  }
  return null;
}

function mergeParticipants(existing, sender = null) {
  const list = [];
  const pushUnique = (candidate) => {
    const norm = normalizeSender(candidate);
    if (!norm) return;
    const idx = list.findIndex((p) => senderMatches(p, norm));
    if (idx >= 0) {
      list[idx] = {
        id: norm.id || list[idx].id,
        name: norm.name || list[idx].name,
        username: norm.username || list[idx].username,
      };
    } else {
      list.push(norm);
    }
  };
  if (Array.isArray(existing)) {
    for (const item of existing) pushUnique(item);
  }
  if (sender) pushUnique(sender);
  if (list.length > MAX_BRANCH_PARTICIPANTS) {
    return [list[0], ...list.slice(-(MAX_BRANCH_PARTICIPANTS - 1))];
  }
  return list;
}

function shortenHexIds(value) {
  // Shorten 40..64-char hex IDs in injected summaries/preambles so omos's
  // `contract_admission.zig` substring scan (`std.mem.find(message, task.id)`)
  // never mistakes historical summary metadata for an explicit 64-hex contract target.
  return String(value || "").replace(
    /\b([0-9a-f]{12})[0-9a-f]{28,52}\b/gi,
    "$1",
  );
}

export function compactSingleLine(value, maxChars = 200) {
  const clean = sanitizeNoEmDash(value)
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 3)).trimEnd() + "...";
}

export function extractSquashSummary(assistantText, userText = "", tools = []) {
  const cleaned = sanitizeNoEmDash(assistantText)
    // Replace fenced code blocks with compact placeholders so raw logs/code never bloat summaries
    .replace(/```[\s\S]*?```/g, "[code block]")
    .replace(/~~~[\s\S]*?~~~/g, "[code block]")
    .trim();

  if (cleaned) {
    const rawLines = cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
      .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line));

    const picked = [];
    let totalChars = 0;
    for (const line of rawLines) {
      const compact = compactSingleLine(line, 140);
      if (!compact) continue;
      if (totalChars + compact.length > 460 && picked.length > 0) break;
      picked.push(compact);
      totalChars += compact.length + 1;
      if (picked.length >= 5) break;
    }
    if (picked.length > 0) {
      return picked.join("\n");
    }
  }

  const completedTools = Array.isArray(tools)
    ? tools.filter((t) => t && t.status === "completed").length
    : 0;
  const reqPreview = compactSingleLine(userText, 120);
  if (completedTools > 0) {
    return `Completed request (${completedTools} tool step${completedTools === 1 ? "" : "s"}): ${reqPreview || "finished"}`;
  }
  return `Completed request: ${reqPreview || "finished"}`;
}

function repoFilename(repoId) {
  const raw = String(repoId || "default");
  const safePrefix = raw
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${safePrefix || "repo"}-${digest}.json`;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function capUtf8Prefix(text, maxBytes) {
  const flat = flattenUtf8(text);
  const buf = Buffer.from(flat, "utf8");
  if (buf.length <= maxBytes) return flat;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8").trimEnd() + "...";
}

export class ThreadRepoStore {
  constructor({ repoDir = null, env = process.env } = {}) {
    this.env = env || process.env;
    const home = this.env.HOME || os.homedir();
    this.repoDir = repoDir || path.join(home, ".fx", "thread-repos");
    this.globalIndexPath = path.join(this.repoDir, "_turn-index.json");
    this.cache = new Map();
    this.sessionToRepo = new Map(); // nativeSessionId -> { repoId, branch }
    this.globalTurnIndex = this._loadGlobalTurnIndex();
    this._hydrateExistingMappings();
  }

  _loadGlobalTurnIndex() {
    try {
      if (!fs.existsSync(this.globalIndexPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.globalIndexPath, "utf8"));
      return parsed && typeof parsed.turns === "object" && parsed.turns
        ? parsed.turns
        : {};
    } catch {
      return {};
    }
  }

  _saveGlobalTurnIndex() {
    const keys = Object.keys(this.globalTurnIndex);
    if (keys.length > MAX_GLOBAL_TURN_INDEX) {
      for (const k of keys.slice(0, keys.length - MAX_GLOBAL_TURN_INDEX)) {
        delete this.globalTurnIndex[k];
      }
    }
    writeJsonAtomic(this.globalIndexPath, {
      version: REPO_VERSION,
      turns: this.globalTurnIndex,
    });
  }

  _hydrateExistingMappings() {
    try {
      if (!fs.existsSync(this.repoDir)) return;
      for (const entry of fs.readdirSync(this.repoDir)) {
        if (!entry.endsWith(".json") || entry.startsWith("_")) continue;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(this.repoDir, entry), "utf8"),
          );
          if (!parsed || !parsed.repoId) continue;
          this._indexRepoSessions(parsed);
        } catch {}
      }
    } catch {}
  }

  _indexRepoSessions(repo) {
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    if (repo.trunkSessionId) {
      this.sessionToRepo.set(repo.trunkSessionId, {
        repoId: repo.repoId,
        branch: "main",
        trustTier: repoTier,
      });
    }
    if (repo.isolatedTrunkSessions && typeof repo.isolatedTrunkSessions === "object") {
      for (const [tier, sid] of Object.entries(repo.isolatedTrunkSessions)) {
        if (sid) {
          this.sessionToRepo.set(sid, {
            repoId: repo.repoId,
            branch: "main",
            trustTier: normalizeTrustTier(tier, "untrusted"),
          });
        }
      }
    }
    for (const branch of Object.values(repo.branches || {})) {
      if (branch && branch.sessionId) {
        this.sessionToRepo.set(branch.sessionId, {
          repoId: repo.repoId,
          branch: branch.name,
          trustTier: normalizeTrustTier(branch.trustTier, repoTier),
        });
      }
    }
  }

  filePathFor(repoId) {
    return path.join(this.repoDir, repoFilename(repoId));
  }

  load(repoId) {
    const id = String(repoId || "default");
    if (this.cache.has(id)) return this.cache.get(id);
    const filePath = this.filePathFor(id);
    let repo = null;
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && parsed.repoId === id) {
          const commits = Array.isArray(parsed.commits) ? parsed.commits : [];
          const chatType = normalizeChatType(parsed.chatType);
          const repoTrustTier = normalizeTrustTier(
            parsed.trustTier,
            defaultTrustTierForChatType(chatType),
          );
          const rawBranches =
            parsed.branches && typeof parsed.branches === "object"
              ? parsed.branches
              : {};
          const branches = {};
          for (const [name, rawBranch] of Object.entries(rawBranches)) {
            if (!rawBranch || typeof rawBranch !== "object") continue;
            let lastUserMessage =
              typeof rawBranch.lastUserMessage === "string" &&
              rawBranch.lastUserMessage.trim()
                ? compactSingleLine(
                    rawBranch.lastUserMessage,
                    MAX_BRANCH_USER_MSG_CHARS,
                  )
                : null;
            if (!lastUserMessage) {
              const latestInbound = commits.findLast(
                (c) => c && c.branch === name && c.kind === "inbound" && c.text,
              );
              if (latestInbound?.text) {
                lastUserMessage = compactSingleLine(
                  latestInbound.text,
                  MAX_BRANCH_USER_MSG_CHARS,
                );
              }
            }
            let lastAssistantMessage =
              typeof rawBranch.lastAssistantMessage === "string" &&
              rawBranch.lastAssistantMessage.trim()
                ? compactSingleLine(
                    rawBranch.lastAssistantMessage,
                    MAX_BRANCH_ASSISTANT_MSG_CHARS,
                  )
                : null;
            if (!lastAssistantMessage) {
              const latestWait = commits.findLast(
                (c) =>
                  c && c.branch === name && c.kind === "waiting" && c.summary,
              );
              if (latestWait?.summary) {
                lastAssistantMessage = compactSingleLine(
                  latestWait.summary,
                  MAX_BRANCH_ASSISTANT_MSG_CHARS,
                );
              }
            }
            branches[name] = {
              ...rawBranch,
              trustTier: normalizeTrustTier(rawBranch.trustTier, repoTrustTier),
              lastUserMessage,
              lastAssistantMessage,
              owner: normalizeSender(rawBranch.owner),
              lastSpeaker: normalizeSender(rawBranch.lastSpeaker),
              participants: mergeParticipants(rawBranch.participants),
              topicThreadId: normalizeTopicThreadId(rawBranch.topicThreadId),
            };
          }
          const rawIsolated =
            parsed.isolatedTrunkSessions &&
            typeof parsed.isolatedTrunkSessions === "object"
              ? parsed.isolatedTrunkSessions
              : {};
          const isolatedTrunkSessions = {};
          for (const tier of TRUST_TIERS) {
            if (typeof rawIsolated[tier] === "string" && rawIsolated[tier]) {
              isolatedTrunkSessions[tier] = rawIsolated[tier];
            }
          }
          repo = {
            version: REPO_VERSION,
            repoId: id,
            chatType,
            trustTier: repoTrustTier,
            trunkSessionId: parsed.trunkSessionId || null,
            trunkTurnCount:
              Number.isFinite(parsed.trunkTurnCount) &&
              parsed.trunkTurnCount >= 0
                ? Math.floor(parsed.trunkTurnCount)
                : 0,
            trunkToolCallCount:
              Number.isFinite(parsed.trunkToolCallCount) &&
              parsed.trunkToolCallCount >= 0
                ? Math.floor(parsed.trunkToolCallCount)
                : 0,
            archivedTrunkSessionIds: Array.isArray(
              parsed.archivedTrunkSessionIds,
            )
              ? parsed.archivedTrunkSessionIds
                  .filter((rec) => rec && typeof rec === "object" && rec.sessionId)
                  .slice(-MAX_ARCHIVED_TRUNK_SESSIONS)
              : [],
            isolatedTrunkSessions,
            createdAt: parsed.createdAt || new Date().toISOString(),
            updatedAt: parsed.updatedAt || new Date().toISOString(),
            mainExchanges: Array.isArray(parsed.mainExchanges)
              ? parsed.mainExchanges
              : [],
            branches,
            commits,
            proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
            turnIndex:
              parsed.turnIndex && typeof parsed.turnIndex === "object"
                ? parsed.turnIndex
                : {},
          };
        }
      }
    } catch {}

    if (!repo) {
      const now = new Date().toISOString();
      repo = {
        version: REPO_VERSION,
        repoId: id,
        chatType: "private",
        trustTier: "private",
        trunkSessionId: null,
        trunkTurnCount: 0,
        trunkToolCallCount: 0,
        archivedTrunkSessionIds: [],
        isolatedTrunkSessions: {},
        createdAt: now,
        updatedAt: now,
        mainExchanges: [],
        branches: {},
        commits: [],
        proposals: [],
        turnIndex: {},
      };
    }
    this.cache.set(id, repo);
    this._indexRepoSessions(repo);
    return repo;
  }

  save(repo) {
    repo.updatedAt = new Date().toISOString();
    if (repo.commits.length > MAX_COMMITS) {
      repo.commits.splice(0, repo.commits.length - MAX_COMMITS);
    }
    if (!Array.isArray(repo.proposals)) {
      repo.proposals = [];
    } else if (repo.proposals.length > MAX_PROPOSALS) {
      repo.proposals.splice(0, repo.proposals.length - MAX_PROPOSALS);
    }
    if (repo.mainExchanges.length > MAX_MAIN_EXCHANGES) {
      repo.mainExchanges.splice(
        0,
        repo.mainExchanges.length - MAX_MAIN_EXCHANGES,
      );
    }
    if (!Array.isArray(repo.archivedTrunkSessionIds)) {
      repo.archivedTrunkSessionIds = [];
    } else if (repo.archivedTrunkSessionIds.length > MAX_ARCHIVED_TRUNK_SESSIONS) {
      repo.archivedTrunkSessionIds.splice(
        0,
        repo.archivedTrunkSessionIds.length - MAX_ARCHIVED_TRUNK_SESSIONS,
      );
    }
    if (!Number.isFinite(repo.trunkTurnCount) || repo.trunkTurnCount < 0) {
      repo.trunkTurnCount = 0;
    }
    if (!Number.isFinite(repo.trunkToolCallCount) || repo.trunkToolCallCount < 0) {
      repo.trunkToolCallCount = 0;
    }
    const turnKeys = Object.keys(repo.turnIndex);
    if (turnKeys.length > MAX_REPO_TURN_INDEX) {
      for (const k of turnKeys.slice(0, turnKeys.length - MAX_REPO_TURN_INDEX)) {
        delete repo.turnIndex[k];
      }
    }
    this._indexRepoSessions(repo);
    writeJsonAtomic(this.filePathFor(repo.repoId), repo);
  }

  resolveTurn(turnId, fallbackRepoId = null) {
    if (!turnId) return null;
    const key = String(turnId);
    if (fallbackRepoId) {
      const repo = this.load(fallbackRepoId);
      if (repo.turnIndex[key]) return repo.turnIndex[key];
    }
    if (this.globalTurnIndex[key]) {
      const entry = this.globalTurnIndex[key];
      const repo = this.load(entry.repoId);
      return repo.turnIndex[key] || entry;
    }
    for (const repo of this.cache.values()) {
      if (repo.turnIndex[key]) return repo.turnIndex[key];
    }
    return null;
  }

  resolveSession(sessionId) {
    if (!sessionId) return null;
    return this.sessionToRepo.get(String(sessionId)) || null;
  }

  beginTurn({
    repoId,
    turnId,
    branch = "main",
    branchTitle = null,
    slug = null,
    userText = "",
    sender = null,
    chatType = null,
    topicThreadId = undefined,
    trustTier = null,
  }) {
    const repo = this.load(repoId);
    const now = new Date().toISOString();
    const isMain = branch === "main";
    const normSender = normalizeSender(sender);
    if (typeof chatType === "string" && chatType.trim()) {
      repo.chatType = normalizeChatType(chatType);
    } else if (!repo.chatType) {
      repo.chatType = "private";
    }
    const defaultRepoTier = defaultTrustTierForChatType(repo.chatType);
    if (
      (repo.chatType === "group" || repo.chatType === "supergroup") &&
      repo.trustTier === "private"
    ) {
      repo.trustTier = "shared";
    } else if (!repo.trustTier) {
      repo.trustTier = defaultRepoTier;
    }
    const repoTrustTier = normalizeTrustTier(repo.trustTier, defaultRepoTier);
    const requestedTier =
      trustTier !== null && trustTier !== undefined && String(trustTier).trim() !== ""
        ? normalizeTrustTier(trustTier, repoTrustTier)
        : repoTrustTier;
    // Repo-level cap: a shared/untrusted repo can never self-escalate above its own trust tier.
    const cappedTier =
      trustTierRank(requestedTier) > trustTierRank(repoTrustTier)
        ? repoTrustTier
        : requestedTier;

    const normTopicThreadId =
      topicThreadId !== undefined ? normalizeTopicThreadId(topicThreadId) : null;
    let sessionId = null;
    let resolvedTitle = "Main";
    let isFirstBranchTurn = false;
    let priorBranchStatus = null;
    let branchOwner = null;
    let branchLastSpeaker = normSender;
    let resolvedTopicThreadId = null;
    let effectiveTrustTier = cappedTier;

    if (isMain) {
      effectiveTrustTier = cappedTier;
      if (effectiveTrustTier === repoTrustTier) {
        sessionId = repo.trunkSessionId || null;
      } else {
        // Isolated trunk session for a lower-tier turn on a higher-tier repo:
        // NEVER reuse a higher-tier trunkSessionId!
        sessionId = repo.isolatedTrunkSessions?.[effectiveTrustTier] || null;
      }
    } else {
      let b = repo.branches[branch];
      const derivedSlug = slug || branch.replace(/^stream\//, "");
      const boundedUser =
        compactSingleLine(userText, MAX_BRANCH_USER_MSG_CHARS) || null;
      if (!b) {
        isFirstBranchTurn = true;
        effectiveTrustTier = cappedTier;
        b = {
          name: branch,
          slug: derivedSlug,
          title:
            branchTitle ||
            derivedSlug
              .split("-")
              .filter(Boolean)
              .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
              .join(" ") ||
            branch,
          trustTier: effectiveTrustTier,
          sessionId: null,
          contractId: null,
          status: "running",
          lastTurnId: turnId,
          createdAt: now,
          updatedAt: now,
          summary: null,
          lastUserMessage: boundedUser,
          lastAssistantMessage: null,
          owner: normSender,
          lastSpeaker: normSender,
          participants: normSender ? [normSender] : [],
          topicThreadId: normTopicThreadId,
          error: null,
          turnCount: 1,
        };
        repo.branches[branch] = b;
      } else {
        priorBranchStatus = b.status || null;
        // Immutability / no self-escalation: once a branch is pinned at
        // "shared" or "untrusted", it can NEVER escalate upward to a higher tier.
        const pinnedTier = normalizeTrustTier(b.trustTier, repoTrustTier);
        b.trustTier = pinnedTier;
        const lowerTierCaller =
          trustTierRank(cappedTier) < trustTierRank(pinnedTier);
        effectiveTrustTier = lowerTierCaller ? cappedTier : pinnedTier;

        if (b.status === "completed") {
          // A completed commit on this stream branch already sealed its Fossil
          // contract (`accepted`) and squash-merged its summary. Start the next
          // commit on this same branch with a clean native session seeded with
          // this branch's prior commit summaries (`<branch_handoff>`).
          if (b.sessionId) {
            const prevS = Array.isArray(b.previousSessions)
              ? b.previousSessions
              : [];
            if (!prevS.includes(b.sessionId)) {
              b.previousSessions = [...prevS.slice(-7), b.sessionId];
            }
          }
          if (b.contractId) {
            const prevC = Array.isArray(b.previousContracts)
              ? b.previousContracts
              : [];
            if (!prevC.includes(b.contractId)) {
              b.previousContracts = [...prevC.slice(-7), b.contractId];
            }
          }
          b.sessionId = null;
          isFirstBranchTurn = false;
        } else {
          isFirstBranchTurn = !b.sessionId && (b.turnCount || 0) === 0;
        }
        b.status = "running";
        b.lastTurnId = turnId;
        b.error = null;
        b.updatedAt = now;
        b.turnCount = (b.turnCount || 0) + 1;
        if (boundedUser) {
          b.lastUserMessage = boundedUser;
        } else if (b.lastUserMessage === undefined) {
          b.lastUserMessage = null;
        }
        if (b.lastAssistantMessage === undefined) {
          b.lastAssistantMessage = null;
        }
        if (normSender) {
          if (!b.owner) b.owner = normSender;
          b.lastSpeaker = normSender;
          b.participants = mergeParticipants(b.participants, normSender);
        } else {
          if (b.owner === undefined) b.owner = null;
          if (b.lastSpeaker === undefined) b.lastSpeaker = null;
          if (!Array.isArray(b.participants)) b.participants = [];
        }
        if (normTopicThreadId !== null) {
          b.topicThreadId = normTopicThreadId;
        } else if (b.topicThreadId === undefined) {
          b.topicThreadId = null;
        }
        if (branchTitle && !b.title) b.title = branchTitle;
      }
      // Never leak a higher-tier branch's sessionId to a lower-tier turn.
      sessionId =
        trustTierRank(effectiveTrustTier) < trustTierRank(b.trustTier)
          ? null
          : b.sessionId || null;
      resolvedTitle = b.title;
      branchOwner = b.owner || null;
      branchLastSpeaker = b.lastSpeaker || normSender || null;
      resolvedTopicThreadId = b.topicThreadId ?? null;
    }

    const inboundCommit = {
      id: "cmt-" + randomUUID().slice(0, 8),
      turnId,
      branch,
      trustTier: effectiveTrustTier,
      kind: "inbound",
      text: compactSingleLine(userText, 240),
      summary: null,
      status: "running",
      ...(normSender ? { sender: normSender } : {}),
      at: now,
    };
    repo.commits.push(inboundCommit);

    const indexEntry = {
      repoId: repo.repoId,
      branch,
      branchTitle: resolvedTitle,
      trustTier: effectiveTrustTier,
      sessionId,
      at: now,
    };
    repo.turnIndex[turnId] = indexEntry;
    this.globalTurnIndex[turnId] = indexEntry;

    this.save(repo);
    this._saveGlobalTurnIndex();

    return {
      repoId: repo.repoId,
      chatType: repo.chatType || "private",
      repoTrustTier,
      trustTier: effectiveTrustTier,
      branch,
      branchTitle: resolvedTitle,
      sessionId,
      isFirstBranchTurn,
      priorBranchStatus,
      owner: branchOwner,
      lastSpeaker: branchLastSpeaker,
      topicThreadId: resolvedTopicThreadId,
      commitId: inboundCommit.id,
    };
  }

  refreshTurnSession(repoId, branch, trustTier = null) {
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    if (branch === "main") {
      if (trustTier) {
        const norm = normalizeTrustTier(trustTier, repoTier);
        if (norm !== repoTier) {
          return repo.isolatedTrunkSessions?.[norm] || null;
        }
      }
      return repo.trunkSessionId || null;
    }
    const b = repo.branches[branch];
    if (!b) return null;
    if (
      trustTier &&
      trustTierRank(trustTier) < trustTierRank(b.trustTier || repoTier)
    ) {
      return null;
    }
    return b.sessionId || null;
  }

  bindTurnSession({ repoId, turnId, sessionId }) {
    if (!repoId || !sessionId) return;
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const entry = repo.turnIndex[turnId] || this.globalTurnIndex[turnId];
    const branch = entry?.branch || "main";
    const entryTier = normalizeTrustTier(entry?.trustTier, repoTier);
    let changed = false;

    if (branch === "main") {
      if (entryTier !== repoTier) {
        if (!repo.isolatedTrunkSessions || typeof repo.isolatedTrunkSessions !== "object") {
          repo.isolatedTrunkSessions = {};
        }
        if (repo.isolatedTrunkSessions[entryTier] !== sessionId) {
          repo.isolatedTrunkSessions[entryTier] = sessionId;
          changed = true;
        }
      } else if (repo.trunkSessionId !== sessionId) {
        repo.trunkSessionId = sessionId;
        changed = true;
      }
    } else if (repo.branches[branch]) {
      const branchTier = normalizeTrustTier(repo.branches[branch].trustTier, repoTier);
      if (
        trustTierRank(entryTier) >= trustTierRank(branchTier) &&
        repo.branches[branch].sessionId !== sessionId
      ) {
        repo.branches[branch].sessionId = sessionId;
        repo.branches[branch].updatedAt = new Date().toISOString();
        changed = true;
      }
    }

    if (repo.turnIndex[turnId] && repo.turnIndex[turnId].sessionId !== sessionId) {
      repo.turnIndex[turnId].sessionId = sessionId;
      changed = true;
    }
    if (
      this.globalTurnIndex[turnId] &&
      this.globalTurnIndex[turnId].sessionId !== sessionId
    ) {
      this.globalTurnIndex[turnId].sessionId = sessionId;
      this._saveGlobalTurnIndex();
    }

    this.sessionToRepo.set(sessionId, {
      repoId: repo.repoId,
      branch,
      trustTier: entryTier,
    });
    if (changed) this.save(repo);
  }

  recordTrunkTurnStats(repoId, { toolCalls = 0 } = {}) {
    if (!repoId) return null;
    const repo = this.load(repoId);
    const addedTools =
      Number.isFinite(toolCalls) && toolCalls > 0 ? Math.floor(toolCalls) : 0;
    repo.trunkTurnCount =
      (Number.isFinite(repo.trunkTurnCount) && repo.trunkTurnCount >= 0
        ? Math.floor(repo.trunkTurnCount)
        : 0) + 1;
    repo.trunkToolCallCount =
      (Number.isFinite(repo.trunkToolCallCount) && repo.trunkToolCallCount >= 0
        ? Math.floor(repo.trunkToolCallCount)
        : 0) + addedTools;
    this.save(repo);
    return {
      trunkTurnCount: repo.trunkTurnCount,
      trunkToolCallCount: repo.trunkToolCallCount,
    };
  }

  shouldRotateTrunk(repoOrId, { maxTurns, maxTools } = {}) {
    const repo =
      typeof repoOrId === "string" ? this.load(repoOrId) : repoOrId;
    if (!repo || !repo.trunkSessionId) {
      return { rotate: false, reason: null };
    }
    const turnLimit = parsePositiveInt(
      maxTurns !== undefined && maxTurns !== null
        ? maxTurns
        : this.env?.OMOS_TRUNK_MAX_TURNS,
      DEFAULT_TRUNK_MAX_TURNS,
    );
    const toolLimit = parsePositiveInt(
      maxTools !== undefined && maxTools !== null
        ? maxTools
        : this.env?.OMOS_TRUNK_MAX_TOOLS,
      DEFAULT_TRUNK_MAX_TOOLS,
    );
    const turns =
      Number.isFinite(repo.trunkTurnCount) && repo.trunkTurnCount >= 0
        ? Math.floor(repo.trunkTurnCount)
        : 0;
    const tools =
      Number.isFinite(repo.trunkToolCallCount) && repo.trunkToolCallCount >= 0
        ? Math.floor(repo.trunkToolCallCount)
        : 0;
    if (turns >= turnLimit) {
      return {
        rotate: true,
        reason: `max_turns (${turns}/${turnLimit})`,
      };
    }
    if (tools >= toolLimit) {
      return {
        rotate: true,
        reason: `max_tools (${tools}/${toolLimit})`,
      };
    }
    return { rotate: false, reason: null };
  }

  rotateTrunkSession(repoId, reason = "proactive_rotation") {
    const repo = this.load(repoId);
    const now = new Date().toISOString();
    const prevSessionId = repo.trunkSessionId || null;
    const turns =
      Number.isFinite(repo.trunkTurnCount) && repo.trunkTurnCount >= 0
        ? Math.floor(repo.trunkTurnCount)
        : 0;
    const toolCalls =
      Number.isFinite(repo.trunkToolCallCount) && repo.trunkToolCallCount >= 0
        ? Math.floor(repo.trunkToolCallCount)
        : 0;
    const cleanReason =
      compactSingleLine(reason || "proactive_rotation", 80) ||
      "proactive_rotation";

    if (!Array.isArray(repo.archivedTrunkSessionIds)) {
      repo.archivedTrunkSessionIds = [];
    }
    if (prevSessionId) {
      repo.archivedTrunkSessionIds.push({
        sessionId: prevSessionId,
        rotatedAt: now,
        reason: cleanReason,
        turns,
        toolCalls,
      });
    }

    repo.trunkSessionId = null;
    repo.trunkTurnCount = 0;
    repo.trunkToolCallCount = 0;

    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const commit = {
      id: "cmt-" + randomUUID().slice(0, 8),
      turnId: null,
      branch: "main",
      trustTier: repoTier,
      kind: "trunk_rotated",
      text: prevSessionId
        ? `Rotated main trunk session (${turns} turns, ${toolCalls} tools)`
        : "Rotated main trunk session",
      summary: `${cleanReason} (turns: ${turns}, toolCalls: ${toolCalls})`,
      status: "completed",
      at: now,
    };
    repo.commits.push(commit);

    this.save(repo);
    return {
      rotated: true,
      previousSessionId: prevSessionId,
      reason: cleanReason,
      turns,
      toolCalls,
      commit,
    };
  }

  createProposal(
    repoId,
    {
      fromBranch = "main",
      fromTier = "shared",
      targetTier = "private",
      requestedBy = null,
      summary = "",
      action = "",
      requestId = null,
    } = {},
  ) {
    const repo = this.load(repoId);
    const now = new Date().toISOString();
    const normRequester =
      normalizeSender(requestedBy) ||
      (typeof requestedBy === "string" && requestedBy.trim()
        ? compactSingleLine(requestedBy, 80)
        : null);
    const proposal = {
      id: "pr-" + randomUUID().slice(0, 8),
      repoId: repo.repoId,
      fromBranch: String(fromBranch || "main"),
      fromTier: normalizeTrustTier(fromTier, repo.trustTier || "shared"),
      targetTier: normalizeTrustTier(targetTier, "private"),
      requestedBy: normRequester,
      summary: compactSingleLine(summary || action || "Cross-tier action request", 240),
      action: compactSingleLine(action || "", 240),
      requestId:
        requestId !== undefined && requestId !== null && String(requestId).trim() !== ""
          ? String(requestId)
          : null,
      status: "pending",
      createdAt: now,
      decidedAt: null,
      decidedBy: null,
    };
    if (!Array.isArray(repo.proposals)) repo.proposals = [];
    repo.proposals.push(proposal);
    this.save(repo);
    return { ...proposal };
  }

  listProposals(repoId, { status = null } = {}) {
    const repo = this.load(repoId);
    const list = Array.isArray(repo.proposals) ? repo.proposals : [];
    const filterStatus =
      typeof status === "string" && status.trim()
        ? status.trim().toLowerCase()
        : null;
    return list
      .filter((p) => !filterStatus || p.status === filterStatus)
      .map((p) => ({ ...p }));
  }

  decideProposal(repoId, proposalId, { decision, decidedBy = null } = {}) {
    const cleanDecision =
      typeof decision === "string" ? decision.trim().toLowerCase() : "";
    if (cleanDecision !== "approved" && cleanDecision !== "rejected") {
      throw Object.assign(
        Error("Proposal decision must be 'approved' or 'rejected'"),
        { status: 400 },
      );
    }
    const repo = this.load(repoId);
    const list = Array.isArray(repo.proposals) ? repo.proposals : [];
    const proposal = list.find((p) => p && p.id === String(proposalId));
    if (!proposal) {
      throw Object.assign(Error("Proposal not found"), { status: 404 });
    }
    if (proposal.status !== "pending") {
      throw Object.assign(
        Error(`Proposal is already ${proposal.status}`),
        { status: 409 },
      );
    }
    proposal.status = cleanDecision;
    proposal.decidedAt = new Date().toISOString();
    proposal.decidedBy =
      normalizeSender(decidedBy) ||
      (decidedBy !== undefined && decidedBy !== null && String(decidedBy).trim() !== ""
        ? compactSingleLine(String(decidedBy), 80)
        : null);
    this.save(repo);
    return { ...proposal };
  }

  bindBranchContract({ repoId, branch, contractId }) {
    if (!repoId || !branch || branch === "main" || !contractId) return;
    const repo = this.load(repoId);
    const b = repo.branches[branch];
    if (b && b.contractId !== contractId) {
      b.contractId = String(contractId);
      b.updatedAt = new Date().toISOString();
      this.save(repo);
    }
  }

  bindBranchTopic({ repoId, branch, topicThreadId = null }) {
    if (!repoId || !branch || branch === "main") return null;
    const repo = this.load(repoId);
    const b = repo.branches[branch];
    if (!b) return null;
    const normalized = normalizeTopicThreadId(topicThreadId);
    if (b.topicThreadId !== normalized) {
      b.topicThreadId = normalized;
      b.updatedAt = new Date().toISOString();
      this.save(repo);
    }
    return { ...b };
  }

  recordBranchAssistantMessage({
    repoId,
    turnId = null,
    branch = null,
    assistantText = "",
    persist = true,
  }) {
    if (!repoId) return;
    const compact = compactSingleLine(
      assistantText,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );
    if (!compact) return;
    const repo = this.load(repoId);
    const resolvedBranch =
      branch || (turnId ? repo.turnIndex[turnId]?.branch : null) || "main";
    if (resolvedBranch === "main") return;
    const b = repo.branches[resolvedBranch];
    if (!b) return;
    if (b.lastAssistantMessage === compact) return;
    b.lastAssistantMessage = compact;
    b.updatedAt = new Date().toISOString();
    if (persist) {
      this.save(repo);
    }
  }

  markTurnWaiting({ repoId, turnId, promptText = "", assistantText = "" }) {
    if (!repoId || !turnId) return;
    const repo = this.load(repoId);
    const entry = repo.turnIndex[turnId];
    const branch = entry?.branch || "main";
    const now = new Date().toISOString();

    const inbound = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "inbound",
    );
    if (inbound) inbound.status = "waiting";

    const cleanAssistant = compactSingleLine(
      assistantText,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );
    const cleanPrompt = compactSingleLine(
      promptText,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );
    let waitingMsg = cleanAssistant;
    if (cleanPrompt && cleanPrompt.toLowerCase() !== "input required") {
      if (!waitingMsg) {
        waitingMsg = cleanPrompt;
      } else if (!waitingMsg.toLowerCase().includes(cleanPrompt.toLowerCase())) {
        waitingMsg = compactSingleLine(
          `${compactSingleLine(assistantText, 200)} | ${compactSingleLine(promptText, 150)}`,
          MAX_BRANCH_ASSISTANT_MSG_CHARS,
        );
      }
    }

    if (branch !== "main" && repo.branches[branch]) {
      repo.branches[branch].status = "waiting";
      if (waitingMsg) {
        repo.branches[branch].lastAssistantMessage = waitingMsg;
      }
      repo.branches[branch].updatedAt = now;
    }

    const existingWait = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "waiting",
    );
    const summary = compactSingleLine(
      promptText || assistantText || "Waiting for user input or approval",
      180,
    );
    if (existingWait) {
      existingWait.summary = summary;
      existingWait.status = "waiting";
      existingWait.at = now;
    } else {
      repo.commits.push({
        id: "cmt-" + randomUUID().slice(0, 8),
        turnId,
        branch,
        kind: "waiting",
        text: inbound?.text || "",
        summary,
        status: "waiting",
        at: now,
      });
    }
    this.save(repo);
  }

  markTurnResumed({ repoId, turnId }) {
    if (!repoId || !turnId) return;
    const repo = this.load(repoId);
    const entry = repo.turnIndex[turnId];
    const branch = entry?.branch || "main";
    const now = new Date().toISOString();

    const inbound = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "inbound",
    );
    if (inbound) inbound.status = "running";

    const waitCommit = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "waiting",
    );
    if (waitCommit) waitCommit.status = "resolved";

    if (branch !== "main" && repo.branches[branch]) {
      repo.branches[branch].status = "running";
      repo.branches[branch].updatedAt = now;
    }
    this.save(repo);
  }

  completeTurn({ repoId, turnId, userText = "", assistantText = "", tools = [] }) {
    if (!repoId || !turnId) return null;
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const entry = repo.turnIndex[turnId];
    const branch = entry?.branch || "main";
    const commitTier = normalizeTrustTier(
      entry?.trustTier || repo.branches[branch]?.trustTier,
      repoTier,
    );
    const now = new Date().toISOString();

    const inbound = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "inbound",
    );
    if (inbound) inbound.status = "completed";

    if (branch === "main") {
      if (commitTier === repoTier) {
        repo.mainExchanges.push({
          turnId,
          trustTier: commitTier,
          user: compactSingleLine(userText || inbound?.text || "", 240),
          assistant: compactSingleLine(assistantText, 320),
          at: now,
        });
      }
      this.save(repo);
      return null;
    }

    const summary = extractSquashSummary(
      assistantText,
      userText || inbound?.text || "",
      tools,
    );
    const boundedUser = compactSingleLine(
      userText || inbound?.text || "",
      MAX_BRANCH_USER_MSG_CHARS,
    );
    const boundedAssistant = compactSingleLine(
      assistantText || summary,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );
    const b = repo.branches[branch];
    if (b) {
      b.status = "completed";
      b.error = null;
      b.summary = summary;
      if (boundedUser) b.lastUserMessage = boundedUser;
      if (boundedAssistant) b.lastAssistantMessage = boundedAssistant;
      b.updatedAt = now;
    }
    const mergeCommit = {
      id: "cmt-" + randomUUID().slice(0, 8),
      turnId,
      branch,
      trustTier: commitTier,
      kind: "squash_merge",
      text: compactSingleLine(userText || inbound?.text || "", 160),
      summary,
      status: "completed",
      at: now,
    };
    repo.commits.push(mergeCommit);
    this.save(repo);
    return mergeCommit;
  }

  failTurn({ repoId, turnId, error = "Turn failed", assistantText = "" }) {
    if (!repoId || !turnId) return;
    const repo = this.load(repoId);
    const entry = repo.turnIndex[turnId];
    const branch = entry?.branch || "main";
    const now = new Date().toISOString();
    const errClean = compactSingleLine(error || "Turn failed", 240);
    const boundedAssistant = compactSingleLine(
      assistantText,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );

    const inbound = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "inbound",
    );
    if (inbound) inbound.status = "failed";

    if (branch !== "main" && repo.branches[branch]) {
      repo.branches[branch].status = "failed";
      repo.branches[branch].error = errClean;
      if (boundedAssistant) {
        repo.branches[branch].lastAssistantMessage = boundedAssistant;
      }
      repo.branches[branch].updatedAt = now;
    }

    repo.commits.push({
      id: "cmt-" + randomUUID().slice(0, 8),
      turnId,
      branch,
      kind: "failed",
      text: inbound?.text || "",
      summary: errClean,
      status: "failed",
      at: now,
    });
    this.save(repo);
  }

  interruptTurn({
    repoId,
    turnId,
    status = "interrupted",
    reason = "Turn interrupted",
    assistantText = "",
  }) {
    if (!repoId || !turnId) return;
    const repo = this.load(repoId);
    const entry = repo.turnIndex[turnId];
    const branch = entry?.branch || "main";
    const now = new Date().toISOString();
    const branchStatus = status === "paused" ? "paused" : "interrupted";
    const reasonClean = compactSingleLine(
      reason || (branchStatus === "paused" ? "Turn paused" : "Turn interrupted"),
      240,
    );
    const boundedAssistant = compactSingleLine(
      assistantText,
      MAX_BRANCH_ASSISTANT_MSG_CHARS,
    );

    const inbound = repo.commits.findLast(
      (c) => c.turnId === turnId && c.kind === "inbound",
    );
    if (inbound) inbound.status = branchStatus;

    if (branch !== "main" && repo.branches[branch]) {
      repo.branches[branch].status = branchStatus;
      repo.branches[branch].error = reasonClean;
      if (boundedAssistant) {
        repo.branches[branch].lastAssistantMessage = boundedAssistant;
      }
      repo.branches[branch].updatedAt = now;
    }

    repo.commits.push({
      id: "cmt-" + randomUUID().slice(0, 8),
      turnId,
      branch,
      kind: branchStatus,
      text: inbound?.text || "",
      summary: reasonClean,
      status: branchStatus,
      at: now,
    });
    this.save(repo);
  }

  sortedBranches(repoId) {
    const repo = this.load(repoId);
    const orderRank = (status) => {
      if (status === "running") return 0;
      if (status === "waiting") return 1;
      if (status === "failed" || status === "interrupted") return 2;
      if (status === "paused") return 3;
      return 4;
    };
    return Object.values(repo.branches).sort((a, b) => {
      const rankDiff = orderRank(a.status) - orderRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });
  }

  buildMainStatusPreamble(repoId, { force = false, trustTier = null } = {}) {
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const viewerTier = trustTier
      ? normalizeTrustTier(trustTier, repoTier)
      : repoTier;
    const isBranchVisible = (b) => {
      const bTier = normalizeTrustTier(b?.trustTier, repoTier);
      if (viewerTier === "untrusted") return bTier === "untrusted";
      if (viewerTier === "shared") return bTier !== "private";
      return true;
    };
    const isCommitVisible = (c) => {
      const cTier = normalizeTrustTier(
        c?.trustTier || (c?.branch && c.branch !== "main" ? repo.branches[c.branch]?.trustTier : null),
        repoTier,
      );
      if (viewerTier === "untrusted") return cTier === "untrusted";
      if (viewerTier === "shared") return cTier !== "private";
      return true;
    };

    const branches = this.sortedBranches(repoId).filter(isBranchVisible);
    const nonMainCommits = repo.commits.filter(
      (c) =>
        isCommitVisible(c) &&
        (c.branch !== "main" || c.kind === "failed" || c.kind === "waiting"),
    );
    const pendingProposals =
      viewerTier === "untrusted"
        ? 0
        : (repo.proposals || []).filter((p) => p && p.status === "pending").length;
    const visibleMainExchanges =
      viewerTier === "untrusted"
        ? []
        : viewerTier === "shared" && repoTier === "private"
          ? []
          : (repo.mainExchanges || []).slice(-MAX_MAIN_EXCHANGES);
    const includeMainRecap =
      repo.trunkSessionId == null && visibleMainExchanges.length > 0;
    if (
      !force &&
      branches.length === 0 &&
      nonMainCommits.length === 0 &&
      pendingProposals === 0 &&
      !includeMainRecap
    ) {
      return "";
    }

    const pendingAttr =
      pendingProposals > 0 ? ` pending_proposals="${pendingProposals}"` : "";
    const lines = [
      `<thread_repo_status repo="${sanitizeNoEmDash(repo.repoId)}" current_branch="main" trust="${viewerTier}"${pendingAttr}>`,
    ];

    if (includeMainRecap) {
      lines.push("Recent main conversation recap (fresh rotated session):");
      for (const ex of visibleMainExchanges) {
        lines.push(
          `- User: ${compactSingleLine(ex.user, 140)} | Assistant: ${compactSingleLine(ex.assistant, 180)}`,
        );
      }
    }

    if (branches.length === 0) {
      lines.push("Branches (git status): main only (no active or recent stream/* branches).");
    } else {
      lines.push("Branches (git status):");
      for (const b of branches.slice(0, 8)) {
        const latestInbound = repo.commits.findLast(
          (c) => c.branch === b.name && c.kind === "inbound",
        );
        const detail =
          (b.status === "failed" || b.status === "interrupted" || b.status === "paused") && b.error
            ? `${b.status === "failed" ? "error" : b.status}: ${compactSingleLine(b.error, 120)}${b.lastAssistantMessage ? ` (last reply: ${compactSingleLine(b.lastAssistantMessage, 90)})` : ""}`
            : b.summary && b.status === "completed"
              ? compactSingleLine(b.summary, 140)
              : b.lastAssistantMessage
                ? compactSingleLine(b.lastAssistantMessage, 140)
                : b.summary
                  ? compactSingleLine(b.summary, 140)
                  : b.lastUserMessage
                    ? `inbound: ${compactSingleLine(b.lastUserMessage, 120)}`
                    : latestInbound?.text
                      ? `inbound: ${compactSingleLine(latestInbound.text, 120)}`
                      : "active";
        const ownerLabel = senderDisplayName(b.owner);
        const bTier = normalizeTrustTier(b.trustTier, repoTier);
        const metaParts = [
          `turns: ${b.turnCount || 1}`,
          ...(bTier !== "private" ? [`tier: ${bTier}`] : []),
          ...(ownerLabel ? [`owner: ${compactSingleLine(ownerLabel, 40)}`] : []),
          ...(b.contractId ? [`contract: ${b.contractId.slice(0, 12)}`] : []),
        ];
        lines.push(
          `- ${b.name} [${b.status}] (${metaParts.join(", ")}) - ${detail}`,
        );
      }
    }

    if (pendingProposals > 0) {
      lines.push(
        `Pending cross-tier proposals: ${pendingProposals} (awaiting owner review).`,
      );
    }

    const recentLog = repo.commits
      .filter(
        (c) =>
          isCommitVisible(c) &&
          (["squash_merge", "failed", "interrupted", "paused", "waiting"].includes(c.kind) ||
            (c.kind === "inbound" && c.status === "running")),
      )
      .slice(-6)
      .reverse();

    if (recentLog.length > 0) {
      lines.push("Recent activity (git log --oneline):");
      for (const c of recentLog) {
        const msg = compactSingleLine(c.summary || c.text || c.status, 140);
        lines.push(`- [${c.kind}:${c.status}] ${c.branch} - ${msg}`);
      }
    }

    let body = shortenHexIds(lines.join("\n"));
    const maxBytes = includeMainRecap
      ? MAX_MAIN_STATUS_RECAP_BYTES
      : MAX_MAIN_STATUS_BYTES;
    body = capUtf8Prefix(body, maxBytes - 32);
    return `${body}\n</thread_repo_status>`;
  }

  buildBranchHandoffPreamble(
    repoId,
    branchName,
    branchTitle,
    commitId = null,
    { trustTier = null } = {},
  ) {
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const viewerTier = trustTier
      ? normalizeTrustTier(trustTier, repoTier)
      : normalizeTrustTier(repo.branches[branchName]?.trustTier, repoTier);
    const sameBranchMerges = repo.commits
      .filter((c) => c.branch === branchName && c.kind === "squash_merge")
      .slice(-3);
    // Rule #1: never leak higher-tier main exchanges or branch summaries downward.
    const recentMain =
      viewerTier === "untrusted"
        ? []
        : viewerTier === "shared" && repoTier === "private"
          ? []
          : repo.mainExchanges.slice(-2);
    const mergedBranches = this.sortedBranches(repoId)
      .filter((b) => {
        if (b.name === branchName || !b.summary) return false;
        const bTier = normalizeTrustTier(b.trustTier, repoTier);
        if (viewerTier === "untrusted") return bTier === "untrusted";
        if (viewerTier === "shared") return bTier !== "private";
        return true;
      })
      .slice(0, 2);

    if (
      sameBranchMerges.length === 0 &&
      recentMain.length === 0 &&
      mergedBranches.length === 0
    ) {
      return "";
    }

    const commitAttr = commitId
      ? ` commit="${sanitizeNoEmDash(commitId)}"`
      : "";
    const lines = [
      `<branch_handoff repo="${sanitizeNoEmDash(repo.repoId)}" branch="${sanitizeNoEmDash(branchName)}" title="${sanitizeNoEmDash(branchTitle || branchName)}" trust="${viewerTier}"${commitAttr}>`,
      "Isolated stream branch checked out from main. Focus strictly on completing the user's request below.",
    ];

    if (sameBranchMerges.length > 0) {
      lines.push(`Prior completed commits on ${sanitizeNoEmDash(branchName)}:`);
      for (const m of sameBranchMerges) {
        lines.push(
          `- Request: ${compactSingleLine(m.text, 140)} -> Outcome: ${compactSingleLine(m.summary, 180)}`,
        );
      }
    }

    if (recentMain.length > 0) {
      lines.push("Recent main context:");
      for (const ex of recentMain) {
        lines.push(
          `- User: ${compactSingleLine(ex.user, 120)} | Main: ${compactSingleLine(ex.assistant, 140)}`,
        );
      }
    }

    if (mergedBranches.length > 0) {
      lines.push("Related completed stream summaries:");
      for (const b of mergedBranches) {
        lines.push(`- ${b.name}: ${compactSingleLine(b.summary, 120)}`);
      }
    }

    let body = shortenHexIds(lines.join("\n"));
    body = capUtf8Prefix(body, MAX_BRANCH_HANDOFF_BYTES - 24);
    return `${body}\n</branch_handoff>`;
  }

  snapshot(repoId) {
    const repo = this.load(repoId);
    const repoTier = normalizeTrustTier(
      repo.trustTier,
      defaultTrustTierForChatType(repo.chatType),
    );
    const branches = this.sortedBranches(repoId).map((b) => ({
      ...b,
      trustTier: normalizeTrustTier(b.trustTier, repoTier),
    }));
    const mainRunning = repo.commits.some(
      (c) => c.branch === "main" && c.kind === "inbound" && c.status === "running",
    );
    const proposals = Array.isArray(repo.proposals) ? repo.proposals : [];
    const pendingProposals = proposals.filter(
      (p) => p && p.status === "pending",
    ).length;
    return {
      repoId: repo.repoId,
      chatType: repo.chatType || "private",
      trustTier: repoTier,
      trunkSessionId: repo.trunkSessionId,
      trunkTurnCount: repo.trunkTurnCount || 0,
      trunkToolCallCount: repo.trunkToolCallCount || 0,
      archivedTrunkSessionIds: (repo.archivedTrunkSessionIds || []).map((a) => ({
        ...a,
      })),
      mainStatus: mainRunning ? "running" : "idle",
      pendingProposals,
      proposals: proposals.slice(-20).map((p) => ({ ...p })),
      branches,
      commits: repo.commits.slice(-25).map((c) => ({ ...c })),
    };
  }
}

export { tailUtf8 };
