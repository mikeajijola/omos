//! Structured capability contract rubrics (`omos.contract-rubric/v1`).
//!
//! Each capability may store a dedicated rubric at `rubrics/<capability_id>.json`
//! on Fossil `trunk`. Inline metadata in `omniform/company.json` stays minimal
//! (`outcome`, `autonomy_tier`, `rubric_path`, `rubric_summary`), while only the
//! single winning capability's rubric is loaded at contract start (for upfront
//! guidance) and passed to the independent completion reviewer.
const std = @import("std");
const builtin = @import("builtin");
const authority = @import("company_authority.zig");
const record_json = @import("../shared/record_json.zig");
const workspace = @import("fossil_workspace.zig");

pub const schema_version = "omos.contract-rubric/v1";
pub const default_pass_threshold: f64 = 0.85;
pub const min_pass_threshold: f64 = 0.5;
pub const max_pass_threshold: f64 = 1.0;
pub const max_outcome_bytes: usize = 280;

const max_required_inputs: usize = 64;
const max_hard_gates: usize = 64;
const max_quality_criteria: usize = 64;
const max_approval_gates: usize = 32;
const max_deliverables: usize = 32;
const max_authoritative_sources: usize = 64;
const max_statement_bytes: usize = 512;
const max_guidance_bytes: usize = 4096;
const max_review_prompt_bytes: usize = 6144;

pub const AutonomyTier = enum {
    autonomous,
    online_gated,
    draft_only,
};

pub const RequiredInput = struct {
    key: []const u8,
    required: bool = true,
    description: []const u8,
};

pub const HardGateKind = enum {
    requirement,
    pitfall_veto,
};

pub const GraderKind = enum {
    deterministic,
    evidence_judge,
    human_approval,
};

pub const HardGate = struct {
    id: []const u8,
    kind: HardGateKind = .requirement,
    grader: GraderKind = .evidence_judge,
    statement: []const u8,
};

pub const QualityCriterion = struct {
    id: []const u8,
    axis: []const u8,
    weight: u8,
    allow_unknown: bool = false,
    statement: []const u8,
};

pub const ApprovalGate = struct {
    id: []const u8,
    role: []const u8,
    trigger: []const u8,
};

pub const Deliverable = struct {
    kind: []const u8,
    required: bool = true,
    description: []const u8,
};

pub const ReferenceGuidance = struct {
    optional_playbook_path: ?[]const u8 = null,
    authoritative_sources: []const []const u8 = &.{},
};

pub const Rubric = struct {
    version: []const u8 = schema_version,
    capability_id: []const u8,
    outcome: []const u8,
    autonomy_tier: AutonomyTier = .autonomous,
    pass_threshold: f64 = default_pass_threshold,
    required_inputs: []const RequiredInput = &.{},
    hard_gates: []const HardGate = &.{},
    quality_criteria: []const QualityCriterion = &.{},
    approval_gates: []const ApprovalGate = &.{},
    deliverables: []const Deliverable = &.{},
    reference_guidance: ?ReferenceGuidance = null,
};

pub const Summary = struct {
    hard_gates: usize,
    quality_criteria: usize,
    approval_gates: usize,
    pass_threshold: f64,
};

pub const Verdict = enum {
    met,
    not_met,
    unknown,
};

pub const GateResult = struct {
    id: []const u8,
    verdict: Verdict,
    note: []const u8 = "",
};

pub const CriterionResult = struct {
    id: []const u8,
    verdict: Verdict,
    note: []const u8 = "",
};

pub const ApprovalResult = struct {
    id: []const u8,
    approved: bool,
    approver: []const u8 = "",
};

pub const EvaluationInput = struct {
    hard_gates: []const GateResult = &.{},
    quality_criteria: []const CriterionResult = &.{},
    approval_gates: []const ApprovalResult = &.{},
};

pub const EvaluationResult = struct {
    passed: bool,
    hard_gate_failed: bool,
    pitfall_vetoed: bool,
    quality_score: f64,
    met_weight: u32,
    total_weight: u32,
    has_unknown: bool,
    escalate_unknown: bool,
    requires_human_approval: bool,
    failed_hard_gates: usize,
    unmet_quality_criteria: usize,
    unapproved_gates: usize,
};

pub fn isValidOmniformId(value: []const u8) bool {
    if (value.len == 0 or value.len > 128) return false;
    if (!authority.safeIdentity(value)) return false;
    if (!std.ascii.isLower(value[0])) return false;
    var previous_underscore = false;
    for (value) |byte| {
        if (byte == '_') {
            if (previous_underscore) return false;
            previous_underscore = true;
            continue;
        }
        if (!std.ascii.isLower(byte) and !std.ascii.isDigit(byte)) return false;
        previous_underscore = false;
    }
    return !previous_underscore;
}

fn validSingleLineText(value: []const u8, max_len: usize) bool {
    if (value.len == 0 or value.len > max_len) return false;
    if (!std.unicode.utf8ValidateSlice(value)) return false;
    const trimmed = std.mem.trim(u8, value, " \t");
    if (trimmed.len == 0) return false;
    for (value) |byte| {
        if (byte < 32 or byte == 127) return false;
    }
    return true;
}

fn validNonEmptyText(value: []const u8, max_len: usize) bool {
    if (value.len == 0 or value.len > max_len) return false;
    if (!std.unicode.utf8ValidateSlice(value)) return false;
    return std.mem.trim(u8, value, " \t\r\n").len > 0;
}

fn containsSlice(items: []const []const u8, needle: []const u8) bool {
    for (items) |item| {
        if (std.mem.eql(u8, item, needle)) return true;
    }
    return false;
}

pub fn validate(rubric: Rubric) !void {
    if (!std.mem.eql(u8, rubric.version, schema_version)) return error.InvalidRubricVersion;
    if (!isValidOmniformId(rubric.capability_id)) return error.InvalidCapabilityId;
    if (!validSingleLineText(rubric.outcome, max_outcome_bytes)) return error.InvalidRubricOutcome;
    if (std.math.isNan(rubric.pass_threshold) or std.math.isInf(rubric.pass_threshold) or
        rubric.pass_threshold < min_pass_threshold or rubric.pass_threshold > max_pass_threshold)
    {
        return error.InvalidRubricThreshold;
    }

    if (rubric.required_inputs.len > max_required_inputs) return error.InvalidContractRubric;
    for (rubric.required_inputs, 0..) |input, idx| {
        if (!authority.safeIdentity(input.key)) return error.InvalidContractRubric;
        if (!validNonEmptyText(input.description, max_statement_bytes)) return error.InvalidContractRubric;
        for (rubric.required_inputs[0..idx]) |prev| {
            if (std.mem.eql(u8, prev.key, input.key)) return error.DuplicateRubricItem;
        }
    }

    if (rubric.hard_gates.len > max_hard_gates) return error.InvalidContractRubric;
    for (rubric.hard_gates, 0..) |gate, idx| {
        if (!authority.safeIdentity(gate.id)) return error.InvalidContractRubric;
        if (!validNonEmptyText(gate.statement, max_statement_bytes)) return error.InvalidContractRubric;
        for (rubric.hard_gates[0..idx]) |prev| {
            if (std.mem.eql(u8, prev.id, gate.id)) return error.DuplicateRubricItem;
        }
    }

    if (rubric.quality_criteria.len > max_quality_criteria) return error.InvalidContractRubric;
    for (rubric.quality_criteria, 0..) |criterion, idx| {
        if (!authority.safeIdentity(criterion.id)) return error.InvalidContractRubric;
        if (!validSingleLineText(criterion.axis, 64)) return error.InvalidContractRubric;
        if (criterion.weight < 1 or criterion.weight > 10) return error.InvalidRubricWeight;
        if (!validNonEmptyText(criterion.statement, max_statement_bytes)) return error.InvalidContractRubric;
        for (rubric.quality_criteria[0..idx]) |prev| {
            if (std.mem.eql(u8, prev.id, criterion.id)) return error.DuplicateRubricItem;
        }
    }

    if (rubric.approval_gates.len > max_approval_gates) return error.InvalidContractRubric;
    for (rubric.approval_gates, 0..) |gate, idx| {
        if (!authority.safeIdentity(gate.id)) return error.InvalidContractRubric;
        if (!validSingleLineText(gate.role, 128)) return error.InvalidContractRubric;
        if (!validNonEmptyText(gate.trigger, max_statement_bytes)) return error.InvalidContractRubric;
        for (rubric.approval_gates[0..idx]) |prev| {
            if (std.mem.eql(u8, prev.id, gate.id)) return error.DuplicateRubricItem;
        }
    }

    if (rubric.deliverables.len > max_deliverables) return error.InvalidContractRubric;
    for (rubric.deliverables) |deliverable| {
        if (!validSingleLineText(deliverable.kind, 64)) return error.InvalidContractRubric;
        if (!validNonEmptyText(deliverable.description, max_statement_bytes)) return error.InvalidContractRubric;
    }

    if (rubric.reference_guidance) |guidance| {
        if (guidance.optional_playbook_path) |path| {
            if (!authority.validPath(path, false)) return error.InvalidContractRubric;
        }
        if (guidance.authoritative_sources.len > max_authoritative_sources) return error.InvalidContractRubric;
        for (guidance.authoritative_sources) |source| {
            if (!validNonEmptyText(source, max_statement_bytes)) return error.InvalidContractRubric;
        }
    }
}

