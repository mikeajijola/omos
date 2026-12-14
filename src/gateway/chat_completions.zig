const std = @import("std");
const codec = @import("chat_completions_protocol.zig");
const client_mod = @import("client.zig");
const definitions = @import("../core/config/configured_provider.zig");
const streams = @import("../core/agent/stream_provider.zig");
const provider_set = @import("../core/gateway/provider_set.zig");
const catalog = @import("../core/gateway/model_catalog.zig");
const gateway_provider = @import("../core/gateway/gateway_provider.zig");
const model_capabilities = @import("../core/config/model_capabilities.zig");
const model_catalog_metadata = @import("../core/gateway/model_catalog_metadata.zig");
const classifier = @import("../core/permissions/auto_classifier.zig");
const gateway_step = @import("../core/agent/runtime/gateway_step.zig");
const review_messages = @import("vercel_protocol.zig");
const io = @import("../core/shared/io.zig");
const secret = @import("../core/auth/secret.zig");
const types = @import("../core/shared/types.zig");
const model_provider = @import("../core/config/model_provider.zig");
const debug_trace = @import("../core/shared/debug_trace.zig");
const Allocator = std.mem.Allocator;

/// Every callback borrows the immutable definition from the owning profile runtime.
pub fn bundle(definition: *const definitions.Definition) provider_set.Bundle {
    const context: *anyopaque = @ptrCast(@constCast(definition));
    return .{
        .fallback_model_capabilities_fn = model_capabilities.configuredFallbackCapabilities,
        .agent_stream = .{ .context = context, .stream_fn = stream, .build_request_fn = build, .project_replay_fn = project_replay },
        .model_catalog = model_catalog_provider(definition),
        .cli_model_catalog = .{ .context = context, .fetch_fn = fetch_cli_catalog },
        .permission_reviewer = .{ .context = context, .review_fn = review },
    };
}

/// The models the definition declares; there is no network request. Borrows
/// the definition, which must outlive the provider.
pub fn model_catalog_provider(definition: *const definitions.Definition) catalog.Provider {
    const context: *anyopaque = @ptrCast(@constCast(definition));
    return .{ .context = context, .fetch_fn = fetch_catalog, .lookup_capabilities_fn = lookup_capabilities, .provider_id = bound_identity(definition) };
}

fn definition_at(raw: ?*anyopaque) *const definitions.Definition {
    return @ptrCast(@alignCast(raw.?));
}

fn bound_identity(definition: *const definitions.Definition) model_provider.ProviderId {
    var identity = model_provider.parse(definition.id).?;
    identity.configured.binding = definition.binding_identity();
    return identity;
}

fn build(raw: ?*anyopaque, alloc: Allocator, request: streams.RequestData) ![]u8 {
    return build_for(definition_at(raw), alloc, request);
}

/// The request body for `definition`, omitting replay parts recorded for
/// another endpoint. Caller owns the result.
pub fn build_for(definition: *const definitions.Definition, alloc: Allocator, request: streams.RequestData) ![]u8 {
    const identity = bound_identity(definition);
    for (request.messages) |message| if (message.provider_replay) |replay| {
        if (!replay.matches(.{ .provider = identity, .model = request.model })) {
            debug_trace.logf("gateway", "provider_replay_omitted reason=source_mismatch", .{});
            break;
        }
    };
    return codec.build_request(alloc, request, .{ .tool_choice_mode = definition.tool_choice_mode, .provider = &identity, .reasoning_efforts = if (definition.model(request.model)) |metadata| metadata.reasoning_efforts.slice() else &.{} });
}

pub fn project_replay(alloc: Allocator, replay: ?types.ProviderReplay, calls: []const types.ToolCall, text: bool, reasoning: bool) !?types.ProviderReplay {
    const selected = try codec.project_replay(alloc, replay, calls, text, reasoning);
    if (replay != null and selected == null) debug_trace.logf("gateway", "provider_replay_omitted reason={s}", .{if (reasoning) "associated_calls_removed" else "reasoning_removed"});
    return selected;
}

