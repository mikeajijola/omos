//! CLI-only adapter between the agent turn and the portable workspace.
const std = @import("std");
const workspace = @import("fossil_workspace.zig");
const types = @import("../shared/types.zig");
const review = @import("../agent/runtime/completion_review.zig");
const record_json = @import("../shared/record_json.zig");

const JournalEvidence = struct {
    record: review.Evidence,
    recorded_at_ms: i64,
    history_path: []const u8,
    within_row_index: usize,

    fn oldestFirst(_: void, left: JournalEvidence, right: JournalEvidence) bool {
        if (left.recorded_at_ms != right.recorded_at_ms) return left.recorded_at_ms < right.recorded_at_ms;
        const paths = std.mem.order(u8, left.history_path, right.history_path);
        if (paths != .eq) return paths == .lt;
        return left.within_row_index < right.within_row_index;
    }
};

fn journalTimestamp(value: std.json.Value) i64 {
    return if (value == .integer) @max(0, value.integer) else 0;
}

/// Returns true when a `fossil_workspace` invocation may mutate the workspace
/// or Fossil state. Unknown actions or malformed JSON conservatively return true.
fn fossilWorkspaceArgsMayMutate(arguments_json: []const u8) bool {
    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    const parsed = std.json.parseFromSliceLeaky(std.json.Value, arena.allocator(), arguments_json, .{}) catch return true;
    if (parsed != .object) return true;
    const action_val = parsed.object.get("action") orelse return true;
    if (action_val != .string) return true;
    const action = action_val.string;
    if (std.mem.eql(u8, action, "status") or
        std.mem.eql(u8, action, "read") or
        std.mem.eql(u8, action, "definition") or
        std.mem.eql(u8, action, "query") or
        std.mem.eql(u8, action, "diff") or
        std.mem.eql(u8, action, "history") or
        std.mem.eql(u8, action, "workers") or
        std.mem.eql(u8, action, "verify_manifest"))
    {
        return false;
    }
    if (std.mem.eql(u8, action, "distill_capability")) {
        const apply_val = parsed.object.get("apply") orelse return false;
        return switch (apply_val) {
            .bool => |b| b,
            .null => false,
            else => true,
        };
    }
    return true;
}

fn asciiStartsWithIgnoreCase(haystack: []const u8, prefix: []const u8) bool {
    if (haystack.len < prefix.len) return false;
    return std.ascii.eqlIgnoreCase(haystack[0..prefix.len], prefix);
}

fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    var i: usize = 0;
    while (i + needle.len <= haystack.len) : (i += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[i .. i + needle.len], needle)) return true;
    }
    return false;
}

fn browserToolActionName(tool_name: []const u8) ?[]const u8 {
    for ([_][]const u8{
        "mcp_browseros-neo_",
        "mcp__browseros-neo__",
        "mcp_browseros_neo_",
        "mcp__browseros_neo__",
    }) |prefix| {
        if (asciiStartsWithIgnoreCase(tool_name, prefix) and tool_name.len > prefix.len) {
            return tool_name[prefix.len..];
        }
    }
    return null;
}

fn isJsIdentChar(byte: u8) bool {
    return std.ascii.isAlphanumeric(byte) or byte == '_' or byte == '$';
}

/// Returns true when `script` contains a property or subscript assignment such
/// as `el.textContent = ...`, `window.__x = ...`, `obj.count += 1`, or
/// `arr[0] = ...`, while ignoring equality/comparison operators (`==`, `!=`,
/// `<=`, `>=`), arrow functions (`=>`), local variable bindings (`const x =`),
/// and `http://` / `https://` URL query parameters.
fn hasMemberAssignment(script: []const u8) bool {
    var i: usize = 0;
    while (i < script.len) : (i += 1) {
        if ((script.len - i >= 7 and std.ascii.eqlIgnoreCase(script[i .. i + 7], "http://")) or
            (script.len - i >= 8 and std.ascii.eqlIgnoreCase(script[i .. i + 8], "https://")))
        {
            while (i < script.len) : (i += 1) {
                const c = script[i];
                if (c == '\'' or c == '"' or c == '`' or std.ascii.isWhitespace(c) or c == ')' or c == ']' or c == '}') break;
            }
            continue;
        }
        if (script[i] != '=') continue;
        if (i + 1 < script.len and (script[i + 1] == '=' or script[i + 1] == '>')) continue;
        if (i > 0 and (script[i - 1] == '=' or script[i - 1] == '!' or script[i - 1] == '<' or script[i - 1] == '>')) continue;

        var left = i;
        while (left > 0) {
            const c = script[left - 1];
            if (c == '+' or c == '-' or c == '*' or c == '/' or c == '%' or c == '|' or c == '&' or c == '^' or c == '?') {
                left -= 1;
                continue;
            }
            break;
        }
        while (left > 0 and std.ascii.isWhitespace(script[left - 1])) left -= 1;
        if (left == 0) continue;
        if (script[left - 1] == ']') return true;

        var ident_start = left;
        while (ident_start > 0 and isJsIdentChar(script[ident_start - 1])) ident_start -= 1;
        if (ident_start == left) continue;
        while (ident_start > 0 and std.ascii.isWhitespace(script[ident_start - 1])) ident_start -= 1;
        if (ident_start > 0 and script[ident_start - 1] == '.') return true;
    }
    return false;
}

/// Conservatively determines whether a `browseros-neo` `run` script that calls
/// `evaluateInPage` may mutate page DOM, browser storage, navigation, or
/// external state. Pure read-only DOM queries (such as reading `document.title`
/// or `document.querySelector('h1').innerText.trim()`) return false.
fn evaluateInPageScriptMayMutate(script: []const u8) bool {
    const dom_mutating_tokens = [_][]const u8{
        "innerhtml",
        "outerhtml",
        "insertadjacent",
        "setattribute",
        "removeattribute",
        "classlist",
        ".style",
        "appendchild",
        "removechild",
        "insertbefore",
        "replacechild",
        "createelement",
        "dispatchevent",
        ".remove(",
        ".append(",
        ".prepend(",
        ".after(",
        ".before(",
        ".focus(",
        ".blur(",
        ".scrollto(",
        ".scrollby(",
        "localstorage",
        "sessionstorage",
        "indexeddb",
        "document.cookie",
        "location.",
        "location=",
        "location =",
        "history.",
        "window.open",
        "document.write",
        "document.writeln",
        "document.open",
        "document.close",
        "eval(",
        "new function",
        "import(",
        "websocket",
        "eventsource",
        "postmessage",
        "object.assign",
        "defineproperty",
        "execcommand",
        "clipboard",
        "requestsubmit",
        "delete ",
    };
    for (dom_mutating_tokens) |needle| {
        if (containsIgnoreCase(script, needle)) return true;
    }
    return hasMemberAssignment(script);
}

/// Returns true when a `browseros-neo` `run` script may mutate external state,
/// write files, or run mutating in-page code. Empty/malformed arguments
/// conservatively return true.
fn browserRunArgsMayMutate(arguments_json: []const u8) bool {
    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    const parsed = std.json.parseFromSliceLeaky(std.json.Value, arena.allocator(), arguments_json, .{}) catch return true;
    if (parsed != .object) return true;
    const script_val = parsed.object.get("script") orelse parsed.object.get("code") orelse return true;
    if (script_val != .string) return true;
    const script = std.mem.trim(u8, script_val.string, " \t\r\n");
    if (script.len == 0) return true;

    const mutating_tokens = [_][]const u8{
        ".click(",
        ".click_at(",
        ".fill(",
        ".type(",
        ".type_at(",
        ".press(",
        ".check(",
        ".uncheck(",
        ".select(",
        ".selectoption(",
        ".drag(",
        ".drag_at(",
        ".upload(",
        ".download(",
        ".pdf(",
        ".savehelper(",
        ".submit(",
        ".act(",
        "dialog_accept",
        "dialog_dismiss",
        "fetch(",
        "xmlhttprequest",
        "sendbeacon",
        "helpers[",
    };
    for (mutating_tokens) |needle| {
        if (containsIgnoreCase(script, needle)) return true;
    }
    if (containsIgnoreCase(script, ".evaluateinpage(") and evaluateInPageScriptMayMutate(script)) {
        return true;
    }

    const readonly_sdk_calls = [_][]const u8{
        "browser.open(",
        "page.goto(",
        "page.read(",
        "page.snapshot(",
        "page.grep(",
        "page.screenshot(",
        "page.waitfortext(",
        "browser.tabs(",
        "browser.pages.list(",
        "browser.page(",
    };
    for (readonly_sdk_calls) |needle| {
        if (containsIgnoreCase(script, needle)) return false;
    }
    return true;
}

/// Returns true if a tool call may mutate the workspace, Fossil state, or
/// external systems. Returns false only for strictly read-only workspace or
/// read-only browser inspection tools so pure-read steps can skip redundant
/// full-tree Fossil scans while keeping full durability for mutating, shell,
/// and unknown calls.
pub fn toolCallMayMutateWorkspace(tool_name: []const u8, arguments_json: []const u8) bool {
    if (std.mem.eql(u8, tool_name, "read_file") or
        std.mem.eql(u8, tool_name, "glob_files") or
        std.mem.eql(u8, tool_name, "grep_files") or
        std.mem.eql(u8, tool_name, "workspace_content") or
        std.mem.eql(u8, tool_name, "read_tool_result") or
        std.mem.eql(u8, tool_name, "capability_search") or
        std.mem.eql(u8, tool_name, "skill") or
        std.mem.eql(u8, tool_name, "classify"))
    {
        return false;
    }
    if (std.mem.eql(u8, tool_name, "fossil_workspace")) {
        return fossilWorkspaceArgsMayMutate(arguments_json);
    }
    if (browserToolActionName(tool_name)) |action| {
        if (std.ascii.eqlIgnoreCase(action, "name_session") or
            std.ascii.eqlIgnoreCase(action, "tabs") or
            std.ascii.eqlIgnoreCase(action, "navigate") or
            std.ascii.eqlIgnoreCase(action, "snapshot") or
            std.ascii.eqlIgnoreCase(action, "read") or
            std.ascii.eqlIgnoreCase(action, "grep") or
            std.ascii.eqlIgnoreCase(action, "screenshot") or
            std.ascii.eqlIgnoreCase(action, "wait") or
            std.ascii.eqlIgnoreCase(action, "read_output") or
            std.ascii.eqlIgnoreCase(action, "browser_profiles") or
            std.ascii.eqlIgnoreCase(action, "windows"))
        {
            return false;
        }
        if (std.ascii.eqlIgnoreCase(action, "run")) {
            return browserRunArgsMayMutate(arguments_json);
        }
        return true;
    }
    return true;
}

/// Returns true if any tool call in a step batch may mutate workspace state.
pub fn stepMayMutateWorkspace(tool_calls: []const types.ToolCall) bool {
    for (tool_calls) |call| {
        if (toolCallMayMutateWorkspace(call.name, call.arguments_json)) return true;
    }
    return false;
}

pub const AssignedStart = struct {
    task: workspace.Task,
    recycled: bool = false,
};

fn cleanUserGoal(raw: []const u8) []const u8 {
    const clean = @import("request_routing.zig").userRequestText(raw);
    return if (clean.len > 0) clean else raw;
}

pub fn startOrRecycleAssignedTask(
    alloc: std.mem.Allocator,
    manager: workspace.Manager,
    session: []const u8,
    project: []const u8,
    goal: []const u8,
    parent: ?workspace.Task,
    capability_override: ?[]const u8,
    skills: []const @import("../skills/skill_contract.zig").Skill,
    exclude_id: []const u8,
) !AssignedStart {
    return startOrRecycleAssignedTaskWithPlan(alloc, manager, session, project, goal, parent, capability_override, skills, exclude_id, null);
}

