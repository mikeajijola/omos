//! Typed decisions shared by routing, tools and external adapters. Decisions
//! are advisory: neither a label nor a probability grants execution authority.
const std = @import("std");
const io = @import("../shared/io.zig");
const bounded = @import("../shared/bounded_operation.zig");

pub const Choice = struct { label: []const u8, description: []const u8 };
pub const Question = struct { id: []const u8, instructions: []const u8, choices: []const Choice, required: bool = true };
pub const Request = struct { state: std.json.Value, questions: []const Question };
pub const Probability = struct { label: []const u8, probability: f64 };
pub const Decision = struct { question: []const u8, choice: []const u8, confidence: f64, probabilities: []const Probability };
pub const Result = struct {
    version: []const u8 = "omos.classification/v1",
    model: []const u8,
    elapsed_ms: i64,
    advisory: bool = true,
    truncated: bool = false,
    decisions: []const Decision,
};

pub const Transport = enum {
    systemone,
    openai_chat,
};

const Configuration = struct {
    version: []const u8 = "omos.classifier/v1",
    endpoint: []const u8,
    model: []const u8 = "laya:en",
    token: ?[]const u8 = null,
    lookup_model: ?[]const u8 = null,
    api: ?[]const u8 = null,
};

pub fn isSystemOneModel(model: []const u8) bool {
    const trimmed = std.mem.trim(u8, model, " \t\r\n");
    return std.mem.startsWith(u8, trimmed, "winnow:") or
        std.mem.startsWith(u8, trimmed, "laya:") or
        std.mem.eql(u8, trimmed, "winnow") or
        std.mem.eql(u8, trimmed, "laya");
}

pub fn resolveTransport(api: ?[]const u8, endpoint: []const u8, model: []const u8) Transport {
    if (api) |raw_api| {
        const trimmed = std.mem.trim(u8, raw_api, " \t\r\n");
        if (std.ascii.eqlIgnoreCase(trimmed, "openai") or
            std.ascii.eqlIgnoreCase(trimmed, "openai_chat") or
            std.ascii.eqlIgnoreCase(trimmed, "chat_completions"))
        {
            return .openai_chat;
        }
        if (std.ascii.eqlIgnoreCase(trimmed, "systemone") or
            std.ascii.eqlIgnoreCase(trimmed, "ollaya"))
        {
            return .systemone;
        }
    }
    if (std.mem.find(u8, endpoint, "/chat/completions") != null) return .openai_chat;
    const trimmed_model = std.mem.trim(u8, model, " \t\r\n");
    if (trimmed_model.len > 0 and !isSystemOneModel(trimmed_model)) return .openai_chat;
    return .systemone;
}

pub fn resolveEndpointUrl(alloc: std.mem.Allocator, endpoint: []const u8, transport: Transport) ![]u8 {
    const trimmed = std.mem.trimEnd(u8, std.mem.trim(u8, endpoint, " \t\r\n"), "/");
    return switch (transport) {
        .systemone => if (std.mem.endsWith(u8, trimmed, "/v1/systemone"))
            alloc.dupe(u8, trimmed)
        else
            alloc.print("{s}/v1/systemone", .{trimmed}),
        .openai_chat => if (std.mem.find(u8, trimmed, "/chat/completions") != null)
            alloc.dupe(u8, trimmed)
        else if (std.mem.endsWith(u8, trimmed, "/v1"))
            alloc.print("{s}/chat/completions", .{trimmed})
        else
            alloc.print("{s}/v1/chat/completions", .{trimmed}),
    };
}