test "chat completions adapter binds replay to endpoint authority and wires projection" {
    const alloc = std.testing.allocator;
    var registry = try definitions.Registry.parse_json(alloc,
        \\{"local":{"protocol":"openai-chat-completions","base_url":"http://localhost:1234/v1","auth":{"type":"none"}}}
    );
    defer registry.deinit(alloc);
    var changed_registry = try definitions.Registry.parse_json(alloc,
        \\{"local":{"protocol":"openai-chat-completions","base_url":"http://localhost:5678/v1","auth":{"type":"none"}}}
    );
    defer changed_registry.deinit(alloc);
    const definition = registry.get("local").?;
    const adapter = bundle(definition).agent_stream.?;
    const replay: types.ProviderReplay = .{
        .source = .{ .provider = bundle(definition).model_catalog.?.provider_id, .model = "model" },
        .parts_json = "{\"reasoning_details\":[{\"signature\":\"signed\"}],\"_tool_call_ids\":[]}",
    };
    const selected = (try adapter.projectReplay(alloc, replay, &.{}, false, true)).?;
    try std.testing.expect(selected.parts_json.ptr == replay.parts_json.ptr);
    try std.testing.expect(try adapter.projectReplay(alloc, replay, &.{}, true, false) == null);
    const request: streams.RequestData = .{
        .model = "model",
        .instructions = &.{.{ .role = .system, .content = "instructions" }},
        .messages = &.{.{ .role = .assistant, .content = "answer", .provider_replay = replay }},
        .tool_choice = .auto,
        .provider_options = .{},
    };
    const matching = try adapter.build_request_fn.?(adapter.context, alloc, request);
    defer alloc.free(matching);
    try std.testing.expect(std.mem.find(u8, matching, "reasoning_details") != null);
    const other = bundle(changed_registry.get("local").?).agent_stream.?;
    const stripped = try other.build_request_fn.?(other.context, alloc, request);
    defer alloc.free(stripped);
    try std.testing.expect(std.mem.find(u8, stripped, "reasoning_details") == null);
    try std.testing.expect(request.messages[0].provider_replay.?.parts_json.ptr == replay.parts_json.ptr);
}

fn stream(raw: ?*anyopaque, alloc: Allocator, request: streams.ModelRequest) !streams.Result {
    if (request.cancel_flag.load(.seq_cst)) return error.Cancelled;
    const definition = definition_at(raw);
    if (request.credential.credentialSource() != .configured) return error.ConfiguredProviderCredentialRequired;
    const token = request.credential.secret();
    if (token) |value| {
        if (value.len > 16 * 1024) return error.InvalidConfiguredProviderCredential;
        for (value) |byte| if (byte <= 0x20 or byte >= 0x7f) return error.InvalidConfiguredProviderCredential;
    }
    switch (definition.auth) {
        .none => if (token != null) return error.UnexpectedConfiguredProviderCredential,
        .bearer => if (token == null) return error.MissingConfiguredProviderCredential,
    }
    const payload = request.prepared_request_body orelse try build(raw, alloc, request.data());
    defer if (request.prepared_request_body == null) alloc.free(payload);
    return post(alloc, definition, request, token, payload) catch |err| {
        request.attempt_evidence.network_failure = client_mod.networkFailureEvidence(err, request.delivery.load());
        if (request.cancel_flag.load(.seq_cst)) return error.Cancelled;
        if (request.deadline) |deadline| if (expired(deadline)) return error.Timeout;
        return err;
    };
}

fn expired(deadline: std.Io.Clock.Timestamp) bool {
    return !std.Io.Clock.Timestamp.compare(std.Io.Clock.Timestamp.now(io.getIo(), .awake), .lt, deadline);
}

fn phase_deadline(milliseconds: i64, caller: ?std.Io.Clock.Timestamp) std.Io.Clock.Timestamp {
    const phase = std.Io.Clock.Timestamp.fromNow(io.getIo(), .{ .clock = .awake, .raw = .fromMilliseconds(milliseconds) });
    if (caller) |deadline| if (std.Io.Clock.Timestamp.compare(deadline, .lt, phase)) return deadline;
    return phase;
}

