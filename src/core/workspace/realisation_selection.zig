//! Parent capability and preferred realisation selection ranked by relevance,
//! precedent, evidence, and recency. The parent coordinator resolves the
//! affected capability and realisation path before dispatching a background
//! worker so the worker starts with its bound skills, tools, and execution
//! guidance already prepared.
const std = @import("std");
const model = @import("definition.zig");
const workspace = @import("fossil_workspace.zig");
const request_plan = @import("request_plan.zig");
const classification = @import("classification.zig");
const skill_contract = @import("../skills/skill_contract.zig");
const skill_invocation = @import("../skills/skill_invocation.zig");
const lexical_relevance = @import("../shared/lexical_relevance.zig");
const io = @import("../shared/io.zig");

const Allocator = std.mem.Allocator;
const Value = std.json.Value;

pub const Ranking = struct {
    relevance: f64,
    precedent: f64,
    evidence: f64,
    recency: f64,
    score: f64,
};

/// Typed execution binding and formatted guidance emitted by realisation
/// selection. Carries canonical runtime tool names and portable skill names
/// alongside the rendered `<omos_realisation_assignment>` text. Pre-binding
/// these fields never grants or bypasses tool permissions.
pub const ExecutionGuidance = struct {
    capability: []const u8 = "",
    realisation_id: []const u8 = "",
    required_tools: []const []const u8 = &.{},
    skill_bindings: []const []const u8 = &.{},
    resolved_skills: []const skill_invocation.ExplicitBinding = &.{},
    text: []const u8 = "",
};

pub const Assignment = struct {
    capability: []const u8,
    realisation: []const u8,
    ranking: Ranking,
    required_tools: []const []const u8 = &.{},
    declared_skills: []const []const u8 = &.{},
    skill_bindings: []const skill_invocation.ExplicitBinding = &.{},
    guidance: []const u8 = "",
    execution_guidance: ExecutionGuidance = .{},

    /// Collect deduplicated portable skill names from explicit bindings and
    /// declared realisation skills for persisting on a work contract.
    /// Caller owns the returned slice and strings.
    pub fn persistedSkillBindings(self: Assignment, alloc: Allocator) ![]const []const u8 {
        return collectPortableSkillNames(alloc, self.skill_bindings, self.declared_skills);
    }
};

const PrecedentStats = struct {
    total_accepted: usize = 0,
    capability_accepted: usize = 0,
    realisation_accepted: usize = 0,
    latest_accepted_ms: i64 = 0,
    has_verified_implementation: bool = false,
};

/// Classify whether a work prompt requests software changes (`coding_task`) or
/// operational, browser, research, and document delivery (`general_task`).
pub fn classifyDeliverable(prompt: []const u8) ?request_plan.Capability {
    const clean = @import("request_routing.zig").userRequestText(prompt);
    const trimmed = std.mem.trim(u8, clean, " \t\r\n");
    if (trimmed.len == 0) return null;

    const has_browser_signal = containsAnyIgnoreCase(trimmed, &.{
        "browseros",
        "browseros-neo",
        "browser neo",
        "use the browser",
        "in the browser",
        "http://",
        "https://",
        "linkedin",
        "web summit",
        "totaljobs",
        "bailii",
    });

    const is_job_analogy = containsAnyIgnoreCase(trimmed, &.{
        "similar to job application",
        "like job application",
        "grant application",
        "grant aplication",
    });

    const has_job_signal = !is_job_analogy and containsAnyIgnoreCase(trimmed, &.{
        "job application",
        "job applications",
        "apply to jobs",
        "apply for jobs",
        "job board",
        "linkedin easy apply",
        "easy apply",
        "submit applications",
        "submit an application",
        "submit a job",
        "tailor a cv",
        "tailored cv",
        "tailor the cv",
        "job posting",
        "job listing",
        "recruiter",
        "outside ir35",
        "contract role",
    });

    const has_operational_signal = has_browser_signal or containsAnyIgnoreCase(trimmed, &.{
        "send ",
        "apply ",
        "applications",
        "connection request",
        "meeting request",
        "prospect",
        "collaborators",
        "explain the key",
        "key points of this page",
        "summarize",
        "collect all",
        "retrieve",
    });

    const has_coding_deliverable = containsAnyIgnoreCase(trimmed, &.{
        "implement ",
        "refactor ",
        "fix the bug",
        "fix bug",
        "pull request",
        "unit test",
        "compile",
        "zig build",
        "src/",
        ".zig",
        ".ts",
        "edit repository",
        "develop a capability",
        "develop the capability",
        "develop a capabilit",
        "develop the capabilit",
        "build a capability",
        "create a capability",
    }) and !containsAnyIgnoreCase(trimmed, &.{
        "isolated synthetic",
        "synthetic site",
        "fictional candidate",
        "fictional profile",
        "use browseros",
        "use the browseros-neo skill",
    });

    if (has_coding_deliverable and !has_browser_signal and !has_job_signal) return .coding_task;
    if (has_job_signal and !has_coding_deliverable) return .job_application;
    if (has_operational_signal and !has_coding_deliverable) return .general_task;
    return null;
}

pub const ResolvedCapability = struct {
    capability_id: []const u8,
    builtin: ?request_plan.Capability = null,
};

/// Resolve the affected capability ID against the live workspace declaration
/// when `OMOS_CONTRACT_SELECT=ollaya` is enabled (supporting promoted company
/// capabilities in addition to starter capabilities), falling back to classifier
/// output and deterministic deliverable analysis. Caller owns `capability_id`
/// in `alloc` when dynamically allocated.
pub fn resolveCapabilityId(
    alloc: Allocator,
    declaration: ?model.Declaration,
    result: ?classification.Result,
    prompt: []const u8,
) ?ResolvedCapability {
    const completion_review = @import("../agent/runtime/completion_review.zig");
    if (completion_review.isReadOnlyBrowserLookupRequest(prompt)) {
        return .{ .capability_id = "general_task", .builtin = .general_task };
    }
    const contract_select = @import("ollaya_contract_select.zig");
    if (contract_select.enabled()) {
        if (contract_select.selectDynamic(alloc, declaration, prompt, null, null) catch null) |selected| {
            return .{
                .capability_id = alloc.dupe(u8, selected.capability_id) catch selected.capability_id,
                .builtin = selected.builtin,
            };
        }
    }
    if (result) |classified| {
        if (request_plan.select(classified)) |selected| {
            return .{ .capability_id = @tagName(selected), .builtin = selected };
        }
    }
    if (classifyDeliverable(prompt)) |selected| {
        return .{ .capability_id = @tagName(selected), .builtin = selected };
    }
    return null;
}

/// Resolve capability using classifier output first, falling back to
/// deterministic deliverable analysis when the route is `work` but the
/// secondary capability probability distribution is flat.
pub fn resolveCapability(result: ?classification.Result, prompt: []const u8) ?request_plan.Capability {
    if (@import("../agent/runtime/completion_review.zig").isReadOnlyBrowserLookupRequest(prompt)) {
        return .general_task;
    }
    // Config-gated selection: when OMOS_CONTRACT_SELECT=ollaya (legacy
    // OMOS_OLLAYA_CONTRACT_SELECT=1), ask the decision model to pick a
    // capability/realisation instead of the deterministic keyword rules. Any
    // miss falls back to the existing path.
    const experiment = @import("ollaya_contract_select.zig");
    if (experiment.enabled()) {
        var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena.deinit();
        if (experiment.select(arena.allocator(), prompt, null, null) catch null) |selected| return selected;
    }
    if (result) |classified| {
        if (request_plan.select(classified)) |selected| return selected;
    }
    return classifyDeliverable(prompt);
}

/// A capability and realisation already declared and verified in this
/// workspace. Reusing one keeps ordinary work on the conversational path
/// instead of minting a durable background contract.
pub const ExistingRealisation = struct {
    capability: []const u8,
    realisation: []const u8,
    ranking: Ranking,
    skill_bindings: []const skill_invocation.ExplicitBinding = &.{},
};

/// Explicit signals that the user wants work to outlive this conversation.
/// A plain first chat message never contains one of these, so it stays direct
/// and conversational by default.
pub fn hasExplicitBackgroundIntent(prompt: []const u8) bool {
    const clean = @import("request_routing.zig").userRequestText(prompt);
    if (clean.len == 0) return false;
    return containsAnyIgnoreCase(clean, &.{
        "in the background",
        "in background",
        "as a background",
        "background task",
        "background agent",
        "background worker",
        "schedule ",
        "schedule it",
        "keep working until",
        "keep going until",
        "run overnight",
        "run unattended",
    });
}

/// Consult the workspace capability map for an existing realisation that already
/// covers the requested work, including its skill/tool bindings. Returns null on
/// a capability-map miss, i.e. when the request genuinely needs a new durable
/// contract because no verified realisation is available in this workspace.
pub fn findExistingRealisationForTask(
    alloc: Allocator,
    manager: ?workspace.Manager,
    declaration: model.Declaration,
    prompt: []const u8,
    capability: ?request_plan.Capability,
    revision: []const u8,
    skills: []const skill_contract.Skill,
    workspace_root: []const u8,
) !?ExistingRealisation {
    const cap = capability orelse resolveCapability(null, prompt) orelse return null;
    const capability_id = @tagName(cap);
    for (model.items(model.spec(declaration.value), "capabilities")) |declared| {
        if (!std.mem.eql(u8, model.text(declared, "id"), capability_id)) continue;
        // A declared capability without a realisation cannot cover the work.
        if (model.items(declared, "realisations").len == 0) return null;
        // Only a verified/native realisation can be recycled for direct work.
        // A missing runtime would need a durable contract to import it.
        if (!model.nativeCapability(declaration, capability_id)) return null;
        const scored = try scoreCapability(alloc, manager, declaration, declared, prompt, revision);
        if (scored.realisation.len == 0) return null;
        return .{
            .capability = try alloc.dupe(u8, capability_id),
            .realisation = try alloc.dupe(u8, scored.realisation),
            .ranking = scored.ranking,
            .skill_bindings = try resolvePromptSkillBindings(alloc, prompt, workspace_root, skills),
        };
    }
    return null;
}

/// Gate durable-contract creation. The capability map is consulted first: a
/// recycled realisation plus a plain chat message stays conversational, while
/// explicit background intent or a capability-map miss justifies a contract.
pub fn shouldCreateDurableContract(prompt: []const u8, existing: ?ExistingRealisation) bool {
    if (hasExplicitBackgroundIntent(prompt)) return true;
    return existing == null;
}

