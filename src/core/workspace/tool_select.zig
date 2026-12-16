//! Layer 4 Anti-Bloat tool-schema pruning gated by `OMOS_TOOL_SELECT=1`.
//!
//! Prunes irrelevant tool schemas per turn based on the resolved request route
//! and matched specialist capability while strictly preserving permission
//! boundaries (never admitting a tool not already present in the incoming
//! advertised set) and never breaking core workspace, read/write, capability,
//! or skill tools.
const std = @import("std");
const io = @import("../shared/io.zig");
const routing = @import("request_routing.zig");
const ollaya_select = @import("ollaya_contract_select.zig");
const selection = @import("realisation_selection.zig");
const completion_review = @import("../agent/runtime/completion_review.zig");
const schemas = @import("../tooling/model_tool_schema.zig");

pub const flag = "OMOS_TOOL_SELECT";

const core_advisory_tools = [_][]const u8{
    "fossil_workspace",
    "workspace_content",
    "read_file",
    "write_file",
    "glob_files",
    "grep_files",
    "capability_search",
    "skill",
    "read_tool_result",
    "classify",
    "ask_user_question",
};

const readonly_browser_builtin_tools = [_][]const u8{
    "workspace_content",
    "read_file",
    "glob_files",
    "grep_files",
    "capability_search",
    "read_tool_result",
    "classify",
    "ask_user_question",
};

const coding_capability_tokens = [_][]const u8{
    "coding",
    "code",
    "refactor",
    "debug",
    "software",
    "devops",
    "compiler",
    "repository",
};

pub const PrunedTools = struct {
    advertised_names: []const []const u8,
    advertised_functions: []const schemas.FunctionSchema,
    pruned: bool,
};

pub fn gateEnabled(value: ?[]const u8) bool {
    const raw = value orelse return false;
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    return std.mem.eql(u8, trimmed, "1") or
        std.ascii.eqlIgnoreCase(trimmed, "true") or
        std.ascii.eqlIgnoreCase(trimmed, "on") or
        std.ascii.eqlIgnoreCase(trimmed, "yes");
}

pub fn enabled() bool {
    return gateEnabled(io.getenv(flag));
}

pub fn isCoreAdvisoryTool(name: []const u8) bool {
    for (core_advisory_tools) |allowed| {
        if (std.mem.eql(u8, name, allowed)) return true;
    }
    return false;
}

fn isRequiredTool(required_tools: []const []const u8, name: []const u8) bool {
    for (required_tools) |raw| {
        const canonical = selection.canonicalToolName(raw);
        if (canonical.len > 0 and std.mem.eql(u8, canonical, name)) return true;
    }
    return false;
}

fn capabilityIdHasCodingToken(capability_id: []const u8) bool {
    var start: ?usize = null;
    for (capability_id, 0..) |byte, idx| {
        if (std.ascii.isAlphanumeric(byte)) {
            if (start == null) start = idx;
            continue;
        }
        if (start) |s| {
            const tok = capability_id[s..idx];
            for (coding_capability_tokens) |needle| {
                if (std.ascii.eqlIgnoreCase(tok, needle)) return true;
            }
            start = null;
        }
    }
    if (start) |s| {
        const tok = capability_id[s..];
        for (coding_capability_tokens) |needle| {
            if (std.ascii.eqlIgnoreCase(tok, needle)) return true;
        }
    }
    return false;
}

fn asciiStartsWithIgnoreCase(haystack: []const u8, prefix: []const u8) bool {
    if (haystack.len < prefix.len) return false;
    return std.ascii.eqlIgnoreCase(haystack[0..prefix.len], prefix);
}

pub fn isBrowserToolName(name: []const u8) bool {
    return asciiStartsWithIgnoreCase(name, "mcp_browser") or
        asciiStartsWithIgnoreCase(name, "mcp__browser") or
        asciiStartsWithIgnoreCase(name, "browseros-neo") or
        asciiStartsWithIgnoreCase(name, "browseros_neo");
}

pub fn browserToolAction(name: []const u8) ?[]const u8 {
    if (!isBrowserToolName(name)) return null;
    for ([_][]const u8{ "browseros-neo__", "browseros-neo_", "browseros_neo__", "browseros_neo_" }) |marker| {
        if (std.mem.find(u8, name, marker)) |idx| {
            const action = name[idx + marker.len ..];
            if (action.len > 0) return action;
        }
    }
    if (std.mem.findScalarLast(u8, name, '_')) |idx| {
        if (idx + 1 < name.len) return name[idx + 1 ..];
    }
    return null;
}