pub fn startOrRecycleAssignedTaskWithPlan(
    alloc: std.mem.Allocator,
    manager: workspace.Manager,
    session: []const u8,
    project: []const u8,
    goal: []const u8,
    parent: ?workspace.Task,
    capability_override: ?[]const u8,
    skills: []const @import("../skills/skill_contract.zig").Skill,
    exclude_id: []const u8,
    initial_plan: ?workspace.Manager.InitialPlan,
) !AssignedStart {
    const selection = @import("realisation_selection.zig");
    const admission = @import("contract_admission.zig");
    const effective_goal = cleanUserGoal(goal);
    const assignment = selection.assignGoalForManager(
        alloc,
        manager,
        effective_goal,
        capability_override,
        parent,
        project,
        skills,
    ) catch null;
    if (parent == null) {
        const recyclable = admission.findRecyclableContractWithAssignment(
            manager,
            exclude_id,
            effective_goal,
            project,
            assignment,
        ) catch null;
        if (recyclable) |recyclable_id| {
            if (manager.resumeTask(session, recyclable_id, project)) |resumed| {
                return .{ .task = resumed, .recycled = true };
            } else |err| switch (err) {
                error.OutOfMemory, error.Cancelled => return err,
                else => {},
            }
        }
    }
    return .{
        .task = try manager.startWithAssignmentAndPlan(session, project, effective_goal, parent, assignment, initial_plan),
        .recycled = false,
    };
}

