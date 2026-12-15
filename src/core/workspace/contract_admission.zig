//! Resolve conversational references before creating execution state. Selection
//! is durable workspace data; classifiers interpret intent, never prove outcomes.
const std = @import("std");
const workspace = @import("fossil_workspace.zig");
const channels = @import("contract_channels.zig");
const classification = @import("classification.zig");
const model = @import("definition.zig");
const types = @import("../shared/types.zig");

pub const Admission = struct {
    response: ?[]const u8 = null,
    task: ?[]const u8 = null,
    continuing: bool = false,
    new_goal: ?[]const u8 = null,
    independent: bool = false,
    unresolved_task: ?[]const u8 = null,
    lookup_task: ?[]const u8 = null,
};
const Focus = struct { kind: []const u8 = "contract_selection", task: ?[]const u8, pending: bool = false };
const Intent = channels.Intent;

fn focusKey(manager: workspace.Manager, session: []const u8) ![]const u8 {
    return manager.alloc.print("selection-{s}", .{try workspace.hash(manager.alloc, session)});
}
fn saveFocus(manager: workspace.Manager, session: []const u8, task: ?[]const u8, pending: bool) !void {
    const id = try focusKey(manager, session);
    const raw = try manager.communication(id);
    const bytes = try std.json.Stringify.valueAlloc(manager.alloc, Focus{ .task = task, .pending = pending }, .{});
    if (raw) |previous| if (std.mem.eql(u8, previous, bytes)) return;
    try manager.saveCommunications(&.{.{ .key = id, .expected = if (raw) |previous| try workspace.hash(manager.alloc, previous) else null, .content = bytes }});
}
pub fn isConversationalGreeting(message: []const u8) bool {
    const clean = @import("request_routing.zig").userRequestText(message);
    const effective = if (clean.len > 0) clean else message;
    const trimmed = std.mem.trim(u8, effective, " \t\r\n!?.");
    for ([_][]const u8{
        "hi",
        "hello",
        "hey",
        "hi there",
        "hello there",
        "hey there",
        "good morning",
        "good afternoon",
        "good evening",
        "how are you",
        "thanks",
        "thank you",
    }) |greeting| {
        if (std.ascii.eqlIgnoreCase(trimmed, greeting)) return true;
    }
    return false;
}

pub fn isBareContinue(message: []const u8) bool {
    const clean = @import("request_routing.zig").userRequestText(message);
    const effective = if (clean.len > 0) clean else message;
    return std.ascii.eqlIgnoreCase(std.mem.trim(u8, effective, " \t\r\n"), "continue");
}

fn containsWordPhraseIgnoreCase(haystack: []const u8, phrase: []const u8) bool {
    if (phrase.len == 0 or haystack.len < phrase.len) return false;
    var i: usize = 0;
    while (i + phrase.len <= haystack.len) : (i += 1) {
        if (!std.ascii.eqlIgnoreCase(haystack[i .. i + phrase.len], phrase)) continue;
        const left_ok = i == 0 or !std.ascii.isAlphanumeric(haystack[i - 1]);
        const right_ok = i + phrase.len == haystack.len or !std.ascii.isAlphanumeric(haystack[i + phrase.len]);
        if (left_ok and right_ok) return true;
    }
    return false;
}

fn hasHexContractId(text: []const u8) bool {
    var run: usize = 0;
    for (text) |byte| {
        if (std.ascii.isHex(byte)) {
            run += 1;
            if (run >= 64) return true;
        } else {
            run = 0;
        }
    }
    return false;
}

/// Returns true when the user sends a short conversational follow-up, resend,
/// retry, or confirmation message (such as "It seems to have expired can you
/// send it again", "Can you send that again?", "Try again", "Resend the link",
/// "Done it", or "Go ahead") that should flow naturally into execution rather
/// than being intercepted by a 4-choice contract disambiguation wall.
pub fn isConversationalFollowUp(message: []const u8) bool {
    const clean = @import("request_routing.zig").userRequestText(message);
    const effective = if (clean.len > 0) clean else message;
    const trimmed = std.mem.trim(u8, effective, " \t\r\n");
    if (trimmed.len == 0 or trimmed.len > 160) return false;
    if (trimmed[0] == '/') return false;
    if (isBareContinue(trimmed)) return false;
    if (hasHexContractId(trimmed)) return false;

    const plain = std.mem.trim(u8, trimmed, " \t\r\n!?.:,;");
    for ([_][]const u8{
        "ok",
        "okay",
        "sure",
        "yes",
        "yep",
        "yeah",
        "yup",
        "alright",
        "all right",
        "go ahead",
        "yes go ahead",
        "yes please",
        "please do",
        "please go ahead",
        "sounds good",
        "looks good",
        "carry on",
        "proceed",
        "done",
        "done it",
        "all done",
        "i'm done",
        "im done",
        "i did it",
        "i've done it",
        "ive done it",
        "finished",
        "completed",
        "submitted",
        "logged in",
        "signed in",
        "verified",
        "try again",
        "please try again",
        "retry",
        "retry it",
        "retry that",
        "again",
        "again please",
        "do it again",
        "run it again",
        "check again",
        "send it again",
        "send that again",
        "can you send it again",
        "can you send that again",
        "please send it again",
        "please send that again",
        "could you send it again",
        "could you send that again",
        "resend",
        "resend it",
        "resend that",
        "resend the link",
        "resend the card",
        "can you resend",
        "can you resend it",
        "can you resend that",
        "please resend",
        "please resend it",
    }) |exact| {
        if (std.ascii.eqlIgnoreCase(plain, exact)) return true;
    }

    if (trimmed.len > 140) return false;

    for ([_][]const u8{
        "send it again",
        "send that again",
        "resend it",
        "resend that",
        "resend the",
        "can you resend",
        "please resend",
        "try again",
        "try that again",
        "send a new link",
        "send a new card",
        "send another link",
        "send another card",
        "fresh link",
        "fresh card",
    }) |cue| {
        if (containsWordPhraseIgnoreCase(trimmed, cue)) return true;
    }

    if (trimmed.len <= 80) {
        var has_scope_change_cue = false;
        for ([_][]const u8{
            "amend",
            "change",
            "instead",
            "requirements",
            "separate",
            "new contract",
            "new task",
        }) |blocker| {
            if (containsWordPhraseIgnoreCase(trimmed, blocker)) {
                has_scope_change_cue = true;
                break;
            }
        }
        if (!has_scope_change_cue) {
            for ([_][]const u8{
                "done it",
                "i did it",
                "i've done it",
                "ive done it",
                "i logged in",
                "i signed in",
                "i've logged in",
                "i've signed in",
                "ive logged in",
                "ive signed in",
                "i submitted",
                "completed the captcha",
                "go ahead",
            }) |cue| {
                if (containsWordPhraseIgnoreCase(trimmed, cue)) return true;
            }
        }
    }

    if (trimmed.len <= 100 and containsWordPhraseIgnoreCase(trimmed, "expired")) {
        for ([_][]const u8{
            "draft",
            "review",
            "write",
            "analyze",
            "analyse",
            "lease",
            "agreement",
            "warranty",
            "policy",
            "contract",
            "visa",
        }) |doc_word| {
            if (containsWordPhraseIgnoreCase(trimmed, doc_word)) return false;
        }
        for ([_][]const u8{
            "it",
            "that",
            "link",
            "card",
            "code",
            "otp",
            "login",
            "session",
            "token",
            "page",
        }) |ref_word| {
            if (containsWordPhraseIgnoreCase(trimmed, ref_word)) return true;
        }
    }

    return false;
}