pub fn isBrowserNameSessionTool(name: []const u8) bool {
    const action = browserToolAction(name) orelse return false;
    return std.ascii.eqlIgnoreCase(action, "name_session");
}

pub fn isBrowserRunTool(name: []const u8) bool {
    const action = browserToolAction(name) orelse return false;
    return std.ascii.eqlIgnoreCase(action, "run");
}

fn hasExplicitHttpUrl(prompt: []const u8) bool {
    const clean = routing.userRequestText(prompt);
    const effective = if (clean.len > 0) clean else prompt;
    var it = std.mem.tokenizeAny(u8, effective, " \t\r\n");
    while (it.next()) |raw| {
        const trimmed = std.mem.trim(u8, raw, "()[]{}<>\"'`,.;:!?");
        if (trimmed.len >= 7 and std.ascii.eqlIgnoreCase(trimmed[0..7], "http://")) return true;
        if (trimmed.len >= 8 and std.ascii.eqlIgnoreCase(trimmed[0..8], "https://")) return true;
        if (trimmed.len >= 4 and std.ascii.eqlIgnoreCase(trimmed[0..4], "www.")) return true;
    }
    return false;
}

fn isReadOnlyBrowserBuiltinTool(name: []const u8) bool {
    for (readonly_browser_builtin_tools) |allowed| {
        if (std.mem.eql(u8, name, allowed)) return true;
    }
    return false;
}

fn requiresCodingOrMutatingTool(required_tools: []const []const u8) bool {
    for (required_tools) |raw| {
        const canonical = selection.canonicalToolName(raw);
        if (std.mem.eql(u8, canonical, "shell") or
            std.mem.eql(u8, canonical, "edit_file") or
            std.mem.eql(u8, canonical, "write_file") or
            std.mem.eql(u8, canonical, "subagent"))
        {
            return true;
        }
    }
    return false;
}

fn hasXmlTagIgnoreCase(prompt: []const u8, tag: []const u8) bool {
    if (tag.len == 0 or prompt.len < tag.len + 2) return false;
    var i: usize = 0;
    while (i + tag.len + 1 < prompt.len) : (i += 1) {
        if (prompt[i] != '<') continue;
        if (!std.ascii.eqlIgnoreCase(prompt[i + 1 .. i + 1 + tag.len], tag)) continue;
        const boundary = prompt[i + 1 + tag.len];
        if (boundary == '>' or std.ascii.isWhitespace(boundary)) return true;
    }
    return false;
}

pub fn hasVaultLoginHint(prompt: []const u8) bool {
    return hasXmlTagIgnoreCase(prompt, "vault_login_hint");
}

/// Remove `<vault_login_hint ...>...</vault_login_hint>` blocks from a prompt
/// while preserving all other user text and context envelopes. Caller owns the
/// returned slice in `alloc`.
pub fn stripVaultLoginHint(alloc: std.mem.Allocator, prompt: []const u8) std.mem.Allocator.Error![]u8 {
    const open_tag = "vault_login_hint";
    const close_tag = "</vault_login_hint>";
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);

    var cursor: usize = 0;
    while (cursor < prompt.len) {
        var found_open: ?usize = null;
        var i: usize = cursor;
        while (i + open_tag.len + 1 < prompt.len) : (i += 1) {
            if (prompt[i] != '<') continue;
            if (!std.ascii.eqlIgnoreCase(prompt[i + 1 .. i + 1 + open_tag.len], open_tag)) continue;
            const boundary = prompt[i + 1 + open_tag.len];
            if (boundary == '>' or std.ascii.isWhitespace(boundary)) {
                found_open = i;
                break;
            }
        }
        const open_pos = found_open orelse {
            try out.appendSlice(alloc, prompt[cursor..]);
            break;
        };
        if (open_pos > cursor) {
            try out.appendSlice(alloc, prompt[cursor..open_pos]);
        }
        var found_close: ?usize = null;
        var j: usize = open_pos + open_tag.len + 1;
        while (j + close_tag.len <= prompt.len) : (j += 1) {
            if (std.ascii.eqlIgnoreCase(prompt[j .. j + close_tag.len], close_tag)) {
                found_close = j + close_tag.len;
                break;
            }
        }
        if (found_close) |end_pos| {
            cursor = end_pos;
            while (cursor < prompt.len and (prompt[cursor] == '\r' or prompt[cursor] == '\n')) {
                cursor += 1;
            }
        } else {
            break;
        }
    }

    const trimmed = std.mem.trim(u8, out.items, " \t\r\n");
    const result = try alloc.dupe(u8, trimmed);
    out.deinit(alloc);
    return result;
}

