// Pure Work status normalization and cache-bypass helpers for GET /api/work.
// Reconciles Fossil contract state with live background workers and active foreground turns.
import { stripInternalPromptWrappers } from "./strings.mjs";
import {
  DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  createFingerprintReadCache,
  fossilFingerprint,
} from "./fossil-fingerprint.mjs";

export {
  DEFAULT_FINGERPRINT_CACHE_TTL_MS,
  createFingerprintReadCache,
  fossilFingerprint,
  stripInternalPromptWrappers,
};

/**
 * Remove internal gateway XML prompt wrappers (<company_promotion_hint>,
 * <personal_uploads>, <uploaded_files>, <thread_repo_status>, etc.) from a
 * Work task objective before surfacing it in the UI.
 */
export function sanitizeWorkObjective(text) {
  if (typeof text !== "string") return "";
  const cleaned = stripInternalPromptWrappers(text)
    .replace(/\r\n/g, "\n")
    .trim();
  return cleaned;
}

/**
 * Format a clean, single-line Work tab title from a raw Fossil objective.
 */
export function formatWorkTitle(text, maxChars = 140) {
  const cleaned = sanitizeWorkObjective(text)
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars);
}

const COMPLETED_TASK_STATES = new Set([
  "accepted",
  "published",
  "verified",
  "completed",
  "done",
  "closed",
]);

const PUBLISHING_TASK_STATES = new Set(["publication_pending", "publishing"]);

const ATTENTION_TASK_STATES = new Set([
  "conflict",
  "diverged",
  "stale",
  "needs_attention",
]);

const APPROVAL_TASK_STATES = new Set([
  "approval_required",
  "awaiting_approval",
  "needs_input",
  "waiting_for_input",
]);

const CANCELLED_TASK_STATES = new Set(["cancelled", "canceled", "aborted"]);

const FAILED_TASK_STATES = new Set(["failed", "error", "errored", "rejected"]);

const WAITING_TASK_STATES = new Set(["paused", "blocked", "waiting", "idle"]);

const PLANNED_TASK_STATES = new Set([
  "queued",
  "pending",
  "planned",
  "draft",
  "open",
  "scheduled",
]);

const RUNNING_TASK_STATES = new Set([
  "active",
  "running",
  "in_progress",
  "working",
  "starting",
  "executing",
]);

const ACTIVE_WORKER_STATES = new Set([
  "running",
  "starting",
  "working",
  "executing",
]);