fn post(alloc: Allocator, definition: *const definitions.Definition, request: streams.ModelRequest, token: ?[]const u8, payload: []const u8) !streams.Result {
    const url = try definition.chat_url(alloc);
    defer alloc.free(url);
    const authorization = if (token) |value| try alloc.print("Bearer {s}", .{value}) else null;
    defer if (authorization) |value| secret.zeroAndFree(alloc, value);
    var client: std.http.Client = .{ .allocator = alloc, .io = io.getIo() };
    defer client.deinit();
    var uri = try std.Uri.parse(url);
    uri.scheme = if (std.ascii.eqlIgnoreCase(uri.scheme, "https")) "https" else if (std.ascii.eqlIgnoreCase(uri.scheme, "http")) "http" else return error.UnsupportedUriScheme;
    var operation = client_mod.PostOperation{
        .client = &client,
        .uri = uri,
        .authorization = authorization,
        .extra_headers = &.{.{ .name = "accept", .value = "text/event-stream" }},
    };
    try request.admission.admit();
    var opened = try client_mod.openBoundedPost(alloc, request.cancel_flag, phase_deadline(30_000, request.deadline), &operation);
    defer opened.deinit(alloc);
    const http = &opened.request.?;
    var watch: client_mod.CancelWatch = .{};
    defer watch.stop();
    const head_deadline = phase_deadline(120_000, request.deadline);
    if (http.connection) |connection| try watch.start(request.cancel_flag, head_deadline, connection.stream_writer.stream);
    http.transfer_encoding = .{ .content_length = payload.len };
    var buffer: [8192]u8 = undefined;
    if (request.cancel_flag.load(.seq_cst)) return error.Cancelled;
    request.delivery.markPossiblySent();
    var body = try http.sendBodyUnflushed(&buffer);
    try body.writer.writeAll(payload);
    try body.end();
    if (http.connection) |connection| try connection.flush();
    var response = http.receiveHead(&.{}) catch |err| {
        if (expired(head_deadline)) return error.Timeout;
        return err;
    };
    watch.stop();
    if (http.connection) |connection| try watch.start(request.cancel_flag, if (response.head.status == .ok) request.deadline else phase_deadline(30_000, request.deadline), connection.stream_writer.stream);
    var retry_after: ?u64 = null;
    var headers = response.head.iterateHeaders();
    while (headers.next()) |header| if (std.ascii.eqlIgnoreCase(header.name, "retry-after")) {
        retry_after = std.fmt.parseUnsigned(u64, std.mem.trim(u8, header.value, " \t"), 10) catch null;
        break;
    };
    var transfer: [64 * 1024]u8 = undefined;
    const reader = response.reader(&transfer);
    if (response.head.status != .ok) {
        var detail = reader.allocRemaining(alloc, .limited(64 * 1024)) catch |err| switch (err) {
            error.StreamTooLong => try alloc.dupe(u8, "Provider error response exceeded the local limit"),
            else => return err,
        };
        errdefer alloc.free(detail);
        if (token) |value| {
            const redacted = try codec.redact_error_detail(alloc, detail, value);
            alloc.free(detail);
            detail = redacted;
        }

        return .{ .failed = .{ .kind = failure_kind(response.head.status), .detail = detail, .retry_after_seconds = retry_after, .ownership = .owned } };
    }
    return consumeWithOptions(alloc, reader, request, .{ .reasoning_efforts = if (definition.model(request.model)) |metadata| metadata.reasoning_efforts.slice() else &.{} });
}

pub fn failure_kind(status: std.http.Status) streams.FailureKind {
    return switch (status) {
        .bad_request => .invalid_request,
        .unauthorized => .unauthorized,
        .forbidden => .forbidden,
        .payload_too_large => .request_too_large,
        .too_many_requests => .rate_limited,
        .internal_server_error => .server_error,
        .bad_gateway => .bad_gateway,
        .service_unavailable => .unavailable,
        .gateway_timeout => .gateway_timeout,
        else => .provider_error,
    };
}

/// Parses a successful streamed reply from `reader`.
pub fn consume(alloc: Allocator, reader: *std.Io.Reader, request: streams.ModelRequest) !streams.Result {
    return consumeWithOptions(alloc, reader, request, .{});
}

fn consumeWithOptions(alloc: Allocator, reader: *std.Io.Reader, request: streams.ModelRequest, options: codec.Options) !streams.Result {
    var limits: codec.Limits = .{};
    if (request.content_capture_limit) |limit| limits.content_bytes = @min(limit, limits.content_bytes);
    return codec.consume_stream_with_options(alloc, reader, request.data(), limits, request.events, request.cancel_flag, &request.attempt_evidence.tool_identity_failure, options);
}