/// Strictly decode and validate an `omos.contract-rubric/v1` JSON document.
/// Caller owns memory allocated from `alloc` (typically a turn or request arena).
pub fn decode(alloc: std.mem.Allocator, raw: []const u8) !Rubric {
    if (raw.len == 0 or raw.len > 256 * 1024) return error.InvalidContractRubric;
    const rubric = record_json.decode(Rubric, alloc, raw, .{}) catch |err| switch (err) {
        error.OutOfMemory => return err,
        else => return error.InvalidContractRubric,
    };
    try validate(rubric);
    return rubric;
}

/// Validate and serialize a rubric to JSON. Caller owns the returned slice.
pub fn encode(alloc: std.mem.Allocator, rubric: Rubric) ![]u8 {
    try validate(rubric);
    var out: std.Io.Writer.Allocating = .init(alloc);
    errdefer out.deinit();
    try std.json.Stringify.value(rubric, .{ .emit_null_optional_fields = false }, &out.writer);
    return out.toOwnedSlice();
}

/// Pure deterministic evaluation of rubric results enforcing:
/// 1. Any hard gate (`requirement` or `pitfall_veto`) with verdict != `.met`
///    (`.not_met` or `.unknown`) triggers a hard veto (`passed = false`,
///    `hard_gate_failed = true`) regardless of quality score.
/// 2. Weighted quality score = `met_weight / total_weight` (`0.0..1.0`);
///    `< rubric.pass_threshold` fails completion (`passed = false`).
/// 3. Any quality criterion with `allow_unknown == true` and verdict `.unknown`
///    sets `has_unknown = true`, and if treating unknown as unmet drops the
///    weighted quality score below `pass_threshold`, sets
///    `escalate_unknown = true` and `passed = false`.
/// 4. If `approval_gates.len > 0` and any approval gate lacks explicit human
///    approval, sets `requires_human_approval = true` and `passed = false`.
pub fn evaluate(rubric: Rubric, results: EvaluationInput) EvaluationResult {
    var hard_gate_failed = false;
    var pitfall_vetoed = false;
    var failed_hard_gates: usize = 0;
    var has_unknown = false;

    for (rubric.hard_gates) |gate| {
        const verdict: Verdict = blk: {
            for (results.hard_gates) |res| {
                if (std.mem.eql(u8, res.id, gate.id)) break :blk res.verdict;
            }
            break :blk .unknown;
        };
        if (verdict != .met) {
            hard_gate_failed = true;
            failed_hard_gates += 1;
            if (gate.kind == .pitfall_veto) pitfall_vetoed = true;
            if (verdict == .unknown) has_unknown = true;
        }
    }

    var total_weight: u32 = 0;
    var met_weight: u32 = 0;
    var unmet_quality_criteria: usize = 0;
    var has_allowed_unknown_criterion = false;

    for (rubric.quality_criteria) |criterion| {
        total_weight += criterion.weight;
        const verdict: Verdict = blk: {
            for (results.quality_criteria) |res| {
                if (std.mem.eql(u8, res.id, criterion.id)) break :blk res.verdict;
            }
            break :blk .unknown;
        };
        switch (verdict) {
            .met => met_weight += criterion.weight,
            .not_met => unmet_quality_criteria += 1,
            .unknown => {
                has_unknown = true;
                unmet_quality_criteria += 1;
                if (criterion.allow_unknown) has_allowed_unknown_criterion = true;
            },
        }
    }

    const quality_score: f64 = if (total_weight == 0)
        1.0
    else
        @as(f64, @floatFromInt(met_weight)) / @as(f64, @floatFromInt(total_weight));

    const below_threshold = quality_score < rubric.pass_threshold;
    const escalate_unknown = has_allowed_unknown_criterion and below_threshold;

    var requires_human_approval = false;
    var unapproved_gates: usize = 0;
    for (rubric.approval_gates) |gate| {
        const approved = blk: {
            for (results.approval_gates) |res| {
                if (std.mem.eql(u8, res.id, gate.id)) break :blk res.approved;
            }
            break :blk false;
        };
        if (!approved) {
            requires_human_approval = true;
            unapproved_gates += 1;
        }
    }

    const passed = !hard_gate_failed and !below_threshold and !requires_human_approval;

    return .{
        .passed = passed,
        .hard_gate_failed = hard_gate_failed,
        .pitfall_vetoed = pitfall_vetoed,
        .quality_score = quality_score,
        .met_weight = met_weight,
        .total_weight = total_weight,
        .has_unknown = has_unknown,
        .escalate_unknown = escalate_unknown,
        .requires_human_approval = requires_human_approval,
        .failed_hard_gates = failed_hard_gates,
        .unmet_quality_criteria = unmet_quality_criteria,
        .unapproved_gates = unapproved_gates,
    };
}

/// Compact inline summary embedded onto a capability entry in `omniform/company.json`.
pub fn computeSummary(rubric: Rubric) Summary {
    return .{
        .hard_gates = rubric.hard_gates.len,
        .quality_criteria = rubric.quality_criteria.len,
        .approval_gates = rubric.approval_gates.len,
        .pass_threshold = rubric.pass_threshold,
    };
}

/// Canonical Fossil path for a capability's contract rubric. Caller owns returned slice.
pub fn rubricPathForCapability(alloc: std.mem.Allocator, capability_id: []const u8) ![]u8 {
    if (!isValidOmniformId(capability_id)) return error.InvalidCapabilityId;
    return alloc.print("rubrics/{s}.json", .{capability_id});
}

/// Load `rubrics/<capability_id>.json` from Fossil at `revision` (for example `"trunk"`).
/// Returns `null` gracefully when no rubric file exists for `capability_id`.
pub fn loadForCapability(
    alloc: std.mem.Allocator,
    manager: workspace.Manager,
    revision: []const u8,
    capability_id: []const u8,
) !?Rubric {
    if (comptime builtin.target.cpu.arch.isWasm()) return null;
    if (!isValidOmniformId(capability_id)) return null;

    var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer scratch.deinit();
    const s_alloc = scratch.allocator();

    var reader = manager;
    reader.alloc = s_alloc;

    const resolved_rev = if (std.mem.eql(u8, revision, "trunk"))
        reader.revision("trunk") catch return null
    else
        revision;

    const path = try rubricPathForCapability(s_alloc, capability_id);
    const manifest = reader.fileManifest(resolved_rev) catch return null;
    var present = false;
    for (manifest) |entry| {
        if (entry.mode != .symlink and std.mem.eql(u8, entry.path, path)) {
            present = true;
            break;
        }
    }
    if (!present) return null;

    const raw = reader.contentAt(path, resolved_rev) catch return null;
    return try decode(alloc, raw);
}

fn appendBounded(alloc: std.mem.Allocator, out: *std.Io.Writer.Allocating, max_bytes: usize, text: []const u8) !bool {
    _ = alloc;
    const current = out.writer.buffered().len;
    if (current + text.len > max_bytes) return false;
    try out.writer.writeAll(text);
    return true;
}