pub const Turn = struct {
    manager: workspace.Manager,
    task: workspace.Task,
    recycled: bool = false,
    recovered_recipe: @import("execution_recovery.zig").SpecialistRecipe = .{},
    execution_guidance: @import("realisation_selection.zig").ExecutionGuidance = .{},
    contract_rubric_guidance: []const u8 = "",
    contract_rubric_review: []const u8 = "",
    reviewed_revision: ?[]const u8 = null,
    assessment: []const u8 = "",
    review_snapshot: []const u8 = "",
    recovery_context: []const u8 = "",
    recovered_candidate: ?[]const u8 = null,
    review_only_candidate: ?[]const u8 = null,
    source_basis: ?[]const u8 = null,
    prior_review_pages: []const []const u8 = &.{},
    prior_payloads: []const @import("../agent/runtime/review_evidence.zig").PayloadRef = &.{},
    prior_review_checkpoints: []const []const u8 = &.{},
    review_seen: std.StringHashMapUnmanaged(void) = .empty,
    review_progress_count: usize = 0,
    recorded_evidence: std.StringHashMapUnmanaged(void) = .empty,
    invocation_id: ?[]const u8 = null,
    assessment_record: ?[]const u8 = null,
    filesystem_view: bool = false,
    workspace_dirty: bool = false,
    had_mutating_step: bool = false,
    initial_checkpoint_deferred: bool = false,
    execution_lease: ?workspace.ExecutionLease = null,
    maintenance: ?@import("projection_maintenance.zig").Handle = null,
    projection_pin: ?@import("../shared/resource_pin.zig").Pin = null,
    canonical_outputs: @import("canonical_tool_outputs.zig").State = .{},

    pub fn begin(alloc: std.mem.Allocator, session: []const u8, parent_session: ?[]const u8, project: []const u8, prompt: []const u8) !?Turn {
        return beginResolved(alloc, session, parent_session, project, prompt, false);
    }

    pub fn beginResolved(alloc: std.mem.Allocator, session: []const u8, parent_session: ?[]const u8, project: []const u8, prompt: []const u8, continuing: bool) !?Turn {
        return beginResolvedWithContext(alloc, session, parent_session, project, prompt, continuing, null, &.{});
    }

    pub fn beginResolvedWithContext(
        alloc: std.mem.Allocator,
        session: []const u8,
        parent_session: ?[]const u8,
        project: []const u8,
        prompt: []const u8,
        continuing: bool,
        capability_override: ?[]const u8,
        skills: []const @import("../skills/skill_contract.zig").Skill,
    ) !?Turn {
        return beginResolvedWithOptions(alloc, session, parent_session, project, prompt, continuing, capability_override, skills, false);
    }

    pub fn beginResolvedWithOptions(
        alloc: std.mem.Allocator,
        session: []const u8,
        parent_session: ?[]const u8,
        project: []const u8,
        prompt: []const u8,
        continuing: bool,
        capability_override: ?[]const u8,
        skills: []const @import("../skills/skill_contract.zig").Skill,
        defer_initial_checkpoint: bool,
    ) !?Turn {
        return beginResolvedWithPlan(alloc, session, parent_session, project, prompt, continuing, capability_override, skills, defer_initial_checkpoint, null, false);
    }

    pub fn beginResolvedWithPlan(
        alloc: std.mem.Allocator,
        session: []const u8,
        parent_session: ?[]const u8,
        project: []const u8,
        prompt: []const u8,
        continuing: bool,
        capability_override: ?[]const u8,
        skills: []const @import("../skills/skill_contract.zig").Skill,
        defer_initial_checkpoint: bool,
        initial_plan: ?workspace.Manager.InitialPlan,
        newly_created_by_caller: bool,
    ) !?Turn {
        const manager = try workspace.Manager.ensureBound(alloc);
        const parent = if (parent_session) |id| try manager.active(id) else null;
        var recycled = false;
        var freshly_started = newly_created_by_caller;
        var task = if (try manager.active(session)) |active| active else blk: {
            const started = try startOrRecycleAssignedTaskWithPlan(alloc, manager, session, project, prompt, parent, capability_override, skills, "", initial_plan);
            recycled = started.recycled;
            freshly_started = !started.recycled;
            break :blk started.task;
        };
        var turn: Turn = .{
            .manager = manager,
            .task = task,
            .recycled = recycled,
            .execution_lease = (try manager.tryTaskExecutionLease(task.id)) orelse return error.WorkspaceExecutionBusy,
        };
        errdefer turn.release();
        task = try manager.refreshTaskContext(task);
        turn.task = task;
        if (task.authority != null) return error.CompanyExecutionIsolationRequired;
        if (!std.mem.eql(u8, project, task.project_root)) return error.TaskProjectMismatch;
        try manager.validateTaskBasis(task);
        var invocation: [16]u8 = undefined;
        @import("../shared/io.zig").getIo().random(&invocation);
        turn.invocation_id = try workspace.hash(alloc, &invocation);
        const clean_prompt = cleanUserGoal(prompt);
        if (task.state == .publication_pending or (task.state == .accepted and try manager.publicationPending(task))) {
            const steering = !continuing and parent_session == null and !std.ascii.eqlIgnoreCase(std.mem.trim(u8, clean_prompt, " \t\r\n"), "continue") and !std.mem.eql(u8, clean_prompt, task.definition.objective);
            if (steering) {
                if (try manager.publicationCommitted(task)) {
                    _ = try manager.retryPublication(task);
                    try manager.acknowledge(task);
                    const started = try startOrRecycleAssignedTaskWithPlan(alloc, manager, session, project, clean_prompt, parent, capability_override, skills, task.id, initial_plan);
                    task = started.task;
                    turn.recycled = started.recycled;
                    freshly_started = !started.recycled;
                    try turn.selectTask(task);
                } else {
                    task = try manager.reopenUnpublished(task);
                }
            } else {
                turn.recovered_candidate = try manager.pendingCandidate(task);
                _ = (try manager.retryPublication(task)) orelse return error.WorkspaceRecoveryRequired;
                turn.task = try manager.loadTask(task.id);
                try turn.refreshRecipe(alloc, &.{}, project, skills);
                return turn;
            }
        }
        if (task.state == .conflict) return error.WorkspaceMergeConflict;
        if (task.state == .accepted) {
            const started = try startOrRecycleAssignedTaskWithPlan(alloc, manager, session, project, clean_prompt, parent, capability_override, skills, task.id, initial_plan);
            task = started.task;
            turn.recycled = started.recycled;
            freshly_started = !started.recycled;
            try turn.selectTask(task);
        }
        turn.task = if (task.state == .active) task else try manager.setState(task.id, .active);
        if (continuing or std.ascii.eqlIgnoreCase(std.mem.trim(u8, clean_prompt, " \t\r\n"), "continue")) turn.review_only_candidate = try manager.retainedReviewCandidate(turn.task);
        if (!continuing and !turn.recycled and parent_session == null and !std.mem.eql(u8, clean_prompt, task.definition.objective)) {
            turn.task = try manager.amend(task, clean_prompt);
        }
        try turn.refreshRecipe(alloc, &.{}, project, skills);
        if (turn.recycled) {
            try manager.record(turn.task, "contract_recycled", .{
                .realisation_id = turn.recovered_recipe.realisation_id,
                .required_tools = turn.recovered_recipe.required_tools,
                .skill_bindings = turn.recovered_recipe.skill_bindings,
            });
        }
        try manager.record(turn.task, "user_request", .{ .text = prompt, .origin = if (parent_session == null) "user" else "delegation" });
        const fresh_initial_plan_pinned = defer_initial_checkpoint and initial_plan != null and freshly_started and
            !turn.recycled and turn.task.amendments.len == 0 and !turn.task.revision_pending and
            turn.task.model_basis != null and turn.task.model_basis.?.capability != null;
        const can_defer_checkpoint = defer_initial_checkpoint and !turn.recycled and
            turn.task.amendments.len == 0 and !turn.task.revision_pending and
            turn.task.model_basis != null and turn.task.model_basis.?.capability == null;
        if (fresh_initial_plan_pinned) {
            // The initial task contract and pinned plan were already committed
            // together; `user_request` stays durably synced in the local journal
            // and flushes on the next checkpoint, review, or retain without
            // adding an extra pre-LLM Fossil commit.
            turn.initial_checkpoint_deferred = false;
        } else if (can_defer_checkpoint) {
            turn.initial_checkpoint_deferred = true;
        } else {
            _ = try manager.checkpoint(turn.task);
        }
        turn.recovery_context = try @import("execution_recovery.zig").context(manager, turn.task);
        turn.projection_pin = try @import("../shared/resource_pin.zig").acquire(try @import("filesystem_projection.zig").retentionPath(manager, turn.task), manager.operation_control);
        {
            var proj_scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer proj_scratch.deinit();
            var projection_manager = manager;
            projection_manager.alloc = proj_scratch.allocator();
            try @import("filesystem_projection.zig").prepare(projection_manager, turn.task);
        }
        turn.filesystem_view = true;
        if (turn.task.model_basis) |basis| if (basis.execution.projections != null) {
            turn.maintenance = @import("projection_maintenance.zig").Handle.start(manager) catch null;
        };
        return turn;
    }

    pub fn refreshRecipe(
        self: *Turn,
        alloc: std.mem.Allocator,
        existing_bindings: []const @import("../skills/skill_invocation.zig").ExplicitBinding,
        workspace_root: []const u8,
        skills: []const @import("../skills/skill_contract.zig").Skill,
    ) !void {
        const recovery = @import("execution_recovery.zig");
        self.recovered_recipe = try recovery.recoverRecipe(alloc, self.manager, self.task);
        self.execution_guidance = try recovery.hydrateExecutionGuidance(
            alloc,
            self.manager,
            self.task,
            self.recovered_recipe,
            existing_bindings,
            workspace_root,
            skills,
        );
        try self.loadContractRubric(alloc);
    }

    /// Load ONLY the single winning capability's `rubrics/<capability_id>.json`
    /// from Fossil `trunk` (0 tokens for all other capabilities, and gracefully
    /// empty when absent for legacy capabilities). Strictly read-only browser
    /// lookup prompts skip company rubric injection so coincidental URL/domain
    /// keyword overlap never forces heavy contract review on a pure page read.
    pub fn loadContractRubric(self: *Turn, alloc: std.mem.Allocator) !void {
        self.contract_rubric_guidance = "";
        self.contract_rubric_review = "";
        if (review.isReadOnlyBrowserLookupRequest(self.task.definition.objective)) return;
        const capability_id = self.recovered_recipe.capability_id orelse
            (if (self.execution_guidance.capability.len > 0) self.execution_guidance.capability else null) orelse
            (if (self.task.model_basis) |basis| basis.capability else null);
        const cap = capability_id orelse return;
        const contract_rubric = @import("contract_rubric.zig");
        const loaded = contract_rubric.loadForCapability(alloc, self.manager, "trunk", cap) catch |err| switch (err) {
            error.OutOfMemory => return err,
            else => return,
        };
        const rubric = loaded orelse return;
        self.contract_rubric_guidance = try contract_rubric.formatGuidance(alloc, rubric);
        self.contract_rubric_review = try contract_rubric.formatReviewPromptSection(alloc, rubric);
    }

    fn selectTask(self: *Turn, task: workspace.Task) !void {
        if (!std.mem.eql(u8, task.id, self.task.id)) {
            const lease = (try self.manager.tryTaskExecutionLease(task.id)) orelse return error.WorkspaceExecutionBusy;
            self.release();
            self.execution_lease = lease;
        }
        self.task = task;
    }

    pub fn canonicalSink(self: *Turn, session: []const u8) @import("../tooling/canonical_tool_output.zig").Sink {
        self.canonical_outputs.session = session;
        return .{ .context = self, .capture_fn = captureCanonicalOutput };
    }

    fn captureCanonicalOutput(context: *anyopaque, _: std.mem.Allocator, capture: @import("../tooling/canonical_tool_output.zig").Capture) !void {
        const self: *Turn = @ptrCast(@alignCast(context));
        try self.canonical_outputs.capture(self.manager, self.task, capture);
    }

    pub fn projectCanonicalMessages(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage, cap: usize) []const types.ChatMessage {
        return self.canonical_outputs.projectMessages(alloc, self.manager, self.task, messages, cap) catch |err| {
            @import("../shared/debug_trace.zig").logf("workspace", "canonical MCP actor view unavailable err={s}", .{@errorName(err)});
            return messages;
        };
    }

    pub fn release(self: *Turn) void {
        self.canonical_outputs.deinit();
        if (self.maintenance) |maintenance| maintenance.stop();
        self.maintenance = null;
        if (self.projection_pin) |pin| pin.close();
        self.projection_pin = null;
        if (self.execution_lease) |lease| lease.release();
        self.execution_lease = null;
    }

    /// Check execution prerequisites without assembling historical review pages.
    pub fn prepareExecution(self: *Turn, alloc: std.mem.Allocator) !void {
        const coding = if (self.task.model_basis) |basis| if (basis.capability) |id| std.mem.eql(u8, id, "coding_task") else false else false;
        if (coding) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var scratch_manager = self.manager;
            scratch_manager.alloc = scratch.allocator();
            const fp = if (self.task.authority != null)
                try @import("company_validation.zig").fingerprint(scratch_manager, self.task)
            else
                try @import("source_state.zig").fingerprint(scratch.allocator(), self.task.project_root, self.manager.repository);
            self.source_basis = try alloc.dupe(u8, fp);
        }
    }

    // Checkpoints and reviews share these retained-evidence traversal paths.
    pub noinline fn progress(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage) !void {
        try self.progressWithOptions(alloc, messages, true);
    }

    /// Lightweight per-step progress update for active work turns. Skips
    /// redundant full-tree projection and Fossil checkpoint scans when the
    /// prior step ran only strictly read-only inspection tools and no contract
    /// version change or user amendment occurred, while still recording tool
    /// evidence into the durable local journal for the next full checkpoint.
    pub noinline fn progressStep(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage) !void {
        try self.progressWithOptions(alloc, messages, false);
    }

    fn progressWithOptions(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage, force_full_checkpoint: bool) !void {
        var needs_full_checkpoint = force_full_checkpoint or self.workspace_dirty;
        const latest = try self.manager.loadTask(self.task.id);
        if (latest.definition.version != self.task.definition.version) {
            self.invalidateAssessment();
            needs_full_checkpoint = true;
        }
        self.task = latest;
        var projection_synced = false;
        if (self.filesystem_view and needs_full_checkpoint) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var projection_manager = self.manager;
            projection_manager.alloc = scratch.allocator();
            if (try @import("filesystem_projection.zig").checkpoint(projection_manager, self.task)) self.invalidateAssessment();
            try @import("filesystem_projection.zig").prepare(projection_manager, self.task);
            projection_synced = true;
        }
        {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            const s_alloc = scratch.allocator();
            var scratch_manager = self.manager;
            scratch_manager.alloc = s_alloc;
            const evidence = try review.collectToolEvidence(s_alloc, messages);
            const coding = if (self.task.model_basis) |basis| if (basis.capability) |id| std.mem.eql(u8, id, "coding_task") else false else false;
            const scratch_source = if (coding)
                if (!needs_full_checkpoint and self.source_basis != null)
                    self.source_basis
                else if (self.task.authority != null)
                    try @import("company_validation.zig").fingerprint(scratch_manager, self.task)
                else
                    try @import("source_state.zig").fingerprint(s_alloc, self.task.project_root, self.manager.repository)
            else
                null;
            for (evidence) |original_record| {
                var record = original_record;
                if (self.invocation_id) |invocation| if (record.assistant_index) |index| if (record.raw_call_id) |id| {
                    record.action_id = try actionIdentity(s_alloc, invocation, index, id);
                    record.id = try s_alloc.print("execution:{s}:{s}", .{ record.action_id.?, record.id });
                };
                record.source = scratch_source;
                if (self.recorded_evidence.contains(record.id)) continue;
                try scratch_manager.record(self.task, "tool_evidence", &[_]review.Evidence{record});
                if (try @import("evidence_receipt.zig").derive(s_alloc, record)) |receipt| try scratch_manager.record(self.task, "command_receipt", receipt);
                if (scratch_source) |current| if (self.source_basis) |previous| {
                    if (record.status == .success and record.tool != null and (std.mem.eql(u8, record.tool.?, "shell") or std.mem.eql(u8, record.tool.?, "shell_input")) and std.mem.eql(u8, current, previous)) {
                        try scratch_manager.record(self.task, "source_validation", .{ .evidence = record.id, .source = current });
                    }
                };
                try self.recorded_evidence.put(alloc, try alloc.dupe(u8, record.id), {});
            }
            self.source_basis = if (scratch_source) |s|
                if (self.source_basis != null and std.mem.eql(u8, self.source_basis.?, s))
                    self.source_basis
                else
                    try alloc.dupe(u8, s)
            else
                null;
        }
        // User corrections are authenticated by the runtime's message origin.
        for (messages) |message| {
            if (message.role == .user and (message.context_origin == .user_turn or message.restored_steering)) {
                if (message.content) |content| {
                    const previous_version = self.task.definition.version;
                    self.task = try self.manager.amend(self.task, content);
                    if (self.task.definition.version != previous_version) {
                        self.invalidateAssessment();
                        needs_full_checkpoint = true;
                    }
                }
            }
        }
        if (self.filesystem_view and needs_full_checkpoint and !projection_synced) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var projection_manager = self.manager;
            projection_manager.alloc = scratch.allocator();
            if (try @import("filesystem_projection.zig").checkpoint(projection_manager, self.task)) self.invalidateAssessment();
            try @import("filesystem_projection.zig").prepare(projection_manager, self.task);
        }
        if (needs_full_checkpoint) {
            var cp_scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer cp_scratch.deinit();
            var cp_manager = self.manager;
            cp_manager.alloc = cp_scratch.allocator();
            _ = try cp_manager.checkpoint(self.task);
            self.workspace_dirty = false;
        }
    }

    fn invalidateAssessment(self: *Turn) void {
        self.reviewed_revision = null;
        self.assessment = "";
        self.assessment_record = null;
        self.review_snapshot = "";
        self.review_only_candidate = null;
        self.prior_review_pages = &.{};
        self.prior_payloads = &.{};
        self.prior_review_checkpoints = &.{};
        self.review_seen = .empty;
        self.review_progress_count = 0;
    }

    /// The caller owns a turn arena. The bounded operation joins its worker
    /// before returning, including when collection times out or is cancelled.
    pub fn beforeReviewControlled(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage, cancel: *std.atomic.Value(bool), deadline: std.Io.Clock.Timestamp) ![]const review.Evidence {
        const Result = struct {
            records: []const review.Evidence,
            pub fn deinit(_: *@This(), _: std.mem.Allocator) void {}
        };
        const Operation = struct {
            turn: *Turn,
            alloc: std.mem.Allocator,
            messages: []const types.ChatMessage,
            control: @import("../shared/bounded_operation.zig").Control,
            pub fn run(value: @This()) !Result {
                const previous = value.turn.manager.operation_control;
                value.turn.manager.operation_control = value.control;
                defer value.turn.manager.operation_control = previous;
                return .{ .records = try value.turn.beforeReview(value.alloc, value.messages) };
            }
        };
        const result = try @import("../shared/bounded_operation.zig").run(Result, alloc, cancel, deadline, Operation{ .turn = self, .alloc = alloc, .messages = messages, .control = .{ .cancel = cancel, .deadline = deadline } });
        return result.records;
    }

    fn dupePayloadRef(alloc: std.mem.Allocator, reference: @import("../agent/runtime/review_evidence.zig").PayloadRef) !@import("../agent/runtime/review_evidence.zig").PayloadRef {
        return .{
            .id = try alloc.dupe(u8, reference.id),
            .path = try alloc.dupe(u8, reference.path),
            .bytes = reference.bytes,
            .sha256 = try alloc.dupe(u8, reference.sha256),
            .identity_sha256 = if (reference.identity_sha256) |s| try alloc.dupe(u8, s) else null,
        };
    }

    fn appendReviewEvidence(self: *Turn, alloc: std.mem.Allocator, rows: *std.ArrayList(review.Evidence), payloads: *std.ArrayList(@import("../agent/runtime/review_evidence.zig").PayloadRef), record: review.Evidence) !void {
        const detached = try @import("review_spool.zig").detach(alloc, self.manager.root, record);
        try rows.append(alloc, detached.record);
        if (detached.payload) |reference| try payloads.append(self.manager.alloc, try dupePayloadRef(self.manager.alloc, reference));
    }

    fn appendJournalEvidence(self: *Turn, alloc: std.mem.Allocator, rows: *std.ArrayList(JournalEvidence), payloads: *std.ArrayList(@import("../agent/runtime/review_evidence.zig").PayloadRef), record: review.Evidence, at_ms: i64, history_path: []const u8, within_row_index: usize) !void {
        const detached = try @import("review_spool.zig").detach(alloc, self.manager.root, record);
        try rows.append(alloc, .{ .record = detached.record, .recorded_at_ms = at_ms, .history_path = try alloc.dupe(u8, history_path), .within_row_index = within_row_index });
        if (detached.payload) |reference| try payloads.append(self.manager.alloc, try dupePayloadRef(self.manager.alloc, reference));
    }

    pub noinline fn beforeReview(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage) ![]const review.Evidence {
        try self.progress(self.manager.alloc, messages);
        if (self.task.revision_pending) return error.TaskContractRevisionPending;
        self.reviewed_revision = try self.manager.checkpoint(self.task);
        var evidence: std.ArrayList(review.Evidence) = .empty;
        var tool_evidence_ids: std.StringHashMapUnmanaged(void) = .empty;
        var payloads: std.ArrayList(@import("../agent/runtime/review_evidence.zig").PayloadRef) = .empty;
        var pages: std.ArrayList([]const u8) = .empty;
        var page_bytes: usize = 0;
        var checkpoints: std.ArrayList([]const u8) = .empty;
        var current_validations: std.ArrayList([]const u8) = .empty;
        for (self.task.company_reads) |reference| {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var reader = self.manager;
            reader.alloc = scratch.allocator();
            const bytes = try reader.contentAt(reference.path, reference.revision);
            try self.appendReviewEvidence(alloc, &evidence, &payloads, .{ .id = try reader.alloc.print("workspace-read:{s}", .{try workspace.hash(reader.alloc, bytes)}), .kind = .verification, .status = .success, .content = bytes });
        }
        if (self.task.authority != null) {
            const prefix = try alloc.print("company/checkpoints/{s}/", .{self.task.id});
            for (try self.manager.inventory(self.reviewed_revision.?)) |path| {
                if (!std.mem.startsWith(u8, path, prefix)) continue;
                const name = std.Io.Dir.path.basename(path);
                if (name.len <= 5 or !std.mem.endsWith(u8, name, ".json")) return error.WorkspaceVerificationFailed;
                var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
                defer scratch.deinit();
                var reader = self.manager;
                reader.alloc = scratch.allocator();
                _ = (try reader.companyCheckpointRevision(self.task, name[0 .. name.len - 5])) orelse return error.WorkspaceVerificationFailed;
                const bytes = try reader.contentAt(path, self.reviewed_revision.?);
                try self.appendReviewEvidence(alloc, &evidence, &payloads, .{ .id = try reader.alloc.print("workspace-checkpoint:{s}", .{try workspace.hash(reader.alloc, bytes)}), .kind = .verification, .status = .success, .content = bytes });
            }
        }
        if (self.task.capability_runtime_receipt != null) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var reader = self.manager;
            reader.alloc = scratch.allocator();
            if (try @import("capability_runtime.zig").reviewReceipt(reader, self.task, self.reviewed_revision.?)) |receipt| try self.appendReviewEvidence(alloc, &evidence, &payloads, .{ .id = try reader.alloc.print("capability-runtime:{s}", .{try workspace.hash(reader.alloc, receipt)}), .kind = .verification, .status = .success, .content = receipt });
        }
        var journal_evidence: std.ArrayList(JournalEvidence) = .empty;
        var history = try self.manager.historyCursor(self.task, self.reviewed_revision.?);
        while (history.offset < history.paths.len) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var reader = self.manager;
            reader.alloc = scratch.allocator();
            const a = reader.alloc;
            const start = history.offset;
            const batch = (try history.next(a)) orelse break;
            for (batch, 0..) |bytes, batch_index| {
                const history_path = history.paths[start + batch_index];
                const Entry = struct { kind: []const u8, task: []const u8, contract_version: u32, recorded_at_ms: std.json.Value = .null, value: std.json.Value };
                const entry = (try std.json.parseFromSlice(Entry, a, bytes, .{ .ignore_unknown_fields = true })).value;
                if (!std.mem.eql(u8, entry.task, self.task.id)) return error.InvalidWorkspaceJournal;
                const at_ms = journalTimestamp(entry.recorded_at_ms);
                if (std.mem.eql(u8, entry.kind, "canonical_tool_output")) {
                    const canonical = @import("../tooling/canonical_tool_output.zig");
                    const record = try std.json.parseFromValueLeaky(canonical.Record, a, entry.value, .{});
                    const companion = try @import("canonical_tool_outputs.zig").evidence(a, self.task.id, record);
                    if (tool_evidence_ids.contains(companion.id)) continue;
                    try self.appendJournalEvidence(alloc, &journal_evidence, &payloads, companion, at_ms, history_path, 0);
                    try tool_evidence_ids.put(alloc, try alloc.dupe(u8, companion.id), {});
                    continue;
                }
                if (self.source_basis) |source| {
                    const model = @import("definition.zig");
                    if (std.mem.eql(u8, entry.kind, "source_validation") and
                        entry.contract_version >= (self.task.source_validation_version orelse 1) and
                        std.mem.eql(u8, model.text(entry.value, "source"), source))
                    {
                        try current_validations.append(alloc, try alloc.dupe(u8, model.text(entry.value, "evidence")));
                    }
                }
                if (entry.contract_version == self.task.definition.version and (std.mem.eql(u8, entry.kind, "review_request") or std.mem.eql(u8, entry.kind, "review_evidence_page") or std.mem.eql(u8, entry.kind, "review_segment_assessment"))) {
                    if (entry.value == .object) if (entry.value.object.get("data")) |data| if (data == .string) try self.trackReview(entry.kind, data.string, false);
                }
                if (std.mem.eql(u8, entry.kind, "command_receipt") or std.mem.eql(u8, entry.kind, "ui_source_validation")) {
                    const content = try std.json.Stringify.valueAlloc(a, entry.value, .{});
                    try self.appendJournalEvidence(alloc, &journal_evidence, &payloads, .{
                        .id = try a.print("command-receipt:{s}", .{try workspace.hash(a, content)}),
                        .kind = .verification,
                        .content = content,
                        .status = if (std.mem.eql(u8, @import("definition.zig").text(entry.value, "outcome"), "failed") or std.mem.eql(u8, @import("definition.zig").text(entry.value, "status"), "failed")) .failure else if (std.mem.eql(u8, entry.kind, "ui_source_validation") and std.mem.eql(u8, @import("definition.zig").text(entry.value, "status"), "passed")) .success else null,
                        .action_id = @import("definition.zig").text(entry.value, "action_id"),
                        .source = @import("definition.zig").text(entry.value, "source"),
                    }, at_ms, history_path, 0);
                }
                if (std.mem.eql(u8, entry.kind, "review_evidence_page") and entry.contract_version == self.task.definition.version) {
                    if (entry.value == .object) if (entry.value.object.get("data")) |data| if (data == .string and data.string.len <= 256 * 1024 - page_bytes) {
                        // Raw replay is a bounded convenience window. Independent
                        // segment decisions below preserve progress beyond it.
                        try pages.append(self.manager.alloc, try self.manager.alloc.dupe(u8, data.string));
                        page_bytes += data.string.len;
                    };
                }
                if (std.mem.eql(u8, entry.kind, "review_segment_assessment") and entry.contract_version == self.task.definition.version) {
                    if (entry.value == .object) if (entry.value.object.get("data")) |data| if (data == .string) try checkpoints.append(self.manager.alloc, try self.manager.alloc.dupe(u8, data.string));
                }
                if (!std.mem.eql(u8, entry.kind, "tool_evidence")) continue;
                const records = (try std.json.parseFromValue([]review.Evidence, a, entry.value, .{})).value;
                for (records, 0..) |record, record_index| {
                    if (tool_evidence_ids.contains(record.id)) continue;
                    try self.appendJournalEvidence(alloc, &journal_evidence, &payloads, record, at_ms, history_path, record_index);
                    try tool_evidence_ids.put(alloc, try alloc.dupe(u8, record.id), {});
                }
            }
        }
        // History paths are content hashes, not chronological order. Keep the
        // persisted evidence unchanged while ordering this request's view by
        // host timestamp. Legacy or malformed timestamps sort at zero; path and
        // row position make ties deterministic. Reverse preload sees newest first.
        std.mem.sort(JournalEvidence, journal_evidence.items, {}, JournalEvidence.oldestFirst);
        for (journal_evidence.items) |item| try evidence.append(alloc, item.record);
        self.prior_review_pages = pages.items;
        self.prior_review_checkpoints = checkpoints.items;
        const inputs = try self.manager.reviewInputs(self.task, self.reviewed_revision.?);
        self.review_snapshot = inputs.snapshot;
        if (self.source_basis) |source| {
            const content = try std.json.Stringify.valueAlloc(alloc, .{ .source_hash = source, .current_validation_evidence = current_validations.items, .note = "For coding_validation, inspect and cite a listed current_validation_evidence ID (or its matching command receipt). These commands succeeded against unchanged current source bytes; independently assess whether their checks cover the request. An empty list means a check must run against the final source before completion. A successful command that changed source is not a current validation. This source-state record alone proves neither coverage nor completion." }, .{});
            try self.appendReviewEvidence(alloc, &evidence, &payloads, .{ .id = try alloc.print("source-state:{s}", .{try workspace.hash(alloc, content)}), .kind = .verification, .content = content });
        }
        try self.appendReviewEvidence(alloc, &evidence, &payloads, try review.workspaceEvidence(alloc, self.review_snapshot));
        for (inputs.files) |file| {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            var reader = self.manager;
            reader.alloc = scratch.allocator();
            const bytes = try reader.contentAt(file.path, self.reviewed_revision.?);
            if (!std.mem.eql(u8, file.hash, try workspace.hash(reader.alloc, bytes))) return error.WorkspaceVerificationFailed;
            const content = if (std.unicode.utf8ValidateSlice(bytes)) bytes else blk: {
                const buffer = try reader.alloc.alloc(u8, std.base64.standard.Encoder.calcSize(bytes.len));
                break :blk try std.json.Stringify.valueAlloc(reader.alloc, .{ .encoding = "base64", .bytes = bytes.len, .sha256 = file.hash, .content = std.base64.standard.Encoder.encode(buffer, bytes) }, .{});
            };
            try self.appendReviewEvidence(alloc, &evidence, &payloads, .{ .id = try reader.alloc.print("workspace-file:{s}:{s}", .{ file.hash, file.path }), .kind = .workspace, .content = content, .source = file.path });
        }
        self.prior_payloads = payloads.items;
        return evidence.toOwnedSlice(alloc);
    }

    pub fn journal(self: *Turn) review.Journal {
        return .{ .context = self, .record_fn = recordReview };
    }

    pub fn actionIdentity(alloc: std.mem.Allocator, invocation: []const u8, assistant_index: usize, call: []const u8) ![]const u8 {
        return alloc.print("{s}:{d}:{s}", .{ invocation, assistant_index, try workspace.hash(alloc, call) });
    }

    /// Only distinct delivered byte ranges or independent segment findings
    /// renew an attempt. This query performs no I/O after a deadline expires.
    pub fn reviewProgress(self: *Turn) ![]const u8 {
        return self.manager.alloc.print("{d}", .{self.review_progress_count});
    }

    fn inspectionKey(self: *Turn, scratch: std.mem.Allocator, id: []const u8, payload: []const u8, offset: usize, bytes: usize, segment: []const u8, advance: bool) !void {
        const raw = try std.json.Stringify.valueAlloc(scratch, .{ .id = id, .payload = payload, .offset = offset, .bytes = bytes, .segment = segment }, .{});
        const key = try workspace.hash(self.manager.alloc, raw);
        const slot = try self.review_seen.getOrPut(self.manager.alloc, key);
        if (!slot.found_existing and advance) self.review_progress_count += 1;
    }

    fn trackReview(self: *Turn, kind: []const u8, raw: []const u8, advance: bool) !void {
        const segment = std.mem.eql(u8, kind, "review_segment_assessment");
        const page = std.mem.eql(u8, kind, "review_evidence_page");
        const initial = std.mem.eql(u8, kind, "review_request");
        if (!segment and !page and !initial) return;
        var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena.deinit();
        const a = arena.allocator();
        const model = @import("definition.zig");
        const value = std.json.parseFromSliceLeaky(std.json.Value, a, raw, .{}) catch return;
        if (segment) {
            const key = try self.manager.alloc.print("assessment:{s}", .{try workspace.hash(a, raw)});
            const slot = try self.review_seen.getOrPut(self.manager.alloc, key);
            if (!slot.found_existing and advance) self.review_progress_count += 1;
            return;
        }
        const id = model.text(value, "id");
        const hash = model.text(value, "sha256");
        const content = model.text(value, "content");
        if (page and id.len > 0 and hash.len == 64 and content.len > 0) {
            if (model.field(value, "offset")) |offset| if (offset == .integer and offset.integer >= 0) try self.inspectionKey(a, id, hash, @intCast(offset.integer), content.len, try workspace.hash(a, content), advance);
        }
        for (model.items(value, "evidence")) |entry| {
            const complete = model.field(entry, "complete") orelse continue;
            const bytes = model.field(entry, "bytes") orelse continue;
            const entry_id = model.text(entry, "id");
            const entry_hash = model.text(entry, "sha256");
            if (complete != .bool or !complete.bool or bytes != .integer or bytes.integer < 0 or entry_id.len == 0 or entry_hash.len != 64) continue;
            // Inline complete records are delivered too. Initial packet records
            // seed deduplication without granting a retry for generated metadata.
            try self.inspectionKey(a, entry_id, entry_hash, 0, @intCast(bytes.integer), entry_hash, advance and !initial);
        }
    }

    fn recordReview(raw: *anyopaque, kind: []const u8, bytes: []const u8) !void {
        const self: *Turn = @ptrCast(@alignCast(raw));
        const id = try self.manager.recordReceipt(self.task, kind, .{ .at_ms = @import("../shared/io.zig").milliTimestamp(), .data = bytes });
        if (std.mem.eql(u8, kind, "review_assessment")) self.assessment_record = id;
        try self.trackReview(kind, bytes, true);
    }

    pub fn sealReview(self: *Turn) !void {
        // Only the host's audit journal may have advanced during assessment.
        // Fence actual branch edits before adding those audit records.
        const previous = self.reviewed_revision orelse return error.WorkspaceReviewRequired;
        var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer scratch.deinit();
        var reader = self.manager;
        reader.alloc = scratch.allocator();
        if (!std.mem.eql(u8, previous, try reader.currentRevision(self.task))) return error.WorkspaceRevisionChanged;
        self.reviewed_revision = try self.manager.checkpoint(self.task);
        var snapshot = (try std.json.parseFromSlice(std.json.Value, reader.alloc, self.review_snapshot, .{})).value;
        try snapshot.object.put(reader.alloc, "reviewed_revision", .{ .string = self.reviewed_revision.? });
        const serialized = try std.json.Stringify.valueAlloc(reader.alloc, snapshot, .{});
        self.review_snapshot = try self.manager.alloc.dupe(u8, serialized);
    }

    pub fn sourceAssessmentCurrent(self: *Turn, bytes: []const u8) !bool {
        const basis = self.task.model_basis orelse return true;
        if (basis.capability == null or !std.mem.eql(u8, basis.capability.?, "coding_task")) return true;
        var outer_scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer outer_scratch.deinit();
        const alloc = outer_scratch.allocator();
        var reader = self.manager;
        reader.alloc = alloc;
        const current = if (self.task.authority != null) try @import("company_validation.zig").fingerprint(reader, self.task) else try @import("source_state.zig").fingerprint(alloc, self.task.project_root, self.manager.repository);
        const assessment = try record_json.decode(@import("../agent/runtime/work_contract.zig").Assessment, alloc, bytes, .{});
        var validations: std.StringHashMapUnmanaged(void) = .empty;
        var receipts: std.StringHashMapUnmanaged([]const u8) = .empty;
        var history = try reader.historyCursor(self.task, self.reviewed_revision.?);
        while (history.offset < history.paths.len) {
            var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
            defer scratch.deinit();
            const a = scratch.allocator();
            const batch = (try history.next(a)) orelse break;
            for (batch) |raw| {
                const row = try std.json.parseFromSliceLeaky(std.json.Value, a, raw, .{});
                const model = @import("definition.zig");
                if (self.task.source_validation_version) |minimum| {
                    const version = model.field(row, "contract_version") orelse continue;
                    if (version != .integer or version.integer < minimum) continue;
                }
                const value = model.field(row, "value") orelse continue;
                if (std.mem.eql(u8, model.text(row, "kind"), "source_validation") and std.mem.eql(u8, model.text(value, "source"), current)) {
                    try validations.put(alloc, try alloc.dupe(u8, model.text(value, "evidence")), {});
                } else if (std.mem.eql(u8, model.text(row, "kind"), "command_receipt") and std.mem.eql(u8, model.text(value, "outcome"), "succeeded") and std.mem.eql(u8, model.text(value, "source"), current)) {
                    const content = try std.json.Stringify.valueAlloc(a, value, .{});
                    const reference = try alloc.print("command-receipt:{s}", .{try workspace.hash(a, content)});
                    try receipts.put(alloc, reference, try alloc.dupe(u8, model.text(value, "evidence_id")));
                }
            }
        }
        for (assessment.obligations) |obligation| {
            if (!std.mem.eql(u8, obligation.id, "coding_validation") or obligation.status != .met) continue;
            const supported = for (obligation.evidence) |id| {
                if (validations.contains(id)) break true;
                if (receipts.get(id)) |source| if (validations.contains(source)) break true;
            } else false;
            if (!supported) return false;
        }
        return true;
    }

    /// Lightweight host verification for strictly read-only browser lookup
    /// turns with zero workspace mutations. Records the observed tool evidence
    /// and seals a valid `work_contract.Assessment` receipt without running
    /// redundant filesystem projection diffs, full history replays, or a
    /// separate LLM reviewer round-trip.
    pub noinline fn fastVerifyReadOnly(self: *Turn, alloc: std.mem.Allocator, messages: []const types.ChatMessage) ![]const u8 {
        const latest = try self.manager.loadTask(self.task.id);
        if (latest.definition.version != self.task.definition.version or latest.revision_pending) {
            return error.StaleWorkContract;
        }
        self.task = latest;

        var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer scratch.deinit();
        const s_alloc = scratch.allocator();
        var scratch_manager = self.manager;
        scratch_manager.alloc = s_alloc;

        const collected = try review.collectToolEvidence(s_alloc, messages);
        var evidence_ids: std.ArrayList([]const u8) = .empty;
        for (collected) |original_record| {
            var record = original_record;
            if (self.invocation_id) |invocation| if (record.assistant_index) |index| if (record.raw_call_id) |id| {
                record.action_id = try actionIdentity(s_alloc, invocation, index, id);
                record.id = try s_alloc.print("execution:{s}:{s}", .{ record.action_id.?, record.id });
            };
            if (!self.recorded_evidence.contains(record.id)) {
                try scratch_manager.record(self.task, "tool_evidence", &[_]review.Evidence{record});
                try self.recorded_evidence.put(alloc, try alloc.dupe(u8, record.id), {});
            }
            if (evidence_ids.items.len < 32) {
                try evidence_ids.append(s_alloc, record.id);
            }
        }
        if (evidence_ids.items.len == 0) return error.MissingReadOnlyEvidence;

        const work_contract = @import("../agent/runtime/work_contract.zig");
        const reports = try s_alloc.alloc(work_contract.Report, self.task.definition.obligations.len);
        for (self.task.definition.obligations, reports) |obligation, *report| {
            report.* = .{
                .id = obligation.id,
                .status = .met,
                .evidence = evidence_ids.items,
                .note = "Verified read-only browser lookup with zero workspace mutations.",
            };
        }
        const assessment_json = try std.json.Stringify.valueAlloc(s_alloc, work_contract.Assessment{
            .contractId = self.task.definition.id,
            .version = self.task.definition.version,
            .obligations = reports,
        }, .{});
        const verified = try work_contract.assess(s_alloc, self.task.definition, assessment_json);
        if (verified.disposition != .fulfilled) return error.InvalidContractAssessment;

        self.assessment_record = try self.manager.recordReceipt(
            self.task,
            "review_assessment",
            .{ .at_ms = @import("../shared/io.zig").milliTimestamp(), .data = assessment_json },
        );
        self.reviewed_revision = try self.manager.checkpoint(self.task);
        self.assessment = try self.manager.alloc.dupe(u8, assessment_json);
        self.review_snapshot = "";
        return self.assessment;
    }

    pub fn publish(self: *Turn, candidate: []const u8) !void {
        _ = try self.manager.publish(self.task, .{
            .task_id = self.task.id,
            .revision = self.reviewed_revision orelse return error.WorkspaceReviewRequired,
            .contract_version = self.task.definition.version,
            .disposition = "fulfilled",
            .candidate = candidate,
            .assessment = self.assessment,
            .workspace_snapshot = self.review_snapshot,
            .assessment_record = self.assessment_record,
        });
        self.task = try self.manager.loadTask(self.task.id);
    }

    pub fn retain(self: *Turn) !void {
        var scratch = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer scratch.deinit();
        var worker = self.manager;
        worker.alloc = scratch.allocator();
        const current = try worker.loadTask(self.task.id);
        if (current.state == .active) self.task = try self.manager.setState(current.id, .paused);
        if (current.state != .accepted and current.state != .publication_pending) {
            if (self.filesystem_view) _ = try @import("filesystem_projection.zig").checkpoint(worker, current);
            _ = try worker.checkpoint(self.task);
        }
    }
};