/// The returned entry borrows its strings; fetch_catalog replaces them with owned copies.
fn metadata_entry(metadata: *const definitions.ModelMetadata) catalog.ModelCatalogEntry {
    const vision = metadata.supports_vision orelse model_capabilities.supportsNativeImageInput(metadata.id);
    return .{
        .id = @constCast(metadata.id),
        .model_type = @constCast("language"),
        .has_tool_use = metadata.supports_tool_use orelse false,
        .has_reasoning = metadata.reasoning_efforts.len > 0,
        .reasoning_efforts = .fromOwnedSlice(@constCast(metadata.reasoning_efforts.slice())),
        // Chat completions sends images as inline base64 content parts, so
        // vision support implies file input through the same path.
        .has_vision = vision,
        .has_file_input = vision,
        .context_window = metadata.context_window orelse 0,
        .max_tokens = metadata.max_output_tokens orelse 0,
    };
}

fn lookup_capabilities(raw: ?*anyopaque, model: []const u8) model_capabilities.Capabilities {
    const metadata = definition_at(raw).model(model) orelse return model_capabilities.configuredFallbackCapabilities(model);
    return model_capabilities.mergeCapabilities(.{}, model_catalog_metadata.fromCatalogEntry(metadata_entry(metadata)));
}

fn fetch_catalog(raw: ?*anyopaque, alloc: Allocator, input: catalog.FetchInput) Allocator.Error!catalog.ProviderResult {
    if (input.cancel_flag) |flag| if (flag.load(.seq_cst)) return .{ .failure = .{ .category = .cancellation } };
    const definition = definition_at(raw);
    var entries: std.ArrayList(catalog.ModelCatalogEntry) = .empty;
    errdefer catalog.freeModelCatalog(alloc, &entries);
    for (definition.model_metadata) |*metadata| {
        var entry = metadata_entry(metadata);
        entry.id = try alloc.dupe(u8, entry.id);
        errdefer alloc.free(entry.id);
        entry.model_type = try alloc.dupe(u8, entry.model_type);
        errdefer alloc.free(entry.model_type);
        entry.reasoning_efforts = .fromOwnedSlice(try alloc.dupe(types.ReasoningEffort, entry.reasoning_efforts.items));
        errdefer entry.reasoning_efforts.deinit(alloc);
        try entries.append(alloc, entry);
    }
    return .{ .catalog = entries };
}

test "configured capability lookup matches catalog projection and preserves unknowns" {
    const Check = struct {
        fn capabilities(expected: model_capabilities.Capabilities, actual: model_capabilities.Capabilities) !void {
            inline for (@typeInfo(model_capabilities.Capabilities).@"struct".field_names) |field_name| {
                if (comptime std.mem.eql(u8, field_name, "reasoning_efforts")) {
                    // The unused array capacity is intentionally undefined.
                    try std.testing.expectEqualDeep(expected.reasoning_efforts.slice(), actual.reasoning_efforts.slice());
                } else {
                    try std.testing.expectEqualDeep(@field(expected, field_name), @field(actual, field_name));
                }
            }
        }
    };
    const alloc = std.testing.allocator;
    var registry = try definitions.Registry.parse_json(alloc,
        \\{"local":{"protocol":"openai-chat-completions","base_url":"http://localhost:1234/v1","auth":{"type":"none"},"model_metadata":{"small":{"context_window":8192,"max_output_tokens":512,"supports_tool_use":true,"supports_vision":true},"large":{"context_window":32768,"max_output_tokens":1024,"supports_tool_use":false},"partial":{"max_output_tokens":128},"unknown":{}}}}
    );
    defer registry.deinit(alloc);
    const provider = bundle(registry.get("local").?).model_catalog.?;
    var fetched = try provider.fetch(alloc, .{ .endpoint = "unused" });
    defer catalog.freeModelCatalog(alloc, &fetched.catalog);
    for (fetched.catalog.items) |entry| {
        const actual = provider.lookupCapabilities(entry.id).?;
        try Check.capabilities(model_capabilities.mergeCapabilities(.{}, model_catalog_metadata.fromCatalogEntry(entry)), actual);
        const declared_vision = std.mem.eql(u8, entry.id, "small");
        try std.testing.expectEqual(declared_vision, actual.supports_vision);
        try std.testing.expectEqual(
            if (declared_vision) model_capabilities.ImageInputSupport.native else model_capabilities.ImageInputSupport.non_native,
            actual.image_input_support,
        );
    }
    try std.testing.expectEqual(@as(?u32, 512), provider.lookupCapabilities("small").?.max_output_tokens);
    try std.testing.expectEqual(@as(?u32, 1024), provider.lookupCapabilities("large").?.max_output_tokens);
    try std.testing.expect(provider.lookupCapabilities("partial").?.context_window == null);
    try std.testing.expect(provider.lookupCapabilities("unknown").?.max_output_tokens == null);
    try Check.capabilities(model_capabilities.Capabilities{}, provider.lookupCapabilities("missing-fast").?);
}