/// Produce a clean, single-line human-readable task title (up to 60 bytes,
/// valid UTF-8, stripped of internal XML wrappers) so user-facing prompts never
/// dump raw 64-char SHA-256 contract hashes. Caller owns the returned slice.
pub fn humanTaskTitle(alloc: std.mem.Allocator, raw_objective: []const u8) ![]u8 {
    const clean = @import("request_routing.zig").userRequestText(raw_objective);
    const source = if (clean.len > 0) clean else raw_objective;

    var collapsed: std.ArrayList(u8) = .empty;
    errdefer collapsed.deinit(alloc);
    var in_space = true;
    for (source) |byte| {
        if (std.ascii.isWhitespace(byte)) {
            if (!in_space) {
                try collapsed.append(alloc, ' ');
                in_space = true;
            }
        } else {
            const safe_byte: u8 = if (byte == '"') '\'' else byte;
            try collapsed.append(alloc, safe_byte);
            in_space = false;
        }
    }
    const trimmed = std.mem.trim(u8, collapsed.items, " \t\r\n'");
    if (trimmed.len == 0) {
        collapsed.deinit(alloc);
        return alloc.dupe(u8, "");
    }
    const max_len: usize = 60;
    if (trimmed.len <= max_len) {
        const owned = try alloc.dupe(u8, trimmed);
        collapsed.deinit(alloc);
        return owned;
    }

    const body_limit: usize = max_len - 3;
    var cut: usize = @min(trimmed.len, body_limit);
    while (cut > 0 and !std.unicode.utf8ValidateSlice(trimmed[0..cut])) {
        cut -= 1;
    }
    if (std.mem.findScalarLast(u8, trimmed[0..cut], ' ')) |space_pos| {
        if (space_pos >= 24) cut = space_pos;
    }
    const prefix_slice = std.mem.trimEnd(u8, trimmed[0..cut], " \t\r\n.,;:-");
    const owned = try alloc.print("{s}...", .{prefix_slice});
    collapsed.deinit(alloc);
    return owned;
}

pub fn formatDisambiguationPrompt(alloc: std.mem.Allocator, raw_objective: []const u8) ![]u8 {
    const title = try humanTaskTitle(alloc, raw_objective);
    defer alloc.free(title);
    if (title.len == 0) {
        return alloc.dupe(
            u8,
            "For your current task, would you like a status update, to continue it, to change the requirements, or to start something new?",
        );
    }
    return alloc.print(
        "For your task \"{s}\", would you like a status update, to continue it, to change the requirements, or to start something new?",
        .{title},
    );
}

fn isCompletedAndPublished(manager: workspace.Manager, task: workspace.Task) !bool {
    return task.state == .accepted and !try manager.publicationPending(task);
}

/// Returns true when the prompt asks for a fresh live external browser or web
/// lookup (read-only browser inspection of an external URL or live page without
/// requesting a workspace file deliverable or state mutation). Completed
/// contracts for such live lookups must never short-circuit fresh execution.
pub fn isLiveExternalLookupRequest(message: []const u8) bool {
    return @import("../agent/runtime/completion_review.zig").isReadOnlyBrowserLookupRequest(message);
}

fn sameRequest(a: []const u8, b: []const u8) bool {
    if (isConversationalGreeting(a)) return false;
    const routing = @import("request_routing.zig");
    const clean_a = routing.userRequestText(a);
    const clean_b = routing.userRequestText(b);
    var left = std.mem.tokenizeAny(u8, if (clean_a.len > 0) clean_a else a, " \t\r\n");
    var right = std.mem.tokenizeAny(u8, if (clean_b.len > 0) clean_b else b, " \t\r\n");
    while (left.next()) |word| if (!std.ascii.eqlIgnoreCase(word, right.next() orelse return false)) return false;
    return right.next() == null;
}

/// A retained contract considered for recycling rather than minting a duplicate
/// durable contract. Carries optional specialist metadata when present on the
/// persisted contract; matching a candidate never grants tool permissions.
pub const RecyclableCandidate = struct {
    id: []const u8,
    objective: []const u8,
    scope: []const u8,
    completed: bool = false,
    isolated: bool = false,
    capability_id: ?[]const u8 = null,
    realisation_id: ?[]const u8 = null,
    required_tools: []const []const u8 = &.{},
    skill_bindings: []const []const u8 = &.{},

    pub fn fromTask(task: workspace.Task) RecyclableCandidate {
        return .{
            .id = task.id,
            .objective = task.definition.objective,
            .scope = task.project_root,
            .completed = task.state == .accepted or task.state == .publication_pending or task.state == .conflict,
            .isolated = task.authority != null or task.parent_task_id != null,
            .capability_id = if (task.model_basis) |basis| basis.capability else null,
            .realisation_id = task.definition.realisation_id,
            .required_tools = task.definition.required_tools,
            .skill_bindings = task.definition.skill_bindings,
        };
    }
};

pub const RecycleRequest = struct {
    capability_id: ?[]const u8 = null,
    realisation_id: ?[]const u8 = null,
};

fn trimmedNonEmpty(value: ?[]const u8) ?[]const u8 {
    const raw = value orelse return null;
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    return if (trimmed.len > 0) trimmed else null;
}

fn effectiveCapability(capability_id: ?[]const u8, realisation_id: ?[]const u8) ?[]const u8 {
    if (trimmedNonEmpty(realisation_id)) |real| {
        if (std.mem.startsWith(u8, real, "job_application")) return "job_application";
        if (std.mem.startsWith(u8, real, "coding_task")) return "coding_task";
    }
    if (trimmedNonEmpty(capability_id)) |cap| return cap;
    if (trimmedNonEmpty(realisation_id)) |real| {
        if (std.mem.startsWith(u8, real, "general_task")) return "general_task";
    }
    return null;
}

/// Generic host realisations (`general_task_native`, `coding_task_native`) cover
/// arbitrary unrelated requests unless they carry explicit specialist bindings,
/// so they still require `sameRequest`. Dedicated specialist realisations (such
/// as `job_application_browser`) represent a concrete workflow recipe and can
/// be recycled for compatible specialist requests in the same scope.
pub fn isSpecialistRealisation(realisation_id: ?[]const u8, candidate: ?RecyclableCandidate) bool {
    if (candidate) |cand| {
        if (cand.required_tools.len > 0 or cand.skill_bindings.len > 0) return true;
    }
    const id = trimmedNonEmpty(realisation_id) orelse return false;
    return !std.mem.eql(u8, id, "general_task_native") and
        !std.mem.eql(u8, id, "coding_task_native");
}