pub fn hasBrowserHelpHint(prompt: []const u8) bool {
    return hasXmlTagIgnoreCase(prompt, "browser_help_hint");
}

/// Returns true when a `work` turn is a strictly read-only single-page browser
/// URL lookup where heavy coding/mutation built-ins and non-essential browser
/// tools (such as `name_session`, `act`, `upload`, `pdf`) can be pruned safely.
pub fn isReadOnlyBrowserUrlLookupWork(
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
) bool {
    return isReadOnlyBrowserUrlLookupWorkWithVaultHint(
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
    );
}

pub fn isReadOnlyBrowserUrlLookupWorkWithVaultHint(
    capability_id: ?[]const u8,
    prompt: []const u8,
    has_vault_login_hint: bool,
    required_tools: []const []const u8,
) bool {
    if (has_vault_login_hint or hasVaultLoginHint(prompt)) return false;
    if (!completion_review.isReadOnlyBrowserLookupRequest(prompt)) return false;
    if (!hasExplicitHttpUrl(prompt)) return false;
    if (capability_id) |raw_id| {
        const id = std.mem.trim(u8, raw_id, " \t\r\n");
        if (id.len > 0 and capabilityIdHasCodingToken(id)) return false;
    }
    if (requiresCodingOrMutatingTool(required_tools)) return false;
    return true;
}

/// Returns true when a dynamic browser tool should stay advertised on a
/// strictly read-only browser URL lookup turn. When `has_run_tool` is true,
/// keeps only `run`, `read_output`, `request_human_help`, and `await_human_help`
/// (plus any explicitly required tools) so the model executes in one batched
/// `run` script and never wastes a round-trip on `name_session`.
pub fn isReadOnlyBrowserLookupDynamicTool(
    tool_name: []const u8,
    required_tools: []const []const u8,
    has_run_tool: bool,
) bool {
    if (isRequiredTool(required_tools, tool_name)) return true;
    const action = browserToolAction(tool_name) orelse return false;
    if (std.ascii.eqlIgnoreCase(action, "name_session")) return false;
    if (std.ascii.eqlIgnoreCase(action, "run") or
        std.ascii.eqlIgnoreCase(action, "read_output") or
        std.ascii.eqlIgnoreCase(action, "request_human_help") or
        std.ascii.eqlIgnoreCase(action, "await_human_help"))
    {
        return true;
    }
    if (has_run_tool) return false;
    return std.ascii.eqlIgnoreCase(action, "tabs") or
        std.ascii.eqlIgnoreCase(action, "navigate") or
        std.ascii.eqlIgnoreCase(action, "read") or
        std.ascii.eqlIgnoreCase(action, "snapshot") or
        std.ascii.eqlIgnoreCase(action, "grep") or
        std.ascii.eqlIgnoreCase(action, "wait");
}

fn requiresCodingOrBrowserTool(required_tools: []const []const u8) bool {
    for (required_tools) |raw| {
        const canonical = selection.canonicalToolName(raw);
        if (std.mem.eql(u8, canonical, "shell") or
            std.mem.eql(u8, canonical, "edit_file") or
            std.mem.eql(u8, canonical, "subagent") or
            isBrowserToolName(canonical) or
            isBrowserToolName(raw))
        {
            return true;
        }
    }
    return false;
}

/// Returns true when a `work` turn matched a promoted non-coding specialist
/// advisory capability whose declared tools and prompt do not require coding
/// or browser execution, making it safe to prune unrelated heavy tool schemas.
pub fn shouldPruneWorkCapability(
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
) bool {
    return shouldPruneWorkCapabilityWithVaultHint(
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
    );
}

pub fn shouldPruneWorkCapabilityWithVaultHint(
    capability_id: ?[]const u8,
    prompt: []const u8,
    has_vault_login_hint: bool,
    required_tools: []const []const u8,
) bool {
    const raw_id = capability_id orelse return false;
    const id = std.mem.trim(u8, raw_id, " \t\r\n");
    if (id.len == 0) return false;
    if (ollaya_select.isStarterCapability(id)) return false;
    if (capabilityIdHasCodingToken(id)) return false;
    if (requiresCodingOrBrowserTool(required_tools)) return false;
    if (has_vault_login_hint or hasVaultLoginHint(prompt)) return false;
    if (selection.hasBrowserTaskSignal(prompt)) return false;
    return true;
}