/// Concise, bounded upfront Rubric-as-Guidance block injected when a capability
/// contract starts so the acting agent knows its exact required inputs, hard
/// gates, pitfalls, quality criteria, deliverables, and approval gates.
/// Caller owns the returned slice.
pub fn formatGuidance(alloc: std.mem.Allocator, rubric: Rubric) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    errdefer out.deinit();
    const w = &out.writer;
    const closing = "</omos_contract_rubric>";
    const budget = max_guidance_bytes - closing.len - 64;

    try w.print(
        "<omos_contract_rubric capability=\"{s}\" version=\"{s}\" autonomy_tier=\"{s}\" pass_threshold=\"{d:.2}\">\n",
        .{ rubric.capability_id, rubric.version, @tagName(rubric.autonomy_tier), rubric.pass_threshold },
    );
    try w.print("Outcome: {s}\n", .{rubric.outcome});

    if (rubric.required_inputs.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Required inputs:\n");
        for (rubric.required_inputs) |input| {
            const line = try alloc.print(
                "- {s} ({s}): {s}\n",
                .{ input.key, if (input.required) "required" else "optional", input.description },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.hard_gates.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Hard gates (mandatory; any failure or pitfall veto blocks acceptance):\n");
        for (rubric.hard_gates) |gate| {
            const tag: []const u8 = switch (gate.kind) {
                .requirement => "REQUIREMENT",
                .pitfall_veto => "PITFALL_VETO",
            };
            const line = try alloc.print(
                "- [{s}] {s} ({s}): {s}\n",
                .{ tag, gate.id, @tagName(gate.grader), gate.statement },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.quality_criteria.len > 0 and out.writer.buffered().len < budget) {
        try w.print("Quality criteria (weighted score >= {d:.2} required):\n", .{rubric.pass_threshold});
        for (rubric.quality_criteria) |criterion| {
            const line = try alloc.print(
                "- {s} [axis={s}, weight={d}{s}]: {s}\n",
                .{
                    criterion.id,
                    criterion.axis,
                    criterion.weight,
                    if (criterion.allow_unknown) ", allow_unknown=true" else "",
                    criterion.statement,
                },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.approval_gates.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Approval gates (explicit human approval required before finalization):\n");
        for (rubric.approval_gates) |gate| {
            const line = try alloc.print(
                "- {s} [role={s}]: {s}\n",
                .{ gate.id, gate.role, gate.trigger },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.deliverables.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Deliverables:\n");
        for (rubric.deliverables) |deliverable| {
            const line = try alloc.print(
                "- {s} ({s}): {s}\n",
                .{ deliverable.kind, if (deliverable.required) "required" else "optional", deliverable.description },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.reference_guidance) |guidance| {
        if (out.writer.buffered().len < budget) {
            if (guidance.optional_playbook_path) |path| {
                const line = try alloc.print("Playbook reference: {s}\n", .{path});
                defer alloc.free(line);
                _ = try appendBounded(alloc, &out, budget, line);
            }
            if (guidance.authoritative_sources.len > 0) {
                if (try appendBounded(alloc, &out, budget, "Authoritative sources:\n")) {
                    for (guidance.authoritative_sources) |source| {
                        const line = try alloc.print("- {s}\n", .{source});
                        defer alloc.free(line);
                        if (!try appendBounded(alloc, &out, budget, line)) break;
                    }
                }
            }
        }
    }

    try w.writeAll(closing);
    return out.toOwnedSlice();
}

/// Structured, bounded grading section injected into `completion_review.zig`
/// so the independent contract reviewer grades every hard gate, pitfall veto,
/// weighted quality criterion, unknown-escalation rule, and approval gate
/// before issuing a Fossil acceptance receipt. Caller owns returned slice.
pub fn formatReviewPromptSection(alloc: std.mem.Allocator, rubric: Rubric) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    errdefer out.deinit();
    const w = &out.writer;
    const closing = "</omos_contract_rubric_review>";
    const budget = max_review_prompt_bytes - closing.len - 64;

    try w.print(
        "<omos_contract_rubric_review capability=\"{s}\" version=\"{s}\" autonomy_tier=\"{s}\" pass_threshold=\"{d:.2}\">\n",
        .{ rubric.capability_id, rubric.version, @tagName(rubric.autonomy_tier), rubric.pass_threshold },
    );
    try w.writeAll(
        "Mandatory rubric grading rules for independent review:\n" ++
            "1. Grade every hard gate (requirement and pitfall_veto) as met, not_met, or unknown using inspected host evidence only.\n" ++
            "2. HARD VETO: Any hard gate or pitfall_veto with verdict not_met or unknown MUST fail acceptance (return pending for actor repair or blocked for missing human/external input, never met), regardless of quality score.\n" ++
            "3. Compute weighted quality score = sum(met criterion weights) / sum(all criterion weights). If below pass_threshold, fail acceptance.\n" ++
            "4. For quality criteria with allow_unknown=true, mark unknown when evidence is absent; if treating unknown as unmet drops the weighted score below pass_threshold, do not accept (escalate as blocked or pending).\n" ++
            "5. If any approval_gate applies and lacks explicit human approval evidence, do not mark the contract autonomously fulfilled (return blocked explaining the required role approval).\n",
    );
    try w.print("Target outcome: {s}\n", .{rubric.outcome});

    if (rubric.hard_gates.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Hard gates to grade:\n");
        for (rubric.hard_gates) |gate| {
            const line = try alloc.print(
                "- id={s} kind={s} grader={s}: {s}\n",
                .{ gate.id, @tagName(gate.kind), @tagName(gate.grader), gate.statement },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.quality_criteria.len > 0 and out.writer.buffered().len < budget) {
        try w.print("Weighted quality criteria (threshold={d:.2}):\n", .{rubric.pass_threshold});
        for (rubric.quality_criteria) |criterion| {
            const line = try alloc.print(
                "- id={s} axis={s} weight={d} allow_unknown={s}: {s}\n",
                .{
                    criterion.id,
                    criterion.axis,
                    criterion.weight,
                    if (criterion.allow_unknown) "true" else "false",
                    criterion.statement,
                },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.approval_gates.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Required human approval gates:\n");
        for (rubric.approval_gates) |gate| {
            const line = try alloc.print(
                "- id={s} role={s} trigger={s}\n",
                .{ gate.id, gate.role, gate.trigger },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.deliverables.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Required deliverables:\n");
        for (rubric.deliverables) |deliverable| {
            const line = try alloc.print(
                "- kind={s} required={s}: {s}\n",
                .{ deliverable.kind, if (deliverable.required) "true" else "false", deliverable.description },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    if (rubric.required_inputs.len > 0 and out.writer.buffered().len < budget) {
        try w.writeAll("Required inputs:\n");
        for (rubric.required_inputs) |input| {
            const line = try alloc.print(
                "- key={s} required={s}: {s}\n",
                .{ input.key, if (input.required) "true" else "false", input.description },
            );
            defer alloc.free(line);
            if (!try appendBounded(alloc, &out, budget, line)) break;
        }
    }

    try w.writeAll(closing);
    return out.toOwnedSlice();
}

// --- Deterministic synthesis from an accepted task + playbook ---

fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    var i: usize = 0;
    while (i + needle.len <= haystack.len) : (i += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[i .. i + needle.len], needle)) return true;
    }
    return false;
}

fn sanitizeSingleLine(alloc: std.mem.Allocator, text: []const u8, max_len: usize) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    var pending_space = false;
    var wrote_any = false;
    for (text) |byte| {
        const is_ws = byte == ' ' or byte == '\t' or byte == '\r' or byte == '\n';
        if (is_ws) {
            if (wrote_any) pending_space = true;
            continue;
        }
        if (byte < 32 or byte == 127) continue;
        if (pending_space) {
            if (out.items.len + 1 > max_len) break;
            try out.append(alloc, ' ');
            pending_space = false;
        }
        if (out.items.len + 1 > max_len) break;
        try out.append(alloc, byte);
        wrote_any = true;
    }
    var end = out.items.len;
    while (end > 0 and (out.items[end - 1] == ' ' or (end < out.items.len and (out.items[end] & 0xC0) == 0x80))) {
        end -= 1;
    }
    while (end > 0 and !std.unicode.utf8ValidateSlice(out.items[0..end])) {
        end -= 1;
    }
    out.items.len = end;
    return out.toOwnedSlice(alloc);
}

fn stripLeadingWordIgnoreCase(text: []const u8, word: []const u8) ?[]const u8 {
    const trimmed = std.mem.trimStart(u8, text, " \t");
    if (trimmed.len < word.len) return null;
    if (!std.ascii.eqlIgnoreCase(trimmed[0..word.len], word)) return null;
    if (trimmed.len > word.len and std.ascii.isAlphanumeric(trimmed[word.len])) return null;
    return std.mem.trimStart(u8, trimmed[word.len..], " \t");
}

fn stripMetaPathClause(alloc: std.mem.Allocator, text: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    var i: usize = 0;
    while (i < text.len) {
        const rest = text[i..];
        const prep_len: usize = if (std.ascii.startsWithIgnoreCase(rest, "at skills/"))
            3
        else if (std.ascii.startsWithIgnoreCase(rest, "in skills/"))
            3
        else if (std.ascii.startsWithIgnoreCase(rest, "under skills/"))
            6
        else if (std.ascii.startsWithIgnoreCase(rest, "to skills/"))
            3
        else if (std.ascii.startsWithIgnoreCase(rest, "at `skills/"))
            3
        else if (std.ascii.startsWithIgnoreCase(rest, "in `skills/"))
            3
        else
            0;

        if (prep_len > 0 and (i == 0 or text[i - 1] == ' ' or text[i - 1] == '(')) {
            var j = i + prep_len;
            while (j < text.len and text[j] != ' ' and text[j] != ',' and text[j] != ';' and text[j] != ')') : (j += 1) {}
            if (j < text.len and (text[j] == ',' or text[j] == ';')) j += 1;
            while (j < text.len and text[j] == ' ') : (j += 1) {}
            i = j;
            continue;
        }
        try out.append(alloc, text[i]);
        i += 1;
    }
    return out.toOwnedSlice(alloc);
}

fn isMetaAuthoringText(text: []const u8) bool {
    const trimmed = std.mem.trimStart(u8, text, " \t\r\n");
    const verbs = [_][]const u8{ "author", "write", "create", "draft", "build", "develop", "document", "produce" };
    const artifacts = [_][]const u8{ "playbook", "skill", "sop", "runbook", "workflow", "guide", "checklist", "capability", "template" };
    for (verbs) |verb| {
        if (stripLeadingWordIgnoreCase(trimmed, verb)) |after_verb| {
            for (artifacts) |artifact| {
                if (containsIgnoreCase(after_verb, artifact)) return true;
            }
            if (containsIgnoreCase(after_verb, "skills/")) return true;
        }
    }
    return false;
}

fn extractFrontmatterDescription(playbook_markdown: []const u8) ?[]const u8 {
    const trimmed = std.mem.trimStart(u8, playbook_markdown, " \t\r\n");
    if (!std.mem.startsWith(u8, trimmed, "---")) return null;
    const after_open = trimmed[3..];
    const first_nl = std.mem.findScalar(u8, after_open, '\n') orelse return null;
    const body = after_open[first_nl + 1 ..];
    const close_pos = std.mem.find(u8, body, "\n---") orelse return null;
    const fm = body[0..close_pos];
    var lines = std.mem.splitScalar(u8, fm, '\n');
    while (lines.next()) |line| {
        const clean = std.mem.trim(u8, line, " \t\r");
        if (std.ascii.startsWithIgnoreCase(clean, "description:")) {
            var val = std.mem.trim(u8, clean["description:".len..], " \t");
            if (val.len >= 2 and ((val[0] == '"' and val[val.len - 1] == '"') or (val[0] == '\'' and val[val.len - 1] == '\''))) {
                val = val[1 .. val.len - 1];
            }
            if (val.len > 0) return val;
        }
    }
    return null;
}

fn startsWithOperationalVerb(text: []const u8) bool {
    const verbs = [_][]const u8{
        "execute",   "review",    "audit",     "evaluate", "verify",   "generate",
        "prepare",   "analyse",   "analyze",   "assess",   "conduct",  "triage",
        "deliver",   "process",   "reconcile", "compile",  "submit",   "inspect",
        "validate",  "resolve",   "advise",    "respond",  "classify", "extract",
        "summarize", "summarise", "draft",     "manage",   "monitor",  "perform",
    };
    for (verbs) |verb| {
        if (stripLeadingWordIgnoreCase(text, verb) != null) return true;
    }
    return false;
}

fn deriveOperationalOutcome(
    alloc: std.mem.Allocator,
    name: []const u8,
    objective: []const u8,
    playbook_markdown: []const u8,
) ![]u8 {
    // 1. Prefer a clean non-meta frontmatter description if the objective is meta-authoring.
    const obj_is_meta = isMetaAuthoringText(objective);
    if (obj_is_meta) {
        if (extractFrontmatterDescription(playbook_markdown)) |fm_desc| {
            if (!isMetaAuthoringText(fm_desc)) {
                const cleaned = try sanitizeSingleLine(alloc, fm_desc, max_outcome_bytes);
                if (cleaned.len > 0) return cleaned;
            }
        }
    }

    // 2. Transform objective directly if it is a meta-authoring prompt.
    var working = try sanitizeSingleLine(alloc, objective, max_outcome_bytes);
    if (obj_is_meta) {
        var cursor: []const u8 = working;
        const lead_verbs = [_][]const u8{ "author", "write", "create", "draft", "build", "develop", "document", "produce" };
        for (lead_verbs) |verb| {
            if (stripLeadingWordIgnoreCase(cursor, verb)) |rest| {
                cursor = rest;
                break;
            }
        }
        const modifiers = [_][]const u8{ "a", "an", "the", "repeatable", "reusable", "comprehensive", "detailed", "structured", "operational", "complete", "new" };
        var progressed = true;
        while (progressed) {
            progressed = false;
            for (modifiers) |mod| {
                if (stripLeadingWordIgnoreCase(cursor, mod)) |rest| {
                    cursor = rest;
                    progressed = true;
                    break;
                }
            }
        }

        const stripped_paths = try stripMetaPathClause(alloc, cursor);
        defer alloc.free(stripped_paths);
        cursor = std.mem.trim(u8, stripped_paths, " \t:,-");

        // Remove artifact noun phrase ("playbook", "skill", "workflow", etc.) and bridging preposition ("for", "to", "covering", "that").
        const artifacts = [_][]const u8{ "playbook", "skill", "sop", "runbook", "workflow", "guide", "checklist", "capability", "template" };
        var after_artifact: ?[]const u8 = null;
        for (artifacts) |artifact| {
            if (findWordIgnoreCase(cursor, artifact)) |span| {
                const before = std.mem.trim(u8, cursor[0..span.start], " \t:,-");
                const after = std.mem.trim(u8, cursor[span.end..], " \t:,-");
                if (after.len > 0) {
                    var tail = after;
                    for ([_][]const u8{ "for", "to", "covering", "that", "which", "on", "of" }) |bridge| {
                        if (stripLeadingWordIgnoreCase(tail, bridge)) |rest| {
                            tail = rest;
                            break;
                        }
                    }
                    if (before.len > 0 and !isGenericPrefix(before)) {
                        after_artifact = try alloc.print("{s} {s}", .{ before, tail });
                    } else {
                        after_artifact = try alloc.dupe(u8, tail);
                    }
                } else if (before.len > 0 and !isGenericPrefix(before)) {
                    after_artifact = try alloc.dupe(u8, before);
                }
                break;
            }
        }

        const candidate = if (after_artifact) |a| a else try alloc.dupe(u8, cursor);
        defer alloc.free(candidate);
        const clean_candidate = try sanitizeSingleLine(alloc, candidate, max_outcome_bytes);
        defer alloc.free(clean_candidate);

        alloc.free(working);
        if (clean_candidate.len > 0) {
            if (startsWithOperationalVerb(clean_candidate)) {
                var capped = try alloc.dupe(u8, clean_candidate);
                capped[0] = std.ascii.toUpper(capped[0]);
                return capped;
            }
            const prefixed = try alloc.print("Execute {s}", .{clean_candidate});
            defer alloc.free(prefixed);
            return try sanitizeSingleLine(alloc, prefixed, max_outcome_bytes);
        }
        working = try alloc.dupe(u8, "");
    }

    if (working.len > 0) return working;
    alloc.free(working);

    const fallback = if (name.len > 0)
        try alloc.print("Execute {s} according to its verified contract rubric.", .{name})
    else
        try alloc.dupe(u8, "Execute capability according to its verified contract rubric.");
    defer alloc.free(fallback);
    return try sanitizeSingleLine(alloc, fallback, max_outcome_bytes);
}

const WordSpan = struct { start: usize, end: usize };

fn findWordIgnoreCase(haystack: []const u8, word: []const u8) ?WordSpan {
    if (word.len == 0 or haystack.len < word.len) return null;
    var i: usize = 0;
    while (i + word.len <= haystack.len) : (i += 1) {
        if (!std.ascii.eqlIgnoreCase(haystack[i .. i + word.len], word)) continue;
        const left_ok = i == 0 or !std.ascii.isAlphanumeric(haystack[i - 1]);
        const right_ok = i + word.len == haystack.len or !std.ascii.isAlphanumeric(haystack[i + word.len]);
        if (left_ok and right_ok) return .{ .start = i, .end = i + word.len };
    }
    return null;
}

fn isGenericPrefix(text: []const u8) bool {
    const trimmed = std.mem.trim(u8, text, " \t");
    if (trimmed.len == 0) return true;
    for ([_][]const u8{ "this", "that", "our", "the", "a", "an", "new", "standard", "internal" }) |word| {
        if (std.ascii.eqlIgnoreCase(trimmed, word)) return true;
    }
    return false;
}

fn slugifyId(alloc: std.mem.Allocator, prefix: []const u8, text: []const u8, ordinal: usize) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    try out.appendSlice(alloc, prefix);
    var wrote_words: usize = 0;
    var in_word = false;
    for (text) |byte| {
        if (std.ascii.isAlphanumeric(byte)) {
            if (!in_word) {
                if (wrote_words >= 4) break;
                if (out.items.len > 0 and out.items[out.items.len - 1] != '_') {
                    try out.append(alloc, '_');
                }
                wrote_words += 1;
                in_word = true;
            }
            if (out.items.len < 48) {
                try out.append(alloc, std.ascii.toLower(byte));
            }
        } else {
            in_word = false;
        }
    }
    if (wrote_words == 0) {
        const suffix = try alloc.print("_{d}", .{ordinal});
        defer alloc.free(suffix);
        try out.appendSlice(alloc, suffix);
    }
    return out.toOwnedSlice(alloc);
}

fn makeUniqueId(alloc: std.mem.Allocator, seen: *std.ArrayList([]const u8), base: []const u8) ![]u8 {
    if (!containsSlice(seen.items, base)) {
        const copy = try alloc.dupe(u8, base);
        try seen.append(alloc, copy);
        return copy;
    }
    var n: usize = 2;
    while (true) : (n += 1) {
        const candidate = try alloc.print("{s}_{d}", .{ base, n });
        if (!containsSlice(seen.items, candidate)) {
            try seen.append(alloc, candidate);
            return candidate;
        }
        alloc.free(candidate);
    }
}

fn extractBulletText(line: []const u8) ?[]const u8 {
    var trimmed = std.mem.trim(u8, line, " \t\r");
    if (trimmed.len < 2) return null;

    if ((trimmed[0] == '-' or trimmed[0] == '*') and trimmed[1] == ' ') {
        trimmed = std.mem.trimStart(u8, trimmed[2..], " \t");
    } else if (std.ascii.isDigit(trimmed[0])) {
        var i: usize = 0;
        while (i < trimmed.len and std.ascii.isDigit(trimmed[i])) : (i += 1) {}
        if (i < trimmed.len and (trimmed[i] == '.' or trimmed[i] == ')') and i + 1 < trimmed.len and trimmed[i + 1] == ' ') {
            trimmed = std.mem.trimStart(u8, trimmed[i + 2 ..], " \t");
        } else return null;
    } else return null;

    // Strip markdown checkbox prefix `[ ] ` or `[x] `.
    if (trimmed.len >= 4 and trimmed[0] == '[' and (trimmed[1] == ' ' or trimmed[1] == 'x' or trimmed[1] == 'X') and trimmed[2] == ']' and trimmed[3] == ' ') {
        trimmed = std.mem.trimStart(u8, trimmed[4..], " \t");
    }
    // Strip leading backtick-quoted ID prefix like `` `audit_rules`: ``.
    if (trimmed.len > 3 and trimmed[0] == '`') {
        if (std.mem.findScalarPos(u8, trimmed, 1, '`')) |close_tick| {
            const after = std.mem.trimStart(u8, trimmed[close_tick + 1 ..], " \t");
            if (after.len > 1 and after[0] == ':') {
                trimmed = std.mem.trimStart(u8, after[1..], " \t");
            }
        }
    }
    // Strip bold markdown prefix `**Label:** `.
    if (std.mem.startsWith(u8, trimmed, "**")) {
        if (std.mem.findPos(u8, trimmed, 2, "**")) |close_bold| {
            const inner = std.mem.trim(u8, trimmed[2..close_bold], " \t:");
            const after = std.mem.trimStart(u8, trimmed[close_bold + 2 ..], " \t:-");
            if (after.len > 0 and inner.len > 0) {
                return trimmed;
            }
        }
    }
    return if (trimmed.len > 0) trimmed else null;
}

fn stripMarkdownFormatting(alloc: std.mem.Allocator, raw: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    var i: usize = 0;
    while (i < raw.len) {
        if (i + 1 < raw.len and raw[i] == '*' and raw[i + 1] == '*') {
            i += 2;
            continue;
        }
        if (raw[i] == '`') {
            i += 1;
            continue;
        }
        try out.append(alloc, raw[i]);
        i += 1;
    }
    return sanitizeSingleLine(alloc, out.items, max_statement_bytes);
}

fn isPitfallStatement(text: []const u8) bool {
    const markers = [_][]const u8{
        "never ",
        "must not ",
        "do not ",
        "don't ",
        "pitfall",
        "forbid",
        "prohibit",
        "no fabricated",
        "avoid fabricating",
        "hallucinat",
        "veto",
    };
    for (markers) |marker| {
        if (containsIgnoreCase(text, marker)) return true;
    }
    return false;
}

fn isApprovalStatement(text: []const u8) bool {
    const markers = [_][]const u8{
        "partner sign-off",
        "partner signoff",
        "partner approval",
        "partner review",
        "human approval",
        "human sign-off",
        "human signoff",
        "human review",
        "solicitor approval",
        "solicitor sign-off",
        "supervising solicitor",
        "counsel approval",
        "counsel sign-off",
        "manager approval",
        "manager sign-off",
        "director approval",
        "client approval",
        "client sign-off",
        "mandatory sign-off",
        "mandatory approval",
        "requires approval",
        "require approval",
        "escalate to",
        "sign-off before",
        "signoff before",
    };
    for (markers) |marker| {
        if (containsIgnoreCase(text, marker)) return true;
    }
    return false;
}

fn inferApprovalRole(text: []const u8) []const u8 {
    if (containsIgnoreCase(text, "supervising solicitor")) return "supervising_solicitor";
    if (containsIgnoreCase(text, "partner")) return "partner";
    if (containsIgnoreCase(text, "solicitor") or containsIgnoreCase(text, "counsel") or containsIgnoreCase(text, "legal")) return "legal_counsel";
    if (containsIgnoreCase(text, "compliance") or containsIgnoreCase(text, "dpo")) return "compliance_officer";
    if (containsIgnoreCase(text, "director")) return "director";
    if (containsIgnoreCase(text, "manager")) return "manager";
    if (containsIgnoreCase(text, "client")) return "client";
    return "human_reviewer";
}

fn inferGrader(text: []const u8, has_shell_tool: bool) GraderKind {
    if (isApprovalStatement(text)) return .human_approval;
    const det_markers = [_][]const u8{
        "json",
        "schema",
        "exit code",
        "test",
        "checksum",
        "sha-256",
        "sha256",
        "regex",
        "format",
        "file exists",
        "saved at",
        "csv",
        "pdf",
        "word count",
        "page count",
        "line item",
        "sum",
        "total",
        "tax id",
    };
    for (det_markers) |marker| {
        if (containsIgnoreCase(text, marker)) return .deterministic;
    }
    _ = has_shell_tool;
    return .evidence_judge;
}

fn inferQualityAxis(heading: []const u8, statement: []const u8) []const u8 {
    if (containsIgnoreCase(statement, "citation") or containsIgnoreCase(statement, "source") or containsIgnoreCase(statement, "evidence") or containsIgnoreCase(statement, "statute")) return "grounding";
    if (containsIgnoreCase(statement, "risk") or containsIgnoreCase(statement, "compliance") or containsIgnoreCase(statement, "liability")) return "risk_analysis";
    if (containsIgnoreCase(statement, "tone") or containsIgnoreCase(statement, "clarity") or containsIgnoreCase(statement, "concise") or containsIgnoreCase(statement, "structure")) return "clarity";
    if (containsIgnoreCase(heading, "accuracy") or containsIgnoreCase(statement, "accurate") or containsIgnoreCase(statement, "exact")) return "accuracy";
    if (containsIgnoreCase(heading, "complete") or containsIgnoreCase(statement, "complete") or containsIgnoreCase(statement, "cover")) return "completeness";
    return "quality";
}

fn inferAllowUnknown(statement: []const u8) bool {
    const markers = [_][]const u8{
        "if applicable",
        "where applicable",
        "if available",
        "where available",
        "when provided",
        "if provided",
        "optional",
        "unknown",
        "uncertain",
    };
    for (markers) |marker| {
        if (containsIgnoreCase(statement, marker)) return true;
    }
    return false;
}

const SectionKind = enum {
    none,
    inputs,
    hard_gates,
    pitfalls,
    quality,
    approvals,
    deliverables,
    sources,
    provenance,
};

fn classifyHeading(heading: []const u8) SectionKind {
    if (containsIgnoreCase(heading, "provenance")) return .provenance;
    if (containsIgnoreCase(heading, "approval") or containsIgnoreCase(heading, "sign-off") or containsIgnoreCase(heading, "signoff") or containsIgnoreCase(heading, "escalation") or containsIgnoreCase(heading, "partner review") or containsIgnoreCase(heading, "human review")) return .approvals;
    if (containsIgnoreCase(heading, "pitfall") or containsIgnoreCase(heading, "veto") or containsIgnoreCase(heading, "prohibit") or containsIgnoreCase(heading, "red flag") or containsIgnoreCase(heading, "anti-pattern") or containsIgnoreCase(heading, "must not") or containsIgnoreCase(heading, "do not")) return .pitfalls;
    if (containsIgnoreCase(heading, "quality") or containsIgnoreCase(heading, "scoring") or containsIgnoreCase(heading, "rubric") or containsIgnoreCase(heading, "style") or containsIgnoreCase(heading, "best practice") or containsIgnoreCase(heading, "criteria")) {
        if (containsIgnoreCase(heading, "verification criteria")) return .hard_gates;
        return .quality;
    }
    if (containsIgnoreCase(heading, "verification") or containsIgnoreCase(heading, "checklist") or containsIgnoreCase(heading, "hard gate") or containsIgnoreCase(heading, "obligation") or containsIgnoreCase(heading, "mandatory") or containsIgnoreCase(heading, "non-negotiable")) return .hard_gates;
    if (containsIgnoreCase(heading, "input") or containsIgnoreCase(heading, "prerequisite") or containsIgnoreCase(heading, "intake")) return .inputs;
    if (containsIgnoreCase(heading, "deliverable") or containsIgnoreCase(heading, "output") or containsIgnoreCase(heading, "artifact")) return .deliverables;
    if (containsIgnoreCase(heading, "reference") or containsIgnoreCase(heading, "authoritative") or containsIgnoreCase(heading, "source") or containsIgnoreCase(heading, "authority") or containsIgnoreCase(heading, "citation")) {
        if (containsIgnoreCase(heading, "referenced skills")) return .none;
        return .sources;
    }
    return .none;
}

/// Deterministically synthesize a valid `omos.contract-rubric/v1` from an
/// accepted task and its portable playbook markdown:
/// - Converts meta-authoring objectives ("Author ... playbook at skills/...")
///   into clean single-line operational outcomes.
/// - Extracts verification checklist items into `hard_gates` and `quality_criteria`.
/// - Extracts pitfalls/vetoes into `hard_gates` with `kind = .pitfall_veto`.
/// - Extracts mandatory human/partner sign-off items into `approval_gates`.
/// - Sets `autonomy_tier = if (approval_gates.len > 0) .online_gated else .autonomous`.
pub fn synthesizeFromTask(
    alloc: std.mem.Allocator,
    capability_id: []const u8,
    name: []const u8,
    objective: []const u8,
    playbook_markdown: []const u8,
    required_tools: []const []const u8,
) !Rubric {
    if (!isValidOmniformId(capability_id)) return error.InvalidCapabilityId;

    var has_shell_tool = false;
    for (required_tools) |tool| {
        if (std.mem.eql(u8, tool, "shell") or containsIgnoreCase(tool, "shell")) {
            has_shell_tool = true;
            break;
        }
    }

    const outcome = try deriveOperationalOutcome(alloc, name, objective, playbook_markdown);

    var required_inputs: std.ArrayList(RequiredInput) = .empty;
    var hard_gates: std.ArrayList(HardGate) = .empty;
    var quality_criteria: std.ArrayList(QualityCriterion) = .empty;
    var approval_gates: std.ArrayList(ApprovalGate) = .empty;
    var deliverables: std.ArrayList(Deliverable) = .empty;
    var sources: std.ArrayList([]const u8) = .empty;

    var seen_input_keys: std.ArrayList([]const u8) = .empty;
    var seen_gate_ids: std.ArrayList([]const u8) = .empty;
    var seen_crit_ids: std.ArrayList([]const u8) = .empty;
    var seen_approval_ids: std.ArrayList([]const u8) = .empty;

    // Skip optional YAML frontmatter before scanning markdown sections.
    var body = playbook_markdown;
    const trimmed_md = std.mem.trimStart(u8, playbook_markdown, " \t\r\n");
    if (std.mem.startsWith(u8, trimmed_md, "---")) {
        if (std.mem.findScalarPos(u8, trimmed_md, 3, '\n')) |first_nl| {
            if (std.mem.findPos(u8, trimmed_md, first_nl + 1, "\n---")) |close_pos| {
                const after_close = close_pos + 4;
                body = if (after_close < trimmed_md.len) trimmed_md[after_close..] else "";
            }
        }
    }

    var current_section: SectionKind = .none;
    var current_heading: []const u8 = "";

    var lines = std.mem.splitScalar(u8, body, '\n');
    while (lines.next()) |raw_line| {
        const line = std.mem.trim(u8, raw_line, " \t\r");
        if (line.len == 0) continue;

        if (line[0] == '#') {
            const heading_text = std.mem.trim(u8, std.mem.trimStart(u8, line, "#"), " \t");
            current_heading = heading_text;
            current_section = classifyHeading(heading_text);
            continue;
        }

        if (current_section == .provenance) continue;

        const bullet_raw = extractBulletText(line) orelse continue;
        const clean = try stripMarkdownFormatting(alloc, bullet_raw);
        if (clean.len == 0) continue;

        // Mandatory human/partner sign-off detection across sections.
        if (current_section == .approvals or isApprovalStatement(clean)) {
            if (approval_gates.items.len < 8) {
                const raw_id = try slugifyId(alloc, "approval", clean, approval_gates.items.len + 1);
                const id = try makeUniqueId(alloc, &seen_approval_ids, raw_id);
                try approval_gates.append(alloc, .{
                    .id = id,
                    .role = inferApprovalRole(clean),
                    .trigger = clean,
                });
            }
            // If explicitly inside approvals section, do not duplicate as a regular gate.
            if (current_section == .approvals) continue;
        }

        switch (current_section) {
            .inputs => {
                if (required_inputs.items.len < 16) {
                    const key_src = if (std.mem.findScalar(u8, clean, ':')) |colon| clean[0..colon] else clean;
                    const desc_src = if (std.mem.findScalar(u8, clean, ':')) |colon| std.mem.trim(u8, clean[colon + 1 ..], " \t") else clean;
                    const raw_key = try slugifyId(alloc, "input", key_src, required_inputs.items.len + 1);
                    const key = try makeUniqueId(alloc, &seen_input_keys, raw_key);
                    const is_optional = containsIgnoreCase(clean, "(optional)") or containsIgnoreCase(clean, "optional:");
                    try required_inputs.append(alloc, .{
                        .key = key,
                        .required = !is_optional,
                        .description = if (desc_src.len > 0) desc_src else clean,
                    });
                }
            },
            .pitfalls => {
                if (hard_gates.items.len < 16) {
                    const raw_id = try slugifyId(alloc, "veto", clean, hard_gates.items.len + 1);
                    const id = try makeUniqueId(alloc, &seen_gate_ids, raw_id);
                    try hard_gates.append(alloc, .{
                        .id = id,
                        .kind = .pitfall_veto,
                        .grader = inferGrader(clean, has_shell_tool),
                        .statement = clean,
                    });
                }
            },
            .hard_gates => {
                if (isPitfallStatement(clean)) {
                    if (hard_gates.items.len < 16) {
                        const raw_id = try slugifyId(alloc, "veto", clean, hard_gates.items.len + 1);
                        const id = try makeUniqueId(alloc, &seen_gate_ids, raw_id);
                        try hard_gates.append(alloc, .{
                            .id = id,
                            .kind = .pitfall_veto,
                            .grader = inferGrader(clean, has_shell_tool),
                            .statement = clean,
                        });
                    }
                } else if (hard_gates.items.len < 8) {
                    const raw_id = try slugifyId(alloc, "gate", clean, hard_gates.items.len + 1);
                    const id = try makeUniqueId(alloc, &seen_gate_ids, raw_id);
                    try hard_gates.append(alloc, .{
                        .id = id,
                        .kind = .requirement,
                        .grader = inferGrader(clean, has_shell_tool),
                        .statement = clean,
                    });
                } else if (quality_criteria.items.len < 12) {
                    const raw_id = try slugifyId(alloc, "crit", clean, quality_criteria.items.len + 1);
                    const id = try makeUniqueId(alloc, &seen_crit_ids, raw_id);
                    try quality_criteria.append(alloc, .{
                        .id = id,
                        .axis = inferQualityAxis(current_heading, clean),
                        .weight = 5,
                        .allow_unknown = inferAllowUnknown(clean),
                        .statement = clean,
                    });
                }
            },
            .quality => {
                if (quality_criteria.items.len < 16) {
                    const raw_id = try slugifyId(alloc, "crit", clean, quality_criteria.items.len + 1);
                    const id = try makeUniqueId(alloc, &seen_crit_ids, raw_id);
                    const weight: u8 = if (containsIgnoreCase(clean, "critical") or containsIgnoreCase(clean, "accuracy") or containsIgnoreCase(clean, "exact"))
                        8
                    else if (containsIgnoreCase(clean, "minor") or containsIgnoreCase(clean, "style"))
                        3
                    else
                        5;
                    try quality_criteria.append(alloc, .{
                        .id = id,
                        .axis = inferQualityAxis(current_heading, clean),
                        .weight = weight,
                        .allow_unknown = inferAllowUnknown(clean),
                        .statement = clean,
                    });
                }
            },
            .deliverables => {
                if (deliverables.items.len < 12) {
                    const kind: []const u8 = if (containsIgnoreCase(clean, "json"))
                        "json_report"
                    else if (containsIgnoreCase(clean, "csv") or containsIgnoreCase(clean, "spreadsheet") or containsIgnoreCase(clean, "table"))
                        "structured_table"
                    else if (containsIgnoreCase(clean, "pdf"))
                        "pdf_document"
                    else if (containsIgnoreCase(clean, "memo") or containsIgnoreCase(clean, "letter") or containsIgnoreCase(clean, "draft"))
                        "document"
                    else if (containsIgnoreCase(clean, "checklist"))
                        "checklist"
                    else
                        "report";
                    try deliverables.append(alloc, .{
                        .kind = kind,
                        .required = !containsIgnoreCase(clean, "(optional)"),
                        .description = clean,
                    });
                }
            },
            .sources => {
                if (sources.items.len < 16) {
                    try sources.append(alloc, clean);
                }
            },
            .approvals, .none, .provenance => {},
        }
    }

    // Ensure every synthesized rubric has at least one hard gate, one quality
    // criterion, and one deliverable so review grading is always well-formed.
    if (hard_gates.items.len == 0) {
        try hard_gates.append(alloc, .{
            .id = "outcome_verified",
            .kind = .requirement,
            .grader = if (has_shell_tool) .deterministic else .evidence_judge,
            .statement = "Verify that the requested operational outcome is completed with host-recorded evidence.",
        });
    }
    if (quality_criteria.items.len == 0) {
        try quality_criteria.append(alloc, .{
            .id = "evidence_grounded_quality",
            .axis = "accuracy",
            .weight = 5,
            .allow_unknown = false,
            .statement = "Output is accurate, complete, well-structured, and strictly grounded in inspected evidence.",
        });
    }
    if (deliverables.items.len == 0) {
        try deliverables.append(alloc, .{
            .kind = "report",
            .required = true,
            .description = "Verified operational deliverable fulfilling the requested outcome.",
        });
    }

    const autonomy_tier: AutonomyTier = if (approval_gates.items.len > 0) .online_gated else .autonomous;
    const reference_guidance: ?ReferenceGuidance = if (sources.items.len > 0)
        .{ .authoritative_sources = sources.items }
    else
        null;

    const rubric: Rubric = .{
        .version = schema_version,
        .capability_id = capability_id,
        .outcome = outcome,
        .autonomy_tier = autonomy_tier,
        .pass_threshold = default_pass_threshold,
        .required_inputs = required_inputs.items,
        .hard_gates = hard_gates.items,
        .quality_criteria = quality_criteria.items,
        .approval_gates = approval_gates.items,
        .deliverables = deliverables.items,
        .reference_guidance = reference_guidance,
    };
    try validate(rubric);
    return rubric;
}

// --- Unit Tests ---

test "contract_rubric encode/decode/validate round-trips valid rubrics and rejects invalid fields" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const valid: Rubric = .{
        .capability_id = "vendor_contract_review",
        .outcome = "Review supplier agreements and produce a risk-graded redline memorandum.",
        .autonomy_tier = .online_gated,
        .pass_threshold = 0.85,
        .required_inputs = &.{
            .{ .key = "agreement_text", .required = true, .description = "Full supplier contract text." },
        },
        .hard_gates = &.{
            .{ .id = "cap_checked", .kind = .requirement, .grader = .evidence_judge, .statement = "Verify liability cap and exclusions." },
            .{ .id = "no_fabricated_clauses", .kind = .pitfall_veto, .grader = .evidence_judge, .statement = "Never cite clauses absent from the agreement." },
        },
        .quality_criteria = &.{
            .{ .id = "clause_precision", .axis = "accuracy", .weight = 8, .allow_unknown = false, .statement = "Cite exact clause numbers." },
            .{ .id = "commercial_alternatives", .axis = "clarity", .weight = 4, .allow_unknown = true, .statement = "Propose market fallback wording where applicable." },
        },
        .approval_gates = &.{
            .{ .id = "partner_signoff", .role = "partner", .trigger = "Mandatory partner sign-off before external release." },
        },
        .deliverables = &.{
            .{ .kind = "document", .required = true, .description = "Risk-graded redline memorandum." },
        },
        .reference_guidance = .{
            .optional_playbook_path = "skills/vendor-contract-review/SKILL.md",
            .authoritative_sources = &.{"Standard Commercial Contracting Guidance"},
        },
    };

    const encoded = try encode(alloc, valid);
    const decoded = try decode(alloc, encoded);
    try std.testing.expectEqualStrings(schema_version, decoded.version);
    try std.testing.expectEqualStrings("vendor_contract_review", decoded.capability_id);
    try std.testing.expectEqual(AutonomyTier.online_gated, decoded.autonomy_tier);
    try std.testing.expectEqual(@as(usize, 2), decoded.hard_gates.len);
    try std.testing.expectEqual(@as(usize, 2), decoded.quality_criteria.len);
    try std.testing.expectEqual(@as(usize, 1), decoded.approval_gates.len);

    const summary = computeSummary(decoded);
    try std.testing.expectEqual(@as(usize, 2), summary.hard_gates);
    try std.testing.expectEqual(@as(usize, 2), summary.quality_criteria);
    try std.testing.expectEqual(@as(usize, 1), summary.approval_gates);
    try std.testing.expectEqual(@as(f64, 0.85), summary.pass_threshold);

    // Reject empty or multi-line outcome.
    var bad_outcome = valid;
    bad_outcome.outcome = "";
    try std.testing.expectError(error.InvalidRubricOutcome, validate(bad_outcome));
    bad_outcome.outcome = "First line\nSecond line";
    try std.testing.expectError(error.InvalidRubricOutcome, validate(bad_outcome));

    // Reject out-of-range thresholds.
    var bad_thresh = valid;
    bad_thresh.pass_threshold = 0.49;
    try std.testing.expectError(error.InvalidRubricThreshold, validate(bad_thresh));
    bad_thresh.pass_threshold = 1.01;
    try std.testing.expectError(error.InvalidRubricThreshold, validate(bad_thresh));

    // Reject invalid quality criterion weights (0 or > 10).
    var bad_weight = valid;
    bad_weight.quality_criteria = &.{.{ .id = "zero_w", .axis = "accuracy", .weight = 0, .statement = "Bad weight." }};
    try std.testing.expectError(error.InvalidRubricWeight, validate(bad_weight));
    bad_weight.quality_criteria = &.{.{ .id = "high_w", .axis = "accuracy", .weight = 11, .statement = "Bad weight." }};
    try std.testing.expectError(error.InvalidRubricWeight, validate(bad_weight));

    // Reject invalid capability_id and version.
    var bad_id = valid;
    bad_id.capability_id = "Bad-Cap-Id";
    try std.testing.expectError(error.InvalidCapabilityId, validate(bad_id));

    var bad_ver = valid;
    bad_ver.version = "omos.contract-rubric/v99";
    try std.testing.expectError(error.InvalidRubricVersion, validate(bad_ver));
}

test "contract_rubric evaluate enforces hard-gate veto, pitfall veto, weighted score, allow_unknown escalation, and approval gates" {
    const rubric: Rubric = .{
        .capability_id = "compliance_audit",
        .outcome = "Audit regulatory controls and flag material gaps.",
        .autonomy_tier = .online_gated,
        .pass_threshold = 0.80,
        .hard_gates = &.{
            .{ .id = "controls_checked", .kind = .requirement, .grader = .evidence_judge, .statement = "Inspect every control." },
            .{ .id = "no_invented_dates", .kind = .pitfall_veto, .grader = .evidence_judge, .statement = "Never fabricate audit dates." },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .axis = "grounding", .weight = 7, .allow_unknown = false, .statement = "Cite exact control IDs." },
            .{ .id = "remediation_plan", .axis = "clarity", .weight = 3, .allow_unknown = true, .statement = "Include remediation owners where available." },
        },
        .approval_gates = &.{
            .{ .id = "officer_signoff", .role = "compliance_officer", .trigger = "Required before external dispatch." },
        },
    };

    // 1. All gates met, 100% quality, human approved -> PASS.
    const all_pass = evaluate(rubric, .{
        .hard_gates = &.{
            .{ .id = "controls_checked", .verdict = .met },
            .{ .id = "no_invented_dates", .verdict = .met },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .verdict = .met },
            .{ .id = "remediation_plan", .verdict = .met },
        },
        .approval_gates = &.{
            .{ .id = "officer_signoff", .approved = true, .approver = "officer_1" },
        },
    });
    try std.testing.expect(all_pass.passed);
    try std.testing.expect(!all_pass.hard_gate_failed);
    try std.testing.expect(!all_pass.pitfall_vetoed);
    try std.testing.expectEqual(@as(f64, 1.0), all_pass.quality_score);
    try std.testing.expect(!all_pass.has_unknown);
    try std.testing.expect(!all_pass.escalate_unknown);
    try std.testing.expect(!all_pass.requires_human_approval);

    // 2. Hard-gate requirement failure overrides 100% quality score!
    const req_veto = evaluate(rubric, .{
        .hard_gates = &.{
            .{ .id = "controls_checked", .verdict = .not_met },
            .{ .id = "no_invented_dates", .verdict = .met },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .verdict = .met },
            .{ .id = "remediation_plan", .verdict = .met },
        },
        .approval_gates = &.{
            .{ .id = "officer_signoff", .approved = true },
        },
    });
    try std.testing.expect(!req_veto.passed);
    try std.testing.expect(req_veto.hard_gate_failed);
    try std.testing.expect(!req_veto.pitfall_vetoed);
    try std.testing.expectEqual(@as(f64, 1.0), req_veto.quality_score);

    // 3. Pitfall veto (even `.unknown`) fails completion regardless of 100% quality score!
    const pitfall_veto = evaluate(rubric, .{
        .hard_gates = &.{
            .{ .id = "controls_checked", .verdict = .met },
            .{ .id = "no_invented_dates", .verdict = .unknown },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .verdict = .met },
            .{ .id = "remediation_plan", .verdict = .met },
        },
        .approval_gates = &.{
            .{ .id = "officer_signoff", .approved = true },
        },
    });
    try std.testing.expect(!pitfall_veto.passed);
    try std.testing.expect(pitfall_veto.hard_gate_failed);
    try std.testing.expect(pitfall_veto.pitfall_vetoed);
    try std.testing.expect(pitfall_veto.has_unknown);

    // 4. allow_unknown criterion unknown drops weighted score 7/10 = 0.70 < 0.80 -> escalate_unknown = true, passed = false!
    const unknown_escalate = evaluate(rubric, .{
        .hard_gates = &.{
            .{ .id = "controls_checked", .verdict = .met },
            .{ .id = "no_invented_dates", .verdict = .met },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .verdict = .met },
            .{ .id = "remediation_plan", .verdict = .unknown },
        },
        .approval_gates = &.{
            .{ .id = "officer_signoff", .approved = true },
        },
    });
    try std.testing.expect(!unknown_escalate.passed);
    try std.testing.expect(!unknown_escalate.hard_gate_failed);
    try std.testing.expect(unknown_escalate.has_unknown);
    try std.testing.expect(unknown_escalate.escalate_unknown);
    try std.testing.expectApproxEqAbs(@as(f64, 0.70), unknown_escalate.quality_score, 1e-9);

    // 5. Approval gate missing human approval -> requires_human_approval = true, passed = false.
    const needs_approval = evaluate(rubric, .{
        .hard_gates = &.{
            .{ .id = "controls_checked", .verdict = .met },
            .{ .id = "no_invented_dates", .verdict = .met },
        },
        .quality_criteria = &.{
            .{ .id = "exact_refs", .verdict = .met },
            .{ .id = "remediation_plan", .verdict = .met },
        },
        .approval_gates = &.{},
    });
    try std.testing.expect(!needs_approval.passed);
    try std.testing.expect(needs_approval.requires_human_approval);
    try std.testing.expectEqual(@as(usize, 1), needs_approval.unapproved_gates);
}

test "contract_rubric synthesizeFromTask converts meta-authoring objective and extracts gates, criteria, and approval gates" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const playbook =
        \\---
        \\name: commercial-review
        \\description: Author a commercial review playbook at skills/commercial-review/SKILL.md
        \\---
        \\
        \\# Commercial Review
        \\
        \\## Required Inputs
        \\- Agreement draft: Full supplier agreement text
        \\- Risk appetite (optional): Internal threshold table
        \\
        \\## Verification Checklist
        \\- [ ] Verify liability cap and indirect loss exclusions match policy
        \\- [ ] Check JSON summary output matches required schema
        \\- [ ] Never fabricate clause numbers or statutory citations
        \\
        \\## Quality Criteria
        \\- Cite exact clause numbers and section titles with high accuracy
        \\- Suggest commercial fallback drafting where applicable
        \\
        \\## Mandatory Partner Sign-Off
        \\- Partner sign-off required before sending redlines to external counterparties
        \\
        \\## Deliverables
        \\- Risk-graded redline memorandum document
        \\
        \\## Authoritative Sources
        \\- Standard Commercial Contracting Guidelines 2026
    ;

    const rubric = try synthesizeFromTask(
        alloc,
        "commercial_review",
        "Commercial Review",
        "Author a repeatable commercial contract review playbook at skills/commercial-review/SKILL.md for reviewing supplier agreements and flagging liability risks",
        playbook,
        &.{ "read_file", "write_file" },
    );

    try validate(rubric);
    try std.testing.expectEqualStrings("commercial_review", rubric.capability_id);
    try std.testing.expect(std.mem.find(u8, rubric.outcome, "Author") == null);
    try std.testing.expect(std.mem.find(u8, rubric.outcome, "skills/") == null);
    try std.testing.expect(std.mem.find(u8, rubric.outcome, "playbook") == null);
    try std.testing.expect(std.mem.find(u8, rubric.outcome, "supplier agreements") != null);
    try std.testing.expectEqual(AutonomyTier.online_gated, rubric.autonomy_tier);
    try std.testing.expectEqual(@as(usize, 2), rubric.required_inputs.len);
    try std.testing.expect(rubric.required_inputs[0].required);
    try std.testing.expect(!rubric.required_inputs[1].required);
    try std.testing.expect(rubric.hard_gates.len >= 3);
    var saw_pitfall = false;
    var saw_deterministic = false;
    for (rubric.hard_gates) |gate| {
        if (gate.kind == .pitfall_veto) saw_pitfall = true;
        if (gate.grader == .deterministic) saw_deterministic = true;
    }
    try std.testing.expect(saw_pitfall);
    try std.testing.expect(saw_deterministic);
    try std.testing.expectEqual(@as(usize, 2), rubric.quality_criteria.len);
    try std.testing.expect(!rubric.quality_criteria[0].allow_unknown);
    try std.testing.expect(rubric.quality_criteria[1].allow_unknown);
    try std.testing.expectEqual(@as(usize, 1), rubric.approval_gates.len);
    try std.testing.expectEqualStrings("partner", rubric.approval_gates[0].role);
    try std.testing.expectEqual(@as(usize, 1), rubric.deliverables.len);
    try std.testing.expect(rubric.reference_guidance != null);
    try std.testing.expectEqual(@as(usize, 1), rubric.reference_guidance.?.authoritative_sources.len);

    // Formatting helpers produce concise bounded blocks.
    const guidance = try formatGuidance(alloc, rubric);
    try std.testing.expect(guidance.len > 0 and guidance.len <= max_guidance_bytes);
    try std.testing.expect(std.mem.find(u8, guidance, "PITFALL_VETO") != null);
    try std.testing.expect(std.mem.find(u8, guidance, "partner") != null);

    const review_section = try formatReviewPromptSection(alloc, rubric);
    try std.testing.expect(review_section.len > 0 and review_section.len <= max_review_prompt_bytes);
    try std.testing.expect(std.mem.find(u8, review_section, "HARD VETO") != null);
    try std.testing.expect(std.mem.find(u8, review_section, "pitfall_veto") != null);
    try std.testing.expect(std.mem.find(u8, review_section, "allow_unknown=true") != null);
}

test "contract_rubric synthesizeFromTask defaults to autonomous when no approval gates exist" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const rubric = try synthesizeFromTask(
        alloc,
        "invoice_audit",
        "Invoice Audit",
        "Audit vendor invoices against purchase orders and report discrepancies",
        "## Verification Checklist\n- Confirm invoice total matches sum of line items\n",
        &.{"read_file"},
    );
    try validate(rubric);
    try std.testing.expectEqual(AutonomyTier.autonomous, rubric.autonomy_tier);
    try std.testing.expectEqual(@as(usize, 0), rubric.approval_gates.len);
    try std.testing.expectEqualStrings("Audit vendor invoices against purchase orders and report discrepancies", rubric.outcome);
}