/// Pure decision: choose an existing active/pending contract in the same scope
/// with compatible specialist realisation or identical request intent, so a new
/// goal resumes it instead of duplicating it. Mismatched specialist realisations
/// are never cross-recycled, and legacy contracts with `realisation_id == null`
/// fall back to `sameRequest`. Returns null when a genuinely new contract is warranted.
pub fn chooseRecyclableContract(
    message: []const u8,
    scope: []const u8,
    exclude_id: []const u8,
    candidates: []const RecyclableCandidate,
    request: RecycleRequest,
) ?[]const u8 {
    if (isConversationalGreeting(message)) return null;
    if (isLiveExternalLookupRequest(message)) return null;
    if (std.mem.trim(u8, message, " \t\r\n").len == 0) return null;

    const req_realisation = trimmedNonEmpty(request.realisation_id);
    const req_capability = effectiveCapability(request.capability_id, req_realisation);

    var best_id: ?[]const u8 = null;
    var best_rank: u8 = 0;

    for (candidates) |candidate| {
        if (candidate.completed or candidate.isolated) continue;
        if (std.mem.eql(u8, candidate.id, exclude_id)) continue;
        if (scope.len > 0 and !std.mem.eql(u8, candidate.scope, scope)) continue;

        const cand_realisation = trimmedNonEmpty(candidate.realisation_id);
        const cand_capability = effectiveCapability(candidate.capability_id, cand_realisation);

        // Never cross-recycle mismatched specialist realisations or capabilities.
        if (req_realisation != null and cand_realisation != null and
            !std.mem.eql(u8, req_realisation.?, cand_realisation.?))
        {
            continue;
        }
        if (req_capability != null and cand_capability != null and
            !std.mem.eql(u8, req_capability.?, cand_capability.?))
        {
            continue;
        }

        const exact_request = sameRequest(message, candidate.objective);
        const realisation_matches = req_realisation != null and cand_realisation != null and
            std.mem.eql(u8, req_realisation.?, cand_realisation.?);
        const capability_matches = req_capability != null and cand_capability != null and
            std.mem.eql(u8, req_capability.?, cand_capability.?);

        const rank: u8 = if (realisation_matches and exact_request)
            4
        else if (realisation_matches and isSpecialistRealisation(cand_realisation, candidate))
            3
        else if (req_realisation == null and capability_matches and isSpecialistRealisation(cand_realisation, candidate))
            2
        else if (exact_request and (req_realisation == null or cand_realisation == null or realisation_matches))
            1
        else
            0;

        if (rank > best_rank) {
            best_rank = rank;
            best_id = candidate.id;
            if (rank == 4) break;
        }
    }
    return best_id;
}

/// Scan retained contracts using an already-resolved assignment so callers do
/// not recompute capability selection.
pub fn findRecyclableContractWithAssignment(
    manager: workspace.Manager,
    exclude_id: []const u8,
    message: []const u8,
    scope: []const u8,
    assignment: ?@import("realisation_selection.zig").Assignment,
) !?[]const u8 {
    if (isConversationalGreeting(message) or isLiveExternalLookupRequest(message)) return null;
    if (std.mem.trim(u8, message, " \t\r\n").len == 0) return null;
    var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer scratch.deinit();
    var reader = manager;
    reader.alloc = scratch.allocator();
    const candidates = try reader.recyclableCandidates();
    const request: RecycleRequest = if (assignment) |assigned| .{
        .capability_id = assigned.capability,
        .realisation_id = assigned.realisation,
    } else .{};
    const chosen = chooseRecyclableContract(message, scope, exclude_id, candidates, request) orelse return null;
    return try manager.alloc.dupe(u8, chosen);
}

/// Scan retained contracts for one that can be resumed instead of creating a
/// second durable contract for identical or matching specialist work.
pub fn findRecyclableContract(
    manager: workspace.Manager,
    exclude_id: []const u8,
    message: []const u8,
    scope: []const u8,
) !?[]const u8 {
    const selection = @import("realisation_selection.zig");
    const assignment = selection.assignGoalForManager(
        manager.alloc,
        manager,
        message,
        null,
        null,
        scope,
        &.{},
    ) catch null;
    return findRecyclableContractWithAssignment(manager, exclude_id, message, scope, assignment);
}

pub fn resolve(manager: workspace.Manager, session: []const u8, message: []const u8, history: []const types.ChatMessage, cancel: *std.atomic.Value(bool)) !Admission {
    return resolveWithRoute(manager, session, message, history, null, cancel);
}