fn fetch_cli_catalog(raw: ?*anyopaque, alloc: Allocator, input: gateway_provider.CliModelCatalogInput) gateway_provider.CliModelCatalogResult {
    const provenance = catalog.Provenance{ .access = catalog.AccessMetadata.init(input.access) };
    const result = fetch_catalog(raw, alloc, .{ .access = input.access, .endpoint = input.endpoint, .cancel_flag = input.cancel_flag }) catch
        return .{ .failure = .{ .access = provenance.access, .anonymous_fallback_used = false, .failure = .{ .category = .resource_exhausted } } };
    switch (result) {
        .failure => |failure| return .{ .failure = .{ .access = provenance.access, .anonymous_fallback_used = false, .failure = failure } },
        .catalog => |value| {
            var entries = value;
            defer catalog.freeModelCatalog(alloc, &entries);
            const ids = catalog.projectModelIds(alloc, entries.items) catch return .{ .failure = .{ .access = provenance.access, .anonymous_fallback_used = false, .failure = .{ .category = .resource_exhausted } } };
            return .{ .loaded = .{ .ids = ids, .provenance = provenance } };
        },
    }
}

const Review = struct { definition: *const definitions.Definition, input: classifier.ProviderInput };
fn review(raw: ?*anyopaque, alloc: Allocator, input: classifier.ProviderInput, request: classifier.ReviewRequest) !classifier.ParseOutcome {
    var state = Review{ .definition = definition_at(raw), .input = input };
    const selected_model = if (input.reviewer_model.len > 0) input.reviewer_model else state.definition.reviewer_model orelse request.review_turn.model;
    return classifier.Reviewer.withTransportModel(.{ .context = &state, .build_fn = build_review, .send_fn = send_review }, input.cancel_flag, classifier.Reviewer.default_timeout_ms, selected_model).review(alloc, request);
}
fn build_review(raw: *anyopaque, alloc: Allocator, model: []const u8, _: []const u8, instructions: []const types.ChatMessage, messages: []const types.ChatMessage, target_id: []const u8, deadline: std.Io.Clock.Timestamp, cancel: *std.atomic.Value(bool)) ![]u8 {
    const state: *Review = @ptrCast(@alignCast(raw));
    const expanded = try review_messages.expandPendingToolReviewMessages(alloc, messages, target_id, deadline, cancel);
    defer alloc.free(expanded);
    const pending = messages[messages.len - 1];
    const target = for (pending.tool_calls) |call| {
        if (std.mem.eql(u8, call.id, target_id)) break call;
    } else return error.InvalidGatewayHistory;
    // A review is a separate model task, not a continuation of the agent's
    // signed tool turn. Carry the exact action as data instead of inventing
    // native tool history that Gemini requires a thought signature to replay.
    const action = try std.json.Stringify.valueAlloc(alloc, .{
        .pending_tool_call = .{ .id = target.id, .name = target.name, .arguments_json = target.arguments_json },
        .execution_status = "not_executed",
    }, .{});
    defer alloc.free(action);
    const projected = try alloc.dupe(types.ChatMessage, messages);
    defer alloc.free(projected);
    projected[projected.len - 1] = .{ .role = .user, .content = action };
    const output_limit = if (state.definition.model(model)) |metadata| @min(metadata.max_output_tokens orelse 2048, 2048) else 2048;
    return build(@ptrCast(@constCast(state.definition)), alloc, .{ .model = model, .instructions = instructions, .messages = projected, .tools = .{ .additional_functions = &.{classifier.function_schema} }, .tool_choice = .required, .provider_options = .{ .reasoning = state.definition.reviewer_effort }, .max_output_tokens = output_limit });
}