fn configuration(alloc: std.mem.Allocator) !Configuration {
    if (io.getenv("OMOS_CLASSIFIER_URL")) |endpoint| return .{
        .endpoint = endpoint,
        .model = io.getenv("OMOS_CLASSIFIER_MODEL") orelse "laya:en",
        .token = io.getenv("OMOS_CLASSIFIER_TOKEN"),
        .lookup_model = io.getenv("OMOS_LOOKUP_CLASSIFIER_MODEL"),
        .api = io.getenv("OMOS_CLASSIFIER_API"),
    };
    const home = io.getenv("HOME") orelse return error.ClassifierNotConfigured;
    if (!std.Io.Dir.path.isAbsolute(home)) return error.ClassifierNotConfigured;
    const path = try @import("../shared/profile_paths.zig").classifierConfigPath(alloc, home);
    var file = std.Io.Dir.openFileAbsolute(io.getIo(), path, .{ .follow_symlinks = false }) catch |err| switch (err) {
        error.FileNotFound => return error.ClassifierNotConfigured,
        else => return err,
    };
    defer file.close(io.getIo());
    const stat = try file.stat(io.getIo());
    if (stat.kind != .file or stat.permissions.toMode() & 0o077 != 0) return error.UnsafeClassifierConfiguration;
    const config = try std.json.parseFromSliceLeaky(Configuration, alloc, try io.readFileToEnd(alloc, &file, 16384), .{ .allocate = .alloc_always });
    if (!std.mem.eql(u8, config.version, "omos.classifier/v1")) return error.UnsupportedClassifierConfiguration;
    var resolved = config;
    if (io.getenv("OMOS_LOOKUP_CLASSIFIER_MODEL")) |model| resolved.lookup_model = model;
    if (io.getenv("OMOS_CLASSIFIER_API")) |api| resolved.api = api;
    return resolved;
}

pub fn configured() bool {
    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    _ = configuration(arena.allocator()) catch return false;
    return true;
}

pub fn lookupConfigured() bool {
    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    const config = configuration(arena.allocator()) catch return false;
    return if (config.lookup_model) |model| model.len > 0 else false;
}

pub fn validate(request: Request) !void {
    if (request.state != .string and request.state != .object and request.state != .array) return error.InvalidClassificationState;
    if (request.questions.len == 0 or request.questions.len > 8) return error.InvalidClassificationQuestions;
    for (request.questions, 0..) |question, i| {
        if (question.id.len == 0 or question.id.len > 64 or question.instructions.len == 0 or question.instructions.len > 2048) return error.InvalidClassificationQuestion;
        for (request.questions[0..i]) |previous| if (std.mem.eql(u8, question.id, previous.id)) return error.DuplicateClassificationQuestion;
        if (question.choices.len < 2 or question.choices.len > 32) return error.InvalidClassificationChoices;
        for (question.choices, 0..) |choice, j| {
            if (choice.label.len == 0 or choice.label.len > 128 or choice.description.len > 2048) return error.InvalidClassificationChoice;
            for (question.choices[0..j]) |previous| if (std.mem.eql(u8, choice.label, previous.label)) return error.DuplicateClassificationChoice;
        }
    }
}

/// All result storage belongs to the caller's request arena. Endpoint and model
/// are owner configuration, never model-supplied tool arguments.
pub fn execute(alloc: std.mem.Allocator, request: Request, cancel: ?*std.atomic.Value(bool)) !Result {
    return executeConfigured(alloc, request, cancel, false, null);
}

/// Execute with an explicit model, overriding owner configuration. Used by
/// config-gated experiments that must pin a specific decision model.
pub fn executeWithModel(alloc: std.mem.Allocator, request: Request, cancel: ?*std.atomic.Value(bool), model_override: []const u8) !Result {
    return executeConfigured(alloc, request, cancel, false, model_override);
}

pub const default_router_timeout_ms: i64 = 8000;
const min_router_timeout_ms: i64 = 100;
const max_router_timeout_ms: i64 = 60_000;

pub fn resolveRouterTimeoutMs(raw: ?[]const u8) i64 {
    const value = raw orelse return default_router_timeout_ms;
    const trimmed = std.mem.trim(u8, value, " \t\r\n");
    if (trimmed.len == 0) return default_router_timeout_ms;
    const parsed = std.fmt.parseInt(i64, trimmed, 10) catch return default_router_timeout_ms;
    if (parsed < min_router_timeout_ms or parsed > max_router_timeout_ms) return default_router_timeout_ms;
    return parsed;
}

pub fn routerTimeoutMs() i64 {
    return resolveRouterTimeoutMs(io.getenv("OMOS_ROUTER_TIMEOUT_MS"));
}

/// Stopping uses a separately selected host model; agent arguments cannot select it.
pub fn executeLookup(alloc: std.mem.Allocator, request: Request, cancel: ?*std.atomic.Value(bool)) !Result {
    return executeConfigured(alloc, request, cancel, true, null);
}