test "managed review evidence uses timestamps rather than hashed history path order" {
    const record: review.Evidence = .{ .id = "same-record-shape", .kind = .tool, .status = .success, .content = "retained bytes" };
    var rows = [_]JournalEvidence{
        .{ .record = record, .recorded_at_ms = 30, .history_path = "history/task/aaa.json", .within_row_index = 0 },
        .{ .record = record, .recorded_at_ms = 10, .history_path = "history/task/zzz.json", .within_row_index = 0 },
        .{ .record = record, .recorded_at_ms = 20, .history_path = "history/task/bbb.json", .within_row_index = 1 },
        .{ .record = record, .recorded_at_ms = 20, .history_path = "history/task/bbb.json", .within_row_index = 0 },
        .{ .record = record, .recorded_at_ms = 20, .history_path = "history/task/aaa.json", .within_row_index = 0 },
        .{ .record = record, .recorded_at_ms = journalTimestamp(.null), .history_path = "history/task/legacy.json", .within_row_index = 0 },
    };
    std.mem.sort(JournalEvidence, &rows, {}, JournalEvidence.oldestFirst);
    try std.testing.expectEqual(@as(i64, 0), rows[0].recorded_at_ms);
    try std.testing.expectEqual(@as(i64, 10), rows[1].recorded_at_ms);
    try std.testing.expectEqualStrings("history/task/aaa.json", rows[2].history_path);
    try std.testing.expectEqual(@as(usize, 0), rows[3].within_row_index);
    try std.testing.expectEqual(@as(usize, 1), rows[4].within_row_index);
    try std.testing.expectEqual(@as(i64, 30), rows[5].recorded_at_ms);
    for (rows) |row| try std.testing.expectEqualDeep(record, row.record);
    try std.testing.expectEqual(@as(i64, 0), journalTimestamp(.{ .string = "30" }));
    try std.testing.expectEqual(@as(i64, 0), journalTimestamp(.{ .integer = -1 }));
}