pub fn resolveWithRoute(
    manager: workspace.Manager,
    session: []const u8,
    message: []const u8,
    history: []const types.ChatMessage,
    precomputed_route: ?@import("request_routing.zig").Route,
    cancel: *std.atomic.Value(bool),
) !Admission {
    const routing = @import("request_routing.zig");
    const tool_select = @import("tool_select.zig");
    const has_interactive_hint = tool_select.hasVaultLoginHint(message) or tool_select.hasBrowserHelpHint(message);
    const clean_message = routing.userRequestText(message);
    const effective_message = if (clean_message.len > 0) clean_message else message;
    const active = try manager.active(session);
    const raw = try manager.communication(try focusKey(manager, session));
    const focus = if (raw) |bytes| try std.json.parseFromSliceLeaky(Focus, manager.alloc, bytes, .{}) else Focus{ .task = null };
    if (isConversationalGreeting(effective_message)) {
        if (focus.pending) try saveFocus(manager, session, null, false);
        return .{};
    }

    const continuing = isBareContinue(effective_message);
    const read_only_route = if (precomputed_route) |r| (r == .conversation or r == .retrieval) else false;
    const live_external_lookup = isLiveExternalLookupRequest(effective_message);

    var selected: ?workspace.Task = null;
    var duplicate = false;
    var explicit_id_match = false;
    var matches: usize = 0;
    var choices: std.ArrayList(u8) = .empty;
    // Explicit IDs and exact repeated objectives do not require inference.
    // Multiple matches are genuinely ambiguous, even if one is more recent.
    // Live external browser/web lookups skip already-completed contracts so
    // repeated live page checks always execute fresh rather than returning
    // stale cached results, while still deduplicating in-flight/uncompleted
    // tasks and explicit contract ID references.
    for (try manager.tasks()) |task| {
        if (task.authority != null or task.parent_task_id != null) continue;
        const exact = sameRequest(effective_message, task.definition.objective);
        const has_id = std.mem.find(u8, effective_message, task.id) != null;
        if (!exact and !has_id) continue;
        if (!has_id and exact and live_external_lookup and try isCompletedAndPublished(manager, task)) continue;
        selected = task;
        duplicate = exact;
        explicit_id_match = explicit_id_match or has_id;
        matches += 1;
        if (matches <= 8) try choices.appendSlice(manager.alloc, try manager.alloc.print("\n{s} ({s})", .{ task.id, @tagName(task.state) }));
    }

    // Read-only conversation or retrieval questions must never attach, resume,
    // or amend an active execution contract. If the user explicitly named a
    // single contract ID, bind it only as a read-only lookup_task.
    if (read_only_route and !continuing) {
        if (focus.pending) try saveFocus(manager, session, null, false);
        if (explicit_id_match and matches == 1) {
            if (selected) |task| return .{ .lookup_task = task.id };
        }
        return .{};
    }

    var cached_route: ?routing.Route = precomputed_route;
    const RouteCheck = struct {
        fn isReadOnly(
            mgr: workspace.Manager,
            msg: []const u8,
            hist: []const types.ChatMessage,
            cached: *?routing.Route,
            cancel_flag: *std.atomic.Value(bool),
        ) bool {
            if (cached.*) |r| return r == .conversation or r == .retrieval;
            if (!classification.configured()) return false;
            const routed = routing.decide(mgr.alloc, msg, hist, cancel_flag) catch null;
            if (routed) |decision| {
                cached.* = decision.route;
                return decision.route == .conversation or decision.route == .retrieval;
            }
            return false;
        }
    };

    if (duplicate and RouteCheck.isReadOnly(manager, effective_message, history, &cached_route, cancel)) {
        if (focus.pending) try saveFocus(manager, session, null, false);
        return .{};
    }
    if (matches > 1) {
        try saveFocus(manager, session, null, true);
        return .{ .response = try manager.alloc.print("Several retained contracts match that request:{s}\nSpecify a contract ID to continue. Use /task new to start separate work.{s}", .{ choices.items, if (matches > 8) " More matches are available in the contract list." else "" }) };
    }
    if (selected == null) {
        if (focus.task) |id| selected = try manager.loadTask(id) else selected = active;
    }
    // An assistant's reference is context only. The current user's intent must
    // still explicitly request resume/amend before any state change is made.
    if (selected == null and history.len > 0) {
        var index = history.len;
        while (index > 0) {
            index -= 1;
            if (history[index].role != .assistant) continue;
            const text = history[index].content orelse break;
            for (try manager.tasks()) |task| {
                if (task.authority != null or task.parent_task_id != null or std.mem.find(u8, text, task.id) == null) continue;
                selected = task;
                matches += 1;
            }
            if (matches > 1) {
                if (RouteCheck.isReadOnly(manager, effective_message, history, &cached_route, cancel)) {
                    if (focus.pending) try saveFocus(manager, session, null, false);
                    return .{};
                }
                return .{ .response = "The previous answer mentioned several contracts. Specify which contract you want to continue." };
            }
            break;
        }
    }
    if (selected == null and focus.pending) {
        if (RouteCheck.isReadOnly(manager, effective_message, history, &cached_route, cancel)) {
            try saveFocus(manager, session, null, false);
            return .{};
        }
        if (isConversationalFollowUp(effective_message) or has_interactive_hint) {
            try saveFocus(manager, session, null, false);
            return .{ .independent = true };
        }
        return .{ .response = "Several tasks were in scope. Please let me know which one you mean, or use /task new to start something new." };
    }
    const task = selected orelse return .{};
    if (task.authority != null or task.parent_task_id != null) return .{};
    if (duplicate) {
        const completed = try isCompletedAndPublished(manager, task);
        const active_worker = try manager.backgroundRecord(task.id);
        const worker_running = if (active_worker) |worker|
            (worker.state == .queued or worker.state == .starting or worker.state == .running)
        else
            false;
        if (!completed and !worker_running) {
            try saveFocus(manager, session, task.id, false);
            return .{ .task = task.id, .continuing = true };
        }
        try saveFocus(manager, session, task.id, true);
        const state = try channels.status(manager, task);
        const raw_status = model.text(state, "text");
        const clean_status = routing.userRequestText(raw_status);
        const display_status = if (clean_status.len > 0) clean_status else raw_status;
        const title = try humanTaskTitle(manager.alloc, task.definition.objective);
        defer manager.alloc.free(title);
        const label = if (title.len > 0) title else "your recent request";
        if (worker_running) {
            return .{ .response = try manager.alloc.print("Your task \"{s}\" is already running in the background.\n{s}", .{ label, display_status }) };
        }
        return .{ .response = try manager.alloc.print("This request already has a completed task (\"{s}\").\n{s}\nYou can ask for its results or explicitly start separate work.", .{ label, display_status }) };
    }
    const explicit_id_ref = std.mem.find(u8, effective_message, task.id) != null;
    if (try isCompletedAndPublished(manager, task)) {
        // Completed contracts are immutable. Unless the user explicitly typed
        // bare "continue" or referenced the completed contract ID, clear the
        // stale focus so the conversation continues seamlessly in this thread.
        if (!continuing and !explicit_id_ref) {
            try saveFocus(manager, session, null, false);
            return .{ .independent = true };
        }
    }
    if (!continuing and RouteCheck.isReadOnly(manager, effective_message, history, &cached_route, cancel)) {
        if (focus.pending) try saveFocus(manager, session, null, false);
        if (explicit_id_ref) return .{ .lookup_task = task.id };
        return .{};
    }
    // Short conversational follow-ups (resend, retry, expired-link, confirmation)
    // and interactive vault/browser-help turns must flow cleanly into execution
    // rather than stalling behind a 4-choice contract disambiguation wall.
    if (!continuing and !explicit_id_ref and (isConversationalFollowUp(effective_message) or has_interactive_hint)) {
        if (try manager.backgroundRecord(task.id) == null) {
            try saveFocus(manager, session, task.id, false);
            return .{ .task = task.id, .continuing = true };
        }
        try saveFocus(manager, session, null, false);
        return .{ .independent = true };
    }
    const choice: Intent = if (continuing) .@"resume" else if (classification.configured()) try channels.interpretIntent(manager, task, effective_message, cancel) else return .{};
    if (choice == .clarify) return .{ .unresolved_task = task.id };
    return apply(manager, session, effective_message, task.id, choice);
}

pub fn apply(manager: workspace.Manager, session: []const u8, message: []const u8, id: []const u8, choice: Intent) !Admission {
    const task = try manager.loadTask(id);
    if (task.authority != null or task.parent_task_id != null) return error.CompanyExecutionIsolationRequired;
    const completed = try isCompletedAndPublished(manager, task);
    const tool_select = @import("tool_select.zig");
    const has_interactive_hint = tool_select.hasVaultLoginHint(message) or tool_select.hasBrowserHelpHint(message);
    switch (choice) {
        .unrelated => {
            try saveFocus(manager, session, null, false);
            return .{ .independent = true };
        },
        .clarify => {
            if (completed and !isBareContinue(message) and std.mem.find(u8, message, task.id) == null) {
                try saveFocus(manager, session, null, false);
                return .{ .independent = true };
            }
            if (!isBareContinue(message) and std.mem.find(u8, message, task.id) == null and
                (isConversationalFollowUp(message) or has_interactive_hint))
            {
                if (try manager.backgroundRecord(task.id) == null) {
                    try saveFocus(manager, session, task.id, false);
                    return .{ .task = task.id, .continuing = true };
                }
                try saveFocus(manager, session, null, false);
                return .{ .independent = true };
            }
            // Do not turn an uncertain reference into a new execution contract.
            try saveFocus(manager, session, task.id, true);
            return .{ .response = try formatDisambiguationPrompt(manager.alloc, task.definition.objective) };
        },
        .status => {
            try saveFocus(manager, session, task.id, false);
            return .{ .lookup_task = task.id };
        },
        .new => {
            // A request that asks for "separate work" must not mint a duplicate
            // durable contract when an active/pending contract for the same
            // scope and intent already exists. Recycle it instead of creating
            // a second long-lived contract for identical work.
            if (try findRecyclableContract(manager, task.id, message, task.project_root)) |recyclable| {
                try saveFocus(manager, session, recyclable, false);
                return .{ .task = recyclable, .continuing = true };
            }
            try saveFocus(manager, session, null, false);
            return .{ .new_goal = try manager.alloc.print("Create a separate contract. Previous objective for reference: {s}\nCurrent user instruction: {s}", .{ task.definition.objective, message }) };
        },
        .@"resume", .amend => {},
    }
    const title = try humanTaskTitle(manager.alloc, task.definition.objective);
    defer manager.alloc.free(title);
    const label = if (title.len > 0) title else "your recent request";
    if (completed) {
        if (choice == .amend or (!isBareContinue(message) and std.mem.find(u8, message, task.id) == null)) {
            try saveFocus(manager, session, null, false);
            return .{ .independent = true };
        }
        try saveFocus(manager, session, task.id, false);
        return .{ .response = try manager.alloc.print("Your task \"{s}\" is already completed. Ask for its results or explicitly request a separate task.", .{label}) };
    }
    try saveFocus(manager, session, task.id, false);
    if (try manager.backgroundRecord(task.id)) |worker| {
        if (choice == .@"resume" and (worker.state == .queued or worker.state == .starting or worker.state == .running)) return .{ .response = try manager.alloc.print("Your task \"{s}\" is already {s}; no duplicate worker was started. This state does not establish completed outcomes.", .{ label, @tagName(worker.state) }) };
        const request: @import("background_api.zig").Request = .{
            .action = if (choice == .@"resume") .@"resume" else .steer,
            .task = task.id,
            .generation = worker.generation,
            .operation = try workspace.hash(manager.alloc, try std.json.Stringify.valueAlloc(manager.alloc, .{ session, task.id, worker.generation, choice, message }, .{})),
            .text = if (choice == .amend) message else "",
        };
        _ = @import("background_api.zig").execute(manager, request) catch |err| {
            if (err == error.Cancelled or err == error.OutOfMemory) return err;
            return .{ .response = try manager.alloc.print("Your task \"{s}\" was retained, but the requested transition could not be applied ({s}). No replacement task was created.", .{ label, @errorName(err) }) };
        };
        return .{ .response = try manager.alloc.print("{s} your existing task \"{s}\". Its completed work and evidence are retained; no replacement task was created.", .{ if (choice == .@"resume") "Resumed" else "Sent your update to", label }) };
    }
    return .{ .task = task.id, .continuing = choice == .@"resume" };
}