/// Resolve unambiguous skill bindings referenced by the prompt or assigned
/// realisation, preferring workspace-local skill paths over ancestor or global
/// copies when duplicate skill names exist.
pub fn resolvePromptSkillBindings(
    alloc: Allocator,
    prompt: []const u8,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) ![]const skill_invocation.ExplicitBinding {
    return resolveSkillBindingsForRealisation(alloc, prompt, &.{}, workspace_root, skills);
}

fn resolveSkillBindingsForRealisation(
    alloc: Allocator,
    prompt: []const u8,
    declared_skills: []const []const u8,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) ![]const skill_invocation.ExplicitBinding {
    if (skills.len == 0) return &.{};
    var bindings: std.ArrayList(skill_invocation.ExplicitBinding) = .empty;
    errdefer {
        for (bindings.items) |binding| {
            alloc.free(binding.name);
            alloc.free(binding.path);
        }
        bindings.deinit(alloc);
    }

    var seen_names = std.StringHashMap(void).init(alloc);
    defer seen_names.deinit();

    const browser_requested = hasBrowserTaskSignal(prompt);

    for (skills) |candidate| {
        if (seen_names.contains(candidate.name)) continue;
        const declared = for (declared_skills) |skill_name| {
            if (std.ascii.eqlIgnoreCase(candidate.name, skill_name)) break true;
        } else false;
        const mentioned = declared or
            mentionsSkillName(prompt, candidate.name) or
            (browser_requested and std.ascii.eqlIgnoreCase(candidate.name, "browseros-neo"));
        if (!mentioned) continue;

        const best = selectPreferredSkillByName(skills, candidate.name, workspace_root);
        try seen_names.put(best.name, {});
        try bindings.append(alloc, .{
            .name = try alloc.dupe(u8, best.name),
            .path = try alloc.dupe(u8, best.path),
        });
    }
    return bindings.toOwnedSlice(alloc);
}

/// Normalize declared tool identifiers from workspace declarations (such as
/// `"native shell"`) to their canonical runtime tool names (such as `"shell"`).
pub fn canonicalToolName(raw: []const u8) []const u8 {
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    if (std.ascii.eqlIgnoreCase(trimmed, "native shell")) return "shell";
    return trimmed;
}

/// Normalize and deduplicate a list of raw declared tool names into canonical
/// runtime tool names. Caller owns the returned slice and strings.
pub fn canonicalRequiredTools(
    alloc: Allocator,
    raw_tools: []const []const u8,
) ![]const []const u8 {
    var tools: std.ArrayList([]const u8) = .empty;
    errdefer {
        for (tools.items) |tool| alloc.free(tool);
        tools.deinit(alloc);
    }
    for (raw_tools) |raw| {
        const canonical = canonicalToolName(raw);
        if (canonical.len == 0) continue;
        try appendUniqueNonEmpty(alloc, &tools, canonical);
    }
    return tools.toOwnedSlice(alloc);
}

fn collectPortableSkillNames(
    alloc: Allocator,
    skill_bindings: []const skill_invocation.ExplicitBinding,
    declared_skills: []const []const u8,
) ![]const []const u8 {
    var names: std.ArrayList([]const u8) = .empty;
    errdefer {
        for (names.items) |name| alloc.free(name);
        names.deinit(alloc);
    }
    for (skill_bindings) |binding| {
        try appendUniqueNonEmpty(alloc, &names, binding.name);
    }
    for (declared_skills) |skill_name| {
        try appendUniqueNonEmpty(alloc, &names, skill_name);
    }
    return names.toOwnedSlice(alloc);
}

/// Resolve persisted portable skill names (e.g. `"browseros-neo"`) back to
/// local skill paths via the current host's discovered skill catalog. Prefers
/// workspace-local copies over global copies when duplicate names exist, and
/// preserves any existing explicit bindings with non-empty paths.
/// Caller owns the returned slice and strings.
pub fn resolveSkillBindingsByNames(
    alloc: Allocator,
    skill_names: []const []const u8,
    existing_bindings: []const skill_invocation.ExplicitBinding,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) ![]const skill_invocation.ExplicitBinding {
    var bindings: std.ArrayList(skill_invocation.ExplicitBinding) = .empty;
    errdefer {
        for (bindings.items) |binding| {
            alloc.free(binding.name);
            alloc.free(binding.path);
        }
        bindings.deinit(alloc);
    }

    for (existing_bindings) |binding| {
        const name = std.mem.trim(u8, binding.name, " \t\r\n");
        if (name.len == 0) continue;
        if (containsBindingIgnoreCase(bindings.items, name)) continue;
        if (binding.path.len > 0) {
            try bindings.append(alloc, .{
                .name = try alloc.dupe(u8, name),
                .path = try alloc.dupe(u8, binding.path),
            });
            continue;
        }
        if (selectPreferredSkillByNameOrNull(skills, name, workspace_root)) |best| {
            try bindings.append(alloc, .{
                .name = try alloc.dupe(u8, best.name),
                .path = try alloc.dupe(u8, best.path),
            });
        }
    }

    for (skill_names) |raw_name| {
        const name = std.mem.trim(u8, raw_name, " \t\r\n");
        if (name.len == 0) continue;
        if (containsBindingIgnoreCase(bindings.items, name)) continue;
        const best = selectPreferredSkillByNameOrNull(skills, name, workspace_root) orelse continue;
        try bindings.append(alloc, .{
            .name = try alloc.dupe(u8, best.name),
            .path = try alloc.dupe(u8, best.path),
        });
    }

    return bindings.toOwnedSlice(alloc);
}

fn containsBindingIgnoreCase(bindings: []const skill_invocation.ExplicitBinding, name: []const u8) bool {
    for (bindings) |binding| {
        if (std.ascii.eqlIgnoreCase(binding.name, name)) return true;
    }
    return false;
}

fn appendUniqueNonEmpty(alloc: Allocator, list: *std.ArrayList([]const u8), raw: []const u8) !void {
    if (std.mem.trim(u8, raw, " \t\r\n").len == 0) return;
    for (list.items) |existing| {
        if (std.mem.eql(u8, existing, raw)) return;
    }
    try list.append(alloc, try alloc.dupe(u8, raw));
}

fn findDeclaredResource(declaration: model.Declaration, resource_id: []const u8) ?Value {
    const resources = model.field(model.spec(declaration.value), "resources") orelse return null;
    if (resources != .object) return null;
    var families = resources.object.iterator();
    while (families.next()) |family| {
        if (family.value_ptr.* != .array) continue;
        for (family.value_ptr.array.items) |resource| {
            if (std.mem.eql(u8, model.text(resource, "id"), resource_id)) return resource;
        }
    }
    return null;
}

/// Derive unique tool identifiers declared by a realisation's participant
/// resources (`spec.tools`). Recording required tools on a work contract never
/// grants tool permissions; authorization remains in host policy and permissions.
/// Caller owns the returned slice and strings.
pub fn requiredToolsForRealisation(
    alloc: Allocator,
    declaration: model.Declaration,
    realisation_id: []const u8,
) ![]const []const u8 {
    var tools: std.ArrayList([]const u8) = .empty;
    errdefer {
        for (tools.items) |tool| alloc.free(tool);
        tools.deinit(alloc);
    }
    for (model.items(model.spec(declaration.value), "realisations")) |realisation| {
        if (!std.mem.eql(u8, model.text(realisation, "id"), realisation_id)) continue;
        for (model.items(realisation, "participants")) |participant| {
            const resource = findDeclaredResource(declaration, model.text(participant, "resource")) orelse continue;
            const resource_spec = model.field(resource, "spec") orelse continue;
            for (model.items(resource_spec, "tools")) |tool| {
                if (tool != .string) continue;
                try appendUniqueNonEmpty(alloc, &tools, tool.string);
            }
        }
        break;
    }
    return tools.toOwnedSlice(alloc);
}

/// Derive unique skill identifiers declared by a realisation's participant
/// resources (`spec.skill` / `spec.skills`). Caller owns the returned slice and strings.
pub fn declaredSkillsForRealisation(
    alloc: Allocator,
    declaration: model.Declaration,
    realisation_id: []const u8,
) ![]const []const u8 {
    var declared: std.ArrayList([]const u8) = .empty;
    errdefer {
        for (declared.items) |name| alloc.free(name);
        declared.deinit(alloc);
    }
    for (model.items(model.spec(declaration.value), "realisations")) |realisation| {
        if (!std.mem.eql(u8, model.text(realisation, "id"), realisation_id)) continue;
        for (model.items(realisation, "participants")) |participant| {
            const resource = findDeclaredResource(declaration, model.text(participant, "resource")) orelse continue;
            const resource_spec = model.field(resource, "spec") orelse continue;
            const single = model.text(resource_spec, "skill");
            if (single.len > 0) try appendUniqueNonEmpty(alloc, &declared, single);
            for (model.items(resource_spec, "skills")) |entry| {
                if (entry != .string) continue;
                try appendUniqueNonEmpty(alloc, &declared, entry.string);
            }
        }
        break;
    }
    return declared.toOwnedSlice(alloc);
}

fn selectPreferredSkillByName(
    skills: []const skill_contract.Skill,
    name: []const u8,
    workspace_root: []const u8,
) skill_contract.Skill {
    return selectPreferredSkillByNameOrNull(skills, name, workspace_root).?;
}

fn selectPreferredSkillByNameOrNull(
    skills: []const skill_contract.Skill,
    name: []const u8,
    workspace_root: []const u8,
) ?skill_contract.Skill {
    var best: ?skill_contract.Skill = null;
    for (skills) |candidate| {
        if (!std.ascii.eqlIgnoreCase(candidate.name, name)) continue;
        if (best == null) {
            best = candidate;
            continue;
        }
        const current = best.?;
        const candidate_in_workspace = workspace_root.len > 0 and std.mem.startsWith(u8, candidate.path, workspace_root);
        const current_in_workspace = workspace_root.len > 0 and std.mem.startsWith(u8, current.path, workspace_root);
        if (candidate_in_workspace and !current_in_workspace) {
            best = candidate;
            continue;
        }
        if (candidate_in_workspace == current_in_workspace and
            @backingInt(candidate.source) < @backingInt(current.source))
        {
            best = candidate;
        }
    }
    return best;
}

fn mentionsSkillName(prompt: []const u8, skill_name: []const u8) bool {
    if (skill_name.len == 0 or prompt.len < skill_name.len) return false;
    var index: usize = 0;
    while (index + skill_name.len <= prompt.len) : (index += 1) {
        if (!std.ascii.eqlIgnoreCase(prompt[index .. index + skill_name.len], skill_name)) continue;
        const before_ok = index == 0 or !isSkillIdentifierChar(prompt[index - 1]) or prompt[index - 1] == '$';
        const after_index = index + skill_name.len;
        const after_ok = after_index == prompt.len or !isSkillIdentifierChar(prompt[after_index]);
        if (before_ok and after_ok) return true;
    }
    return false;
}

