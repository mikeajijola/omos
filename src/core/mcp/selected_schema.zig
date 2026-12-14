const std = @import("std");
const context_limits = @import("../config/context_limits.zig");
const model_context_encoding = @import("../shared/model_context_encoding.zig");
const model_tool_schema = @import("../tooling/model_tool_schema.zig");
const tool_mcp_runtime = @import("../tooling/tool_mcp_runtime.zig");
const McpTool = @import("catalog_state.zig").McpTool;
const Allocator = std.mem.Allocator;
const encodeScalarAlloc = model_context_encoding.scalarAlloc;

pub const AlwaysLoadedTools = struct {
    tools: []tool_mcp_runtime.SelectedTool,
    /// Owned context notice naming tools the schema budget left unloaded.
    notice: ?[]u8 = null,

    pub fn deinit(self: *AlwaysLoadedTools, alloc: Allocator) void {
        tool_mcp_runtime.freeSelectedTools(alloc, self.tools);
        if (self.notice) |notice| alloc.free(notice);
        self.* = undefined;
    }
};

/// These always-loaded browser tools are pinned to load first so a tight
/// `mcp_selected_schema_bytes` budget cannot silently drop them. `run` owns the
/// "use run first" steering, so its complete description must be present from
/// step 1 in every mode.
pub const pinned_tool_names = [_][]const u8{ "run", "upload", "pdf", "snapshot", "read_output" };

pub fn isPinnedTool(name: []const u8) bool {
    for (pinned_tool_names) |pinned| if (std.mem.eql(u8, name, pinned)) return true;
    return false;
}

/// Discovery previews for pinned browser tools keep their complete description
/// so `run`'s steering instructions survive capability_search too. Every other
/// tool keeps the configured `mcp_description_bytes` preview cap.
pub fn discoveryDescriptionLimit(tool: McpTool, limits: context_limits.Values) context_limits.Resolved {
    if (isPinnedTool(tool.original_name)) {
        return .{ .value = .{ .bytes = context_limits.emergency_ceiling_bytes }, .source = limits.mcp_description_bytes.source };
    }
    return limits.mcp_description_bytes;
}

const PendingTool = struct {
    tool: McpTool,
    server_instructions: ?[]const u8,
    binding: tool_mcp_runtime.Binding,
    limits: context_limits.Values,
    pinned: bool,
    explicit_always_loaded: bool = false,
    order: usize,
};

fn lessPending(_: void, lhs: PendingTool, rhs: PendingTool) bool {
    const lhs_priority = lhs.pinned or lhs.explicit_always_loaded;
    const rhs_priority = rhs.pinned or rhs.explicit_always_loaded;
    if (lhs_priority != rhs_priority) return lhs_priority;
    if (lhs.pinned != rhs.pinned) return lhs.pinned;
    return lhs.order < rhs.order;
}