test "contract request matching ignores whitespace but not changed requirements" {
    try std.testing.expect(sameRequest("  Save a\npreference ", "save a preference"));
    try std.testing.expect(!sameRequest("save a different preference", "save a preference"));
    try std.testing.expect(!sameRequest("save a preference and continue", "save a preference"));
}

test "new goal resumes an active contract with the same scope and intent" {
    const candidates = [_]RecyclableCandidate{
        .{ .id = "task-old", .objective = "save a preference", .scope = "/repo" },
    };
    try std.testing.expectEqualStrings("task-old", chooseRecyclableContract("  Save a\npreference ", "/repo", "task-current", &candidates, .{}).?);
    // The contract that raised the new goal is never recycled into itself.
    try std.testing.expect(chooseRecyclableContract("save a preference", "/repo", "task-old", &candidates, .{}) == null);
}

test "new goal stays new when the matching contract is completed isolated or out of scope" {
    const base = RecyclableCandidate{ .id = "task-1", .objective = "save a preference", .scope = "/repo" };
    var completed = base;
    completed.completed = true;
    var isolated = base;
    isolated.isolated = true;
    try std.testing.expect(chooseRecyclableContract("save a preference", "/repo", "", &.{completed}, .{}) == null);
    try std.testing.expect(chooseRecyclableContract("save a preference", "/repo", "", &.{isolated}, .{}) == null);
    try std.testing.expect(chooseRecyclableContract("save a preference", "/other", "", &.{base}, .{}) == null);
    try std.testing.expect(chooseRecyclableContract("save a different preference", "/repo", "", &.{base}, .{}) == null);
    try std.testing.expect(chooseRecyclableContract("build a new feature", "/repo", "", &.{base}, .{}) == null);
}

test "chooseRecyclableContract recycles matching specialist realisation rejects mismatches and falls back for legacy null realisation" {
    const legacy_candidate = RecyclableCandidate{
        .id = "task-legacy",
        .objective = "Apply to outside IR35 roles on LinkedIn",
        .scope = "/Users/example/project",
        .realisation_id = null,
    };
    const specialist_candidate = RecyclableCandidate{
        .id = "task-job-specialist",
        .objective = "Apply to outside IR35 roles on LinkedIn",
        .scope = "/Users/example/project",
        .capability_id = "job_application",
        .realisation_id = "job_application_browser",
        .required_tools = &.{ "shell", "read_file", "write_file", "mcp_browseros-neo_run" },
        .skill_bindings = &.{"browseros-neo"},
    };
    const coding_candidate = RecyclableCandidate{
        .id = "task-coding",
        .objective = "Apply to outside IR35 roles on LinkedIn",
        .scope = "/Users/example/project",
        .capability_id = "coding_task",
        .realisation_id = "coding_task_native",
    };

    // 1. Matching realisation_id recycles the specialist candidate (and prefers it over legacy).
    const mixed = [_]RecyclableCandidate{ legacy_candidate, coding_candidate, specialist_candidate };
    try std.testing.expectEqualStrings(
        "task-job-specialist",
        chooseRecyclableContract(
            "Apply to outside IR35 roles on LinkedIn",
            "/Users/example/project",
            "task-other",
            &mixed,
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ).?,
    );

    // Compatible second job_application request in the same scope recycles the active specialist contract.
    try std.testing.expectEqualStrings(
        "task-job-specialist",
        chooseRecyclableContract(
            "Submit job applications for UK contract roles via LinkedIn Easy Apply",
            "/Users/example/project",
            "task-other",
            &.{specialist_candidate},
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ).?,
    );

    // 2. Mismatched realisation_id is never cross-recycled, even if the objective text matches.
    try std.testing.expect(
        chooseRecyclableContract(
            "Apply to outside IR35 roles on LinkedIn",
            "/Users/example/project",
            "task-other",
            &.{specialist_candidate},
            .{ .capability_id = "coding_task", .realisation_id = "coding_task_native" },
        ) == null,
    );
    try std.testing.expect(
        chooseRecyclableContract(
            "Apply to outside IR35 roles on LinkedIn",
            "/Users/example/project",
            "task-other",
            &.{coding_candidate},
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ) == null,
    );

    // Unrelated generic coding/general tasks with different objectives never cross-recycle.
    const generic_coding = RecyclableCandidate{
        .id = "task-coding-a",
        .objective = "Refactor src/a.zig",
        .scope = "/Users/example/project",
        .capability_id = "coding_task",
        .realisation_id = "coding_task_native",
    };
    try std.testing.expect(
        chooseRecyclableContract(
            "Refactor src/b.zig",
            "/Users/example/project",
            "task-other",
            &.{generic_coding},
            .{ .capability_id = "coding_task", .realisation_id = "coding_task_native" },
        ) == null,
    );

    // 3. Legacy candidate with null realisation_id falls back cleanly to sameRequest.
    try std.testing.expectEqualStrings(
        "task-legacy",
        chooseRecyclableContract(
            "  apply to outside IR35 roles\non LinkedIn ",
            "/Users/example/project",
            "task-other",
            &.{legacy_candidate},
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ).?,
    );
    try std.testing.expect(
        chooseRecyclableContract(
            "Submit a different application campaign",
            "/Users/example/project",
            "task-other",
            &.{legacy_candidate},
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ) == null,
    );

    // 4. Specialist candidate whose planner basis recorded general_task still recycles via specialist realisation_id.
    var fallback_basis_candidate = specialist_candidate;
    fallback_basis_candidate.id = "task-specialist-fallback-basis";
    fallback_basis_candidate.capability_id = "general_task";
    try std.testing.expectEqualStrings(
        "task-specialist-fallback-basis",
        chooseRecyclableContract(
            "Submit a second batch of UK contract applications via LinkedIn Easy Apply",
            "/Users/example/project",
            "task-other",
            &.{fallback_basis_candidate},
            .{ .capability_id = "job_application", .realisation_id = "job_application_browser" },
        ).?,
    );

    // 5. Strictly read-only live external URL lookups never cross-recycle paused browser contracts.
    const paused_browser_candidate = RecyclableCandidate{
        .id = "task-paused-browser",
        .objective = "Using your BrowserOS neo browser, open https://www.gov.uk/skilled-worker-visa and tell me the page heading.",
        .scope = "/Users/example/project",
        .capability_id = "general_task",
        .realisation_id = "general_task_native",
        .skill_bindings = &.{"browseros-neo"},
    };
    try std.testing.expect(
        chooseRecyclableContract(
            "Using your BrowserOS neo browser, open https://www.gov.uk/check-uk-visa and tell me the page heading.",
            "/Users/example/project",
            "task-other",
            &.{paused_browser_candidate},
            .{ .capability_id = "general_task", .realisation_id = "general_task_native" },
        ) == null,
    );
}