fn isSkillIdentifierChar(byte: u8) bool {
    return std.ascii.isAlphanumeric(byte) or byte == '-' or byte == '_';
}

/// Score a declared capability and select its preferred realisation using the
/// declaration's `semantic.search.ranking` weights (`relevance`, `precedent`,
/// `evidence`, `recency`).
pub fn scoreCapability(
    alloc: Allocator,
    manager: ?workspace.Manager,
    declaration: model.Declaration,
    capability: Value,
    query_text: []const u8,
    revision: []const u8,
) !struct { realisation: []const u8, ranking: Ranking } {
    const id = model.text(capability, "id");
    const weights = declaration.semantic.search.ranking;

    var prepared = lexical_relevance.prepare(query_text[0..@min(query_text.len, lexical_relevance.max_query_bytes)]) catch
        try lexical_relevance.prepare("task");
    const lexical = lexical_relevance.score(
        &prepared,
        &.{id},
        &.{ model.text(capability, "name"), model.text(capability, "description") },
        &.{},
    );
    const deliverable = classifyDeliverable(query_text);
    const relevance: f64 = if (deliverable) |expected|
        if (std.mem.eql(u8, id, @tagName(expected))) 0.95 else if (lexical != null) 0.55 else 0.20
    else if (lexical != null)
        0.85
    else if (std.mem.eql(u8, id, "general_task"))
        0.65
    else
        0.35;

    const choices = model.items(capability, "realisations");
    const default_realisation = if (choices.len > 0 and choices[0] == .string)
        choices[0].string
    else if (std.mem.eql(u8, id, "coding_task"))
        "coding_task_native"
    else if (std.mem.eql(u8, id, "job_application"))
        "job_application_browser"
    else
        "general_task_native";

    var best_realisation: []const u8 = default_realisation;
    var best_ranking: Ranking = .{
        .relevance = relevance,
        .precedent = 0.5,
        .evidence = if (model.nativeCapability(declaration, id)) 1.0 else 0.5,
        .recency = 0.5,
        .score = 0,
    };

    const stats = if (manager) |mgr|
        gatherPrecedentStats(alloc, mgr, declaration, id, default_realisation, revision) catch PrecedentStats{}
    else
        PrecedentStats{};

    const native = model.nativeCapability(declaration, id);
    const precedent: f64 = if (stats.total_accepted > 0)
        @min(1.0, 0.4 + 0.6 * (@as(f64, @floatFromInt(stats.capability_accepted)) / @as(f64, @floatFromInt(stats.total_accepted))))
    else if (native)
        0.75
    else
        0.35;

    const evidence: f64 = if (native or stats.has_verified_implementation) 1.0 else 0.4;
    const now_ms = io.milliTimestamp();
    const recency: f64 = if (stats.latest_accepted_ms > 0 and now_ms >= stats.latest_accepted_ms) blk: {
        const age_hours = @as(f64, @floatFromInt(now_ms - stats.latest_accepted_ms)) / (1000.0 * 3600.0);
        break :blk 1.0 / (1.0 + age_hours / 24.0);
    } else if (native) 0.8 else 0.4;

    const score = weights.relevance * relevance +
        weights.precedent * precedent +
        weights.evidence * evidence +
        weights.recency * recency;

    best_ranking = .{
        .relevance = relevance,
        .precedent = precedent,
        .evidence = evidence,
        .recency = recency,
        .score = score,
    };

    if (choices.len > 1) {
        for (choices) |choice| {
            if (choice != .string) continue;
            const candidate_id = choice.string;
            const candidate_stats = if (manager) |mgr|
                gatherPrecedentStats(alloc, mgr, declaration, id, candidate_id, revision) catch PrecedentStats{}
            else
                PrecedentStats{};
            const candidate_precedent: f64 = if (candidate_stats.capability_accepted > 0)
                @min(1.0, 0.4 + 0.6 * (@as(f64, @floatFromInt(candidate_stats.realisation_accepted)) / @as(f64, @floatFromInt(candidate_stats.capability_accepted))))
            else
                precedent;
            const candidate_score = weights.relevance * relevance +
                weights.precedent * candidate_precedent +
                weights.evidence * evidence +
                weights.recency * recency;
            if (candidate_score > best_ranking.score) {
                best_realisation = candidate_id;
                best_ranking.precedent = candidate_precedent;
                best_ranking.score = candidate_score;
            }
        }
    }

    return .{ .realisation = best_realisation, .ranking = best_ranking };
}

fn gatherPrecedentStats(
    alloc: Allocator,
    manager: workspace.Manager,
    declaration: model.Declaration,
    capability_id: []const u8,
    realisation_id: []const u8,
    revision: []const u8,
) !PrecedentStats {
    var stats: PrecedentStats = .{};
    stats.has_verified_implementation = if (model.nativeCapability(declaration, capability_id))
        true
    else
        @import("capability_runtime.zig").available(manager, declaration, capability_id, revision) catch false;

    const tasks = manager.tasks() catch return stats;
    for (tasks) |item| {
        if (item.state != .accepted) continue;
        stats.total_accepted += 1;
        if (item.model_basis) |basis| {
            if (basis.capability) |cap| {
                if (std.mem.eql(u8, cap, capability_id)) {
                    stats.capability_accepted += 1;
                    stats.realisation_accepted += 1;
                    if (item.created_at_ms > stats.latest_accepted_ms) {
                        stats.latest_accepted_ms = item.created_at_ms;
                    }
                }
            }
        }
    }
    _ = alloc;
    _ = realisation_id;
    return stats;
}

/// Build typed execution guidance carrying the selected `realisation_id`,
/// canonical runtime `required_tools`, portable `skill_bindings`, resolved
/// local skill paths, and formatted `<omos_realisation_assignment>` text.
/// Pre-binding these fields never grants or bypasses tool permissions.
pub fn buildTypedExecutionGuidance(
    alloc: Allocator,
    capability: []const u8,
    realisation_id: []const u8,
    ranking: Ranking,
    raw_required_tools: []const []const u8,
    declared_skills: []const []const u8,
    skill_bindings: []const skill_invocation.ExplicitBinding,
    request_text: []const u8,
) !ExecutionGuidance {
    const text = try buildExecutionGuidance(
        alloc,
        capability,
        realisation_id,
        ranking,
        skill_bindings,
        request_text,
    );
    const canonical_tools = try canonicalRequiredTools(alloc, raw_required_tools);
    const portable_skills = try collectPortableSkillNames(alloc, skill_bindings, declared_skills);
    return .{
        .capability = try alloc.dupe(u8, capability),
        .realisation_id = try alloc.dupe(u8, realisation_id),
        .required_tools = canonical_tools,
        .skill_bindings = portable_skills,
        .resolved_skills = skill_bindings,
        .text = text,
    };
}

/// Assign the affected capability, preferred realisation path, declared tool
/// requirements, unambiguous skill bindings, and execution guidance for a goal
/// against a pinned workspace declaration.
pub fn assignForGoal(
    alloc: Allocator,
    manager: ?workspace.Manager,
    declaration: model.Declaration,
    goal: []const u8,
    capability_override: ?[]const u8,
    revision: []const u8,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) !Assignment {
    const is_readonly_browser = @import("../agent/runtime/completion_review.zig").isReadOnlyBrowserLookupRequest(goal);
    const capability_id = capability_override orelse if (is_readonly_browser)
        "general_task"
    else if (classifyDeliverable(goal)) |cap|
        @tagName(cap)
    else
        "general_task";

    var selected_realisation: []const u8 = if (std.mem.eql(u8, capability_id, "coding_task"))
        "coding_task_native"
    else if (std.mem.eql(u8, capability_id, "job_application"))
        "job_application_browser"
    else
        "general_task_native";
    var selected_ranking: Ranking = .{
        .relevance = 0.9,
        .precedent = 0.75,
        .evidence = 1.0,
        .recency = 0.8,
        .score = 0.88,
    };

    for (model.items(model.spec(declaration.value), "capabilities")) |capability| {
        if (!std.mem.eql(u8, model.text(capability, "id"), capability_id)) continue;
        const choices = model.items(capability, "realisations");
        if (choices.len <= 1 and model.nativeCapability(declaration, capability_id)) {
            if (choices.len == 1 and choices[0] == .string) {
                selected_realisation = choices[0].string;
            }
            break;
        }
        const scored = try scoreCapability(alloc, manager, declaration, capability, goal, revision);
        selected_realisation = scored.realisation;
        selected_ranking = scored.ranking;
        break;
    }

    const required_tools = try requiredToolsForRealisation(alloc, declaration, selected_realisation);
    const declared_skills = try declaredSkillsForRealisation(alloc, declaration, selected_realisation);
    const skill_bindings = try resolveSkillBindingsForRealisation(alloc, goal, declared_skills, workspace_root, skills);
    const typed_guidance = try buildTypedExecutionGuidance(
        alloc,
        capability_id,
        selected_realisation,
        selected_ranking,
        required_tools,
        declared_skills,
        skill_bindings,
        goal,
    );

    return .{
        .capability = try alloc.dupe(u8, capability_id),
        .realisation = try alloc.dupe(u8, selected_realisation),
        .ranking = selected_ranking,
        .required_tools = required_tools,
        .declared_skills = declared_skills,
        .skill_bindings = skill_bindings,
        .guidance = typed_guidance.text,
        .execution_guidance = typed_guidance,
    };
}

/// Resolve a goal assignment against the workspace manager's active declaration
/// at `parent`'s branch or `trunk`. Returns `null` when the workspace has no
/// loadable declaration (preserving legacy workspace compatibility).
pub fn assignGoalForManager(
    alloc: Allocator,
    manager: workspace.Manager,
    goal: []const u8,
    capability_override: ?[]const u8,
    parent: ?workspace.Task,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) !?Assignment {
    var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer scratch.deinit();
    var reader = manager;
    reader.alloc = scratch.allocator();
    const base_branch = if (parent) |p| p.branch else "trunk";
    const revision = reader.revision(base_branch) catch return null;
    const declaration = reader.loadDeclaration(revision) catch return null;
    return try assignForGoal(
        alloc,
        reader,
        declaration,
        goal,
        capability_override,
        revision,
        workspace_root,
        skills,
    );
}