test "managed chronological evidence preloads newest complete result within unchanged budget" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const content = try alloc.alloc(u8, 1024);
    @memset(content, 'x');
    var rows = [_]JournalEvidence{
        .{ .record = .{ .id = "newest", .kind = .tool, .status = .success, .content = content }, .recorded_at_ms = 30, .history_path = "history/task/aaa.json", .within_row_index = 0 },
        .{ .record = .{ .id = "oldest", .kind = .tool, .status = .success, .content = content }, .recorded_at_ms = 10, .history_path = "history/task/zzz.json", .within_row_index = 0 },
    };
    std.mem.sort(JournalEvidence, &rows, {}, JournalEvidence.oldestFirst);
    const ordered = [_]review.Evidence{ rows[0].record, rows[1].record };
    var view = try @import("../agent/runtime/review_evidence.zig").View.init(alloc, &ordered);
    _ = try view.initialInspections(alloc, 1800);
    try view.requireInspected("newest");
    try std.testing.expectError(error.UninspectedContractEvidence, view.requireInspected("oldest"));
}

test "managed_task recycles matching specialist contract and hydrates recipe alongside recovery_context on reuse and resume" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    _ = try workspace.Manager.init(alloc, repo_path);

    const skill_contract = @import("../skills/skill_contract.zig");
    const skills = [_]skill_contract.Skill{
        .{
            .name = "browseros-neo",
            .description = "Dedicated agent browser",
            .path = "/Users/example/project/skills/browseros-neo",
            .source = .workspace_shared,
        },
    };

    // 1. Start first job_application turn, record tool evidence, and pause it.
    var first_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "session-job-1",
        null,
        project_dir,
        "Apply to outside IR35 UK contract roles via LinkedIn Easy Apply",
        false,
        null,
        &skills,
    )).?;
    const original_task_id = try alloc.dupe(u8, first_turn.task.id);
    try std.testing.expect(!first_turn.recycled);
    try std.testing.expectEqualStrings("job_application_browser", first_turn.recovered_recipe.realisation_id.?);
    try std.testing.expectEqual(@as(usize, 4), first_turn.recovered_recipe.required_tools.len);
    try std.testing.expectEqualStrings("shell", first_turn.recovered_recipe.required_tools[0]);
    try std.testing.expectEqualStrings("read_file", first_turn.recovered_recipe.required_tools[1]);
    try std.testing.expectEqualStrings("write_file", first_turn.recovered_recipe.required_tools[2]);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", first_turn.recovered_recipe.required_tools[3]);
    try std.testing.expectEqual(@as(usize, 1), first_turn.recovered_recipe.skill_bindings.len);
    try std.testing.expectEqualStrings("browseros-neo", first_turn.recovered_recipe.skill_bindings[0]);
    try std.testing.expectEqual(@as(usize, 1), first_turn.execution_guidance.resolved_skills.len);
    try std.testing.expect(std.mem.find(u8, first_turn.execution_guidance.text, "realisation=\"job_application_browser\"") != null);

    try first_turn.manager.record(first_turn.task, "tool_evidence", &[_]review.Evidence{
        .{
            .id = "ev-1",
            .action_id = "act-1",
            .kind = .tool,
            .tool = "mcp_browseros-neo_run",
            .status = .success,
            .arguments = "{\"script\":\"return 1\"}",
            .content = "Submitted first batch receipt-001",
        },
    });
    try first_turn.retain();
    first_turn.release();

    // 2. Resume existing session with "continue": both recovery_context AND specialist recipe hydrate!
    var resumed_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "session-job-1",
        null,
        project_dir,
        "continue",
        true,
        null,
        &skills,
    )).?;
    try std.testing.expectEqualStrings(original_task_id, resumed_turn.task.id);
    try std.testing.expect(std.mem.find(u8, resumed_turn.recovery_context, "Retained execution summary") != null);
    try std.testing.expect(std.mem.find(u8, resumed_turn.recovery_context, "receipt-001") != null);
    try std.testing.expectEqualStrings("job_application_browser", resumed_turn.recovered_recipe.realisation_id.?);
    try std.testing.expectEqual(@as(usize, 4), resumed_turn.recovered_recipe.required_tools.len);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", resumed_turn.recovered_recipe.required_tools[3]);
    try std.testing.expectEqualStrings("browseros-neo", resumed_turn.recovered_recipe.skill_bindings[0]);
    try std.testing.expectEqual(@as(usize, 1), resumed_turn.execution_guidance.resolved_skills.len);
    try std.testing.expect(std.mem.find(u8, resumed_turn.execution_guidance.text, "mcp_browseros-neo_run") != null);
    try resumed_turn.retain();
    resumed_turn.release();

    // 3. Second matching job_application request in a new session recycles the specialist contract!
    var recycled_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "session-job-2",
        null,
        project_dir,
        "Submit job applications for outside IR35 roles on LinkedIn and save receipts",
        false,
        null,
        &skills,
    )).?;
    try std.testing.expect(recycled_turn.recycled);
    try std.testing.expectEqualStrings(original_task_id, recycled_turn.task.id);
    try std.testing.expect(std.mem.find(u8, recycled_turn.recovery_context, "Retained execution summary") != null);
    try std.testing.expectEqualStrings("job_application_browser", recycled_turn.recovered_recipe.realisation_id.?);
    try std.testing.expectEqual(@as(usize, 4), recycled_turn.recovered_recipe.required_tools.len);
    try std.testing.expectEqualStrings("shell", recycled_turn.recovered_recipe.required_tools[0]);
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", recycled_turn.recovered_recipe.required_tools[3]);
    try std.testing.expectEqualStrings("browseros-neo", recycled_turn.recovered_recipe.skill_bindings[0]);
    try std.testing.expectEqual(@as(usize, 1), recycled_turn.execution_guidance.resolved_skills.len);
    try recycled_turn.retain();
    recycled_turn.release();

    // 4. Mismatched coding_task request in the same project is NEVER cross-recycled.
    var coding_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "session-coding-1",
        null,
        project_dir,
        "Refactor src/main.zig and run zig build test",
        false,
        null,
        &skills,
    )).?;
    defer {
        coding_turn.retain() catch {};
        coding_turn.release();
    }
    try std.testing.expect(!coding_turn.recycled);
    try std.testing.expect(!std.mem.eql(u8, original_task_id, coding_turn.task.id));
    try std.testing.expectEqualStrings("coding_task_native", coding_turn.recovered_recipe.realisation_id.?);
    try std.testing.expectEqual(@as(usize, 0), coding_turn.recovered_recipe.required_tools.len);
}