test "natural follow-up after an accepted published contract clears stale focus and continues seamlessly" {
    const io = @import("../shared/io.zig");
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    try std.Io.Dir.cwd().createDirPath(std.testing.io, project_dir);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });

    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io.getenv("PATH")) |p| try environ.put("PATH", p);
    const prev_environ = io.environMap();
    io.setEnvironMap(&environ);
    defer if (prev_environ) |prev| io.setEnvironMap(prev) else io.setLibcEnviron();

    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();

    var manager = try workspace.Manager.init(alloc, repo_path);
    manager.writer_queue = &writer_queue;

    const session = "session-follow-up-after-completed";
    const task = try manager.start(session, project_dir, "Research UK Skilled Worker visa rules", null);
    try manager.writeContent(task, "documents/visa-summary.md", "Summary of UK Skilled Worker sponsorship requirements.");
    const assessment = try std.json.Stringify.valueAlloc(alloc, .{
        .contractId = task.id,
        .version = task.definition.version,
        .obligations = &[_]struct {
            id: []const u8,
            status: []const u8,
            evidence: []const []const u8,
            note: []const u8,
        }{.{
            .id = "request_complete",
            .status = "met",
            .evidence = &.{"documents/visa-summary.md"},
            .note = "Verified",
        }},
    }, .{});
    _ = try manager.publish(task, .{
        .task_id = task.id,
        .revision = try manager.revision(task.branch),
        .contract_version = task.definition.version,
        .disposition = "fulfilled",
        .candidate = "UK Skilled Worker sponsorship summary completed.",
        .assessment = assessment,
    });
    try manager.acknowledge(task);

    const completed_task = try manager.loadTask(task.id);
    try std.testing.expectEqual(.accepted, completed_task.state);
    try std.testing.expect(!(try manager.publicationPending(completed_task)));

    // Pin stale focus to the already-completed contract, reproducing a post-contract chat turn.
    try saveFocus(manager, session, task.id, false);
    var cancel = std.atomic.Value(bool).init(false);

    // 1. resolve() with a natural follow-up clears stale focus and returns .independent = true.
    const resolved = try resolve(manager, session, "I'm looking to sponsor an employee from Nigeria", &.{}, &cancel);
    try std.testing.expect(resolved.independent);
    try std.testing.expect(resolved.response == null);
    try std.testing.expect(resolved.task == null);
    try std.testing.expect(resolved.unresolved_task == null);

    const cleared_raw = (try manager.communication(try focusKey(manager, session))).?;
    const cleared_focus = try std.json.parseFromSliceLeaky(Focus, alloc, cleared_raw, .{});
    try std.testing.expect(cleared_focus.task == null);
    try std.testing.expect(!cleared_focus.pending);

    // Completed contract remains immutable.
    const still_accepted = try manager.loadTask(task.id);
    try std.testing.expectEqual(.accepted, still_accepted.state);

    // 2. apply() with .amend or non-bare-continue .resume on a completed contract also clears focus and continues seamlessly.
    try saveFocus(manager, session, task.id, false);
    const amended = try apply(manager, session, "I'm looking to sponsor an employee from Nigeria", task.id, .amend);
    try std.testing.expect(amended.independent);
    try std.testing.expect(amended.response == null);

    try saveFocus(manager, session, task.id, false);
    const resumed_followup = try apply(manager, session, "I'm looking to sponsor an employee from Nigeria", task.id, .@"resume");
    try std.testing.expect(resumed_followup.independent);
    try std.testing.expect(resumed_followup.response == null);

    // 3. Explicit bare "continue" on a completed contract still returns a clear completed notice without mutating the contract.
    try saveFocus(manager, session, task.id, false);
    const bare_continue = try resolve(manager, session, "continue", &.{}, &cancel);
    try std.testing.expect(!bare_continue.independent);
    try std.testing.expect(bare_continue.response != null);
    try std.testing.expect(std.mem.find(u8, bare_continue.response.?, "is already completed") != null);
}