/// Always-loaded tools share one `mcp_selected_schema_bytes` budget. Pinned
/// browser tools load first, then the rest in catalog order; tools past the
/// budget are only counted and stay reachable through capability_search.
pub const AlwaysLoaded = struct {
    pending: std.ArrayList(PendingTool) = .empty,
    remaining: usize,
    omitted: usize = 0,

    pub fn init(limits: context_limits.Values) AlwaysLoaded {
        return .{ .remaining = limits.mcp_selected_schema_bytes.effectiveBytes() };
    }

    pub fn deinit(b: *AlwaysLoaded, alloc: Allocator) void {
        b.pending.deinit(alloc);
        b.* = undefined;
    }

    /// Buffers a candidate; projection happens in `finish` so pinned tools
    /// can be projected ahead of catalog order and never dropped for budget
    /// consumed by lower-priority tools.
    pub fn add(
        b: *AlwaysLoaded,
        alloc: Allocator,
        tool: McpTool,
        server_instructions: ?[]const u8,
        binding: tool_mcp_runtime.Binding,
        limits: context_limits.Values,
    ) !void {
        return b.addWithExplicit(alloc, tool, server_instructions, binding, limits, false);
    }

    pub fn addWithExplicit(
        b: *AlwaysLoaded,
        alloc: Allocator,
        tool: McpTool,
        server_instructions: ?[]const u8,
        binding: tool_mcp_runtime.Binding,
        limits: context_limits.Values,
        explicit_always_loaded: bool,
    ) !void {
        try b.pending.append(alloc, .{
            .tool = tool,
            .server_instructions = server_instructions,
            .binding = binding,
            .limits = limits,
            .pinned = isPinnedTool(tool.original_name),
            .explicit_always_loaded = explicit_always_loaded,
            .order = b.pending.items.len,
        });
    }

    pub fn finish(b: *AlwaysLoaded, alloc: Allocator) !AlwaysLoadedTools {
        std.mem.sort(PendingTool, b.pending.items, {}, lessPending);
        var selected: std.ArrayList(tool_mcp_runtime.SelectedTool) = .empty;
        errdefer selected.deinit(alloc);
        var emitted_instructions: std.ArrayList([]const u8) = .empty;
        defer emitted_instructions.deinit(alloc);
        for (b.pending.items) |item| {
            const raw_instructions = item.server_instructions;
            const instruction_limit = item.limits.mcp_server_instructions_bytes;
            const observed_instructions = if (raw_instructions) |value| value.len else 0;
            if (observed_instructions > instruction_limit.effectiveBytes()) {
                b.omitted += 1;
                continue;
            }
            const already_emitted = if (raw_instructions) |text| blk: {
                if (text.len == 0) break :blk false;
                for (emitted_instructions.items) |prev| {
                    if (std.mem.eql(u8, prev, text)) break :blk true;
                }
                break :blk false;
            } else false;
            const effective_instructions: ?[]const u8 = if (already_emitted) null else raw_instructions;
            var projection = try project(alloc, item.tool, effective_instructions, item.limits);
            const payload = switch (projection) {
                .selected, .rejected => |value| value,
            };
            if (projection == .rejected or (payload.model_output.len > b.remaining and !item.explicit_always_loaded)) {
                b.omitted += 1;
                projection.deinit(alloc);
                continue;
            }
            if (payload.notice) |notice| alloc.free(notice);
            errdefer alloc.free(payload.model_output);
            const name = try alloc.dupe(u8, item.tool.prefixed_name);
            errdefer alloc.free(name);
            try selected.append(alloc, .{
                .name = name,
                .schema_json = payload.model_output,
                .mcp_binding = item.binding,
            });
            if (effective_instructions) |text| {
                if (text.len > 0) try emitted_instructions.append(alloc, text);
            }
            b.remaining -|= payload.model_output.len;
        }
        const notice = if (b.omitted > 0) try alloc.print(
            "[context] {d} always-loaded MCP tool{s} could not load complete schemas within the context limits and stay discoverable through capability_search",
            .{ b.omitted, if (b.omitted == 1) "" else "s" },
        ) else null;
        errdefer if (notice) |value| alloc.free(value);
        return .{ .tools = try selected.toOwnedSlice(alloc), .notice = notice };
    }
};

pub fn project(alloc: Allocator, tool: McpTool, server_instructions: ?[]const u8, limits: context_limits.Values) !tool_mcp_runtime.ToolSchemaResult {
    const instruction_limit = limits.mcp_server_instructions_bytes;
    const observed = if (server_instructions) |value| value.len else 0;
    // A selected tool must carry complete usage instructions. Discovery owns
    // previews; execution either receives the complete schema or a rejection.
    if (observed > instruction_limit.effectiveBytes())
        return reject(alloc, tool.prefixed_name, observed, instruction_limit, "mcp_server_instructions_bytes");
    const encoded_description = try encodeScalarAlloc(alloc, tool.description);
    defer alloc.free(encoded_description);
    const encoded_instructions = if (server_instructions) |text| try encodeScalarAlloc(alloc, text) else null;
    defer if (encoded_instructions) |text| alloc.free(text);
    const description = if (encoded_instructions) |text|
        try alloc.print("{s}\n\nServer instructions: {s}", .{ encoded_description, text })
    else
        try alloc.dupe(u8, encoded_description);
    defer alloc.free(description);
    const schema = try model_tool_schema.dynamicFunctionSchemaJsonAlloc(alloc, tool.prefixed_name, description, tool.input_schema_json);
    const limit = limits.mcp_selected_schema_bytes;
    if (schema.len > limit.effectiveBytes()) {
        defer alloc.free(schema);
        return reject(alloc, tool.prefixed_name, schema.len, limit, "mcp_selected_schema_bytes");
    }
    return .{ .selected = .{ .model_output = schema, .notice = null } };
}