/// Assign the affected capability, preferred realisation path, unambiguous
/// skill bindings, and execution guidance for a task being dispatched by the
/// parent coordinator. Preserves and resolves any persisted specialist fields
/// (`realisation_id`, `required_tools`, `skill_bindings`) from the task contract.
pub fn assignForTask(
    alloc: Allocator,
    manager: workspace.Manager,
    task: workspace.Task,
    workspace_root: []const u8,
    skills: []const skill_contract.Skill,
) !Assignment {
    const request_text = try manager.originalRequest(task);
    const revision = if (task.model_basis) |basis| basis.revision else try manager.revision("trunk");
    const declaration = try manager.loadDeclaration(revision);
    const capability_override = if (task.model_basis) |basis| basis.capability else null;
    var assignment = try assignForGoal(
        alloc,
        manager,
        declaration,
        request_text,
        capability_override,
        revision,
        workspace_root,
        skills,
    );

    const persisted_realisation = if (task.definition.realisation_id) |id|
        std.mem.trim(u8, id, " \t\r\n")
    else
        "";
    const effective_realisation = if (persisted_realisation.len > 0)
        persisted_realisation
    else
        assignment.realisation;

    var merged_tools: std.ArrayList([]const u8) = .empty;
    for (task.definition.required_tools) |tool| {
        try appendUniqueNonEmpty(alloc, &merged_tools, tool);
    }
    if (persisted_realisation.len > 0 and !std.mem.eql(u8, persisted_realisation, assignment.realisation)) {
        for (try requiredToolsForRealisation(alloc, declaration, persisted_realisation)) |tool| {
            try appendUniqueNonEmpty(alloc, &merged_tools, tool);
        }
    }
    for (assignment.required_tools) |tool| {
        try appendUniqueNonEmpty(alloc, &merged_tools, tool);
    }

    var merged_declared_skills: std.ArrayList([]const u8) = .empty;
    for (task.definition.skill_bindings) |skill_name| {
        try appendUniqueNonEmpty(alloc, &merged_declared_skills, skill_name);
    }
    if (persisted_realisation.len > 0 and !std.mem.eql(u8, persisted_realisation, assignment.realisation)) {
        for (try declaredSkillsForRealisation(alloc, declaration, persisted_realisation)) |skill_name| {
            try appendUniqueNonEmpty(alloc, &merged_declared_skills, skill_name);
        }
    }
    for (assignment.declared_skills) |skill_name| {
        try appendUniqueNonEmpty(alloc, &merged_declared_skills, skill_name);
    }

    if (persisted_realisation.len > 0 or
        task.definition.required_tools.len > 0 or
        task.definition.skill_bindings.len > 0)
    {
        const resolved_bindings = try resolveSkillBindingsByNames(
            alloc,
            merged_declared_skills.items,
            assignment.skill_bindings,
            workspace_root,
            skills,
        );
        const typed_guidance = try buildTypedExecutionGuidance(
            alloc,
            assignment.capability,
            effective_realisation,
            assignment.ranking,
            merged_tools.items,
            merged_declared_skills.items,
            resolved_bindings,
            request_text,
        );
        assignment.realisation = try alloc.dupe(u8, effective_realisation);
        assignment.required_tools = try merged_tools.toOwnedSlice(alloc);
        assignment.declared_skills = try merged_declared_skills.toOwnedSlice(alloc);
        assignment.skill_bindings = resolved_bindings;
        assignment.guidance = typed_guidance.text;
        assignment.execution_guidance = typed_guidance;
    }

    return assignment;
}

pub fn buildExecutionGuidance(
    alloc: Allocator,
    capability: []const u8,
    realisation: []const u8,
    ranking: Ranking,
    skill_bindings: []const skill_invocation.ExplicitBinding,
    request_text: []const u8,
) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    defer out.deinit();

    try out.writer.print(
        "<omos_realisation_assignment capability=\"{s}\" realisation=\"{s}\" score=\"{d:.2}\" relevance=\"{d:.2}\" precedent=\"{d:.2}\" evidence=\"{d:.2}\" recency=\"{d:.2}\">\n",
        .{ capability, realisation, ranking.score, ranking.relevance, ranking.precedent, ranking.evidence, ranking.recency },
    );
    try out.writer.writeAll("The parent coordinator identified the affected capability and assigned this preferred realisation path from workspace evidence:\n");

    var has_browser_skill = false;
    if (skill_bindings.len > 0) {
        try out.writer.writeAll("- Pre-bound skills (already loaded in full in your prompt; do NOT call `skill` or `capability_search` to reload them): ");
        for (skill_bindings, 0..) |binding, index| {
            if (index > 0) try out.writer.writeAll(", ");
            try out.writer.writeAll(binding.name);
            if (std.ascii.eqlIgnoreCase(binding.name, "browseros-neo")) has_browser_skill = true;
        }
        try out.writer.writeByte('\n');
    }

    const is_browser_task = has_browser_skill or hasBrowserTaskSignal(request_text);
    const is_readonly_lookup = is_browser_task and @import("../agent/runtime/completion_review.zig").isReadOnlyBrowserLookupRequest(request_text);

    if (is_readonly_lookup) {
        try out.writer.writeAll(readonly_browser_lookup_guidance);
    } else if (is_browser_task) {
        try out.writer.writeAll(browser_execution_guidance);
    } else if (std.mem.eql(u8, capability, "general_task")) {
        try out.writer.writeAll(
            "- Save requested deliverables directly in the workspace filesystem (such as `documents/`) using standard file tools, and avoid unnecessary `fossil_workspace` schema or status reads.\n",
        );
    }

    try out.writer.writeAll("</omos_realisation_assignment>");
    return out.toOwnedSlice();
}

pub const readonly_browser_lookup_guidance =
    "- One-shot read-only lookup: `mcp_browseros-neo_run` is already loaded. For this read-only single-page lookup, ignore any general multi-step skill or MCP instruction about `name_session`, `snapshot -> act`, or `evaluateInPage`. On your VERY FIRST step, call `mcp_browseros-neo_run` directly without calling `mcp_browseros-neo_name_session`, `capability_search`, `skill`, or `fossil_workspace`.\n" ++
    "- Copy-paste ONE-SHOT script (reuses any open tab for `url`, otherwise opens ONCE, reads Markdown via `page.read()`, extracts the `# ` main H1 heading skipping cookie banners, and returns cleanly in ONE `run` call):\n" ++
    "  `const url = 'TARGET_URL'; const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url)); const page = existing ? browser.page(existing.pageId) : await browser.open(url); const text = await page.read(); const lines = text.split('\\n').map(l => l.trim()); const h1 = lines.find(l => /^#\\s+/.test(l)) || null; const headings = lines.filter(l => /^#{1,3}\\s+/.test(l)).slice(0, 12); return { url, h1, headings, excerpt: text.slice(0, 4000) };`\n" ++
    "- Hard rules to prevent retries, duplicate tabs, and wasted thinking:\n" ++
    "  - NEVER access `page.url`, `page.url()`, `page.title`, or `page.title()` on a page handle (they do not exist and throw an error after opening a tab, leaving an orphaned tab). A page handle has `page.id` and async methods (`await page.read()`, `await page.info()` returning `{ pageId, url, title }`, `await page.snapshot()`, `await page.goto(url)`). Use `url` or `await page.info()` instead.\n" ++
    "  - NEVER call `page.snapshot()` or `page.evaluateInPage()` when `await page.read()` already gives the Markdown `# ` heading and body text (cookie banners fill the first ~1000 chars of `snapshot()` and slow down synthesis).\n" ++
    "  - NEVER call `browser.open(url)` a second time if an earlier `run` already opened the tab; ALWAYS check `(await browser.pages.list())` and reuse `browser.page(existing.pageId)`.\n" ++
    "  - Reply immediately from `h1`, `headings`, or `excerpt` without running a second verification script.\n";