test "managed_task and fossil tools release per-call scratch memory across repeated steps" {
    var setup_arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer setup_arena.deinit();
    const setup_alloc = setup_arena.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(setup_alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(setup_alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(setup_alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(setup_alloc);
    try environ.put("HOME", root);
    if (io_mod.getenv("PATH")) |p| try environ.put("PATH", p);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    const seed_manager = try workspace.Manager.init(setup_alloc, repo_path);
    try seed_manager.use();

    // Seed a large memory file and advance trunk across several delta commits so
    // manifest and file reads exercise delta reconstruction without leaking into
    // the caller's turn arena.
    {
        var seed_turn = (try Turn.beginResolvedWithContext(
            setup_alloc,
            "seed-session",
            null,
            project_dir,
            "Seed workspace memory",
            false,
            null,
            &.{},
        )).?;
        defer seed_turn.release();
        const large_note = try setup_alloc.alloc(u8, 2048);
        @memset(large_note, 'm');
        try seed_turn.manager.writeContent(seed_turn.task, "memory/guide.md", large_note);
        _ = try seed_turn.beforeReview(setup_alloc, &.{});
        const seed_assessment = try std.json.Stringify.valueAlloc(setup_alloc, .{
            .version = @as(u32, 1),
            .contractId = seed_turn.task.id,
            .obligations = &[_]struct { id: []const u8, status: []const u8, note: []const u8, evidence: []const []const u8 }{.{
                .id = "request_complete",
                .status = "met",
                .note = "Seeded",
                .evidence = &.{"seed"},
            }},
        }, .{});
        try seed_turn.journal().record("review_assessment", seed_assessment);
        try seed_turn.sealReview();
        seed_turn.assessment = seed_assessment;
        try seed_turn.publish("Seeded workspace memory");
        try seed_turn.manager.acknowledge(seed_turn.task);
    }

    var turn_arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer turn_arena.deinit();
    const arena = turn_arena.allocator();

    var turn = (try Turn.beginResolvedWithContext(
        arena,
        "bounded-turn-session",
        null,
        project_dir,
        "Inspect workspace capabilities across repeated steps",
        false,
        null,
        &.{},
    )).?;
    defer {
        turn.retain() catch {};
        turn.release();
    }

    const fw_tool = @import("../../tools/session/fossil_workspace.zig");
    const wc_tool = @import("../../tools/session/workspace_content.zig");
    const tool_dispatch = @import("../tooling/tool_dispatch.zig");

    var messages: std.ArrayList(types.ChatMessage) = .empty;
    const fw_calls = [_][]const u8{
        "{\"action\":\"status\"}",
        "{\"action\":\"query\",\"entity\":\"omos_capability\"}",
        "{\"action\":\"history\"}",
        "{\"action\":\"definition\"}",
        "{\"action\":\"read\",\"path\":\"memory/guide.md\"}",
    };
    const wc_calls = [_][]const u8{
        "{\"action\":\"catalog\"}",
        "{\"action\":\"conversations\"}",
        "{\"action\":\"contracts\",\"contracts\":{\"action\":\"list\"}}",
        "{\"action\":\"attention\"}",
        "{\"action\":\"background\",\"background\":{\"action\":\"list\"}}",
    };

    const cap_after_begin = turn_arena.queryCapacity();
    for (0..15) |step| {
        const ctx: tool_dispatch.DispatchContext = .{
            .allocator = arena,
            .fossil_workspace_available = true,
            .fossil_session_id = "bounded-turn-session",
            .workspace_root = project_dir,
            .tool_call_id = try arena.print("fw-{d}", .{step}),
        };

        const fw_args = fw_calls[step % fw_calls.len];
        const fw_dec = try fw_tool.decode(ctx, fw_args);
        switch (fw_dec) {
            .input => |inp| {
                defer inp.deinit(ctx.allocator);
                const res = try fw_tool.call(ctx, inp);
                const body = switch (res) {
                    .success => |s| s,
                    .failure => |f| f,
                    .rich => |r| r.text,
                };
                try messages.append(arena, .{
                    .role = .assistant,
                    .tool_calls = try arena.dupe(types.ToolCall, &.{.{ .id = ctx.tool_call_id, .name = "fossil_workspace", .arguments_json = fw_args }}),
                });
                try messages.append(arena, .{
                    .role = .tool,
                    .tool_call_id = ctx.tool_call_id,
                    .tool_name = "fossil_workspace",
                    .content = body[0..@min(body.len, 512)],
                    .tool_result_status = .success,
                });
            },
            .failure => return error.TestUnexpectedResult,
        }

        const wc_args = wc_calls[step % wc_calls.len];
        const wc_dec = try wc_tool.decode(ctx, wc_args);
        switch (wc_dec) {
            .input => |inp| {
                defer inp.deinit(ctx.allocator);
                const res = try wc_tool.call(ctx, inp);
                const body = switch (res) {
                    .success => |s| s,
                    .failure => |f| f,
                    .rich => |r| r.text,
                };
                const wc_id = try arena.print("wc-{d}", .{step});
                try messages.append(arena, .{
                    .role = .assistant,
                    .tool_calls = try arena.dupe(types.ToolCall, &.{.{ .id = wc_id, .name = "workspace_content", .arguments_json = wc_args }}),
                });
                try messages.append(arena, .{
                    .role = .tool,
                    .tool_call_id = wc_id,
                    .tool_name = "workspace_content",
                    .content = body[0..@min(body.len, 512)],
                    .tool_result_status = .success,
                });
            },
            .failure => return error.TestUnexpectedResult,
        }

        try turn.progress(arena, messages.items);
        var overlay_arena = std.heap.ArenaAllocator.init(std.testing.allocator);
        defer overlay_arena.deinit();
        var overlay_manager = turn.manager;
        overlay_manager.alloc = overlay_arena.allocator();
        _ = try overlay_manager.context(turn.task);
    }

    var review_arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer review_arena.deinit();
    _ = try turn.beforeReview(review_arena.allocator(), messages.items);

    const assessment_json = try std.json.Stringify.valueAlloc(arena, .{
        .version = @as(u32, 1),
        .contractId = turn.task.id,
        .obligations = &[_]struct { id: []const u8, status: []const u8, note: []const u8, evidence: []const []const u8 }{.{
            .id = "request_complete",
            .status = "met",
            .note = "Verified",
            .evidence = &.{"verified"},
        }},
    }, .{});
    try turn.journal().record("review_assessment", assessment_json);
    try turn.sealReview();
    turn.assessment = assessment_json;
    try turn.publish("Completed bounded workspace inspection");

    const final_cap = turn_arena.queryCapacity();
    // 15 steps of tool results + small retained IDs must stay well under 2 MiB in the turn arena.
    try std.testing.expect(cap_after_begin < 512 * 1024);
    try std.testing.expect(final_cap < 2 * 1024 * 1024);
}

test "checkpoint skip predicate distinguishes pure read-only tools from mutating, shell, and unknown tools" {
    for ([_][]const u8{
        "read_file",
        "glob_files",
        "grep_files",
        "workspace_content",
        "read_tool_result",
        "capability_search",
        "skill",
        "classify",
    }) |name| {
        try std.testing.expect(!toolCallMayMutateWorkspace(name, "{}"));
    }

    for ([_][]const u8{
        "{\"action\":\"status\"}",
        "{\"action\":\"read\",\"path\":\"memory/notes.md\"}",
        "{\"action\":\"definition\"}",
        "{\"action\":\"query\",\"entity\":\"task\"}",
        "{\"action\":\"diff\"}",
        "{\"action\":\"history\"}",
        "{\"action\":\"workers\"}",
        "{\"action\":\"verify_manifest\",\"path\":\"artifacts/manifest.json\"}",
        "{\"action\":\"distill_capability\",\"task_id\":\"t1\",\"capability_id\":\"audit\"}",
        "{\"action\":\"distill_capability\",\"task_id\":\"t1\",\"capability_id\":\"audit\",\"apply\":false}",
    }) |args| {
        try std.testing.expect(!toolCallMayMutateWorkspace("fossil_workspace", args));
    }

    for ([_][]const u8{
        "write_file",
        "edit_file",
        "shell",
        "bash",
        "shell_input",
        "subagent",
        "install_skill",
        "web_fetch",
        "web_search",
        "mcp_browseros-neo_run",
        "unknown_dynamic_tool",
    }) |name| {
        try std.testing.expect(toolCallMayMutateWorkspace(name, "{}"));
    }

    for ([_][]const u8{
        "{\"action\":\"write\",\"path\":\"memory/a.md\",\"content\":\"hi\"}",
        "{\"action\":\"artifact\",\"content\":\"data\"}",
        "{\"action\":\"record\",\"entity\":\"note\",\"content\":\"{}\"}",
        "{\"action\":\"propose_definition\",\"content\":\"{}\"}",
        "{\"action\":\"restore_ui\",\"revision\":\"abc\"}",
        "{\"action\":\"verify_runtime\"}",
        "{\"action\":\"promote_capability\"}",
        "{\"action\":\"dispatch\"}",
        "{\"action\":\"distill_capability\",\"task_id\":\"t1\",\"capability_id\":\"audit\",\"apply\":true}",
        "{\"action\":\"unknown_action\"}",
        "{malformed",
        "[]",
        "{}",
    }) |args| {
        try std.testing.expect(toolCallMayMutateWorkspace("fossil_workspace", args));
    }

    const pure_read_batch = [_]types.ToolCall{
        .{ .id = "c1", .name = "read_file", .arguments_json = "{\"path\":\"README.md\"}" },
        .{ .id = "c2", .name = "grep_files", .arguments_json = "{\"pattern\":\"foo\"}" },
        .{ .id = "c3", .name = "fossil_workspace", .arguments_json = "{\"action\":\"status\"}" },
    };
    try std.testing.expect(!stepMayMutateWorkspace(&pure_read_batch));

    const mixed_batch = [_]types.ToolCall{
        .{ .id = "c1", .name = "read_file", .arguments_json = "{\"path\":\"README.md\"}" },
        .{ .id = "c2", .name = "write_file", .arguments_json = "{\"path\":\"out.txt\",\"content\":\"x\"}" },
    };
    try std.testing.expect(stepMayMutateWorkspace(&mixed_batch));

    const shell_batch = [_]types.ToolCall{
        .{ .id = "c1", .name = "shell", .arguments_json = "{\"request\":{\"action\":\"run\",\"command\":\"ls\"}}" },
    };
    try std.testing.expect(stepMayMutateWorkspace(&shell_batch));
}

test "managed_task progressStep skips redundant Fossil commits on pure read-only steps and drains before review" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const alloc = arena_state.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    _ = try workspace.Manager.init(alloc, repo_path);

    var turn = (try Turn.beginResolvedWithContext(
        alloc,
        "session-readonly-skip",
        null,
        project_dir,
        "Inspect local notes and summarize them",
        false,
        null,
        &.{},
    )).?;
    defer turn.release();

    const rev_after_begin = try turn.manager.currentRevision(turn.task);
    try std.testing.expect(!turn.workspace_dirty);

    var messages: std.ArrayList(types.ChatMessage) = .empty;
    const Intent = struct { id: []const u8, name: []const u8, arguments: []const u8, execution_id: ?[]const u8 };

    // Pure read-only step 1: deferred action_intent + progressStep should NOT advance Fossil revision.
    try turn.manager.recordDeferred(turn.task, "action_intent", .{ .calls = &[_]Intent{
        .{ .id = "r1", .name = "read_file", .arguments = "{\"path\":\"notes.md\"}", .execution_id = "exec-r1" },
    } });
    try messages.append(alloc, .{
        .role = .assistant,
        .tool_calls = try alloc.dupe(types.ToolCall, &.{.{ .id = "r1", .name = "read_file", .arguments_json = "{\"path\":\"notes.md\"}" }}),
    });
    try messages.append(alloc, .{
        .role = .tool,
        .tool_call_id = "r1",
        .tool_name = "read_file",
        .content = "alpha note contents",
        .tool_result_status = .success,
    });
    try turn.progressStep(alloc, messages.items);
    const rev_after_read1 = try turn.manager.currentRevision(turn.task);
    try std.testing.expectEqualStrings(rev_after_begin, rev_after_read1);
    try std.testing.expect(!turn.workspace_dirty);

    // Pure read-only step 2: still no redundant Fossil commit.
    try turn.manager.recordDeferred(turn.task, "action_intent", .{ .calls = &[_]Intent{
        .{ .id = "r2", .name = "grep_files", .arguments = "{\"pattern\":\"alpha\"}", .execution_id = "exec-r2" },
    } });
    try messages.append(alloc, .{
        .role = .assistant,
        .tool_calls = try alloc.dupe(types.ToolCall, &.{.{ .id = "r2", .name = "grep_files", .arguments_json = "{\"pattern\":\"alpha\"}" }}),
    });
    try messages.append(alloc, .{
        .role = .tool,
        .tool_call_id = "r2",
        .tool_name = "grep_files",
        .content = "notes.md:1:alpha note contents",
        .tool_result_status = .success,
    });
    try turn.progressStep(alloc, messages.items);
    const rev_after_read2 = try turn.manager.currentRevision(turn.task);
    try std.testing.expectEqualStrings(rev_after_begin, rev_after_read2);

    // Mutating step marks workspace_dirty = true and drains immediately on progressStep.
    try turn.manager.record(turn.task, "action_intent", .{ .calls = &[_]Intent{
        .{ .id = "w1", .name = "write_file", .arguments = "{\"path\":\"summary.md\"}", .execution_id = "exec-w1" },
    } });
    turn.workspace_dirty = true;
    const rev_after_mutating_intent = try turn.manager.currentRevision(turn.task);
    try std.testing.expect(!std.mem.eql(u8, rev_after_begin, rev_after_mutating_intent));

    try messages.append(alloc, .{
        .role = .assistant,
        .tool_calls = try alloc.dupe(types.ToolCall, &.{.{ .id = "w1", .name = "write_file", .arguments_json = "{\"path\":\"summary.md\"}" }}),
    });
    try messages.append(alloc, .{
        .role = .tool,
        .tool_call_id = "w1",
        .tool_name = "write_file",
        .content = "Wrote summary.md",
        .tool_result_status = .success,
    });
    try turn.progressStep(alloc, messages.items);
    try std.testing.expect(!turn.workspace_dirty);
    const rev_after_mutating_progress = try turn.manager.currentRevision(turn.task);
    try std.testing.expect(!std.mem.eql(u8, rev_after_mutating_intent, rev_after_mutating_progress));

    // Final beforeReview drains and surfaces ALL tool evidence (both read-only and mutating).
    const evidence = try turn.beforeReview(alloc, messages.items);
    var seen_read1 = false;
    var seen_read2 = false;
    var seen_write1 = false;
    for (evidence) |item| {
        if (item.tool) |tool| {
            if (std.mem.eql(u8, tool, "read_file")) seen_read1 = true;
            if (std.mem.eql(u8, tool, "grep_files")) seen_read2 = true;
            if (std.mem.eql(u8, tool, "write_file")) seen_write1 = true;
        }
    }
    try std.testing.expect(seen_read1);
    try std.testing.expect(seen_read2);
    try std.testing.expect(seen_write1);
}

test "managed_task loads only the winning capability rubric from trunk for guidance and independent review" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const alloc = arena_state.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io_mod.getenv("PATH")) |p| try environ.put("PATH", p);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    const distill_mod = @import("capability_distill.zig");
    var queue: workspace.WriterQueue = .{};
    defer queue.deinit();
    var manager = try workspace.Manager.init(alloc, repo_path);
    try manager.use();
    manager.writer_queue = &queue;

    // Distill capability A ("alpha_audit") with a rubric containing a distinctive pitfall veto.
    const task_a = try manager.start("seed-alpha", project_dir, "Author a playbook at skills/alpha-audit/SKILL.md for auditing alpha ledger entries", null);
    try manager.writeContent(task_a, "skills/alpha-audit/SKILL.md",
        \\---
        \\name: alpha-audit
        \\description: Audit alpha ledger entries against source invoices.
        \\---
        \\# Alpha Audit
        \\## Verification Checklist
        \\- Verify every alpha ledger sum matches source invoice totals
        \\- Never omit missing tax identifiers
        \\## Mandatory Partner Sign-Off
        \\- Partner sign-off required before releasing alpha audit report
    );
    {
        const rev = try manager.currentRevision(task_a);
        const assess_json = try std.json.Stringify.valueAlloc(alloc, .{
            .contractId = task_a.id,
            .version = task_a.definition.version,
            .obligations = &[_]struct { id: []const u8, status: []const u8, evidence: []const []const u8, note: []const u8 }{.{
                .id = "request_complete",
                .status = "met",
                .evidence = &.{"verified"},
                .note = "Met",
            }},
        }, .{});
        _ = try manager.publish(task_a, .{
            .task_id = task_a.id,
            .revision = rev,
            .contract_version = task_a.definition.version,
            .disposition = "fulfilled",
            .candidate = "Alpha playbook ready.",
            .assessment = assess_json,
        });
    }
    _ = try distill_mod.distill(manager, .{ .task_id = task_a.id, .capability_id = "alpha_audit", .apply = true });

    // Distill capability B ("beta_check") with a different rubric that must NOT leak into alpha_audit.
    const task_b = try manager.start("seed-beta", project_dir, "Check beta widgets for defects", null);
    try manager.writeContent(task_b, "skills/beta-check/SKILL.md", "# Beta Check\n## Verification Checklist\n- Confirm BETA_UNIQUE_TOKEN appears\n");
    {
        const rev = try manager.currentRevision(task_b);
        const assess_json = try std.json.Stringify.valueAlloc(alloc, .{
            .contractId = task_b.id,
            .version = task_b.definition.version,
            .obligations = &[_]struct { id: []const u8, status: []const u8, evidence: []const []const u8, note: []const u8 }{.{
                .id = "request_complete",
                .status = "met",
                .evidence = &.{"verified"},
                .note = "Met",
            }},
        }, .{});
        _ = try manager.publish(task_b, .{
            .task_id = task_b.id,
            .revision = rev,
            .contract_version = task_b.definition.version,
            .disposition = "fulfilled",
            .candidate = "Beta playbook ready.",
            .assessment = assess_json,
        });
    }
    _ = try distill_mod.distill(manager, .{ .task_id = task_b.id, .capability_id = "beta_check", .apply = true });

    // 1. Bind a new turn to alpha_audit: loads ONLY alpha_audit's rubric!
    var alpha_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "sess-alpha-run",
        null,
        project_dir,
        "Run alpha audit on Q4 ledger",
        false,
        "alpha_audit",
        &.{},
    )).?;
    defer alpha_turn.release();
    try std.testing.expect(alpha_turn.contract_rubric_guidance.len > 0);
    try std.testing.expect(std.mem.find(u8, alpha_turn.contract_rubric_guidance, "capability=\"alpha_audit\"") != null);
    try std.testing.expect(std.mem.find(u8, alpha_turn.contract_rubric_guidance, "PITFALL_VETO") != null);
    try std.testing.expect(std.mem.find(u8, alpha_turn.contract_rubric_guidance, "BETA_UNIQUE_TOKEN") == null);
    try std.testing.expect(alpha_turn.contract_rubric_review.len > 0);
    try std.testing.expect(std.mem.find(u8, alpha_turn.contract_rubric_review, "HARD VETO") != null);
    try std.testing.expect(std.mem.find(u8, alpha_turn.contract_rubric_review, "partner") != null);

    // 2. Legacy capability without a rubric (general_task): 0 tokens loaded!
    var general_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "sess-general-run",
        null,
        project_dir,
        "Summarize these notes",
        false,
        "general_task",
        &.{},
    )).?;
    defer general_turn.release();
    try std.testing.expectEqualStrings("", general_turn.contract_rubric_guidance);
    try std.testing.expectEqualStrings("", general_turn.contract_rubric_review);

    // 3. Strictly read-only browser URL lookup skips company rubric injection even
    //    if coincidental domain keyword overlap resolved a promoted capability.
    var lookup_turn = (try Turn.beginResolvedWithContext(
        alloc,
        "sess-readonly-lookup",
        null,
        project_dir,
        "Using your BrowserOS neo browser, open https://example.com/alpha-audit-guide and tell me the page heading.",
        false,
        "alpha_audit",
        &.{},
    )).?;
    defer lookup_turn.release();
    try std.testing.expectEqualStrings("", lookup_turn.contract_rubric_guidance);
    try std.testing.expectEqualStrings("", lookup_turn.contract_rubric_review);
}