pub fn isToolAllowedForRoute(
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
    tool_name: []const u8,
) bool {
    return isToolAllowedForRouteWithVaultHint(
        route,
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
        tool_name,
    );
}

pub fn isToolAllowedForRouteWithVaultHint(
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    has_vault_login_hint: bool,
    required_tools: []const []const u8,
    tool_name: []const u8,
) bool {
    const vault_hint = has_vault_login_hint or hasVaultLoginHint(prompt);
    const vault_shell = vault_hint and std.mem.eql(u8, tool_name, "shell");
    const effective_route: routing.Route = if (route == .conversation and routing.isVerificationOrRecheckPrompt(prompt))
        .retrieval
    else
        route;
    return switch (effective_route) {
        .conversation => vault_shell,
        .retrieval => vault_shell or
            routing.readTool(tool_name) or
            (selection.hasBrowserTaskSignal(prompt) and isBrowserToolName(tool_name) and !isBrowserNameSessionTool(tool_name)),
        .work => if (isReadOnlyBrowserUrlLookupWorkWithVaultHint(capability_id, prompt, vault_hint, required_tools))
            vault_shell or isReadOnlyBrowserBuiltinTool(tool_name) or isRequiredTool(required_tools, tool_name) or (isBrowserToolName(tool_name) and !isBrowserNameSessionTool(tool_name))
        else if (shouldPruneWorkCapabilityWithVaultHint(capability_id, prompt, vault_hint, required_tools))
            vault_shell or isCoreAdvisoryTool(tool_name) or isRequiredTool(required_tools, tool_name)
        else
            true,
        .unresolved => true,
    };
}

pub fn shouldKeepDynamicTool(
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
    tool_name: []const u8,
) bool {
    return shouldKeepDynamicToolWithRunHintAndVaultHint(
        route,
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
        tool_name,
        false,
    );
}

pub fn shouldKeepDynamicToolWithRunHint(
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
    tool_name: []const u8,
    has_run_tool: bool,
) bool {
    return shouldKeepDynamicToolWithRunHintAndVaultHint(
        route,
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
        tool_name,
        has_run_tool,
    );
}

pub fn shouldKeepDynamicToolWithRunHintAndVaultHint(
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    has_vault_login_hint: bool,
    required_tools: []const []const u8,
    tool_name: []const u8,
    has_run_tool: bool,
) bool {
    const vault_hint = has_vault_login_hint or hasVaultLoginHint(prompt);
    return switch (route) {
        .conversation => false,
        .retrieval => selection.hasBrowserTaskSignal(prompt) and isBrowserToolName(tool_name) and !isBrowserNameSessionTool(tool_name),
        .work => if (isReadOnlyBrowserUrlLookupWorkWithVaultHint(capability_id, prompt, vault_hint, required_tools))
            isReadOnlyBrowserLookupDynamicTool(tool_name, required_tools, has_run_tool)
        else if (shouldPruneWorkCapabilityWithVaultHint(capability_id, prompt, vault_hint, required_tools))
            isRequiredTool(required_tools, tool_name)
        else
            !(!vault_hint and completion_review.isReadOnlyBrowserLookupRequest(prompt) and isBrowserNameSessionTool(tool_name) and !isRequiredTool(required_tools, tool_name)),
        .unresolved => true,
    };
}

/// Filter advertised built-in tool names and schemas according to the resolved
/// route and matched capability. Only retains tools already present in the
/// input slices, never widening permission boundaries. Caller owns returned
/// slices in `alloc`.
pub fn pruneForRoute(
    alloc: std.mem.Allocator,
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    required_tools: []const []const u8,
    advertised_names: []const []const u8,
    advertised_functions: []const schemas.FunctionSchema,
) !PrunedTools {
    return pruneForRouteWithVaultHint(
        alloc,
        route,
        capability_id,
        prompt,
        hasVaultLoginHint(prompt),
        required_tools,
        advertised_names,
        advertised_functions,
    );
}

