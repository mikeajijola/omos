export const CONTRACT_RUBRIC_VERSION = "omos.contract-rubric/v1";

export const VALID_AUTONOMY_TIERS = new Set([
  "autonomous",
  "online_gated",
  "draft_only",
]);

const VALID_GATE_KINDS = new Set(["requirement", "pitfall_veto"]);
const VALID_GRADERS = new Set([
  "deterministic",
  "evidence_judge",
  "human_approval",
]);
const VALID_AXES = new Set([
  "accuracy",
  "completeness",
  "compliance",
  "communication",
]);

function cleanString(value, maxLen = 2000) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ").slice(0, maxLen);
}

export function normalizeAutonomyTier(raw) {
  if (typeof raw !== "string") return "";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return VALID_AUTONOMY_TIERS.has(norm) ? norm : "";
}

export function normalizePassThreshold(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (num > 1 && num <= 100) {
    return Math.round((num / 100) * 1000) / 1000;
  }
  if (num < 0 || num > 1) return null;
  return Math.round(num * 1000) / 1000;
}

export function isLegacyAuthorPlaybookDescription(text) {
  const clean = cleanString(text, 400);
  if (!clean) return false;
  return /^author\b.*\bplaybook\b/i.test(clean);
}

function normalizeRequiredInputs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const key = cleanString(item.key || item.name || "", 120);
    const description = cleanString(item.description || "", 600);
    if (!key && !description) continue;
    out.push({
      key: key || `input_${out.length + 1}`,
      required: item.required === undefined ? true : Boolean(item.required),
      description,
    });
  }
  return out;
}

function normalizeHardGates(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const statement = cleanString(item.statement || item.description || "", 800);
    const id = cleanString(item.id || "", 120) || `gate_${out.length + 1}`;
    if (!statement && !item.id) continue;
    const rawKind = cleanString(item.kind || "requirement", 40)
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const kind = VALID_GATE_KINDS.has(rawKind) ? rawKind : "requirement";
    const rawGrader = cleanString(item.grader || "evidence_judge", 40)
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const grader = VALID_GRADERS.has(rawGrader) ? rawGrader : "evidence_judge";
    out.push({ id, kind, grader, statement });
  }
  return out;
}

function normalizeQualityCriteria(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const statement = cleanString(item.statement || item.description || "", 800);
    const id = cleanString(item.id || "", 120) || `criterion_${out.length + 1}`;
    if (!statement && !item.id) continue;
    const rawAxis = cleanString(item.axis || "accuracy", 40)
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const axis = VALID_AXES.has(rawAxis) ? rawAxis : rawAxis || "accuracy";
    const rawWeight = Number(item.weight);
    const weight = Number.isFinite(rawWeight)
      ? Math.max(1, Math.min(10, Math.round(rawWeight)))
      : 5;
    out.push({
      id,
      axis,
      weight,
      allow_unknown: Boolean(item.allow_unknown),
      statement,
    });
  }
  return out;
}

function normalizeApprovalGates(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const role = cleanString(item.role || "", 160);
    const trigger = cleanString(item.trigger || item.statement || "", 800);
    const id = cleanString(item.id || "", 120) || `approval_${out.length + 1}`;
    if (!role && !trigger) continue;
    out.push({ id, role: role || "Approver", trigger });
  }
  return out;
}

function normalizeDeliverables(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const kind = cleanString(item.kind || item.name || "", 160);
    const description = cleanString(item.description || "", 600);
    if (!kind && !description) continue;
    out.push({
      kind: kind || `deliverable_${out.length + 1}`,
      required: item.required === undefined ? true : Boolean(item.required),
      description,
    });
  }
  return out;
}

function normalizeReferenceGuidance(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      optional_playbook_path: "",
      authoritative_sources: [],
    };
  }
  const optionalPlaybookPath = cleanString(
    raw.optional_playbook_path || raw.playbook_path || "",
    300,
  );
  const sources = Array.isArray(raw.authoritative_sources)
    ? raw.authoritative_sources
        .map((src) => {
          if (typeof src === "string") return cleanString(src, 400);
          if (src && typeof src === "object") {
            const title = cleanString(src.title || src.name || "", 200);
            const url = cleanString(src.url || src.path || src.ref || "", 300);
            if (title && url) return `${title} (${url})`;
            return title || url;
          }
          return "";
        })
        .filter(Boolean)
    : [];
  return {
    optional_playbook_path: optionalPlaybookPath,
    authoritative_sources: sources,
  };
}