test "read-only status questions never attach an active execution contract while explicit continuation resumes it" {
    const io = @import("../shared/io.zig");
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    try std.Io.Dir.cwd().createDirPath(std.testing.io, project_dir);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });

    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io.getenv("PATH")) |p| try environ.put("PATH", p);
    const prev_environ = io.environMap();
    io.setEnvironMap(&environ);
    defer if (prev_environ) |prev| io.setEnvironMap(prev) else io.setLibcEnviron();

    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();

    var manager = try workspace.Manager.init(alloc, repo_path);
    manager.writer_queue = &writer_queue;

    const session = "session-active-stale-contract";
    const task = try manager.start(session, project_dir, "Apply to 200 more contract roles", null);
    try std.testing.expectEqual(.active, (try manager.loadTask(task.id)).state);
    try saveFocus(manager, session, task.id, false);
    var cancel = std.atomic.Value(bool).init(false);

    // 1. Read-only retrieval/conversation questions never attach or resume the active contract.
    const wrapped_question =
        "<thread_repo_status repo=\"actor:example\" current_branch=\"main\" trust=\"private\">\n" ++
        "Branches (git status):\n" ++
        "- stream/apply-more-contract-roles [completed] - Completed request: Apply to 200 more contract roles\n" ++
        "- stream/open-page [completed] - Opened https://example.com in your browser\n" ++
        "</thread_repo_status>\n\nAre there any outstanding applications?";
    const outstanding = try resolveWithRoute(manager, session, wrapped_question, &.{}, .retrieval, &cancel);
    try std.testing.expect(outstanding.task == null);
    try std.testing.expect(!outstanding.continuing);
    try std.testing.expect(outstanding.unresolved_task == null);
    try std.testing.expect(outstanding.new_goal == null);
    try std.testing.expect(outstanding.response == null);

    const remaining = try resolveWithRoute(manager, session, "What is left to do?", &.{}, .retrieval, &cancel);
    try std.testing.expect(remaining.task == null);
    try std.testing.expect(!remaining.continuing);
    try std.testing.expect(remaining.unresolved_task == null);
    try std.testing.expect(remaining.response == null);

    const chat = try resolveWithRoute(manager, session, "Explain how retrieval works", &.{}, .conversation, &cancel);
    try std.testing.expect(chat.task == null);
    try std.testing.expect(!chat.continuing);
    try std.testing.expect(chat.unresolved_task == null);

    // 2. Explicit .status intent returns lookup_task only, never attaching or resuming the contract.
    const status_only = try apply(manager, session, "Are there any outstanding applications?", task.id, .status);
    try std.testing.expectEqualStrings(task.id, status_only.lookup_task.?);
    try std.testing.expect(status_only.task == null);
    try std.testing.expect(!status_only.continuing);
    try std.testing.expect(status_only.new_goal == null);

    // 3. Explicit continuation ("continue" and explicit resume) still resumes the active contract cleanly.
    const bare_continue = try resolveWithRoute(manager, session, "continue", &.{}, .work, &cancel);
    try std.testing.expectEqualStrings(task.id, bare_continue.task.?);
    try std.testing.expect(bare_continue.continuing);
    try std.testing.expect(bare_continue.lookup_task == null);
    try std.testing.expect(bare_continue.response == null);

    const wrapped_continue = try resolveWithRoute(
        manager,
        session,
        "<thread_repo_status repo=\"actor:example\" current_branch=\"main\">status</thread_repo_status>\n\ncontinue",
        &.{},
        .work,
        &cancel,
    );
    try std.testing.expectEqualStrings(task.id, wrapped_continue.task.?);
    try std.testing.expect(wrapped_continue.continuing);

    const explicit_resume = try apply(manager, session, "keep applying to the remaining roles", task.id, .@"resume");
    try std.testing.expectEqualStrings(task.id, explicit_resume.task.?);
    try std.testing.expect(explicit_resume.continuing);
    try std.testing.expect(explicit_resume.lookup_task == null);
}

test "retrying a paused or interrupted duplicate contract auto-resumes cleanly and never emits internal XML" {
    const io = @import("../shared/io.zig");
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    try std.Io.Dir.cwd().createDirPath(std.testing.io, project_dir);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });

    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io.getenv("PATH")) |p| try environ.put("PATH", p);
    const prev_environ = io.environMap();
    io.setEnvironMap(&environ);
    defer if (prev_environ) |prev| io.setEnvironMap(prev) else io.setLibcEnviron();

    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();

    var manager = try workspace.Manager.init(alloc, repo_path);
    manager.writer_queue = &writer_queue;

    const session = "session-retry-interrupted";
    const wrapped_goal =
        "<branch_handoff repo=\"dm:123\" branch=\"stream/uk-visa\">Prior turn interrupted</branch_handoff>\n\n" ++
        "Draft UK Skilled Worker visa sponsorship checklist";
    const task = try manager.start(session, project_dir, wrapped_goal, null);

    // Objective stored in Fossil must never bake internal XML envelopes.
    try std.testing.expect(std.mem.find(u8, task.definition.objective, "<branch_handoff") == null);
    try std.testing.expectEqualStrings("Draft UK Skilled Worker visa sponsorship checklist", task.definition.objective);

    // Pause the task (simulating an interrupted/paused turn with no background worker).
    _ = try manager.setState(task.id, .paused);
    var cancel = std.atomic.Value(bool).init(false);

    // Retrying the exact same request (even wrapped in <branch_handoff>) auto-resumes seamlessly.
    const retried = try resolveWithRoute(manager, session, wrapped_goal, &.{}, .work, &cancel);
    try std.testing.expect(retried.response == null);
    try std.testing.expectEqualStrings(task.id, retried.task.?);
    try std.testing.expect(retried.continuing);

    // Also verify status() text never leaks <branch_handoff> XML.
    const status_val = try channels.status(manager, try manager.loadTask(task.id));
    const status_text = model.text(status_val, "text");
    try std.testing.expect(std.mem.find(u8, status_text, "<branch_handoff") == null);
    try std.testing.expect(std.mem.find(u8, status_text, "Draft UK Skilled Worker visa sponsorship checklist") != null);
}

test "live browser lookup prompts bypass completed-contract dedup while preserving deliverable and in-flight dedup" {
    const io = @import("../shared/io.zig");
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    try std.Io.Dir.cwd().createDirPath(std.testing.io, project_dir);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });

    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io.getenv("PATH")) |p| try environ.put("PATH", p);
    const prev_environ = io.environMap();
    io.setEnvironMap(&environ);
    defer if (prev_environ) |prev| io.setEnvironMap(prev) else io.setLibcEnviron();

    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();

    var manager = try workspace.Manager.init(alloc, repo_path);
    manager.writer_queue = &writer_queue;

    const browser_prompt = "Using your BrowserOS neo browser, open https://www.gov.uk/skilled-worker-visa and tell me the page heading.";
    const deliverable_prompt = "Research UK Skilled Worker visa rules and summarize them";
    try std.testing.expect(isLiveExternalLookupRequest(browser_prompt));
    try std.testing.expect(!isLiveExternalLookupRequest(deliverable_prompt));

    const completeTask = struct {
        fn run(mgr: workspace.Manager, a: std.mem.Allocator, sess: []const u8, proj: []const u8, goal: []const u8, doc_path: []const u8) !workspace.Task {
            const t = try mgr.start(sess, proj, goal, null);
            try mgr.writeContent(t, doc_path, "verified output");
            const assessment = try std.json.Stringify.valueAlloc(a, .{
                .contractId = t.id,
                .version = t.definition.version,
                .obligations = &[_]struct {
                    id: []const u8,
                    status: []const u8,
                    evidence: []const []const u8,
                    note: []const u8,
                }{.{
                    .id = "request_complete",
                    .status = "met",
                    .evidence = &.{doc_path},
                    .note = "Verified",
                }},
            }, .{});
            _ = try mgr.publish(t, .{
                .task_id = t.id,
                .revision = try mgr.revision(t.branch),
                .contract_version = t.definition.version,
                .disposition = "fulfilled",
                .candidate = "Skilled Worker visa",
                .assessment = assessment,
            });
            try mgr.acknowledge(t);
            return mgr.loadTask(t.id);
        }
    }.run;

    var cancel = std.atomic.Value(bool).init(false);

    // 1. Complete TWO identical live browser lookup contracts (proving neither single
    //    nor multi-match completed dedup blocks a fresh live browser lookup).
    const completed_browser_1 = try completeTask(manager, alloc, "sess-browser-1", project_dir, browser_prompt, "documents/b1.md");
    _ = try completeTask(manager, alloc, "sess-browser-2", project_dir, browser_prompt, "documents/b2.md");

    // Re-asking the exact live browser lookup on a new session bypasses stale completed dedup.
    const fresh_new_session = try resolveWithRoute(manager, "sess-browser-3", browser_prompt, &.{}, .work, &cancel);
    try std.testing.expect(fresh_new_session.response == null);
    try std.testing.expect(fresh_new_session.task == null);

    // Re-asking on the original session with stale focus clears focus and starts independent fresh work.
    try saveFocus(manager, "sess-browser-1", completed_browser_1.id, false);
    const fresh_same_session = try resolveWithRoute(manager, "sess-browser-1", browser_prompt, &.{}, .work, &cancel);
    try std.testing.expect(fresh_same_session.response == null);
    try std.testing.expect(fresh_same_session.independent);
    try std.testing.expect(fresh_same_session.task == null);

    // Explicitly naming the completed contract ID still resolves that ID cleanly.
    const explicit_id_query = try alloc.print("Check status of {s}", .{completed_browser_1.id});
    const explicit_id_res = try resolveWithRoute(manager, "sess-browser-4", explicit_id_query, &.{}, .retrieval, &cancel);
    try std.testing.expectEqualStrings(completed_browser_1.id, explicit_id_res.lookup_task.?);

    // 2. Repeating a completed non-browser deliverable STILL triggers completed-contract dedup
    //    and formats the notice with the human-readable title rather than a raw 64-hex hash.
    const completed_deliverable = try completeTask(manager, alloc, "sess-deliv-1", project_dir, deliverable_prompt, "documents/d1.md");
    const deduped_deliverable = try resolveWithRoute(manager, "sess-deliv-2", deliverable_prompt, &.{}, .work, &cancel);
    try std.testing.expect(deduped_deliverable.response != null);
    try std.testing.expect(std.mem.find(u8, deduped_deliverable.response.?, "This request already has a completed task") != null);
    try std.testing.expect(std.mem.find(u8, deduped_deliverable.response.?, "Research UK Skilled Worker visa rules") != null);
    try std.testing.expect(std.mem.find(u8, deduped_deliverable.response.?, completed_deliverable.id) == null);

    // 3. An in-flight / uncompleted live browser lookup contract STILL deduplicates double-submits.
    const inflight_browser = try manager.start("sess-browser-inflight", project_dir, browser_prompt, null);
    _ = try manager.setState(inflight_browser.id, .paused);
    const resumed_inflight = try resolveWithRoute(manager, "sess-browser-inflight-2", browser_prompt, &.{}, .work, &cancel);
    try std.testing.expect(resumed_inflight.response == null);
    try std.testing.expectEqualStrings(inflight_browser.id, resumed_inflight.task.?);
    try std.testing.expect(resumed_inflight.continuing);
}