function normalizeState(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function hasPendingRequests(entity) {
  if (!entity || typeof entity !== "object") return false;
  if (Array.isArray(entity.pending) && entity.pending.length > 0) return true;
  if (Array.isArray(entity.pendingRequests) && entity.pendingRequests.length > 0)
    return true;
  return false;
}

/**
 * Resolve the canonical UI status for a Work item by combining:
 * 1. Sealed/terminal Fossil contract truth (`task`)
 * 2. Live background worker execution state (`worker`)
 * 3. Active foreground conversation turn state (`liveSession`)
 *
 * Canonical statuses returned:
 * - "completed"          Verified and published
 * - "publishing"         Accepted and awaiting final publication
 * - "approval_required"  Waiting on a human approval or answer ("Waiting on me")
 * - "running"            Actively executing right now
 * - "planned"            Queued / scheduled / not yet started
 * - "waiting"            Paused, blocked, or awaiting continuation
 * - "needs_attention"    Conflict, error, or interrupted execution needing review
 * - "failed"             Execution failed
 * - "cancelled"          Cancelled by user
 */
export function resolveWorkStatus({
  task = null,
  worker = null,
  liveSession = null,
  liveChecked = false,
} = {}) {
  const rawTask = normalizeState(task?.state);
  const rawWorker = normalizeState(worker?.record?.state ?? worker?.state);
  const rawSession = normalizeState(liveSession?.status);

  const workerError =
    typeof worker?.error === "string" && worker.error.trim().length > 0;
  const sessionError =
    typeof liveSession?.error === "string" &&
    liveSession.error.trim().length > 0;
  const taskError =
    typeof task?.error === "string" && task.error.trim().length > 0;
  const taskPublicationPending = Boolean(
    task?.publication_pending ||
      task?.publicationPending ||
      PUBLISHING_TASK_STATES.has(rawTask),
  );

  // 1. Sealed / terminal Fossil states take precedence over historical worker records.
  if (COMPLETED_TASK_STATES.has(rawTask)) {
    return taskPublicationPending ? "publishing" : "completed";
  }
  if (PUBLISHING_TASK_STATES.has(rawTask) || taskPublicationPending) {
    if (FAILED_TASK_STATES.has(rawWorker) || workerError) {
      return "needs_attention";
    }
    return "publishing";
  }
  if (ATTENTION_TASK_STATES.has(rawTask) || task?.conflict) {
    return "needs_attention";
  }
  if (CANCELLED_TASK_STATES.has(rawTask)) {
    return "cancelled";
  }
  if (FAILED_TASK_STATES.has(rawTask)) {
    return "failed";
  }

  // 2. Pending human input or approval always surfaces under "Waiting on me".
  if (
    hasPendingRequests(worker) ||
    hasPendingRequests(liveSession) ||
    rawSession === "waiting" ||
    APPROVAL_TASK_STATES.has(rawTask)
  ) {
    return "approval_required";
  }

  // 3. Live background worker state overrides stale non-terminal Fossil state.
  if (worker && rawWorker) {
    if (COMPLETED_TASK_STATES.has(rawWorker)) {
      const published = Boolean(
        worker?.record?.publication_revision || worker?.publication_revision,
      );
      return published ? "completed" : "publishing";
    }
    if (ACTIVE_WORKER_STATES.has(rawWorker)) {
      return "running";
    }
    if (rawWorker === "queued" || rawWorker === "planned") {
      return "planned";
    }
    if (WAITING_TASK_STATES.has(rawWorker)) {
      return "waiting";
    }
    if (CANCELLED_TASK_STATES.has(rawWorker)) {
      return "cancelled";
    }
    if (FAILED_TASK_STATES.has(rawWorker) || workerError) {
      return "failed";
    }
  } else if (workerError) {
    return "failed";
  }

  // 4. Live foreground session turn state overrides stale "active" Fossil state.
  if (liveSession && rawSession) {
    if (ACTIVE_WORKER_STATES.has(rawSession) || rawSession === "active") {
      return "running";
    }
    if (FAILED_TASK_STATES.has(rawSession) || sessionError) {
      return "needs_attention";
    }
    if (CANCELLED_TASK_STATES.has(rawSession)) {
      return "cancelled";
    }
    if (COMPLETED_TASK_STATES.has(rawSession)) {
      // Foreground turn completed, but Fossil contract is not yet accepted/published.
      return "waiting";
    }
  } else if (sessionError) {
    return "needs_attention";
  }

  // 5. Fallback to static Fossil state when no live worker/session supersedes it.
  if (taskError) return "failed";
  if (WAITING_TASK_STATES.has(rawTask)) return "waiting";
  if (PLANNED_TASK_STATES.has(rawTask)) return "planned";
  if (RUNNING_TASK_STATES.has(rawTask)) {
    if (task?.idle === true || task?.has_active_worker === false) {
      return "waiting";
    }
    // When the caller explicitly checked live workers & sessions and found
    // neither running, an unaccepted "active" contract is awaiting continuation
    // rather than actively executing right now.
    if (liveChecked && !worker && !liveSession) {
      return "waiting";
    }
    return "running";
  }

  return rawTask || "planned";
}

/**
 * Normalize obligation steps for a Work item using resolved status and any
 * per-obligation completion markers.
 */
export function resolveWorkSteps({
  task = null,
  resolvedStatus = null,
  worker = null,
} = {}) {
  const obligations = Array.isArray(task?.definition?.obligations)
    ? task.definition.obligations
    : [];
  const effectiveStatus =
    resolvedStatus || resolveWorkStatus({ task, worker });

  return obligations.map((obligation) => {
    const rawLabel =
      typeof obligation === "string"
        ? obligation
        : String(obligation?.description || obligation?.label || "Step");
    const label = sanitizeWorkObjective(rawLabel) || rawLabel || "Step";
    if (effectiveStatus === "completed") {
      return { label, status: "completed" };
    }
    const rawStep = normalizeState(obligation?.status);
    if (obligation?.satisfied === true || obligation?.completed === true) {
      return { label, status: "completed" };
    }
    if (COMPLETED_TASK_STATES.has(rawStep)) {
      return { label, status: "completed" };
    }
    if (FAILED_TASK_STATES.has(rawStep)) {
      return { label, status: "failed" };
    }
    if (ACTIVE_WORKER_STATES.has(rawStep) || rawStep === "active") {
      return { label, status: "running" };
    }
    return { label, status: "pending" };
  });
}

function truthyParam(value) {
  if (value === null || value === undefined) return false;
  const clean = String(value).trim().toLowerCase();
  return clean === "1" || clean === "true" || clean === "yes";
}

export const DEFAULT_WORK_COMPLETED_LIMIT = 40;
export const DEFAULT_WORK_ARTIFACT_LIMIT = 40;
export const MAX_WORK_LIMIT = 500;
export const SUMMARY_PREVIEW_MAX_CHARS = 280;
export const SUMMARY_TITLE_MAX_CHARS = 120;
export const SUMMARY_INTENT_MAX_CHARS = 180;
export const SUMMARY_STEP_LABEL_MAX_CHARS = 60;
export const SUMMARY_MAX_STEPS = 2;
export const SUMMARY_MAX_AMENDMENTS = 1;
export const SUMMARY_AMENDMENT_MAX_CHARS = 100;
export const SUMMARY_MAX_EVIDENCE_PATHS = 6;
export const SUMMARY_MAX_HISTORY_FILES = 3;
export const SUMMARY_LARGE_LIST_THRESHOLD = 20;
export const SUMMARY_LARGE_LIST_MAX_EVIDENCE_PATHS = 2;

const SUMMARY_PREVIEW_KEYS = [
  "content",
  "summary",
  "note",
  "result",
  "intent",
  "description",
  "markdown",
  "body",
  "text",
  "objective",
  "reason",
  "output",
];

export function isHistoricalWorkStatus(status) {
  const norm = normalizeState(status);
  return norm === "completed" || norm === "cancelled";
}

export function parseWorkQueryOptions(url) {
  let parsed = null;
  if (url) {
    try {
      parsed =
        url instanceof URL
          ? url
          : new URL(String(url), "http://workspace.invalid");
    } catch {
      parsed = null;
    }
  }
  const params = parsed?.searchParams;
  const rawDetailId = params?.get("id");
  const detailId =
    typeof rawDetailId === "string" && rawDetailId.trim().length > 0
      ? rawDetailId.trim()
      : null;
  const includeHistory = Boolean(
    params &&
      (truthyParam(params.get("includeHistory")) ||
        truthyParam(params.get("all"))),
  );
  const rawLimit = params?.get("limit");
  let completedLimit = DEFAULT_WORK_COMPLETED_LIMIT;
  let hasExplicitLimit = false;
  if (rawLimit !== null && rawLimit !== undefined && String(rawLimit).trim() !== "") {
    const parsedLimit = Number(rawLimit);
    if (Number.isFinite(parsedLimit) && parsedLimit >= 0) {
      completedLimit = Math.min(Math.floor(parsedLimit), MAX_WORK_LIMIT);
      hasExplicitLimit = true;
    }
  }
  const artifactLimit = hasExplicitLimit
    ? Math.max(DEFAULT_WORK_ARTIFACT_LIMIT, completedLimit)
    : DEFAULT_WORK_ARTIFACT_LIMIT;
  return {
    detailId,
    includeHistory,
    completedLimit,
    artifactLimit,
    hasExplicitLimit,
  };
}

export function trimWorkText(text, maxChars) {
  if (typeof text !== "string") return "";
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

export function trimWorkAmendments(
  amendments,
  {
    maxItems = SUMMARY_MAX_AMENDMENTS,
    maxChars = SUMMARY_AMENDMENT_MAX_CHARS,
  } = {},
) {
  if (!Array.isArray(amendments) || amendments.length === 0) return [];
  const cap = Math.min(maxChars, SUMMARY_PREVIEW_MAX_CHARS);
  const recent = amendments.slice(-maxItems);
  return recent.map((item) => {
    if (typeof item === "string") return trimWorkText(item, cap);
    if (!item || typeof item !== "object") return item;
    const out = {};
    for (const [key, value] of Object.entries(item)) {
      if (typeof value === "string") {
        out[key] = value.length > cap ? trimWorkText(value, cap) : value;
      } else if (
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null
      ) {
        out[key] = value;
      }
    }
    return out;
  });
}

/**
 * Cap preview string fields (content/summary/note/result/intent/description/etc.)
 * on a summary-list Work or Artifact node so default GET /api/work stays lean
 * while leaving `?id=` detail lookups completely untouched.
 */
export function trimWorkSummaryNode(
  node,
  { maxPreviewChars = SUMMARY_PREVIEW_MAX_CHARS } = {},
) {
  if (!node || typeof node !== "object") return node;
  const cap = Math.min(
    Number.isFinite(Number(maxPreviewChars)) && Number(maxPreviewChars) > 0
      ? Math.floor(Number(maxPreviewChars))
      : SUMMARY_PREVIEW_MAX_CHARS,
    SUMMARY_PREVIEW_MAX_CHARS,
  );
  const out = { ...node };
  if (typeof out.title === "string" && out.title.length > SUMMARY_TITLE_MAX_CHARS) {
    out.title = trimWorkText(out.title, SUMMARY_TITLE_MAX_CHARS);
  }
  if (out.content && typeof out.content === "object" && !Array.isArray(out.content)) {
    const nextContent = { ...out.content };
    for (const key of SUMMARY_PREVIEW_KEYS) {
      if (typeof nextContent[key] === "string") {
        const keyCap = key === "intent" ? Math.min(cap, SUMMARY_INTENT_MAX_CHARS) : cap;
        if (nextContent[key].length > keyCap) {
          nextContent[key] = trimWorkText(nextContent[key], keyCap);
        }
      }
    }
    if (Array.isArray(nextContent.amendments)) {
      nextContent.amendments = trimWorkAmendments(nextContent.amendments, {
        maxItems: SUMMARY_MAX_AMENDMENTS,
        maxChars: Math.min(cap, SUMMARY_AMENDMENT_MAX_CHARS),
      });
    }
    if (Array.isArray(nextContent.steps)) {
      nextContent.steps = nextContent.steps.slice(0, SUMMARY_MAX_STEPS).map((step) => {
        if (!step || typeof step !== "object") return step;
        const stepCap = Math.min(cap, SUMMARY_STEP_LABEL_MAX_CHARS);
        return {
          ...step,
          ...(typeof step.label === "string" && step.label.length > stepCap
            ? { label: trimWorkText(step.label, stepCap) }
            : {}),
        };
      });
    }
    out.content = nextContent;
  } else if (typeof out.content === "string" && out.content.length > cap) {
    out.content = trimWorkText(out.content, cap);
  }
  return out;
}

export function selectSummaryTasks(
  entries,
  {
    completedLimit = DEFAULT_WORK_COMPLETED_LIMIT,
    includeHistory = false,
  } = {},
) {
  const list = Array.isArray(entries) ? entries : [];
  if (includeHistory) {
    return {
      selected: list,
      totalTasks: list.length,
      omittedCompletedTasks: 0,
    };
  }
  const active = [];
  const historical = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (isHistoricalWorkStatus(entry.resolvedStatus)) {
      historical.push({ entry, idx: i });
    } else {
      active.push({ entry, idx: i });
    }
  }
  historical.sort((a, b) => {
    const aMs = Number(a.entry?.task?.created_at_ms || 0);
    const bMs = Number(b.entry?.task?.created_at_ms || 0);
    if (bMs !== aMs) return bMs - aMs;
    return b.idx - a.idx;
  });
  const keptHistorical = historical.slice(0, Math.max(0, completedLimit));
  const omittedCompletedTasks = Math.max(
    0,
    historical.length - keptHistorical.length,
  );
  const kept = [...active, ...keptHistorical].sort((a, b) => a.idx - b.idx);
  return {
    selected: kept.map((item) => item.entry),
    totalTasks: list.length,
    omittedCompletedTasks,
  };
}

/**
 * Determine whether GET /api/work should bypass the short-TTL workCache.
 * Bypasses cache on explicit refresh query params, detail item lookups (`?id=`),
 * custom history/limit queries, or while background workers / foreground turns
 * are actively executing.
 */
export function shouldBypassWorkCache(
  url,
  { hasActiveWorkers = false, hasActiveTurns = false } = {},
) {
  if (hasActiveWorkers || hasActiveTurns) return true;
  if (!url) return false;
  let parsed = null;
  try {
    parsed =
      url instanceof URL
        ? url
        : new URL(String(url), "http://workspace.invalid");
  } catch {
    return false;
  }
  const params = parsed.searchParams;
  if (
    truthyParam(params.get("fresh")) ||
    truthyParam(params.get("nocache")) ||
    truthyParam(params.get("refresh")) ||
    truthyParam(params.get("includeHistory")) ||
    truthyParam(params.get("all"))
  ) {
    return true;
  }
  if (params.has("t") || params.has("_") || params.has("limit")) return true;
  const detailId = params.get("id");
  if (typeof detailId === "string" && detailId.trim().length > 0) {
    return true;
  }
  return false;
}

/**
 * Determine whether GET /api/contracts should bypass the fingerprint cache.
 */
export function shouldBypassContractsCache(url) {
  if (!url) return false;
  let parsed = null;
  try {
    parsed =
      url instanceof URL
        ? url
        : new URL(String(url), "http://workspace.invalid");
  } catch {
    return false;
  }
  const params = parsed.searchParams;
  if (
    truthyParam(params.get("fresh")) ||
    truthyParam(params.get("nocache")) ||
    truthyParam(params.get("refresh"))
  ) {
    return true;
  }
  if (params.has("t") || params.has("_")) return true;
  return false;
}

/**
 * Human-readable label for a canonical work status.
 */
export function formatWorkStatusLabel(status) {
  switch (normalizeState(status)) {
    case "running":
      return "In progress";
    case "approval_required":
      return "Waiting on you";
    case "waiting":
      return "Waiting";
    case "planned":
      return "Planned";
    case "publishing":
      return "Publishing";
    case "completed":
      return "Completed";
    case "needs_attention":
      return "Needs attention";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return status ? String(status).replaceAll("_", " ") : "Unknown";
  }
}