test "chat completions review carries exact pending action as data without synthetic tool history" {
    const alloc = std.testing.allocator;
    var registry = try definitions.Registry.parse_json(alloc,
        \\{"local":{"protocol":"openai-chat-completions","base_url":"http://localhost:1234/v1","auth":{"type":"none"},"tool_choice_mode":"send","model_metadata":{"review-model":{"max_output_tokens":512}}}}
    );
    defer registry.deinit(alloc);
    var state = Review{ .definition = registry.get("local").?, .input = .{} };
    const arguments = "{\"code\":\"return 1;\\n\"}";
    const calls = [_]types.ToolCall{
        .{ .id = "other", .name = "other_tool", .arguments_json = "{}" },
        .{ .id = "target", .name = "browser_read", .arguments_json = arguments },
    };
    const instructions = [_]types.ChatMessage{.{ .role = .system, .content = "Review this exact action." }};
    const messages = [_]types.ChatMessage{
        .{ .role = .user, .content = "review_context_kind: contextual\ntrusted_root_context:\nRead the page." },
        .{ .role = .assistant, .content = "untrusted assistant prose", .tool_calls = &calls },
    };
    var cancel = std.atomic.Value(bool).init(false);
    const deadline = phase_deadline(30_000, null);
    const body = try build_review(&state, alloc, "review-model", "", &instructions, &messages, "target", deadline, &cancel);
    defer alloc.free(body);
    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, body, .{});
    defer parsed.deinit();
    const wire_messages = parsed.value.object.get("messages").?.array.items;
    try std.testing.expectEqual(@as(usize, 3), wire_messages.len);
    try std.testing.expectEqualStrings(instructions[0].content.?, wire_messages[0].object.get("content").?.string);
    try std.testing.expectEqualStrings(messages[0].content.?, wire_messages[1].object.get("content").?.string);
    try std.testing.expectEqualStrings("user", wire_messages[2].object.get("role").?.string);
    for (wire_messages) |message| try std.testing.expect(message.object.get("tool_calls") == null);
    var evidence = try std.json.parseFromSlice(std.json.Value, alloc, wire_messages[2].object.get("content").?.string, .{});
    defer evidence.deinit();
    const action = evidence.value.object.get("pending_tool_call").?.object;
    try std.testing.expectEqualStrings("target", action.get("id").?.string);
    try std.testing.expectEqualStrings("browser_read", action.get("name").?.string);
    try std.testing.expectEqualStrings(arguments, action.get("arguments_json").?.string);
    try std.testing.expectEqualStrings("not_executed", evidence.value.object.get("execution_status").?.string);
    try std.testing.expectEqualStrings("required", parsed.value.object.get("tool_choice").?.string);
    try std.testing.expectEqual(@as(i64, 512), parsed.value.object.get("max_tokens").?.integer);
    try std.testing.expect(std.mem.find(u8, body, "untrusted assistant prose") == null);
    try std.testing.expect(std.mem.find(u8, body, "other_tool") == null);
    try std.testing.expectEqualStrings("untrusted assistant prose", messages[1].content.?);
    try std.testing.expectEqual(@as(usize, 2), messages[1].tool_calls.len);
    try std.testing.expectError(error.InvalidGatewayHistory, build_review(&state, alloc, "review-model", "", &instructions, &messages, "missing", deadline, &cancel));
    cancel.store(true, .seq_cst);
    try std.testing.expectError(error.Cancelled, build_review(&state, alloc, "review-model", "", &instructions, &messages, "target", deadline, &cancel));
}
fn ignore_event(_: *anyopaque, _: streams.Event) void {}
fn free_result(raw: *anyopaque, alloc: Allocator) void {
    const result: *streams.Result = @ptrCast(@alignCast(raw));
    result.deinit(alloc);
    alloc.destroy(result);
}
fn send_review(raw: *anyopaque, alloc: Allocator, model: []const u8, payload: []const u8, deadline: std.Io.Clock.Timestamp, cancel: *std.atomic.Value(bool)) !classifier.TransportOutcome {
    const state: *Review = @ptrCast(@alignCast(raw));
    var delivery: streams.DeliveryCertainty = .init();
    var evidence: streams.AttemptEvidence = .{};
    var event_context: u8 = 0;
    var result = gateway_step.streamModelCompletion(bundle(state.definition).agent_stream.?, alloc, .{
        .credential = .{ .direct = .{ .secret_bytes = state.input.credential, .source = state.input.credential_source } },
        .model = model,
        .retry_count = 1,
        .messages = &.{},
        .tools = .{ .additional_functions = &.{classifier.function_schema} },
        .tool_choice = .required,
        .provider_options = .{ .reasoning = state.definition.reviewer_effort },
        .prepared_request_body = payload,
        .trace_ctx = .{},
        .content_capture_limit = 16 * 1024,
        .deadline = deadline,
        .delivery = &delivery,
        .attempt_evidence = &evidence,
        .events = .{ .context = &event_context, .emit_fn = ignore_event },
        .cancel_flag = cancel,
    }) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        error.Cancelled => return .cancelled,
        error.Timeout => return .timed_out,
        error.RequiredToolMissing => return .{ .completion = .{ .completion = .{} } },
        else => return .permanent_failure,
    };
    errdefer result.deinit(alloc);
    if (result == .failed) {
        result.deinit(alloc);
        return .permanent_failure;
    }
    const owned = try alloc.create(streams.Result);
    owned.* = result;
    return .{ .completion = .{ .completion = owned.completed.completion, .context = owned, .deinit_fn = free_result } };
}