pub fn pruneForRouteWithVaultHint(
    alloc: std.mem.Allocator,
    route: routing.Route,
    capability_id: ?[]const u8,
    prompt: []const u8,
    has_vault_login_hint: bool,
    required_tools: []const []const u8,
    advertised_names: []const []const u8,
    advertised_functions: []const schemas.FunctionSchema,
) !PrunedTools {
    const vault_hint = has_vault_login_hint or hasVaultLoginHint(prompt);
    const effective_route: routing.Route = if (route == .conversation and routing.isVerificationOrRecheckPrompt(prompt))
        .retrieval
    else
        route;
    if (effective_route == .conversation and !vault_hint) {
        return .{
            .advertised_names = &.{},
            .advertised_functions = &.{},
            .pruned = advertised_names.len > 0 or advertised_functions.len > 0,
        };
    }

    const prune_work = effective_route == .work and (shouldPruneWorkCapabilityWithVaultHint(capability_id, prompt, vault_hint, required_tools) or isReadOnlyBrowserUrlLookupWorkWithVaultHint(capability_id, prompt, vault_hint, required_tools));
    if (effective_route == .unresolved or (effective_route == .work and !prune_work)) {
        return .{
            .advertised_names = advertised_names,
            .advertised_functions = advertised_functions,
            .pruned = false,
        };
    }

    var kept_names: std.ArrayList([]const u8) = .empty;
    errdefer kept_names.deinit(alloc);
    for (advertised_names) |name| {
        if (isToolAllowedForRouteWithVaultHint(effective_route, capability_id, prompt, vault_hint, required_tools, name)) {
            try kept_names.append(alloc, name);
        }
    }

    var kept_functions: std.ArrayList(schemas.FunctionSchema) = .empty;
    errdefer kept_functions.deinit(alloc);
    for (advertised_functions) |func| {
        if (isToolAllowedForRouteWithVaultHint(effective_route, capability_id, prompt, vault_hint, required_tools, func.name)) {
            try kept_functions.append(alloc, func);
        }
    }

    const pruned = kept_names.items.len != advertised_names.len or kept_functions.items.len != advertised_functions.len;
    return .{
        .advertised_names = try kept_names.toOwnedSlice(alloc),
        .advertised_functions = try kept_functions.toOwnedSlice(alloc),
        .pruned = pruned,
    };
}

fn containsName(list: []const []const u8, target: []const u8) bool {
    for (list) |item| {
        if (std.mem.eql(u8, item, target)) return true;
    }
    return false;
}

test "tool_select gateEnabled parses truthy and falsy env values" {
    try std.testing.expect(!gateEnabled(null));
    try std.testing.expect(!gateEnabled(""));
    try std.testing.expect(!gateEnabled("0"));
    try std.testing.expect(!gateEnabled("false"));
    try std.testing.expect(gateEnabled("1"));
    try std.testing.expect(gateEnabled("true"));
    try std.testing.expect(gateEnabled("TRUE"));
    try std.testing.expect(gateEnabled("on"));
    try std.testing.expect(gateEnabled("yes"));
}

test "tool_select prunes conversation to zero tools and retrieval to compact read-only tools" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const all_names = [_][]const u8{
        "classify",
        "workspace_content",
        "read_tool_result",
        "capability_search",
        "skill",
        "fossil_workspace",
        "read_file",
        "write_file",
        "edit_file",
        "glob_files",
        "grep_files",
        "shell",
        "subagent",
        "web_fetch",
        "web_search",
        "mcp_select_tool",
        "mcp_features",
        "install_skill",
        "vision",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    // 1. Conversation route -> 0 tools.
    const conv = try pruneForRoute(alloc, .conversation, null, "Hello!", &.{}, &all_names, &all_funcs);
    try std.testing.expect(conv.pruned);
    try std.testing.expectEqual(@as(usize, 0), conv.advertised_names.len);
    try std.testing.expectEqual(@as(usize, 0), conv.advertised_functions.len);
    try std.testing.expect(!shouldKeepDynamicTool(.conversation, null, "Hello!", &.{}, "mcp_browseros-neo_run"));

    // 2. Retrieval route -> ONLY readTool() set (including local file, capability, and skill read tools).
    const ret = try pruneForRoute(alloc, .retrieval, null, "What capabilities are promoted?", &.{}, &all_names, &all_funcs);
    try std.testing.expect(ret.pruned);
    try std.testing.expectEqual(@as(usize, 8), ret.advertised_names.len);
    try std.testing.expectEqual(@as(usize, 8), ret.advertised_functions.len);
    inline for (.{ "classify", "workspace_content", "read_tool_result", "capability_search", "skill", "read_file", "glob_files", "grep_files" }) |kept| {
        try std.testing.expect(containsName(ret.advertised_names, kept));
    }
    inline for (.{ "shell", "write_file", "edit_file", "subagent", "fossil_workspace", "web_fetch", "web_search", "mcp_select_tool", "mcp_features", "install_skill", "vision" }) |dropped| {
        try std.testing.expect(!containsName(ret.advertised_names, dropped));
    }
    try std.testing.expect(!shouldKeepDynamicTool(.retrieval, null, "What capabilities are promoted?", &.{}, "mcp_browseros-neo_run"));
}