pub const browser_execution_guidance =
    "- Pre-loaded MCP tools: `mcp_browseros-neo_run` is already advertised and callable now. On your VERY FIRST step, call `mcp_browseros-neo_run` directly without any preliminary `capability_search`, `skill`, or `fossil_workspace` calls. For quick read-only single-page lookups (such as opening a URL to read its heading, title, or content), SKIP calling `mcp_browseros-neo_name_session` completely and compose tab reuse, open, read, and heading/excerpt extraction inside ONE `mcp_browseros-neo_run` script (for example: `const url = 'TARGET_URL'; const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url)); const page = existing ? browser.page(existing.pageId) : await browser.open(url); const text = await page.read(); const lines = text.split('\\n').map(l => l.trim()); const h1 = lines.find(l => /^#\\s+/.test(l)) || null; const headings = lines.filter(l => /^#{1,3}\\s+/.test(l)).slice(0, 12); return { url, h1, headings, excerpt: text.slice(0, 4000) };`). Do NOT call `page.snapshot()` or truncate to a short prefix like `.slice(0, 1000)` when `page.read()` answers the lookup (cookie or navigation banners appear first and force extra `run` round-trips), and NEVER call `browser.open(url)` a second time if an earlier `run` already opened that tab (reuse it via `browser.pages.list()` + `browser.page(existing.pageId)`). Only call `mcp_browseros-neo_name_session` on long multi-step campaigns, and if you do, batch it alongside `mcp_browseros-neo_run` rather than spending a standalone turn on it. Prefer ONE batched `mcp_browseros-neo_run` script over granular one-off calls (`tabs`, `navigate`, `snapshot`, `act`, `read`, `grep`); reach for a granular tool only for one-off debugging on an existing page.\n" ++
    "- Reuse page handles across scripts: `browser.open(url)` returns a page with a numeric `page.id`; reacquire it with `browser.page(id)` (and `page.goto(nextUrl)`) in later `run` scripts instead of reopening. Never access `page.url`, `page.url()`, `page.title`, or `page.title()` (they do not exist on a page handle and throw); call `await page.info()` when you need `{ pageId, url, title }`.\n" ++
    "- Parallel independent pages: batch independent tabs in one `run` script with `Promise.all` (for example `await Promise.all(urls.map(u => browser.open(u)))`) and drive each returned page concurrently. Use UP TO 5 PARALLEL TABS unless the user asks for more or fewer.\n" ++
    "- Safety for parallel work: give each concurrent subtask its OWN tab (never share one tab across parallel tasks), close every tab you opened in a `finally` block so a failure cannot leak tabs, and before submitting any form call `await page.screenshot()` and inspect it to verify the filled values and review state.\n" ++
    "- Persistent in-page jobs for bulk extraction: install a long-running extractor once with `page.evaluateInPage(fn)`, let it accumulate results on a global, and poll that global from later `run` calls instead of re-navigating and re-scraping. Combine it with `Promise.all` across up to 5 tabs to collect large result sets in a couple of calls.\n" ++
    "- Save reusable flows: when a multi-step browser flow works, save it with `page.saveHelper(name, source)` so later `run` calls (and future sessions) can hot-load it by name instead of re-deriving the steps.\n" ++
    "- Valid page handle members: `page.id` (number), `browser.page(id)` to reacquire a handle, `await page.info()` (returns `{ pageId, url, title }`), `await page.goto(url)`, `await page.read()`, `await page.snapshot()`, `await page.grep(pattern)`, `await page.click(ref)`, `await page.fill(ref, value)`, `await page.selectOption(ref, value)`, `await page.upload(ref, [paths])`, `await page.waitForText(text)`, `await page.waitForSelector(sel)`, `await page.pdf()`, `await page.screenshot()`, `await page.evaluateInPage(fn)`, and `await page.close()`. NEVER access `page.url`, `page.url()`, `page.title`, or `page.title()` on a page handle (they are not properties or methods on the handle and throw).\n" ++
    "- Staged HTML forms: When submitting a multi-step form (where clicking a review button POSTs to `/prepare/...` and renders a confirmation page with a `Confirm and send` button that POSTs to `/submit/...` and redirects to `/receipt/...`), complete BOTH stages on the SAME `page` handle inside the SAME `mcp_browseros-neo_run` script (`await page.goto(itemUrl)` -> `await page.snapshot()` -> fill/select/upload fields -> `await page.screenshot()` to VERIFY the values -> `await page.click(reviewRef)` -> `await page.waitForText('Confirm and send')` -> `await page.snapshot()` -> `await page.click(confirmRef)` -> `await page.waitForText('Confirmed receipt')` -> `await page.read()`). NEVER pass `/prepare/...` or `/submit/...` URLs to `browser.open()` or `page.goto()`, because those routes are POST-only and return 404 on GET.\n" ++
    "- Batch multi-item work within the 30-second run timeout: Each `mcp_browseros-neo_run` call has a hard 30000ms wall-time cap. Batch as many read-only navigations or two-stage submissions as fit under 30s, parallelizing independent items with `Promise.all` across up to 5 tabs, and return a structured JSON array of extracted facts and confirmed receipt IDs/URLs. Split into more `run` calls only when needed to stay under the cap; do not self-throttle to a fixed small number of items per call.\n" ++
    "- Combined PDF-render and form-upload batching: When a task requires rendering tailored HTML files to PDF and uploading them to a browser form, first read all items (batched with `Promise.all` across up to 5 tabs), generate all tailored HTML files in one local script, and print the compact JSON list of all target items (ID, rate, cover note) to stdout once so it stays in your conversation context. Then issue consecutive `mcp_browseros-neo_run` calls that render each file with `await tab.pdf()` and submit each form (`await formTab.upload(cvRef, [pdf.path])` -> `Review before sending` -> `Confirm and send`), parallelizing independent submissions with `Promise.all` across up to 5 tabs and closing each tab in `finally`, returning `[{ job_id, pdf_path: pdf.path, receipt_id, state }]`, WITHOUT running `cat batch_N.json` or `python3` between every `run` call. After all submissions finish, run ONE `python3` script to hash the returned `pdf_path` files and write the complete ledger.\n" ++
    "- Signed-in LinkedIn people search: When researching prospects or collaborators on LinkedIn, BrowserOS Neo is ALREADY signed into LinkedIn. Navigate directly to `https://www.linkedin.com/search/results/people/?keywords=` + encodeURIComponent(query) + `&page=` + pageNum and call `await page.read('main')` (each search page lists 10 real people with name, headline, location, and `https://www.linkedin.com/in/...` profile URL). Batch several search pages with `Promise.all` across up to 5 tabs to collect 50+ distinct sourced prospects in a couple of `run` calls, closing each tab in `finally`, then write `documents/prospects.json` directly. NEVER use Google, DuckDuckGo, or Bing to search `site:linkedin.com/in`.\n" ++
    "- Direct file deliverables: Save requested ledgers, JSON/CSV tables, HTML files, and PDFs directly in the workspace filesystem (for example under `documents/`) using `write_file` or local scripts. Do NOT call `fossil_workspace` (`status`, `definition`, `read`, `record`, `query`, `workers`) or `workspace_content` (`contracts`) to record task deliverables.\n" ++
    "- No cross-directory shell probing: Never use `shell` to run `find /`, `grep -r`, `ps`, `ss`, or arbitrary `curl`, and never inspect files outside your project workspace. Keep all browser interactions inside `mcp_browseros-neo_run` (except calling `$VAULT_BROKER_URL` for Vault login cards below).\n" ++
    "- Login walls: If BrowserOS neo hits a sign-in, register, password, or 2FA/OTP wall and `VAULT_BROKER_URL` is set, immediately call `curl -sS -X POST \"$VAULT_BROKER_URL/v1/login-requests\" -H \"Content-Type: application/json\" -d '{\"site\":\"<domain>\",\"reason\":\"<why>\"}'` via `shell`, share the returned `cardUrl` in chat, and pause cleanly until the user submits credentials (never ask for passwords in chat).\n" ++
    "- Strict factual grounding: Every name, job title, company, date, rate, skill, and project claim in outbound messages, prospect tables, and CVs must match the inspected source profile and target page verbatim. In CVs and messages, never claim the candidate 'runs' or 'leads' a business description (such as Example Systems) or list it as a 'Current' employment entry under Experience when no employment title or dates are supplied, and never expand 'Designed ...' into 'Designed and implemented ...'.\n";

pub const readonly_browser_run_tool_prefix =
    "ONE-SHOT READ-ONLY LOOKUP: Reuse any open tab and read Markdown in ONE call: " ++
    "`const url = 'TARGET_URL'; const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url)); " ++
    "const page = existing ? browser.page(existing.pageId) : await browser.open(url); const text = await page.read(); " ++
    "const lines = text.split('\\n').map(l => l.trim()); const h1 = lines.find(l => /^#\\s+/.test(l)) || null; " ++
    "const headings = lines.filter(l => /^#{1,3}\\s+/.test(l)).slice(0, 12); return { url, h1, headings, excerpt: text.slice(0, 4000) };`\n" ++
    "SDK CONTRACT: Page handles expose `page.id` and async methods (`read()`, `info()`, `snapshot()`, `goto()`, `click()`, `fill()`, `evaluateInPage()`, `screenshot()`, `pdf()`, `close()`). " ++
    "NEVER access `page.url`, `page.url()`, `page.title`, or `page.title()` (they do not exist and throw AFTER opening a tab); use `url` or `await page.info()` instead.\n\n";

pub const general_browser_run_tool_prefix =
    "SDK CONTRACT: Page handles from `browser.open()`/`browser.page()` expose `page.id` and async methods (`read()`, `info()`, `snapshot()`, `goto()`, `click()`, `fill()`, `evaluateInPage()`, `screenshot()`, `pdf()`, `close()`). " ++
    "NEVER access `page.url`, `page.url()`, `page.title`, or `page.title()` (they do not exist and throw AFTER opening a tab); use `await page.info()` for `{ pageId, url, title }`, and check `(await browser.pages.list())` before calling `browser.open(url)` to avoid duplicate tabs.\n\n";

pub fn browserRunToolDescriptionPrefix(readonly_lookup: bool) []const u8 {
    return if (readonly_lookup) readonly_browser_run_tool_prefix else general_browser_run_tool_prefix;
}

/// Prepends the verified BrowserOS neo SDK contract header onto advertised
/// browser `run` tools so the model sees exact handle rules directly in the
/// function schema. Returns `tools` unchanged without allocating when no
/// browser `run` tool is present.
pub fn decorateBrowserRunDynamicTools(
    arena: Allocator,
    tools: []const @import("../agent/stream_provider.zig").DynamicFunctionTool,
    readonly_lookup: bool,
) Allocator.Error![]const @import("../agent/stream_provider.zig").DynamicFunctionTool {
    const tool_select = @import("tool_select.zig");
    var has_browser_run = false;
    for (tools) |tool| {
        if (tool_select.isBrowserRunTool(tool.name)) {
            has_browser_run = true;
            break;
        }
    }
    if (!has_browser_run) return tools;

    const prefix = browserRunToolDescriptionPrefix(readonly_lookup);
    const out = try arena.dupe(@import("../agent/stream_provider.zig").DynamicFunctionTool, tools);
    for (out) |*tool| {
        if (!tool_select.isBrowserRunTool(tool.name)) continue;
        if (std.mem.startsWith(u8, tool.description, prefix)) continue;
        tool.description = try arena.print("{s}{s}", .{ prefix, tool.description });
    }
    return out;
}

/// Pre-flight SDK guard for `mcp_browseros-neo_run`: rejects scripts that read
/// nonexistent `page.url` / `page.url()` / `page.title` / `page.title()` on a
/// page handle variable bound from `browser.open(...)` or `browser.page(...)`
/// BEFORE executing the script, preventing orphaned duplicate tabs and wasted
/// page loads. Returns null when valid or when not a browser `run` call.
pub fn validateBrowserRunScript(
    arena: Allocator,
    tool_name: []const u8,
    arguments_json: []const u8,
) Allocator.Error!?[]const u8 {
    const tool_select = @import("tool_select.zig");
    if (!tool_select.isBrowserRunTool(tool_name)) return null;

    var parsed = std.json.parseFromSlice(Value, arena, arguments_json, .{}) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return null,
    };
    defer parsed.deinit();
    if (parsed.value != .object) return null;
    const code_val = parsed.value.object.get("code") orelse return null;
    if (code_val != .string or code_val.string.len == 0) return null;

    const stripped = try stripJsStringsAndComments(arena, code_val.string);
    defer arena.free(stripped);

    var handles: [16][]const u8 = undefined;
    var handle_count: usize = 0;
    collectBrowserPageHandles(stripped, &handles, &handle_count);
    if (handle_count == 0) return null;

    if (findInvalidPageHandleMember(stripped, handles[0..handle_count])) |violation| {
        return try arena.print(
            "Invalid BrowserOS neo SDK call: `{s}.{s}` is not a property or method on a Page handle and throws after opening a tab. Page handles expose `page.id` and async methods (`await page.read()`, `await page.info()` returning `{{ pageId, url, title }}`, `await page.snapshot()`, `await page.goto(url)`). Reuse any open tab via `(await browser.pages.list()).find(p => p.url && p.url.startsWith(url))` and return `{{ url, h1, headings, excerpt }}` without accessing `{s}.{s}`.",
            .{ violation.handle, violation.member, violation.handle, violation.member },
        );
    }
    return null;
}

const InvalidPageMember = struct {
    handle: []const u8,
    member: []const u8,
};

fn isJsIdentStart(byte: u8) bool {
    return std.ascii.isAlphabetic(byte) or byte == '_' or byte == '$';
}

fn isJsIdentContinue(byte: u8) bool {
    return std.ascii.isAlphanumeric(byte) or byte == '_' or byte == '$';
}