fn reject(alloc: Allocator, name: []const u8, observed: usize, limit: context_limits.Resolved, limit_name: []const u8) !tool_mcp_runtime.ToolSchemaResult {
    var out: std.Io.Writer.Allocating = .init(alloc);
    defer out.deinit();
    try out.writer.print("{{\"context_limit_rejection\":{{\"name\":\"{s}\",\"tool\":", .{limit_name});
    try model_context_encoding.writeJsonScalar(alloc, &out.writer, name);
    try out.writer.print(",\"action\":\"rejected\",\"observed_bytes\":{d},\"effective_bytes\":{d},\"source\":\"{s}\",\"override\":\"--context-limit {s}=BYTES|off\",\"reason\":\"Complete tool instructions must fit before this tool can be selected; no partial executable schema was loaded.\"}}}}", .{ observed, limit.effectiveBytes(), limit.source.label(), limit_name });
    const output = try out.toOwnedSlice();
    errdefer alloc.free(output);
    return .{ .rejected = .{ .model_output = output, .notice = try renderSchemaNotice(alloc, name, "rejected (complete instructions required)", observed, limit, limit_name) } };
}

fn renderSchemaNotice(
    alloc: Allocator,
    tool_name: []const u8,
    action: []const u8,
    observed_bytes: usize,
    limit: context_limits.Resolved,
    limit_name: []const u8,
) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    defer out.deinit();
    try out.writer.writeAll("[context] MCP schema \"");
    try model_context_encoding.writeScalar(&out.writer, tool_name);
    try out.writer.print(
        "\" {s}: observed={d} bytes effective={d} bytes source={s}; override with --context-limit {s}=BYTES|off",
        .{ action, observed_bytes, limit.effectiveBytes(), limit.source.label(), limit_name },
    );
    return try out.toOwnedSlice();
}

test "MCP always-loaded tools report instruction rejections instead of disappearing" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    var limits: context_limits.Values = .{};
    limits.mcp_server_instructions_bytes = .{ .value = .{ .bytes = 4 }, .source = .user_workspace };
    var loaded = AlwaysLoaded.init(limits);
    const tool: McpTool = .{
        .original_name = "echo",
        .prefixed_name = try alloc.dupe(u8, "mcp_fixture_echo"),
        .description = try alloc.dupe(u8, "Echo"),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };
    try loaded.add(alloc, tool, "Complete instructions", undefined, limits);
    var result = try loaded.finish(alloc);
    defer result.deinit(alloc);
    try std.testing.expectEqual(@as(usize, 0), result.tools.len);
    try std.testing.expect(result.notice != null);
}

test "AlwaysLoaded pins browser tools ahead of catalog order under a tight budget" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    var limits: context_limits.Values = .{};

    const echo: McpTool = .{
        .original_name = "echo",
        .prefixed_name = try alloc.dupe(u8, "mcp_fixture_echo"),
        .description = try alloc.dupe(u8, "Echo"),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };
    const snapshot: McpTool = .{
        .original_name = "snapshot",
        .prefixed_name = try alloc.dupe(u8, "mcp_fixture_snapshot"),
        .description = try alloc.dupe(u8, "Snapshot"),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };

    var probe = try project(alloc, snapshot, null, limits);
    defer probe.deinit(alloc);
    const one_schema = switch (probe) {
        .selected => |value| value.model_output.len,
        .rejected => unreachable,
    };

    // Only one schema fits; the pinned snapshot must win over the earlier
    // non-pinned echo that was added first in catalog order.
    limits.mcp_selected_schema_bytes = .{ .value = .{ .bytes = one_schema }, .source = .user_workspace };
    var loaded = AlwaysLoaded.init(limits);
    defer loaded.deinit(alloc);
    try loaded.add(alloc, echo, null, undefined, limits);
    try loaded.add(alloc, snapshot, null, undefined, limits);
    var result = try loaded.finish(alloc);
    defer result.deinit(alloc);
    try std.testing.expectEqual(@as(usize, 1), result.tools.len);
    try std.testing.expectEqualStrings("mcp_fixture_snapshot", result.tools[0].name);
    try std.testing.expect(result.notice != null);
}