fn executeConfigured(alloc: std.mem.Allocator, request: Request, cancel: ?*std.atomic.Value(bool), lookup: bool, model_override: ?[]const u8) !Result {
    try validate(request);
    const config = try configuration(alloc);
    const endpoint = config.endpoint;
    const model = model_override orelse (if (lookup) config.lookup_model orelse return error.LookupClassifierNotConfigured else config.model);
    const token = config.token;
    const transport = resolveTransport(config.api, endpoint, model);
    const body = switch (transport) {
        .systemone => try encode(alloc, request, model),
        .openai_chat => try encodeOpenAiChat(alloc, request, model),
    };
    defer alloc.free(body);
    if (body.len > 32768) return error.ClassificationInputTooLarge;
    var stopped = std.atomic.Value(bool).init(false);
    const started = io.milliTimestamp();
    const operation: Operation = .{ .alloc = alloc, .endpoint = endpoint, .body = body, .token = token, .transport = transport };
    const timeout_ms = routerTimeoutMs();
    var response = try bounded.run(Body, alloc, cancel orelse &stopped, .fromNow(io.getIo(), .{ .clock = .awake, .raw = .fromMilliseconds(timeout_ms) }), operation);
    defer response.deinit(alloc);
    const parsed = try std.json.parseFromSlice(std.json.Value, alloc, response.bytes, .{});
    defer parsed.deinit();
    const elapsed_ms = io.milliTimestamp() - started;
    return switch (transport) {
        .systemone => decode(alloc, request, parsed.value, elapsed_ms),
        .openai_chat => decodeOpenAiChat(alloc, request, parsed.value, model, elapsed_ms),
    };
}

fn encode(alloc: std.mem.Allocator, request: Request, model: []const u8) ![]u8 {
    var questions: std.json.ObjectMap = .empty;
    defer {
        for (questions.values()) |*value| {
            value.object.getPtr("criteria").?.object.deinit(alloc);
            value.object.deinit(alloc);
        }
        questions.deinit(alloc);
    }
    for (request.questions) |question| {
        var criteria: std.json.ObjectMap = .empty;
        errdefer criteria.deinit(alloc);
        for (question.choices) |choice| try criteria.put(alloc, choice.label, .{ .string = choice.description });
        var value: std.json.ObjectMap = .empty;
        errdefer value.deinit(alloc);
        try value.put(alloc, "type", .{ .string = "choice" });
        try value.put(alloc, "instructions", .{ .string = question.instructions });
        try value.put(alloc, "criteria", .{ .object = criteria });
        try questions.put(alloc, question.id, .{ .object = value });
    }
    return std.json.Stringify.valueAlloc(alloc, .{ .model = model, .state = request.state, .questions = std.json.Value{ .object = questions } }, .{});
}

fn number(value: std.json.Value) !f64 {
    const result: f64 = switch (value) {
        .float => value.float,
        .integer => @floatFromInt(value.integer),
        else => return error.InvalidClassifierResponse,
    };
    if (!std.math.isFinite(result) or result < 0 or result > 1) return error.InvalidClassifierResponse;
    return result;
}

fn field(value: std.json.Value, name: []const u8) !std.json.Value {
    if (value != .object) return error.InvalidClassifierResponse;
    return value.object.get(name) orelse error.InvalidClassifierResponse;
}

fn text(value: std.json.Value) ![]const u8 {
    if (value != .string) return error.InvalidClassifierResponse;
    return value.string;
}

fn decode(alloc: std.mem.Allocator, request: Request, raw: std.json.Value, elapsed_ms: i64) !Result {
    if (raw == .object) if (raw.object.get("state_truncated")) |truncated| {
        if (truncated != .bool) return error.InvalidClassifierResponse;
        if (truncated.bool) return error.ClassificationInputRejected;
    };
    const answers = try field(raw, "answers");
    if (answers != .object or answers.object.count() > request.questions.len) return error.InvalidClassifierResponse;
    var decisions: std.ArrayList(Decision) = .empty;
    for (request.questions) |question| {
        const answer = answers.object.get(question.id) orelse {
            if (question.required) return error.InvalidClassifierResponse;
            continue;
        };
        if (!std.mem.eql(u8, try text(try field(answer, "type")), "choice")) return error.InvalidClassifierResponse;
        const choice = try text(try field(answer, "choice"));
        const probabilities = try field(answer, "probabilities");
        if (probabilities != .object or probabilities.object.count() != question.choices.len) return error.InvalidClassifierResponse;
        var found = false;
        var sum: f64 = 0;
        const scores = try alloc.alloc(Probability, question.choices.len);
        for (question.choices, scores) |option, *score| {
            found = found or std.mem.eql(u8, choice, option.label);
            const probability = try number(try field(probabilities, option.label));
            sum += probability;
            score.* = .{ .label = try alloc.dupe(u8, option.label), .probability = probability };
        }
        if (!found or @abs(sum - 1) > 0.005) return error.InvalidClassifierResponse;
        try decisions.append(alloc, .{ .question = try alloc.dupe(u8, question.id), .choice = try alloc.dupe(u8, choice), .confidence = try number(try field(answer, "confidence")), .probabilities = scores });
    }
    if (decisions.items.len != answers.object.count()) return error.InvalidClassifierResponse;
    return .{ .model = try alloc.dupe(u8, try text(try field(raw, "model"))), .elapsed_ms = elapsed_ms, .decisions = try decisions.toOwnedSlice(alloc) };
}