test "conversational follow-ups and interactive hints bypass contract disambiguation while genuine ambiguity formats a clean human title" {
    const io = @import("../shared/io.zig");
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    // 1. Unit checks for conversational follow-up detection.
    for ([_][]const u8{
        "It seems to have expired can you send it again",
        "Can you send that again?",
        "Try again",
        "Resend the link",
        "Done it",
        "Go ahead",
        "Yes, go ahead please",
        "The link expired",
        "<vault_login_hint>\nUse $VAULT_BROKER_URL\n</vault_login_hint>\n\nIt seems to have expired can you send it again",
    }) |followup| {
        try std.testing.expect(isConversationalFollowUp(followup));
    }
    for ([_][]const u8{
        "continue",
        "What about that one?",
        "Apply to 200 more contract roles",
        "Review this expired lease agreement and draft a termination notice",
        "Check status of 670ff34da2f002c6bfe6e4a4204e075dbf060ad403a14630b96e8f8ffd387407",
    }) |non_followup| {
        try std.testing.expect(!isConversationalFollowUp(non_followup));
    }

    // 2. Human task title strips internal wrappers, collapses whitespace, and caps at 60 bytes.
    const long_wrapped =
        "<vault_login_hint>\nUse shell\n</vault_login_hint>\n\n" ++
        "Draft a comprehensive UK commercial supplier agreement\nreview checklist with redlines for legal review";
    const title = try humanTaskTitle(alloc, long_wrapped);
    try std.testing.expect(title.len > 0 and title.len <= 60);
    try std.testing.expect(std.mem.find(u8, title, "<vault_login_hint") == null);
    try std.testing.expect(std.mem.endsWith(u8, title, "..."));
    try std.testing.expect(std.unicode.utf8ValidateSlice(title));

    // 3. End-to-end Fossil manager verification for resolveWithRoute and apply(.clarify).
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io.dirRealpathAlloc(alloc, tmp.dir, ".");
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    try std.Io.Dir.cwd().createDirPath(std.testing.io, project_dir);
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "omos.fossil" });

    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io.getenv("PATH")) |p| try environ.put("PATH", p);
    const prev_environ = io.environMap();
    io.setEnvironMap(&environ);
    defer if (prev_environ) |prev| io.setEnvironMap(prev) else io.setLibcEnviron();

    var writer_queue: workspace.WriterQueue = .{};
    defer writer_queue.deinit();

    var manager = try workspace.Manager.init(alloc, repo_path);
    manager.writer_queue = &writer_queue;

    const session = "session-disambiguation-check";
    const task = try manager.start(session, project_dir, "Review supplier NDA and summarize termination clauses", null);
    _ = try manager.setState(task.id, .paused);
    try saveFocus(manager, session, task.id, false);
    var cancel = std.atomic.Value(bool).init(false);

    // 3a. Conversational resend follow-up proceeds cleanly without blocking on 4-choice disambiguation.
    const resent = try resolveWithRoute(manager, session, "It seems to have expired can you send it again", &.{}, .work, &cancel);
    try std.testing.expect(resent.response == null);
    try std.testing.expectEqualStrings(task.id, resent.task.?);
    try std.testing.expect(resent.continuing);

    // 3b. apply(.clarify) on a conversational follow-up or <vault_login_hint> / <browser_help_hint> proceeds cleanly.
    const clarify_followup = try apply(manager, session, "It seems to have expired can you send it again", task.id, .clarify);
    try std.testing.expect(clarify_followup.response == null);
    try std.testing.expectEqualStrings(task.id, clarify_followup.task.?);
    try std.testing.expect(clarify_followup.continuing);

    const clarify_vault = try apply(
        manager,
        session,
        "<vault_login_hint>\nUse shell\n</vault_login_hint>\n\nPlease log into the portal",
        task.id,
        .clarify,
    );
    try std.testing.expect(clarify_vault.response == null);
    try std.testing.expectEqualStrings(task.id, clarify_vault.task.?);

    const clarify_browser = try apply(
        manager,
        session,
        "<browser_help_hint>\nExplain captcha\n</browser_help_hint>\n\nI solved the verification",
        task.id,
        .clarify,
    );
    try std.testing.expect(clarify_browser.response == null);
    try std.testing.expectEqualStrings(task.id, clarify_browser.task.?);

    // 3c. Genuinely ambiguous follow-up on a paused multi-step deliverable contract
    //     uses the clean human-readable task title and NEVER leaks the raw 64-hex hash.
    const ambiguous = try apply(manager, session, "What about that one?", task.id, .clarify);
    try std.testing.expect(ambiguous.response != null);
    try std.testing.expect(std.mem.find(u8, ambiguous.response.?, "For your task \"Review supplier NDA and summarize termination clauses\"") != null);
    try std.testing.expect(std.mem.find(u8, ambiguous.response.?, "would you like a status update, to continue it, to change the requirements, or to start something new?") != null);
    try std.testing.expect(std.mem.find(u8, ambiguous.response.?, task.id) == null);
    try std.testing.expect(std.mem.find(u8, ambiguous.response.?, "For contract ") == null);
}