/// Strips JS string literals (`'...'`, `"..."`, and static text inside `` `...` ``
/// while keeping `${...}` template expressions) and comments (`//...`, `/*...*/`)
/// by replacing them with spaces so identifier and statement boundaries remain intact.
fn stripJsStringsAndComments(alloc: Allocator, source: []const u8) Allocator.Error![]u8 {
    const out = try alloc.dupe(u8, source);
    var i: usize = 0;
    var template_expr_depths: [16]usize = @splat(0);
    var template_depth: usize = 0;

    while (i < out.len) {
        const c = out[i];
        if (c == '/' and i + 1 < out.len and out[i + 1] == '/') {
            while (i < out.len and out[i] != '\n') : (i += 1) out[i] = ' ';
            continue;
        }
        if (c == '/' and i + 1 < out.len and out[i + 1] == '*') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < out.len) {
                if (out[i] == '*' and i + 1 < out.len and out[i + 1] == '/') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    i += 2;
                    break;
                }
                if (out[i] != '\n') out[i] = ' ';
                i += 1;
            }
            continue;
        }
        if (c == '\'' or c == '"') {
            const quote = c;
            out[i] = ' ';
            i += 1;
            while (i < out.len) {
                const ch = out[i];
                if (ch == '\\' and i + 1 < out.len) {
                    out[i] = ' ';
                    if (out[i + 1] != '\n') out[i + 1] = ' ';
                    i += 2;
                    continue;
                }
                if (ch != '\n') out[i] = ' ';
                i += 1;
                if (ch == quote) break;
            }
            continue;
        }
        if (c == '`') {
            out[i] = ' ';
            i += 1;
            i = scanTemplateStatic(out, i, &template_expr_depths, &template_depth);
            continue;
        }
        if (template_depth > 0) {
            if (c == '{') {
                template_expr_depths[template_depth - 1] += 1;
            } else if (c == '}') {
                if (template_expr_depths[template_depth - 1] == 0) {
                    out[i] = ' ';
                    template_depth -= 1;
                    i += 1;
                    i = scanTemplateStatic(out, i, &template_expr_depths, &template_depth);
                    continue;
                }
                template_expr_depths[template_depth - 1] -= 1;
            }
        }
        i += 1;
    }
    return out;
}

fn scanTemplateStatic(
    buf: []u8,
    start: usize,
    expr_depths: *[16]usize,
    template_depth: *usize,
) usize {
    var i = start;
    while (i < buf.len) {
        const ch = buf[i];
        if (ch == '\\' and i + 1 < buf.len) {
            buf[i] = ' ';
            if (buf[i + 1] != '\n') buf[i + 1] = ' ';
            i += 2;
            continue;
        }
        if (ch == '$' and i + 1 < buf.len and buf[i + 1] == '{') {
            buf[i] = ' ';
            buf[i + 1] = ' ';
            if (template_depth.* < expr_depths.len) {
                expr_depths[template_depth.*] = 0;
                template_depth.* += 1;
            }
            return i + 2;
        }
        if (ch != '\n') buf[i] = ' ';
        i += 1;
        if (ch == '`') return i;
    }
    return i;
}

fn collectBrowserPageHandles(code: []const u8, handles: *[16][]const u8, count: *usize) void {
    var i: usize = 0;
    while (i < code.len) {
        if (!isJsIdentStart(code[i])) {
            i += 1;
            continue;
        }
        const tok_start = i;
        while (i < code.len and isJsIdentContinue(code[i])) : (i += 1) {}
        const tok = code[tok_start..i];

        const prev_non_ws = previousNonWsByte(code, tok_start);
        if (prev_non_ws == '.') continue;

        var var_name: []const u8 = "";
        var cursor = i;
        if (std.mem.eql(u8, tok, "const") or std.mem.eql(u8, tok, "let") or std.mem.eql(u8, tok, "var")) {
            cursor = skipWs(code, cursor);
            if (cursor >= code.len or !isJsIdentStart(code[cursor])) continue;
            const name_start = cursor;
            while (cursor < code.len and isJsIdentContinue(code[cursor])) : (cursor += 1) {}
            var_name = code[name_start..cursor];
        } else {
            var_name = tok;
        }

        cursor = skipWs(code, cursor);
        if (cursor >= code.len or code[cursor] != '=') continue;
        // Skip `==` / `===` / `=>`.
        if (cursor + 1 < code.len and (code[cursor + 1] == '=' or code[cursor + 1] == '>')) continue;
        const rhs_start = cursor + 1;
        const rhs_end = findStatementEnd(code, rhs_start);
        const rhs = code[rhs_start..rhs_end];
        if (containsBrowserHandleCall(rhs)) {
            appendUniqueHandle(handles, count, var_name);
        }
    }
}

fn containsBrowserHandleCall(rhs: []const u8) bool {
    return std.mem.find(u8, rhs, "browser.open(") != null or
        std.mem.find(u8, rhs, "browser.page(") != null;
}

fn findStatementEnd(code: []const u8, start: usize) usize {
    var i = start;
    var paren_depth: usize = 0;
    var bracket_depth: usize = 0;
    var brace_depth: usize = 0;
    while (i < code.len) : (i += 1) {
        switch (code[i]) {
            '(' => paren_depth += 1,
            ')' => if (paren_depth > 0) {
                paren_depth -= 1;
            },
            '[' => bracket_depth += 1,
            ']' => if (bracket_depth > 0) {
                bracket_depth -= 1;
            },
            '{' => brace_depth += 1,
            '}' => {
                if (brace_depth == 0 and paren_depth == 0 and bracket_depth == 0) return i;
                if (brace_depth > 0) brace_depth -= 1;
            },
            ';' => if (paren_depth == 0 and bracket_depth == 0 and brace_depth == 0) return i,
            '\n' => if (paren_depth == 0 and bracket_depth == 0 and brace_depth == 0) {
                if (startsStatementAt(code, skipWs(code, i + 1))) return i;
            },
            else => {},
        }
    }
    return code.len;
}

fn startsStatementAt(code: []const u8, pos: usize) bool {
    if (pos >= code.len) return true;
    if (!isJsIdentStart(code[pos])) return false;
    var end = pos;
    while (end < code.len and isJsIdentContinue(code[end])) : (end += 1) {}
    const kw = code[pos..end];
    for ([_][]const u8{ "const", "let", "var", "return", "if", "for", "while", "try", "catch", "finally", "throw" }) |keyword| {
        if (std.mem.eql(u8, kw, keyword)) return true;
    }
    return false;
}

fn appendUniqueHandle(handles: *[16][]const u8, count: *usize, name: []const u8) void {
    if (name.len == 0 or count.* >= handles.len) return;
    for (handles[0..count.*]) |existing| {
        if (std.mem.eql(u8, existing, name)) return;
    }
    handles[count.*] = name;
    count.* += 1;
}

fn findInvalidPageHandleMember(code: []const u8, handles: []const []const u8) ?InvalidPageMember {
    var i: usize = 0;
    while (i < code.len) {
        if (!isJsIdentStart(code[i])) {
            i += 1;
            continue;
        }
        const ident_start = i;
        while (i < code.len and isJsIdentContinue(code[i])) : (i += 1) {}
        const ident = code[ident_start..i];
        if (previousNonWsByte(code, ident_start) == '.') continue;
        if (!isInHandles(handles, ident)) continue;

        var cursor = skipWs(code, i);
        if (cursor < code.len and code[cursor] == '?') {
            cursor += 1;
        }
        if (cursor >= code.len or code[cursor] != '.') continue;
        cursor = skipWs(code, cursor + 1);
        if (cursor >= code.len or !isJsIdentStart(code[cursor])) continue;
        const member_start = cursor;
        while (cursor < code.len and isJsIdentContinue(code[cursor])) : (cursor += 1) {}
        const member = code[member_start..cursor];
        if (std.mem.eql(u8, member, "url") or std.mem.eql(u8, member, "title")) {
            return .{ .handle = ident, .member = member };
        }
    }
    return null;
}

fn isInHandles(handles: []const []const u8, ident: []const u8) bool {
    for (handles) |handle| {
        if (std.mem.eql(u8, handle, ident)) return true;
    }
    return false;
}

fn skipWs(code: []const u8, start: usize) usize {
    var i = start;
    while (i < code.len and std.ascii.isWhitespace(code[i])) : (i += 1) {}
    return i;
}

fn previousNonWsByte(code: []const u8, index: usize) ?u8 {
    var i = index;
    while (i > 0) {
        i -= 1;
        if (!std.ascii.isWhitespace(code[i])) return code[i];
    }
    return null;
}

pub fn hasBrowserTaskSignal(prompt: []const u8) bool {
    const clean = @import("request_routing.zig").userRequestText(prompt);
    if (clean.len == 0) return false;
    return containsAnyIgnoreCase(clean, &.{
        "browseros",
        "browseros-neo",
        "browseros neo",
        "browser neo",
        "use the browser",
        "in the browser",
        "in my browser",
        "http://",
        "https://",
        "www.",
        "browser",
        "linkedin",
        "easy apply",
        "job board",
        "website",
        "webpage",
        "web page",
        "open url",
    });
}

fn hasBoundBrowserSkill(skill_bindings: []const skill_invocation.ExplicitBinding) bool {
    for (skill_bindings) |binding| {
        if (std.ascii.eqlIgnoreCase(binding.name, "browseros-neo")) return true;
    }
    return false;
}

/// Returns concise run-first browser guidance for interactive and `fx ask` turns
/// when a browser task is detected or `browseros-neo` is bound.
pub fn browserHostGuidance(
    prompt: []const u8,
    skill_bindings: []const skill_invocation.ExplicitBinding,
) []const u8 {
    if (!hasBoundBrowserSkill(skill_bindings) and !hasBrowserTaskSignal(prompt)) return "";
    if (@import("../agent/runtime/completion_review.zig").isReadOnlyBrowserLookupRequest(prompt)) {
        return "<omos_browser_guidance>\n" ++
            readonly_browser_lookup_guidance ++
            "</omos_browser_guidance>";
    }
    return "<omos_browser_guidance>\n" ++
        browser_execution_guidance ++
        "</omos_browser_guidance>";
}

fn containsAnyIgnoreCase(haystack: []const u8, needles: []const []const u8) bool {
    for (needles) |needle| {
        if (containsIgnoreCase(haystack, needle)) return true;
    }
    return false;
}

fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    var index: usize = 0;
    while (index + needle.len <= haystack.len) : (index += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[index .. index + needle.len], needle)) return true;
    }
    return false;
}