export function parseContractRubric(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const hasKnownShape =
    obj.version === CONTRACT_RUBRIC_VERSION ||
    typeof obj.outcome === "string" ||
    Array.isArray(obj.hard_gates) ||
    Array.isArray(obj.quality_criteria) ||
    Array.isArray(obj.approval_gates);
  if (!hasKnownShape) return null;

  return {
    version: cleanString(obj.version || CONTRACT_RUBRIC_VERSION, 80),
    capability_id: cleanString(obj.capability_id || "", 120),
    outcome: cleanString(obj.outcome || "", 1000),
    autonomy_tier: normalizeAutonomyTier(obj.autonomy_tier),
    pass_threshold: normalizePassThreshold(obj.pass_threshold),
    required_inputs: normalizeRequiredInputs(obj.required_inputs),
    hard_gates: normalizeHardGates(obj.hard_gates),
    quality_criteria: normalizeQualityCriteria(obj.quality_criteria),
    approval_gates: normalizeApprovalGates(obj.approval_gates),
    deliverables: normalizeDeliverables(obj.deliverables),
    reference_guidance: normalizeReferenceGuidance(obj.reference_guidance),
  };
}

export function normalizeInlineRubricSummary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const hardGates = Number(raw.hard_gates ?? raw.hardGatesCount);
  const qualityCriteria = Number(
    raw.quality_criteria ?? raw.qualityCriteriaCount,
  );
  const approvalGates = Number(raw.approval_gates ?? raw.approvalGatesCount);
  const passThreshold = normalizePassThreshold(
    raw.pass_threshold ?? raw.passThreshold,
  );
  const hasAny =
    Number.isFinite(hardGates) ||
    Number.isFinite(qualityCriteria) ||
    Number.isFinite(approvalGates) ||
    passThreshold !== null;
  if (!hasAny) return null;
  return {
    hard_gates: Number.isFinite(hardGates) ? Math.max(0, Math.round(hardGates)) : 0,
    quality_criteria: Number.isFinite(qualityCriteria)
      ? Math.max(0, Math.round(qualityCriteria))
      : 0,
    approval_gates: Number.isFinite(approvalGates)
      ? Math.max(0, Math.round(approvalGates))
      : 0,
    pass_threshold: passThreshold,
  };
}

export function buildRubricSummary({
  rubric = null,
  inlineSummary = null,
  outcome = "",
  autonomyTier = "",
} = {}) {
  const normInline = normalizeInlineRubricSummary(inlineSummary);
  const resolvedOutcome = rubric?.outcome || cleanString(outcome, 1000) || "";
  const resolvedAutonomy =
    rubric?.autonomy_tier || normalizeAutonomyTier(autonomyTier) || "";

  if (!rubric && !normInline && !resolvedOutcome && !resolvedAutonomy) {
    return null;
  }

  const hardGates = rubric ? rubric.hard_gates : [];
  const approvalGates = rubric ? rubric.approval_gates : [];

  return {
    outcome: resolvedOutcome,
    autonomyTier: resolvedAutonomy,
    hardGatesCount: rubric
      ? rubric.hard_gates.length
      : (normInline?.hard_gates ?? 0),
    qualityCriteriaCount: rubric
      ? rubric.quality_criteria.length
      : (normInline?.quality_criteria ?? 0),
    approvalGatesCount: rubric
      ? rubric.approval_gates.length
      : (normInline?.approval_gates ?? 0),
    passThreshold:
      rubric?.pass_threshold ?? normInline?.pass_threshold ?? null,
    hardGates,
    approvalGates,
  };
}

export function toInlineRubricSummary(rubric, fallbackInline = null) {
  if (rubric) {
    return {
      hard_gates: rubric.hard_gates.length,
      quality_criteria: rubric.quality_criteria.length,
      approval_gates: rubric.approval_gates.length,
      ...(rubric.pass_threshold !== null
        ? { pass_threshold: rubric.pass_threshold }
        : {}),
    };
  }
  return normalizeInlineRubricSummary(fallbackInline);
}