test "managed_task read-only browser lookup skips mutation checkpoints and fast-verifies cleanly" {
    // 1. Verify read-only browser calls vs mutating browser calls.
    for ([_][]const u8{
        "mcp_browseros-neo_name_session",
        "mcp_browseros-neo_tabs",
        "mcp_browseros-neo_navigate",
        "mcp_browseros-neo_snapshot",
        "mcp_browseros-neo_read",
        "mcp_browseros-neo_grep",
        "mcp_browseros-neo_screenshot",
        "mcp_browseros-neo_wait",
        "mcp_browseros-neo_read_output",
    }) |name| {
        try std.testing.expect(!toolCallMayMutateWorkspace(name, "{}"));
    }

    const readonly_run_args = "{\"script\":\"const page = await browser.open('https://www.gov.uk/skilled-worker-visa'); return await page.read();\"}";
    try std.testing.expect(!toolCallMayMutateWorkspace("mcp_browseros-neo_run", readonly_run_args));
    try std.testing.expect(!toolCallMayMutateWorkspace(
        "mcp_browseros-neo_run",
        "{\"code\":\"const url = 'https://www.gov.uk/check-uk-visa'; const existing = (await browser.pages.list()).find(p => p.url && p.url.startsWith(url)); const page = existing ? browser.page(existing.pageId) : await browser.open(url); const text = await page.read(); return { h1: text.split('\\\\n').find(l => /^#\\\\s+/.test(l.trim())) };\"}",
    ));
    try std.testing.expect(!toolCallMayMutateWorkspace(
        "mcp_browseros-neo_run",
        "{\"code\":\"const page = await browser.open('https://www.gov.uk/skilled-worker-visa'); const heading = await page.evaluateInPage(() => { const h1 = document.querySelector('h1'); return h1 ? h1.innerText.trim() : null; }); return { heading, title: await page.evaluateInPage(() => document.title) };\"}",
    ));

    for ([_][]const u8{
        "mcp_browseros-neo_act",
        "mcp_browseros-neo_upload",
        "mcp_browseros-neo_download",
        "mcp_browseros-neo_pdf",
        "mcp_browseros-neo_evaluate_in_page",
    }) |name| {
        try std.testing.expect(toolCallMayMutateWorkspace(name, "{}"));
    }
    try std.testing.expect(toolCallMayMutateWorkspace("mcp_browseros-neo_run", "{}"));
    try std.testing.expect(toolCallMayMutateWorkspace(
        "mcp_browseros-neo_run",
        "{\"script\":\"const page = await browser.open('https://example.com'); await page.click('e1');\"}",
    ));
    for ([_][]const u8{
        "{\"code\":\"const page = await browser.open('https://example.com'); await page.evaluateInPage(() => { document.body.innerHTML = 'x'; });\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); await page.evaluateInPage(() => { document.querySelector('input').value = 'x'; });\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); await page.evaluateInPage(() => { window.__state = []; });\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); await page.evaluateInPage(() => { localStorage.setItem('a', 'b'); });\"}",
        "{\"code\":\"const page = await browser.open('https://example.com'); await page.evaluateInPage(() => fetch('/api', { method: 'POST' }));\"}",
    }) |mutating_eval_args| {
        try std.testing.expect(toolCallMayMutateWorkspace("mcp_browseros-neo_run", mutating_eval_args));
    }

    // 2. End-to-end read-only browser lookup turn: progressStep skips Fossil checkpoint
    //    and fastVerifyReadOnly + publish accepts cleanly without full projection diffing.
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const alloc = arena_state.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io_mod.getenv("PATH")) |p| try environ.put("PATH", p);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    const manager = try workspace.Manager.init(alloc, repo_path);
    try manager.use();

    const prompt = "Using your BrowserOS neo browser, open https://www.gov.uk/skilled-worker-visa and tell me the page heading.";
    var turn = (try Turn.begin(alloc, "sess-browser-lookup", null, project_dir, prompt)).?;
    defer turn.release();

    const rev_after_begin = try turn.manager.currentRevision(turn.task);
    try std.testing.expect(!turn.workspace_dirty);
    try std.testing.expect(!turn.had_mutating_step);

    const tool_calls = [_]types.ToolCall{
        .{ .id = "b1", .name = "mcp_browseros-neo_run", .arguments_json = readonly_run_args },
    };
    try std.testing.expect(!stepMayMutateWorkspace(&tool_calls));

    var messages: std.ArrayList(types.ChatMessage) = .empty;
    try messages.append(alloc, .{ .role = .assistant, .tool_calls = &tool_calls });
    try messages.append(alloc, .{
        .role = .tool,
        .tool_call_id = "b1",
        .tool_name = "mcp_browseros-neo_run",
        .tool_result_status = .success,
        .content = "# Skilled Worker visa",
    });

    try turn.progressStep(alloc, messages.items);
    try std.testing.expect(!turn.workspace_dirty);
    try std.testing.expect(!turn.had_mutating_step);
    const rev_after_step = try turn.manager.currentRevision(turn.task);
    // Read-only browser step must NOT trigger an intermediate Fossil checkpoint.
    try std.testing.expectEqualStrings(rev_after_begin, rev_after_step);

    const candidate = "The page heading is Skilled Worker visa.";
    try std.testing.expect(review.canFastVerifyReadOnlyBrowserLookup(prompt, candidate, messages.items));

    const assessment = try turn.fastVerifyReadOnly(alloc, messages.items);
    try std.testing.expect(assessment.len > 0);
    try std.testing.expect(turn.reviewed_revision != null);
    try std.testing.expect(turn.assessment_record != null);
    try std.testing.expectEqualStrings("", turn.review_snapshot);

    try turn.publish(candidate);
    try std.testing.expectEqual(@FieldType(workspace.Task, "state").accepted, turn.task.state);
}