test "run keeps its full steering description in always-loaded selection" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    var limits: context_limits.Values = .{};
    // A tight discovery preview cap must not shrink always-loaded schemas.
    limits.mcp_description_bytes = .{ .value = .{ .bytes = 64 }, .source = .user_global };

    const padding = try alloc.alloc(u8, 11 * 1024);
    @memset(padding, 'x');
    const steer = try alloc.print("Use run first{s}", .{padding});

    const run_tool: McpTool = .{
        .original_name = "run",
        .prefixed_name = try alloc.dupe(u8, "mcp_browseros-neo_run"),
        .description = steer,
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };
    const granular: McpTool = .{
        .original_name = "snapshot",
        .prefixed_name = try alloc.dupe(u8, "mcp_browseros-neo_snapshot"),
        .description = try alloc.dupe(u8, "snapshot"),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };

    var loaded = AlwaysLoaded.init(limits);
    defer loaded.deinit(alloc);
    // run is first in catalog order and pinned, so it loads whole and first.
    try loaded.add(alloc, run_tool, null, undefined, limits);
    try loaded.add(alloc, granular, null, undefined, limits);
    var result = try loaded.finish(alloc);
    defer result.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 2), result.tools.len);
    var run_index: ?usize = null;
    for (result.tools, 0..) |selected, index| {
        if (std.mem.eql(u8, selected.name, "mcp_browseros-neo_run")) run_index = index;
    }
    const index = run_index orelse return error.RunToolNotLoaded;
    try std.testing.expect(std.mem.indexOf(u8, result.tools[index].schema_json, steer) != null);
}

test "discovery description cap exempts pinned tools only" {
    var limits: context_limits.Values = .{};
    limits.mcp_description_bytes = .{ .value = .{ .bytes = 64 }, .source = .user_global };
    const run_tool: McpTool = .{
        .original_name = "run",
        .prefixed_name = @constCast("mcp_browseros-neo_run"),
        .description = @constCast("steer"),
        .input_schema_json = @constCast("{}"),
        .tags = &.{},
    };
    const other: McpTool = .{
        .original_name = "echo",
        .prefixed_name = @constCast("mcp_fixture_echo"),
        .description = @constCast("echo"),
        .input_schema_json = @constCast("{}"),
        .tags = &.{},
    };
    try std.testing.expect(discoveryDescriptionLimit(run_tool, limits).effectiveBytes() > 11 * 1024);
    try std.testing.expectEqual(limits.mcp_description_bytes.effectiveBytes(), discoveryDescriptionLimit(other, limits).effectiveBytes());
}

test "AlwaysLoaded emits shared server instructions once per batch instead of repeating on every tool" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const limits: context_limits.Values = .{};
    const shared_instructions = "Shared browser server manual with long operational notes.";

    const run_tool: McpTool = .{
        .original_name = "run",
        .prefixed_name = try alloc.dupe(u8, "mcp_browseros-neo_run"),
        .description = try alloc.dupe(u8, "Run a browser script."),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };
    const tabs_tool: McpTool = .{
        .original_name = "tabs",
        .prefixed_name = try alloc.dupe(u8, "mcp_browseros-neo_tabs"),
        .description = try alloc.dupe(u8, "List or open tabs."),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };
    const snapshot_tool: McpTool = .{
        .original_name = "snapshot",
        .prefixed_name = try alloc.dupe(u8, "mcp_browseros-neo_snapshot"),
        .description = try alloc.dupe(u8, "Inspect page accessibility tree."),
        .input_schema_json = try alloc.dupe(u8, "{}"),
        .tags = &.{},
    };

    var loaded = AlwaysLoaded.init(limits);
    defer loaded.deinit(alloc);
    try loaded.addWithExplicit(alloc, tabs_tool, shared_instructions, undefined, limits, true);
    try loaded.addWithExplicit(alloc, run_tool, shared_instructions, undefined, limits, true);
    try loaded.addWithExplicit(alloc, snapshot_tool, shared_instructions, undefined, limits, true);

    var result = try loaded.finish(alloc);
    defer result.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 3), result.tools.len);
    // Pinned `run` sorts first and carries the single copy of server instructions.
    try std.testing.expectEqualStrings("mcp_browseros-neo_run", result.tools[0].name);
    try std.testing.expect(std.mem.find(u8, result.tools[0].schema_json, shared_instructions) != null);
    try std.testing.expect(std.mem.find(u8, result.tools[1].schema_json, shared_instructions) == null);
    try std.testing.expect(std.mem.find(u8, result.tools[2].schema_json, shared_instructions) == null);
    try std.testing.expect(std.mem.find(u8, result.tools[1].schema_json, "Inspect page accessibility tree.") != null);
    try std.testing.expect(std.mem.find(u8, result.tools[2].schema_json, "List or open tabs.") != null);
}