test "deliverable classification distinguishes browser and operational tasks from coding" {
    try std.testing.expectEqual(
        request_plan.Capability.general_task,
        classifyDeliverable("Use the browseros-neo skill. Use BrowserOS Neo at http://127.0.0.1:8954/ to complete 85 new applications and save JSON receipts.").?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.general_task,
        classifyDeliverable("Read https://mikeajijola.com and save 50 prospects to documents/prospects.json.").?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.coding_task,
        classifyDeliverable("Refactor src/core/workspace/definition.zig and run zig build test.").?,
    );
}

test "deliverable classification selects job_application for application work" {
    inline for (.{
        "Apply to jobs on LinkedIn Easy Apply and save JSON receipts",
        "Submit job applications through the job board using BrowserOS Neo",
        "Tailor a CV for each job posting and record confirmations",
        "Use the browseros-neo skill to apply for contract roles outside IR35",
    }) |prompt| {
        try std.testing.expectEqual(request_plan.Capability.job_application, classifyDeliverable(prompt).?);
    }
    try std.testing.expectEqual(
        request_plan.Capability.coding_task,
        classifyDeliverable("I want you to develop a capability similar to job applications for grant applications").?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.coding_task,
        classifyDeliverable("I want you to develop the capabilitu similar to job applications for grant aplications").?,
    );
    try std.testing.expectEqual(
        request_plan.Capability.general_task,
        classifyDeliverable("Yeah but i'm talking about grant applications").?,
    );
}

test "prompt skill binding disambiguates duplicate skills in favor of workspace root" {
    const alloc = std.testing.allocator;
    const skills = [_]skill_contract.Skill{
        .{ .name = "browseros-neo", .description = "global", .path = "/Users/example/.agents/skills/browseros-neo", .source = .workspace_agents },
        .{ .name = "browseros-neo", .description = "project", .path = "/Users/example/project/skills/browseros-neo", .source = .workspace_shared },
    };
    const bindings = try resolvePromptSkillBindings(
        alloc,
        "Use the browseros-neo skill to open http://127.0.0.1:8080/",
        "/Users/example/project",
        &skills,
    );
    defer {
        for (bindings) |binding| {
            alloc.free(binding.name);
            alloc.free(binding.path);
        }
        alloc.free(bindings);
    }
    try std.testing.expectEqual(@as(usize, 1), bindings.len);
    try std.testing.expectEqualStrings("browseros-neo", bindings[0].name);
    try std.testing.expectEqualStrings("/Users/example/project/skills/browseros-neo", bindings[0].path);
}

test "capability scoring uses declaration ranking weights and selects native realisation" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);
    const capabilities = model.items(model.spec(declaration.value), "capabilities");
    const scored = try scoreCapability(
        alloc,
        null,
        declaration,
        capabilities[0],
        "Use BrowserOS Neo to send 7 meeting requests",
        "trunk",
    );
    try std.testing.expectEqualStrings("general_task_native", scored.realisation);
    try std.testing.expect(scored.ranking.score >= 0.8);
}

test "prompt skill binding auto-binds browseros-neo for expanded browser triggers" {
    const alloc = std.testing.allocator;
    const skills = [_]skill_contract.Skill{
        .{ .name = "browseros-neo", .description = "browser", .path = "/tmp/skills/browseros-neo", .source = .workspace_shared },
    };
    for ([_][]const u8{
        "Open my browser and check notifications",
        "Search LinkedIn for contract engineers",
        "Submit Easy Apply applications for UK contracts",
        "Check the job board listings",
        "Inspect the company website for contact details",
        "Read this webpage and summarize",
    }) |prompt| {
        const bindings = try resolvePromptSkillBindings(alloc, prompt, "/tmp", &skills);
        defer {
            for (bindings) |binding| {
                alloc.free(binding.name);
                alloc.free(binding.path);
            }
            alloc.free(bindings);
        }
        try std.testing.expectEqual(@as(usize, 1), bindings.len);
        try std.testing.expectEqualStrings("browseros-neo", bindings[0].name);
    }

    const coding_bindings = try resolvePromptSkillBindings(
        alloc,
        "Refactor src/core/workspace/definition.zig and run zig build test.",
        "/tmp",
        &skills,
    );
    defer alloc.free(coding_bindings);
    try std.testing.expectEqual(@as(usize, 0), coding_bindings.len);
}

test "browserHostGuidance and buildExecutionGuidance emit run-first browser guidance" {
    const alloc = std.testing.allocator;
    try std.testing.expectEqualStrings("", browserHostGuidance("Refactor src/main.zig", &.{}));

    const from_prompt = browserHostGuidance("Apply via LinkedIn Easy Apply", &.{});
    try std.testing.expect(std.mem.indexOf(u8, from_prompt, "<omos_browser_guidance>") != null);
    try std.testing.expect(std.mem.indexOf(u8, from_prompt, "mcp_browseros-neo_run") != null);

    const bound = [_]skill_invocation.ExplicitBinding{.{ .name = "browseros-neo", .path = "/tmp/skills/browseros-neo" }};
    const from_binding = browserHostGuidance("Continue the task", &bound);
    try std.testing.expect(std.mem.indexOf(u8, from_binding, "mcp_browseros-neo_run") != null);

    const exec_guidance = try buildExecutionGuidance(
        alloc,
        "general_task",
        "general_task_native",
        .{ .relevance = 0.9, .precedent = 0.8, .evidence = 1.0, .recency = 0.8, .score = 0.88 },
        &.{},
        "Check the job board webpage",
    );
    defer alloc.free(exec_guidance);
    try std.testing.expect(std.mem.indexOf(u8, exec_guidance, "mcp_browseros-neo_run") != null);
}

test "browser execution guidance uses Codex-style parallel tactics without single-tab throttles" {
    const guidance = browser_execution_guidance;
    try std.testing.expect(std.mem.indexOf(u8, guidance, "browser.page(id)") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "Promise.all") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "evaluateInPage") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "saveHelper") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "UP TO 5 PARALLEL TABS") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "OWN tab") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "finally") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "page.screenshot()") != null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "Single-tab reuse") == null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "5 items per") == null);
    try std.testing.expect(std.mem.indexOf(u8, guidance, "Do NOT open many tabs") == null);
    try std.testing.expect(std.mem.find(u8, guidance, "SKIP calling `mcp_browseros-neo_name_session`") != null);
    try std.testing.expect(std.mem.find(u8, guidance, "text.slice(0, 4000)") != null);

    const lookup_guidance = browserHostGuidance(
        "Using your BrowserOS neo browser, open https://www.gov.uk/check-uk-visa and tell me the page heading.",
        &.{},
    );
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "One-shot read-only lookup") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "browser.pages.list()") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "existing.pageId") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "/^#\\s+/") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "return { url, h1, headings, excerpt: text.slice(0, 4000) }") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "await page.info()") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "NEVER access `page.url`") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "NEVER call `page.snapshot()` or `page.evaluateInPage()`") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "NEVER call `browser.open(url)` a second time") != null);
    try std.testing.expect(std.mem.find(u8, lookup_guidance, "Signed-in LinkedIn people search") == null);
    try std.testing.expect(lookup_guidance.len < guidance.len);

    // System prompt and run-tool prefixes match the same verified SDK contract.
    const system_prompt = @import("../../builtins/context.zig").gateway_system_prompt;
    try std.testing.expect(std.mem.find(u8, system_prompt, "browser.pages.list()") != null);
    try std.testing.expect(std.mem.find(u8, system_prompt, "existing.pageId") != null);
    try std.testing.expect(std.mem.find(u8, system_prompt, "return { url, h1, headings, excerpt: text.slice(0, 4000) }") != null);
    try std.testing.expect(std.mem.find(u8, system_prompt, "await page.info()") != null);
    try std.testing.expect(std.mem.find(u8, system_prompt, "never access `page.url`") != null);
    try std.testing.expect(std.mem.find(u8, readonly_browser_run_tool_prefix, "return { url, h1, headings, excerpt: text.slice(0, 4000) }") != null);
    try std.testing.expect(std.mem.find(u8, general_browser_run_tool_prefix, "await page.info()") != null);
}

test "decorateBrowserRunDynamicTools prepends verified SDK contract only to browser run tools" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const DynamicTool = @import("../agent/stream_provider.zig").DynamicFunctionTool;

    const non_browser = [_]DynamicTool{.{
        .name = "mcp_docs_search",
        .description = "Search docs.",
        .input_schema = .null,
    }};
    const unchanged = try decorateBrowserRunDynamicTools(alloc, &non_browser, true);
    try std.testing.expect(unchanged.ptr == (&non_browser).ptr);

    const mixed = [_]DynamicTool{
        .{ .name = "mcp_browseros-neo_run", .description = "Run browser SDK script.", .input_schema = .null },
        .{ .name = "mcp_browseros-neo_read_output", .description = "Read output part.", .input_schema = .null },
    };
    const readonly_decorated = try decorateBrowserRunDynamicTools(alloc, &mixed, true);
    try std.testing.expect(std.mem.startsWith(u8, readonly_decorated[0].description, readonly_browser_run_tool_prefix));
    try std.testing.expect(std.mem.endsWith(u8, readonly_decorated[0].description, "Run browser SDK script."));
    try std.testing.expectEqualStrings("Read output part.", readonly_decorated[1].description);

    const general_decorated = try decorateBrowserRunDynamicTools(alloc, &mixed, false);
    try std.testing.expect(std.mem.startsWith(u8, general_decorated[0].description, general_browser_run_tool_prefix));
}