pub fn encodeOpenAiChat(alloc: std.mem.Allocator, request: Request, model: []const u8) ![]u8 {
    var has_route = false;
    var has_capability = false;
    for (request.questions) |question| {
        if (std.mem.eql(u8, question.id, "route")) has_route = true;
        if (std.mem.eql(u8, question.id, "capability")) has_capability = true;
    }

    const system_prompt: []const u8 = if (has_capability and has_route)
        "You are a deterministic request router. Return ONLY one compact JSON object with no markdown or extra text: {\"capability_id\":\"<exact capability choice>\",\"route\":\"conversation|retrieval|work|unresolved\",\"confidence\":0.0}"
    else if (has_capability and request.questions.len == 1)
        "You are a deterministic capability router. Return ONLY one compact JSON object with no markdown or extra text: {\"capability_id\":\"<exact choice label>\",\"route\":\"conversation|retrieval|work\",\"confidence\":0.0}"
    else if (has_route and request.questions.len == 1)
        "You are a deterministic request router. Return ONLY one compact JSON object with no markdown or extra text: {\"route\":\"<exact choice label>\",\"confidence\":0.0}"
    else
        "You are a deterministic classifier. Return ONLY one compact JSON object with no markdown or extra text: {\"answers\":{\"<question_id>\":{\"choice\":\"<exact choice label>\",\"confidence\":0.0}}}";

    var user_buf: std.Io.Writer.Allocating = .init(alloc);
    defer user_buf.deinit();

    try user_buf.writer.writeAll("Input:\n");
    switch (request.state) {
        .string => |s| try user_buf.writer.writeAll(s),
        else => {
            const state_json = try std.json.Stringify.valueAlloc(alloc, request.state, .{});
            defer alloc.free(state_json);
            try user_buf.writer.writeAll(state_json);
        },
    }
    try user_buf.writer.writeAll("\n\nQuestions:\n");
    for (request.questions) |question| {
        try user_buf.writer.print("[{s}] {s}\nChoices:\n", .{ question.id, question.instructions });
        for (question.choices) |choice| {
            try user_buf.writer.print("- {s}: {s}\n", .{ choice.label, choice.description });
        }
    }

    const user_prompt = try user_buf.toOwnedSlice();
    defer alloc.free(user_prompt);

    const Message = struct { role: []const u8, content: []const u8 };
    const ResponseFormat = struct { type: []const u8 };
    const Payload = struct {
        model: []const u8,
        temperature: f64,
        max_tokens: u32,
        response_format: ResponseFormat,
        messages: []const Message,
    };
    const messages = [_]Message{
        .{ .role = "system", .content = system_prompt },
        .{ .role = "user", .content = user_prompt },
    };
    return std.json.Stringify.valueAlloc(alloc, Payload{
        .model = model,
        .temperature = 0,
        .max_tokens = 128,
        .response_format = .{ .type = "json_object" },
        .messages = &messages,
    }, .{});
}

fn extractJsonObject(raw_text: []const u8) ![]const u8 {
    var trimmed = std.mem.trim(u8, raw_text, " \t\r\n");
    if (std.mem.startsWith(u8, trimmed, "```")) {
        if (std.mem.findScalar(u8, trimmed, '\n')) |nl| {
            trimmed = trimmed[nl + 1 ..];
        }
        if (std.mem.findLast(u8, trimmed, "```")) |fence| {
            trimmed = std.mem.trimEnd(u8, trimmed[0..fence], " \t\r\n");
        }
    }
    const start = std.mem.findScalar(u8, trimmed, '{') orelse return error.InvalidClassifierResponse;
    const end = std.mem.findScalarLast(u8, trimmed, '}') orelse return error.InvalidClassifierResponse;
    if (end <= start) return error.InvalidClassifierResponse;
    return trimmed[start .. end + 1];
}