test "tool_select prunes heavy unrelated tools on non-coding advisory work while preserving core and required tools" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const all_names = [_][]const u8{
        "classify",
        "workspace_content",
        "read_tool_result",
        "capability_search",
        "skill",
        "fossil_workspace",
        "read_file",
        "write_file",
        "edit_file",
        "glob_files",
        "grep_files",
        "shell",
        "subagent",
        "web_fetch",
        "web_search",
        "mcp_select_tool",
        "mcp_features",
        "install_skill",
        "vision",
        "ask_user_question",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    // 1. Promoted non-coding specialist advisory capability -> keeps core workspace/read/write/capability/skill tools, prunes heavy tools.
    const advisory = try pruneForRoute(
        alloc,
        .work,
        "commercial_contract_review",
        "Review this supplier MSA and draft a redline summary in documents/review.md",
        &.{ "read_file", "write_file" },
        &all_names,
        &all_funcs,
    );
    try std.testing.expect(advisory.pruned);
    inline for (.{ "fossil_workspace", "read_file", "write_file", "capability_search", "skill", "glob_files", "grep_files" }) |must_keep| {
        try std.testing.expect(containsName(advisory.advertised_names, must_keep));
    }
    inline for (.{ "shell", "edit_file", "subagent", "install_skill", "mcp_select_tool", "mcp_features", "web_fetch", "web_search", "vision" }) |pruned_tool| {
        try std.testing.expect(!containsName(advisory.advertised_names, pruned_tool));
    }
    try std.testing.expect(!shouldKeepDynamicTool(.work, "commercial_contract_review", "Review this supplier MSA", &.{}, "mcp_browseros-neo_run"));

    // 2. Promoted advisory capability that explicitly declares web_search in required_tools retains web_search.
    const with_req = try pruneForRoute(
        alloc,
        .work,
        "regulatory_advisory",
        "Check current regulatory guidance and summarize findings.",
        &.{"web_search"},
        &all_names,
        &all_funcs,
    );
    try std.testing.expect(with_req.pruned);
    try std.testing.expect(containsName(with_req.advertised_names, "web_search"));
    try std.testing.expect(!containsName(with_req.advertised_names, "shell"));
    try std.testing.expect(!containsName(with_req.advertised_names, "edit_file"));

    // 3. Coding tasks, starter capabilities, and coding-named promoted capabilities are NOT pruned.
    for ([_][]const u8{ "coding_task", "general_task", "job_application", "zig_code_refactor" }) |cap_id| {
        const kept = try pruneForRoute(alloc, .work, cap_id, "Update the handler", &.{}, &all_names, &all_funcs);
        try std.testing.expect(!kept.pruned);
        try std.testing.expectEqual(all_names.len, kept.advertised_names.len);
    }

    // 4. Permission safety: never adds a core tool that wasn't in the incoming advertised set.
    const restricted_names = [_][]const u8{ "read_file", "shell" };
    const restricted_funcs = [_]schemas.FunctionSchema{
        .{ .name = "read_file", .description = "read_file", .input_schema = .{} },
        .{ .name = "shell", .description = "shell", .input_schema = .{} },
    };
    const restricted = try pruneForRoute(
        alloc,
        .work,
        "commercial_contract_review",
        "Review this supplier MSA",
        &.{},
        &restricted_names,
        &restricted_funcs,
    );
    try std.testing.expect(restricted.pruned);
    try std.testing.expectEqual(@as(usize, 1), restricted.advertised_names.len);
    try std.testing.expectEqualStrings("read_file", restricted.advertised_names[0]);
}