test "configured reasoning catalog and permission reviewer preserve independent efforts" {
    const alloc = std.testing.allocator;
    var registry = try definitions.Registry.parse_json(alloc,
        \\{"custom":{"protocol":"openai-chat-completions","base_url":"http://localhost:1234/v1","auth":{"type":"none"},"tool_choice_mode":"send","reviewer_effort":"low","model_metadata":{"model":{"supports_tool_use":true,"reasoning_efforts":["low","high"]},"unknown":{}}}}
    );
    defer registry.deinit(alloc);
    const definition = registry.get("custom").?;
    const provider = bundle(definition).model_catalog.?;
    const capabilities = provider.lookupCapabilities("model").?;
    try std.testing.expect(capabilities.supports_reasoning);
    try std.testing.expectEqualStrings("low", capabilities.reasoning_efforts.slice()[0].label());
    try std.testing.expect(!provider.lookupCapabilities("unknown").?.supports_reasoning);
    var fetched = try provider.fetch(alloc, .{ .endpoint = "unused" });
    defer catalog.freeModelCatalog(alloc, &fetched.catalog);
    try std.testing.expectEqualStrings("high", fetched.catalog.items[0].reasoning_efforts.items[1].label());
    try std.testing.expect(fetched.catalog.items[0].reasoning_efforts.items.ptr != definition.model("model").?.reasoning_efforts.slice().ptr);

    const actor_request: streams.RequestData = .{ .model = "model", .messages = &.{.{ .role = .user, .content = "Read the page." }}, .tool_choice = .auto, .provider_options = .{ .reasoning = types.ReasoningEffort.literal("high") } };
    const actor = try build_for(definition, alloc, actor_request);
    defer alloc.free(actor);
    var parsed_actor = try std.json.parseFromSlice(std.json.Value, alloc, actor, .{});
    defer parsed_actor.deinit();
    try std.testing.expectEqualStrings("high", parsed_actor.value.object.get("reasoning_effort").?.string);

    var state = Review{ .definition = definition, .input = .{} };
    const instructions = [_]types.ChatMessage{.{ .role = .system, .content = "Review the exact action against authenticated user intent." }};
    const messages = [_]types.ChatMessage{
        .{ .role = .user, .content = "Read the page." },
        .{ .role = .assistant, .content = null, .tool_calls = &.{.{ .id = "target", .name = "browser_read", .arguments_json = "{\"url\":\"https://example.test\"}" }} },
    };
    var cancel = std.atomic.Value(bool).init(false);
    const deadline = phase_deadline(30_000, null);
    const review_body = try build_review(&state, alloc, "model", "", &instructions, &messages, "target", deadline, &cancel);
    defer alloc.free(review_body);
    var parsed_review = try std.json.parseFromSlice(std.json.Value, alloc, review_body, .{});
    defer parsed_review.deinit();
    try std.testing.expectEqualStrings("low", parsed_review.value.object.get("reasoning_effort").?.string);
    try std.testing.expectEqualStrings("required", parsed_review.value.object.get("tool_choice").?.string);
    try std.testing.expectError(error.UnsupportedProviderOption, build_review(&state, alloc, "unknown", "", &instructions, &messages, "target", deadline, &cancel));
    var default_definition = definition.*;
    default_definition.reviewer_effort = null;
    state.definition = &default_definition;
    const default_body = try build_review(&state, alloc, "model", "", &instructions, &messages, "target", deadline, &cancel);
    defer alloc.free(default_body);
    try std.testing.expect(std.mem.find(u8, default_body, "reasoning_effort") == null);
}