fn choiceMatches(choices: []const Choice, candidate: []const u8) bool {
    for (choices) |option| {
        if (std.mem.eql(u8, option.label, candidate)) return true;
    }
    return false;
}

fn extractOpenAiChoiceAndConfidence(
    payload: std.json.Value,
    question: Question,
    single_question: bool,
) !?struct { choice: []const u8, confidence: f64 } {
    if (payload != .object) return error.InvalidClassifierResponse;

    var raw_choice: ?[]const u8 = null;
    var raw_confidence: ?std.json.Value = null;

    if (payload.object.get("answers")) |answers| {
        if (answers == .object) {
            if (answers.object.get(question.id)) |entry| {
                if (entry == .object) {
                    if (entry.object.get("choice")) |c| if (c == .string) {
                        raw_choice = c.string;
                    };
                    if (entry.object.get("confidence")) |conf| raw_confidence = conf;
                } else if (entry == .string) {
                    raw_choice = entry.string;
                }
            }
        }
    }

    if (raw_choice == null) {
        if (std.mem.eql(u8, question.id, "capability")) {
            if (payload.object.get("capability_id")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
            if (raw_choice == null) if (payload.object.get("capability")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
            if (raw_choice == null and single_question) if (payload.object.get("choice")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
            // Map route-only non-work responses (e.g. route="conversation" or "retrieval")
            // onto offered fallback labels when present.
            if (raw_choice == null or !choiceMatches(question.choices, raw_choice.?)) {
                if (payload.object.get("route")) |rv| if (rv == .string) {
                    if (std.mem.eql(u8, rv.string, "conversation") and choiceMatches(question.choices, "no_contract")) {
                        raw_choice = "no_contract";
                    } else if (std.mem.eql(u8, rv.string, "retrieval") and choiceMatches(question.choices, "retrieval")) {
                        raw_choice = "retrieval";
                    }
                };
            }
        } else if (std.mem.eql(u8, question.id, "route")) {
            if (payload.object.get("route")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
            if (raw_choice == null and single_question) if (payload.object.get("choice")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
        } else {
            if (payload.object.get(question.id)) |v| {
                if (v == .string and v.string.len > 0) {
                    raw_choice = v.string;
                } else if (v == .object) {
                    if (v.object.get("choice")) |c| if (c == .string and c.string.len > 0) {
                        raw_choice = c.string;
                    };
                    if (v.object.get("confidence")) |conf| raw_confidence = conf;
                }
            }
            if (raw_choice == null and single_question) if (payload.object.get("choice")) |v| if (v == .string and v.string.len > 0) {
                raw_choice = v.string;
            };
        }
    }

    if (raw_confidence == null) raw_confidence = payload.object.get("confidence");

    const chosen = raw_choice orelse return null;
    const trimmed_choice = std.mem.trim(u8, chosen, " \t\r\n");
    if (!choiceMatches(question.choices, trimmed_choice)) {
        if (!question.required) return null;
        return error.InvalidClassifierResponse;
    }

    const confidence = if (raw_confidence) |cv| try number(cv) else return error.InvalidClassifierResponse;
    return .{ .choice = trimmed_choice, .confidence = confidence };
}

pub fn decodeOpenAiChat(
    alloc: std.mem.Allocator,
    request: Request,
    raw: std.json.Value,
    fallback_model: []const u8,
    elapsed_ms: i64,
) !Result {
    const choices_val = try field(raw, "choices");
    if (choices_val != .array or choices_val.array.items.len == 0) return error.InvalidClassifierResponse;
    const first_choice = choices_val.array.items[0];
    const message = try field(first_choice, "message");
    const content_val = try field(message, "content");
    const content = try text(content_val);
    const json_slice = try extractJsonObject(content);

    const parsed = std.json.parseFromSlice(std.json.Value, alloc, json_slice, .{}) catch return error.InvalidClassifierResponse;
    defer parsed.deinit();
    if (parsed.value != .object) return error.InvalidClassifierResponse;

    var decisions: std.ArrayList(Decision) = .empty;
    errdefer decisions.deinit(alloc);

    const single_question = request.questions.len == 1;
    for (request.questions) |question| {
        const extracted = try extractOpenAiChoiceAndConfidence(parsed.value, question, single_question) orelse {
            if (question.required) return error.InvalidClassifierResponse;
            continue;
        };
        const scores = try alloc.alloc(Probability, question.choices.len);
        const remainder = (1.0 - extracted.confidence) / @as(f64, @floatFromInt(question.choices.len - 1));
        for (question.choices, scores) |option, *score| {
            score.* = .{
                .label = try alloc.dupe(u8, option.label),
                .probability = if (std.mem.eql(u8, option.label, extracted.choice)) extracted.confidence else remainder,
            };
        }
        try decisions.append(alloc, .{
            .question = try alloc.dupe(u8, question.id),
            .choice = try alloc.dupe(u8, extracted.choice),
            .confidence = extracted.confidence,
            .probabilities = scores,
        });
    }

    const model_label = if (raw == .object) blk: {
        if (raw.object.get("model")) |mv| if (mv == .string and mv.string.len > 0) break :blk mv.string;
        break :blk fallback_model;
    } else fallback_model;

    return .{
        .model = try alloc.dupe(u8, model_label),
        .elapsed_ms = elapsed_ms,
        .decisions = try decisions.toOwnedSlice(alloc),
    };
}

const Body = struct {
    bytes: []u8,
    pub fn deinit(self: *Body, alloc: std.mem.Allocator) void {
        alloc.free(self.bytes);
    }
};
const Operation = struct {
    alloc: std.mem.Allocator,
    endpoint: []const u8,
    body: []const u8,
    token: ?[]const u8,
    transport: Transport = .systemone,
    pub fn run(self: @This()) !Body {
        const uri = try std.Uri.parse(self.endpoint);
        if (uri.host == null or uri.user != null or uri.password != null or uri.query != null or uri.fragment != null) return error.InvalidClassifierEndpoint;
        if (!std.mem.eql(u8, uri.scheme, "http") and !std.mem.eql(u8, uri.scheme, "https")) return error.InvalidClassifierEndpoint;
        if (self.token) |token| if (std.mem.findAny(u8, token, "\r\n") != null) return error.InvalidClassifierToken;
        const url = try resolveEndpointUrl(self.alloc, self.endpoint, self.transport);
        defer self.alloc.free(url);
        const bearer = if (self.token) |token| try self.alloc.print("Bearer {s}", .{token}) else null;
        defer if (bearer) |value| self.alloc.free(value);
        var client: std.http.Client = .{ .allocator = self.alloc, .io = io.getIo() };
        defer client.deinit();
        var request = try client.request(.POST, try std.Uri.parse(url), .{ .redirect_behavior = .unhandled, .headers = .{ .authorization = if (bearer) |value| .{ .override = value } else .omit, .content_type = .{ .override = "application/json" }, .accept_encoding = .omit } });
        defer request.deinit();
        try request.sendBodyComplete(@constCast(self.body));
        var response = try request.receiveHead(&.{});
        if (response.head.status == .unprocessable_entity) return error.ClassificationInputRejected;
        if (response.head.status != .ok) return error.ClassifierUnavailable;
        var buffer: [4096]u8 = undefined;
        return .{ .bytes = try response.reader(&buffer).allocRemaining(self.alloc, .limited(65536)) };
    }
};

test "classification rejects duplicate choices and malformed model answers" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const request: Request = .{ .state = .{ .string = "find last application" }, .questions = &.{.{ .id = "route", .instructions = "Choose a route", .choices = &.{ .{ .label = "read", .description = "Read content" }, .{ .label = "work", .description = "Change state" } } }} };
    try validate(request);
    const valid = try std.json.parseFromSliceLeaky(std.json.Value, alloc, "{\"model\":\"test\",\"answers\":{\"route\":{\"type\":\"choice\",\"choice\":\"read\",\"confidence\":0.8,\"probabilities\":{\"read\":0.9,\"work\":0.1}}}}", .{});
    const result = try decode(alloc, request, valid, 12);
    try std.testing.expectEqualStrings("read", result.decisions[0].choice);
    var invalid = valid;
    try invalid.object.getPtr("answers").?.object.getPtr("route").?.object.put(alloc, "choice", .{ .string = "unoffered" });
    try std.testing.expectError(error.InvalidClassifierResponse, decode(alloc, request, invalid, 0));
    const duplicate: Request = .{ .state = request.state, .questions = &.{.{ .id = "route", .instructions = "Choose", .choices = &.{ .{ .label = "same", .description = "one" }, .{ .label = "same", .description = "two" } } }} };
    try std.testing.expectError(error.DuplicateClassificationChoice, validate(duplicate));
    try invalid.object.put(alloc, "state_truncated", .{ .bool = true });
    try std.testing.expectError(error.ClassificationInputRejected, decode(alloc, request, invalid, 0));
}

test "classification optional questions preserve required decisions without accepting unknown answers" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    const choices = [_]Choice{ .{ .label = "read", .description = "Read" }, .{ .label = "work", .description = "Work" } };
    const request: Request = .{ .state = .{ .string = "request" }, .questions = &.{
        .{ .id = "route", .instructions = "Route", .choices = &choices },
        .{ .id = "extra", .instructions = "Optional choice", .choices = &choices, .required = false },
    } };
    const raw = try std.json.parseFromSliceLeaky(std.json.Value, alloc, "{\"model\":\"test\",\"answers\":{\"route\":{\"type\":\"choice\",\"choice\":\"read\",\"confidence\":0.9,\"probabilities\":{\"read\":0.9,\"work\":0.1}}}}", .{});
    const result = try decode(alloc, request, raw, 1);
    try std.testing.expectEqual(@as(usize, 1), result.decisions.len);
    try std.testing.expectEqualStrings("route", result.decisions[0].question);
    const answer = raw.object.get("answers").?.object.get("route").?;
    var unknown = raw;
    try unknown.object.getPtr("answers").?.object.put(alloc, "unknown", answer);
    try std.testing.expectError(error.InvalidClassifierResponse, decode(alloc, request, unknown, 1));
    _ = unknown.object.getPtr("answers").?.object.swapRemove("unknown");
    _ = unknown.object.getPtr("answers").?.object.swapRemove("route");
    try unknown.object.getPtr("answers").?.object.put(alloc, "extra", answer);
    try std.testing.expectError(error.InvalidClassifierResponse, decode(alloc, request, unknown, 1));
}

test "classification resolves systemone default and pluggable openai chat transport" {
    try std.testing.expectEqual(Transport.systemone, resolveTransport(null, "http://127.0.0.1:11435", "winnow:e4b"));
    try std.testing.expectEqual(Transport.systemone, resolveTransport(null, "http://127.0.0.1:11435", "laya:en"));
    try std.testing.expectEqual(Transport.systemone, resolveTransport("systemone", "http://127.0.0.1:11434/v1/chat/completions", "qwen3.5:4b"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport("openai", "http://127.0.0.1:11435", "winnow:e4b"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport(null, "http://127.0.0.1:11434/v1/chat/completions", "laya:en"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport(null, "http://127.0.0.1:11434", "qwen3.5:4b"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport(null, "http://127.0.0.1:11434", "arch-router:1.5b"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport(null, "http://127.0.0.1:11434", "gemma4:e4b"));
    try std.testing.expectEqual(Transport.openai_chat, resolveTransport(null, "http://127.0.0.1:11434", "nemotron-nano:4b"));

    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();
    try std.testing.expectEqualStrings("http://127.0.0.1:11435/v1/systemone", try resolveEndpointUrl(alloc, "http://127.0.0.1:11435/", .systemone));
    try std.testing.expectEqualStrings("http://127.0.0.1:11435/v1/systemone", try resolveEndpointUrl(alloc, "http://127.0.0.1:11435/v1/systemone", .systemone));
    try std.testing.expectEqualStrings("http://127.0.0.1:11434/v1/chat/completions", try resolveEndpointUrl(alloc, "http://127.0.0.1:11434", .openai_chat));
    try std.testing.expectEqualStrings("http://127.0.0.1:11434/v1/chat/completions", try resolveEndpointUrl(alloc, "http://127.0.0.1:11434/v1/", .openai_chat));
    try std.testing.expectEqualStrings("http://127.0.0.1:8000/v1/chat/completions", try resolveEndpointUrl(alloc, "http://127.0.0.1:8000/v1/chat/completions", .openai_chat));
}

test "classification encodes and decodes openai chat completions structured json" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const alloc = arena.allocator();

    const route_choices = [_]Choice{
        .{ .label = "conversation", .description = "Direct chat." },
        .{ .label = "retrieval", .description = "Read local records." },
        .{ .label = "work", .description = "Perform work." },
        .{ .label = "unresolved", .description = "Unclear." },
    };
    const cap_choices = [_]Choice{
        .{ .label = "contract_advisory", .description = "Review commercial contracts." },
        .{ .label = "general_task", .description = "General operational work." },
        .{ .label = "coding_task", .description = "Software changes." },
        .{ .label = "no_contract", .description = "Trivial chat." },
    };
    const request: Request = .{
        .state = .{ .string = "Review our supplier MSA indemnity clause." },
        .questions = &.{
            .{ .id = "route", .instructions = "Pick route", .choices = &route_choices, .required = true },
            .{ .id = "capability", .instructions = "Pick capability", .choices = &cap_choices, .required = false },
        },
    };

    const body = try encodeOpenAiChat(alloc, request, "qwen3.5:4b");
    const parsed_req = try std.json.parseFromSliceLeaky(std.json.Value, alloc, body, .{});
    try std.testing.expectEqualStrings("qwen3.5:4b", parsed_req.object.get("model").?.string);
    try std.testing.expectEqual(@as(i64, 128), parsed_req.object.get("max_tokens").?.integer);
    try std.testing.expectEqual(@as(usize, 2), parsed_req.object.get("messages").?.array.items.len);

    // Direct JSON response
    const raw_resp = try std.json.parseFromSliceLeaky(
        std.json.Value,
        alloc,
        "{\"model\":\"qwen3.5:4b\",\"choices\":[{\"message\":{\"content\":\"{\\\"capability_id\\\":\\\"contract_advisory\\\",\\\"route\\\":\\\"work\\\",\\\"confidence\\\":0.92}\"}}]}",
        .{},
    );
    const decoded = try decodeOpenAiChat(alloc, request, raw_resp, "qwen3.5:4b", 18);
    try std.testing.expectEqualStrings("qwen3.5:4b", decoded.model);
    try std.testing.expectEqual(@as(usize, 2), decoded.decisions.len);
    try std.testing.expectEqualStrings("work", decoded.decisions[0].choice);
    try std.testing.expectEqualStrings("contract_advisory", decoded.decisions[1].choice);
    try std.testing.expectApproxEqAbs(@as(f64, 0.92), decoded.decisions[1].confidence, 1e-6);

    // Markdown-fenced JSON response for single capability question
    const cap_only: Request = .{
        .state = .{ .string = "hello there" },
        .questions = &.{.{ .id = "capability", .instructions = "Pick capability", .choices = &cap_choices, .required = true }},
    };
    const fenced_resp = try std.json.parseFromSliceLeaky(
        std.json.Value,
        alloc,
        "{\"model\":\"gemma4:e4b\",\"choices\":[{\"message\":{\"content\":\"```json\\n{\\\"capability_id\\\":\\\"\\\",\\\"route\\\":\\\"conversation\\\",\\\"confidence\\\":0.96}\\n```\"}}]}",
        .{},
    );
    const fenced_decoded = try decodeOpenAiChat(alloc, cap_only, fenced_resp, "gemma4:e4b", 9);
    try std.testing.expectEqualStrings("no_contract", fenced_decoded.decisions[0].choice);
    try std.testing.expectApproxEqAbs(@as(f64, 0.96), fenced_decoded.decisions[0].confidence, 1e-6);

    // Invalid choice on required question fails closed
    const bad_resp = try std.json.parseFromSliceLeaky(
        std.json.Value,
        alloc,
        "{\"choices\":[{\"message\":{\"content\":\"{\\\"capability_id\\\":\\\"invented\\\",\\\"route\\\":\\\"work\\\",\\\"confidence\\\":0.95}\"}}]}",
        .{},
    );
    try std.testing.expectError(error.InvalidClassifierResponse, decodeOpenAiChat(alloc, cap_only, bad_resp, "gemma4:e4b", 5));
}

test "classification router timeout defaults to 8000ms and validates OMOS_ROUTER_TIMEOUT_MS overrides" {
    try std.testing.expectEqual(@as(i64, 8000), default_router_timeout_ms);
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs(null));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs(""));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs("   "));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs("not-a-number"));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs("0"));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs("50"));
    try std.testing.expectEqual(@as(i64, 8000), resolveRouterTimeoutMs("120000"));
    try std.testing.expectEqual(@as(i64, 12000), resolveRouterTimeoutMs("12000"));
    try std.testing.expectEqual(@as(i64, 9500), resolveRouterTimeoutMs(" 9500\n"));
}