test "tool_select preserves browseros-neo MCP tools on work and retrieval browser requests" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const browser_tools = [_][]const u8{
        "mcp_browseros-neo_run",
        "mcp__browseros-neo__run",
        "mcp_browseros-neo_tabs",
        "mcp_browseros-neo_snapshot",
        "mcp_browseros-neo_act",
        "mcp_browseros-neo_read",
        "mcp_browseros-neo_screenshot",
    };

    const all_names = [_][]const u8{
        "classify",
        "workspace_content",
        "read_tool_result",
        "capability_search",
        "skill",
        "read_file",
        "shell",
        "mcp_browseros-neo_run",
        "mcp__browseros-neo__run",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    const work_prompt = "open gov.uk in my browser";
    const work_res = try pruneForRoute(
        alloc,
        .work,
        "commercial_contract_review",
        work_prompt,
        &.{},
        &all_names,
        &all_funcs,
    );
    try std.testing.expect(!work_res.pruned);
    for (browser_tools) |tool| {
        try std.testing.expect(shouldKeepDynamicTool(.work, "commercial_contract_review", work_prompt, &.{}, tool));
    }

    const ret_prompt = "open https://www.gov.uk/skilled-worker-visa in my browser and read the heading";
    const ret_res = try pruneForRoute(
        alloc,
        .retrieval,
        null,
        ret_prompt,
        &.{},
        &all_names,
        &all_funcs,
    );
    try std.testing.expect(containsName(ret_res.advertised_names, "mcp_browseros-neo_run"));
    try std.testing.expect(containsName(ret_res.advertised_names, "mcp__browseros-neo__run"));
    try std.testing.expect(!containsName(ret_res.advertised_names, "shell"));
    for (browser_tools) |tool| {
        try std.testing.expect(shouldKeepDynamicTool(.retrieval, null, ret_prompt, &.{}, tool));
    }
    try std.testing.expect(!shouldKeepDynamicTool(.retrieval, null, ret_prompt, &.{}, "mcp_unrelated_tool"));
}

test "tool_select prunes name_session and heavy tools on read-only browser URL lookup work" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const all_names = [_][]const u8{
        "classify",
        "workspace_content",
        "read_tool_result",
        "capability_search",
        "skill",
        "fossil_workspace",
        "read_file",
        "write_file",
        "edit_file",
        "glob_files",
        "grep_files",
        "shell",
        "subagent",
        "web_fetch",
        "web_search",
        "install_skill",
        "vision",
        "ask_user_question",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    const lookup_prompt = "Using your BrowserOS neo browser, open https://www.gov.uk/check-uk-visa and tell me the page heading.";
    const res = try pruneForRoute(alloc, .work, "general_task", lookup_prompt, &.{}, &all_names, &all_funcs);
    try std.testing.expect(res.pruned);
    inline for (.{ "read_tool_result", "capability_search", "ask_user_question" }) |kept| {
        try std.testing.expect(containsName(res.advertised_names, kept));
    }
    inline for (.{ "shell", "write_file", "edit_file", "subagent", "fossil_workspace", "web_fetch", "web_search", "install_skill", "vision", "skill" }) |dropped| {
        try std.testing.expect(!containsName(res.advertised_names, dropped));
    }

    // With `run` present, dynamic browser tools narrow to `run`, `read_output`, and human-help only.
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_run", true));
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_read_output", true));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_name_session", true));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_act", true));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_tabs", true));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_snapshot", true));

    // Without `run`, granular read-only tools remain available, while `name_session` and `act` stay dropped.
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_read", false));
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_tabs", false));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_name_session", false));
    try std.testing.expect(!shouldKeepDynamicToolWithRunHint(.work, "general_task", lookup_prompt, &.{}, "mcp_browseros-neo_act", false));

    // Mutating/deliverable browser prompts keep the full browser toolset.
    const form_prompt = "Using BrowserOS neo, open https://example.com/apply and submit the application form.";
    const form_res = try pruneForRoute(alloc, .work, "general_task", form_prompt, &.{}, &all_names, &all_funcs);
    try std.testing.expect(!form_res.pruned);
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", form_prompt, &.{}, "mcp_browseros-neo_act", true));
    try std.testing.expect(shouldKeepDynamicToolWithRunHint(.work, "general_task", form_prompt, &.{}, "mcp_browseros-neo_name_session", true));
}