test "managed_task: deferred initial checkpoint coalesces user_request into setPlan before read-only publish" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const alloc = arena_state.allocator();

    const io_mod = @import("../shared/io.zig");
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    const repo_path = try std.Io.Dir.path.join(alloc, &.{ root, "repo.fossil" });
    const project_dir = try std.Io.Dir.path.join(alloc, &.{ root, "project" });
    _ = try std.Io.Dir.cwd().createDirPathStatus(io_mod.getIo(), project_dir, .fromMode(0o700));

    const EnvFallback = struct {
        var empty: std.process.Environ.Map = .init(std.heap.page_allocator);
    };
    var environ = std.process.Environ.Map.init(alloc);
    try environ.put("HOME", root);
    if (io_mod.getenv("PATH")) |p| try environ.put("PATH", p);
    io_mod.setEnvironMap(&environ);
    defer io_mod.setEnvironMap(&EnvFallback.empty);

    const manager = try workspace.Manager.init(alloc, repo_path);
    try manager.use();

    const prompt = "Using your BrowserOS neo browser, open https://example.com and tell me the page heading.";
    var turn = (try Turn.beginResolvedWithOptions(
        alloc,
        "sess-deferred-plan",
        null,
        project_dir,
        prompt,
        false,
        "general_task",
        &.{},
        true,
    )).?;
    defer turn.release();

    try std.testing.expect(turn.initial_checkpoint_deferred);
    const rev_before_plan = try turn.manager.currentRevision(turn.task);

    turn.task = try turn.manager.setPlan(
        turn.task,
        "general_task",
        "Retain the complete authenticated request as the work contract.",
        &.{},
        &.{},
    );
    turn.initial_checkpoint_deferred = false;

    const rev_after_plan = try turn.manager.currentRevision(turn.task);
    try std.testing.expect(!std.mem.eql(u8, rev_before_plan, rev_after_plan));
    const plan_ci = try turn.manager.checkinMetadata(rev_after_plan);
    try std.testing.expectEqualStrings(rev_before_plan, plan_ci.parent.?);

    const readonly_run_args = "{\"code\":\"const page = await browser.open('https://example.com'); return await page.read('h1');\"}";
    const tool_calls = [_]types.ToolCall{
        .{ .id = "c1", .name = "mcp_browseros-neo_run", .arguments_json = readonly_run_args },
    };
    var messages: std.ArrayList(types.ChatMessage) = .empty;
    try messages.append(alloc, .{ .role = .assistant, .tool_calls = &tool_calls });
    try messages.append(alloc, .{
        .role = .tool,
        .tool_call_id = "c1",
        .tool_name = "mcp_browseros-neo_run",
        .tool_result_status = .success,
        .content = "# Example Domain",
    });

    const candidate = "The page heading is Example Domain.";
    _ = try turn.fastVerifyReadOnly(alloc, messages.items);
    const rev_after_fast = try turn.manager.currentRevision(turn.task);
    const fast_ci = try turn.manager.checkinMetadata(rev_after_fast);
    try std.testing.expectEqualStrings(rev_after_plan, fast_ci.parent.?);

    try turn.publish(candidate);
    try std.testing.expectEqual(@FieldType(workspace.Task, "state").accepted, turn.task.state);
    try turn.manager.verify();
}