test "validateBrowserRunScript rejects nonexistent page.url and page.title before opening tabs while allowing valid SDK calls" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    // Failing scripts observed in live runs: accessing page.url / page.title on
    // a handle bound from browser.open() or browser.page() fails pre-flight.
    const invalid_calls = [_][]const u8{
        "{\"code\":\"const page = await browser.open(\\\"https://example.com/guide\\\");\\nconst heading = await page.evaluateInPage(() => document.querySelector(\\\"h1\\\")?.innerText);\\nreturn { heading, url: page.url };\"}",
        "{\"code\":\"const page = await browser.open('https://example.com/guide');\\nconst snapshot = await page.snapshot();\\nreturn { url: page.url, snapshotText: snapshot.text.slice(0, 500) };\"}",
        "{\"code\":\"const tab = browser.page(3); return { u: tab.url(), t: tab.title() };\"}",
        "{\"code\":\"const page = existing ? browser.page(existing.pageId) : await browser.open(url); return { t: page?.title };\"}",
        "{\"code\":\"const page = await browser.open(url); return `visited ${page.url}`;\"}",
    };
    for (invalid_calls) |args| {
        const failure = try validateBrowserRunScript(alloc, "mcp_browseros-neo_run", args);
        try std.testing.expect(failure != null);
        try std.testing.expect(std.mem.find(u8, failure.?, "await page.info()") != null);
    }

    // Valid one-shot and multi-step scripts pass cleanly (including p.url on
    // browser.pages.list(), info.url/title on page.info(), snap.url on
    // page.snapshot(), semicolon-less JS, string literals, and nested objects).
    const valid_calls = [_][]const u8{
        "{\"code\":\"const url = 'https://example.com/guide'; const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url)); const page = existing ? browser.page(existing.pageId) : await browser.open(url); const text = await page.read(); const lines = text.split('\\\\n').map(l => l.trim()); const h1 = lines.find(l => /^#\\\\s+/.test(l)) || null; const headings = lines.filter(l => /^#{1,3}\\\\s+/.test(l)).slice(0, 12); return { url, h1, headings, excerpt: text.slice(0, 4000) };\"}",
        "{\"code\":\"const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url))\\nconst page = existing ? browser.page(existing.pageId) : await browser.open(url)\\nconst info = await page.info()\\nreturn { id: page.id, url: info.url, title: info.title, prev: existing?.url }\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); const snap = await page.snapshot(); return { url: snap.url, note: 'avoid page.url' };\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); const obj = { page: { url: 'ok' } }; return { v: obj.page.url, text: await page.read() };\"}",
    };
    for (valid_calls) |args| {
        try std.testing.expectEqual(@as(?[]const u8, null), try validateBrowserRunScript(alloc, "mcp_browseros-neo_run", args));
    }

    // Non-browser tools are never inspected.
    try std.testing.expectEqual(
        @as(?[]const u8, null),
        try validateBrowserRunScript(alloc, "shell", "{\"code\":\"const page = await browser.open(u); return page.url;\"}"),
    );
}

test "resolveCapabilityId resolves read-only live browser lookups deterministically without classifier round-trip" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    // Even when a URL contains domain or job-board keywords, strictly read-only
    // lookups resolve deterministically to general_task without invoking company
    // capability selection or misclassifying as job_application/coding_task.
    for ([_][]const u8{
        "Using your BrowserOS neo browser, open https://example.com/guide and tell me the page heading.",
        "Using your BrowserOS neo browser, open https://www.gov.uk/skilled-worker-visa and tell me the page heading.",
        "Using your BrowserOS neo browser, open https://example.com/job-board and tell me the page heading.",
    }) |prompt| {
        const resolved = resolveCapabilityId(alloc, declaration, null, prompt).?;
        try std.testing.expectEqualStrings("general_task", resolved.capability_id);
        try std.testing.expectEqual(request_plan.Capability.general_task, resolved.builtin.?);
        try std.testing.expectEqual(request_plan.Capability.general_task, resolveCapability(null, prompt).?);
    }
}

test "findExistingRealisationForTask recycles a declared native realisation" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    const existing = try findExistingRealisationForTask(
        alloc,
        null,
        declaration,
        "Apply via LinkedIn Easy Apply and save JSON receipts",
        .general_task,
        "trunk",
        &.{},
        "",
    );
    try std.testing.expect(existing != null);
    try std.testing.expectEqualStrings("general_task", existing.?.capability);
    try std.testing.expectEqualStrings("general_task_native", existing.?.realisation);
}

test "findExistingRealisationForTask returns null when no capability covers the work" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    // Empty prompt resolves no capability, so the map has nothing to recycle.
    const existing = try findExistingRealisationForTask(
        alloc,
        null,
        declaration,
        "   ",
        null,
        "trunk",
        &.{},
        "",
    );
    try std.testing.expect(existing == null);
}

test "durable contract gate recycles realisations unless background is explicit" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);
    const existing = try findExistingRealisationForTask(
        alloc,
        null,
        declaration,
        "Refactor src/core/agent/runtime/orchestrator.zig",
        .coding_task,
        "trunk",
        &.{},
        "",
    );
    try std.testing.expect(existing != null);

    // A plain chat message reuses the existing realisation: no new contract.
    try std.testing.expect(!shouldCreateDurableContract("Refactor the orchestrator gate", existing));
    // A capability-map miss for non-trivial work needs a durable contract.
    try std.testing.expect(shouldCreateDurableContract("Investigate a novel capability", null));
    // Explicit background intent overrides recycling.
    try std.testing.expect(shouldCreateDurableContract("Keep working on this in the background until it is done", existing));
    try std.testing.expect(shouldCreateDurableContract("Schedule this", existing));
}

test "realisation resource resolution derives required tools and declared skills from omos.json" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    const job_tools = try requiredToolsForRealisation(alloc, declaration, "job_application_browser");
    try std.testing.expectEqual(@as(usize, 4), job_tools.len);
    try std.testing.expectEqualStrings("native shell", job_tools[0]);
    try std.testing.expectEqualStrings("read_file", job_tools[1]);
    try std.testing.expectEqualStrings("write_file", job_tools[2]);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", job_tools[3]);

    const job_skills = try declaredSkillsForRealisation(alloc, declaration, "job_application_browser");
    try std.testing.expectEqual(@as(usize, 1), job_skills.len);
    try std.testing.expectEqualStrings("browseros-neo", job_skills[0]);

    const general_tools = try requiredToolsForRealisation(alloc, declaration, "general_task_native");
    try std.testing.expectEqual(@as(usize, 0), general_tools.len);

    const unknown_tools = try requiredToolsForRealisation(alloc, declaration, "nonexistent_realisation");
    try std.testing.expectEqual(@as(usize, 0), unknown_tools.len);
}

test "assignForGoal populates realisation required_tools and portable skill bindings for job_application" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    const skills = [_]skill_contract.Skill{
        .{ .name = "browseros-neo", .description = "browser", .path = "/Users/example/project/skills/browseros-neo", .source = .workspace_shared },
        .{ .name = "cv-tailor", .description = "cv", .path = "/Users/example/project/skills/cv-tailor", .source = .workspace_shared },
    };

    const assignment = try assignForGoal(
        alloc,
        null,
        declaration,
        "Tailor a CV using cv-tailor and submit outside IR35 job applications",
        null,
        "trunk",
        "/Users/example/project",
        &skills,
    );
    try std.testing.expectEqualStrings("job_application", assignment.capability);
    try std.testing.expectEqualStrings("job_application_browser", assignment.realisation);
    try std.testing.expectEqual(@as(usize, 4), assignment.required_tools.len);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", assignment.required_tools[3]);
    try std.testing.expectEqual(@as(usize, 2), assignment.skill_bindings.len);

    const persisted = try assignment.persistedSkillBindings(alloc);
    try std.testing.expectEqual(@as(usize, 2), persisted.len);
    try std.testing.expectEqualStrings("browseros-neo", persisted[0]);
    try std.testing.expectEqualStrings("cv-tailor", persisted[1]);

    // Even with no local skill catalog, declared realisation skills are still persisted.
    const no_catalog = try assignForGoal(
        alloc,
        null,
        declaration,
        "Apply for outside IR35 contract roles",
        null,
        "trunk",
        "",
        &.{},
    );
    const no_catalog_skills = try no_catalog.persistedSkillBindings(alloc);
    try std.testing.expectEqual(@as(usize, 1), no_catalog_skills.len);
    try std.testing.expectEqualStrings("browseros-neo", no_catalog_skills[0]);
}

test "job_application assignment produces typed ExecutionGuidance with canonical required_tools and skill_bindings" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const declaration = try model.parse(alloc, model.seed);

    const skills = [_]skill_contract.Skill{
        .{ .name = "browseros-neo", .description = "global", .path = "/Users/example/.agents/skills/browseros-neo", .source = .workspace_agents },
        .{ .name = "browseros-neo", .description = "project", .path = "/Users/example/project/skills/browseros-neo", .source = .workspace_shared },
    };

    const assignment = try assignForGoal(
        alloc,
        null,
        declaration,
        "Apply to outside IR35 contract roles via LinkedIn Easy Apply",
        null,
        "trunk",
        "/Users/example/project",
        &skills,
    );
    const typed = assignment.execution_guidance;
    try std.testing.expectEqualStrings("job_application", typed.capability);
    try std.testing.expectEqualStrings("job_application_browser", typed.realisation_id);
    try std.testing.expectEqual(@as(usize, 4), typed.required_tools.len);
    try std.testing.expectEqualStrings("shell", typed.required_tools[0]);
    try std.testing.expectEqualStrings("read_file", typed.required_tools[1]);
    try std.testing.expectEqualStrings("write_file", typed.required_tools[2]);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", typed.required_tools[3]);
    try std.testing.expectEqual(@as(usize, 1), typed.skill_bindings.len);
    try std.testing.expectEqualStrings("browseros-neo", typed.skill_bindings[0]);
    try std.testing.expectEqual(@as(usize, 1), typed.resolved_skills.len);
    try std.testing.expectEqualStrings("/Users/example/project/skills/browseros-neo", typed.resolved_skills[0].path);
    try std.testing.expectEqualStrings(assignment.guidance, typed.text);
    try std.testing.expect(std.mem.find(u8, typed.text, "realisation=\"job_application_browser\"") != null);

    // Non-specialist general_task keeps empty required_tools and skill_bindings.
    const general = try assignForGoal(
        alloc,
        null,
        declaration,
        "Summarize the quarterly report",
        null,
        "trunk",
        "/Users/example/project",
        &skills,
    );
    try std.testing.expectEqualStrings("general_task_native", general.execution_guidance.realisation_id);
    try std.testing.expectEqual(@as(usize, 0), general.execution_guidance.required_tools.len);
    try std.testing.expectEqual(@as(usize, 0), general.execution_guidance.skill_bindings.len);
}

test "resolveSkillBindingsByNames resolves persisted portable skill names to workspace-local paths" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const skills = [_]skill_contract.Skill{
        .{ .name = "browseros-neo", .description = "global", .path = "/Users/example/.agents/skills/browseros-neo", .source = .workspace_agents },
        .{ .name = "browseros-neo", .description = "local", .path = "/Users/example/project/skills/browseros-neo", .source = .workspace_shared },
    };

    const resolved = try resolveSkillBindingsByNames(
        alloc,
        &.{ "browseros-neo", "missing-skill" },
        &.{},
        "/Users/example/project",
        &skills,
    );
    try std.testing.expectEqual(@as(usize, 1), resolved.len);
    try std.testing.expectEqualStrings("browseros-neo", resolved[0].name);
    try std.testing.expectEqualStrings("/Users/example/project/skills/browseros-neo", resolved[0].path);

    // Deduplicates when already bound and keeps existing explicit paths.
    const deduped = try resolveSkillBindingsByNames(
        alloc,
        &.{"browseros-neo"},
        resolved,
        "/Users/example/project",
        &skills,
    );
    try std.testing.expectEqual(@as(usize, 1), deduped.len);
}