test "tool_select keeps shell advertised when vault_login_hint is present" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const all_names = [_][]const u8{
        "read_file",
        "shell",
        "write_file",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    const hinted = "<vault_login_hint>\nUse $VAULT_BROKER_URL\n</vault_login_hint>\n\nCheck my portal at https://example.com/account";
    try std.testing.expect(hasVaultLoginHint(hinted));

    const conv_res = try pruneForRoute(alloc, .conversation, null, hinted, &.{}, &all_names, &all_funcs);
    try std.testing.expect(containsName(conv_res.advertised_names, "shell"));
    try std.testing.expect(!containsName(conv_res.advertised_names, "write_file"));

    const ret_res = try pruneForRoute(alloc, .retrieval, null, hinted, &.{}, &all_names, &all_funcs);
    try std.testing.expect(containsName(ret_res.advertised_names, "shell"));

    const work_res = try pruneForRoute(alloc, .work, "general_task", hinted, &.{}, &all_names, &all_funcs);
    try std.testing.expect(containsName(work_res.advertised_names, "shell"));

    // Capturing has_vault_login_hint on the raw prompt before tag stripping still
    // preserves shell even if downstream pruning receives the stripped user text.
    const raw_job_board =
        "<vault_login_hint>\n" ++
        "Immediately trigger a secure single-use Vault Credential Card via shell.\n" ++
        "</vault_login_hint>\n\n" ++
        "Open https://jobs.example.com/account in BrowserOS neo and check my saved jobs";
    const captured_vault_hint = hasVaultLoginHint(raw_job_board);
    try std.testing.expect(captured_vault_hint);
    const stripped_job_board = routing.userRequestText(raw_job_board);
    try std.testing.expect(!hasVaultLoginHint(stripped_job_board));

    const stripped_conv = try pruneForRouteWithVaultHint(alloc, .conversation, null, stripped_job_board, captured_vault_hint, &.{}, &all_names, &all_funcs);
    try std.testing.expect(containsName(stripped_conv.advertised_names, "shell"));

    const stripped_ret = try pruneForRouteWithVaultHint(alloc, .retrieval, null, stripped_job_board, captured_vault_hint, &.{}, &all_names, &all_funcs);
    try std.testing.expect(containsName(stripped_ret.advertised_names, "shell"));

    const stripped_work_url = try pruneForRouteWithVaultHint(alloc, .work, "general_task", stripped_job_board, captured_vault_hint, &.{}, &all_names, &all_funcs);
    try std.testing.expect(!stripped_work_url.pruned);
    try std.testing.expect(containsName(stripped_work_url.advertised_names, "shell"));

    const stripped_work_advisory = try pruneForRouteWithVaultHint(alloc, .work, "commercial_contract_review", stripped_job_board, captured_vault_hint, &.{}, &all_names, &all_funcs);
    try std.testing.expect(!stripped_work_advisory.pruned);
    try std.testing.expect(containsName(stripped_work_advisory.advertised_names, "shell"));

    // Tag matching supports attributes and browser_help_hint without false positives.
    try std.testing.expect(hasVaultLoginHint("<vault_login_hint site=\"example.com\">use shell</vault_login_hint>"));
    try std.testing.expect(!hasVaultLoginHint("<vault_login_hint_other>nope</vault_login_hint_other>"));
    try std.testing.expect(hasBrowserHelpHint("<browser_help_hint>captcha help</browser_help_hint>"));
    try std.testing.expect(!hasBrowserHelpHint("Plain message without hints"));

    const cleaned = try stripVaultLoginHint(alloc, raw_job_board);
    try std.testing.expectEqualStrings(
        "Open https://jobs.example.com/account in BrowserOS neo and check my saved jobs",
        cleaned,
    );
    const cleaned_with_other = try stripVaultLoginHint(
        alloc,
        "<personal_uploads>cv.pdf</personal_uploads>\n\n<vault_login_hint>secret hint</vault_login_hint>\n\nSign in to portal",
    );
    try std.testing.expectEqualStrings(
        "<personal_uploads>cv.pdf</personal_uploads>\n\nSign in to portal",
        cleaned_with_other,
    );
}

test "tool_select retains compact read-only tools for verification prompts even on conversation route" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const all_names = [_][]const u8{
        "workspace_content",
        "read_file",
        "glob_files",
        "grep_files",
        "shell",
        "write_file",
        "edit_file",
    };
    var all_funcs: [all_names.len]schemas.FunctionSchema = undefined;
    for (all_names, 0..) |name, i| {
        all_funcs[i] = .{ .name = name, .description = name, .input_schema = .{} };
    }

    for ([_][]const u8{ "Double triple check", "Are you sure? Check again", "Please verify" }) |prompt| {
        const res = try pruneForRoute(alloc, .conversation, null, prompt, &.{}, &all_names, &all_funcs);
        try std.testing.expect(res.pruned);
        try std.testing.expectEqual(@as(usize, 4), res.advertised_names.len);
        inline for (.{ "workspace_content", "read_file", "glob_files", "grep_files" }) |kept| {
            try std.testing.expect(containsName(res.advertised_names, kept));
        }
        inline for (.{ "shell", "write_file", "edit_file" }) |dropped| {
            try std.testing.expect(!containsName(res.advertised_names, dropped));
        }
    }

    // Pure greetings and conversational acknowledgements still prune to zero tools.
    for ([_][]const u8{ "Hello!", "Sure, thanks!" }) |prompt| {
        const res = try pruneForRoute(alloc, .conversation, null, prompt, &.{}, &all_names, &all_funcs);
        try std.testing.expect(res.pruned);
        try std.testing.expectEqual(@as(usize, 0), res.advertised_names.len);
    }
}