test "configured gemini provider resolves native image capability for omitted multimodal models and serializes PNG payloads" {
    const alloc = std.testing.allocator;
    var registry = try definitions.Registry.parse_json(alloc,
        \\{"gemini":{"protocol":"openai-chat-completions","base_url":"https://generativelanguage.googleapis.com/v1beta/openai","auth":{"type":"none"},"tool_choice_mode":"send","model_metadata":{"gemini-2.5-flash":{"supports_tool_use":true,"supports_vision":true},"gemini-2.0-flash":{"context_window":1048576},"gemini-2.5-pro-disabled":{"supports_vision":false}}}}
    );
    defer registry.deinit(alloc);
    const definition = registry.get("gemini").?;
    const prov_bundle = bundle(definition);
    const cat = prov_bundle.model_catalog.?;

    // Omitted multimodal model (`gemini-2.5-pro`, bare and provider-prefixed)
    // resolves native image support through both fallback and resolver paths.
    var resolver: gateway_provider.CapabilityResolver = .{};
    defer resolver.deinit(alloc);
    for ([_][]const u8{
        "gemini-2.5-pro",
        "google/gemini-2.5-pro",
        "vertex/gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.0-flash",
        "gpt-4o",
        "claude-3-5-sonnet",
    }) |model_id| {
        const resolved = try resolver.resolve(
            alloc,
            cat,
            .{ .endpoint = "unused" },
            model_id,
            prov_bundle.fallbackModelCapabilities(model_id),
        );
        try std.testing.expect(resolved.supports_vision);
        try std.testing.expect(resolved.supports_file_input);
        try std.testing.expectEqual(model_capabilities.ImageInputSupport.native, resolved.image_input_support);
        try std.testing.expectEqual(model_capabilities.ImageInputSupport.native, cat.lookupCapabilities(model_id).?.image_input_support);
    }

    // Explicit `supports_vision: false` still blocks native images, and unknown
    // text-only models stay `.unknown`.
    const disabled = try resolver.resolve(
        alloc,
        cat,
        .{ .endpoint = "unused" },
        "gemini-2.5-pro-disabled",
        prov_bundle.fallbackModelCapabilities("gemini-2.5-pro-disabled"),
    );
    try std.testing.expectEqual(model_capabilities.ImageInputSupport.non_native, disabled.image_input_support);
    const text_only = try resolver.resolve(
        alloc,
        cat,
        .{ .endpoint = "unused" },
        "deepseek-chat",
        prov_bundle.fallbackModelCapabilities("deepseek-chat"),
    );
    try std.testing.expectEqual(model_capabilities.ImageInputSupport.unknown, text_only.image_input_support);

    // End-to-end PNG attachment serialization over OpenAI-compatible chat completions.
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU9sAAAAASUVORK5CYII=";
    const png = try alloc.alloc(u8, try std.base64.standard.Decoder.calcSizeForSlice(png_b64));
    defer alloc.free(png);
    try std.base64.standard.Decoder.decode(png, png_b64);
    try tmp.dir.writeFile(std.testing.io, .{ .sub_path = "dot.png", .data = png });

    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const abs = try io.dirRealpathAlloc(arena, tmp.dir, "dot.png");
    const snapshot_dir = std.Io.Dir.path.dirname(abs).?;
    var attachment: types.ImageAttachment = .{
        .id = 1,
        .path = try arena.dupe(u8, abs),
        .media_type = try arena.dupe(u8, "image/png"),
    };
    const image_attachments = @import("../core/images/image_attachments.zig");
    try image_attachments.captureImageSnapshot(arena, &attachment, snapshot_dir);

    const payload = try build_for(definition, alloc, .{
        .model = "gemini-2.5-pro",
        .instructions = &.{.{ .role = .system, .content = "Describe attached images concisely." }},
        .messages = &.{.{ .role = .user, .content = "Describe this PNG.", .images = &.{attachment} }},
        .tool_choice = .auto,
        .provider_options = .{},
    });
    defer alloc.free(payload);

    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, payload, .{});
    defer parsed.deinit();
    try std.testing.expectEqualStrings("gemini-2.5-pro", parsed.value.object.get("model").?.string);
    const wire_messages = parsed.value.object.get("messages").?.array.items;
    const user_parts = wire_messages[wire_messages.len - 1].object.get("content").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), user_parts.len);
    try std.testing.expectEqualStrings("text", user_parts[0].object.get("type").?.string);
    try std.testing.expectEqualStrings("image_url", user_parts[1].object.get("type").?.string);
    const data_url = user_parts[1].object.get("image_url").?.object.get("url").?.string;
    try std.testing.expect(std.mem.startsWith(u8, data_url, "data:image/png;base64,"));
    try std.testing.expect(data_url.len > "data:image/png;base64,".len + 20);
}
